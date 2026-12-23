//! [`inline_relay::Connector`] for one Grok Bot.
//!
//! Each of the owner's bots gets its own relay and Inline bot; all of them
//! share one [`SharedHub`] socket. Grok Bot doesn't stream tokens: pushed
//! events (`transcript`, `agent-upserted`, `hub:turn_finished`, …) say
//! something changed, and the connector reads the transcript tail.
//! `entryVersion` is a per-bot counter bumped on every new or changed
//! entry, so it is the checkpoint, and a changed entry (an answered
//! question, a reaction) is re-sent as a new snapshot of the same message.
//!
//! Files the owner sends are separate `user-attachment` entries written
//! just before their `message` entry, sharing its `batchId`; they are shown
//! as that message's files. Picking a question's option in Inline answers
//! the question in Grok (`respondToWidget`) instead of sending its text.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use inline_relay::{
    AgentProfile, BoxFuture, Capabilities, ConfirmationAnswer, Connector, ConnectorError,
    ConnectorEvent, ConnectorHealth, ConnectorResult, FailureKind, FileData, OutboundMessage,
    RemoteFile, RemoteMessage, Speaker,
};
use serde_json::Value;
use tokio::sync::{Mutex, broadcast, mpsc, oneshot};
use tokio::time::Instant;

use crate::avatar::Avatars;
use crate::error::{GrokError, GrokResult};
use crate::hub::{Hub, SharedHub};
use crate::wire::{Agent, Entry, text_of};

/// Largest file sent or mirrored, either way.
pub const MAX_FILE_BYTES: usize = 10 * 1024 * 1024;
/// Prefix of the id `send` returns for a question answered from Inline.
const WIDGET_ANSWER_PREFIX: &str = "widget:";

/// Tuning.
#[derive(Clone, Debug)]
pub struct GrokSettings {
    /// Transcript entries read per sync.
    pub tail_limit: u32,
    /// Re-read after a turn ends: the reply can land just after the event.
    pub settle_delay: Duration,
    /// Re-read this often even without events.
    pub safety_sync: Duration,
    /// How long `send` waits for the sent message to show in the transcript.
    pub send_confirm: Duration,
}

impl Default for GrokSettings {
    fn default() -> Self {
        Self {
            tail_limit: 100,
            settle_delay: Duration::from_millis(1500),
            safety_sync: Duration::from_secs(60),
            send_confirm: Duration::from_secs(20),
        }
    }
}

const CHECKPOINT_VERSION: u32 = 1;

#[derive(serde::Serialize, serde::Deserialize, Default, Clone, Debug)]
struct Checkpoint {
    /// Highest `entryVersion` applied.
    cursor: u64,
    #[serde(default)]
    v: u32,
}

impl Checkpoint {
    fn at(cursor: u64) -> String {
        serde_json::to_string(&Checkpoint {
            cursor,
            v: CHECKPOINT_VERSION,
        })
        .unwrap_or_default()
    }

    fn parse(text: Option<&str>) -> Option<u64> {
        let checkpoint: Checkpoint = serde_json::from_str(text?).ok()?;
        (checkpoint.v == CHECKPOINT_VERSION).then_some(checkpoint.cursor)
    }
}

#[derive(Default)]
struct State {
    cursor: u64,
    typing: bool,
    /// Working on a turn, from the agent snapshot and turn events.
    running: bool,
    /// Live activity from `agent-activity`.
    active: bool,
    newest_entry: Option<String>,
    profile: Option<AgentProfile>,
    /// Question answers sent from Inline: request id → returned id.
    answered: BTreeMap<String, String>,
}

/// One Grok Bot, mirrored to one Inline bot.
pub struct GrokAgentConnector {
    hub: Arc<SharedHub>,
    agent_id: String,
    settings: GrokSettings,
    avatars: Arc<Avatars>,
    state: Mutex<State>,
    status: std::sync::Mutex<String>,
}

impl GrokAgentConnector {
    /// A connector for `agent_id` over the shared socket, drawing avatars
    /// with `avatars`.
    pub fn new(
        hub: Arc<SharedHub>,
        agent_id: String,
        settings: GrokSettings,
        avatars: Arc<Avatars>,
    ) -> Self {
        Self {
            hub,
            agent_id,
            settings,
            avatars,
            state: Mutex::new(State::default()),
            status: std::sync::Mutex::new("connecting".into()),
        }
    }

    /// The Grok agent id.
    pub fn agent_id(&self) -> &str {
        &self.agent_id
    }

    fn set_status(&self, text: impl Into<String>) {
        if let Ok(mut status) = self.status.lock() {
            *status = text.into();
        }
    }

    async fn sync_loop(
        &self,
        checkpoint: Option<String>,
        events: &mpsc::Sender<ConnectorEvent>,
    ) -> GrokResult<()> {
        let began = Instant::now();
        let hub = self.hub.get().await?;
        let connected_in = began.elapsed();
        // Subscribe before the first read so nothing lands in between.
        let mut pushed = hub.events();
        hub.subscribe(std::slice::from_ref(&self.agent_id)).await?;

        let mut avatar_refresh: Option<oneshot::Receiver<bool>> = None;
        if let Some(agent) = hub
            .list_agents()
            .await?
            .into_iter()
            .find(|a| a.id == self.agent_id)
        {
            self.apply_agent(&agent, events, &mut avatar_refresh).await;
        }

        let saved = Checkpoint::parse(checkpoint.as_deref());
        match saved {
            Some(cursor) => {
                self.state.lock().await.cursor = cursor;
                self.sync(&hub, events).await?;
            }
            None => {
                // First link: start from now, don't replay history.
                let entries = hub
                    .transcript_tail(&self.agent_id, self.settings.tail_limit)
                    .await?;
                let cursor = entries.iter().map(|e| e.entry_version).max().unwrap_or(0);
                self.state.lock().await.cursor = cursor;
                let _ = events
                    .send(ConnectorEvent::Checkpoint(Checkpoint::at(cursor)))
                    .await;
            }
        }
        // Reconnects usually take a second or two; say where a slow one went.
        let took = began.elapsed();
        if took > SLOW_START {
            log::info!(
                target: "inline::bridge::grokbot",
                "Grok Bot took {}s to come back ({}s to connect, {}s to catch up)",
                took.as_secs(),
                connected_in.as_secs(),
                took.saturating_sub(connected_in).as_secs()
            );
        }
        let _ = events
            .send(ConnectorEvent::Health(ConnectorHealth::Ready))
            .await;
        self.set_status("connected");

        let mut safety = tokio::time::interval(self.settings.safety_sync);
        safety.tick().await;
        let mut settle: Option<Instant> = None;
        loop {
            let settle_at = settle.unwrap_or_else(|| Instant::now() + Duration::from_secs(3600));
            tokio::select! {
                _ = events.closed() => return Ok(()),
                _ = hub.closed() => return Err(GrokError::Closed),
                _ = safety.tick() => retry_later(self.sync(&hub, events).await, &mut settle)?,
                _ = tokio::time::sleep_until(settle_at), if settle.is_some() => {
                    settle = None;
                    retry_later(self.sync(&hub, events).await, &mut settle)?;
                }
                refreshed = async { avatar_refresh.as_mut().expect("guarded").await }, if avatar_refresh.is_some() => {
                    avatar_refresh = None;
                    // The kit now draws this bot: send the profile again.
                    if refreshed.unwrap_or(false)
                        && let Ok(agents) = hub.list_agents().await
                        && let Some(agent) = agents.into_iter().find(|a| a.id == self.agent_id)
                    {
                        self.apply_agent(&agent, events, &mut avatar_refresh).await;
                    }
                }
                pushed_event = pushed.recv() => match pushed_event {
                    Ok(event) if event.agent_id == self.agent_id => {
                        match event.channel.as_str() {
                            "agent-upserted" => {
                                let Some(agent) = event
                                    .event
                                    .get("agent")
                                    .and_then(|a| serde_json::from_value::<Agent>(a.clone()).ok())
                                else {
                                    continue;
                                };
                                if self.apply_agent(&agent, events, &mut avatar_refresh).await {
                                    settle = Some(Instant::now() + self.settings.settle_delay);
                                    retry_later(self.sync(&hub, events).await, &mut settle)?;
                                }
                            }
                            "agent-activity" => {
                                let live = event.event.get("live").unwrap_or(&Value::Null);
                                let active = live
                                    .get("isComposingMessage")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false)
                                    || live.get("currentActivity").is_some_and(|a| {
                                        !a.is_null() && a.as_str() != Some("")
                                    });
                                self.state.lock().await.active = active;
                                self.update_typing(events).await;
                            }
                            "transcript" => {
                                // Entries are being written; read them shortly,
                                // once a burst settles.
                                let soon = Instant::now() + Duration::from_millis(400);
                                if settle.is_none_or(|at| at > soon) {
                                    settle = Some(soon);
                                }
                            }
                            "hub:turn_started" => {
                                self.state.lock().await.running = true;
                                self.update_typing(events).await;
                            }
                            "hub:turn_finished" => {
                                {
                                    let mut state = self.state.lock().await;
                                    state.running = false;
                                    state.active = false;
                                }
                                self.update_typing(events).await;
                                settle = Some(Instant::now() + self.settings.settle_delay);
                                retry_later(self.sync(&hub, events).await, &mut settle)?;
                            }
                            "hub:resync_required" => {
                                retry_later(self.sync(&hub, events).await, &mut settle)?
                            }
                            _ => {}
                        }
                    }
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        retry_later(self.sync(&hub, events).await, &mut settle)?
                    }
                    Err(broadcast::error::RecvError::Closed) => return Err(GrokError::Closed),
                },
            }
        }
    }

    /// Applies an agent snapshot: typing and profile. Returns whether the
    /// transcript has something new. An avatar the kit can't draw yet
    /// starts a kit refresh, reported on `avatar_refresh`.
    async fn apply_agent(
        &self,
        agent: &Agent,
        events: &mpsc::Sender<ConnectorEvent>,
        avatar_refresh: &mut Option<oneshot::Receiver<bool>>,
    ) -> bool {
        {
            let mut state = self.state.lock().await;
            state.running = agent.is_running_turn;
            // Not every hub sends the `agent-activity` that would end it, so
            // it ends with the turn as well.
            state.active = agent.is_composing_message || (state.active && state.running);
        }
        self.update_typing(events).await;
        let avatar = self.avatars.locator(agent);
        if avatar_refresh.is_none()
            && let Some((shape, color)) = avatar.as_deref().and_then(Avatars::approximate_look)
        {
            let (tx, rx) = oneshot::channel();
            let avatars = self.avatars.clone();
            let (agent_id, shape, color) =
                (self.agent_id.clone(), shape.to_owned(), color.to_owned());
            tokio::spawn(async move {
                let _ = tx.send(avatars.refresh_for(&agent_id, &shape, &color).await);
            });
            *avatar_refresh = Some(rx);
        }
        let profile = AgentProfile {
            name: if agent.name.trim().is_empty() {
                "Grok Bot".into()
            } else {
                agent.name.clone()
            },
            avatar,
        };
        // Never hold `state` while waiting on the relay: it may be waiting
        // on `state` itself (`find_sent`) with the channel full.
        let (changed_profile, newer) = {
            let mut state = self.state.lock().await;
            let changed_profile = (state.profile.as_ref() != Some(&profile)).then(|| {
                state.profile = Some(profile.clone());
                profile
            });
            let newer =
                if agent.newest_entry_id.is_some() && agent.newest_entry_id != state.newest_entry {
                    let first = state.newest_entry.is_none();
                    state.newest_entry = agent.newest_entry_id.clone();
                    !first
                } else {
                    false
                };
            (changed_profile, newer)
        };
        if let Some(profile) = changed_profile {
            let _ = events.send(ConnectorEvent::Profile(profile)).await;
        }
        newer
    }

    async fn update_typing(&self, events: &mpsc::Sender<ConnectorEvent>) {
        let changed = {
            let mut state = self.state.lock().await;
            let typing = state.running || state.active;
            (state.typing != typing).then(|| {
                state.typing = typing;
                typing
            })
        };
        if let Some(typing) = changed {
            let _ = events.send(ConnectorEvent::Typing(typing)).await;
        }
    }

    /// Emits every message changed since the cursor, then the new
    /// checkpoint.
    async fn sync(&self, hub: &Hub, events: &mpsc::Sender<ConnectorEvent>) -> GrokResult<()> {
        let entries = hub
            .transcript_tail(&self.agent_id, self.settings.tail_limit)
            .await?;
        // `state` is released before the sends; see `apply_agent`.
        let (messages, start, cursor) = {
            let mut state = self.state.lock().await;
            let start = state.cursor;
            if let Some(oldest) = entries.first()
                && start > 0
                && oldest.entry_version > start + 1
                && entries.len() as u32 >= self.settings.tail_limit
            {
                log::warn!(
                    target: "inline::bridge::grokbot",
                    "more than {} entries since the last sync; older ones are skipped",
                    self.settings.tail_limit
                );
            }
            let (messages, cursor) = changed_messages(&entries, start);
            if cursor > start {
                state.cursor = cursor;
            }
            (messages, start, cursor)
        };
        for message in messages {
            let _ = events.send(ConnectorEvent::Message(message)).await;
        }
        if cursor > start {
            let _ = events
                .send(ConnectorEvent::Checkpoint(Checkpoint::at(cursor)))
                .await;
        }
        Ok(())
    }

    async fn find_by_nonce(&self, hub: &Hub, nonce: &str) -> GrokResult<Option<String>> {
        Ok(hub
            .transcript_tail(&self.agent_id, self.settings.tail_limit)
            .await?
            .into_iter()
            .find(|e| e.kind == "message" && e.client_nonce.as_deref() == Some(nonce))
            .map(|e| e.id))
    }

    /// When `text` is one of the options of the question the bot is waiting
    /// on, answers it and returns the id `send` reports. A question already
    /// answered with that option (a retried answer) returns the same id.
    async fn answer_widget(&self, hub: &Hub, text: &str) -> GrokResult<Option<String>> {
        let entries = hub
            .transcript_tail(&self.agent_id, self.settings.tail_limit)
            .await?;
        // Only the newest question counts, and only while nothing was said
        // after it.
        let Some(last) = entries
            .iter()
            .rev()
            .find(|e| e.kind == "message" || e.message_type() == Some("widget"))
        else {
            return Ok(None);
        };
        if last.message_type() != Some("widget") {
            return Ok(None);
        }
        let text = text.trim();
        let Some((_, value)) = last
            .widget_options()
            .into_iter()
            .find(|(label, value)| label.trim() == text || value.trim() == text)
        else {
            return Ok(None);
        };
        let id = format!("{WIDGET_ANSWER_PREFIX}{}", last.id);
        match last.responded_value.as_deref() {
            Some(answer) if answer == value => Ok(Some(id)),
            Some(_) => Ok(None),
            None => {
                hub.respond_to_widget(&self.agent_id, &last.id, &value)
                    .await?;
                Ok(Some(id))
            }
        }
    }

    async fn connected(&self) -> ConnectorResult<Arc<Hub>> {
        self.hub.get().await.map_err(|e| map_error(e, false))
    }
}

/// A start slower than this is logged with where the time went.
const SLOW_START: Duration = Duration::from_secs(10);

/// Keeps the loop alive through a sync failure Grok marks retryable (for
/// example the bot's computer waking up): tries again shortly.
fn retry_later(result: GrokResult<()>, settle: &mut Option<Instant>) -> GrokResult<()> {
    match result {
        Err(GrokError::Rpc {
            retryable: true,
            reason,
            ..
        }) => {
            log::info!(target: "inline::bridge::grokbot", "sync deferred: {reason}");
            *settle = Some(Instant::now() + Duration::from_secs(5));
            Ok(())
        }
        Err(GrokError::Timeout(what)) => {
            log::info!(target: "inline::bridge::grokbot", "sync deferred: {what} timed out");
            *settle = Some(Instant::now() + Duration::from_secs(5));
            Ok(())
        }
        other => other,
    }
}

/// Messages changed since `cursor` and the new cursor. The owner's files
/// ride on their message; a file whose message isn't written yet holds the
/// cursor so the next read shows both together.
fn changed_messages(entries: &[Entry], cursor: u64) -> (Vec<RemoteMessage>, u64) {
    let message_batches: BTreeSet<&str> = entries
        .iter()
        .filter(|e| e.kind == "message")
        .filter_map(|e| e.batch_id.as_deref())
        .collect();
    let mut files: BTreeMap<&str, Vec<&Entry>> = BTreeMap::new();
    for entry in entries.iter().filter(|e| e.kind == "user-attachment") {
        if let Some(batch) = entry.batch_id.as_deref() {
            files.entry(batch).or_default().push(entry);
        }
    }
    let newest = entries.iter().map(|e| e.entry_version).max().unwrap_or(0);
    let mut out: Vec<RemoteMessage> = Vec::new();
    let mut emitted: BTreeSet<String> = BTreeSet::new();
    let mut next = cursor;
    for entry in entries.iter().filter(|e| e.entry_version > cursor) {
        if entry.kind == "user-attachment" {
            let batch = entry.batch_id.as_deref();
            if let Some(batch) = batch.filter(|b| message_batches.contains(b)) {
                // Shown with its message; re-send that if it is older.
                if let Some(message) = entries
                    .iter()
                    .find(|e| e.kind == "message" && e.batch_id.as_deref() == Some(batch))
                    && message.entry_version <= cursor
                    && emitted.insert(message.id.clone())
                    && let Some(mapped) = to_message(message, &files)
                {
                    out.push(mapped);
                }
            } else if entry.entry_version == newest {
                // Its message is probably being written: wait for it.
                break;
            } else if emitted.insert(entry.id.clone())
                && let Some(mapped) = to_message(entry, &files)
            {
                out.push(mapped);
            }
        } else if emitted.insert(entry.id.clone())
            && let Some(mapped) = to_message(entry, &files)
        {
            out.push(mapped);
        }
        next = next.max(entry.entry_version);
    }
    (out, next)
}

/// Maps a transcript entry to a relay message; `None` for entries the owner
/// doesn't need to see (internal events). `files` holds the owner's
/// attachments by batch.
fn to_message(entry: &Entry, files: &BTreeMap<&str, Vec<&Entry>>) -> Option<RemoteMessage> {
    let mut message = RemoteMessage {
        id: entry.id.clone(),
        speaker: Speaker::Agent,
        client_request_id: None,
        text: String::new(),
        files: Vec::new(),
        reply_to: entry.reply_to.clone().or_else(|| {
            // A sent message also carries it inside its body.
            entry
                .message
                .as_ref()
                .and_then(|body| body.get("reply_to"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        }),
        deleted: false,
        agent_reaction: entry
            .reactions
            .iter()
            .find(|r| !r.is_owner())
            .map(|r| r.emoji.clone()),
        owner_reaction: entry
            .reactions
            .iter()
            .rev()
            .find(|r| r.is_owner())
            .map(|r| r.emoji.clone()),
        task_id: None,
        confirmation: None,
        options: Vec::new(),
        revision: entry.entry_version.to_string(),
        turn: entry.request_id.clone(),
    };
    let attachment = |file: &Entry| -> Option<RemoteFile> {
        Some(RemoteFile {
            key: file.id.clone(),
            locator: file.file_path.clone()?,
            name: file.file_name.clone(),
        })
    };
    match entry.kind.as_str() {
        "message" | "user-attachment" => {
            let from_owner = entry.kind == "user-attachment"
                || (entry.role.as_deref() == Some("user")
                    && entry
                        .author
                        .as_ref()
                        .and_then(|a| a.get("kind"))
                        .and_then(Value::as_str)
                        // Seen: `cursor_user` for the owner. Automations and
                        // other non-human senders become notices.
                        .is_none_or(|kind| kind.ends_with("user")));
            message.speaker = if from_owner {
                Speaker::Owner
            } else if entry.role.as_deref() == Some("user") {
                Speaker::System
            } else {
                Speaker::Agent
            };
            message.client_request_id = entry.client_nonce.clone();
            if entry.kind == "user-attachment" {
                message.files.extend(attachment(entry));
            } else {
                message.text = text_of(entry.content.as_ref());
                let batch = entry.batch_id.as_deref().and_then(|b| files.get(b));
                for file in batch.into_iter().flatten() {
                    message.files.extend(attachment(file));
                    // A file added later changes what is shown.
                    if file.entry_version > entry.entry_version {
                        message.revision = file.entry_version.to_string();
                    }
                }
            }
        }
        "send-message" => {
            let body = entry.message.as_ref()?;
            match entry.message_type() {
                Some("text") => message.text = text_of(body.get("content")),
                Some("attachment") => {
                    let file = entry.sent_file()?;
                    message.files.push(RemoteFile {
                        key: "file".into(),
                        locator: file.path,
                        name: file.name,
                    });
                }
                Some("widget") => {
                    let widget = body.get("widget").unwrap_or(&Value::Null);
                    message.text = widget
                        .get("prompt")
                        .and_then(Value::as_str)
                        .unwrap_or("Grok Bot asked a question.")
                        .to_string();
                    match entry.responded_value.as_deref() {
                        Some(answer) => {
                            let label = widget_label(widget, answer).unwrap_or(answer);
                            message.text.push_str(&format!("\n\n_Answered: {label}_"));
                        }
                        None => message.options = widget_labels(widget),
                    }
                }
                Some("listener-connect") => {
                    let platform = body
                        .get("platform")
                        .and_then(Value::as_str)
                        .unwrap_or("an app");
                    message.text =
                        format!("Grok Bot asks you to connect {platform}. Open Grok Bot to do it.");
                }
                _ => {
                    let text = text_of(body.get("content"));
                    message.text = if text.trim().is_empty() {
                        "Grok Bot sent something the bridge can't show yet. Open Grok Bot to see it."
                            .into()
                    } else {
                        text
                    };
                }
            }
        }
        _ => return None,
    }
    if message.text.trim().is_empty() && message.options.is_empty() && message.files.is_empty() {
        return None;
    }
    Some(message)
}

fn widget_labels(widget: &Value) -> Vec<String> {
    widget
        .get("options")
        .and_then(Value::as_array)
        .map(|options| {
            options
                .iter()
                .filter_map(|o| {
                    o.get("label")
                        .or_else(|| o.get("value"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn widget_label<'a>(widget: &'a Value, value: &str) -> Option<&'a str> {
    widget
        .get("options")?
        .as_array()?
        .iter()
        .find(|o| o.get("value").and_then(Value::as_str) == Some(value))?
        .get("label")?
        .as_str()
}

/// MIME type from a file name, for files Grok doesn't type.
fn mime_for_name(name: &str) -> Option<&'static str> {
    let extension = name.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match extension.as_str() {
        "txt" | "log" => "text/plain",
        "md" | "markdown" => "text/markdown",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "html" | "htm" => "text/html",
        "json" => "application/json",
        "xml" => "application/xml",
        "yaml" | "yml" => "application/yaml",
        "pdf" => "application/pdf",
        "zip" => "application/zip",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        _ => return None,
    })
}

fn map_error(error: GrokError, sending: bool) -> ConnectorError {
    let kind = if error.is_auth() {
        FailureKind::NeedsLogin
    } else {
        match &error {
            GrokError::Closed | GrokError::Timeout(_) if sending => FailureKind::Uncertain,
            GrokError::Rpc {
                retryable: false, ..
            } if sending => FailureKind::Rejected,
            _ => FailureKind::Transient,
        }
    };
    ConnectorError::new(kind, error.to_string())
}

impl Connector for GrokAgentConnector {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            reactions: true,
            send_files: true,
            max_file_bytes: MAX_FILE_BYTES,
            edits: false,
            turns: true,
            reply_threads: false,
            interrupt: true,
        }
    }

    fn run<'a>(
        &'a self,
        checkpoint: Option<String>,
        events: mpsc::Sender<ConnectorEvent>,
    ) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            let result = self.sync_loop(checkpoint, &events).await;
            {
                let mut state = self.state.lock().await;
                state.running = false;
                state.active = false;
            }
            self.update_typing(&events).await;
            match result {
                Ok(()) => Ok(()),
                Err(error) => {
                    let mapped = map_error(error, false);
                    self.set_status(mapped.message.clone());
                    let health = if mapped.kind == FailureKind::NeedsLogin {
                        ConnectorHealth::NeedsLogin(mapped.message.clone())
                    } else {
                        ConnectorHealth::Degraded(mapped.message.clone())
                    };
                    let _ = events.send(ConnectorEvent::Health(health)).await;
                    Err(mapped)
                }
            }
        })
    }

    fn send<'a>(&'a self, message: &'a OutboundMessage) -> BoxFuture<'a, ConnectorResult<String>> {
        Box::pin(async move {
            if message.text.trim().is_empty() && message.file.is_none() {
                return Err(ConnectorError::new(
                    FailureKind::Rejected,
                    "nothing to send",
                ));
            }
            let hub = self.connected().await?;
            // An option picked in Inline answers the bot's question.
            if message.file.is_none() && message.reply_to.is_none() {
                match self.answer_widget(&hub, &message.text).await {
                    Ok(Some(id)) => {
                        let mut state = self.state.lock().await;
                        // Only recent answers are ever looked up again.
                        if state.answered.len() >= 256 {
                            state.answered.clear();
                        }
                        state
                            .answered
                            .insert(message.request_id.clone(), id.clone());
                        return Ok(id);
                    }
                    Ok(None) => {}
                    Err(error) => return Err(map_error(error, true)),
                }
            }
            let mut attachments = Vec::new();
            if let Some(file) = &message.file {
                if file.bytes.len() > MAX_FILE_BYTES {
                    return Err(ConnectorError::new(
                        FailureKind::Rejected,
                        "the file is too large for Grok Bot",
                    ));
                }
                let name = if file.name.trim().is_empty() {
                    "file".to_string()
                } else {
                    file.name.clone()
                };
                // Stored by content hash, so a retried upload is the same file.
                let path = hub
                    .upload_attachment(&self.agent_id, &name, &file.bytes)
                    .await
                    .map_err(|e| map_error(e, false))?;
                attachments.push((path, name));
            }
            hub.send_prompt(
                &self.agent_id,
                &message.text,
                &message.request_id,
                message.reply_to.as_deref(),
                &attachments,
            )
            .await
            .map_err(|e| map_error(e, true))?;
            // Accepted. The id shows once the message is in the transcript,
            // which can take a moment while the bot's computer wakes.
            let deadline = Instant::now() + self.settings.send_confirm;
            loop {
                if let Ok(Some(id)) = self.find_by_nonce(&hub, &message.request_id).await {
                    return Ok(id);
                }
                if Instant::now() >= deadline {
                    return Err(ConnectorError::new(
                        FailureKind::Uncertain,
                        "Grok Bot accepted the message but hasn't shown it yet",
                    ));
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        })
    }

    fn find_sent<'a>(
        &'a self,
        request_id: &'a str,
        _reply_to: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<Option<String>>> {
        Box::pin(async move {
            if let Some(id) = self.state.lock().await.answered.get(request_id) {
                return Ok(Some(id.clone()));
            }
            let hub = self.connected().await?;
            self.find_by_nonce(&hub, request_id)
                .await
                .map_err(|e| map_error(e, false))
        })
    }

    fn interrupt(&self) -> BoxFuture<'_, ConnectorResult<bool>> {
        Box::pin(async move {
            let hub = self.connected().await?;
            hub.interrupt_run(&self.agent_id)
                .await
                .map_err(|error| map_error(error, false))
        })
    }

    fn mark_read<'a>(&'a self, _message_id: &'a str) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            let hub = self.connected().await?;
            hub.mark_agent_read(&self.agent_id)
                .await
                .map_err(|error| map_error(error, false))
        })
    }

    fn set_reaction<'a>(
        &'a self,
        message_id: &'a str,
        emoji: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            if message_id.starts_with(WIDGET_ANSWER_PREFIX) {
                return Err(ConnectorError::new(
                    FailureKind::Rejected,
                    "an answer to a question can't take a reaction",
                ));
            }
            let hub = self.connected().await?;
            let entry = hub
                .transcript_tail(&self.agent_id, self.settings.tail_limit)
                .await
                .map_err(|e| map_error(e, false))?
                .into_iter()
                .find(|e| e.id == message_id)
                .ok_or_else(|| {
                    ConnectorError::new(FailureKind::Rejected, "the message is too old to react to")
                })?;
            // Grok toggles; Inline keeps one reaction per person. Clear the
            // owner's others, then add the new one if it isn't there.
            let mine: Vec<&str> = entry
                .reactions
                .iter()
                .filter(|r| r.is_owner())
                .map(|r| r.emoji.as_str())
                .collect();
            for old in mine.iter().filter(|old| Some(**old) != emoji) {
                hub.toggle_reaction(&self.agent_id, message_id, old)
                    .await
                    .map_err(|e| map_error(e, false))?;
            }
            if let Some(emoji) = emoji
                && !mine.contains(&emoji)
            {
                hub.toggle_reaction(&self.agent_id, message_id, emoji)
                    .await
                    .map_err(|e| map_error(e, false))?;
            }
            Ok(())
        })
    }

    fn fetch_file<'a>(
        &'a self,
        _message_id: &'a str,
        file: &'a RemoteFile,
    ) -> BoxFuture<'a, ConnectorResult<Option<FileData>>> {
        Box::pin(async move {
            let hub = self.connected().await?;
            let Some((bytes, mime)) = hub
                .read_attachment(&self.agent_id, &file.locator, MAX_FILE_BYTES)
                .await
                .map_err(|e| map_error(e, false))?
            else {
                return Ok(None);
            };
            let name = file
                .name
                .clone()
                .filter(|n| !n.trim().is_empty())
                .or_else(|| file.locator.rsplit('/').next().map(str::to_owned))
                .unwrap_or_else(|| "file".into());
            let mime = mime
                .filter(|m| m.contains('/') && m != "application/octet-stream")
                .or_else(|| mime_for_name(&name).map(str::to_owned))
                .unwrap_or_else(|| "application/octet-stream".into());
            Ok(Some(FileData { mime, name, bytes }))
        })
    }

    fn answer_confirmation<'a>(
        &'a self,
        _message_id: &'a str,
        _key: &'a str,
        _accept: bool,
    ) -> BoxFuture<'a, ConnectorResult<ConfirmationAnswer>> {
        Box::pin(async {
            Ok(ConfirmationAnswer::NotApplied(
                "answer this in Grok Bot".into(),
            ))
        })
    }

    fn describe(&self) -> BoxFuture<'_, String> {
        Box::pin(async move {
            let status = self.status.lock().map(|s| s.clone()).unwrap_or_default();
            format!("Grok bot {}: {status}", crate::redact_id(&self.agent_id))
        })
    }

    fn fetch_avatar<'a>(
        &'a self,
        locator: &'a str,
    ) -> BoxFuture<'a, ConnectorResult<Option<FileData>>> {
        Box::pin(async move {
            if locator.starts_with("picture:") {
                let hub = self.connected().await?;
                let agent = hub
                    .list_agents()
                    .await
                    .map_err(|e| map_error(e, false))?
                    .into_iter()
                    .find(|a| a.id == self.agent_id);
                return Ok(agent
                    .and_then(|a| a.avatar_data_url)
                    .and_then(|url| crate::avatar::decode_data_url(&url))
                    .or_else(|| self.avatars.default_avatar()));
            }
            Ok(self.avatars.render(locator))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::parse_entries;
    use serde_json::json;

    fn entries(value: Value) -> Vec<Entry> {
        parse_entries(&json!({ "entries": value }))
    }

    #[test]
    fn maps_owner_agent_widget_and_skips_events() {
        let list = entries(json!([
            {"kind": "message", "id": "u1", "role": "user", "content": "ping", "clientNonce": "req-1", "author": {"kind": "cursor_user", "name": "Mo"}, "entryVersion": 1},
            {"kind": "send-message", "id": "a1", "message": {"type": "text", "content": "pong"}, "entryVersion": 2},
            {"kind": "send-message", "id": "w1", "message": {"type": "widget", "widget": {"prompt": "Which?", "options": [{"label": "Red", "value": "r"}, {"label": "Blue", "value": "b"}], "allowCustom": true}}, "entryVersion": 3},
            {"kind": "send-message", "id": "w2", "message": {"type": "widget", "widget": {"prompt": "Ok?", "options": [{"label": "Yes", "value": "y"}]}}, "respondedValue": "y", "entryVersion": 4},
            {"kind": "event", "id": "e1", "event": {"type": "automation-changed"}, "entryVersion": 5},
            {"kind": "message", "id": "s1", "role": "user", "content": "daily check-in", "author": {"kind": "automation"}, "entryVersion": 6}
        ]));
        let (messages, cursor) = changed_messages(&list, 0);
        assert_eq!(cursor, 6);
        assert_eq!(messages.len(), 5);
        assert_eq!(messages[0].speaker, Speaker::Owner);
        assert_eq!(messages[0].client_request_id.as_deref(), Some("req-1"));
        assert_eq!(messages[1].speaker, Speaker::Agent);
        assert_eq!(messages[1].text, "pong");
        assert_eq!(messages[2].options, ["Red", "Blue"]);
        assert!(messages[3].options.is_empty());
        assert!(messages[3].text.ends_with("_Answered: Yes_"));
        assert_eq!(messages[4].speaker, Speaker::System);
        assert_eq!(messages[1].revision, "2");
    }

    #[test]
    fn owner_files_ride_on_their_message_and_wait_for_it() {
        let attachment = json!({"kind": "user-attachment", "id": "t5ua0", "file_path": "/home/box/a/x.txt", "file_name": "note.txt", "clientNonce": "n", "batchId": "b", "entryVersion": 20});
        // The file is written first; its message isn't there yet: hold.
        let (messages, cursor) = changed_messages(&entries(json!([attachment.clone()])), 19);
        assert!(messages.is_empty());
        assert_eq!(cursor, 19);
        let list = entries(json!([
            attachment,
            {"kind": "message", "id": "t5u", "role": "user", "content": "see file", "clientNonce": "n", "batchId": "b", "entryVersion": 21},
            {"kind": "send-message", "id": "t5s1", "message": {"type": "attachment", "url": "file:///home/box/assets/e.txt", "file_name": "echo.txt"}, "entryVersion": 22}
        ]));
        let (messages, cursor) = changed_messages(&list, 19);
        assert_eq!(cursor, 22);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].id, "t5u");
        assert_eq!(messages[0].speaker, Speaker::Owner);
        assert_eq!(messages[0].client_request_id.as_deref(), Some("n"));
        assert_eq!(
            messages[0].files,
            [RemoteFile {
                key: "t5ua0".into(),
                locator: "/home/box/a/x.txt".into(),
                name: Some("note.txt".into())
            }]
        );
        assert_eq!(messages[1].speaker, Speaker::Agent);
        assert_eq!(messages[1].files[0].locator, "/home/box/assets/e.txt");
        assert_eq!(messages[1].files[0].name.as_deref(), Some("echo.txt"));
        // A file with no message, once later entries exist, stands alone.
        let lone = entries(json!([
            {"kind": "user-attachment", "id": "u9", "file_path": "/p", "batchId": "z", "entryVersion": 30},
            {"kind": "send-message", "id": "s9", "message": {"type": "text", "content": "got it"}, "entryVersion": 31}
        ]));
        let (messages, cursor) = changed_messages(&lone, 29);
        assert_eq!(cursor, 31);
        assert_eq!(messages[0].id, "u9");
        assert_eq!(messages[0].files.len(), 1);
    }

    #[test]
    fn replies_and_turns_are_read_as_grok_bot_writes_them() {
        // As seen live: an owner reply, then two queued messages answered in
        // the later one's turn; the answer replies under the thread's root.
        let list = entries(json!([
            {"kind": "message", "id": "t6u", "role": "user", "content": "a", "replyTo": "t4u", "requestId": "r6", "author": {"kind": "cursor_user"}, "entryVersion": 15},
            {"kind": "message", "id": "t7u", "role": "user", "content": "b", "requestId": "r7", "author": {"kind": "cursor_user"}, "entryVersion": 16},
            {"kind": "send-message", "id": "t7s0", "message": {"type": "text", "content": "alpha-1", "reply_to": "t4u"}, "replyTo": "t4u", "requestId": "r7", "entryVersion": 17},
            {"kind": "send-message", "id": "t7s1", "message": {"type": "text", "content": "bravo-1", "reply_to": "t5u"}, "requestId": "r7", "entryVersion": 18},
            {"kind": "send-message", "id": "tbs0", "message": {"type": "text", "content": "hello"}, "entryVersion": 19}
        ]));
        let (messages, _) = changed_messages(&list, 0);
        let got: Vec<_> = messages
            .iter()
            .map(|m| (m.id.as_str(), m.reply_to.as_deref(), m.turn.as_deref()))
            .collect();
        assert_eq!(
            got,
            [
                ("t6u", Some("t4u"), Some("r6")),
                ("t7u", None, Some("r7")),
                ("t7s0", Some("t4u"), Some("r7")),
                // Only inside the body: still a reply.
                ("t7s1", Some("t5u"), Some("r7")),
                ("tbs0", None, None),
            ]
        );
    }

    #[test]
    fn untyped_files_get_a_type_from_their_name() {
        assert_eq!(mime_for_name("reply.TXT"), Some("text/plain"));
        assert_eq!(mime_for_name("chart.png"), Some("image/png"));
        assert_eq!(mime_for_name("archive"), None);
        assert_eq!(mime_for_name("data.bin"), None);
    }

    #[test]
    fn reactions_map_to_owner_and_agent() {
        let list = entries(json!([
            {"kind": "send-message", "id": "a", "message": {"type": "text", "content": "hi"}, "reactions": [{"emoji": "🔥", "by": "agent"}, {"emoji": "👍", "by": "me"}], "entryVersion": 2}
        ]));
        let (messages, _) = changed_messages(&list, 0);
        assert_eq!(messages[0].owner_reaction.as_deref(), Some("👍"));
        assert_eq!(messages[0].agent_reaction.as_deref(), Some("🔥"));
    }

    /// The snapshots of one recorded turn. The last ones come after its
    /// messages, and nothing else ever said that it stopped composing.
    #[tokio::test]
    async fn work_ends_when_the_turn_does() {
        let connector = GrokAgentConnector::new(
            Arc::new(SharedHub::new("no-session".into())),
            "agent".into(),
            GrokSettings::default(),
            Arc::new(Avatars::new("no-kit".into(), None)),
        );
        let (events, mut seen) = mpsc::channel(64);
        for (running, composing) in [
            (false, false),
            (true, false),
            (true, true),
            (true, false),
            (true, true),
            (false, false),
            (false, false),
        ] {
            let agent: Agent = serde_json::from_value(json!({
                "id": "agent",
                "name": "Grok",
                "isRunningTurn": running,
                "isComposingMessage": composing,
            }))
            .unwrap();
            connector.apply_agent(&agent, &events, &mut None).await;
        }
        drop(events);
        let mut typing = Vec::new();
        while let Some(event) = seen.recv().await {
            if let ConnectorEvent::Typing(active) = event {
                typing.push(active);
            }
        }
        assert_eq!(typing, [true, false]);
    }

    #[test]
    fn checkpoint_round_trips_and_rejects_other_versions() {
        assert_eq!(Checkpoint::parse(Some(&Checkpoint::at(42))), Some(42));
        assert_eq!(Checkpoint::parse(Some(r#"{"cursor":3,"v":0}"#)), None);
        assert_eq!(Checkpoint::parse(None), None);
    }

    #[test]
    fn send_errors_keep_delivery_certainty() {
        assert_eq!(
            map_error(GrokError::Closed, true).kind,
            FailureKind::Uncertain
        );
        assert_eq!(
            map_error(GrokError::Closed, false).kind,
            FailureKind::Transient
        );
        let rejected = GrokError::Rpc {
            method: "sendPrompt".into(),
            reason: "not accepted".into(),
            retryable: false,
        };
        assert_eq!(map_error(rejected, true).kind, FailureKind::Rejected);
        let busy = GrokError::Rpc {
            method: "sendPrompt".into(),
            reason: "box_hibernated".into(),
            retryable: true,
        };
        assert_eq!(map_error(busy, true).kind, FailureKind::Transient);
        assert_eq!(
            map_error(GrokError::NeedsLogin("x".into()), true).kind,
            FailureKind::NeedsLogin
        );
    }
}

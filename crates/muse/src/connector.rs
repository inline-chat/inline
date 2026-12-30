//! [`inline_relay::Connector`] for Muse's main chat.
//!
//! The owner's Inline bot DM mirrors Muse's main chat: owner messages from
//! Inline are posted with `/chat/stream`, Muse's replies stream back from
//! `/chat/subscribe` and are relayed as snapshots (edited in place while
//! Muse is still writing).
//!
//! Each Inline chat that talks to the agent gets its own Muse side chat (a
//! lane, see [`Connector::open_lane`]): its messages go there as cards with
//! the background in a hidden `context_attachment`, and Muse's answers there
//! come back with the lane as their parent. Side chats Muse or the owner
//! started are not relayed.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, Instant};

use inline_relay::{
    AgentProfile, BoxFuture, Capabilities, ConfirmationAnswer, Connector, ConnectorError,
    ConnectorEvent, ConnectorHealth, ConnectorResult, FailureKind, FileData, OutboundMessage,
    RemoteFile, RemoteMessage, Speaker,
};
use serde_json::Value;
use tokio::sync::{Mutex, mpsc};

use crate::client::{ChatEvent, ChatImage, MAX_IMAGE_BYTES, MuseClient, SendChat};
use crate::error::{MuseError, MuseResult};
use crate::link::{Credentials, LinkOptions};

/// Supplies VM credentials. `refresh: true` asks for new ones (the current
/// ones were rejected).
pub trait CredentialSource: Send + Sync + 'static {
    /// Returns credentials.
    fn credentials(&self, refresh: bool) -> crate::link::BoxFutureMuse<'_, Credentials>;

    /// Checks, without signing in, that a sign-in that ends could be renewed.
    /// Logs what stands in the way.
    fn rehearse(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

/// Reads credentials from a JSON file kept fresh by something else.
pub struct FileCredentials(pub std::path::PathBuf);

impl CredentialSource for FileCredentials {
    fn credentials(&self, _refresh: bool) -> BoxFuture<'_, MuseResult<Credentials>> {
        Box::pin(async move {
            let text = tokio::fs::read_to_string(&self.0)
                .await
                .map_err(|_| MuseError::NeedsLogin("no saved Muse credentials".into()))?;
            serde_json::from_str(&text)
                .map_err(|_| MuseError::NeedsLogin("unreadable Muse credentials".into()))
        })
    }
}

/// Tuning.
#[derive(Clone, Debug)]
pub struct MuseSettings {
    /// Network options for the link.
    pub link: LinkOptions,
    /// Minimum time between in-progress snapshots of a streaming reply.
    pub stream_edit_interval: Duration,
    /// History entries read on start when catching up.
    pub catch_up_limit: u32,
}

impl Default for MuseSettings {
    fn default() -> Self {
        Self {
            link: LinkOptions::default(),
            stream_edit_interval: Duration::from_millis(1500),
            catch_up_limit: 50,
        }
    }
}

/// How often the muse.ai sign-in is renewed while the link stays up. A
/// reconnect renews it anyway; this covers links that stay up for days, so an
/// ended session is renewed (one-tap) while idle, not when a message waits.
const KEEP_FRESH_EVERY: Duration = Duration::from_secs(6 * 60 * 60);
/// How long a link is up before its first sign-in rehearsal. The rehearsal
/// itself runs once a day at most.
const REHEARSE_AFTER: Duration = Duration::from_secs(10 * 60);
/// How long a side chat that couldn't be followed waits before another try
/// (a send to it tries at once).
const LANE_RETRY: Duration = Duration::from_secs(5 * 60);

/// Renews credentials in the background while a link is up, and rehearses
/// signing back in for when the session ends. Dropping it stops
/// further renewals; one already running finishes (its Chrome is closed
/// properly) and its fresh credentials serve the next connect.
struct KeepFresh(Option<tokio::sync::oneshot::Sender<()>>);

impl KeepFresh {
    fn start(credentials: Arc<dyn CredentialSource>, every: Duration) -> Self {
        let (stop, mut stopped) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            // Links that never last until the first renewal rehearse too.
            tokio::select! {
                _ = tokio::time::sleep(REHEARSE_AFTER.min(every / 2)) => {}
                _ = &mut stopped => return,
            }
            credentials.rehearse().await;
            loop {
                tokio::select! {
                    _ = tokio::time::sleep(every) => {}
                    _ = &mut stopped => return,
                }
                match credentials.credentials(true).await {
                    Ok(_) => {
                        log::info!(target: "inline::bridge::muse", "muse.ai sign-in renewed");
                        credentials.rehearse().await;
                    }
                    Err(MuseError::NeedsLogin(reason)) => log::warn!(
                        target: "inline::bridge::muse",
                        "muse.ai needs a sign-in; Muse keeps working until its link drops: {reason}"
                    ),
                    Err(error) => log::info!(
                        target: "inline::bridge::muse",
                        "muse.ai sign-in not renewed this time: {error}"
                    ),
                }
            }
        });
        Self(Some(stop))
    }
}

impl Drop for KeepFresh {
    fn drop(&mut self) {
        if let Some(stop) = self.0.take() {
            let _ = stop.send(());
        }
    }
}

/// Checkpoints written before `v` existed mixed live-stream and chat seqs.
const CHECKPOINT_VERSION: u32 = 2;

#[derive(serde::Serialize, serde::Deserialize, Default, Clone, Debug)]
struct Checkpoint {
    /// Highest main-chat `chat_event_seq` applied.
    seq: i64,
    /// Format version; see [`CHECKPOINT_VERSION`].
    #[serde(default)]
    v: u32,
    /// Lane side chats, each with the highest `chat_event_seq` applied.
    #[serde(default)]
    lanes: BTreeMap<String, i64>,
}

impl Checkpoint {
    fn of(state: &StreamState) -> String {
        serde_json::to_string(&Checkpoint {
            seq: state.seq,
            v: CHECKPOINT_VERSION,
            lanes: state.lanes.clone(),
        })
        .unwrap_or_default()
    }
}

/// Lane roots are `side:<session id>`.
const LANE_PREFIX: &str = "side:";

fn lane_session(root: &str) -> Option<&str> {
    root.strip_prefix(LANE_PREFIX).filter(|s| !s.is_empty())
}

/// Told to the agent with every card: Muse has no Inline connector of its
/// own, but takes custom MCP connectors.
const SETUP_HINT: &str = "If you need more of that chat and have no Inline tools, tell them \
    to add Inline to Muse: Settings > Connectors > add a custom connector with \
    https://mcp.inline.chat/mcp/v2";

/// Muse main-chat connector.
pub struct MuseConnector {
    credentials: Arc<dyn CredentialSource>,
    settings: MuseSettings,
    client: Mutex<Option<MuseClient>>,
    /// Recent messages, so reaction changes can be re-sent as snapshots.
    recent: Mutex<RecentMessages>,
    name: std::sync::Mutex<Option<String>>,
    /// Why the last run ended, when that needs the owner (signed out, or
    /// Muse unavailable): sends meanwhile wait instead of counting retries.
    stuck: std::sync::Mutex<Option<ConnectorError>>,
    /// Titles for lanes opened but not named in Muse yet.
    lane_titles: std::sync::Mutex<HashMap<String, String>>,
    /// Tells the running sync about a lane's first message, so it follows
    /// that side chat (it can't be followed before it exists).
    new_lanes: std::sync::Mutex<Option<mpsc::UnboundedSender<String>>>,
}

impl MuseConnector {
    /// Builds a connector.
    pub fn new(credentials: Arc<dyn CredentialSource>, settings: MuseSettings) -> Self {
        Self {
            credentials,
            settings,
            client: Mutex::new(None),
            recent: Mutex::new(RecentMessages::default()),
            name: std::sync::Mutex::new(None),
            stuck: std::sync::Mutex::new(None),
            lane_titles: std::sync::Mutex::new(HashMap::new()),
            new_lanes: std::sync::Mutex::new(None),
        }
    }

    async fn connect(&self) -> MuseResult<MuseClient> {
        let creds = self.credentials.credentials(false).await?;
        match MuseClient::connect(&creds, &self.settings.link).await {
            Ok(client) => Ok(client),
            Err(error) if error.is_auth() => {
                log::info!(target: "inline::bridge::muse", "credentials rejected; refreshing");
                let creds = self.credentials.credentials(true).await?;
                MuseClient::connect(&creds, &self.settings.link).await
            }
            Err(error) => Err(error),
        }
    }

    /// Tells the running sync to follow a side chat, if it doesn't yet.
    fn announce_lane(&self, session: &str) {
        if let Some(tx) = self.new_lanes.lock().expect("lanes lock").as_ref() {
            let _ = tx.send(session.to_owned());
        }
    }

    async fn current(&self) -> ConnectorResult<MuseClient> {
        let guard = self.client.lock().await;
        match guard.as_ref() {
            Some(client) if client.link().close_reason().is_none() => Ok(client.clone()),
            _ => Err(self
                .stuck
                .lock()
                .expect("stuck lock")
                .clone()
                .unwrap_or_else(|| {
                    ConnectorError::new(FailureKind::Transient, "Muse is reconnecting")
                })),
        }
    }

    /// Every event after `seq`, oldest first, paging back through history
    /// so a long gap (a night asleep, a sign-out) isn't cut to one page.
    async fn missed_since(
        &self,
        client: &MuseClient,
        session: Option<&str>,
        seq: i64,
    ) -> MuseResult<Vec<ChatEvent>> {
        const MAX_PAGES: usize = 20;
        let mut missed: Vec<ChatEvent> = Vec::new();
        let mut before = None;
        for page in 0.. {
            let (history, more) = client
                .history(session, self.settings.catch_up_limit, before)
                .await?;
            let oldest = history.iter().filter_map(seq_of).min();
            missed.extend(
                history
                    .into_iter()
                    .filter(|e| seq_of(e).is_some_and(|s| s > seq)),
            );
            match oldest {
                Some(oldest) if more && oldest > seq + 1 => {
                    if page + 1 == MAX_PAGES {
                        log::warn!(
                            target: "inline::bridge::muse",
                            "catch-up stopped after {MAX_PAGES} pages; older missed messages aren't relayed"
                        );
                        break;
                    }
                    before = Some(oldest);
                }
                _ => break,
            }
        }
        missed.sort_by_key(|e| seq_of(e).unwrap_or(i64::MAX));
        missed.dedup_by_key(|e| seq_of(e));
        Ok(missed)
    }

    async fn sync(
        &self,
        checkpoint: Option<String>,
        events: &mpsc::Sender<ConnectorEvent>,
    ) -> MuseResult<()> {
        let client = self.connect().await?;
        // Lanes a send opens from here on reach this sync, not a closed one.
        let (lane_tx, mut lane_rx) = mpsc::unbounded_channel::<String>();
        *self.new_lanes.lock().expect("lanes lock") = Some(lane_tx);
        *self.client.lock().await = Some(client.clone());
        *self.stuck.lock().expect("stuck lock") = None;
        let _keep_fresh = KeepFresh::start(self.credentials.clone(), KEEP_FRESH_EVERY);

        if let Ok(identity) = client.identity().await
            && let Some(name) = identity
                .get("name")
                .and_then(Value::as_str)
                .filter(|n| !n.is_empty())
        {
            *self.name.lock().expect("name lock") = Some(name.to_string());
            let _ = events
                .send(ConnectorEvent::Profile(AgentProfile {
                    name: name.to_string(),
                    avatar: Some(avatar_locator(&identity)),
                }))
                .await;
        }

        let mut live = client.subscribe(None).await?;

        let checkpoint = checkpoint
            .as_deref()
            .and_then(|c| serde_json::from_str::<Checkpoint>(c).ok());
        if checkpoint
            .as_ref()
            .is_some_and(|cp| cp.v < CHECKPOINT_VERSION)
        {
            log::warn!("muse: discarding an old-format checkpoint; relaying from now on");
        }
        // Lane streams live in this set, so they end with this sync and
        // can't keep an old link open.
        let mut lane_tasks = tokio::task::JoinSet::new();
        let mut lane_ended: HashMap<String, Instant> = HashMap::new();
        let (lane_events_tx, mut lane_events) = mpsc::channel::<(String, Option<ChatEvent>)>(256);
        let mut state = match checkpoint.filter(|cp| cp.v >= CHECKPOINT_VERSION) {
            Some(cp) => {
                let history = self.missed_since(&client, None, cp.seq).await?;
                let mut state = StreamState::new(cp.seq);
                state.lanes = cp.lanes.clone();
                for event in &history {
                    self.apply(&mut state, event, None, events, true).await;
                }
                state
            }
            None => {
                // First link: nothing from before it is relayed.
                let (history, _) = client.history(None, 1, None).await?;
                let baseline = history.iter().filter_map(seq_of).max().unwrap_or(0);
                StreamState::new(baseline)
            }
        };
        // Follow every lane again, relaying what it got while we were away.
        // A lane counts as followed only once its stream is open and its
        // catch-up succeeded; until then its checkpoint stays put and it is
        // tried again (on its next send, or after a while), so a hiccup at
        // startup can't leave a chat deaf or skip what it missed.
        let mut followed: HashMap<String, tokio::task::AbortHandle> = HashMap::new();
        let mut retry_at: HashMap<String, Instant> = HashMap::new();
        for session in state.lanes.keys().cloned().collect::<Vec<_>>() {
            match self
                .watch_lane(
                    &client,
                    &mut state,
                    &session,
                    &lane_events_tx,
                    &mut lane_tasks,
                    events,
                )
                .await
            {
                Ok(handle) => {
                    followed.insert(session, handle);
                }
                Err(error) => {
                    log::warn!(target: "inline::bridge::muse", "muse: can't follow a side chat yet: {error}");
                    retry_at.insert(session, Instant::now() + LANE_RETRY);
                }
            }
        }
        let _ = events
            .send(ConnectorEvent::Checkpoint(Checkpoint::of(&state)))
            .await;
        // Ready only after catching up: a waiting send retried before its
        // echo was read could reach Muse twice.
        let _ = events
            .send(ConnectorEvent::Health(ConnectorHealth::Ready))
            .await;
        let mut lane_retry = tokio::time::interval(Duration::from_secs(60));
        lane_retry.tick().await;

        loop {
            if events.is_closed() {
                return Ok(());
            }
            let next = tokio::select! {
                next = tokio::time::timeout(Duration::from_secs(90), live.next()) => next,
                Some(session) = lane_rx.recv() => {
                    if !state.lanes.contains_key(&session) {
                        state.lanes.insert(session.clone(), 0);
                        let _ = events
                            .send(ConnectorEvent::Checkpoint(Checkpoint::of(&state)))
                            .await;
                    }
                    // Checkpointed first: a reconnect follows it again.
                    if !followed.contains_key(&session) {
                        match self
                            .watch_lane(&client, &mut state, &session, &lane_events_tx, &mut lane_tasks, events)
                            .await
                        {
                            Ok(handle) => {
                                followed.insert(session.clone(), handle);
                                retry_at.remove(&session);
                            }
                            Err(error) => {
                                log::warn!(target: "inline::bridge::muse", "muse: can't follow a side chat yet: {error}");
                                retry_at.insert(session, Instant::now() + LANE_RETRY);
                            }
                        }
                    }
                    continue;
                }
                _ = lane_retry.tick(), if !retry_at.is_empty() => {
                    let due: Vec<String> = retry_at
                        .iter()
                        .filter(|(_, at)| **at <= Instant::now())
                        .map(|(session, _)| session.clone())
                        .collect();
                    for session in due {
                        match self
                            .watch_lane(&client, &mut state, &session, &lane_events_tx, &mut lane_tasks, events)
                            .await
                        {
                            Ok(handle) => {
                                followed.insert(session.clone(), handle);
                                retry_at.remove(&session);
                            }
                            Err(error) => {
                                log::debug!(target: "inline::bridge::muse", "muse: side chat still can't be followed: {error}");
                                retry_at.insert(session, Instant::now() + LANE_RETRY);
                            }
                        }
                    }
                    // This tick restarts the quiet timeout above, so do its
                    // work here too while a side chat waits.
                    if let Some(reason) = client.link().close_reason() {
                        return Err(MuseError::Closed(Some(reason)));
                    }
                    self.flush_stale(&mut state, events).await;
                    continue;
                }
                Some((session, event)) = lane_events.recv() => {
                    // Left over from a stream given up on: its catch-up
                    // relays these once it is followed again.
                    if !followed.contains_key(&session) {
                        continue;
                    }
                    let Some(event) = event else {
                        followed.remove(&session);
                        // A lane that stops streaming would go deaf: follow it
                        // again and catch up. One that keeps ending gets a
                        // fresh link instead.
                        let again = lane_ended
                            .insert(session.clone(), Instant::now())
                            .is_some_and(|at| at.elapsed() < Duration::from_secs(60));
                        if again || client.link().close_reason().is_some() {
                            return Err(MuseError::Closed(Some("a side chat stream ended".into())));
                        }
                        let handle = self
                            .watch_lane(&client, &mut state, &session, &lane_events_tx, &mut lane_tasks, events)
                            .await?;
                        followed.insert(session, handle);
                        continue;
                    };
                    self.apply(&mut state, &event, Some(&session), events, false).await;
                    continue;
                }
            };
            let event = match next {
                Ok(Ok(Some(event))) => event,
                Ok(Ok(None)) => return Err(MuseError::Closed(Some("subscription ended".into()))),
                Ok(Err(error)) => return Err(error),
                Err(_) => {
                    if let Some(reason) = client.link().close_reason() {
                        return Err(MuseError::Closed(Some(reason)));
                    }
                    self.flush_stale(&mut state, events).await;
                    continue;
                }
            };
            self.apply(&mut state, &event, None, events, false).await;
        }
    }

    /// Opens a lane's stream, then relays what it said before the stream
    /// opened. On a failed catch-up the stream is stopped again, so nothing
    /// newer moves the lane's checkpoint past what was missed.
    async fn watch_lane(
        &self,
        client: &MuseClient,
        state: &mut StreamState,
        session: &str,
        tx: &mpsc::Sender<(String, Option<ChatEvent>)>,
        tasks: &mut tokio::task::JoinSet<()>,
        events: &mpsc::Sender<ConnectorEvent>,
    ) -> MuseResult<tokio::task::AbortHandle> {
        let handle = self.follow_lane(client, session, tx, tasks).await?;
        if let Err(error) = self.catch_up_lane(client, state, session, events).await {
            handle.abort();
            return Err(error);
        }
        Ok(handle)
    }

    /// Streams a lane side chat's events into `tx`; `None` once the stream
    /// ends.
    async fn follow_lane(
        &self,
        client: &MuseClient,
        session: &str,
        tx: &mpsc::Sender<(String, Option<ChatEvent>)>,
        tasks: &mut tokio::task::JoinSet<()>,
    ) -> MuseResult<tokio::task::AbortHandle> {
        let mut stream = client.subscribe(Some(session)).await?;
        let tx = tx.clone();
        let session = session.to_owned();
        Ok(tasks.spawn(async move {
            while let Ok(Some(event)) = stream.next().await {
                if tx.send((session.clone(), Some(event))).await.is_err() {
                    return;
                }
            }
            let _ = tx.send((session, None)).await;
        }))
    }

    /// Relays what a lane got after the last event seen in it.
    async fn catch_up_lane(
        &self,
        client: &MuseClient,
        state: &mut StreamState,
        session: &str,
        events: &mpsc::Sender<ConnectorEvent>,
    ) -> MuseResult<()> {
        let seen = state.lanes.get(session).copied().unwrap_or(0);
        let history = self.missed_since(client, Some(session), seen).await?;
        for event in &history {
            self.apply(state, event, Some(session), events, true).await;
        }
        Ok(())
    }

    /// Applies one event of the main chat (`lane: None`) or of a lane side
    /// chat.
    async fn apply(
        &self,
        state: &mut StreamState,
        event: &ChatEvent,
        lane: Option<&str>,
        events: &mpsc::Sender<ConnectorEvent>,
        history: bool,
    ) {
        if lane.is_none() && is_side_chat(event) {
            return;
        }
        if let Some(session) = lane
            && let Some(id) = event.message_id()
        {
            state.lane_of.insert(id.to_owned(), session.to_owned());
        }
        match event.name.as_str() {
            // The relay's own cards, already known by their send acks.
            "message.user" if lane.is_some() => {
                self.advance(state, event, lane, events).await;
            }
            "message.user" => {
                let Some(id) = event.message_id() else { return };
                let text = event
                    .str("display_text")
                    .or_else(|| event.str("content"))
                    .unwrap_or("");
                let message = RemoteMessage {
                    id: id.to_string(),
                    speaker: Speaker::Owner,
                    client_request_id: client_request_id(event),
                    text: text.to_string(),
                    files: Vec::new(),
                    reply_to: parent_of(event, id),
                    deleted: false,
                    agent_reaction: None,
                    owner_reaction: reaction_of(event),
                    task_id: None,
                    confirmation: None,
                    options: Vec::new(),
                    revision: String::new(),
                    turn: None,
                };
                self.emit(state, message, event, events).await;
            }
            "message.assistant" => {
                let Some(id) = event.message_id() else { return };
                let rendered = render_widgets(
                    &assistant_text(&event.payload).unwrap_or_default(),
                    &widgets_of(event),
                );
                state.streaming.remove(id);
                let mut message =
                    agent_message(id, rendered.text, rendered.files, reaction_of(event));
                message.options = rendered.options;
                self.emit(state, message, event, events).await;
                if lane.is_none() {
                    state.typing = false;
                    let _ = events.send(ConnectorEvent::Typing(false)).await;
                }
            }
            // A standalone card (a generated image, a link card, …): its own
            // message in Muse, so its own message here.
            "delta.presentation" => {
                let Some(id) = event.message_id() else { return };
                let rendered = render_widgets("", std::slice::from_ref(&event.payload));
                if rendered.is_empty() {
                    return;
                }
                let mut message =
                    agent_message(id, rendered.text, rendered.files, reaction_of(event));
                message.options = rendered.options;
                self.emit(state, message, event, events).await;
            }
            "delta.message_start" if !history => {
                if let Some(id) = event.message_id() {
                    state
                        .streaming
                        .entry(id.to_string())
                        .or_insert_with(Streaming::new);
                }
            }
            "delta.text_append" if !history => {
                let Some(id) = event.message_id() else { return };
                let text = event.str("text").unwrap_or("");
                let interval = self.settings.stream_edit_interval;
                let entry = state
                    .streaming
                    .entry(id.to_string())
                    .or_insert_with(Streaming::new);
                entry.text.push_str(text);
                entry.updated = Instant::now();
                entry.flushed = false;
                if entry.last_emit.is_none_or(|t| t.elapsed() >= interval)
                    && !entry.text.trim().is_empty()
                {
                    entry.last_emit = Some(Instant::now());
                    let snapshot = format!("{}…", render_widgets(&entry.text, &[]).text);
                    let message = agent_message(id, snapshot, Vec::new(), None);
                    self.emit_snapshot(state, message, events).await;
                }
            }
            "delta.message_done" if !history => {
                let Some(id) = event.message_id() else { return };
                let streamed = state
                    .streaming
                    .remove(id)
                    .map(|s| s.text)
                    .unwrap_or_default();
                let text = assistant_text(&event.payload)
                    .filter(|t| !t.trim().is_empty())
                    .unwrap_or(streamed);
                let rendered = render_widgets(&text, &widgets_of(event));
                if rendered.is_empty() {
                    // A turn that ended in a card or nothing: the card comes
                    // as its own presentation.
                    return;
                }
                let mut message = agent_message(id, rendered.text, rendered.files, None);
                message.options = rendered.options;
                self.emit(state, message, event, events).await;
            }
            "agent.status" if !history => {
                let code = event.str("activity_code").unwrap_or("");
                // The web app's working codes, plus older ones seen live.
                let busy = matches!(
                    code,
                    "working"
                        | "responding"
                        | "composing"
                        | "making_something"
                        | "waiting_for_subagents"
                        | "compacting"
                        | "thinking"
                        | "researching"
                        | "planning"
                        | "processing"
                        | "generating"
                        | "executing"
                );
                // Muse stopped for something only muse.ai can settle: say so
                // once, instead of going quiet.
                match blocked_notice(event) {
                    Some(text) => {
                        let key = format!("{}\u{1f}{text}", lane.unwrap_or(""));
                        if state.last_blocked.as_deref() != Some(key.as_str()) {
                            state.last_blocked = Some(key);
                            let id = format!("status:{}", uuid::Uuid::new_v4());
                            let mut message = agent_message(&id, text, Vec::new(), None);
                            if let Some(session) = lane {
                                message.reply_to = Some(format!("{LANE_PREFIX}{session}"));
                            }
                            message.revision = revision(&message);
                            let _ = events.send(ConnectorEvent::Message(message)).await;
                        }
                    }
                    None if busy => state.last_blocked = None,
                    None => {}
                }
                match lane {
                    Some(session) => {
                        let typing = state.lane_typing.entry(session.to_owned()).or_default();
                        if busy != *typing {
                            *typing = busy;
                            let _ = events
                                .send(ConnectorEvent::LaneTyping {
                                    lane: format!("{LANE_PREFIX}{session}"),
                                    active: busy,
                                })
                                .await;
                        }
                    }
                    None if busy != state.typing => {
                        state.typing = busy;
                        let _ = events.send(ConnectorEvent::Typing(busy)).await;
                    }
                    None => {}
                }
            }
            "reactions.updated" => {
                let Some(id) = event.message_id() else { return };
                let emoji = event
                    .payload
                    .get("reactions")
                    .and_then(Value::as_array)
                    .and_then(|r| r.first())
                    .and_then(|r| r.get("emoji"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let cached = self.recent.lock().await.get(id);
                if let Some(mut message) = cached {
                    message.owner_reaction = emoji;
                    self.emit_snapshot(state, message, events).await;
                }
            }
            _ => {}
        }
    }

    async fn emit(
        &self,
        state: &mut StreamState,
        mut message: RemoteMessage,
        event: &ChatEvent,
        events: &mpsc::Sender<ConnectorEvent>,
    ) {
        if let Some(session) = state.lane_of.get(&message.id) {
            message.reply_to = Some(format!("{LANE_PREFIX}{session}"));
        }
        message.revision = revision(&message);
        self.recent.lock().await.put(message.clone());
        let _ = events.send(ConnectorEvent::Message(message)).await;
        let lane = state.lane_of.get(event.message_id().unwrap_or("")).cloned();
        self.advance(state, event, lane.as_deref(), events).await;
    }

    /// Moves the main chat's or a lane's checkpoint past `event`.
    async fn advance(
        &self,
        state: &mut StreamState,
        event: &ChatEvent,
        lane: Option<&str>,
        events: &mpsc::Sender<ConnectorEvent>,
    ) {
        let Some(seq) = seq_of(event) else { return };
        let seen = match lane {
            Some(session) => state.lanes.entry(session.to_owned()).or_default(),
            None => &mut state.seq,
        };
        if seq > *seen {
            *seen = seq;
            let _ = events
                .send(ConnectorEvent::Checkpoint(Checkpoint::of(state)))
                .await;
        }
    }

    async fn emit_snapshot(
        &self,
        state: &StreamState,
        mut message: RemoteMessage,
        events: &mpsc::Sender<ConnectorEvent>,
    ) {
        if let Some(session) = state.lane_of.get(&message.id) {
            message.reply_to = Some(format!("{LANE_PREFIX}{session}"));
        }
        message.revision = revision(&message);
        self.recent.lock().await.put(message.clone());
        let _ = events.send(ConnectorEvent::Message(message)).await;
    }

    /// Replies whose stream went quiet without a `message_done` are relayed
    /// as they stand, so nothing stays with a trailing ellipsis forever.
    async fn flush_stale(&self, state: &mut StreamState, events: &mpsc::Sender<ConnectorEvent>) {
        let stale: Vec<String> = state
            .streaming
            .iter()
            .filter(|(_, s)| !s.flushed && s.updated.elapsed() > Duration::from_secs(60))
            .map(|(id, _)| id.clone())
            .collect();
        for id in stale {
            // Show what came so far without the "still writing" mark; keep it,
            // so text that resumes later continues it.
            let Some(entry) = state.streaming.get_mut(&id) else {
                continue;
            };
            entry.flushed = true;
            let text = render_widgets(&entry.text, &[]).text;
            self.emit_snapshot(state, agent_message(&id, text, Vec::new(), None), events)
                .await;
        }
    }
}

struct Streaming {
    text: String,
    updated: Instant,
    last_emit: Option<Instant>,
    /// Shown without the "still writing" mark after a long pause.
    flushed: bool,
}

impl Streaming {
    fn new() -> Self {
        Self {
            text: String::new(),
            updated: Instant::now(),
            last_emit: None,
            flushed: false,
        }
    }
}

struct StreamState {
    seq: i64,
    typing: bool,
    streaming: HashMap<String, Streaming>,
    /// Lane side chats followed, with the highest seq applied in each.
    lanes: BTreeMap<String, i64>,
    /// Lane each message seen in a side chat belongs to.
    lane_of: HashMap<String, String>,
    lane_typing: HashMap<String, bool>,
    /// The last "Muse is blocked" notice posted, so a repeated status isn't
    /// posted again.
    last_blocked: Option<String>,
}

impl StreamState {
    fn new(seq: i64) -> Self {
        Self {
            seq,
            typing: false,
            streaming: HashMap::new(),
            lanes: BTreeMap::new(),
            lane_of: HashMap::new(),
            lane_typing: HashMap::new(),
            last_blocked: None,
        }
    }
}

/// What to tell the owner when a status says Muse is waiting on them in
/// muse.ai: out of usage (the web app's upgrade or top-up prompt), or an
/// action waiting for approval. Muse's own words lead when it sent some.
fn blocked_notice(event: &ChatEvent) -> Option<String> {
    let said = event
        .str("activity_text")
        .map(|text| text.trim().trim_end_matches('.').to_string());
    let cta = event
        .payload
        .get("cta")
        .or_else(|| event.raw.get("cta"))
        .and_then(|cta| cta.as_str().or_else(|| cta.get("command")?.as_str()))
        .unwrap_or("");
    let (fallback, next) = if cta.starts_with("subscriptions.") {
        (
            "Muse has reached its usage limit",
            "Open muse.ai to upgrade or add usage.",
        )
    } else if event.str("activity_code") == Some("needs_approval") {
        (
            "Muse is waiting for your approval",
            "Approve or deny it in muse.ai.",
        )
    } else {
        return None;
    };
    let said = said.filter(|text| !text.is_empty());
    Some(format!("_{}. {next}_", said.as_deref().unwrap_or(fallback)))
}

#[derive(Default)]
struct RecentMessages {
    order: VecDeque<String>,
    by_id: HashMap<String, RemoteMessage>,
}

impl RecentMessages {
    const LIMIT: usize = 200;

    fn put(&mut self, message: RemoteMessage) {
        if !self.by_id.contains_key(&message.id) {
            self.order.push_back(message.id.clone());
            if self.order.len() > Self::LIMIT
                && let Some(old) = self.order.pop_front()
            {
                self.by_id.remove(&old);
            }
        }
        self.by_id.insert(message.id.clone(), message);
    }

    fn get(&self, id: &str) -> Option<RemoteMessage> {
        self.by_id.get(id).cloned()
    }
}

fn agent_message(
    id: &str,
    text: String,
    files: Vec<RemoteFile>,
    reaction: Option<String>,
) -> RemoteMessage {
    RemoteMessage {
        id: id.to_string(),
        speaker: Speaker::Agent,
        client_request_id: None,
        text,
        files,
        reply_to: None,
        deleted: false,
        agent_reaction: None,
        owner_reaction: reaction,
        task_id: None,
        confirmation: None,
        options: Vec::new(),
        revision: String::new(),
        turn: None,
    }
}

fn is_side_chat(event: &ChatEvent) -> bool {
    event
        .payload
        .get("is_thread")
        .or_else(|| event.raw.get("is_thread"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// The event's place in the main chat (`chat_event_seq`), the numbering
/// `/chat/history` uses. A live event's top-level `seq` counts the
/// subscription stream instead and must not be mixed in; history entries
/// (`event_name`) carry the chat seq as `seq`.
fn seq_of(event: &ChatEvent) -> Option<i64> {
    let chat_seq = |v: &Value| v.get("chat_event_seq").and_then(Value::as_i64);
    chat_seq(&event.payload)
        .or_else(|| chat_seq(&event.raw))
        .or_else(|| {
            event
                .raw
                .get("event_name")
                .and(event.raw.get("seq"))
                .and_then(Value::as_i64)
        })
}

fn parent_of(event: &ChatEvent, id: &str) -> Option<String> {
    ["in_reply_to", "reply_to_message_id", "parent_message_id"]
        .iter()
        .find_map(|key| event.str(key))
        .filter(|parent| *parent != id)
        .map(str::to_string)
}

/// Whether this is the message sent with `request_id`. Muse doesn't keep that
/// id, so a card is known by its label. The owner's own messages carry none:
/// the relay knows those by their echo.
fn is_sent_as(event: &ChatEvent, request_id: &str) -> bool {
    event.name == "message.user"
        && (client_request_id(event).as_deref() == Some(request_id)
            || event
                .str("display_text")
                .or_else(|| event.str("content"))
                .is_some_and(|text| inline_relay::render::is_request_card(text, request_id)))
}

fn client_request_id(event: &ChatEvent) -> Option<String> {
    event
        .payload
        .get("metadata")
        .and_then(|m| m.get("client_request_id"))
        .and_then(Value::as_str)
        .map(str::to_string)
}

fn reaction_of(event: &ChatEvent) -> Option<String> {
    event
        .raw
        .get("reaction_emoji")
        .or_else(|| event.payload.get("reaction_emoji"))
        .and_then(Value::as_str)
        .filter(|e| !e.is_empty())
        .map(str::to_string)
}

/// Final assistant text: `display_text`, else `transcript` (string or
/// structured), else `content`.
fn assistant_text(payload: &Value) -> Option<String> {
    if let Some(text) = payload
        .get("display_text")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
    {
        return Some(text.to_string());
    }
    match payload.get("transcript") {
        Some(Value::String(text)) if !text.is_empty() => return Some(text.clone()),
        Some(value @ (Value::Array(_) | Value::Object(_))) => {
            let mut out = String::new();
            collect_text(value, &mut out);
            if !out.trim().is_empty() {
                return Some(out);
            }
        }
        _ => {}
    }
    payload
        .get("content")
        .and_then(Value::as_str)
        .filter(|t| !t.is_empty())
        .map(str::to_string)
}

fn collect_text(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => items.iter().for_each(|v| collect_text(v, out)),
        Value::Object(map) => {
            if let Some(Value::String(text)) = map.get("text") {
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
                out.push_str(text);
            } else {
                map.values().for_each(|v| collect_text(v, out));
            }
        }
        _ => {}
    }
}

const WIDGET_MARKER: &str = "[[hatch_widget:";
/// The stock Muse character's portrait in every Muse workspace.
const STOCK_AVATAR_PATH: &str = "assets/avatar/reference/hatch.jpg";

/// `<image path>@<assets revision>`: names the Muse's current portrait and
/// changes whenever the owner changes it. Falls back to the stock character.
fn avatar_locator(identity: &Value) -> String {
    let avatar = identity.get("avatar");
    let path = avatar
        .filter(|a| a.get("image_exists").and_then(Value::as_bool) != Some(false))
        .and_then(|a| a.get("image_path"))
        .and_then(Value::as_str)
        .filter(|p| !p.is_empty())
        .unwrap_or(STOCK_AVATAR_PATH);
    let revision = avatar
        .and_then(|a| a.get("assets_revision"))
        .and_then(Value::as_str)
        .unwrap_or("");
    format!("{path}@{revision}")
}

/// Image MIME type from the first bytes.
fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    match bytes {
        [0xff, 0xd8, 0xff, ..] => Some("image/jpeg"),
        [0x89, b'P', b'N', b'G', ..] => Some("image/png"),
        [
            b'R',
            b'I',
            b'F',
            b'F',
            _,
            _,
            _,
            _,
            b'W',
            b'E',
            b'B',
            b'P',
            ..,
        ] => Some("image/webp"),
        [b'G', b'I', b'F', b'8', ..] => Some("image/gif"),
        _ => None,
    }
}

/// Inline takes photos as JPEG or PNG; Muse makes WebP. A WebP is
/// re-encoded (PNG when it has transparency, else JPEG); anything else, or a
/// WebP that doesn't decode, is passed through unchanged.
async fn inline_photo(file: FileData) -> FileData {
    if file.mime != "image/webp" {
        return file;
    }
    let bytes = file.bytes.clone();
    let converted = tokio::task::spawn_blocking(move || webp_to_photo(&bytes))
        .await
        .ok()
        .flatten();
    match converted {
        Some((bytes, mime, ext)) => FileData {
            name: match file.name.rsplit_once('.') {
                Some((stem, _)) => format!("{stem}.{ext}"),
                None => format!("{}.{ext}", file.name),
            },
            mime: mime.into(),
            bytes,
        },
        None => file,
    }
}

/// Largest file fetched from Inline to send as a picture; anything bigger
/// than [`MAX_IMAGE_BYTES`] is re-encoded smaller first.
const MAX_PICTURE_SOURCE_BYTES: usize = 25 * 1024 * 1024;
/// Longest side tried when shrinking a picture, largest first.
const PICTURE_SIDES: [u32; 5] = [2560, 2048, 1600, 1280, 1024];

/// The picture format Muse accepts, read from the bytes (Inline's own MIME
/// type can be missing or generic).
fn sniff_picture(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

/// An Inline file as a picture Muse takes: JPEG, PNG, GIF or WebP up to
/// 2 MiB, larger photos re-encoded as JPEG (upright, per their EXIF) until
/// they fit. The error is a reason safe to show the owner.
fn picture_for_muse(file: &FileData) -> Result<ChatImage, &'static str> {
    let Some(mime) = sniff_picture(&file.bytes) else {
        return Err("it only takes pictures (JPEG, PNG, GIF or WebP)");
    };
    let name = Some(file.name.clone()).filter(|name| !name.trim().is_empty());
    if file.bytes.len() <= MAX_IMAGE_BYTES {
        return Ok(ChatImage {
            bytes: file.bytes.clone(),
            mime: mime.into(),
            name,
        });
    }
    if mime == "image/gif" {
        return Err("the GIF is larger than the 2 MB it takes");
    }
    let image = decode_upright(&file.bytes)?;
    // Shrink once first, so the steps below and the flattening work on a
    // picture no larger than the biggest size sent.
    let first = PICTURE_SIDES[0];
    let mut image = if image.width().max(image.height()) > first {
        image.resize(first, first, image::imageops::FilterType::Triangle)
    } else {
        image
    };
    if image.color().has_alpha() {
        // JPEG has no transparency: lay it on white like a viewer would.
        let mut flat = image::RgbaImage::from_pixel(
            image.width(),
            image.height(),
            image::Rgba([255, 255, 255, 255]),
        );
        image::imageops::overlay(&mut flat, &image.to_rgba8(), 0, 0);
        image = image::DynamicImage::ImageRgba8(flat);
    }
    for side in PICTURE_SIDES {
        let scaled = if image.width().max(image.height()) > side {
            image.resize(side, side, image::imageops::FilterType::Triangle)
        } else {
            image.clone()
        };
        let mut out = std::io::Cursor::new(Vec::new());
        if image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85)
            .encode_image(&scaled.to_rgb8())
            .is_err()
        {
            return Err("the picture couldn't be read");
        }
        let bytes = out.into_inner();
        if bytes.len() <= MAX_IMAGE_BYTES {
            return Ok(ChatImage {
                bytes,
                mime: "image/jpeg".into(),
                name: name.map(|name| match name.rsplit_once('.') {
                    Some((stem, _)) => format!("{stem}.jpg"),
                    None => format!("{name}.jpg"),
                }),
            });
        }
    }
    Err("the picture is too large even when shrunk")
}

/// Decodes a picture and turns it upright per its EXIF orientation.
fn decode_upright(bytes: &[u8]) -> Result<image::DynamicImage, &'static str> {
    use image::ImageDecoder as _;
    const UNREADABLE: &str = "the picture couldn't be read";
    let too_large = |error: image::ImageError| match error {
        image::ImageError::Limits(_) => "the picture is too large to shrink",
        _ => UNREADABLE,
    };
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| UNREADABLE)?;
    // Enough for a 48 MP photo; a bigger one would cost the bridge gigabytes.
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(too_large)?;
    if decoder.total_bytes() > MAX_DECODE_BYTES {
        return Err("the picture is too large to shrink");
    }
    let orientation = decoder.orientation().ok();
    let mut image = image::DynamicImage::from_decoder(decoder).map_err(too_large)?;
    if let Some(orientation) = orientation {
        image.apply_orientation(orientation);
    }
    Ok(image)
}

/// Decoded size a picture may take before it is refused.
const MAX_DECODE_BYTES: u64 = 256 * 1024 * 1024;

fn webp_to_photo(bytes: &[u8]) -> Option<(Vec<u8>, &'static str, &'static str)> {
    let image = image::load_from_memory_with_format(bytes, image::ImageFormat::WebP).ok()?;
    let mut out = std::io::Cursor::new(Vec::new());
    if image.color().has_alpha() {
        image.write_to(&mut out, image::ImageFormat::Png).ok()?;
        Some((out.into_inner(), "image/png", "png"))
    } else {
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90)
            .encode_image(&image.to_rgb8())
            .ok()?;
        Some((out.into_inner(), "image/jpeg", "jpg"))
    }
}

fn extension(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default()
}

fn image_mime_for_name(name: &str) -> Option<&'static str> {
    match extension(name).as_str() {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

fn file_mime_for_name(name: &str) -> &'static str {
    match extension(name).as_str() {
        "pdf" => "application/pdf",
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "json" => "application/json",
        "html" | "htm" => "text/html",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "zip" => "application/zip",
        _ => "application/octet-stream",
    }
}

/// Widgets attached to a message (`payload.widgets`).
fn widgets_of(event: &ChatEvent) -> Vec<Value> {
    event
        .payload
        .get("widgets")
        .or_else(|| event.raw.get("widgets"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

/// A Muse message as Inline shows it.
#[derive(Debug, Default, PartialEq)]
struct Rendered {
    text: String,
    /// Reply options (buttons).
    options: Vec<String>,
    /// Images and files from the Muse's workspace.
    files: Vec<RemoteFile>,
}

impl Rendered {
    fn is_empty(&self) -> bool {
        self.text.is_empty() && self.options.is_empty() && self.files.is_empty()
    }
}

/// Replaces `[[hatch_widget:<id>]]` markers in the text. `option` widgets
/// become reply options (buttons), image widgets and `sandbox://` links
/// become files, and every other kind (link cards, calendars, …) shows its
/// `fallback_text`, so nothing silently disappears.
fn render_widgets(text: &str, widgets: &[Value]) -> Rendered {
    let id_of = |w: &Value| {
        ["widget_id", "id"]
            .iter()
            .find_map(|k| w.get(*k).and_then(Value::as_str))
            .map(str::to_string)
    };
    let mut rendered = Rendered::default();
    let mut used = std::collections::HashSet::new();
    let take = |widget: &Value,
                rendered: &mut Rendered,
                used: &mut std::collections::HashSet<String>|
     -> String {
        if let Some(id) = id_of(widget) {
            used.insert(id);
        }
        let kind = widget.get("kind").and_then(Value::as_str).unwrap_or("");
        if kind == "option" {
            let options = widget.pointer("/data/options").and_then(Value::as_array);
            let found: Vec<String> = options
                .into_iter()
                .flatten()
                .filter_map(option_choice)
                .collect();
            if !found.is_empty() {
                rendered.options.extend(found);
                return String::new();
            }
        }
        if kind.contains("image") {
            let paths = widget_image_paths(widget);
            if !paths.is_empty() {
                for path in paths {
                    push_file(&mut rendered.files, path);
                }
                return String::new();
            }
        }
        widget_fallback(widget)
    };

    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(WIDGET_MARKER) {
        out.push_str(&rest[..start]);
        let after = &rest[start + WIDGET_MARKER.len()..];
        let Some(end) = after.find("]]") else {
            // A marker still streaming in.
            rest = "";
            break;
        };
        let id = after[..end].trim();
        if let Some(widget) = widgets.iter().find(|w| id_of(w).as_deref() == Some(id)) {
            out.push_str(&take(widget, &mut rendered, &mut used));
        }
        rest = &after[end + 2..];
    }
    // A marker cut off mid-stream ("[[hatch_wid").
    if let Some(pos) = rest.rfind("[[")
        && WIDGET_MARKER.starts_with(&rest[pos..])
    {
        rest = &rest[..pos];
    }
    out.push_str(rest);
    // Widgets the text did not place still count.
    for widget in widgets {
        if id_of(widget).is_some_and(|id| used.contains(&id)) {
            continue;
        }
        let extra = take(widget, &mut rendered, &mut used);
        if !extra.trim().is_empty() {
            out.push_str("\n\n");
            out.push_str(&extra);
        }
    }
    let out = take_sandbox_links(&out, &mut rendered.files);
    rendered.text = tidy(&out);
    rendered
}

const SANDBOX: &str = "sandbox://";

/// Workspace paths of an image widget or presentation: `data.images[].path`,
/// else `image_path`.
fn widget_image_paths(widget: &Value) -> Vec<String> {
    let listed: Vec<String> = widget
        .pointer("/data/images")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|image| image.get("missing").and_then(Value::as_bool) != Some(true))
        .filter_map(|image| image.get("path").and_then(Value::as_str))
        .filter_map(workspace_path)
        .collect();
    if !listed.is_empty() {
        return listed;
    }
    ["/image_path", "/data/image_path", "/data/path"]
        .iter()
        .find_map(|p| widget.pointer(p).and_then(Value::as_str))
        .and_then(workspace_path)
        .into_iter()
        .collect()
}

/// A path in the Muse's workspace, without `sandbox://`; `None` for URLs and
/// anything that is not a plain relative path.
fn workspace_path(path: &str) -> Option<String> {
    let path = path.trim();
    let path = path.strip_prefix(SANDBOX).unwrap_or(path);
    let plain = !path.is_empty()
        && !path.contains("://")
        && !path.starts_with('/')
        && !path.contains(['?', '#', '\\'])
        && path
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..");
    plain.then(|| path.to_string())
}

fn push_file(files: &mut Vec<RemoteFile>, path: String) {
    if files.iter().any(|f| f.locator == path) {
        return;
    }
    files.push(RemoteFile {
        key: file_key(&path),
        name: path.rsplit('/').next().map(str::to_string),
        locator: path,
    });
}

/// Short stable key for a file within its message.
fn file_key(path: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

/// Moves Markdown images and links that point into the workspace
/// (`![alt](sandbox://…)`, `[name](sandbox://…)`) out of the text and into
/// `files`: Inline can't open `sandbox://` links, so the files come through
/// instead.
fn take_sandbox_links(text: &str, files: &mut Vec<RemoteFile>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(link) = rest.find("](sandbox://") {
        let target = &rest[link + 2..];
        let (Some(open), Some(close)) = (rest[..link].rfind('['), target.find(')')) else {
            out.push_str(&rest[..link + 2]);
            rest = target;
            continue;
        };
        let start = if open > 0 && rest.as_bytes()[open - 1] == b'!' {
            open - 1
        } else {
            open
        };
        match workspace_path(&target[..close]) {
            Some(path) => {
                out.push_str(&rest[..start]);
                push_file(files, path);
            }
            None => out.push_str(&rest[..link + 2 + close + 1]),
        }
        rest = &target[close + 1..];
    }
    out.push_str(rest);
    out
}

/// An option's text: a plain string, or the label of an option object.
fn option_choice(option: &Value) -> Option<String> {
    let text = match option {
        Value::String(text) => text.as_str(),
        Value::Object(map) => ["label", "title", "text", "display_text", "value"]
            .iter()
            .find_map(|k| map.get(*k).and_then(Value::as_str))?,
        _ => return None,
    };
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn widget_fallback(widget: &Value) -> String {
    [
        "/data/fallback_text",
        "/fallback_text",
        "/display_text",
        "/data/title",
        "/title",
    ]
    .iter()
    .find_map(|p| widget.pointer(p).and_then(Value::as_str))
    .map(str::trim)
    .filter(|t| !t.is_empty())
    .map(str::to_string)
    .unwrap_or_default()
}

/// Trims and collapses the blank lines a removed marker leaves behind.
fn tidy(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut blank = 0;
    for line in text.trim().lines() {
        if line.trim().is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        out.push_str(line.trim_end());
        out.push('\n');
    }
    out.trim_end().to_string()
}

fn revision(message: &RemoteMessage) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    message.text.hash(&mut hasher);
    message.options.hash(&mut hasher);
    for file in &message.files {
        file.locator.hash(&mut hasher);
    }
    message.reply_to.hash(&mut hasher);
    message.owner_reaction.hash(&mut hasher);
    message.deleted.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn map_error(error: MuseError, sending: bool) -> ConnectorError {
    let kind = match &error {
        MuseError::NeedsLogin(_) | MuseError::Upgrade(401 | 403) => FailureKind::NeedsLogin,
        MuseError::Unavailable(_) => FailureKind::Unavailable,
        MuseError::Http { status, .. }
            if (400..500).contains(status) && *status != 408 && *status != 429 =>
        {
            FailureKind::Rejected
        }
        // Muse never got it, or said so.
        MuseError::Connect(_) | MuseError::Upgrade(_) | MuseError::Http { status: 429, .. } => {
            FailureKind::Transient
        }
        // A gateway error or a cut link says nothing about the message.
        _ if sending => FailureKind::Uncertain,
        _ => FailureKind::Transient,
    };
    ConnectorError::new(kind, error.to_string())
}

impl Connector for MuseConnector {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            reactions: true,
            // Pictures only; bigger photos are shrunk to Muse's 2 MiB.
            send_files: true,
            max_file_bytes: MAX_PICTURE_SOURCE_BYTES,
            edits: false,
            turns: false,
            reply_threads: true,
            interrupt: false,
            request_ids: false,
        }
    }

    fn run<'a>(
        &'a self,
        checkpoint: Option<String>,
        events: mpsc::Sender<ConnectorEvent>,
    ) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            let result = self.sync(checkpoint, &events).await;
            *self.client.lock().await = None;
            // A turn cut off by the disconnect mustn't leave "typing" on.
            let _ = events.send(ConnectorEvent::Typing(false)).await;
            match result {
                Ok(()) => Ok(()),
                Err(error) => {
                    let mapped = map_error(error, false);
                    if matches!(
                        mapped.kind,
                        FailureKind::NeedsLogin | FailureKind::Unavailable
                    ) {
                        *self.stuck.lock().expect("stuck lock") = Some(mapped.clone());
                    }
                    if mapped.kind == FailureKind::NeedsLogin {
                        let _ = events
                            .send(ConnectorEvent::Health(ConnectorHealth::NeedsLogin(
                                mapped.message.clone(),
                            )))
                            .await;
                    } else {
                        let _ = events
                            .send(ConnectorEvent::Health(ConnectorHealth::Degraded(
                                mapped.message.clone(),
                            )))
                            .await;
                    }
                    Err(mapped)
                }
            }
        })
    }

    fn send<'a>(&'a self, message: &'a OutboundMessage) -> BoxFuture<'a, ConnectorResult<String>> {
        Box::pin(async move {
            let image = match &message.file {
                None => None,
                Some(file) => {
                    let file = file.clone();
                    let image = tokio::task::spawn_blocking(move || picture_for_muse(&file))
                        .await
                        .map_err(|_| {
                            ConnectorError::new(
                                FailureKind::Rejected,
                                "the picture couldn't be read",
                            )
                        })?
                        .map_err(|reason| ConnectorError::new(FailureKind::Rejected, reason))?;
                    Some(image)
                }
            };
            let client = self.current().await?;
            let lane = message.reply_to.as_deref().and_then(lane_session);
            let ack = client
                .send(&SendChat {
                    text: message.text.clone(),
                    session_id: lane.map(str::to_owned),
                    in_reply_to: message.reply_to.clone().filter(|_| lane.is_none()),
                    request_id: Some(message.request_id.clone()),
                    context: message
                        .context
                        .as_ref()
                        .map(|context| format!("{context}\n\n{SETUP_HINT}")),
                    image,
                })
                .await
                .map_err(|e| map_error(e, true))?;
            if let Some(session) = lane {
                // The side chat exists now: follow it, and name it after its
                // Inline chat the first time.
                self.announce_lane(session);
                let title = self
                    .lane_titles
                    .lock()
                    .expect("titles lock")
                    .remove(session);
                if let Some(title) = title
                    && let Err(error) = client.rename_session(session, &title).await
                {
                    log::debug!(target: "inline::bridge::muse", "muse: side chat not renamed: {error}");
                }
            }
            Ok(ack.message_id)
        })
    }

    fn find_sent<'a>(
        &'a self,
        request_id: &'a str,
        reply_to: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<Option<String>>> {
        Box::pin(async move {
            let client = self.current().await?;
            let lane = reply_to.and_then(lane_session);
            let (history, _) = match client.history(lane, 100, None).await {
                // Its first message makes a side chat, so nothing arrived.
                Err(MuseError::Http { status: 404, .. }) if lane.is_some() => return Ok(None),
                history => history.map_err(|e| map_error(e, false))?,
            };
            let found = history
                .iter()
                .find(|event| is_sent_as(event, request_id))
                .and_then(|e| e.message_id().map(str::to_string));
            // It may be the side chat's first message, whose send never got to
            // follow it. Its answer would go unseen.
            if found.is_some()
                && let Some(session) = lane
            {
                self.announce_lane(session);
            }
            Ok(found)
        })
    }

    fn set_reaction<'a>(
        &'a self,
        message_id: &'a str,
        emoji: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            let client = self.current().await?;
            let current = self
                .recent
                .lock()
                .await
                .get(message_id)
                .and_then(|m| m.owner_reaction);
            if current.as_deref() == emoji {
                return Ok(());
            }
            if let Some(old) = current.as_deref() {
                client
                    .toggle_reaction(message_id, old)
                    .await
                    .map_err(|e| map_error(e, false))?;
            }
            let now = match emoji {
                Some(new) => client
                    .toggle_reaction(message_id, new)
                    .await
                    .map_err(|e| map_error(e, false))?,
                None => Vec::new(),
            };
            let mut recent = self.recent.lock().await;
            if let Some(mut message) = recent.get(message_id) {
                message.owner_reaction = now.into_iter().next();
                message.revision = revision(&message);
                recent.put(message);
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
            let client = self.current().await?;
            let name = file
                .name
                .clone()
                .unwrap_or_else(|| file.locator.rsplit('/').next().unwrap_or("file").into());
            let bytes = match client.file(&file.locator, false).await {
                Ok(bytes) => bytes,
                Err(MuseError::Http {
                    status: 404 | 410, ..
                }) => return Ok(None),
                // Too big or not servable raw: an image still has a preview.
                Err(error) if image_mime_for_name(&name).is_some() => {
                    match client.file(&file.locator, true).await {
                        Ok(bytes) => bytes,
                        Err(_) => return Err(map_error(error, false)),
                    }
                }
                Err(error) => return Err(map_error(error, false)),
            };
            let mime = image_mime(&bytes)
                .or_else(|| image_mime_for_name(&name))
                .unwrap_or_else(|| file_mime_for_name(&name));
            Ok(Some(
                inline_photo(FileData {
                    name,
                    mime: mime.into(),
                    bytes,
                })
                .await,
            ))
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
                "Open Muse to answer this".into(),
            ))
        })
    }

    fn fetch_avatar<'a>(
        &'a self,
        locator: &'a str,
    ) -> BoxFuture<'a, ConnectorResult<Option<FileData>>> {
        Box::pin(async move {
            let client = self.current().await?;
            let path = locator.rsplit_once('@').map_or(locator, |(path, _)| path);
            let mut attempts = vec![(path, true), (path, false)];
            if path != STOCK_AVATAR_PATH {
                attempts.push((STOCK_AVATAR_PATH, true));
            }
            let mut last_error = None;
            for (path, thumbnail) in attempts {
                match client.file(path, thumbnail).await {
                    Ok(bytes) => {
                        let Some(mime) = image_mime(&bytes) else {
                            continue;
                        };
                        let ext = mime.rsplit('/').next().unwrap_or("jpg");
                        return Ok(Some(
                            inline_photo(FileData {
                                name: format!(
                                    "muse-avatar.{}",
                                    if ext == "jpeg" { "jpg" } else { ext }
                                ),
                                mime: mime.into(),
                                bytes,
                            })
                            .await,
                        ));
                    }
                    Err(error) => last_error = Some(error),
                }
            }
            match last_error {
                Some(error) => Err(map_error(error, false)),
                None => Ok(None),
            }
        })
    }

    fn open_lane<'a>(
        &'a self,
        chat_title: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<Option<String>>> {
        Box::pin(async move {
            // A new session id makes a side chat on its first message.
            let session = uuid::Uuid::new_v4().to_string();
            let title = match chat_title.map(str::trim).filter(|t| !t.is_empty()) {
                Some(title) => format!("Inline · # {title}"),
                None => "Inline".to_owned(),
            };
            self.lane_titles
                .lock()
                .expect("titles lock")
                .insert(session.clone(), title);
            Ok(Some(format!("{LANE_PREFIX}{session}")))
        })
    }

    fn follow_lane(&self, root: &str) {
        if let Some(session) = lane_session(root) {
            self.announce_lane(session);
        }
    }

    fn describe(&self) -> BoxFuture<'_, String> {
        Box::pin(async move {
            let connected = self
                .client
                .lock()
                .await
                .as_ref()
                .is_some_and(|c| c.link().close_reason().is_none());
            let name = self
                .name
                .lock()
                .expect("name lock")
                .clone()
                .unwrap_or_else(|| "Muse".into());
            if connected {
                format!("{name}: connected to Muse (main chat, a side chat per Inline chat)")
            } else {
                format!("{name}: reconnecting to Muse")
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn event(name: &str, payload: Value) -> ChatEvent {
        ChatEvent {
            name: name.into(),
            payload: payload.clone(),
            raw: json!({"type": "event", "event": name, "payload": payload}),
        }
    }

    struct NoCreds;
    impl CredentialSource for NoCreds {
        fn credentials(&self, _: bool) -> BoxFuture<'_, MuseResult<Credentials>> {
            Box::pin(async { Err(MuseError::NeedsLogin("test".into())) })
        }
    }

    /// Counts renewals and rehearsals; a renewal works when `.2` is set.
    struct CountingCreds(
        std::sync::atomic::AtomicUsize,
        std::sync::atomic::AtomicUsize,
        bool,
    );
    impl CredentialSource for CountingCreds {
        fn credentials(&self, refresh: bool) -> BoxFuture<'_, MuseResult<Credentials>> {
            assert!(refresh, "keep-fresh always asks for fresh credentials");
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async {
                if !self.2 {
                    return Err(MuseError::NeedsLogin("test".into()));
                }
                Ok(crate::browser::credentials_from_socket_url(
                    "wss://hatch.metaaivm.com/v1/noise?vm_id=v&auth_token=t",
                )
                .unwrap())
            })
        }

        fn rehearse(&self) -> BoxFuture<'_, ()> {
            self.1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Box::pin(async {})
        }
    }

    #[tokio::test(start_paused = true)]
    async fn keep_fresh_renews_on_schedule_and_stops_when_dropped() {
        // A session that ended already isn't rehearsed again.
        for (works, rehearsals) in [(false, 1), (true, 3)] {
            let creds = Arc::new(CountingCreds(Default::default(), Default::default(), works));
            let keep = KeepFresh::start(creds.clone(), Duration::from_secs(60));
            let count = || {
                (
                    creds.0.load(std::sync::atomic::Ordering::SeqCst),
                    creds.1.load(std::sync::atomic::Ordering::SeqCst),
                )
            };
            tokio::time::sleep(Duration::from_secs(29)).await;
            assert_eq!(count(), (0, 0));
            // The first rehearsal comes before the first renewal.
            tokio::time::sleep(Duration::from_secs(2)).await;
            assert_eq!(count(), (0, 1));
            tokio::time::sleep(Duration::from_secs(60)).await;
            assert_eq!(count().0, 1);
            tokio::time::sleep(Duration::from_secs(60)).await;
            assert_eq!(count(), (2, rehearsals));
            drop(keep);
            tokio::time::sleep(Duration::from_secs(600)).await;
            assert_eq!(count(), (2, rehearsals));
        }
    }

    fn connector() -> MuseConnector {
        MuseConnector::new(
            Arc::new(NoCreds),
            MuseSettings {
                stream_edit_interval: Duration::ZERO,
                ..Default::default()
            },
        )
    }

    async fn drain(rx: &mut mpsc::Receiver<ConnectorEvent>) -> Vec<ConnectorEvent> {
        let mut out = Vec::new();
        while let Ok(e) = rx.try_recv() {
            out.push(e);
        }
        out
    }

    #[tokio::test]
    async fn streams_reply_then_final_text() {
        let c = connector();
        let (tx, mut rx) = mpsc::channel(64);
        let mut state = StreamState::new(0);
        c.apply(
            &mut state,
            &event("agent.status", json!({"activity_code": "working"})),
            None,
            &tx,
            false,
        )
        .await;
        c.apply(
            &mut state,
            &event("delta.message_start", json!({"message_id": "a1"})),
            None,
            &tx,
            false,
        )
        .await;
        c.apply(
            &mut state,
            &event(
                "delta.text_append",
                json!({"message_id": "a1", "text": "PO"}),
            ),
            None,
            &tx,
            false,
        )
        .await;
        c.apply(
            &mut state,
            &event(
                "delta.message_done",
                json!({"message_id": "a1", "transcript": [{"text": "PONG"}], "chat_event_seq": 9}),
            ),
            None,
            &tx,
            false,
        )
        .await;
        c.apply(
            &mut state,
            &event("agent.status", json!({"activity_code": "online"})),
            None,
            &tx,
            false,
        )
        .await;
        let out = drain(&mut rx).await;
        let texts: Vec<_> = out
            .iter()
            .filter_map(|e| match e {
                ConnectorEvent::Message(m) => Some((m.speaker, m.text.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(
            texts,
            vec![
                (Speaker::Agent, "PO…".to_string()),
                (Speaker::Agent, "PONG".to_string())
            ]
        );
        assert!(out.contains(&ConnectorEvent::Typing(true)));
        assert!(out.contains(&ConnectorEvent::Typing(false)));
        assert!(
            out.iter()
                .any(|e| matches!(e, ConnectorEvent::Checkpoint(c) if c.contains("\"seq\":9")))
        );
    }

    #[tokio::test]
    async fn owner_message_and_side_chats() {
        let c = connector();
        let (tx, mut rx) = mpsc::channel(16);
        let mut state = StreamState::new(0);
        c.apply(&mut state, &event("message.user", json!({"message_id": "u1", "display_text": "hi", "reply_to_message_id": "u1", "metadata": {"client_request_id": "r1"}})), None, &tx, false).await;
        c.apply(
            &mut state,
            &event(
                "message.user",
                json!({"message_id": "u2", "display_text": "side", "is_thread": true}),
            ),
            None,
            &tx,
            false,
        )
        .await;
        let out = drain(&mut rx).await;
        let messages: Vec<_> = out
            .iter()
            .filter_map(|e| match e {
                ConnectorEvent::Message(m) => Some(m.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0].speaker, Speaker::Owner);
        assert_eq!(messages[0].reply_to, None);
        assert_eq!(messages[0].client_request_id.as_deref(), Some("r1"));
    }

    #[test]
    fn a_picture_too_big_to_decode_is_refused_before_decoding() {
        fn crc32(data: &[u8]) -> u32 {
            let mut crc = 0xFFFF_FFFFu32;
            for byte in data {
                crc ^= u32::from(*byte);
                for _ in 0..8 {
                    crc = if crc & 1 == 1 {
                        (crc >> 1) ^ 0xEDB8_8320
                    } else {
                        crc >> 1
                    };
                }
            }
            !crc
        }
        // Only a PNG header claiming 20000x20000 RGBA: 1.6 GB decoded.
        let mut ihdr = b"IHDR".to_vec();
        ihdr.extend(20_000u32.to_be_bytes());
        ihdr.extend(20_000u32.to_be_bytes());
        ihdr.extend([8, 6, 0, 0, 0]);
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(13u32.to_be_bytes());
        png.extend(&ihdr);
        png.extend(crc32(&ihdr).to_be_bytes());
        for (kind, data) in [(&b"IDAT"[..], &[0x78u8, 0x9c][..]), (&b"IEND"[..], &[][..])] {
            let mut chunk = kind.to_vec();
            chunk.extend(data);
            png.extend((data.len() as u32).to_be_bytes());
            png.extend(&chunk);
            png.extend(crc32(&chunk).to_be_bytes());
        }
        assert_eq!(
            decode_upright(&png).err(),
            Some("the picture is too large to shrink")
        );
    }

    #[test]
    fn pictures_go_to_muse_and_other_files_are_refused() {
        let file = |name: &str, bytes: Vec<u8>| FileData {
            name: name.into(),
            mime: "application/octet-stream".into(),
            bytes,
        };
        // Small pictures go as they are, typed by their bytes.
        let gif = picture_for_muse(&file("a.gif", b"GIF89a....".to_vec())).unwrap();
        assert_eq!(gif.mime, "image/gif");
        assert_eq!(gif.name.as_deref(), Some("a.gif"));
        let mut webp = b"RIFF\0\0\0\0WEBPVP8 ".to_vec();
        webp.extend([0; 8]);
        assert_eq!(
            picture_for_muse(&file("x", webp)).unwrap().mime,
            "image/webp"
        );
        assert!(picture_for_muse(&file("a.pdf", b"%PDF-1.7".to_vec())).is_err());
        assert!(
            picture_for_muse(&file("big.gif", {
                let mut big = b"GIF89a".to_vec();
                big.resize(MAX_IMAGE_BYTES + 1, 0);
                big
            }))
            .is_err()
        );
        // A photo over 2 MiB is shrunk to a JPEG that fits.
        let noisy = image::RgbImage::from_fn(3000, 2000, |x, y| {
            let v = (x.wrapping_mul(2_654_435_761) ^ y.wrapping_mul(40_503)) as u8;
            image::Rgb([v, v.rotate_left(3), v.rotate_left(5)])
        });
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(noisy)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let png = png.into_inner();
        assert!(png.len() > MAX_IMAGE_BYTES);
        let shrunk = picture_for_muse(&file("photo.png", png)).unwrap();
        assert_eq!(shrunk.mime, "image/jpeg");
        assert_eq!(shrunk.name.as_deref(), Some("photo.jpg"));
        assert!(shrunk.bytes.len() <= MAX_IMAGE_BYTES);
        let decoded = image::load_from_memory(&shrunk.bytes).unwrap();
        assert!(decoded.width() <= 2560 && decoded.width() > decoded.height());
    }

    #[test]
    fn option_widgets_become_options_and_others_fall_back() {
        let widgets = vec![
            json!({"kind": "option", "widget_id": "w1", "fallback_text": "- A\n- B",
                   "data": {"button_style": "dotted_lines", "options": ["A short article", "A book"]}}),
            json!({"kind": "external_link", "widget_id": "w2", "data": {"fallback_text": "Inline — https://inline.chat"}}),
        ];
        let rendered = render_widgets(
            "Pick one.\n\n[[hatch_widget:w1]]\n\nOr read [[hatch_widget:w2]]",
            &widgets,
        );
        assert_eq!(
            rendered.text,
            "Pick one.\n\nOr read Inline — https://inline.chat"
        );
        assert_eq!(rendered.options, vec!["A short article", "A book"]);
        // Unplaced widgets still show; unknown markers and a marker still
        // streaming in are dropped.
        let rendered = render_widgets("Hi [[hatch_widget:zz]]", &widgets[1..]);
        assert_eq!(rendered.text, "Hi\n\nInline — https://inline.chat");
        assert_eq!(
            render_widgets("Pick one.\n\n[[hatch_wid", &[]).text,
            "Pick one."
        );
    }

    #[tokio::test]
    async fn webp_becomes_a_jpeg_or_png_photo() {
        let encode = |image: image::DynamicImage| {
            let mut out = std::io::Cursor::new(Vec::new());
            image.write_to(&mut out, image::ImageFormat::WebP).unwrap();
            out.into_inner()
        };
        let opaque = encode(image::DynamicImage::ImageRgb8(image::RgbImage::new(4, 3)));
        let photo = inline_photo(FileData {
            name: "a.webp".into(),
            mime: "image/webp".into(),
            bytes: opaque,
        })
        .await;
        assert_eq!(
            (photo.name.as_str(), photo.mime.as_str()),
            ("a.jpg", "image/jpeg")
        );
        assert_eq!(image_mime(&photo.bytes), Some("image/jpeg"));

        let clear = encode(image::DynamicImage::ImageRgba8(image::RgbaImage::new(4, 3)));
        let photo = inline_photo(FileData {
            name: "b".into(),
            mime: "image/webp".into(),
            bytes: clear,
        })
        .await;
        assert_eq!(
            (photo.name.as_str(), photo.mime.as_str()),
            ("b.png", "image/png")
        );

        // Not a WebP after all: passed through.
        let photo = inline_photo(FileData {
            name: "c.webp".into(),
            mime: "image/webp".into(),
            bytes: b"nope".to_vec(),
        })
        .await;
        assert_eq!(photo.mime, "image/webp");
    }

    #[test]
    fn usage_limit_and_approval_statuses_become_notices() {
        let limit = event(
            "agent.status",
            json!({"activity_code": "idle", "cta": {"command": "subscriptions.upgrade"}}),
        );
        assert_eq!(
            blocked_notice(&limit).as_deref(),
            Some("_Muse has reached its usage limit. Open muse.ai to upgrade or add usage._")
        );
        let approval = event(
            "agent.status",
            json!({"activity_code": "needs_approval", "activity_text": "Wants to send an email."}),
        );
        assert_eq!(
            blocked_notice(&approval).as_deref(),
            Some("_Wants to send an email. Approve or deny it in muse.ai._")
        );
        let working = event("agent.status", json!({"activity_code": "composing"}));
        assert_eq!(blocked_notice(&working), None);
    }

    #[test]
    fn images_become_files() {
        // A generated image arrives as its own `delta.presentation`.
        let presentation = json!({
            "id": "widget-1", "kind": "image", "message_id": "m1",
            "display_text": "red circle on white",
            "fallback_text": "![red circle on white](sandbox://workspace/imagine_media/a.webp)",
            "image_path": "workspace/imagine_media/a.webp",
            "data": {"images": [{"path": "sandbox://workspace/imagine_media/a.webp",
                                 "mime": "image/webp", "missing": false}]}
        });
        let rendered = render_widgets("", std::slice::from_ref(&presentation));
        assert_eq!(rendered.text, "");
        assert_eq!(rendered.files.len(), 1);
        assert_eq!(rendered.files[0].locator, "workspace/imagine_media/a.webp");
        assert_eq!(rendered.files[0].name.as_deref(), Some("a.webp"));
        assert!(!rendered.is_empty());

        // Workspace links in text become files; web links and escapes stay.
        let rendered = render_widgets(
            "Here: ![chart](sandbox://workspace/c.png) and [notes](sandbox://workspace/n.md).\n\
             See [site](https://inline.chat) and [bad](sandbox://../etc/passwd).",
            &[],
        );
        assert_eq!(
            rendered.text,
            "Here:  and .\nSee [site](https://inline.chat) and [bad](sandbox://../etc/passwd)."
        );
        let paths: Vec<_> = rendered.files.iter().map(|f| f.locator.as_str()).collect();
        assert_eq!(paths, ["workspace/c.png", "workspace/n.md"]);

        // The same file twice is one file; a missing image falls back to text.
        let rendered = render_widgets(
            "[[hatch_widget:w]] ![x](sandbox://workspace/c.png) ![x](sandbox://workspace/c.png)",
            &[
                json!({"widget_id": "w", "kind": "images", "fallback_text": "gone",
                     "data": {"images": [{"path": "workspace/d.png", "missing": true}]}}),
            ],
        );
        assert_eq!(rendered.text, "gone");
        assert_eq!(rendered.files.len(), 1);
    }

    #[test]
    fn checkpoint_uses_chat_seq_not_stream_seq() {
        let live = ChatEvent {
            name: "message.assistant".into(),
            payload: json!({"message_id": "m", "chat_event_seq": 2421, "seq": 2421}),
            raw: json!({"type": "event", "event": "message.assistant", "seq": 2587,
                        "payload": {"message_id": "m", "chat_event_seq": 2421}}),
        };
        assert_eq!(seq_of(&live), Some(2421));
        let delta = event("delta.text_append", json!({"message_id": "m", "text": "x"}));
        let mut delta = delta;
        delta.raw["seq"] = json!(2590);
        assert_eq!(seq_of(&delta), None);
        let history = ChatEvent {
            name: "message.assistant".into(),
            payload: Value::Null,
            raw: json!({"event_name": "message.assistant", "seq": 2421}),
        };
        assert_eq!(seq_of(&history), Some(2421));
        let old: Checkpoint = serde_json::from_str(r#"{"seq":2587}"#).unwrap();
        assert_eq!(old.v, 0);
    }

    #[test]
    fn avatar_locator_tracks_the_portrait_and_falls_back_to_stock() {
        let custom = json!({"name": "Mo", "avatar": {"image_path": "assets/avatar/custom/me.jpg",
                            "image_exists": true, "assets_revision": "r_1"}});
        assert_eq!(avatar_locator(&custom), "assets/avatar/custom/me.jpg@r_1");
        let missing = json!({"avatar": {"image_path": "assets/x.jpg", "image_exists": false}});
        assert_eq!(avatar_locator(&missing), format!("{STOCK_AVATAR_PATH}@"));
        assert_eq!(avatar_locator(&json!({})), format!("{STOCK_AVATAR_PATH}@"));
        assert_eq!(image_mime(&[0xff, 0xd8, 0xff, 0xe0]), Some("image/jpeg"));
        assert_eq!(image_mime(b"{\"ok\""), None);
    }

    #[test]
    fn assistant_text_fallbacks() {
        assert_eq!(
            assistant_text(&json!({"display_text": "a"})).as_deref(),
            Some("a")
        );
        assert_eq!(
            assistant_text(&json!({"transcript": "b"})).as_deref(),
            Some("b")
        );
        assert_eq!(
            assistant_text(&json!({"content": "c"})).as_deref(),
            Some("c")
        );
        assert_eq!(assistant_text(&json!({})), None);
    }

    /// As Muse's history has them: the request id sent along is gone.
    #[test]
    fn a_sent_card_is_found_by_its_label() {
        let card = |name: &str, request: &str| {
            let short = inline_relay::render::short_request_id(request);
            let text = format!(
                "**Ben** @ben asked in **# Hiring**\n> hi\n\n*Inline · request {short} · from a guest*"
            );
            event(
                name,
                json!({"message_id": "u1", "display_text": text, "content": text,
                       "metadata": {"client_app_id": "hatch-web", "context_seq": 46}}),
            )
        };
        assert!(is_sent_as(&card("message.user", "r1"), "r1"));
        assert!(!is_sent_as(&card("message.user", "r2"), "r1"));
        assert!(!is_sent_as(&card("message.assistant", "r1"), "r1"));
    }

    #[test]
    fn errors_map_to_delivery_classes() {
        assert_eq!(
            map_error(MuseError::Upgrade(401), true).kind,
            FailureKind::NeedsLogin
        );
        assert_eq!(
            map_error(MuseError::Timeout("x"), true).kind,
            FailureKind::Uncertain
        );
        let http = |status| MuseError::Http {
            status,
            endpoint: "x",
        };
        for (status, sending, kind) in [
            (400, true, FailureKind::Rejected),
            (429, true, FailureKind::Transient),
            (408, true, FailureKind::Uncertain),
            (502, true, FailureKind::Uncertain),
            (502, false, FailureKind::Transient),
        ] {
            assert_eq!(map_error(http(status), sending).kind, kind, "{status}");
        }
        assert_eq!(
            map_error(MuseError::Shape("chat.stream"), true).kind,
            FailureKind::Uncertain
        );
        assert_eq!(
            map_error(MuseError::Connect("x".into()), true).kind,
            FailureKind::Transient
        );
    }

    #[tokio::test]
    async fn lane_side_chat_answers_come_back_under_their_lane() {
        let c = connector();
        assert!(c.capabilities().reply_threads, "Muse opens a lane per chat");
        let (tx, mut rx) = mpsc::channel(64);
        let mut state = StreamState::new(0);
        let lane = Some("s1");
        let side = |name: &str, payload: Value| {
            let mut payload = payload;
            payload["is_thread"] = json!(true);
            payload["session_id"] = json!("s1");
            event(name, payload)
        };
        // Our own card echoed back: not relayed, but it moves the lane on.
        c.apply(
            &mut state,
            &side(
                "message.user",
                json!({"message_id": "u1", "display_text": "**Mo** asked", "chat_event_seq": 4}),
            ),
            lane,
            &tx,
            false,
        )
        .await;
        c.apply(
            &mut state,
            &side("agent.status", json!({"activity_code": "working"})),
            lane,
            &tx,
            false,
        )
        .await;
        c.apply(
            &mut state,
            &side("delta.message_start", json!({"message_id": "a1"})),
            lane,
            &tx,
            false,
        )
        .await;
        c.apply(
            &mut state,
            &side(
                "delta.text_append",
                json!({"message_id": "a1", "text": "Tokyo"}),
            ),
            lane,
            &tx,
            false,
        )
        .await;
        c.apply(
            &mut state,
            &side(
                "delta.message_done",
                json!({"message_id": "a1", "chat_event_seq": 6}),
            ),
            lane,
            &tx,
            false,
        )
        .await;
        c.apply(
            &mut state,
            &side("agent.status", json!({"activity_code": "online"})),
            lane,
            &tx,
            false,
        )
        .await;
        // The same event without a lane is someone else's side chat: dropped.
        c.apply(
            &mut state,
            &side(
                "delta.message_done",
                json!({"message_id": "x1", "text": "other"}),
            ),
            None,
            &tx,
            false,
        )
        .await;

        let out = drain(&mut rx).await;
        let messages: Vec<&RemoteMessage> = out
            .iter()
            .filter_map(|e| match e {
                ConnectorEvent::Message(m) => Some(m),
                _ => None,
            })
            .collect();
        assert!(
            messages
                .iter()
                .all(|m| m.id == "a1" && m.reply_to.as_deref() == Some("side:s1"))
        );
        assert_eq!(messages.last().unwrap().text, "Tokyo");
        let typing: Vec<(String, bool)> = out
            .iter()
            .filter_map(|e| match e {
                ConnectorEvent::LaneTyping { lane, active } => Some((lane.clone(), *active)),
                ConnectorEvent::Typing(_) => panic!("lane work must not type in the DM"),
                _ => None,
            })
            .collect();
        assert_eq!(
            typing,
            vec![("side:s1".into(), true), ("side:s1".into(), false)]
        );
        let last_checkpoint = out
            .iter()
            .rev()
            .find_map(|e| match e {
                ConnectorEvent::Checkpoint(c) => Some(c.clone()),
                _ => None,
            })
            .unwrap();
        let cp: Checkpoint = serde_json::from_str(&last_checkpoint).unwrap();
        assert_eq!(cp.lanes.get("s1"), Some(&6));
        assert_eq!(cp.seq, 0);
    }
}

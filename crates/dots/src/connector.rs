//! The Dots connector for `inline-relay`.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use inline_relay::{
    AgentProfile, BoxFuture, Capabilities, Confirmation, ConfirmationAnswer, ConfirmationStatus,
    Connector, ConnectorError, ConnectorEvent, ConnectorHealth, ConnectorResult, FailureKind,
    FileData, OutboundMessage, RemoteFile, RemoteMessage, Speaker, TaskEntry, TaskUpdate,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, mpsc};
use tokio::time::Instant;

use crate::client::{DotsClient, MAX_FILE_BYTES, MessageQuery, SendMessage};
use crate::error::DotsError;
use crate::realtime::{self, RealtimePolicy, Signal};
use crate::types::{Attachment, Decision, Elicitation, Message, TaskSummary};

const PAGE: u32 = 32;
/// Recent message ids kept to resume from, oldest first. A poll reads after
/// the oldest, so it rechecks the other `OVERLAP - 1` for late changes; that
/// stays under a page, and an idle poll is one request.
pub const OVERLAP: usize = PAGE as usize;
const MAX_PAGES_PER_POLL: usize = 20;
const CHECKPOINT_VERSION: u32 = 1;
const TASK_HISTORY_LIMIT: usize = 50;

/// Tunables; production defaults.
#[derive(Clone, Debug)]
pub struct ConnectorSettings {
    /// Use the realtime socket.
    pub realtime: bool,
    /// Which socket URLs to accept.
    pub realtime_policy: RealtimePolicy,
    /// Poll interval while the socket is subscribed.
    pub poll_with_socket: Duration,
    /// Poll interval without the socket.
    pub poll_without_socket: Duration,
    /// Poll interval while the Dot may be answering (`ANSWER_DUE`), also with
    /// the socket: it can stay silent about an answer for a while.
    pub poll_while_answering: Duration,
}

impl Default for ConnectorSettings {
    fn default() -> Self {
        Self {
            realtime: true,
            realtime_policy: RealtimePolicy::default(),
            poll_with_socket: Duration::from_secs(30),
            poll_without_socket: Duration::from_secs(3),
            poll_while_answering: Duration::from_secs(4),
        }
    }
}

/// The verified Dot room.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DotRoom {
    /// Room id.
    pub room_id: String,
    /// Dot aeon id.
    pub aeon_id: String,
    /// Dot sender id.
    pub dot_member: String,
    /// Owner sender id.
    pub owner_member: String,
    /// Dot name.
    pub name: String,
    /// Paused by the owner or by OpenAI.
    pub paused: bool,
    /// Rendered avatar URL.
    pub avatar_url: Option<String>,
    /// Where the Dot had read up to at discovery (RFC 3339).
    pub dot_read_at: Option<String>,
}

/// Durable sync position. Serialized as the relay checkpoint.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SyncState {
    /// Format version.
    pub v: u32,
    /// Room this state belongs to.
    pub room_id: String,
    /// Newest message at link time; never mirrored.
    pub baseline_id: Option<String>,
    /// Creation time of the baseline; anything older is never mirrored.
    pub linked_at: Option<String>,
    /// Most recent delivered ids, oldest first. Polls restart from the
    /// oldest so recent edits and reactions are seen again.
    pub recent: VecDeque<String>,
    /// Active tasks and a bounded cache of completed tasks. Missing in v1
    /// checkpoints written before task recovery was added.
    #[serde(default)]
    pub tasks: BTreeMap<String, SavedTask>,
}

/// Task state that survives connector and bridge restarts.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SavedTask {
    /// Whether polling has finished (including an unavailable task).
    pub terminal: bool,
    /// Latest backend timestamp, for rejecting stale snapshots.
    pub updated_at: i64,
    /// Last known title.
    pub title: Option<String>,
    /// Latest announcing message, ordered by creation time then id. Overlap
    /// replays must not wake a task that has already finished.
    pub announcement: Option<(i64, String)>,
}

impl SyncState {
    fn remember(&mut self, id: &str) {
        if self.recent.iter().any(|known| known == id) {
            return;
        }
        self.recent.push_back(id.to_owned());
        while self.recent.len() > OVERLAP {
            self.recent.pop_front();
        }
    }

    fn resume_after(&self) -> Option<String> {
        self.recent
            .front()
            .cloned()
            .or_else(|| self.baseline_id.clone())
    }
}

struct TaskTrack {
    last: Option<TaskSummary>,
    due: Instant,
    interval: Duration,
    failures: u32,
    /// When the task last changed. One unchanged for long (waiting for
    /// input for days) is checked rarely instead of every 30 seconds.
    changed_at: Instant,
}

/// Typing as last passed on. The signal comes several times a second.
#[derive(Default)]
struct TypingShown(Option<(bool, Instant)>);

impl TypingShown {
    /// Whether to pass this signal on: a change, or once a minute, since the
    /// relay stops showing typing it hasn't heard of for long.
    fn passes(&mut self, active: bool) -> bool {
        let known = self
            .0
            .is_some_and(|(shown, at)| shown == active && at.elapsed() < Duration::from_secs(60));
        if !known {
            self.0 = Some((active, Instant::now()));
        }
        !known
    }
}

/// An answer is due this long after the last message sent or typing seen.
const ANSWER_DUE: Duration = Duration::from_secs(2 * 60);
/// A message this old when a timed poll finds it wasn't just ahead of its
/// signal: the socket never announced it.
const UNANNOUNCED_AFTER: chrono::Duration = chrono::Duration::seconds(3);

/// Unchanged this long, a task is checked every `TASK_IDLE_INTERVAL`.
const TASK_IDLE_AFTER: Duration = Duration::from_secs(60 * 60);
const TASK_IDLE_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// ChatGPT Dots connector.
pub struct DotsConnector {
    client: DotsClient,
    settings: ConnectorSettings,
    room: Mutex<Option<DotRoom>>,
    sync: Mutex<SyncState>,
    /// Recently seen messages: id to (created, speaker). Used to turn read
    /// times into message positions and back.
    known: std::sync::Mutex<VecDeque<(String, chrono::DateTime<chrono::FixedOffset>, Speaker)>>,
    /// Tells the sync loop that a message was sent, so an answer is due.
    sent: tokio::sync::Notify,
}

impl std::fmt::Debug for DotsConnector {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("DotsConnector")
    }
}

impl DotsConnector {
    /// Builds a connector.
    pub fn new(client: DotsClient, settings: ConnectorSettings) -> Self {
        Self {
            client,
            settings,
            room: Mutex::new(None),
            sync: Mutex::new(SyncState::default()),
            known: Default::default(),
            sent: Default::default(),
        }
    }

    /// Finds and verifies the primary Dot and its DM room.
    pub async fn discover(&self) -> Result<DotRoom, DotsError> {
        self.discover_known(None).await
    }

    /// Like [`Self::discover`], with the room this bridge linked before.
    /// ChatGPT answers the same bare 404 for "no Dot" and for "Dots not
    /// served here" (a region or VPN location without Dots). A linked room
    /// that also 404s means the second, so messages wait instead of failing.
    async fn discover_known(&self, known_room: Option<&str>) -> Result<DotRoom, DotsError> {
        let cached = self
            .room
            .lock()
            .await
            .as_ref()
            .map(|room| room.room_id.clone());
        match discover(&self.client).await {
            Ok(room) => {
                *self.room.lock().await = Some(room.clone());
                Ok(room)
            }
            Err(DotsError::NoPrimaryDot) => {
                let Some(room_id) = cached.or_else(|| known_room.map(str::to_owned)) else {
                    return Err(DotsError::NoPrimaryDot);
                };
                match self.client.room(&room_id).await {
                    Err(error) if is_bare_not_found(&error) => Err(DotsError::Unavailable),
                    Err(error) if error.is_transient() => Err(error),
                    _ => Err(DotsError::NoPrimaryDot),
                }
            }
            Err(error) => Err(error),
        }
    }

    async fn current_room(&self) -> ConnectorResult<DotRoom> {
        if let Some(room) = self.room.lock().await.clone() {
            return Ok(room);
        }
        self.discover()
            .await
            .map_err(|error| map_error(error, false))
    }

    async fn run_inner(
        &self,
        checkpoint: Option<String>,
        events: mpsc::Sender<ConnectorEvent>,
    ) -> ConnectorResult<()> {
        let linked_room = checkpoint
            .as_deref()
            .and_then(|raw| serde_json::from_str::<SyncState>(raw).ok())
            .map(|state| state.room_id);
        let room = self
            .discover_known(linked_room.as_deref())
            .await
            .map_err(|error| map_error(error, false))?;
        let mut state = checkpoint
            .as_deref()
            .and_then(|raw| serde_json::from_str::<SyncState>(raw).ok())
            .filter(|state| state.v == CHECKPOINT_VERSION && state.room_id == room.room_id);
        if state.is_none() {
            let baseline = baseline(&self.client, &room.room_id)
                .await
                .map_err(|error| map_error(error, false))?;
            let fresh = SyncState {
                v: CHECKPOINT_VERSION,
                room_id: room.room_id.clone(),
                baseline_id: baseline.as_ref().map(|(id, _)| id.clone()),
                linked_at: baseline.map(|(_, at)| at),
                recent: VecDeque::new(),
                tasks: BTreeMap::new(),
            };
            if checkpoint.is_some() {
                log::warn!(target: "inline::bridge::dots", "Dot room changed; linking the new room from now on");
            }
            emit(&events, ConnectorEvent::Checkpoint(to_checkpoint(&fresh))).await?;
            state = Some(fresh);
        }
        *self.sync.lock().await = state.expect("state set");
        emit(
            &events,
            ConnectorEvent::Health(if room.paused {
                ConnectorHealth::Degraded(PAUSED.into())
            } else {
                ConnectorHealth::Ready
            }),
        )
        .await?;
        emit(&events, ConnectorEvent::Profile(profile(&room))).await?;
        let mut pending_read = room.dot_read_at.clone();

        let (signal_sender, mut signals) = mpsc::unbounded_channel();
        let realtime_task = self.settings.realtime.then(|| {
            tokio::spawn(realtime_loop(
                self.client.clone(),
                self.settings.realtime_policy.clone(),
                room.clone(),
                signal_sender.clone(),
            ))
        });
        let _abort_realtime = AbortOnDrop(realtime_task);
        drop(signal_sender);

        let mut subscribed = false;
        let mut tasks: HashMap<String, TaskTrack> = self
            .sync
            .lock()
            .await
            .tasks
            .iter()
            .filter(|(_, saved)| !saved.terminal)
            .map(|(id, _)| (id.clone(), TaskTrack::new()))
            .collect();
        let mut signals_open = self.settings.realtime;
        let mut failures = 0u32;
        let mut answer_due_until = Instant::now();
        let mut typing = TypingShown::default();
        // The timer led to this poll, no signal did.
        let mut timed = false;
        loop {
            let mut retry_after = None;
            match self.poll(&room, &events, &mut tasks).await {
                Ok(unannounced) => {
                    if timed && subscribed && unannounced > 0 && signals.is_empty() {
                        log::warn!(target: "inline::bridge::dots", "found {unannounced} message(s) the live feed didn't announce");
                    }
                    if failures > 0 {
                        log::info!(target: "inline::bridge::dots", "poll works again after {failures} failed");
                        emit(&events, ConnectorEvent::Health(ConnectorHealth::Ready)).await?;
                    }
                    failures = 0;
                }
                Err(error) if error.is_transient() && failures < 8 => {
                    failures += 1;
                    if let DotsError::RateLimited {
                        retry_after: Some(wait),
                        ..
                    } = &error
                    {
                        retry_after = Some(*wait);
                    }
                    // One warning per outage; the repeats only at debug.
                    if failures == 1 {
                        log::warn!(target: "inline::bridge::dots", "poll failed: {error}");
                    } else {
                        log::debug!(target: "inline::bridge::dots", "poll failed again ({failures}): {error}");
                    }
                    emit(
                        &events,
                        ConnectorEvent::Health(ConnectorHealth::Degraded(error.to_string())),
                    )
                    .await?;
                }
                // A vanished room or repeated failures restart from discovery.
                Err(error) => return Err(map_error(error, false)),
            }
            self.poll_tasks(&events, &mut tasks).await?;
            self.checkpoint(&events).await?;
            if let Some(at) = pending_read.take()
                && let Some(id) = self.read_position(&at)
            {
                emit(&events, ConnectorEvent::ReadUpTo(id)).await?;
            }

            let interval = if failures > 0 {
                // Honour ChatGPT's own Retry-After when it is longer.
                Duration::from_secs(3u64 << failures.min(4)).max(
                    retry_after
                        .unwrap_or_default()
                        .min(Duration::from_secs(600)),
                )
            } else if subscribed {
                self.settings.poll_with_socket
            } else {
                self.settings.poll_without_socket
            };
            let polled = Instant::now();
            let next_task = tasks.values().map(|task| task.due).min();
            let wake_at = next_task
                .map(|due| due.min(polled + interval))
                .unwrap_or(polled + interval);
            let answering = self.settings.poll_while_answering;
            // Typing comes several times a second and says nothing about
            // messages: no poll, and only a change is passed on.
            let first = loop {
                let wake_at = if failures == 0 && polled < answer_due_until {
                    wake_at.min(polled + answering)
                } else {
                    wake_at
                };
                tokio::select! {
                    _ = tokio::time::sleep_until(wake_at) => break None,
                    _ = self.sent.notified() => answer_due_until = Instant::now() + ANSWER_DUE,
                    signal = signals.recv(), if signals_open => match signal {
                        Some(Signal::Typing(active)) => {
                            if active {
                                answer_due_until = Instant::now() + ANSWER_DUE;
                            }
                            if typing.passes(active) {
                                emit(&events, ConnectorEvent::Typing(active)).await?;
                            }
                        }
                        Some(signal) => break Some(signal),
                        None => {
                            subscribed = false;
                            signals_open = false;
                            break None;
                        }
                    },
                    _ = events.closed() => return Ok(()),
                }
            };
            timed = first.is_none();
            let mut waiting = Vec::from_iter(first);
            while !waiting.is_empty()
                && let Ok(signal) = signals.try_recv()
            {
                waiting.push(signal);
            }
            for signal in realtime::merge(waiting) {
                match signal {
                    Signal::Subscribed => {
                        if !subscribed {
                            log::info!(target: "inline::bridge::dots", "realtime subscribed");
                        }
                        subscribed = true;
                    }
                    Signal::Wake => {}
                    Signal::MessageChanged {
                        message_id,
                        task_id,
                    } => {
                        // A blip here is covered by the next poll; only a
                        // lasting failure (left to the poll) restarts.
                        let fetched = match self.client.message(&room.room_id, &message_id).await {
                            Ok(fetched) => fetched,
                            // Deleted before we read it: nothing to relay.
                            Err(crate::DotsError::Http { status: 404, .. }) => None,
                            Err(error) if error.is_transient() => {
                                log::warn!(target: "inline::bridge::dots", "changed message fetch failed: {error}");
                                None
                            }
                            Err(error) => return Err(map_error(error, false)),
                        };
                        if let Some(mut item) = fetched {
                            let associated = task_id.is_some();
                            if let Some(task_id) = task_id {
                                item.task_id = Some(task_id);
                            }
                            let mut state = self.sync.lock().await.clone();
                            if eligible(&item, &state) {
                                match self
                                    .emit_message(
                                        &item, &room, &events, &mut tasks, &mut state, associated,
                                    )
                                    .await
                                {
                                    Ok(()) => *self.sync.lock().await = state,
                                    Err(error) if error.is_transient() => {
                                        log::warn!(target: "inline::bridge::dots", "changed message relay failed: {error}");
                                    }
                                    Err(error) => return Err(map_error(error, false)),
                                }
                            }
                        }
                    }
                    Signal::Typing(active) => {
                        if typing.passes(active) {
                            emit(&events, ConnectorEvent::Typing(active)).await?;
                        }
                    }
                    Signal::ReadReceipt {
                        account_user_id,
                        last_read_at,
                    } => {
                        if account_user_id == room.dot_member {
                            // Applied after the next poll so the messages it
                            // covers are known.
                            pending_read = Some(last_read_at);
                        }
                    }
                    Signal::RoomChanged => {
                        let fresh = match self.discover().await {
                            Ok(fresh) => fresh,
                            Err(error) if error.is_transient() => {
                                log::warn!(target: "inline::bridge::dots", "room refresh failed: {error}");
                                continue;
                            }
                            Err(error) => return Err(map_error(error, false)),
                        };
                        if fresh.room_id != room.room_id || fresh.dot_member != room.dot_member {
                            return Err(ConnectorError::new(
                                FailureKind::Transient,
                                "the Dot's room changed; reconnecting",
                            ));
                        }
                        emit(&events, ConnectorEvent::Profile(profile(&fresh))).await?;
                    }
                    Signal::Disconnected(reason) => {
                        // What it was may have changed unseen.
                        typing = TypingShown::default();
                        log::info!(target: "inline::bridge::dots", "realtime unavailable: {reason}");
                        subscribed = false;
                    }
                }
            }
        }
    }

    async fn poll(
        &self,
        room: &DotRoom,
        events: &mpsc::Sender<ConnectorEvent>,
        tasks: &mut HashMap<String, TaskTrack>,
    ) -> Result<usize, DotsError> {
        let mut unannounced = 0;
        let mut state = self.sync.lock().await.clone();
        let mut after = state.resume_after();
        let mut seen_cursors = Vec::new();
        for _ in 0..MAX_PAGES_PER_POLL {
            let page = self
                .client
                .messages(
                    &room.room_id,
                    &MessageQuery {
                        limit: PAGE,
                        after: after.clone(),
                        ..Default::default()
                    },
                )
                .await?;
            let mut items = page.items;
            items.sort_by(|a, b| a.created().cmp(&b.created()).then_with(|| a.id.cmp(&b.id)));
            let full = items.len() as u32 >= PAGE;
            let last_id = items.last().map(|item| item.id.clone());
            for item in &items {
                if !eligible(item, &state) {
                    continue;
                }
                if !state.recent.contains(&item.id)
                    && item
                        .created()
                        .is_some_and(|at| chrono::Utc::now() - at.to_utc() > UNANNOUNCED_AFTER)
                {
                    unannounced += 1;
                }
                self.emit_message(item, room, events, tasks, &mut state, false)
                    .await?;
                state.remember(&item.id);
            }
            let next = page
                .next_cursor
                .filter(|cursor| !cursor.is_empty())
                .or(last_id);
            if items.is_empty() || (!full && next.as_ref() == items.last().map(|item| &item.id)) {
                break;
            }
            if next.is_none() || seen_cursors.contains(&next) {
                break;
            }
            seen_cursors.push(next.clone());
            after = next;
        }
        *self.sync.lock().await = state.clone();
        emit(events, ConnectorEvent::Checkpoint(to_checkpoint(&state)))
            .await
            .map_err(|_| DotsError::Protocol("relay stopped".into()))?;
        Ok(unannounced)
    }

    async fn checkpoint(&self, events: &mpsc::Sender<ConnectorEvent>) -> ConnectorResult<()> {
        let state = self.sync.lock().await.clone();
        emit(events, ConnectorEvent::Checkpoint(to_checkpoint(&state))).await
    }

    async fn emit_message(
        &self,
        item: &Message,
        room: &DotRoom,
        events: &mpsc::Sender<ConnectorEvent>,
        tasks: &mut HashMap<String, TaskTrack>,
        state: &mut SyncState,
        associated: bool,
    ) -> Result<(), DotsError> {
        if let Some(remote) = convert(item, room) {
            if let Some(created) = item.created() {
                self.remember_known(&item.id, created, remote.speaker);
            }
            if let Some(task_id) = &remote.task_id {
                let announcement = (
                    item.created().map(|at| at.timestamp_micros()).unwrap_or(0),
                    item.id.clone(),
                );
                let saved = state.tasks.entry(task_id.clone()).or_default();
                let new_announcement = saved
                    .announcement
                    .as_ref()
                    .is_none_or(|last| announcement > *last);
                if new_announcement {
                    saved.announcement = Some(announcement);
                }
                if !saved.terminal || new_announcement || associated {
                    saved.terminal = false;
                    if associated {
                        tasks.insert(task_id.clone(), TaskTrack::new());
                    } else {
                        tasks.entry(task_id.clone()).or_insert_with(TaskTrack::new);
                    }
                }
                prune_tasks(&mut state.tasks);
            }
            emit(events, ConnectorEvent::Message(remote))
                .await
                .map_err(|_| DotsError::Protocol("relay stopped".into()))?;
        }
        Ok(())
    }

    fn remember_known(
        &self,
        id: &str,
        created: chrono::DateTime<chrono::FixedOffset>,
        speaker: Speaker,
    ) {
        let mut known = self
            .known
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if known.iter().any(|(known_id, ..)| known_id == id) {
            return;
        }
        known.push_back((id.to_owned(), created, speaker));
        while known.len() > 256 {
            known.pop_front();
        }
    }

    /// Newest owner message at or before a read time.
    fn read_position(&self, at: &str) -> Option<String> {
        let at = parse_time(at)?;
        let known = self
            .known
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        known
            .iter()
            .filter(|(_, created, speaker)| *speaker == Speaker::Owner && *created <= at)
            .max_by_key(|(_, created, _)| *created)
            .map(|(id, ..)| id.clone())
    }

    async fn poll_tasks(
        &self,
        events: &mpsc::Sender<ConnectorEvent>,
        tasks: &mut HashMap<String, TaskTrack>,
    ) -> ConnectorResult<()> {
        let now = Instant::now();
        let due: Vec<String> = tasks
            .iter()
            .filter(|(_, track)| track.due <= now)
            .map(|(id, _)| id.clone())
            .collect();
        for id in due {
            let result = self.client.task(&id).await;
            let mut state = self.sync.lock().await.clone();
            let saved = state.tasks.entry(id.clone()).or_default();
            let track = tasks.get_mut(&id).expect("tracked");
            match result {
                Ok(summary) => {
                    if summary.updated_at < saved.updated_at {
                        track.due = now + track.interval;
                        continue;
                    }
                    let changed = track.last.as_ref() != Some(&summary);
                    if changed {
                        let entries = match self.client.task_transcript(&id, 5).await {
                            Ok(entries) => entries,
                            Err(error) => {
                                log::warn!(target: "inline::bridge::dots", "task transcript unavailable: {error}");
                                track.failures += 1;
                                track.due = now + Duration::from_secs(30 << track.failures.min(4));
                                continue;
                            }
                        };
                        emit(events, ConnectorEvent::Task(task_update(&summary, entries))).await?;
                    }
                    track.failures = 0;
                    saved.terminal = summary.status.is_terminal();
                    saved.updated_at = summary.updated_at;
                    saved.title = summary.title.clone();
                    if saved.terminal {
                        tasks.remove(&id);
                    } else {
                        if changed {
                            track.changed_at = now;
                        }
                        let longest = if now.duration_since(track.changed_at) >= TASK_IDLE_AFTER {
                            TASK_IDLE_INTERVAL
                        } else {
                            Duration::from_secs(30)
                        };
                        track.interval = if changed {
                            Duration::from_secs(3)
                        } else {
                            (track.interval * 2).min(longest)
                        };
                        track.due = now + track.interval;
                        track.last = Some(summary);
                    }
                }
                Err(error) => {
                    track.failures += 1;
                    if track.failures >= 5 || !error.is_transient() {
                        emit(
                            events,
                            ConnectorEvent::Task(TaskUpdate {
                                id: id.clone(),
                                title: saved.title.clone(),
                                label:
                                    "Task details are unavailable here. Open ChatGPT to follow it."
                                        .into(),
                                terminal: true,
                                entries: Vec::new(),
                            }),
                        )
                        .await?;
                        saved.terminal = true;
                        tasks.remove(&id);
                    } else {
                        track.due = now + Duration::from_secs(3u64 << track.failures.min(4));
                    }
                }
            }
            prune_tasks(&mut state.tasks);
            *self.sync.lock().await = state;
        }
        Ok(())
    }
}

impl TaskTrack {
    fn new() -> Self {
        Self {
            last: None,
            due: Instant::now(),
            interval: Duration::from_secs(3),
            failures: 0,
            changed_at: Instant::now(),
        }
    }
}

fn eligible(item: &Message, state: &SyncState) -> bool {
    if state.baseline_id.as_deref() == Some(&item.id) {
        return false;
    }
    match (
        state.linked_at.as_deref().and_then(parse_time),
        item.created(),
    ) {
        (Some(linked), Some(created)) => created >= linked,
        _ => true,
    }
}

fn prune_tasks(tasks: &mut BTreeMap<String, SavedTask>) {
    // Retain every active task; only finished history can be discarded.
    while tasks.values().filter(|saved| saved.terminal).count() > TASK_HISTORY_LIMIT {
        let oldest = tasks
            .iter()
            .filter(|(_, saved)| saved.terminal)
            .min_by_key(|(_, saved)| saved.updated_at)
            .map(|(id, _)| id.clone());
        let Some(oldest) = oldest else { break };
        tasks.remove(&oldest);
    }
}

struct AbortOnDrop(Option<tokio::task::JoinHandle<()>>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

async fn realtime_loop(
    client: DotsClient,
    policy: RealtimePolicy,
    room: DotRoom,
    signals: mpsc::UnboundedSender<Signal>,
) {
    let mut backoff = Duration::from_secs(1);
    loop {
        let started = Instant::now();
        let result = async {
            let url = client.realtime_endpoint().await?;
            realtime::session(&url, &policy, &room.room_id, &room.dot_member, &signals).await
        }
        .await;
        let reason = match result {
            Ok(()) => return,
            Err(error) => error.to_string(),
        };
        if signals.send(Signal::Disconnected(reason)).is_err() {
            return;
        }
        if started.elapsed() >= Duration::from_secs(60) {
            backoff = Duration::from_secs(1);
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_secs(60));
    }
}

async fn emit(events: &mpsc::Sender<ConnectorEvent>, event: ConnectorEvent) -> ConnectorResult<()> {
    events
        .send(event)
        .await
        .map_err(|_| ConnectorError::new(FailureKind::Transient, "relay stopped"))
}

fn to_checkpoint(state: &SyncState) -> String {
    serde_json::to_string(state).expect("sync state serializes")
}

fn parse_time(value: &str) -> Option<chrono::DateTime<chrono::FixedOffset>> {
    chrono::DateTime::parse_from_rfc3339(value).ok()
}

fn task_update(summary: &TaskSummary, entries: Vec<crate::types::TaskTurnEntry>) -> TaskUpdate {
    TaskUpdate {
        id: summary.id.clone(),
        title: summary.title.clone(),
        label: summary.status.label().into(),
        terminal: summary.status.is_terminal(),
        entries: entries
            .into_iter()
            .map(|entry| TaskEntry {
                id: entry.id,
                speaker: if entry.prompt {
                    Speaker::Owner
                } else {
                    Speaker::Agent
                },
                text: entry.text,
            })
            .collect(),
    }
}

fn profile(room: &DotRoom) -> AgentProfile {
    AgentProfile {
        name: room.name.clone(),
        // The signed query changes on every fetch; the path names the image.
        avatar: room.avatar_url.as_deref().map(|url| {
            url.split_once('?')
                .map(|(path, _)| path)
                .unwrap_or(url)
                .to_owned()
        }),
    }
}

/// Finds and verifies the primary Dot and its room.
pub async fn discover(client: &DotsClient) -> Result<DotRoom, DotsError> {
    let identity = client.identity().await?;
    let (selection, inline_profile) = client.primary().await?;
    let profile = match inline_profile {
        Some(profile) => profile,
        None => client.profile(&selection.thread_id).await?,
    };
    if profile.status != "active"
        || profile.id != selection.aeon_id
        || profile.messaging_room_id != selection.messaging_room_id
        || profile
            .active_root_thread_id
            .as_deref()
            .is_some_and(|thread| !thread.is_empty() && thread != selection.thread_id)
    {
        return Err(DotsError::Protocol(
            "Dot profile does not match its selection".into(),
        ));
    }
    let room = client.room(&selection.messaging_room_id).await?;
    if room.kind != "DM"
        || room.app_source.as_deref() != Some("chatgpt:messaging")
        || room.id != selection.messaging_room_id
        || room.aeon_id.as_deref() != Some(selection.aeon_id.as_str())
        || room.members.len() != 2
    {
        return Err(DotsError::Protocol("room is not the Dot's DM".into()));
    }
    let dot = room
        .members
        .iter()
        .find(|member| member.aeon_id.as_deref() == Some(selection.aeon_id.as_str()))
        .ok_or_else(|| DotsError::Protocol("Dot room has no Dot member".into()))?;
    let owner = room
        .members
        .iter()
        .find(|member| member.aeon_id.as_deref().is_none_or(str::is_empty))
        .ok_or_else(|| DotsError::Protocol("Dot room has no owner member".into()))?;
    if owner.account_user_id != identity.account_user_id
        && owner.account_user_id != identity.user_id
    {
        return Err(DotsError::Protocol(
            "the Dot room belongs to a different ChatGPT user".into(),
        ));
    }
    let dot_read_at = room
        .read_receipts
        .iter()
        .find(|receipt| receipt.account_user_id == dot.account_user_id)
        .map(|receipt| receipt.last_read_at.clone());
    Ok(DotRoom {
        dot_read_at,
        room_id: room.id,
        aeon_id: selection.aeon_id,
        dot_member: dot.account_user_id.clone(),
        owner_member: owner.account_user_id.clone(),
        name: profile.name().to_owned(),
        paused: profile.is_paused || profile.is_admin_paused,
        avatar_url: profile.avatar_url,
    })
}

/// Newest message at link time, as `(id, created_at)`.
async fn baseline(
    client: &DotsClient,
    room_id: &str,
) -> Result<Option<(String, String)>, DotsError> {
    let room = client.room(room_id).await?;
    if let Some(latest) = room.latest_messages.filter(|latest| !latest.is_empty()) {
        return Ok(latest
            .into_iter()
            .max_by_key(|stub| parse_time(&stub.created_at))
            .map(|stub| (stub.id, stub.created_at)));
    }
    let page = client
        .messages(
            room_id,
            &MessageQuery {
                limit: 1,
                ..Default::default()
            },
        )
        .await?;
    Ok(page
        .items
        .into_iter()
        .max_by_key(|item| item.created())
        .map(|item| (item.id, item.created_at)))
}

/// Converts a wire message into a relay snapshot. `None` for senders that are
/// neither the Dot nor the owner.
pub fn convert(message: &Message, room: &DotRoom) -> Option<RemoteMessage> {
    let sender = message.account_user_id.as_deref();
    let role = message.role.as_deref().unwrap_or("user");
    let speaker = if role == "system" {
        Speaker::System
    } else if sender == Some(room.dot_member.as_str()) || (role == "assistant" && sender.is_none())
    {
        Speaker::Agent
    } else if sender == Some(room.owner_member.as_str()) {
        Speaker::Owner
    } else {
        return None;
    };
    let mut text = message.content.text.clone();
    if speaker == Speaker::System {
        text = message
            .preview
            .clone()
            .filter(|preview| !preview.trim().is_empty())
            .unwrap_or_else(|| "Something changed in ChatGPT.".into());
    }
    let mut files = Vec::new();
    let mut task_id = message.task_id.clone().filter(|id| !id.is_empty());
    let mut unsupported = 0;
    let mut calls = Vec::new();
    for (index, attachment) in message.content.attachments.iter().enumerate() {
        match attachment.kind.as_str() {
            "file" => match &attachment.file_id {
                Some(file_id) if !file_id.is_empty() => files.push(RemoteFile {
                    key: attachment
                        .attachment_id
                        .clone()
                        .unwrap_or_else(|| format!("{file_id}#{index}")),
                    locator: file_id.clone(),
                    name: attachment.name.clone(),
                }),
                _ => unsupported += 1,
            },
            "thread" => {
                if task_id.is_none() {
                    task_id = attachment.thread_id.clone().filter(|id| !id.is_empty());
                }
            }
            "link" => {}
            "call" => calls.push(call_line(attachment)),
            _ => unsupported += 1,
        }
    }
    // A call's summary arrives as the message text; head it the way ChatGPT
    // shows the call card.
    if !calls.is_empty() {
        let header = calls.join("\n");
        text = if text.trim().is_empty() {
            header
        } else {
            format!("{header}\n\n{text}")
        };
    }
    if unsupported > 0 {
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str("_[An attachment here only shows in ChatGPT.]_");
    }
    // A Dot message with nothing the bridge can show still appears.
    if speaker == Speaker::Agent
        && text.trim().is_empty()
        && files.is_empty()
        && task_id.is_none()
        && message.content.elicitation.is_none()
        && message.deleted_at.is_none()
    {
        text = message
            .preview
            .clone()
            .filter(|preview| !preview.trim().is_empty())
            .unwrap_or_else(|| "_[This message only shows in ChatGPT.]_".into());
    }
    let confirmation = match (&message.content.elicitation, speaker) {
        (Some(raw), Speaker::Agent) => Some(confirmation(raw)),
        _ => None,
    };
    let options = if speaker == Speaker::Agent && message.deleted_at.is_none() {
        message.reply_options()
    } else {
        Vec::new()
    };
    let revision = {
        let mut fingerprint = json!({
            "text": text,
            "deleted": message.deleted_at.is_some(),
            "files": files.iter().map(|file| &file.key).collect::<Vec<_>>(),
            "task": task_id,
            "confirmation": confirmation.as_ref().map(|c| (&c.key, format!("{:?}", c.status))),
        });
        // Only when present, so older messages keep their revisions.
        if !options.is_empty() {
            fingerprint["options"] = json!(options);
        }
        hex(&Sha256::digest(fingerprint.to_string()))[..16].to_owned()
    };
    Some(RemoteMessage {
        id: message.id.clone(),
        speaker,
        client_request_id: message.request_id.clone().filter(|id| !id.is_empty()),
        text,
        files,
        reply_to: message
            .reply_to
            .as_ref()
            .map(|reply| reply.message_id.clone()),
        deleted: message.deleted_at.is_some(),
        agent_reaction: message.reactions.get(&room.dot_member).cloned(),
        owner_reaction: message.reactions.get(&room.owner_member).cloned(),
        task_id,
        confirmation,
        options,
        revision,
        turn: None,
    })
}

/// One line for a voice call, e.g. `📞 **1:23 · Call ended**`.
fn call_line(attachment: &Attachment) -> String {
    let label = match attachment.outcome.as_deref() {
        Some("ended") | None => "Call ended",
        Some("missed") => "Missed call",
        Some("declined") | Some("rejected") => "Call declined",
        Some("canceled") | Some("cancelled") => "Call canceled",
        Some("failed") => "Call failed",
        Some(_) => "Call",
    };
    match attachment.duration_ms.filter(|ms| *ms >= 1000) {
        Some(ms) => {
            let seconds = ms / 1000;
            let duration = if seconds >= 3600 {
                format!(
                    "{}:{:02}:{:02}",
                    seconds / 3600,
                    seconds / 60 % 60,
                    seconds % 60
                )
            } else {
                format!("{}:{:02}", seconds / 60, seconds % 60)
            };
            format!("📞 **{duration} · {label}**")
        }
        None => format!("📞 **{label}**"),
    }
}

/// Hash of the confirmation definition, excluding its mutable status.
pub fn definition_key(raw: &Value) -> String {
    let mut definition = raw.clone();
    if let Some(object) = definition.as_object_mut() {
        object.remove("status");
    }
    hex(&Sha256::digest(canonical(&definition)))[..24].to_owned()
}

fn canonical(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<_> = map.keys().collect();
            keys.sort();
            let body: Vec<String> = keys
                .into_iter()
                .map(|key| format!("{}:{}", Value::String(key.clone()), canonical(&map[key])))
                .collect();
            format!("{{{}}}", body.join(","))
        }
        Value::Array(items) => {
            format!(
                "[{}]",
                items.iter().map(canonical).collect::<Vec<_>>().join(",")
            )
        }
        other => other.to_string(),
    }
}

fn confirmation(raw: &Value) -> Confirmation {
    let key = definition_key(raw);
    match Elicitation::parse(raw) {
        Some(parsed) => Confirmation {
            key,
            title: parsed.title.clone(),
            message: if parsed.message.is_empty() {
                "Your Dot needs your confirmation.".into()
            } else {
                parsed.message.clone()
            },
            fields: parsed.fields.clone(),
            answerable: parsed.accept_content.is_some(),
            status: if parsed.is_pending() {
                ConfirmationStatus::Pending
            } else {
                ConfirmationStatus::Closed(parsed.status.clone().unwrap_or_default())
            },
        },
        None => Confirmation {
            key,
            title: None,
            message: "Your Dot needs your confirmation.".into(),
            fields: Vec::new(),
            answerable: false,
            status: ConfirmationStatus::Pending,
        },
    }
}

/// The framework's default 404 (`{"detail": "Not Found"}`), which ChatGPT
/// returns for every Dots route where Dots is not offered.
fn is_bare_not_found(error: &DotsError) -> bool {
    matches!(error, DotsError::Http { status: 404, detail: Some(detail), .. } if detail == "Not Found")
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The health of a Dot its owner paused: connected, but it won't answer.
pub const PAUSED: &str = "your Dot is paused";

/// Maps client errors onto the relay's delivery semantics. `sending` marks
/// a message POST, where a timeout or 5xx leaves delivery uncertain.
pub fn map_error(error: DotsError, sending: bool) -> ConnectorError {
    // A bare 404 on a room this bridge already uses is ChatGPT not serving
    // Dots here, not a rejected message: keep it queued.
    if matches!(error, DotsError::Unavailable) || is_bare_not_found(&error) {
        return ConnectorError::new(FailureKind::Unavailable, DotsError::Unavailable.to_string());
    }
    let codex_missing =
        matches!(&error, DotsError::Codex(m) if m == crate::auth::CODEX_START_FAILED);
    let kind = if error.needs_login() || codex_missing || matches!(error, DotsError::NoPrimaryDot) {
        FailureKind::NeedsLogin
    } else {
        match &error {
            DotsError::RateLimited { .. } | DotsError::Challenge { .. } => FailureKind::Transient,
            DotsError::Http { status: 403, .. } => FailureKind::Transient,
            DotsError::Http { status, .. } if (400..500).contains(status) && *status != 408 => {
                if sending {
                    FailureKind::Rejected
                } else {
                    FailureKind::Transient
                }
            }
            DotsError::Attachment(_) => FailureKind::Rejected,
            DotsError::Network(_) | DotsError::Protocol(_) | DotsError::Http { .. } if sending => {
                FailureKind::Uncertain
            }
            _ => FailureKind::Transient,
        }
    };
    ConnectorError::new(kind, error.to_string())
}

impl Connector for DotsConnector {
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            reactions: true,
            send_files: true,
            max_file_bytes: MAX_FILE_BYTES,
            edits: false,
            turns: false,
            reply_threads: true,
            interrupt: false,
            request_ids: true,
        }
    }

    fn run<'a>(
        &'a self,
        checkpoint: Option<String>,
        events: mpsc::Sender<ConnectorEvent>,
    ) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(self.run_inner(checkpoint, events))
    }

    fn send<'a>(&'a self, message: &'a OutboundMessage) -> BoxFuture<'a, ConnectorResult<String>> {
        Box::pin(async move {
            let room = self.current_room().await?;
            let mut file_ids = Vec::new();
            if let Some(file) = &message.file {
                // Not yet delivered if the upload fails: never "uncertain".
                let id = self
                    .client
                    .upload(&room.room_id, &file.name, &file.mime, &file.bytes)
                    .await
                    .map_err(|error| {
                        let mapped = map_error(error, false);
                        if mapped.kind == FailureKind::Uncertain {
                            ConnectorError::new(FailureKind::Transient, mapped.message)
                        } else {
                            mapped
                        }
                    })?;
                file_ids.push(id);
            }
            // Also when the reply to this never comes: it may have arrived.
            self.sent.notify_one();
            let sent = self
                .client
                .send(
                    &room.room_id,
                    &SendMessage {
                        text: message.text.clone(),
                        file_ids,
                        request_id: message.request_id.clone(),
                        reply_to: message.reply_to.clone(),
                    },
                )
                .await
                .map_err(|error| map_error(error, true))?;
            if sent.account_user_id.as_deref() != Some(room.owner_member.as_str()) {
                return Err(ConnectorError::new(
                    FailureKind::Uncertain,
                    "sent message has an unexpected sender",
                ));
            }
            Ok(sent.id)
        })
    }

    fn find_sent<'a>(
        &'a self,
        request_id: &'a str,
        reply_to: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<Option<String>>> {
        Box::pin(async move {
            let room = self.current_room().await?;
            let matches = |message: &Message| {
                message.request_id.as_deref() == Some(request_id)
                    && message.account_user_id.as_deref() == Some(room.owner_member.as_str())
            };
            let mut after = self.sync.lock().await.resume_after();
            for _ in 0..4 {
                let page = self
                    .client
                    .messages(
                        &room.room_id,
                        &MessageQuery {
                            limit: PAGE,
                            after: after.clone(),
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(|error| map_error(error, false))?;
                if let Some(found) = page.items.iter().find(|item| matches(item)) {
                    return Ok(Some(found.id.clone()));
                }
                if page.items.len() < PAGE as usize {
                    break;
                }
                let next = page.next_cursor.clone().or_else(|| {
                    page.items
                        .iter()
                        .max_by_key(|item| item.created())
                        .map(|item| item.id.clone())
                });
                if next == after {
                    break;
                }
                after = next;
            }
            if let Some(parent) = reply_to {
                let root = match self
                    .client
                    .message(&room.room_id, parent)
                    .await
                    .map_err(|error| map_error(error, false))?
                {
                    Some(parent_message) => parent_message
                        .reply_root_message_id
                        .filter(|root| !root.is_empty())
                        .unwrap_or(parent_message.id),
                    None => parent.to_owned(),
                };
                let page = self
                    .client
                    .messages(
                        &room.room_id,
                        &MessageQuery {
                            limit: PAGE,
                            reply_root_message_id: Some(root),
                            ..Default::default()
                        },
                    )
                    .await
                    .map_err(|error| map_error(error, false))?;
                if let Some(found) = page.items.iter().find(|item| matches(item)) {
                    return Ok(Some(found.id.clone()));
                }
            }
            Ok(None)
        })
    }

    fn set_reaction<'a>(
        &'a self,
        message_id: &'a str,
        emoji: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            let room = self.current_room().await?;
            let result = match emoji {
                Some(emoji) => self.client.react(&room.room_id, message_id, emoji).await,
                None => self.client.unreact(&room.room_id, message_id).await,
            };
            result.map_err(|error| map_error(error, false))
        })
    }

    fn fetch_file<'a>(
        &'a self,
        _message_id: &'a str,
        file: &'a RemoteFile,
    ) -> BoxFuture<'a, ConnectorResult<Option<FileData>>> {
        Box::pin(async move {
            let room = self.current_room().await?;
            let downloaded = self
                .client
                .download(&room.room_id, &file.locator)
                .await
                .map_err(|error| map_error(error, false))?;
            Ok(downloaded.map(|downloaded| FileData {
                name: file.name.clone().unwrap_or(downloaded.name),
                mime: downloaded.mime,
                bytes: downloaded.bytes,
            }))
        })
    }

    fn answer_confirmation<'a>(
        &'a self,
        message_id: &'a str,
        key: &'a str,
        accept: bool,
    ) -> BoxFuture<'a, ConnectorResult<ConfirmationAnswer>> {
        Box::pin(async move {
            let room = self.current_room().await?;
            let state = self
                .client
                .inspect_elicitation(&room.room_id, message_id)
                .await
                .map_err(|error| map_error(error, false))?;
            if !state.can_respond || state.runtime_status != "pending" {
                return Ok(ConfirmationAnswer::NotApplied(format!(
                    "it is {}",
                    if state.runtime_status.is_empty() {
                        "no longer pending"
                    } else {
                        &state.runtime_status
                    }
                )));
            }
            if definition_key(&state.elicitation) != key {
                return Ok(ConfirmationAnswer::NotApplied(
                    "the request changed after it was shown".into(),
                ));
            }
            let Some(parsed) = Elicitation::parse(&state.elicitation) else {
                return Ok(ConfirmationAnswer::NotApplied(
                    "the request is malformed".into(),
                ));
            };
            if !parsed.is_pending() {
                return Ok(ConfirmationAnswer::NotApplied(
                    "it was already answered".into(),
                ));
            }
            let Some(content) = parsed.accept_content else {
                return Ok(ConfirmationAnswer::NotApplied(
                    "it needs more than a yes or no".into(),
                ));
            };
            let status = self
                .client
                .respond_elicitation(
                    &room.room_id,
                    message_id,
                    &state.request_fingerprint,
                    if accept {
                        Decision::Accept
                    } else {
                        Decision::Decline
                    },
                    &content,
                )
                .await
                .map_err(|error| {
                    // An answer is never retried; report it as uncertain.
                    ConnectorError::new(FailureKind::Uncertain, error.to_string())
                })?;
            Ok(if status == "applied" {
                ConfirmationAnswer::Applied
            } else {
                ConfirmationAnswer::NotApplied(if status.is_empty() {
                    "no status returned".into()
                } else {
                    status
                })
            })
        })
    }

    fn owner_typing(&self) -> BoxFuture<'_, ConnectorResult<()>> {
        Box::pin(async move {
            let room = self.current_room().await?;
            self.client
                .responding_heartbeat(&room.room_id)
                .await
                .map_err(|error| map_error(error, false))
        })
    }

    fn mark_read<'a>(&'a self, message_id: &'a str) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            let room = self.current_room().await?;
            let known = self
                .known
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .iter()
                .find(|(id, ..)| id == message_id)
                .map(|(_, created, _)| *created);
            let created = match known {
                Some(created) => created,
                None => self
                    .client
                    .message(&room.room_id, message_id)
                    .await
                    .map_err(|error| map_error(error, false))?
                    .and_then(|message| message.created())
                    .ok_or_else(|| {
                        ConnectorError::new(FailureKind::Transient, "message not found")
                    })?,
            };
            self.client
                .mark_read(
                    &room.room_id,
                    &created.to_rfc3339_opts(chrono::SecondsFormat::Micros, true),
                )
                .await
                .map_err(|error| map_error(error, false))
        })
    }

    fn fetch_avatar<'a>(
        &'a self,
        _locator: &'a str,
    ) -> BoxFuture<'a, ConnectorResult<Option<FileData>>> {
        Box::pin(async move {
            // The locator drops the signed query; use the live URL.
            let url = self
                .room
                .lock()
                .await
                .as_ref()
                .and_then(|room| room.avatar_url.clone());
            let Some(url) = url else { return Ok(None) };
            let avatar = self
                .client
                .avatar(&url)
                .await
                .map_err(|error| map_error(error, false))?;
            Ok(Some(FileData {
                name: avatar.name,
                mime: avatar.mime,
                bytes: avatar.bytes,
            }))
        })
    }

    fn describe(&self) -> BoxFuture<'_, String> {
        Box::pin(async move {
            match self.room.lock().await.as_ref() {
                Some(room) => format!(
                    "Dot: {}{}",
                    room.name,
                    if room.paused { " (paused)" } else { "" }
                ),
                None => "Dot: not found yet".into(),
            }
        })
    }
}

/// Shared handle type the CLI stores.
pub type SharedDotsConnector = Arc<DotsConnector>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{Attachment, Content, ReplyTo};

    fn room() -> DotRoom {
        DotRoom {
            room_id: "room".into(),
            aeon_id: "aeon".into(),
            dot_member: "dot".into(),
            owner_member: "me".into(),
            name: "Pip".into(),
            paused: false,
            avatar_url: None,
            dot_read_at: None,
        }
    }

    fn message(sender: &str) -> Message {
        Message {
            id: "m1".into(),
            created_at: "2026-11-10T10:00:00Z".into(),
            updated_at: None,
            account_user_id: Some(sender.into()),
            request_id: None,
            deleted_at: None,
            reactions: Default::default(),
            reply_to: None,
            reply_root_message_id: None,
            role: None,
            task_id: None,
            preview: None,
            content: Content::default(),
            message_metadata: None,
        }
    }

    #[test]
    fn convert_maps_speakers_and_parts() {
        let mut dot = message("dot");
        dot.content = Content {
            text: "Here".into(),
            attachments: vec![
                Attachment {
                    kind: "file".into(),
                    file_id: Some("f1".into()),
                    attachment_id: Some("a1".into()),
                    thread_id: None,
                    name: Some("x.png".into()),
                    ..Default::default()
                },
                Attachment {
                    kind: "thread".into(),
                    file_id: None,
                    attachment_id: None,
                    thread_id: Some("t1".into()),
                    name: None,
                    ..Default::default()
                },
                Attachment {
                    kind: "poll".into(),
                    ..Default::default()
                },
            ],
            elicitation: None,
            kind: None,
        };
        dot.reply_to = Some(ReplyTo {
            message_id: "p".into(),
        });
        dot.reactions.insert("dot".into(), "👍".into());
        dot.reactions.insert("me".into(), "❤️".into());
        let converted = convert(&dot, &room()).unwrap();
        assert_eq!(converted.speaker, Speaker::Agent);
        assert_eq!(converted.files[0].key, "a1");
        assert_eq!(converted.task_id.as_deref(), Some("t1"));
        assert_eq!(converted.reply_to.as_deref(), Some("p"));
        assert_eq!(converted.agent_reaction.as_deref(), Some("👍"));
        assert!(converted.text.contains("only shows in ChatGPT"));

        assert_eq!(
            convert(&message("me"), &room()).unwrap().speaker,
            Speaker::Owner
        );
        assert!(convert(&message("stranger"), &room()).is_none());
    }

    #[test]
    fn call_card_heads_its_summary() {
        let call: Message = serde_json::from_value(json!({
            "id": "c", "created_at": "2026-12-04T12:41:51Z", "role": "user",
            "account_user_id": "me",
            "content": {
                "text": "You said hi.",
                "attachments": [{
                    "type": "call", "attachment_id": "rtc_1", "call_id": "rtc_1",
                    "connected_at": null, "duration_ms": 83101,
                    "ended_at": "2026-12-04T12:41:46Z", "outcome": "ended",
                    "transcript_status": "partial"
                }]
            }
        }))
        .unwrap();
        let converted = convert(&call, &room()).unwrap();
        assert_eq!(converted.speaker, Speaker::Owner);
        assert_eq!(converted.text, "📞 **1:23 · Call ended**\n\nYou said hi.");

        let mut pending = call.clone();
        pending.content.text = String::new();
        pending.content.attachments[0].outcome = Some("missed".into());
        pending.content.attachments[0].duration_ms = Some(0);
        assert_eq!(
            convert(&pending, &room()).unwrap().text,
            "📞 **Missed call**"
        );

        let mut long = call;
        long.content.attachments[0].duration_ms = Some(3_725_000);
        assert!(
            convert(&long, &room())
                .unwrap()
                .text
                .starts_with("📞 **1:02:05 · Call ended**")
        );
    }

    #[test]
    fn app_message_shapes_degrade_visibly() {
        let system: Message = serde_json::from_value(json!({
            "id": "s", "created_at": "2026-11-10T10:00:00Z", "updated_at": "2026-11-10T10:00:00Z",
            "role": "system", "content": {"type": "member_joined"}, "preview": "Pip joined"
        }))
        .unwrap();
        let converted = convert(&system, &room()).unwrap();
        assert_eq!(converted.speaker, Speaker::System);
        assert_eq!(converted.text, "Pip joined");

        let assistant: Message = serde_json::from_value(json!({
            "id": "a", "created_at": "2026-11-10T10:00:00Z", "updated_at": "2026-11-10T10:00:00Z",
            "role": "assistant", "raw_messages": [{"author": {"role": "assistant"}, "content": {"content_type": "code"}}]
        }))
        .unwrap();
        let converted = convert(&assistant, &room()).unwrap();
        assert_eq!(converted.speaker, Speaker::Agent);
        assert!(converted.text.contains("only shows in ChatGPT"));

        let null_text: Message = serde_json::from_value(json!({
            "id": "n", "created_at": "2026-11-10T10:00:00Z", "role": "user",
            "account_user_id": "dot", "content": {"text": null, "attachments": null},
            "reactions": null, "task_id": "t9"
        }))
        .unwrap();
        let converted = convert(&null_text, &room()).unwrap();
        assert_eq!(converted.task_id.as_deref(), Some("t9"));
        assert!(
            converted.text.is_empty(),
            "a task-only message needs no placeholder"
        );
    }

    #[test]
    fn option_picker_becomes_reply_options() {
        let picker = json!({"option_picker": {"options": [" Yes ", "No", "", "No", 3]}, "turn_trigger": "unknown"});
        let mut dot = message("dot");
        dot.content.text = "Did you add a passkey?".into();
        dot.message_metadata = Some(picker.clone());
        let converted = convert(&dot, &room()).unwrap();
        assert_eq!(converted.options, vec!["Yes", "No"]);
        let mut plain = dot.clone();
        plain.message_metadata = Some(json!({"turn_trigger": "unknown"}));
        assert_ne!(
            convert(&plain, &room()).unwrap().revision,
            converted.revision
        );
        let mut mine = message("me");
        mine.message_metadata = Some(picker);
        assert!(convert(&mine, &room()).unwrap().options.is_empty());

        let wire: Message = serde_json::from_value(json!({
            "id": "p", "created_at": "2026-12-06T10:47:46Z", "role": "user",
            "account_user_id": "dot", "content": {"text": "Q", "attachments": []},
            "message_metadata": {"option_picker": {"options": ["A", "B"]}}
        }))
        .unwrap();
        assert_eq!(convert(&wire, &room()).unwrap().options, vec!["A", "B"]);
    }

    #[test]
    fn revision_ignores_reactions_but_tracks_text() {
        let mut a = message("dot");
        a.content.text = "x".into();
        let mut b = a.clone();
        b.reactions.insert("dot".into(), "👍".into());
        assert_eq!(
            convert(&a, &room()).unwrap().revision,
            convert(&b, &room()).unwrap().revision
        );
        b.content.text = "y".into();
        assert_ne!(
            convert(&a, &room()).unwrap().revision,
            convert(&b, &room()).unwrap().revision
        );
    }

    #[test]
    fn definition_key_ignores_status_and_key_order() {
        let a = json!({"request_id": "r", "status": "pending", "params": {"a": 1, "b": 2}});
        let b = json!({"params": {"b": 2, "a": 1}, "status": "accepted", "request_id": "r"});
        assert_eq!(definition_key(&a), definition_key(&b));
        let c = json!({"request_id": "r", "params": {"a": 1, "b": 3}});
        assert_ne!(definition_key(&a), definition_key(&c));
    }

    #[test]
    fn send_errors_classify_delivery() {
        let http = |status| DotsError::Http {
            status,
            endpoint: "x",
            detail: None,
        };
        assert_eq!(map_error(http(400), true).kind, FailureKind::Rejected);
        // No detail: a real "not found" answer, still a rejection.
        assert_eq!(map_error(http(404), true).kind, FailureKind::Rejected);
        let bare_404 = DotsError::Http {
            status: 404,
            endpoint: "x",
            detail: Some("Not Found".into()),
        };
        let mapped = map_error(bare_404, true);
        assert_eq!(mapped.kind, FailureKind::Unavailable);
        assert!(mapped.message.contains("region or VPN"));
        assert_eq!(map_error(http(502), true).kind, FailureKind::Uncertain);
        assert_eq!(map_error(http(401), true).kind, FailureKind::NeedsLogin);
        assert_eq!(
            map_error(
                DotsError::RateLimited {
                    endpoint: "x",
                    retry_after: None
                },
                true
            )
            .kind,
            FailureKind::Transient
        );
        assert_eq!(
            map_error(DotsError::Network("t".into()), true).kind,
            FailureKind::Uncertain
        );
        assert_eq!(
            map_error(DotsError::Network("t".into()), false).kind,
            FailureKind::Transient
        );
    }

    #[test]
    fn older_checkpoints_load_and_pruning_keeps_active_tasks() {
        let mut state: SyncState = serde_json::from_value(json!({
            "v":1, "room_id":"r", "baseline_id":null, "linked_at":null, "recent":[]
        }))
        .unwrap();
        assert!(state.tasks.is_empty());
        for n in 0..55 {
            state.tasks.insert(
                format!("done-{n}"),
                SavedTask {
                    terminal: true,
                    updated_at: n,
                    ..Default::default()
                },
            );
            state
                .tasks
                .insert(format!("active-{n}"), SavedTask::default());
        }
        prune_tasks(&mut state.tasks);
        assert_eq!(
            state.tasks.values().filter(|task| task.terminal).count(),
            50
        );
        assert_eq!(
            state.tasks.values().filter(|task| !task.terminal).count(),
            55
        );
    }

    #[test]
    fn sync_state_window_is_bounded() {
        let mut state = SyncState::default();
        for i in 0..40 {
            state.remember(&format!("m{i}"));
        }
        state.remember("m39");
        assert_eq!(state.recent.len(), OVERLAP);
        assert_eq!(state.resume_after().as_deref(), Some("m8"));
    }
}

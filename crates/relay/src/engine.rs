//! The relay engine: mirrors one remote conversation into the owner's DM with
//! a bot, and the owner's DM messages back to the remote network.
//!
//! Both directions run under one apply lock, so the store never sees
//! interleaved half-applied events and a send's remote echo is always
//! processed after its reservation settled.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, mpsc, watch};

use crate::model::*;
use crate::render;
use crate::store::{
    ConfirmationCard, ConfirmationState, Link, Origin, PendingSend, RelayStore, StoreError, part,
};

const CHECKPOINT_KEY: &str = "connector.checkpoint";

/// A message from an Inline chat for the agent (see [`InlineEvent::Guest`]).
/// Stored from before it is sent until the agent's side has it, so a crash or
/// a lost answer in between is checked with `find_sent`, not sent twice.
#[derive(Serialize, Deserialize)]
struct GuestSend {
    chat_id: i64,
    message_id: i64,
    sender_name: Option<String>,
    chat_title: Option<String>,
    from: Option<Person>,
    threaded: bool,
    text: String,
    attempts: u32,
    next_at: i64,
    /// Given up on, with the reason. Whoever asked is still to be told.
    #[serde(default)]
    failed: Option<String>,
}

impl GuestSend {
    /// Whether `later`, from the same chat, waits for this one.
    fn goes_before(&self, later: &GuestSend) -> bool {
        self.failed.is_none() && self.chat_id == later.chat_id && self.message_id < later.message_id
    }
}

/// How long a message that may have arrived waits for its copy after a
/// reconnect, where only the copy tells (`Capabilities::request_ids`).
const COPY_WAIT_SECONDS: i64 = 5;
const MIRROR_OWNER_KEY: &str = "settings.mirror_owner";
const PENDING_RETRY_TICK: Duration = Duration::from_secs(15);
/// A signed-out or unavailable connector waits this long before its first
/// retry, doubling up to the max while the reason persists.
const PARKED_RETRY_MIN: Duration = Duration::from_secs(60);
const PARKED_RETRY_MAX: Duration = Duration::from_secs(10 * 60);
const READ_MARK_KEY: &str = "sync.agent_read_inline_id";
const PROFILE_NAME_KEY: &str = "profile.name";
const PROFILE_AVATAR_KEY: &str = "profile.avatar";
const FILE_RETRY_PREFIX: &str = "file_retry\u{1f}";
const MAX_FILE_ATTEMPTS: u32 = 6;
/// Tries to post something late while Inline has trouble: hours.
const MAX_LATE_POST_ATTEMPTS: u32 = 20;
const OWNER_TYPING_INTERVAL: Duration = Duration::from_secs(4);
const MAX_SEND_ATTEMPTS: u32 = 8;
/// Tags the stored id of a "not delivered yet" notice. Older releases stored
/// a bare marker ("1"), which must not be read as message 1.
const NOTICE_ID_PREFIX: &str = "id:";
const CONFIRMATION_CALLBACK_VERSION: u32 = 1;
const OPTION_CALLBACK_VERSION: u32 = 1;
/// Inline allows 8 button rows; each option takes one.
const MAX_REPLY_OPTIONS: usize = 8;
/// Inline's button label limit, in UTF-16 units.
const MAX_BUTTON_LABEL: usize = 64;
const MAX_APPLY_ATTEMPTS: u32 = 5;
/// An event is only given up on after failing this long too, so an Inline
/// outage (a deploy, a network drop) delays messages instead of losing them.
const MIN_APPLY_FAILING_FOR: Duration = Duration::from_secs(5 * 60);
/// An outage or a full disk holds an event this long before its failures
/// count toward a skip, so one event that always times out (a download
/// longer than the client allows) cannot block every event behind it.
const TRANSIENT_APPLY_GRACE: Duration = Duration::from_secs(60 * 60);
/// Set while the owner's latest prompt has no agent answer yet. A guest who
/// writes meanwhile isn't routed answers: the next one is likely the owner's,
/// and the owner may see a guest's answer but a guest must never see theirs.
const OWNER_WAITING_KEY: &str = "owner.waiting";
/// Set once the owner was told the connector needs sign-in; cleared when it
/// is ready again, so the next sign-out is told too.
const SIGNED_OUT_NOTICE_KEY: &str = "notice.signed_out";
/// An owner-side post in flight, keyed by its post key. See `post_as_owner`.
pub(crate) const MIRROR_INTENT_PREFIX: &str = "mirror.intent\u{1f}";
/// Reposts of a stuck intent before it is dropped, so one Inline can't take
/// never blocks the owner's messages.
const MAX_MIRROR_INTENT_ATTEMPTS: u32 = 3;
/// Guest requests on their way to the agent (see `GuestSend`).
const GUEST_SEND_PREFIX: &str = "guest.sending:";
/// Tries before whoever asked is told it couldn't be sent.
const MAX_GUEST_SEND_ATTEMPTS: u32 = 5;
/// Guest requests sent and not answered yet, by remote id.
const GUEST_PENDING_PREFIX: &str = "guest.pending:";
/// How long an agent message that replies to nothing may still answer the
/// one waiting guest request. Later ones (reminders, scheduled updates) stay
/// with the owner.
const GUEST_ROUTE_SECONDS: i64 = 15 * 60;
/// Guest chats shown the agent typing, so they can be cleared.
const TYPING_GUESTS_KEY: &str = "typing.guests";
/// Inline clients drop a typing indicator after about 6 s, so a long turn
/// re-sends it.
const TYPING_REFRESH: Duration = Duration::from_secs(4);
/// A connector that never says it stopped typing stops showing after this.
const TYPING_MAX: Duration = Duration::from_secs(15 * 60);
/// Turns of a network that reports them (see `Turns`).
const TURNS_KEY: &str = "guest.turns";
/// Answered turns remembered, for the agent's later messages in them.
const MAX_ANSWERED_TURNS: usize = 64;

/// Who each recent turn is for, on a network that reports turns. An agent
/// message answers the owner message that opened its turn, plus any sent
/// before it that the agent hadn't answered yet (it answers those together).
/// Its answers go to a guest only when every one of those came from that
/// guest's chat; any mix stays with the owner, who may see guests' answers.
#[derive(Debug, Default, Serialize, Deserialize)]
struct Turns {
    /// Owner messages with no agent answer yet, oldest first.
    open: Vec<OpenTurn>,
    /// Answered turns, oldest first.
    answered: VecDeque<AnsweredTurn>,
}

#[derive(Debug, Serialize, Deserialize)]
struct OpenTurn {
    turn: String,
    /// `None` for the owner.
    guest: Option<GuestTarget>,
    at: i64,
    /// The owner's message, when it replied to something: the answer then
    /// quotes it, so a reply in Inline reads as answered in place.
    #[serde(default)]
    reply: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct AnsweredTurn {
    turn: String,
    /// Where its answers go; `None` for the owner.
    guest: Option<GuestTarget>,
    /// The agent message that answered first, and the owner message it
    /// quotes (see `OpenTurn::reply`).
    first: String,
    quote: Option<String>,
}

/// Where an agent answer for a guest goes.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct GuestTarget {
    chat_id: i64,
    message_id: i64,
    at: i64,
    /// A subthread of the owner's DM: answers are posted without quoting.
    #[serde(default)]
    threaded: bool,
}

/// An agent message already posted for a guest.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct GuestReply {
    chat_id: i64,
    /// The message with its text; 0 while it only has files.
    inline_id: i64,
    rendered: String,
    /// Its files are posted there too. Older versions left a note instead.
    #[serde(default)]
    files: bool,
    /// The agent answered there with its own tools, so this text stays in its
    /// app.
    #[serde(default)]
    told: bool,
}

/// Relay failure (store or Inline side). Connector failures are handled and
/// reported through health instead.
#[derive(Debug, thiserror::Error)]
pub enum RelayError {
    /// Local store failure.
    #[error(transparent)]
    Store(#[from] StoreError),
    /// Inline side failure.
    #[error("Inline: {0}")]
    Inline(#[from] InlineError),
}

impl RelayError {
    /// Whether an outage (Inline unreachable, disk full or busy) caused it.
    pub fn is_transient(&self) -> bool {
        match self {
            Self::Store(error) => error.is_transient(),
            Self::Inline(error) => error.is_transient(),
        }
    }
}

/// Result alias.
pub type RelayResult<T> = Result<T, RelayError>;

/// Static relay settings.
#[derive(Clone, Debug)]
pub struct RelayConfig {
    /// The only Inline user the relay acts for.
    pub owner_user_id: i64,
    /// Agent name used in copy ("Dot").
    pub agent_name: String,
    /// Network name used in copy ("ChatGPT").
    pub network_name: String,
    /// Salt for correlation ids; unique per installation.
    pub request_salt: String,
    /// Whether messages the owner types in the remote app are mirrored into
    /// Inline by default (changeable with `/mirror`).
    pub mirror_owner_default: bool,
}

/// Snapshot for health reporting.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RelayHealth {
    /// Connector state; `None` while starting.
    pub connector: Option<ConnectorHealth>,
    /// Owner messages not yet confirmed delivered.
    pub pending_sends: usize,
    /// Unix seconds of the last applied remote event.
    pub last_remote_event_at: Option<i64>,
}

#[derive(Serialize, Deserialize)]
struct ConfirmationCallback {
    v: u32,
    k: String,
    a: String,
}

/// Payload of a reply option button: its position on the message.
#[derive(Serialize, Deserialize)]
struct OptionCallback {
    v: u32,
    o: usize,
}

/// Reply options shown on an agent message, keyed by its Inline id.
#[derive(Serialize, Deserialize)]
struct ReplyOptions {
    options: Vec<String>,
    /// The message text as last posted, to clear the buttons with.
    text: String,
    /// One was picked, or the message went away; the buttons are gone.
    closed: bool,
}

#[derive(Serialize, Deserialize)]
struct MirrorIntent {
    remote_id: String,
    key: String,
    text: String,
    reply_to: Option<i64>,
    silent: bool,
    /// For a file: `(key, locator, name)` to fetch it again.
    file: Option<(String, String, Option<String>)>,
    #[serde(default)]
    attempts: u32,
}

#[derive(Serialize, Deserialize)]
struct FileRetry {
    remote_id: String,
    key: String,
    locator: String,
    name: Option<String>,
    reply_to: Option<i64>,
    attempts: u32,
    next_at: i64,
    #[serde(default)]
    owner: bool,
    /// The chat it goes to, when that isn't the owner's DM.
    #[serde(default)]
    guest: Option<GuestTarget>,
    /// Times Inline didn't take it.
    #[serde(default)]
    posts: u32,
    /// Those of them where Inline answered, rather than being out of reach.
    #[serde(default)]
    refusals: u32,
    /// Inline never will. A note says so instead.
    #[serde(default)]
    not_taken: bool,
}

impl FileRetry {
    /// The download failed; the next try comes later each time.
    fn not_fetched(&mut self) {
        self.attempts += 1;
        self.next_at = now() + (30i64 << self.attempts.min(5)).min(900);
    }

    /// Inline didn't take the file.
    fn not_posted(&mut self, error: &InlineError) {
        self.posts += 1;
        self.next_at = now() + (30i64 << self.posts.min(5)).min(900);
        if !error.is_transient() {
            self.refusals += 1;
        }
        if !self.not_taken && (refused(error) || self.refusals >= 3) {
            self.not_taken = true;
            self.next_at = now();
        }
    }
}

#[derive(Serialize, Deserialize)]
struct StoredMedia {
    url: Option<String>,
    name: Option<String>,
    mime: Option<String>,
    size: Option<u64>,
}

/// The relay.
pub struct Relay {
    connector: Arc<dyn Connector>,
    inline: Arc<dyn InlineSide>,
    store: Arc<RelayStore>,
    config: RelayConfig,
    apply: Mutex<()>,
    health: watch::Sender<RelayHealth>,
    /// Last owner typing signal forwarded.
    owner_typing_at: std::sync::Mutex<Option<std::time::Instant>>,
    /// When set, the owner is told once in the DM that the connector needs
    /// sign-in, followed by this hint (how to sign in again).
    sign_out_notice: Option<String>,
    /// When the connector first stopped since it was last ready, and why: a
    /// reconnect logs how long the agent was unreachable.
    down_since: std::sync::Mutex<Option<(std::time::Instant, String)>>,
    /// When each soft Inline failure was last warned about, so an Inline
    /// outage during a long turn (typing re-sent every few seconds) warns
    /// once a minute per failure.
    soft_warned: std::sync::Mutex<HashMap<String, std::time::Instant>>,
    /// Since when the agent shows as typing, and in which lane chats.
    typing: std::sync::Mutex<TypingShown>,
    /// See [`Relay::with_other_chats`].
    other_chats: bool,
}

#[derive(Default)]
struct TypingShown {
    agent: Option<std::time::Instant>,
    lanes: HashMap<i64, std::time::Instant>,
}

impl std::fmt::Debug for Relay {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("Relay")
    }
}

impl Relay {
    /// Builds a relay.
    pub fn new(
        connector: Arc<dyn Connector>,
        inline: Arc<dyn InlineSide>,
        store: Arc<RelayStore>,
        config: RelayConfig,
    ) -> Self {
        let (health, _) = watch::channel(RelayHealth {
            connector: None,
            pending_sends: 0,
            last_remote_event_at: None,
        });
        Self {
            connector,
            inline,
            store,
            config,
            apply: Mutex::new(()),
            health,
            owner_typing_at: Default::default(),
            sign_out_notice: None,
            down_since: Default::default(),
            soft_warned: Default::default(),
            typing: Default::default(),
            other_chats: false,
        }
    }

    /// Lets the agent answer in chats other than the owner's DM and its
    /// threads. Off in every bridge for now: whoever asks elsewhere is told
    /// so, the agent isn't asked, and nothing from it is posted there.
    pub fn with_other_chats(mut self) -> Self {
        self.other_chats = true;
        self
    }

    /// Whether the agent answers outside the owner's DM.
    pub fn answers_other_chats(&self) -> bool {
        self.other_chats
    }

    /// Tells the owner in the DM, once per sign-out, that the connector
    /// needs sign-in and their messages wait; `hint` says how to sign in.
    pub fn with_sign_out_notice(mut self, hint: impl Into<String>) -> Self {
        self.sign_out_notice = Some(hint.into());
        self
    }

    /// Health updates.
    pub fn health(&self) -> watch::Receiver<RelayHealth> {
        self.health.subscribe()
    }

    /// Settles state left by a previous run. Call once before `run_remote`.
    pub async fn recover(&self) -> RelayResult<()> {
        let _guard = self.apply.lock().await;
        // An answer in flight is never resent. Persist the card text before
        // editing so a failed UI update can be completed on redelivery.
        for card in self.store.confirmations_in(ConfirmationState::Answering)? {
            let key = format!("confirmation_result:{}", card.key);
            let text = self.store.kv_get(&key)?.unwrap_or_else(|| render::confirmation_closed(
                &card.body,
                &format!("The bridge restarted while sending your answer. Check {} to see whether it went through.", self.config.network_name),
            ));
            self.store.kv_set(&key, &text)?;
            // A card Inline won't update now (deleted, or Inline down at
            // boot) mustn't keep the whole bridge from starting.
            match self.finish_confirmation(&card, &text).await {
                Ok(()) => {}
                Err(RelayError::Inline(error)) => log::warn!(
                    target: "inline::bridge::relay",
                    "couldn't close a confirmation card at startup: {error}"
                ),
                Err(error) => return Err(error),
            }
        }
        self.publish_pending_count()?;
        Ok(())
    }

    /// Runs the remote side until `shutdown` turns true. Restarts the
    /// connector with backoff after failures.
    pub async fn run_remote(&self, mut shutdown: watch::Receiver<bool>) -> RelayResult<()> {
        let mut backoff = Duration::from_secs(3);
        let mut parked_delay = PARKED_RETRY_MIN;
        let mut last_stop: Option<String> = None;
        // Runs in a row that ended needing sign-in.
        let mut signed_out_runs = 0u32;
        let mut apply_failures = HashMap::new();
        let mut retry_event = None;
        loop {
            if *shutdown.borrow() {
                return Ok(());
            }
            // A targeted realtime update may lie outside the poll window.
            // Retain its exact snapshot when restarting the connector.
            if let Some(event) = retry_event.take()
                && !self.apply_or_defer(&event, &mut apply_failures).await?
            {
                retry_event = Some(event);
                tokio::select! {
                    _ = tokio::time::sleep(backoff) => {}
                    _ = shutdown.changed() => {}
                }
                backoff = (backoff * 2).min(Duration::from_secs(60));
                continue;
            }
            let checkpoint = self.store.kv_get(CHECKPOINT_KEY)?;
            let (sender, mut receiver) = mpsc::channel(256);
            let started = tokio::time::Instant::now();
            let outcome = {
                // In a task of its own: polled here, it would stand still while
                // a branch below works, and a lock it holds (a sign-in being
                // renewed) would never be let go if that branch needs it.
                let connector = self.connector.clone();
                let mut run = tokio::task::JoinSet::new();
                run.spawn(async move { connector.run(checkpoint, sender).await });
                let mut tick = tokio::time::interval(PENDING_RETRY_TICK);
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut typing_tick = tokio::time::interval(TYPING_REFRESH);
                typing_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut run_result = None;
                // Waiting sends are retried only once this run's connector
                // has reported in: before that every try fails and uses up
                // one of the message's attempts. A degraded connector still
                // takes sends (a paused Dot reports so from its start and
                // never says Ready while it runs); one that needs sign-in
                // doesn't.
                let mut ready = false;
                loop {
                    tokio::select! {
                        biased;
                        _ = shutdown.changed() => {
                            if *shutdown.borrow() { return Ok(()); }
                        }
                        event = receiver.recv() => match event {
                            Some(event) => {
                                if let ConnectorEvent::Health(health) = &event {
                                    ready = !matches!(health, ConnectorHealth::NeedsLogin(_));
                                }
                                if !self.apply_or_defer(&event, &mut apply_failures).await? {
                                    retry_event = Some(event);
                                    break Err(ConnectorError::new(FailureKind::Transient, "couldn't update Inline; retrying"));
                                }
                            },
                            None => {
                                if let Some(result) = run_result.take() { break result; }
                                // Sender dropped but run still finishing.
                                break ended(run.join_next().await);
                            }
                        },
                        result = run.join_next(), if run_result.is_none() => {
                            // Drain anything the connector queued before returning.
                            run_result = Some(ended(result));
                        }
                        _ = typing_tick.tick() => {
                            if let Err(error) = self.refresh_typing().await {
                                log::debug!(target: "inline::bridge::relay", "typing refresh failed: {error}");
                            }
                        },
                        _ = tick.tick(), if ready => {
                            if let Err(error) = self.retry_pending().await {
                                log::warn!(target: "inline::bridge::relay", "pending retry failed: {error}");
                                self.set_connector_health(ConnectorHealth::Degraded(ConnectorHealth::INLINE_BEHIND.into()));
                            }
                        },
                    }
                }
            };
            self.forget_typing();
            if outcome.is_ok() || started.elapsed() > Duration::from_secs(120) {
                parked_delay = PARKED_RETRY_MIN;
                last_stop = None;
            }
            // A run that stayed up a while starts over at the shortest wait,
            // not at whatever earlier quick failures had grown it to.
            if started.elapsed() > Duration::from_secs(120) {
                backoff = Duration::from_secs(3);
            }
            let delay = match outcome {
                Ok(()) => {
                    signed_out_runs = 0;
                    Duration::from_secs(3)
                }
                Err(error) => {
                    let health = match error.kind {
                        FailureKind::NeedsLogin => {
                            ConnectorHealth::NeedsLogin(error.message.clone())
                        }
                        _ => ConnectorHealth::Degraded(error.message.clone()),
                    };
                    // A connector that keeps stopping for the same reason
                    // (signed out, region without the service) logs once.
                    if last_stop.as_deref() == Some(error.message.as_str()) {
                        log::debug!(target: "inline::bridge::relay", "connector still stopped: {}", error.message);
                    } else {
                        log::warn!(target: "inline::bridge::relay", "connector stopped: {}", error.message);
                    }
                    last_stop = Some(error.message.clone());
                    self.down_since
                        .lock()
                        .expect("down_since lock")
                        .get_or_insert_with(|| (std::time::Instant::now(), error.message.clone()));
                    self.set_connector_health(health);
                    signed_out_runs = if error.kind == FailureKind::NeedsLogin {
                        signed_out_runs + 1
                    } else {
                        0
                    };
                    // A session that ends often signs back in on the next
                    // try (Muse's remembered account), so the owner is told
                    // only when that try needs sign-in too.
                    if signed_out_runs >= 2
                        && let Err(notice_error) = self.tell_signed_out(&error).await
                    {
                        log::warn!(target: "inline::bridge::relay", "sign-in notice not posted: {notice_error}");
                    }
                    if matches!(
                        error.kind,
                        FailureKind::NeedsLogin | FailureKind::Unavailable
                    ) {
                        let delay = parked_delay;
                        parked_delay = (parked_delay * 2).min(PARKED_RETRY_MAX);
                        delay
                    } else {
                        backoff
                    }
                }
            };
            if started.elapsed() <= Duration::from_secs(120) {
                backoff = (backoff * 2).min(Duration::from_secs(60));
            }
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = shutdown.changed() => {}
            }
        }
    }

    async fn apply_or_defer(
        &self,
        event: &ConnectorEvent,
        failures: &mut HashMap<String, (u32, tokio::time::Instant)>,
    ) -> RelayResult<bool> {
        let key = match event {
            ConnectorEvent::Message(message) => format!("message:{}", message.id),
            ConnectorEvent::Task(task) => format!("task:{}", task.id),
            ConnectorEvent::Checkpoint(_) => "checkpoint".into(),
            ConnectorEvent::ReadUpTo(id) => format!("read:{id}"),
            ConnectorEvent::Profile(_) => "profile".into(),
            ConnectorEvent::Health(_)
            | ConnectorEvent::Typing(_)
            | ConnectorEvent::LaneTyping { .. } => "transient".into(),
        };
        let skipped_key = format!("apply_skipped:{}", text_hash(&key));
        let fingerprint = text_hash(&format!("{event:?}"));
        if self.store.kv_get(&skipped_key)?.as_deref() == Some(&fingerprint) {
            return Ok(true);
        }
        match self.handle_remote(event.clone()).await {
            Ok(()) => {
                failures.remove(&key);
                Ok(true)
            }
            Err(error) => {
                self.set_connector_health(ConnectorHealth::Degraded(
                    ConnectorHealth::INLINE_BEHIND.into(),
                ));
                let (attempts, since) = failures
                    .entry(key.clone())
                    .or_insert((0, tokio::time::Instant::now()));
                let failing_for = since.elapsed();
                // An outage or a full disk says nothing about the event: keep
                // it and retry for up to an hour before its failures count.
                if error.is_transient() && failing_for < TRANSIENT_APPLY_GRACE {
                    log::warn!(target: "inline::bridge::relay", "remote event apply waiting for Inline or the disk: {error}");
                    return Ok(false);
                }
                *attempts += 1;
                let attempts = *attempts;
                if attempts < MAX_APPLY_ATTEMPTS || failing_for < MIN_APPLY_FAILING_FOR {
                    log::warn!(target: "inline::bridge::relay", "remote event apply failed (attempt {attempts}): {error}");
                    return Ok(false);
                }
                // Checkpoint failures must never be skipped: otherwise later
                // events could advance past unapplied work after a store error.
                if matches!(event, ConnectorEvent::Checkpoint(_)) {
                    return Err(error);
                }
                log::error!(target: "inline::bridge::relay", "remote event skipped after {attempts} attempts: {error}");
                self.store.kv_set(&skipped_key, &fingerprint)?;
                failures.remove(&key);
                Ok(true)
            }
        }
    }

    /// Updates connection health, including failures of the hosting worker.
    pub fn set_connector_health(&self, health: ConnectorHealth) {
        if health == ConnectorHealth::Ready
            && let Some((since, reason)) = self.down_since.lock().expect("down_since lock").take()
        {
            log::info!(
                target: "inline::bridge::relay",
                "connector ready again after {}s (stopped: {reason})",
                since.elapsed().as_secs()
            );
        }
        self.health
            .send_modify(|current| current.connector = Some(health));
    }

    fn publish_pending_count(&self) -> RelayResult<()> {
        let count = self.store.pending_sends()?.len();
        self.health
            .send_modify(|current| current.pending_sends = count);
        Ok(())
    }

    fn inline_soft(&self, result: InlineResult<()>) {
        let Err(error) = result else { return };
        let text = error.to_string();
        let now = std::time::Instant::now();
        let mut warned = self.soft_warned.lock().expect("soft_warned lock");
        if warned
            .get(&text)
            .is_some_and(|at| now.duration_since(*at) < Duration::from_secs(60))
        {
            log::debug!(target: "inline::bridge::relay", "inline update failed again: {text}");
            return;
        }
        log::warn!(target: "inline::bridge::relay", "inline update failed: {text}");
        if warned.len() >= 32 {
            warned.clear();
        }
        warned.insert(text, now);
    }

    fn mirror_owner(&self) -> RelayResult<bool> {
        Ok(match self.store.kv_get(MIRROR_OWNER_KEY)?.as_deref() {
            Some("on") => true,
            Some("off") => false,
            _ => self.config.mirror_owner_default,
        })
    }

    // ---------------------------------------------------------------- remote

    /// Applies one connector event.
    pub async fn handle_remote(&self, event: ConnectorEvent) -> RelayResult<()> {
        let _guard = self.apply.lock().await;
        self.health
            .send_modify(|current| current.last_remote_event_at = Some(now()));
        match event {
            ConnectorEvent::Message(message) => self.apply_message(message).await,
            ConnectorEvent::Task(task) => self.apply_task(task).await,
            ConnectorEvent::Typing(active) => {
                {
                    let mut shown = self.typing.lock().expect("typing lock");
                    shown.agent = if active {
                        Some(shown.agent.unwrap_or_else(std::time::Instant::now))
                    } else {
                        None
                    };
                }
                self.apply_typing(active).await
            }
            ConnectorEvent::LaneTyping { lane, active } => {
                if let Some(chat_id) = self
                    .store
                    .kv_get(&format!("guest.root:{lane}"))?
                    .and_then(|value| value.parse::<i64>().ok())
                    && self.lane_answered(chat_id)?
                {
                    {
                        let mut shown = self.typing.lock().expect("typing lock");
                        if active {
                            shown
                                .lanes
                                .entry(chat_id)
                                .or_insert_with(std::time::Instant::now);
                        } else {
                            shown.lanes.remove(&chat_id);
                        }
                    }
                    self.inline_soft(self.inline.typing_in(chat_id, active).await);
                }
                Ok(())
            }
            ConnectorEvent::Checkpoint(checkpoint) => {
                self.store.kv_set(CHECKPOINT_KEY, &checkpoint)?;
                Ok(())
            }
            ConnectorEvent::Health(health) => {
                if health == ConnectorHealth::Ready {
                    self.store.kv_delete(SIGNED_OUT_NOTICE_KEY)?;
                    // Messages that waited out a sign-in or an outage go now,
                    // not when their backoff runs out.
                    self.pending_due_now()?;
                    for mut send in self.guest_sends()? {
                        send.next_at = send.next_at.min(now());
                        self.save_guest_send(&send)?;
                    }
                    self.follow_lanes()?;
                }
                self.set_connector_health(health);
                Ok(())
            }
            ConnectorEvent::ReadUpTo(remote_id) => self.apply_read(&remote_id).await,
            ConnectorEvent::Profile(profile) => self.apply_profile(profile).await,
        }
    }

    /// Makes the owner's waiting messages due. Without request ids only its
    /// copy tells that one arrived, so one that may have gives the copy a
    /// moment to come before it is sent again.
    fn pending_due_now(&self) -> RelayResult<()> {
        self.store.pending_due_by(now())?;
        if self.connector.capabilities().request_ids {
            return Ok(());
        }
        for send in self.store.pending_sends()? {
            let [attempted_key, ..] = crate::store::send_scratch_keys(send.inline_id);
            if self.store.kv_get(&attempted_key)?.is_some() {
                self.store.defer_send(
                    &send.request_id,
                    send.attempts,
                    now() + COPY_WAIT_SECONDS,
                )?;
            }
        }
        Ok(())
    }

    /// A crash right after a lane's first message can leave the connector not
    /// knowing the lane, and the answer unseen. All of them, not only those an
    /// answer is due in: writing in the DM forgets which those are
    /// (`clear_pending_guests`). The connector skips the ones it follows.
    fn follow_lanes(&self) -> RelayResult<()> {
        for (_, root) in self.store.kv_prefix("guest.thread:")? {
            self.connector.follow_lane(&root);
        }
        Ok(())
    }

    /// Re-sends typing that is still on, so it lasts through a long turn.
    pub(crate) async fn refresh_typing(&self) -> RelayResult<()> {
        let (agent, lanes) = {
            let mut shown = self.typing.lock().expect("typing lock");
            if shown
                .agent
                .is_some_and(|since| since.elapsed() > TYPING_MAX)
            {
                shown.agent = None;
            }
            shown.lanes.retain(|_, since| since.elapsed() <= TYPING_MAX);
            (
                shown.agent.is_some(),
                shown.lanes.keys().copied().collect::<Vec<_>>(),
            )
        };
        if agent {
            self.apply_typing(true).await?;
        }
        for chat_id in lanes {
            self.inline_soft(self.inline.typing_in(chat_id, true).await);
        }
        Ok(())
    }

    /// Typing ends with the connector run that showed it.
    fn forget_typing(&self) {
        *self.typing.lock().expect("typing lock") = TypingShown::default();
    }

    /// The agent's typing shows where its open turns came from: the owner's
    /// DM, and the chat of each guest it's answering. Guests never see it
    /// while it works on the owner's message alone.
    async fn apply_typing(&self, active: bool) -> RelayResult<()> {
        let mut owner = true;
        let mut guests: Vec<i64> = Vec::new();
        if active && self.connector.capabilities().turns {
            let since = now() - GUEST_ROUTE_SECONDS;
            let open = self
                .turns()?
                .open
                .into_iter()
                .filter(|open| open.at >= since)
                .map(|open| Ok(self.answered_there(open.guest)?.map(|guest| guest.chat_id)))
                .collect::<RelayResult<Vec<Option<i64>>>>()?;
            if !open.is_empty() {
                owner = open.iter().any(Option::is_none);
                guests = open.into_iter().flatten().collect();
                guests.sort_unstable();
                guests.dedup();
            }
        }
        let shown: Vec<i64> = self
            .store
            .kv_get(TYPING_GUESTS_KEY)?
            .and_then(|value| serde_json::from_str(&value).ok())
            .unwrap_or_default();
        for chat_id in shown.iter().filter(|chat| !guests.contains(chat)) {
            self.inline_soft(self.inline.typing_in(*chat_id, false).await);
        }
        for chat_id in &guests {
            self.inline_soft(self.inline.typing_in(*chat_id, true).await);
        }
        if guests.is_empty() {
            self.store.kv_delete(TYPING_GUESTS_KEY)?;
        } else {
            self.store.kv_set(
                TYPING_GUESTS_KEY,
                &serde_json::to_string(&guests).expect("chat ids serialize"),
            )?;
        }
        self.inline_soft(self.inline.typing(active && owner).await);
        Ok(())
    }

    async fn apply_read(&self, remote_id: &str) -> RelayResult<()> {
        let Some(inline_id) = self.store.inline_for_remote(remote_id)? else {
            return Ok(());
        };
        let current = self
            .store
            .kv_get(READ_MARK_KEY)?
            .and_then(|value| value.parse::<i64>().ok());
        if current.is_some_and(|current| current >= inline_id) {
            return Ok(());
        }
        match self.inline.mark_read(inline_id).await {
            Ok(()) => self.store.kv_set(READ_MARK_KEY, &inline_id.to_string())?,
            Err(error) => {
                log::warn!(target: "inline::bridge::relay", "read state not mirrored: {error}")
            }
        }
        Ok(())
    }

    async fn apply_profile(&self, profile: AgentProfile) -> RelayResult<()> {
        let name = profile.name.trim();
        if !name.is_empty() && self.store.kv_get(PROFILE_NAME_KEY)?.as_deref() != Some(name) {
            match self.inline.update_profile(Some(name), None).await {
                Ok(()) => self.store.kv_set(PROFILE_NAME_KEY, name)?,
                Err(error) => {
                    log::warn!(target: "inline::bridge::relay", "bot name not updated: {error}")
                }
            }
        }
        if let Some(locator) = profile.avatar.as_deref()
            && self.store.kv_get(PROFILE_AVATAR_KEY)?.as_deref() != Some(locator)
        {
            match self.connector.fetch_avatar(locator).await {
                Ok(Some(avatar)) => match self.inline.update_profile(None, Some(&avatar)).await {
                    Ok(()) => self.store.kv_set(PROFILE_AVATAR_KEY, locator)?,
                    Err(error) => log::warn!(
                        target: "inline::bridge::relay",
                        "bot photo not updated: {error}"
                    ),
                },
                Ok(None) => self.store.kv_set(PROFILE_AVATAR_KEY, locator)?,
                Err(error) => log::warn!(
                    target: "inline::bridge::relay",
                    "avatar download failed: {}",
                    error.message
                ),
            }
        }
        Ok(())
    }

    async fn apply_message(&self, message: RemoteMessage) -> RelayResult<()> {
        if self.apply_guest(&message).await? {
            return Ok(());
        }
        // Echo of a message this relay sent.
        if message.speaker == Speaker::Owner
            && let Some(pending) = self.echoed_send(&message)?
        {
            self.settle_delivered(&pending, &message.id).await?;
            self.publish_pending_count()?;
        }
        self.reconcile_message(&message).await
    }

    /// The waiting send that `message` is the echo of. Muse keeps no request
    /// id, so there the text decides, as in its own app: the oldest send that
    /// may have arrived, for a message not seen before.
    fn echoed_send(&self, message: &RemoteMessage) -> RelayResult<Option<PendingSend>> {
        if let Some(request_id) = message.client_request_id.as_deref() {
            return Ok(self.store.pending_by_request(request_id)?);
        }
        let text = message.text.trim();
        if self.connector.capabilities().request_ids
            || text.is_empty()
            || self.store.link(&message.id, part::TEXT)?.is_some()
        {
            return Ok(None);
        }
        for pending in self.store.pending_sends()? {
            let [attempted_key, ..] = crate::store::send_scratch_keys(pending.inline_id);
            let Some(attempted) = self.store.kv_get(&attempted_key)? else {
                continue;
            };
            // An edit may have changed the waiting text since.
            if pending.text.trim() == text || attempted == text_hash(&message.text) {
                return Ok(Some(pending));
            }
        }
        Ok(None)
    }

    async fn reconcile_message(&self, message: &RemoteMessage) -> RelayResult<()> {
        let mut link = self.store.link(&message.id, part::TEXT)?.unwrap_or(Link {
            remote_id: message.id.clone(),
            part: part::TEXT.into(),
            inline_id: None,
            origin: Origin::Remote,
            revision: None,
            agent_reaction: None,
            rendered: None,
        });
        let reply_to = match message.reply_to.as_deref() {
            Some(parent) => self.store.inline_for_remote(parent)?,
            None if message.speaker == Speaker::Agent => self.turn_quote(message)?,
            None => None,
        };
        let mirror = message.speaker != Speaker::Owner || self.mirror_owner()?;
        if link.origin == Origin::Remote {
            let existing = self.store.inline_for_remote(&message.id)?;
            let text = if message.deleted {
                existing.map(|_| render::deleted(&self.config.network_name))
            } else if !message.text.trim().is_empty() && (mirror || link.inline_id.is_some()) {
                Some(match message.speaker {
                    Speaker::System => render::system_notice(&message.text),
                    Speaker::Owner => render::agent_text(&message.text),
                    Speaker::Agent => render::agent_text(&message.text),
                })
            } else if link.inline_id.is_some() {
                Some(format!("_Text removed in {}._", self.config.network_name))
            } else {
                None
            };
            if let Some(text) = text {
                let rendered = text_hash(&text);
                if link.rendered.as_deref() != Some(&rendered) {
                    let as_owner = message.speaker == Speaker::Owner;
                    let options = if message.speaker == Speaker::Agent && !message.deleted {
                        &message.options[..message.options.len().min(MAX_REPLY_OPTIONS)]
                    } else {
                        &[]
                    };
                    match link.inline_id {
                        Some(inline_id) if as_owner => {
                            self.inline.edit_as_owner(inline_id, &text).await?
                        }
                        Some(inline_id) => {
                            self.edit_with_options(inline_id, &text, options).await?
                        }
                        None => {
                            let post = InlinePost {
                                text: text.clone(),
                                reply_to: if message.deleted {
                                    existing.or(reply_to)
                                } else {
                                    reply_to
                                },
                                key: format!("remote:{}:text", message.id),
                                file: None,
                                buttons: option_buttons(options),
                                silent: message.speaker != Speaker::Agent || message.deleted,
                                as_owner,
                            };
                            let posted = if as_owner {
                                self.post_as_owner(&message.id, &post, None).await?
                            } else {
                                self.inline.post(&post).await?
                            };
                            if !options.is_empty() {
                                self.save_reply_options(
                                    posted,
                                    &ReplyOptions {
                                        options: options.to_vec(),
                                        text: text.clone(),
                                        closed: false,
                                    },
                                )?;
                            }
                            link.inline_id = Some(posted);
                        }
                    }
                    link.rendered = Some(rendered);
                    self.store.put_link(&link)?;
                }
            }
        } else if message.deleted && link.rendered.as_deref() != Some("deleted") {
            if let Some(inline_id) = link.inline_id {
                self.notice(
                    inline_id,
                    format!("remote-deleted:{}", message.id),
                    render::deleted(&self.config.network_name),
                )
                .await?;
            }
            link.rendered = Some("deleted".into());
            self.store.put_link(&link)?;
        }

        // Reconcile parts on every snapshot, including a replay of a revision
        // whose text succeeded before another part failed.
        if link.origin == Origin::Remote
            && mirror
            && !message.deleted
            && message.speaker != Speaker::System
        {
            for file in &message.files {
                self.mirror_file(message, file, reply_to).await?;
            }
        }
        if link.agent_reaction != message.agent_reaction
            && let Some(target) = self.store.inline_for_remote(&message.id)?
        {
            if let Some(old) = link.agent_reaction.as_deref() {
                self.inline.react(target, old, true).await?;
                link.agent_reaction = None;
                self.store.put_link(&link)?;
            }
            if let Some(new) = message.agent_reaction.as_deref() {
                self.inline.react(target, new, false).await?;
                link.agent_reaction = Some(new.to_owned());
                self.store.put_link(&link)?;
            }
        }
        self.reconcile_owner_reaction(message).await?;
        if message.speaker == Speaker::Agent {
            let anchor = self.store.inline_for_remote(&message.id)?.or(reply_to);
            // In ChatGPT a task is shown as a card at the message that started
            // it. Post the card there now, so it keeps its place; progress
            // updates edit it later.
            if let Some(task_id) = &message.task_id
                && !message.deleted
                && self.store.task(task_id)?.is_none()
            {
                let key = format!("task_anchor:{task_id}");
                if self.store.kv_get(&key)?.is_none()
                    && let Some(anchor) = anchor
                {
                    self.store.kv_set(&key, &anchor.to_string())?;
                }
                let card = self
                    .apply_task_card(&TaskUpdate {
                        id: task_id.clone(),
                        title: None,
                        label: "Starting…".into(),
                        terminal: false,
                        entries: Vec::new(),
                    })
                    .await?;
                // A task-only message is the card; replies to the card
                // answer that message.
                self.store.put_link(&Link {
                    remote_id: message.id.clone(),
                    part: "task".into(),
                    inline_id: Some(card),
                    origin: Origin::Remote,
                    revision: None,
                    agent_reaction: None,
                    rendered: None,
                })?;
            }
            if let Some(task_id) = &message.task_id {
                let remote_key = format!("task_anchor_remote:{task_id}");
                if self.store.kv_get(&remote_key)?.is_none() {
                    self.store.kv_set(&remote_key, &message.id)?;
                }
                let key = format!("task_anchor:{task_id}");
                if self.store.kv_get(&key)?.is_none()
                    && let Some(anchor) = anchor
                {
                    self.store.kv_set(&key, &anchor.to_string())?;
                }
            }
            if let Some(confirmation) = &message.confirmation {
                if let Some(card) = self.store.confirmation(&confirmation.key)? {
                    if card.state == ConfirmationState::Answering {
                        if let Some(text) = self
                            .store
                            .kv_get(&format!("confirmation_result:{}", card.key))?
                        {
                            self.finish_confirmation(&card, &text).await?;
                        }
                    } else if card.state == ConfirmationState::Open {
                        let status = if message.deleted {
                            Some("Deleted in the original conversation.".into())
                        } else if let ConfirmationStatus::Closed(status) = &confirmation.status {
                            Some(render::closed_status(status))
                        } else {
                            None
                        };
                        if let Some(status) = status {
                            let text = render::confirmation_closed(&card.body, &status);
                            self.inline.edit(card.inline_id, &text, Some(&[])).await?;
                            self.store.transition_confirmation(
                                &card.key,
                                ConfirmationState::Open,
                                ConfirmationState::Done,
                            )?;
                        }
                    }
                } else if !message.deleted {
                    self.post_confirmation(message, confirmation, anchor)
                        .await?;
                }
            }
            self.inline_soft(self.inline.typing(false).await);
        }
        // A revision describes a fully reconciled snapshot; partial successes
        // above remain durable and safe to revisit after a restart.
        link.revision = Some(message.revision.clone());
        self.store.put_link(&link)?;
        Ok(())
    }

    /// Mirrors the owner's reaction made in the remote app as the owner's own
    /// Inline reaction. The same key records reactions sent from Inline, so an
    /// echo in either direction is a no-op.
    async fn reconcile_owner_reaction(&self, message: &RemoteMessage) -> RelayResult<()> {
        let key = format!("owner_reaction:{}", message.id);
        let current = self.store.kv_get(&key)?.filter(|value| !value.is_empty());
        if current == message.owner_reaction {
            return Ok(());
        }
        let Some(target) = self.store.inline_for_remote(&message.id)? else {
            return Ok(());
        };
        if let Some(old) = current.as_deref() {
            self.inline.react_as_owner(target, old, true).await?;
            self.store.kv_set(&key, "")?;
        }
        if let Some(new) = message.owner_reaction.as_deref() {
            self.inline.react_as_owner(target, new, false).await?;
            self.store.kv_set(&key, new)?;
        }
        Ok(())
    }

    async fn mirror_file(
        &self,
        message: &RemoteMessage,
        file: &RemoteFile,
        reply_to: Option<i64>,
    ) -> RelayResult<()> {
        let part = format!("{}{}", part::FILE_PREFIX, file.key);
        if self.store.link(&message.id, &part)?.is_some()
            || self
                .store
                .kv_get(&file_retry_key(&message.id, &file.key))?
                .is_some()
        {
            return Ok(());
        }
        let owner = message.speaker == Speaker::Owner;
        let name = file.name.clone().unwrap_or_else(|| "file".into());
        let key = format!("remote:{}:{part}", message.id);
        let retry_key = file_retry_key(&message.id, &file.key);
        let mut retry = FileRetry {
            remote_id: message.id.clone(),
            key: file.key.clone(),
            locator: file.locator.clone(),
            name: file.name.clone(),
            reply_to,
            attempts: 1,
            next_at: now() + 30,
            owner,
            guest: None,
            posts: 0,
            refusals: 0,
            not_taken: false,
        };
        let post = match self.connector.fetch_file(&message.id, file).await {
            Ok(Some(data)) => InlinePost {
                text: String::new(),
                reply_to,
                key,
                file: Some(data),
                buttons: Vec::new(),
                silent: owner,
                as_owner: owner,
            },
            Ok(None) => InlinePost {
                text: self.file_text(
                    owner,
                    &render::file_unavailable(&name, &self.config.network_name),
                ),
                reply_to,
                key,
                file: None,
                buttons: Vec::new(),
                silent: true,
                as_owner: owner,
            },
            Err(error) => {
                log::warn!(target: "inline::bridge::relay", "file download failed: {}", error.message);
                return self.save_file_retry(&retry_key, &retry);
            }
        };
        let posted = if owner {
            let source = (file.key.clone(), file.locator.clone(), file.name.clone());
            self.post_as_owner(&message.id, &post, Some(source)).await
        } else {
            self.inline.post(&post).await.map_err(RelayError::from)
        };
        let inline_id = match posted {
            // One file Inline won't take holds up no other answer.
            Err(RelayError::Inline(error)) if !error.is_transient() => {
                log::warn!(target: "inline::bridge::relay", "file not posted, trying again later: {error}");
                retry.not_posted(&error);
                return self.save_file_retry(&retry_key, &retry);
            }
            posted => posted?,
        };
        self.store.put_link(&Link {
            remote_id: message.id.clone(),
            part,
            inline_id: Some(inline_id),
            origin: Origin::Remote,
            revision: None,
            agent_reaction: None,
            rendered: None,
        })?;
        Ok(())
    }

    async fn post_confirmation(
        &self,
        message: &RemoteMessage,
        confirmation: &Confirmation,
        reply_to: Option<i64>,
    ) -> RelayResult<()> {
        if self.store.confirmation(&confirmation.key)?.is_some() {
            return Ok(());
        }
        let body = render::confirmation_body(confirmation);
        let open = confirmation.answerable && confirmation.status == ConfirmationStatus::Pending;
        let (text, buttons, state) = match (&confirmation.status, open) {
            (_, true) => (
                body.clone(),
                confirmation_buttons(&confirmation.key),
                ConfirmationState::Open,
            ),
            (ConfirmationStatus::Pending, false) => (
                render::confirmation_closed(
                    &body,
                    &format!("Answer this in {}.", self.config.network_name),
                ),
                Vec::new(),
                ConfirmationState::Done,
            ),
            (ConfirmationStatus::Closed(status), false) => (
                render::confirmation_closed(&body, &render::closed_status(status)),
                Vec::new(),
                ConfirmationState::Done,
            ),
        };
        let inline_id = self
            .inline
            .post(&InlinePost {
                text,
                reply_to,
                key: format!("remote:{}:confirmation:{}", message.id, confirmation.key),
                file: None,
                buttons,
                silent: false,
                as_owner: false,
            })
            .await?;
        self.store.put_confirmation(&ConfirmationCard {
            key: confirmation.key.clone(),
            remote_id: message.id.clone(),
            inline_id,
            state,
            body,
        })?;
        Ok(())
    }

    async fn apply_task(&self, task: TaskUpdate) -> RelayResult<()> {
        let card = self.apply_task_card(&task).await?;
        let remote_id = format!("task:{}", task.id);
        for entry in &task.entries {
            if entry.text.trim().is_empty() || self.store.link(&remote_id, &entry.id)?.is_some() {
                continue;
            }
            let inline_id = self
                .inline
                .post(&InlinePost {
                    text: render::task_entry(entry),
                    reply_to: Some(card),
                    key: format!("task:{}:{}", task.id, entry.id),
                    file: None,
                    buttons: Vec::new(),
                    silent: entry.speaker != Speaker::Agent,
                    as_owner: false,
                })
                .await?;
            self.store.put_link(&Link {
                remote_id: remote_id.clone(),
                part: entry.id.clone(),
                inline_id: Some(inline_id),
                origin: Origin::Remote,
                revision: None,
                agent_reaction: None,
                rendered: None,
            })?;
        }
        Ok(())
    }

    async fn apply_task_card(&self, task: &TaskUpdate) -> RelayResult<i64> {
        let rendered = render::task_card(task);
        match self.store.task(&task.id)? {
            Some((inline_id, previous)) if previous == rendered => Ok(inline_id),
            Some((inline_id, _)) => {
                self.inline.edit(inline_id, &rendered, None).await?;
                self.store.put_task(&task.id, inline_id, &rendered)?;
                Ok(inline_id)
            }
            None => {
                let anchor = self
                    .store
                    .kv_get(&format!("task_anchor:{}", task.id))?
                    .and_then(|id| id.parse().ok());
                let inline_id = self
                    .inline
                    .post(&InlinePost {
                        text: rendered.clone(),
                        reply_to: anchor,
                        key: format!("task:{}", task.id),
                        file: None,
                        buttons: Vec::new(),
                        silent: true,
                        as_owner: false,
                    })
                    .await?;
                self.store.put_task(&task.id, inline_id, &rendered)?;
                Ok(inline_id)
            }
        }
    }

    // ---------------------------------------------------------------- inline

    /// Applies one event from the owner DM. The caller acknowledges the Inline
    /// delivery only after this returns `Ok`.
    pub async fn handle_inline(&self, event: InlineEvent) -> RelayResult<()> {
        let _guard = self.apply.lock().await;
        match event {
            InlineEvent::Message {
                message_id,
                sender_id,
                text,
                reply_to,
                media,
                edited,
            } => {
                if sender_id != self.config.owner_user_id {
                    return Ok(());
                }
                if edited && self.store.inbound_handled(message_id)? {
                    return self.owner_edit(message_id, &text).await;
                }
                self.owner_message(message_id, text, reply_to, media).await
            }
            InlineEvent::Unsupported {
                message_id,
                sender_id,
            } => {
                if sender_id != self.config.owner_user_id
                    || !self.store.mark_inbound(message_id, "unsupported", now())?
                {
                    return Ok(());
                }
                self.notice(
                    message_id,
                    format!("unsupported:{message_id}"),
                    format!(
                        "This kind of message can't be sent to your {} yet.",
                        self.config.agent_name
                    ),
                )
                .await
            }
            InlineEvent::Guest {
                chat_id,
                message_id,
                sender_name,
                chat_title,
                from,
                threaded,
                text,
            } => {
                self.guest_message(GuestSend {
                    chat_id,
                    message_id,
                    sender_name,
                    chat_title,
                    from,
                    threaded,
                    text,
                    attempts: 0,
                    next_at: now(),
                    failed: None,
                })
                .await
            }
            InlineEvent::Deleted { message_id } => self.owner_delete(message_id).await,
            InlineEvent::Typing { user_id, active } => {
                if user_id != self.config.owner_user_id || !active {
                    return Ok(());
                }
                let due = {
                    let mut last = self
                        .owner_typing_at
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    let due = last.is_none_or(|at| at.elapsed() >= OWNER_TYPING_INTERVAL);
                    if due {
                        *last = Some(std::time::Instant::now());
                    }
                    due
                };
                if due && let Err(error) = self.connector.owner_typing().await {
                    log::debug!(target: "inline::bridge::relay", "typing not forwarded: {}", error.message);
                }
                Ok(())
            }
            InlineEvent::Reaction {
                message_id,
                user_id,
                emoji,
                removed,
            } => {
                if user_id != self.config.owner_user_id {
                    return Ok(());
                }
                self.owner_reaction(message_id, &emoji, removed).await
            }
            InlineEvent::Action {
                interaction_id,
                message_id,
                actor_id,
                data,
            } => {
                self.action(interaction_id, message_id, actor_id, &data)
                    .await
            }
        }
    }

    /// Update queued text; delivered messages can only be edited in Inline.
    async fn owner_edit(&self, message_id: i64, text: &str) -> RelayResult<()> {
        if let Some(pending) = self.store.pending_by_inline(message_id)? {
            self.store.update_pending_text(&pending.request_id, text)?;
            let [_, key, _] = crate::store::send_scratch_keys(message_id);
            if self.store.kv_get(&key)?.is_none() {
                self.notice(
                    message_id,
                    key.clone(),
                    "Updated the queued message. The bridge will check delivery before retrying."
                        .into(),
                )
                .await?;
                self.store.kv_set(&key, "1")?;
            }
            return Ok(());
        }
        // Only a message the owner sent from Inline is theirs to edit. Mirrored
        // owner messages from the remote are edited by the bridge itself (a
        // call summary arrives after the call), and those edits echo back here.
        let Some(remote_id) = self.store.remote_for_inline(message_id)? else {
            return Ok(());
        };
        let from_inline = self
            .store
            .link(&remote_id, part::TEXT)?
            .is_some_and(|link| {
                link.origin == Origin::Inline && link.inline_id == Some(message_id)
            });
        if !from_inline {
            return Ok(());
        }
        let key = format!("edit_notice:{message_id}");
        if self.store.kv_get(&key)?.is_some() {
            return Ok(());
        }
        self.notice(
            message_id,
            key.clone(),
            format!(
                "Edits stay in Inline. Your {} still has the original; send a new message to change it.",
                self.config.agent_name
            ),
        )
        .await?;
        self.store.kv_set(&key, "1")?;
        Ok(())
    }

    /// Deletions cannot reach the remote; say so once for a delivered message.
    async fn owner_delete(&self, message_id: i64) -> RelayResult<()> {
        // Deleted before it reached the agent: it never will.
        if let Some(pending) = self.store.pending_by_inline(message_id)? {
            let notice = self.delayed_notice(message_id)?;
            self.store.settle_send(&pending.request_id, None)?;
            self.publish_pending_count()?;
            if let Some(id) = notice {
                let text = format!(
                    "Not sent: you deleted it before it reached {}.",
                    self.config.agent_name
                );
                self.inline_soft(self.inline.edit(id, &text, None).await);
            }
            return Ok(());
        }
        let Some(remote_id) = self.store.remote_for_inline(message_id)? else {
            return Ok(());
        };
        let Some(link) = self.store.link(&remote_id, part::TEXT)? else {
            return Ok(());
        };
        if link.origin != Origin::Inline || link.inline_id != Some(message_id) {
            return Ok(());
        }
        let key = format!("delete_notice:{message_id}");
        if self.store.kv_get(&key)?.is_some() {
            return Ok(());
        }
        self.store.kv_set(&key, "1")?;
        self.inline
            .post(&InlinePost {
                text: format!(
                    "_You deleted a message here. It is still in {}; it can't be deleted from Inline._",
                    self.config.network_name
                ),
                reply_to: None,
                key,
                file: None,
                buttons: Vec::new(),
                silent: true,
                as_owner: false,
            })
            .await?;
        Ok(())
    }

    /// Tells the owner, once per sign-out, that messages wait for sign-in.
    async fn tell_signed_out(&self, error: &ConnectorError) -> RelayResult<()> {
        let Some(hint) = self.sign_out_notice.as_deref() else {
            return Ok(());
        };
        if self.store.kv_get(SIGNED_OUT_NOTICE_KEY)?.is_some() {
            return Ok(());
        }
        let stamp = now();
        self.inline
            .post(&InlinePost {
                text: render::signed_out(
                    &self.config.agent_name,
                    &self.config.network_name,
                    &error.message,
                    hint,
                ),
                reply_to: None,
                key: format!("signed-out:{stamp}"),
                file: None,
                buttons: Vec::new(),
                silent: false,
                as_owner: false,
            })
            .await?;
        self.store
            .kv_set(SIGNED_OUT_NOTICE_KEY, &stamp.to_string())?;
        Ok(())
    }

    async fn notice(&self, reply_to: i64, key: String, text: String) -> RelayResult<()> {
        self.inline
            .post(&InlinePost {
                text,
                reply_to: Some(reply_to),
                key,
                file: None,
                buttons: Vec::new(),
                silent: true,
                as_owner: false,
            })
            .await?;
        Ok(())
    }

    async fn owner_message(
        &self,
        message_id: i64,
        text: String,
        reply_to: Option<i64>,
        media: Option<InlineMedia>,
    ) -> RelayResult<()> {
        self.finish_owner_posts().await?;
        if self.store.inbound_handled(message_id)? {
            return Ok(());
        }
        // Anything the bridge posted itself is linked to its remote message;
        // as an owner post it reads like a new message, so never send it back.
        if self.store.remote_for_inline(message_id)?.is_some() {
            self.store.mark_inbound(message_id, "mirrored", now())?;
            return Ok(());
        }
        if self.handle_command(message_id, &text).await? {
            return Ok(());
        }
        let capabilities = self.connector.capabilities();
        if media.is_some() && !capabilities.send_files {
            self.notice(
                message_id,
                format!("rejected:{message_id}"),
                format!(
                    "{} can't receive files from Inline yet.",
                    self.config.agent_name
                ),
            )
            .await?;
            self.store.mark_inbound(message_id, "rejected", now())?;
            return Ok(());
        }
        if text.trim().is_empty() && media.is_none() {
            self.store.mark_inbound(message_id, "empty", now())?;
            return Ok(());
        }
        // The owner is talking now; the agent's next answers are theirs.
        self.clear_pending_guests()?;
        self.store.kv_set(OWNER_WAITING_KEY, "1")?;
        let remote_reply_to = match reply_to {
            Some(parent) => self.remote_target(parent)?,
            None => None,
        };
        let pending = PendingSend {
            request_id: correlation_id(&self.config.request_salt, message_id),
            inline_id: message_id,
            reply_to: remote_reply_to,
            text,
            media: media.as_ref().map(|media| {
                serde_json::to_string(&StoredMedia {
                    url: media.url.clone(),
                    name: media.name.clone(),
                    mime: media.mime.clone(),
                    size: media.size,
                })
                .expect("media serializes")
            }),
            attempts: 0,
            next_attempt_at: now(),
        };
        self.store.reserve_send(&pending)?;
        self.store.mark_inbound(message_id, "reserved", now())?;
        self.publish_pending_count()?;
        // Keep the owner's order: behind an earlier message still waiting on
        // a retry, this one goes out after it (`retry_pending`).
        if self
            .store
            .pending_sends()?
            .iter()
            .any(|earlier| earlier.inline_id < message_id)
        {
            return Ok(());
        }
        self.attempt_send(pending).await
    }

    async fn attempt_send(&self, pending: PendingSend) -> RelayResult<()> {
        let attempts = pending.attempts + 1;
        // A retry first checks whether an earlier attempt already landed.
        if pending.attempts > 0 {
            match self
                .connector
                .find_sent(&pending.request_id, pending.reply_to.as_deref())
                .await
            {
                Ok(Some(remote_id)) => {
                    self.settle_delivered(&pending, &remote_id).await?;
                    return self.publish_pending_count();
                }
                Ok(None) => {}
                Err(error) => return self.defer(&pending, attempts, &error).await,
            }
        }
        let file = match &pending.media {
            None => None,
            Some(raw) => {
                let stored: StoredMedia = serde_json::from_str(raw).map_err(|error| {
                    RelayError::Store(StoreError::from(rusqlite::Error::ToSqlConversionFailure(
                        Box::new(error),
                    )))
                })?;
                let media = InlineMedia {
                    url: stored.url,
                    name: stored.name,
                    mime: stored.mime,
                    size: stored.size,
                };
                let limit = self.connector.capabilities().max_file_bytes;
                let too_large = media.size.is_some_and(|size| size as usize > limit);
                match self.inline.fetch_media(&media, limit).await {
                    Ok(data) => Some(data),
                    Err(error) if too_large => {
                        return self
                            .settle_failed(&pending, format!("Couldn't send that file: {error}"))
                            .await;
                    }
                    // Downloading from Inline failed (network, a link not
                    // ready yet): retry like any send, then give up with a
                    // notice.
                    Err(error) => {
                        return self
                            .defer(
                                &pending,
                                attempts,
                                &ConnectorError::new(
                                    FailureKind::Transient,
                                    format!("couldn't download the file from Inline: {error}"),
                                ),
                            )
                            .await;
                    }
                }
            }
        };
        let outbound = OutboundMessage {
            request_id: pending.request_id.clone(),
            text: pending.text.clone(),
            file,
            reply_to: pending.reply_to.clone(),
            context: None,
        };
        let [attempted_key, ..] = crate::store::send_scratch_keys(pending.inline_id);
        let may_have_arrived = self.store.kv_get(&attempted_key)?.is_some();
        self.store
            .kv_set(&attempted_key, &text_hash(&pending.text))?;
        match self.connector.send(&outbound).await {
            Ok(remote_id) => {
                self.settle_delivered(&pending, &remote_id).await?;
                // Writing back means the owner has read everything before it.
                if let Err(error) = self.connector.mark_read(&remote_id).await {
                    log::debug!(target: "inline::bridge::relay", "read state not sent: {}", error.message);
                }
                self.publish_pending_count()
            }
            Err(error) if error.kind == FailureKind::Rejected => {
                let reason = error.message.trim_end();
                let end = if reason.ends_with(['.', '!', '?']) {
                    ""
                } else {
                    "."
                };
                let text = format!(
                    "{} didn't accept this message: {reason}{end}",
                    self.config.network_name
                );
                self.settle_failed(&pending, text).await
            }
            Err(error) => {
                // Surely not there: a message with this text isn't its echo.
                if error.kind != FailureKind::Uncertain && !may_have_arrived {
                    self.store.kv_delete(&attempted_key)?;
                }
                self.defer(&pending, attempts, &error).await
            }
        }
    }

    async fn settle_delivered(&self, pending: &PendingSend, remote_id: &str) -> RelayResult<()> {
        // A queued edit cannot change a POST that already reached the remote
        // while its response was lost. Keep the correlation id and explain
        // which version landed rather than sending a duplicate.
        let [attempted_key, queued_edit_key, _] =
            crate::store::send_scratch_keys(pending.inline_id);
        if self.store.kv_get(&queued_edit_key)?.is_some()
            && self
                .store
                .kv_get(&attempted_key)?
                .is_some_and(|attempted| attempted != text_hash(&pending.text))
        {
            self.notice(pending.inline_id, format!("queued_edit_delivered:{}", pending.inline_id),
                format!("{} received the earlier version before your edit. Send a new message with the correction.", self.config.network_name)).await?;
        }
        let delayed_notice = self.delayed_notice(pending.inline_id)?;
        self.store
            .settle_send(&pending.request_id, Some(remote_id))?;
        // The owner was told it was late; now the notice says it arrived.
        if let Some(id) = delayed_notice {
            let text = format!("Delivered to {} after a delay.", self.config.agent_name);
            self.inline_soft(self.inline.edit(id, &text, None).await);
        }
        Ok(())
    }

    /// The "not delivered yet" notice posted for this message, if its id is
    /// known.
    fn delayed_notice(&self, inline_id: i64) -> RelayResult<Option<i64>> {
        let [.., notice_key] = crate::store::send_scratch_keys(inline_id);
        Ok(self
            .store
            .kv_get(&notice_key)?
            .and_then(|value| value.strip_prefix(NOTICE_ID_PREFIX)?.parse::<i64>().ok())
            .filter(|id| *id > 0))
    }

    /// Gives up on a send and says why. A "not delivered yet" notice becomes
    /// the explanation, so the chat doesn't keep a stale promise beside it.
    async fn settle_failed(&self, pending: &PendingSend, text: String) -> RelayResult<()> {
        let notice = self.delayed_notice(pending.inline_id)?;
        self.store.settle_send(&pending.request_id, None)?;
        self.publish_pending_count()?;
        if let Some(id) = notice {
            match self.inline.edit(id, &text, None).await {
                Ok(()) => return Ok(()),
                Err(error) => log::debug!(
                    target: "inline::bridge::relay",
                    "delayed notice edit failed, posting instead: {error}"
                ),
            }
        }
        self.notice(
            pending.inline_id,
            format!("failed:{}", pending.inline_id),
            text,
        )
        .await
    }

    async fn defer(
        &self,
        pending: &PendingSend,
        attempts: u32,
        error: &ConnectorError,
    ) -> RelayResult<()> {
        // Waiting on the owner (sign-in) or on the network coming back to
        // this location never gives up; the message stays queued.
        let waits = matches!(
            error.kind,
            FailureKind::NeedsLogin | FailureKind::Unavailable
        );
        if attempts >= MAX_SEND_ATTEMPTS && !waits {
            let text = format!(
                "Couldn't deliver this to {} after several tries ({}). Send it again if it isn't there.",
                self.config.agent_name, error.message
            );
            return self.settle_failed(pending, text).await;
        }
        let delay = 15i64 << attempts.min(6);
        self.store
            .defer_send(&pending.request_id, attempts, now() + delay.min(900))?;
        // A single blip (a link the network rotates, a quick reconnect) is
        // retried as soon as the connector is ready again, so the owner
        // hears of it only when a retry fails too, or right away when they
        // must act (sign-in) or the network isn't served here.
        let [.., notice_key] = crate::store::send_scratch_keys(pending.inline_id);
        if (waits || attempts >= 2) && self.store.kv_get(&notice_key)?.is_none() {
            let reason = if error.kind == FailureKind::NeedsLogin {
                format!("{} sign-in is needed", self.config.network_name)
            } else {
                error.message.clone()
            };
            let id = self
                .inline
                .post(&InlinePost {
                    text: format!("Not delivered yet ({reason}). The bridge will keep trying."),
                    reply_to: Some(pending.inline_id),
                    key: format!("delayed:{}", pending.inline_id),
                    file: None,
                    buttons: Vec::new(),
                    silent: true,
                    as_owner: false,
                })
                .await?;
            // Kept so the notice can say so once the message lands.
            self.store
                .kv_set(&notice_key, &format!("{NOTICE_ID_PREFIX}{id}"))?;
        }
        Ok(())
    }

    /// Retries due reservations. Runs on a timer inside `run_remote`.
    pub async fn retry_pending(&self) -> RelayResult<()> {
        let _guard = self.apply.lock().await;
        self.retry_files().await?;
        self.retry_guest_sends().await?;
        let now = now();
        // Oldest first, and never past one that isn't due: later messages
        // must not overtake it.
        for pending in self.store.pending_sends()? {
            if pending.next_attempt_at > now {
                break;
            }
            // Mark as tried before the network call so a crash in between is
            // reconciled with `find_sent` rather than blindly resent.
            let pending = PendingSend {
                attempts: pending.attempts.max(1),
                ..pending
            };
            self.attempt_send(pending).await?;
        }
        Ok(())
    }

    async fn retry_files(&self) -> RelayResult<()> {
        for (key, raw) in self.store.kv_prefix(FILE_RETRY_PREFIX)? {
            let Ok(mut retry) = serde_json::from_str::<FileRetry>(&raw) else {
                self.store.kv_delete(&key)?;
                continue;
            };
            if retry.next_at > now() {
                continue;
            }
            let part = format!("{}{}", part::FILE_PREFIX, retry.key);
            if self.store.link(&retry.remote_id, &part)?.is_some() {
                self.store.kv_delete(&key)?;
                continue;
            }
            let file = RemoteFile {
                key: retry.key.clone(),
                locator: retry.locator.clone(),
                name: retry.name.clone(),
            };
            let name = retry.name.clone().unwrap_or_else(|| "file".into());
            let unavailable = render::file_unavailable(&name, &self.config.network_name);
            let fetched = if retry.not_taken {
                Ok(None)
            } else {
                self.connector.fetch_file(&retry.remote_id, &file).await
            };
            if let Some(target) = self.answered_there(retry.guest.clone())? {
                if fetched.is_ok() || retry.attempts + 1 >= MAX_FILE_ATTEMPTS {
                    let posted = self
                        .post_guest_file(&retry, &target, fetched.unwrap_or(None))
                        .await;
                    self.file_tried(&key, retry, posted)?;
                    continue;
                }
            } else if retry.guest.take().is_some() {
                // Answers there are the owner's since an update.
                retry.reply_to = None;
            }
            let post = match fetched {
                Ok(Some(data)) => Some((Some(data), String::new(), false)),
                Ok(None) => Some((None, unavailable, true)),
                Err(_) if retry.attempts + 1 >= MAX_FILE_ATTEMPTS => {
                    Some((None, unavailable, true))
                }
                Err(_) => None,
            };
            match post {
                Some((file, text, silent)) => {
                    let post = InlinePost {
                        text: self.file_text(retry.owner, &text),
                        reply_to: retry.reply_to,
                        key: format!("remote:{}:{part}", retry.remote_id),
                        file,
                        buttons: Vec::new(),
                        silent: silent || retry.owner,
                        as_owner: retry.owner,
                    };
                    let posted = if retry.owner {
                        let source = (retry.key.clone(), retry.locator.clone(), retry.name.clone());
                        self.post_as_owner(&retry.remote_id, &post, Some(source))
                            .await
                    } else {
                        self.inline.post(&post).await.map_err(RelayError::from)
                    };
                    let linked = match posted {
                        Ok(inline_id) => self
                            .store
                            .put_link(&Link {
                                remote_id: retry.remote_id.clone(),
                                part,
                                inline_id: Some(inline_id),
                                origin: Origin::Remote,
                                revision: None,
                                agent_reaction: None,
                                rendered: None,
                            })
                            .map_err(RelayError::from),
                        Err(error) => Err(error),
                    };
                    self.file_tried(&key, retry, linked)?;
                }
                None => {
                    retry.not_fetched();
                    self.save_file_retry(&key, &retry)?;
                }
            }
        }
        Ok(())
    }

    /// Forgets a posted file. One Inline didn't take comes later, without
    /// holding up everything behind it.
    fn file_tried(
        &self,
        key: &str,
        mut retry: FileRetry,
        posted: RelayResult<()>,
    ) -> RelayResult<()> {
        match posted {
            Err(RelayError::Inline(error)) => {
                retry.not_posted(&error);
                if retry.posts < MAX_LATE_POST_ATTEMPTS {
                    log::warn!(target: "inline::bridge::relay", "file not posted, trying again later: {error}");
                    return self.save_file_retry(key, &retry);
                }
                log::error!(target: "inline::bridge::relay", "file not posted, giving up: {error}");
            }
            posted => posted?,
        }
        self.store.kv_delete(key)?;
        Ok(())
    }

    fn save_file_retry(&self, key: &str, retry: &FileRetry) -> RelayResult<()> {
        self.store.kv_set(
            key,
            &serde_json::to_string(retry).expect("retry serializes"),
        )?;
        Ok(())
    }

    /// Posts from the owner's account something they wrote in the remote app.
    /// Inline then reports it as a new owner message, which must never go back
    /// to the remote, so it's marked handled. The intent is stored first: a
    /// crash between the post and the mark is finished by `finish_owner_posts`
    /// before any owner message is handled, and the post key makes the repost
    /// land on the same Inline message.
    async fn post_as_owner(
        &self,
        remote_id: &str,
        post: &InlinePost,
        file: Option<(String, String, Option<String>)>,
    ) -> RelayResult<i64> {
        let intent_key = format!("{MIRROR_INTENT_PREFIX}{}", post.key);
        let intent = MirrorIntent {
            remote_id: remote_id.to_owned(),
            key: post.key.clone(),
            text: post.text.clone(),
            reply_to: post.reply_to,
            silent: post.silent,
            file: file.filter(|_| post.file.is_some()),
            attempts: 0,
        };
        self.store.kv_set(
            &intent_key,
            &serde_json::to_string(&intent).expect("intent serializes"),
        )?;
        let inline_id = self.inline.post(post).await?;
        self.store.mark_inbound(inline_id, "mirrored", now())?;
        self.store.kv_delete(&intent_key)?;
        Ok(inline_id)
    }

    /// Completes owner-side posts a previous attempt left unmarked. Never
    /// fails the caller: a repost that keeps failing is dropped after a few
    /// tries rather than holding up the owner's own messages.
    async fn finish_owner_posts(&self) -> RelayResult<()> {
        for (intent_key, raw) in self.store.kv_prefix(MIRROR_INTENT_PREFIX)? {
            let Ok(mut intent) = serde_json::from_str::<MirrorIntent>(&raw) else {
                self.store.kv_delete(&intent_key)?;
                continue;
            };
            let mut text = intent.text.clone();
            let file = match &intent.file {
                None => None,
                Some((key, locator, name)) => {
                    let source = RemoteFile {
                        key: key.clone(),
                        locator: locator.clone(),
                        name: name.clone(),
                    };
                    match self.connector.fetch_file(&intent.remote_id, &source).await {
                        Ok(Some(data)) => Some(data),
                        // Already posted, Inline returns that message and
                        // ignores this text; if not, say what was lost.
                        _ => {
                            text = render::file_unavailable(
                                name.as_deref().unwrap_or("file"),
                                &self.config.network_name,
                            );
                            None
                        }
                    }
                }
            };
            let post = InlinePost {
                text,
                reply_to: intent.reply_to,
                key: intent.key.clone(),
                file,
                buttons: Vec::new(),
                silent: intent.silent,
                as_owner: true,
            };
            match self.inline.post(&post).await {
                Ok(inline_id) => {
                    self.store.mark_inbound(inline_id, "mirrored", now())?;
                    self.store.kv_delete(&intent_key)?;
                }
                Err(error) => {
                    intent.attempts += 1;
                    log::warn!(target: "inline::bridge::relay", "couldn't finish a mirrored owner post: {error}");
                    if intent.attempts >= MAX_MIRROR_INTENT_ATTEMPTS {
                        self.store.kv_delete(&intent_key)?;
                    } else {
                        self.store.kv_set(
                            &intent_key,
                            &serde_json::to_string(&intent).expect("intent serializes"),
                        )?;
                    }
                }
            }
        }
        Ok(())
    }

    fn file_text(&self, owner: bool, text: &str) -> String {
        // Owner files are posted from the owner's account, so no label.
        let _ = owner;
        text.to_owned()
    }

    fn synthetic_task(&self, inline_id: i64) -> RelayResult<Option<String>> {
        if let Some(task) = self.store.task_by_inline(inline_id)? {
            return Ok(Some(task));
        }
        Ok(self
            .store
            .remote_for_inline(inline_id)?
            .and_then(|id| id.strip_prefix("task:").map(str::to_owned)))
    }

    fn remote_target(&self, inline_id: i64) -> RelayResult<Option<String>> {
        if let Some(task) = self.synthetic_task(inline_id)? {
            return Ok(self.store.kv_get(&format!("task_anchor_remote:{task}"))?);
        }
        Ok(self.store.remote_for_inline(inline_id)?)
    }

    async fn owner_reaction(&self, message_id: i64, emoji: &str, removed: bool) -> RelayResult<()> {
        if !self.connector.capabilities().reactions {
            return Ok(());
        }
        if self.synthetic_task(message_id)?.is_some() {
            return Ok(());
        }
        let Some(remote_id) = self.store.remote_for_inline(message_id)? else {
            return Ok(());
        };
        let key = format!("owner_reaction:{remote_id}");
        let current = self.store.kv_get(&key)?.filter(|value| !value.is_empty());
        // Already in this state: an echo of a reaction this relay mirrored.
        if !removed && current.as_deref() == Some(emoji) {
            return Ok(());
        }
        let result = if removed {
            // The remote keeps one reaction per person; only clear it if it
            // is still the one being removed.
            if current.as_deref() != Some(emoji) {
                return Ok(());
            }
            self.connector.set_reaction(&remote_id, None).await
        } else {
            self.connector.set_reaction(&remote_id, Some(emoji)).await
        };
        match result {
            Ok(()) => {
                self.store.kv_set(&key, if removed { "" } else { emoji })?;
                // The remote keeps one reaction per person and just replaced
                // the old one; mirror that so both sides show the same.
                if !removed
                    && let Some(old) = current.as_deref()
                    && let Err(error) = self.inline.react_as_owner(message_id, old, true).await
                {
                    log::warn!(target: "inline::bridge::relay", "replaced reaction not cleared: {error}");
                }
            }
            Err(error) => {
                log::warn!(target: "inline::bridge::relay", "reaction not forwarded: {}", error.message);
            }
        }
        Ok(())
    }

    async fn action(
        &self,
        interaction_id: i64,
        message_id: i64,
        actor_id: i64,
        data: &[u8],
    ) -> RelayResult<()> {
        let answer = |toast: &'static str| async move {
            self.inline_soft(self.inline.answer_action(interaction_id, Some(toast)).await);
            Ok::<(), RelayError>(())
        };
        if let Ok(callback) = serde_json::from_slice::<OptionCallback>(data) {
            if callback.v != OPTION_CALLBACK_VERSION {
                return answer("This button is no longer active.").await;
            }
            return self
                .reply_option(interaction_id, message_id, actor_id, callback.o)
                .await;
        }
        let Ok(callback) = serde_json::from_slice::<ConfirmationCallback>(data) else {
            return answer("This button is no longer active.").await;
        };
        if callback.v != CONFIRMATION_CALLBACK_VERSION {
            return answer("This button is no longer active.").await;
        }
        if actor_id != self.config.owner_user_id {
            return answer("Only the bot owner can answer this.").await;
        }
        let accept = match callback.a.as_str() {
            "accept" => true,
            "decline" => false,
            _ => return answer("This button is no longer active.").await,
        };
        let Some(card) = self.store.confirmation(&callback.k)? else {
            return answer("This request is no longer active.").await;
        };
        if card.inline_id != message_id {
            return answer("This button is no longer active.").await;
        }
        if card.state == ConfirmationState::Answering
            && let Some(text) = self
                .store
                .kv_get(&format!("confirmation_result:{}", card.key))?
        {
            self.finish_confirmation(&card, &text).await?;
            return answer("This request was already answered.").await;
        }
        if !self.store.transition_confirmation(
            &card.key,
            ConfirmationState::Open,
            ConfirmationState::Answering,
        )? {
            return answer("This request was already answered.").await;
        }
        self.inline_soft(
            self.inline
                .answer_action(interaction_id, Some("Sending your answer…"))
                .await,
        );
        let status = match self
            .connector
            .answer_confirmation(&card.remote_id, &card.key, accept)
            .await
        {
            Ok(ConfirmationAnswer::Applied) => {
                if accept {
                    "✅ Approved.".to_owned()
                } else {
                    "Declined.".to_owned()
                }
            }
            Ok(ConfirmationAnswer::NotApplied(reason)) => {
                format!("Not applied: {reason}. Check {}.", self.config.network_name)
            }
            Err(error) => format!(
                "Couldn't send your answer ({}). Answer it in {}.",
                error.message, self.config.network_name
            ),
        };
        let text = render::confirmation_closed(&card.body, &status);
        self.store
            .kv_set(&format!("confirmation_result:{}", card.key), &text)?;
        self.finish_confirmation(&card, &text).await
    }

    async fn finish_confirmation(&self, card: &ConfirmationCard, text: &str) -> RelayResult<()> {
        self.inline.edit(card.inline_id, text, Some(&[])).await?;
        self.store.transition_confirmation(
            &card.key,
            ConfirmationState::Answering,
            ConfirmationState::Done,
        )?;
        Ok(())
    }

    /// Sends a picked reply option as the owner's own message, the way the
    /// remote app does, then takes the buttons off. A redelivered click finds
    /// the post by its key and the send already reserved, so nothing doubles.
    async fn reply_option(
        &self,
        interaction_id: i64,
        message_id: i64,
        actor_id: i64,
        index: usize,
    ) -> RelayResult<()> {
        let answer = |toast: &'static str| async move {
            self.inline_soft(self.inline.answer_action(interaction_id, Some(toast)).await);
            Ok::<(), RelayError>(())
        };
        if actor_id != self.config.owner_user_id {
            return answer("Only the bot owner can answer this.").await;
        }
        let Some(mut record) = self.reply_options(message_id)? else {
            return answer("This button is no longer active.").await;
        };
        if record.closed {
            return answer("Already answered.").await;
        }
        let Some(option) = record.options.get(index).cloned() else {
            return answer("This button is no longer active.").await;
        };
        self.inline_soft(self.inline.answer_action(interaction_id, None).await);
        let posted = self
            .inline
            .post(&InlinePost {
                text: option.clone(),
                reply_to: None,
                key: format!("reply_option:{message_id}"),
                file: None,
                buttons: Vec::new(),
                silent: true,
                as_owner: true,
            })
            .await?;
        self.owner_message(posted, option, None, None).await?;
        self.inline
            .edit(message_id, &record.text, Some(&[]))
            .await?;
        record.closed = true;
        self.save_reply_options(message_id, &record)
    }

    fn reply_options(&self, inline_id: i64) -> RelayResult<Option<ReplyOptions>> {
        Ok(self
            .store
            .kv_get(&format!("reply_options:{inline_id}"))?
            .and_then(|raw| serde_json::from_str(&raw).ok()))
    }

    fn save_reply_options(&self, inline_id: i64, record: &ReplyOptions) -> RelayResult<()> {
        self.store.kv_set(
            &format!("reply_options:{inline_id}"),
            &serde_json::to_string(record).expect("reply options serialize"),
        )?;
        Ok(())
    }

    /// Edits an agent message's text. Open reply options stay; options that
    /// appear in a later revision are added; a deleted message loses them.
    async fn edit_with_options(
        &self,
        inline_id: i64,
        text: &str,
        options: &[String],
    ) -> RelayResult<()> {
        let record = self.reply_options(inline_id)?;
        let buttons = match &record {
            None if !options.is_empty() => Some(option_buttons(options)),
            Some(record) if !record.closed && record.options != options => {
                Some(option_buttons(options))
            }
            _ => None,
        };
        if let Err(error) = self.inline.edit(inline_id, text, buttons.as_deref()).await {
            if !message_gone(&error) {
                return Err(error.into());
            }
            // Deleted in Inline: nothing left to update.
            log::debug!(target: "inline::bridge::relay", "not editing message {inline_id}; it was deleted in Inline");
            return Ok(());
        }
        match record {
            Some(mut record) => {
                record.text = text.to_owned();
                if !record.closed {
                    record.options = options.to_vec();
                    record.closed = options.is_empty();
                }
                self.save_reply_options(inline_id, &record)
            }
            None if !options.is_empty() => self.save_reply_options(
                inline_id,
                &ReplyOptions {
                    options: options.to_vec(),
                    text: text.to_owned(),
                    closed: false,
                },
            ),
            None => Ok(()),
        }
    }

    // ---------------------------------------------------------------- guests

    /// Sends a guest's message to the agent, labelled with who it is from.
    async fn guest_message(&self, guest: GuestSend) -> RelayResult<()> {
        let (chat_id, message_id) = (guest.chat_id, guest.message_id);
        let seen = format!("guest.in:{chat_id}:{message_id}");
        if guest.text.trim().is_empty() || self.store.kv_get(&seen)?.is_some() {
            return Ok(());
        }
        if !guest.threaded && !self.other_chats {
            self.only_answers_owner(chat_id, message_id, guest.sender_name.is_none())
                .await?;
            self.store.kv_set(&seen, "1")?;
            return Ok(());
        }
        self.save_guest_send(&guest)?;
        self.store.kv_set(&seen, "1")?;
        // Keep the order, as in the owner's DM: behind an earlier one from
        // this chat that is still on its way, it goes with `retry_guest_sends`.
        if self.waits_for_earlier(&guest)? {
            return Ok(());
        }
        self.attempt_guest_send(guest).await
    }

    fn save_guest_send(&self, guest: &GuestSend) -> RelayResult<()> {
        self.store.kv_set(
            &guest_send_key(guest.chat_id, guest.message_id),
            &serde_json::to_string(guest).expect("guest send serializes"),
        )?;
        Ok(())
    }

    /// Guest messages the agent's side may not have yet, oldest first.
    fn guest_sends(&self) -> RelayResult<Vec<GuestSend>> {
        let mut sends: Vec<GuestSend> = Vec::new();
        for (key, raw) in self.store.kv_prefix(GUEST_SEND_PREFIX)? {
            match serde_json::from_str(&raw) {
                Ok(send) => sends.push(send),
                Err(_) => self.store.kv_delete(&key)?,
            }
        }
        sends.sort_by_key(|send| (send.chat_id, send.message_id));
        Ok(sends)
    }

    fn waits_for_earlier(&self, guest: &GuestSend) -> RelayResult<bool> {
        let sends = self.guest_sends()?;
        Ok(sends.iter().any(|earlier| earlier.goes_before(guest)))
    }

    async fn retry_guest_sends(&self) -> RelayResult<()> {
        for guest in self.guest_sends()? {
            if guest.next_at > now() || self.waits_for_earlier(&guest)? {
                continue;
            }
            // A crash may have come before this was written.
            self.store.kv_set(
                &format!("guest.in:{}:{}", guest.chat_id, guest.message_id),
                "1",
            )?;
            // Tried before, also when a crash came before that was counted.
            let attempts = guest.attempts.max(1);
            self.attempt_guest_send(GuestSend { attempts, ..guest })
                .await?;
        }
        Ok(())
    }

    /// One try. Only a send that may have arrived is tried again on its own;
    /// one that surely didn't is told to whoever asked right away.
    async fn attempt_guest_send(&self, mut guest: GuestSend) -> RelayResult<()> {
        let key = guest_send_key(guest.chat_id, guest.message_id);
        let reason = match guest.failed.clone() {
            Some(reason) => reason,
            None => {
                let Err(error) = self.send_guest(&guest).await? else {
                    self.store.kv_delete(&key)?;
                    return Ok(());
                };
                let again = error.kind == FailureKind::Uncertain
                    || (guest.attempts > 0 && error.kind != FailureKind::Rejected);
                guest.attempts += 1;
                if again && guest.attempts < MAX_GUEST_SEND_ATTEMPTS {
                    log::warn!(
                        target: "inline::bridge::relay",
                        "guest message may not have arrived, checking again: {}",
                        error.message
                    );
                    guest.next_at = now() + (5i64 << guest.attempts);
                    return self.save_guest_send(&guest);
                }
                // From here on it is only told, not sent again.
                guest.attempts = 0;
                guest.failed = Some(error.message.clone());
                self.save_guest_send(&guest)?;
                error.message
            }
        };
        let told = self
            .guest_send_failed(guest.chat_id, guest.message_id, &reason)
            .await;
        match unless_refused(told) {
            // Later, without holding up everything behind it.
            Err(RelayError::Inline(error)) if guest.attempts < MAX_LATE_POST_ATTEMPTS => {
                log::warn!(target: "inline::bridge::relay", "couldn't say so yet: {error}");
                guest.attempts += 1;
                guest.next_at = now() + (5i64 << guest.attempts.min(8)).min(900);
                self.save_guest_send(&guest)
            }
            Err(RelayError::Inline(error)) => {
                log::error!(target: "inline::bridge::relay", "couldn't say so, giving up: {error}");
                self.store.kv_delete(&key)?;
                Ok(())
            }
            told => {
                told?;
                self.store.kv_delete(&key)?;
                Ok(())
            }
        }
    }

    async fn send_guest(&self, guest: &GuestSend) -> RelayResult<Result<(), ConnectorError>> {
        let GuestSend {
            chat_id,
            message_id,
            threaded,
            ..
        } = *guest;
        let sender_name = guest.sender_name.as_deref();
        let chat_title = guest.chat_title.as_deref();
        let text = guest.text.as_str();
        let target = serde_json::to_string(&GuestTarget {
            chat_id,
            message_id,
            at: now(),
            threaded,
        })
        .expect("guest target serializes");
        // Each chat keeps one remote thread. With reply threads every chat
        // gets one, opened by a header so even the first message is a reply
        // in it; without, only an owner DM subthread does, rooted at its first
        // message.
        let lanes = self.connector.capabilities().reply_threads;
        let mut thread_root = if lanes || threaded {
            self.store.kv_get(&format!("guest.thread:{chat_id}"))?
        } else {
            None
        };
        if lanes && thread_root.is_none() {
            match self.open_lane(chat_id, chat_title, &target).await {
                Ok(root) => thread_root = Some(root),
                Err(error) => return Ok(Err(error)),
            }
        }
        // Someone else may have opened this thread's remote one before an
        // update. It is the owner's from their first message on.
        if let Some(root) = &thread_root
            && threaded
            && !self.lane_answered(chat_id)?
        {
            self.store
                .kv_set(&format!("guest.remote:{root}"), &target)?;
        }
        let request_id = self.guest_request_id(chat_id, message_id);
        if guest.attempts > 0 {
            match self
                .connector
                .find_sent(&request_id, thread_root.as_deref())
                .await
            {
                Ok(Some(remote_id)) => {
                    self.guest_delivered(&remote_id, &target)?;
                    return Ok(Ok(()));
                }
                Ok(None) => {}
                // Says nothing about the message itself.
                Err(error) => {
                    return Ok(Err(ConnectorError::new(
                        FailureKind::Uncertain,
                        error.message,
                    )));
                }
            }
        }
        self.store
            .kv_set(&format!("guest.request:{request_id}"), &target)?;
        let short = render::short_request_id(&request_id);
        let who = guest.from.clone().unwrap_or_else(|| Person {
            name: sender_name.unwrap_or("Someone").to_owned(),
            username: None,
        });
        // A request card wherever who asked is known: every lane message, and
        // flat sends outside the owner's DM subthreads.
        let card = lanes || (guest.from.is_some() && thread_root.is_none());
        let outbound = OutboundMessage {
            text: match (card, &thread_root) {
                (true, _) => {
                    render::wake_card(&who, chat_title, text, &short, sender_name.is_some())
                }
                (false, Some(_)) => render::guest_followup(text),
                (false, None) => render::guest_request(sender_name, chat_title, text),
            },
            context: card.then(|| {
                render::wake_context(
                    &who,
                    sender_name.is_none(),
                    chat_title,
                    &short,
                    &self.config.agent_name,
                )
            }),
            request_id,
            file: None,
            reply_to: thread_root,
        };
        match self.connector.send(&outbound).await {
            Ok(remote_id) => {
                self.guest_delivered(&remote_id, &target)?;
                Ok(Ok(()))
            }
            Err(error) => Ok(Err(error)),
        }
    }

    fn guest_request_id(&self, chat_id: i64, message_id: i64) -> String {
        correlation_id(
            &format!("{}\0guest\0{chat_id}", self.config.request_salt),
            message_id,
        )
    }

    /// The agent's side has a guest's message as `remote_id`: remembers where
    /// answers to it go and that one is due.
    fn guest_delivered(&self, remote_id: &str, target: &str) -> RelayResult<()> {
        self.store
            .kv_set(&format!("guest.remote:{remote_id}"), target)?;
        self.store
            .kv_set(&format!("{GUEST_PENDING_PREFIX}{remote_id}"), target)?;
        let Ok(to) = serde_json::from_str::<GuestTarget>(target) else {
            return Ok(());
        };
        let thread_key = format!("guest.thread:{}", to.chat_id);
        if to.threaded && self.store.kv_get(&thread_key)?.is_none() {
            self.store.kv_set(&thread_key, remote_id)?;
        }
        self.store
            .kv_delete(&guest_send_key(to.chat_id, to.message_id))?;
        Ok(())
    }

    /// Tells whoever asked in another chat that the agent answers its owner
    /// only, for now.
    async fn only_answers_owner(
        &self,
        chat_id: i64,
        message_id: i64,
        asked_by_owner: bool,
    ) -> RelayResult<()> {
        let owner = if asked_by_owner {
            "you".to_owned()
        } else {
            let name = self.inline.first_name(self.config.owner_user_id).await;
            name.unwrap_or_else(|| "my owner".to_owned())
        };
        let post = InlinePost {
            text: render::owner_only(&owner),
            reply_to: Some(message_id),
            key: format!("owner-only:{chat_id}:{message_id}"),
            file: None,
            buttons: Vec::new(),
            silent: true,
            as_owner: false,
        };
        match self.inline.post_in(chat_id, &post).await {
            // A chat the bot can't write in must not hold back the owner's DM.
            Err(error) if !error.is_transient() => {
                log::warn!(target: "inline::bridge::relay", "asker not told: {error}");
                Ok(())
            }
            result => Ok(result.map(|_| ())?),
        }
    }

    /// `target` if the agent's answers are posted there. In another chat they
    /// aren't, also when it was asked there before an update: they are the
    /// owner's then, like everything else it says.
    fn answered_there(&self, target: Option<GuestTarget>) -> RelayResult<Option<GuestTarget>> {
        let Some(target) = target else {
            return Ok(None);
        };
        let answered = match target.message_id {
            // An answer to a chat's lane as a whole (see `pending_in_chat`).
            0 => self.lane_answered(target.chat_id)?,
            _ => self.other_chats || target.threaded,
        };
        Ok(answered.then_some(target))
    }

    /// [`Relay::answered_there`] for a chat's remote thread: it belongs to
    /// where the message that opened it was written.
    fn lane_answered(&self, chat_id: i64) -> RelayResult<bool> {
        if self.other_chats {
            return Ok(true);
        }
        let Some(root) = self.store.kv_get(&format!("guest.thread:{chat_id}"))? else {
            return Ok(false);
        };
        Ok(self
            .sent_from(&root)?
            .is_some_and(|opener| opener.threaded && opener.message_id != 0))
    }

    /// Where a message on the agent's network came from, when that was
    /// outside the owner's DM itself.
    fn sent_from(&self, remote_id: &str) -> RelayResult<Option<GuestTarget>> {
        Ok(self
            .store
            .kv_get(&format!("guest.remote:{remote_id}"))?
            .and_then(|value| serde_json::from_str(&value).ok()))
    }

    /// Sends the header that roots a chat's remote thread and remembers it.
    async fn open_lane(
        &self,
        chat_id: i64,
        chat_title: Option<&str>,
        target: &str,
    ) -> Result<String, ConnectorError> {
        // ChatGPT refuses a known id with other text for good, and a new thread
        // gets its title moments after its first message.
        let header = render::lane_header(chat_title);
        let request_id = correlation_id(
            &format!("{}\0lane\0{chat_id}\0{header}", self.config.request_salt),
            0,
        );
        let store_error =
            |error: StoreError| ConnectorError::new(FailureKind::Transient, error.to_string());
        let root = match self.connector.open_lane(chat_title).await? {
            Some(root) => root,
            None => {
                self.store
                    .kv_set(&format!("guest.request:{request_id}"), target)
                    .map_err(store_error)?;
                self.connector
                    .send(&OutboundMessage {
                        request_id,
                        text: header,
                        ..Default::default()
                    })
                    .await?
            }
        };
        self.store
            .kv_set(&format!("guest.remote:{root}"), target)
            .map_err(store_error)?;
        self.store
            .kv_set(&format!("guest.thread:{chat_id}"), &root)
            .map_err(store_error)?;
        self.store
            .kv_set(&format!("guest.root:{root}"), &chat_id.to_string())
            .map_err(store_error)?;
        Ok(root)
    }

    async fn guest_send_failed(
        &self,
        chat_id: i64,
        message_id: i64,
        reason: &str,
    ) -> RelayResult<()> {
        log::warn!(
            target: "inline::bridge::relay",
            "guest message not sent: {reason}"
        );
        self.inline
            .post_in(
                chat_id,
                &InlinePost {
                    text: format!(
                        "Couldn't send this to {} right now. Try again in a bit.",
                        self.config.agent_name
                    ),
                    reply_to: Some(message_id),
                    key: format!("guest-failed:{chat_id}:{message_id}"),
                    file: None,
                    buttons: Vec::new(),
                    silent: true,
                    as_owner: false,
                },
            )
            .await?;
        Ok(())
    }

    fn clear_pending_guests(&self) -> RelayResult<()> {
        for (key, _) in self.store.kv_prefix(GUEST_PENDING_PREFIX)? {
            self.store.kv_delete(&key)?;
        }
        Ok(())
    }

    /// The guest request an answer that replies to nothing belongs to: only
    /// when exactly one is waiting, and recently. Otherwise the answer is
    /// the owner's.
    fn sole_pending_guest(&self) -> RelayResult<Option<(String, GuestTarget)>> {
        let mut waiting = Vec::new();
        for (key, value) in self.store.kv_prefix(GUEST_PENDING_PREFIX)? {
            match serde_json::from_str::<GuestTarget>(&value) {
                Ok(target) if now() - target.at <= GUEST_ROUTE_SECONDS => {
                    waiting.push((key, target))
                }
                _ => self.store.kv_delete(&key)?,
            }
        }
        Ok(if waiting.len() == 1 {
            waiting.pop()
        } else {
            None
        })
    }

    /// The request an answer to `chat_id`'s lane header belongs to: its only
    /// waiting request (cleared), or, when several or none wait, the chat
    /// itself (posted without quoting).
    fn pending_in_chat(&self, chat_id: i64) -> RelayResult<Option<GuestTarget>> {
        let mut waiting = Vec::new();
        for (key, value) in self.store.kv_prefix(GUEST_PENDING_PREFIX)? {
            if let Ok(target) = serde_json::from_str::<GuestTarget>(&value)
                && target.chat_id == chat_id
                && now() - target.at <= GUEST_ROUTE_SECONDS
            {
                waiting.push((key, target));
            }
        }
        if waiting.len() == 1 {
            let (key, target) = waiting.pop().expect("one");
            self.store.kv_delete(&key)?;
            return Ok(Some(target));
        }
        // Several wait: the agent answers them in one turn, so this answer
        // covers them all.
        for (key, _) in waiting {
            self.store.kv_delete(&key)?;
        }
        Ok(Some(GuestTarget {
            chat_id,
            message_id: 0,
            at: now(),
            threaded: true,
        }))
    }

    /// Whether the agent already answered `target` in Inline with its own
    /// tools: a message it sent (as the bot, or "Sent via" an agent) after
    /// the request that replies to it, or replies to nothing while it is the
    /// chat's only waiting request. The relay's own posts don't count. On
    /// error it answers no, so an answer is never lost (at worst doubled).
    async fn answered_with_tools(&self, target: &GuestTarget) -> bool {
        if target.message_id == 0 {
            return false;
        }
        let found = match self
            .inline
            .agent_messages_after(target.chat_id, target.message_id)
            .await
        {
            Ok(found) => found,
            Err(error) => {
                log::warn!(target: "inline::bridge::relay", "agent reply check failed: {error}");
                return false;
            }
        };
        let others_waiting = self
            .store
            .kv_prefix(GUEST_PENDING_PREFIX)
            .map(|rows| {
                rows.iter()
                    .filter_map(|(_, value)| serde_json::from_str::<GuestTarget>(value).ok())
                    .any(|other| {
                        other.chat_id == target.chat_id && other.message_id != target.message_id
                    })
            })
            .unwrap_or(true);
        found.iter().any(|(id, reply_to)| {
            let ours = self
                .store
                .kv_get(&format!("guest.posted:{}:{id}", target.chat_id))
                .ok()
                .flatten()
                .is_some();
            !ours
                && match reply_to {
                    Some(parent) => *parent == target.message_id,
                    None => !others_waiting,
                }
        })
    }

    /// Handles remote messages that belong to a guest: the echo of a guest's
    /// request (never mirrored to the owner) and the agent's answers to it.
    /// Returns `true` when the message is fully handled.
    async fn apply_guest(&self, message: &RemoteMessage) -> RelayResult<bool> {
        let remote_key = format!("guest.remote:{}", message.id);
        match message.speaker {
            Speaker::Owner => {
                if let Some(target) = self.store.kv_get(&remote_key)? {
                    self.open_turn(message, serde_json::from_str(&target).ok())?;
                    return Ok(true);
                }
                if let Some(request_id) = message.client_request_id.as_deref()
                    && let Some(target) =
                        self.store.kv_get(&format!("guest.request:{request_id}"))?
                {
                    self.store.kv_set(&remote_key, &target)?;
                    let guest: Option<GuestTarget> = serde_json::from_str(&target).ok();
                    // Seen here before its send was known to have worked.
                    if let Some(guest) = &guest
                        && request_id == self.guest_request_id(guest.chat_id, guest.message_id)
                        && self
                            .store
                            .kv_get(&guest_send_key(guest.chat_id, guest.message_id))?
                            .is_some()
                    {
                        self.guest_delivered(&message.id, &target)?;
                    }
                    self.open_turn(message, guest)?;
                    return Ok(true);
                }
                self.open_turn(message, None)?;
                // The owner wrote in the remote app; answers are theirs.
                if self.store.link(&message.id, part::TEXT)?.is_none() {
                    self.clear_pending_guests()?;
                    self.store.kv_set(OWNER_WAITING_KEY, "1")?;
                }
                Ok(false)
            }
            Speaker::Agent => {
                let turn = match message.turn.as_deref() {
                    Some(turn) => Some(self.answer_turn(turn, &message.id)?),
                    None => None,
                };
                let routed = self.route_to_guest(message, turn).await?;
                if !routed {
                    self.store.kv_delete(OWNER_WAITING_KEY)?;
                }
                Ok(routed)
            }
            Speaker::System => Ok(false),
        }
    }

    /// `turn` is where the message's turn goes, when the network reports
    /// turns: `Some(None)` for the owner.
    async fn route_to_guest(
        &self,
        message: &RemoteMessage,
        turn: Option<Option<GuestTarget>>,
    ) -> RelayResult<bool> {
        let reply_key = format!("guest.reply:{}", message.id);
        let mut text = if message.deleted {
            render::deleted(&self.config.network_name)
        } else {
            let mut text = render::agent_text(&message.text);
            if !message.options.is_empty() {
                text.push('\n');
                for option in &message.options {
                    text.push_str(&format!("\n• {option}"));
                }
            }
            text
        };
        if let Some(existing) = self.store.kv_get(&reply_key)? {
            let Ok(mut reply) = serde_json::from_str::<GuestReply>(&existing) else {
                return Ok(true);
            };
            // Posted by an older version, which said this instead of posting
            // the files. They don't turn up there days later.
            if !reply.files && !message.files.is_empty() && !message.deleted {
                text.push_str(&format!(
                    "\n\n_Files from {} aren't shared here._",
                    self.config.agent_name
                ));
            }
            let rendered = text_hash(&text);
            let Some(target) = self.answered_there(self.sent_from(&message.id)?)? else {
                // It stays there as it was. What the agent wrote since goes to
                // the owner, like every other answer.
                let more = reply.rendered != rendered
                    && !message.deleted
                    && !message.text.trim().is_empty();
                let with_owner = self.store.link(&message.id, part::TEXT)?.is_some();
                return Ok(!more && !with_owner);
            };
            if reply.rendered != rendered && !reply.told && !message.text.trim().is_empty() {
                if reply.inline_id == 0 {
                    // It only had files so far.
                    reply.inline_id = self.post_guest_text(message, &target, &text).await?;
                } else if let Err(error) = self
                    .inline
                    .edit_in(reply.chat_id, reply.inline_id, &text)
                    .await
                    && !refused(&error)
                {
                    return Err(error.into());
                }
                reply.rendered = rendered;
                self.store.kv_set(
                    &reply_key,
                    &serde_json::to_string(&reply).expect("guest reply serializes"),
                )?;
            }
            if reply.files {
                self.post_guest_files(message, &target).await?;
            }
            return Ok(true);
        }
        // Already shown to the owner, or something only the owner may see or
        // answer.
        if message.deleted
            || (message.text.trim().is_empty() && message.files.is_empty())
            || message.confirmation.is_some()
            || message.task_id.is_some()
            || self.store.link(&message.id, part::TEXT)?.is_some()
        {
            return Ok(false);
        }
        let target = match (message.reply_to.as_deref(), turn) {
            // An answer to a lane's header belongs to that chat: to its one
            // waiting request, or to the chat itself when several wait.
            (Some(parent), _)
                if self
                    .store
                    .kv_get(&format!("guest.root:{parent}"))?
                    .is_some() =>
            {
                let chat_id: i64 = self
                    .store
                    .kv_get(&format!("guest.root:{parent}"))?
                    .and_then(|value| value.parse().ok())
                    .unwrap_or_default();
                self.pending_in_chat(chat_id)?
            }
            // A reply goes where its parent came from: a guest, or the owner.
            (Some(parent), _) => {
                let target = self.sent_from(parent)?;
                if target.is_some() {
                    self.store
                        .kv_delete(&format!("{GUEST_PENDING_PREFIX}{parent}"))?;
                }
                target
            }
            (None, Some(turn)) => turn,
            // The agent's own messages (routines, reminders) are the owner's.
            (None, None) if self.connector.capabilities().turns => None,
            // With a thread per chat, a guest's answer always comes under its
            // thread; one outside any is from the owner's main chat.
            (None, None) if self.connector.capabilities().reply_threads => None,
            // The owner spoke since: the answer is likely theirs.
            (None, None) if self.store.kv_get(OWNER_WAITING_KEY)?.is_some() => None,
            // No turns: the one waiting guest request, for a while.
            (None, None) => match self.sole_pending_guest()? {
                Some((key, target)) => {
                    self.store.kv_delete(&key)?;
                    Some(target)
                }
                None => None,
            },
        };
        let Some(target) = self.answered_there(target)? else {
            return Ok(false);
        };
        // Its note here ("Replied in # Pricing") stays in the agent's app then.
        let told = self.answered_with_tools(&target).await;
        // Later replies to this answer, as in a remote thread, go the same way.
        self.store.kv_set(
            &format!("guest.remote:{}", message.id),
            &serde_json::to_string(&target).expect("guest target serializes"),
        )?;
        let inline_id = if told || message.text.trim().is_empty() {
            0
        } else {
            self.post_guest_text(message, &target, &text).await?
        };
        self.store.kv_set(
            &reply_key,
            &serde_json::to_string(&GuestReply {
                chat_id: target.chat_id,
                inline_id,
                rendered: text_hash(&text),
                files: true,
                told,
            })
            .expect("guest reply serializes"),
        )?;
        self.post_guest_files(message, &target).await?;
        Ok(true)
    }

    async fn post_guest_text(
        &self,
        message: &RemoteMessage,
        target: &GuestTarget,
        text: &str,
    ) -> RelayResult<i64> {
        let post = InlinePost {
            text: text.to_owned(),
            reply_to: (!target.threaded).then_some(target.message_id),
            key: format!("guest:{}", message.id),
            file: None,
            buttons: Vec::new(),
            silent: false,
            as_owner: false,
        };
        self.post_guest(target, &post).await
    }

    /// Posts in another chat. 0 when that chat refuses it: the answers for
    /// everyone else don't wait for it.
    async fn post_guest(&self, target: &GuestTarget, post: &InlinePost) -> RelayResult<i64> {
        let inline_id = match self.inline.post_in(target.chat_id, post).await {
            Err(error) if refused(&error) => {
                log::warn!(target: "inline::bridge::relay", "chat didn't take the agent's message: {error}");
                return Ok(0);
            }
            posted => posted?,
        };
        self.store
            .kv_set(&format!("guest.posted:{}:{inline_id}", target.chat_id), "1")?;
        Ok(inline_id)
    }

    /// Posts an answer's files in the chat the answer is in, each once.
    async fn post_guest_files(
        &self,
        message: &RemoteMessage,
        target: &GuestTarget,
    ) -> RelayResult<()> {
        if message.deleted {
            return Ok(());
        }
        for file in &message.files {
            let part = format!("{}{}", part::FILE_PREFIX, file.key);
            let retry_key = file_retry_key(&message.id, &file.key);
            if self.store.link(&message.id, &part)?.is_some()
                || self.store.kv_get(&retry_key)?.is_some()
            {
                continue;
            }
            let mut retry = FileRetry {
                remote_id: message.id.clone(),
                key: file.key.clone(),
                locator: file.locator.clone(),
                name: file.name.clone(),
                reply_to: (!target.threaded).then_some(target.message_id),
                attempts: 1,
                next_at: now() + 30,
                owner: false,
                guest: Some(target.clone()),
                posts: 0,
                refusals: 0,
                not_taken: false,
            };
            match self.connector.fetch_file(&message.id, file).await {
                Ok(data) => match self.post_guest_file(&retry, target, data).await {
                    // Everyone's next answers don't wait for this file.
                    Err(RelayError::Inline(error)) => {
                        log::warn!(target: "inline::bridge::relay", "file not posted, trying again later: {error}");
                        retry.not_posted(&error);
                        self.save_file_retry(&retry_key, &retry)?;
                    }
                    posted => posted?,
                },
                Err(error) => {
                    log::warn!(target: "inline::bridge::relay", "file download failed: {}", error.message);
                    self.save_file_retry(&retry_key, &retry)?;
                }
            }
        }
        Ok(())
    }

    /// Posts one file of an answer; without `data`, a note that it's gone.
    async fn post_guest_file(
        &self,
        file: &FileRetry,
        target: &GuestTarget,
        data: Option<FileData>,
    ) -> RelayResult<()> {
        let part = format!("{}{}", part::FILE_PREFIX, file.key);
        let name = file.name.as_deref().unwrap_or("file");
        let unavailable = render::file_unavailable(name, &self.config.network_name);
        let post = InlinePost {
            text: match &data {
                Some(_) => String::new(),
                None => unavailable.clone(),
            },
            reply_to: file.reply_to,
            key: format!("guest:{}:{part}", file.remote_id),
            silent: data.is_none(),
            file: data,
            buttons: Vec::new(),
            as_owner: false,
        };
        if self.post_guest(target, &post).await? == 0 && post.file.is_some() {
            // Not this file. A chat that is gone refuses the note as well.
            let note = InlinePost {
                text: unavailable,
                silent: true,
                file: None,
                ..post
            };
            self.post_guest(target, &note).await?;
        }
        // Not in the owner's DM, so there is no message of theirs to link.
        self.store.put_link(&Link {
            remote_id: file.remote_id.clone(),
            part,
            inline_id: None,
            origin: Origin::Remote,
            revision: None,
            agent_reaction: None,
            rendered: None,
        })?;
        Ok(())
    }

    fn turns(&self) -> RelayResult<Turns> {
        Ok(self
            .store
            .kv_get(TURNS_KEY)?
            .and_then(|value| serde_json::from_str(&value).ok())
            .unwrap_or_default())
    }

    fn save_turns(&self, turns: &Turns) -> RelayResult<()> {
        self.store.kv_set(
            TURNS_KEY,
            &serde_json::to_string(turns).expect("turns serialize"),
        )?;
        Ok(())
    }

    /// Notes an owner-side message that opens a turn: the owner's own
    /// (`guest` is `None`) or a guest's request. Repeat snapshots are no-ops.
    fn open_turn(&self, message: &RemoteMessage, guest: Option<GuestTarget>) -> RelayResult<()> {
        let Some(turn) = message.turn.as_deref() else {
            return Ok(());
        };
        let mut turns = self.turns()?;
        if turns.open.iter().any(|open| open.turn == turn)
            || turns.answered.iter().any(|answered| answered.turn == turn)
        {
            return Ok(());
        }
        turns.open.push(OpenTurn {
            turn: turn.to_owned(),
            reply: (guest.is_none() && message.reply_to.is_some()).then(|| message.id.clone()),
            guest,
            at: now(),
        });
        self.save_turns(&turns)
    }

    /// Where the agent's messages in `turn` go; `None` for the owner. The
    /// first answer closes the turn along with the earlier open ones it
    /// answers too. A turn nobody opened (the agent's own) is the owner's.
    fn answer_turn(&self, turn: &str, message_id: &str) -> RelayResult<Option<GuestTarget>> {
        let mut turns = self.turns()?;
        if let Some(answered) = turns.answered.iter().find(|answered| answered.turn == turn) {
            return Ok(answered.guest.clone());
        }
        let Some(index) = turns.open.iter().position(|open| open.turn == turn) else {
            return Ok(None);
        };
        let answered: Vec<OpenTurn> = turns.open.drain(..=index).collect();
        let (last, earlier) = answered.split_last().expect("at least the turn itself");
        // An earlier message the agent never answered, long ago, is not part
        // of this answer.
        let since = last.at - GUEST_ROUTE_SECONDS;
        let guest = last.guest.clone().filter(|guest| {
            earlier.iter().filter(|open| open.at >= since).all(|open| {
                open.guest
                    .as_ref()
                    .is_some_and(|other| other.chat_id == guest.chat_id)
            })
        });
        turns.answered.push_back(AnsweredTurn {
            turn: turn.to_owned(),
            guest: guest.clone(),
            first: message_id.to_owned(),
            quote: last.reply.clone(),
        });
        while turns.answered.len() > MAX_ANSWERED_TURNS {
            turns.answered.pop_front();
        }
        self.save_turns(&turns)?;
        Ok(guest)
    }

    /// The owner message an agent message quotes in the owner DM: the
    /// owner's reply that opened its turn, for the turn's first answer only.
    fn turn_quote(&self, message: &RemoteMessage) -> RelayResult<Option<i64>> {
        let Some(turn) = message.turn.as_deref() else {
            return Ok(None);
        };
        let quote = self.turns()?.answered.into_iter().find_map(|answered| {
            (answered.turn == turn && answered.first == message.id)
                .then_some(answered.quote)
                .flatten()
        });
        match quote {
            Some(remote_id) => Ok(self.store.inline_for_remote(&remote_id)?),
            None => Ok(None),
        }
    }

    async fn handle_command(&self, message_id: i64, text: &str) -> RelayResult<bool> {
        let Some(command) = text.trim().strip_prefix('/') else {
            return Ok(false);
        };
        let mut words = command.split_whitespace();
        let name = words
            .next()
            .unwrap_or("")
            .split('@')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        let key = format!("command:{message_id}");
        let pending = self.store.kv_get(&key)?;
        let clear_pending = pending.is_some() || name == "stop";
        let reply = match (pending, name.as_str()) {
            (Some(reply), _) => reply,
            (_, "help") => render::help(
                &self.config.agent_name,
                &self.config.network_name,
                self.connector.capabilities().interrupt,
            ),
            (_, "stop") if self.connector.capabilities().interrupt => {
                // Interrupt targets whichever answer is running now. Reserve before
                // sending it: even a crash during the call must not stop a later turn.
                let agent = &self.config.agent_name;
                let uncertain = format!(
                    "Couldn't confirm whether {agent} stopped. Send /stop again if needed."
                );
                self.store.kv_set(&key, &uncertain)?;
                let reply = match self.connector.interrupt().await {
                    Ok(true) => "Stopped the current answer.".to_owned(),
                    Ok(false) => "Nothing to stop right now.".to_owned(),
                    Err(error) => format!("Couldn't stop {agent}: {}", error.message),
                };
                self.store.kv_set(&key, &reply)?;
                reply
            }
            (_, "status") => {
                let health = self.health.borrow().clone();
                let detail = self.connector.describe().await;
                render::status(
                    &self.config.network_name,
                    &health,
                    &detail,
                    self.mirror_owner()?,
                )
            }
            (_, "mirror") => match words.next() {
                Some("on") => {
                    self.store.kv_set(MIRROR_OWNER_KEY, "on")?;
                    format!(
                        "Messages you type in {} will show up here.",
                        self.config.network_name
                    )
                }
                Some("off") => {
                    self.store.kv_set(MIRROR_OWNER_KEY, "off")?;
                    format!(
                        "Messages you type in {} will no longer show up here.",
                        self.config.network_name
                    )
                }
                _ => "Use `/mirror on` or `/mirror off`.".into(),
            },
            _ => {
                let arguments = words.collect::<Vec<_>>().join(" ");
                match self.inline.command(&name, &arguments).await? {
                    Some(reply) => reply,
                    // Unknown slash text goes to the agent as typed.
                    None => return Ok(false),
                }
            }
        };
        self.notice(message_id, key.clone(), reply).await?;
        self.store.mark_inbound(message_id, "command", now())?;
        if clear_pending {
            self.store.kv_delete(&key)?;
        }
        Ok(true)
    }
}

/// One row per option, as the remote app lists them.
fn option_buttons(options: &[String]) -> Vec<Vec<Button>> {
    options
        .iter()
        .take(MAX_REPLY_OPTIONS)
        .enumerate()
        .map(|(index, option)| {
            vec![Button {
                id: format!("relay_option_{index}"),
                label: button_label(option),
                data: serde_json::to_vec(&OptionCallback {
                    v: OPTION_CALLBACK_VERSION,
                    o: index,
                })
                .expect("callback serializes"),
            }]
        })
        .collect()
}

/// Fits a label to Inline's limit; the full text is still what gets sent.
fn button_label(text: &str) -> String {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.encode_utf16().count() <= MAX_BUTTON_LABEL {
        return text;
    }
    let mut label = String::new();
    let mut units = 0;
    for character in text.chars() {
        units += character.len_utf16();
        if units > MAX_BUTTON_LABEL - 1 {
            break;
        }
        label.push(character);
    }
    label.push('…');
    label
}

fn confirmation_buttons(key: &str) -> Vec<Vec<Button>> {
    let data = |action: &str| {
        serde_json::to_vec(&ConfirmationCallback {
            v: CONFIRMATION_CALLBACK_VERSION,
            k: key.to_owned(),
            a: action.to_owned(),
        })
        .expect("callback serializes")
    };
    vec![vec![
        Button {
            id: "relay_confirm_accept".into(),
            label: "Approve".into(),
            data: data("accept"),
        },
        Button {
            id: "relay_confirm_decline".into(),
            label: "Decline".into(),
            data: data("decline"),
        },
    ]]
}

/// Stable, UUID-shaped correlation id for one Inline message.
pub fn correlation_id(salt: &str, inline_message_id: i64) -> String {
    let digest = Sha256::digest(format!("inline-relay-v1\0{salt}\0{inline_message_id}"));
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn text_hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

fn guest_send_key(chat_id: i64, message_id: i64) -> String {
    format!("{GUEST_SEND_PREFIX}{chat_id}:{message_id}")
}

fn file_retry_key(remote_id: &str, key: &str) -> String {
    format!("{FILE_RETRY_PREFIX}{remote_id}\u{1f}{key}")
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or_default()
}

/// Inline understood the call and refused it: the chat is gone, the bot is no
/// longer in it, or it doesn't take this. It will next time too. An outage or
/// a server error is something else.
fn refused(error: &InlineError) -> bool {
    let text = error.to_string().to_ascii_lowercase();
    message_gone(error)
        || [
            "status 400",
            "bad_request",
            "bad request",
            "peer_id_invalid",
            "invalid peer",
            "chat_id_invalid",
            "invalid chat id",
        ]
        .iter()
        .any(|marker| text.contains(marker))
}

fn unless_refused(result: RelayResult<()>) -> RelayResult<()> {
    match result {
        Err(RelayError::Inline(error)) if refused(&error) => {
            log::warn!(target: "inline::bridge::relay", "chat didn't take the agent's message: {error}");
            Ok(())
        }
        result => result,
    }
}

/// Inline refused an edit because the message is gone (deleted).
fn message_gone(error: &InlineError) -> bool {
    let text = error.to_string().to_ascii_lowercase();
    [
        "message_id_invalid",
        "invalid message id",
        "message id is invalid",
        "message not found",
    ]
    .iter()
    .any(|marker| text.contains(marker))
}

/// How a connector's task ended. One that panicked is started again, like any
/// other failure.
fn ended(
    result: Option<Result<ConnectorResult<()>, tokio::task::JoinError>>,
) -> ConnectorResult<()> {
    match result {
        Some(Ok(result)) => result,
        Some(Err(error)) => {
            // Not the error itself: a panic can quote the text it failed on.
            let how = if error.is_panic() {
                "panicked"
            } else {
                "was cancelled"
            };
            log::error!(target: "inline::bridge::relay", "connector task {how}");
            Err(ConnectorError::new(
                FailureKind::Transient,
                "the connection stopped unexpectedly",
            ))
        }
        None => Ok(()),
    }
}

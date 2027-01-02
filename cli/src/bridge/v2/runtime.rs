//! The bridge v2 runtime: one native session per (thread, agent) on the
//! session contract, rendered into Inline with blocks (spec §4–§7).
//!
//! This loop owns intake: it decides what each Inline message is for,
//! records direct input in the ledger before acknowledging the delivery, and
//! hands it to the thread's work actor (`work.rs`).

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::FutureExt as _;
use inline_agent_bridge::HostToolResult;
use inline_agent_bridge::group::{
    AddresseeKind, ContextAuthorRole, ContextMessage, Conversation,
    DEFAULT_DAILY_SPEAK_GATE_BUDGET, DEFAULT_LOOP_CAP_HOPS, DailySpeakGateBudget, DayKey,
    DirectReason, Grants, GroupMessage, IntakeDecision, IntakeFacts, LoopGuards, LoopVerdict,
    ObserveReason, Operation, ParticipationMode, PendingInput, ReleaseCause, WorkPhase,
    classify_addressee, decide_intake, direct_input, envelope_of, origin_of, required_operation,
};
use inline_agent_bridge::harness::{
    Catalog, CatalogScope, Delivery, HarnessDriver, Input, InputContent, InputId, OpKind, OpenMode,
    OutputMode, RuntimeHealth, SettingsChange, SetupReason, UnavailableMcpServer, UserId,
};
use inline_agent_bridge::harness::{SessionQuery, SessionSummary};
use inline_agent_bridge::{ProviderSessionId, SessionPageCursor, TurnId};
use inline_client::store::ClientStore;
use inline_client::{
    AgentThreadContext, AnswerBotChatSettingsRequest, AnswerMessageActionRequest, BackendError,
    BotCapability, BotChatSettingsDocument, BotChatSettingsProblemCode, BotChatSettingsResponse,
    BotDraft, BotInteractionEvent, BotSettingsValue, ClientErrorCategory, ClientEvent,
    ClientRequestError, ClientStatus, CreateReplyThreadRequest, InlineClient, InlineId,
    LosslessEventDelivery, LosslessEventReceiver, MessageRecord, SqliteStore,
};
use inline_protocol::proto;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};

use crate::bridge::runtime::{BotAgentResolver, mentioned_agent_id};

use super::api::{self, Notify, chat_peer};
use super::blocks;
use super::doc::DocBuilder;
use super::folders::{self, FolderSource, Folders};
use super::intake::{
    MessageFacts, asked, grants_by_user, grants_from_operations, group_message, has_scoped_grants,
};
use super::lead::{
    CUT_OFF, DIRECTED, LeadRequest, MAX_RUNNING_TASKS, SendMode, SpawnTask, TASK_INSTRUCTIONS,
    TaskReport, TaskState, card_text, note_text, report_event_id, report_text,
};
use super::ledger::{Awaited, Begin, ChildRecord, InputState, LeadEventRecord, Ledger, input_id};
use super::missing_folder;
use super::render::{ActionStyle, Vocabulary, is_question_form};
use super::settings;
use super::skills::{self, Skill, SkillPublisher};
use super::tools::Tools;
use super::work::{
    AccessSource, ActionData, Agent, Command, CommandSender, Control, Known, LookupError,
    OwnerCalls, Revised, SessionOp, WorkHandle, button_rows, paragraph,
};
use super::workspaces::{self, NO_PROJECT_ID};

const DEFAULT_HEARTBEAT: Duration = Duration::from_secs(60);
/// Waits before asking Inline for a thread's work again, after a lookup that
/// failed (most often the owner connection reconnecting).
#[cfg(not(test))]
const WORK_LOOKUP_RETRIES: [Duration; 2] = [Duration::from_millis(500), Duration::from_secs(2)];
#[cfg(test)]
const WORK_LOOKUP_RETRIES: [Duration; 2] = [Duration::from_millis(10), Duration::from_millis(10)];
/// How long the run loop itself waits for a message's work. Past it, or when
/// the lookup fails, the chat's messages are held and the lookup is asked
/// again beside the loop, so no other chat waits.
const WORK_LOOKUP_PATIENCE: Duration = Duration::from_secs(5);
/// Waits before asking again for a held chat's work, about five minutes in
/// all; then the senders are told. What decides whether a message is for the
/// agent is asked for as long as it takes, in the same steps.
#[cfg(not(test))]
const HELD_LOOKUP_RETRIES: [Duration; 9] = [
    Duration::from_millis(500),
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(15),
    Duration::from_secs(30),
    Duration::from_secs(60),
    Duration::from_secs(60),
    Duration::from_secs(60),
    Duration::from_secs(60),
];
/// Longer than a test waits, so none is given up on under it.
#[cfg(test)]
const HELD_LOOKUP_RETRIES: [Duration; 200] = {
    let mut waits = [Duration::from_millis(20); 200];
    waits[199] = Duration::from_secs(60);
    waits
};
/// Lookups that may fail (about 22 seconds) before the first sender hears
/// that the message still waits.
const HELD_LOOKUPS_BEFORE_NOTICE: usize = 4;
/// How long the harness's pickers are reused.
const CATALOG_TTL: Duration = Duration::from_secs(60);
/// Idle imported threads look for turns taken in the native app at every
/// [`CONNECTION_CHECK`]; one whose session was untouched this long (seconds),
/// or couldn't be read, at this pace.
const IMPORT_QUIET_AFTER: i64 = 60 * 60;
const IMPORT_QUIET_CATCH_UP: Duration = Duration::from_secs(30);
/// A long session takes a while to read, and changes all the time while a
/// turn runs in it: reading it again waits this many times what it took.
const IMPORT_COST_SHARE: u32 = 20;
/// How long heartbeats reuse the harness's listing before asking again.
const CAPABILITIES_REFRESH: Duration = Duration::from_secs(600);
const NO_ACCESS: &str = "You don't have access to do that with this agent.";
/// How often the bot's Inline connection is checked.
const CONNECTION_CHECK: Duration = Duration::from_secs(5);
/// The first wait before trying the allowlist import again; it doubles up to
/// [`MAX_RECONNECT_DELAY`] for [`ALLOWLIST_IMPORT_ATTEMPTS`] tries.
const ALLOWLIST_IMPORT_RETRY: Duration = Duration::from_secs(15);
/// Between tries to settle the sessions the last run left at work.
const LEFT_SESSIONS_RETRY: Duration = Duration::from_secs(10);
const ALLOWLIST_IMPORT_ATTEMPTS: u32 = 8;
const MAX_RECONNECT_DELAY: Duration = Duration::from_secs(300);

/// Backoff for resuming a client that stopped receiving events.
#[derive(Default)]
struct Reconnect {
    delay: Duration,
    next: Option<tokio::time::Instant>,
}
/// Messages of a group thread an agent sees when it joins.
const JOIN_CONTEXT_MESSAGES: u32 = 40;
const JOIN_CONTEXT_BYTES: usize = 24 * 1024;
/// Ancestors of the trigger's reply chain read into the join context.
const JOIN_REPLY_CHAIN: usize = 5;
/// Settled ledger records are kept this long for replay detection: a reaction
/// or a reply thread brings an old message back, and it must not run again.
/// A record is a few ids, so a year of them stays small.
const LEDGER_RETENTION_SECS: i64 = 365 * 24 * 3600;
/// Parents followed to find a thread tree's root, the loop cap's scope.
const LOOP_SCOPE_DEPTH: usize = 8;
/// The first wait before a listing that failed is asked for again; it
/// doubles up to [`MAX_CATALOG_RETRY`].
const CATALOG_RETRY: Duration = Duration::from_secs(30);
const MAX_CATALOG_RETRY: Duration = Duration::from_secs(600);
/// How long startup waits for the harness's first listing before it takes
/// messages; a slower listing arrives later and is published then.
const FIRST_CATALOG_WAIT: Duration = Duration::from_secs(10);
/// How long a request with no listing at all waits for the one in flight.
const CATALOG_WAIT: Duration = Duration::from_secs(3);
/// How long the runtime waits for a work's answer. A work opening its
/// session or running a command must not hold every other chat.
const WORK_ANSWER_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a stopping bridge waits for its works to end what they show.
const WORK_FINISH_TIMEOUT: Duration = Duration::from_secs(3);
/// How long a stopping bridge tries to say that it went offline.
const OFFLINE_REPORT_TIMEOUT: Duration = Duration::from_secs(3);
/// A stop of the bridge waits this long for answers on their way to people.
const ANSWERS_FINISH_TIMEOUT: Duration = Duration::from_secs(2);
/// How long the bot's client may take to stop.
const CLIENT_STOP_TIMEOUT: Duration = Duration::from_secs(3);
/// How long `/status` waits for the work to name its MCP servers.
const MCP_SERVERS_TIMEOUT: Duration = Duration::from_secs(1);
/// A runtime step slower than this is logged by name.
const SLOW_STEP: Duration = Duration::from_secs(2);

/// Whose listing a catalog is: the installation's, or a thread's folder and
/// session for harnesses whose commands depend on them (ACP, OpenCode).
#[derive(Clone, Debug, Hash, PartialEq, Eq)]
enum CatalogKey {
    Installation,
    Chat {
        folder: PathBuf,
        session: Option<String>,
    },
}

/// A listing the harness finished in the background.
struct CatalogRefresh {
    key: CatalogKey,
    generation: u64,
    result: Result<Catalog, String>,
}

/// A listing in flight, which a request with no listing yet can wait on.
#[derive(Clone)]
struct PendingCatalog {
    key: CatalogKey,
    generation: u64,
    listing: futures_util::future::Shared<
        futures_util::future::BoxFuture<'static, Result<Catalog, String>>,
    >,
}

/// A heartbeat or publish's answer, for the loop.
struct Beat {
    /// The capabilities Inline took.
    published: Option<Vec<BotCapability>>,
    /// For a heartbeat: the health reported, and Inline's answer if it came.
    report: Option<(RuntimeHealth, Option<proto::ReportAgentRuntimeResult>)>,
}

/// Logs a slow runtime step (one that held the event loop, or a heartbeat
/// beside it), by name and duration only.
fn note_slow(step: &str, started: Instant) {
    let elapsed = started.elapsed();
    if elapsed >= SLOW_STEP {
        log::warn!(
            target: "inline::bridge::v2",
            "slow step={step} ms={}",
            elapsed.as_millis()
        );
    }
}

/// The name a slow event is logged under.
fn event_step(event: &ClientEvent) -> &'static str {
    match event {
        ClientEvent::MessageStored { .. } => "message",
        ClientEvent::MessageActionInvoked { .. } => "action",
        ClientEvent::MessageFormSubmitted { .. } => "form",
        ClientEvent::MessageWidgetCalled { .. } => "widget",
        ClientEvent::BotInteraction { .. } => "interaction",
        ClientEvent::ChatUpserted { .. } => "chat",
        ClientEvent::AgentAccessChanged { .. } => "access",
        ClientEvent::AgentSessionControlRequested { .. } => "session_control",
        _ => "event",
    }
}

/// Identity and settings of one v2 agent.
#[derive(Clone, Debug)]
pub(crate) struct V2Config {
    pub vocabulary: Vocabulary,
    /// The harness runs through ACP (Amp, or OpenCode's fallback route):
    /// no terminal handoff, native queue or session browser.
    pub acp: bool,
    pub agent_name: String,
    pub installation_id: String,
    pub owner_user_id: i64,
    pub bot_user_id: i64,
    pub bot_username: String,
    pub dm_chat_id: i64,
    pub folder: PathBuf,
    pub machine_label: String,
    pub executable_path: Option<String>,
    pub accept_messages_after: i64,
    /// The v1 allowlist, imported once as INVOKE + STEER grants.
    pub allowlist: Vec<i64>,
    pub ledger_path: PathBuf,
    /// Downloaded message media, handed to the harness as local files.
    pub attachments_dir: PathBuf,
}

impl V2Config {
    fn provider(&self) -> proto::AgentSessionProvider {
        match self.vocabulary {
            Vocabulary::Codex => proto::AgentSessionProvider::Codex,
            Vocabulary::Claude => proto::AgentSessionProvider::Claude,
            Vocabulary::OpenCode => proto::AgentSessionProvider::OpenCode,
            Vocabulary::Amp => proto::AgentSessionProvider::Amp,
            Vocabulary::Antigravity => proto::AgentSessionProvider::Antigravity,
            Vocabulary::Pi => proto::AgentSessionProvider::Pi,
            Vocabulary::Grok => proto::AgentSessionProvider::GrokBuild,
        }
    }
}

/// Grants from `listAgentGrants`, cached until a grant update arrives. An
/// agent sender acts for its owner: it also gets what its owner may delegate
/// here (use and steer), so the owner's other agents and agents of people
/// with access work without grants of their own.
struct Access {
    bot: InlineClient,
    owner_user_id: i64,
    names: Arc<api::Names>,
    cache: tokio::sync::Mutex<Option<GrantCache>>,
    /// Server-resolved access per user, used once any grant names a space or a
    /// group. Expires so membership changes show up without a grant update.
    resolved: tokio::sync::Mutex<HashMap<i64, (Grants, std::time::Instant)>>,
    /// Bumped on every grant update, so an answer fetched before a revocation
    /// isn't cached after it.
    generation: std::sync::atomic::AtomicU64,
    /// What Inline last said about each person. Only who may stop the agent
    /// falls back on it, while Inline can't say.
    last: tokio::sync::Mutex<HashMap<i64, Grants>>,
}

#[derive(Default)]
struct GrantCache {
    by_user: HashMap<i64, Grants>,
    scoped: bool,
}

const RESOLVED_ACCESS_TTL: std::time::Duration = std::time::Duration::from_secs(300);

impl Access {
    async fn invalidate(&self) {
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        *self.cache.lock().await = None;
        self.resolved.lock().await.clear();
    }

    /// Someone's access changed: what was known no longer counts.
    async fn changed(&self) {
        self.invalidate().await;
        self.last.lock().await.clear();
    }

    /// Whether any grant names a space or a group (loads the grants if needed).
    async fn scoped(&self) -> bool {
        let _ = self.own(0).await;
        self.cache
            .lock()
            .await
            .as_ref()
            .is_some_and(|cache| cache.scoped)
    }

    /// The server's answer for `user_id`, cached for a few minutes.
    async fn resolved(&self, user_id: i64) -> Result<Grants, api::ApiError> {
        if let Some((grants, at)) = self.resolved.lock().await.get(&user_id).copied()
            && at.elapsed() < RESOLVED_ACCESS_TTL
        {
            return Ok(grants);
        }
        let generation = self.generation.load(std::sync::atomic::Ordering::SeqCst);
        match api::get_agent_access(&self.bot, 0, user_id).await {
            Ok(result) => {
                let grants = if result.is_owner {
                    Grants::OWNER
                } else {
                    grants_from_operations(&result.operations)
                };
                let mut resolved = self.resolved.lock().await;
                if self.generation.load(std::sync::atomic::Ordering::SeqCst) == generation {
                    resolved.insert(user_id, (grants, std::time::Instant::now()));
                }
                Ok(grants)
            }
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "access for {user_id} unavailable: {error}");
                Err(error)
            }
        }
    }

    /// The user's own grants, without acting-for.
    async fn own(&self, user_id: i64) -> Result<Grants, api::ApiError> {
        if user_id == self.owner_user_id {
            return Ok(Grants::OWNER);
        }
        let mut cache = self.cache.lock().await;
        if cache.is_none() {
            match api::list_grants(&self.bot).await {
                Ok(result) => {
                    *cache = Some(GrantCache {
                        by_user: grants_by_user(&result),
                        scoped: has_scoped_grants(&result),
                    })
                }
                Err(error) => {
                    log::warn!(target: "inline::bridge::v2", "grants unavailable: {error}");
                    return Err(error);
                }
            }
        }
        Ok(cache
            .as_ref()
            .and_then(|cache| cache.by_user.get(&user_id).copied())
            .unwrap_or_default())
    }

    /// What the user may do as far as Inline said, and why the rest is open
    /// when it did not answer.
    async fn look_up(&self, user_id: i64) -> (Grants, Option<api::ApiError>) {
        use std::sync::atomic::Ordering::SeqCst;
        let generation = self.generation.load(SeqCst);
        let (grants, error) = self.ask(user_id).await;
        // A refusal replaces what was known, too.
        if !error.as_ref().is_some_and(api::ApiError::is_silence) {
            let mut last = self.last.lock().await;
            // A yes from before a change may be out of date. A no is kept.
            if !grants.permits(Operation::Stop) || self.generation.load(SeqCst) == generation {
                last.insert(user_id, grants);
            }
        }
        (grants, error)
    }

    /// As [`Self::look_up`], for stopping the agent: while Inline gives no
    /// answer, its last one about this person counts.
    async fn look_up_to_stop(&self, user_id: i64) -> (Grants, Option<api::ApiError>) {
        let (mut grants, error) = self.look_up(user_id).await;
        if error.as_ref().is_some_and(api::ApiError::is_silence) {
            let known = match self.cache.lock().await.as_ref() {
                // The list came after all, and names people one by one.
                Some(list) if !list.scoped => list.by_user.get(&user_id).copied(),
                _ => self.last.lock().await.get(&user_id).copied(),
            };
            grants.steer |= known.is_some_and(|known| known.permits(Operation::Stop));
        }
        (grants, error)
    }

    async fn ask(&self, user_id: i64) -> (Grants, Option<api::ApiError>) {
        let (own, mut open) = match self.own(user_id).await {
            Ok(own) if own.owner => return (own, None),
            Ok(own) => (own, None),
            // Unknown grants admit nobody by themselves.
            Err(error) => (Grants::NONE, Some(error)),
        };
        // Space and group grants need the server to know who's a member.
        if self.scoped().await {
            match self.resolved(user_id).await {
                Ok(grants) => return (grants, None),
                Err(error) => open = Some(error),
            }
        }
        let owner = match self.names.look_up(user_id).await {
            // A bot never inherits from itself.
            Ok(kind) => kind.owner_user_id.filter(|owner| *owner != user_id),
            Err(error) => {
                open.get_or_insert(error);
                None
            }
        };
        let owner = match owner {
            Some(owner) => self.own(owner).await.ok(),
            None => None,
        };
        (Grants::acting_for(own, owner), open)
    }
}

impl AccessSource for Access {
    fn known(&self, user_id: i64) -> futures_util::future::BoxFuture<'_, (Grants, bool)> {
        Box::pin(async move {
            let (grants, error) = self.look_up(user_id).await;
            (grants, error.is_some_and(|error| !error.is_permanent()))
        })
    }

    fn may_stop(&self, user_id: i64) -> futures_util::future::BoxFuture<'_, bool> {
        Box::pin(async move {
            let (grants, _) = self.look_up_to_stop(user_id).await;
            grants.permits(Operation::Stop)
        })
    }
}

/// Owner-authenticated session calls through the bridge's owner connection.
pub(crate) struct OwnerConnection(pub Arc<crate::bridge::owner_control::OwnerControl>);

impl OwnerCalls for OwnerConnection {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        Box::pin(async move {
            self.0
                .connect_agent_session(input)
                .await
                .map_err(|error| error.to_string())
        })
    }

    fn lookup(
        &self,
        input: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        Box::pin(async move {
            self.0.get_agent_session(input).await.map_err(|error| {
                // The owner cannot open the chat, or it is public: the same
                // answer every time. "Permission denied" may pass: it is also
                // how a connection still signing in is refused.
                let refused = matches!(
                    error.downcast_ref(),
                    Some(ClientRequestError::Backend(BackendError {
                        category: ClientErrorCategory::NotFound
                            | ClientErrorCategory::InvalidInput
                            | ClientErrorCategory::Unsupported,
                        ..
                    }))
                );
                if refused {
                    LookupError::Final(error.to_string())
                } else {
                    LookupError::Passing(error.to_string())
                }
            })
        })
    }

    fn read(&self, chat_id: i64) -> futures_util::future::BoxFuture<'_, Result<(), String>> {
        Box::pin(async move {
            self.0
                .read(chat_id)
                .await
                .map_err(|error| error.to_string())
        })
    }
}

/// The page a session picker (`/sessions`) shows.
struct Picker {
    page: inline_agent_bridge::harness::SessionPage,
    /// Sessions on the pages before it.
    offset: usize,
    search: Option<String>,
}

pub(crate) struct Runtime {
    config: V2Config,
    startup_activity: Option<crate::bridge::update_activity::Lease>,
    /// Keep v1's durable receipts authoritative after opting in.
    legacy_store: Option<Arc<inline_agent_bridge::BridgeStore>>,
    agent: Arc<Agent>,
    access: Arc<Access>,
    works: HashMap<i64, WorkHandle>,
    /// Chat → input waiting on a file download, handed to the work in order
    /// off the run loop.
    downloads: HashMap<i64, DownloadQueue>,
    /// Chat → its messages waiting, in order, for its work or for what decides
    /// whether they are for the agent. They stay unacknowledged, so a restart
    /// takes them again.
    held: HashMap<i64, HeldChat>,
    /// A held chat's work, once looked up, for the messages it held.
    looked_up: HashMap<i64, Result<proto::GetAgentSessionResult, LookupError>>,
    /// The chat Inline told of during this message's intake.
    read_chat: Option<(i64, proto::Chat)>,
    lookup_tx: mpsc::UnboundedSender<HeldLookup>,
    lookup_rx: Option<mpsc::UnboundedReceiver<HeldLookup>>,
    /// Changes each time the bot is connected to Inline again.
    connected: watch::Sender<()>,
    /// Cards that ask for a key and don't show yet what came of it: whether
    /// they are over, and what they say.
    secret_cards: HashMap<(i64, i64), (bool, String)>,
    /// A chat a work moved out of → where it went, so cards left behind still
    /// reach it. Messages there never do: the parent may start its own work.
    moved: HashMap<i64, i64>,
    moves: Option<mpsc::UnboundedReceiver<(i64, i64)>>,
    /// The DM lead's tool calls and its tasks' reports.
    lead: Option<mpsc::UnboundedReceiver<LeadRequest>>,
    /// `wait_tasks` calls waiting for a task to finish: (tasks, reply);
    /// no tasks is any.
    waiters: Vec<(Vec<i64>, oneshot::Sender<HostToolResult>)>,
    /// What tasks' cards are to say whose last edit did not get through.
    unshown_tasks: HashMap<i64, String>,
    /// The lead should go on after its tasks, and its thread didn't open.
    lead_left: bool,
    /// Threads with work that goes on later, which could not be opened yet.
    not_recovered: HashSet<i64>,
    /// Tasks their lead stopped and gave nothing to do since.
    lead_stopped: HashSet<i64>,
    /// (lead, title, brief) → the task started for it and when, so a
    /// spawn_thread retried after a tool timeout returns the same task.
    recent_spawns: HashMap<(i64, String, String), (i64, Instant)>,
    /// Chat → whether it is the agent's own thread: made by it, bound to it or
    /// part of the owner's DM.
    own_threads: HashMap<i64, bool>,
    /// This bot's own follow mode per thread (`Some(true)` following,
    /// `Some(false)` unfollowed), read from its dialog. Inline sets it by the
    /// shared opener rule; an unknown answer is read again after a while, or
    /// with the next message when it has no time.
    follows: HashMap<i64, (Option<bool>, Option<Instant>)>,
    /// Chat → its model, reasoning, permissions and folder (settings and
    /// commands).
    thread_settings: HashMap<i64, SettingsChange>,
    /// Bound chat → the model and reasoning its composer chain last set, so
    /// only a change there overrides a pick made in settings since.
    bound_configs: HashMap<i64, (Option<String>, Option<String>)>,
    /// Bound chat → the project its composer chain last set.
    bound_projects: HashMap<i64, String>,
    /// Threads already offered their parent's settings.
    parents_checked: HashSet<i64>,
    /// Chat → whether Inline knows a session for its work, for threads with
    /// no work running here yet. A session keeps its folder.
    known_sessions: HashMap<i64, bool>,
    /// The chat an agent was last started ahead in. 0 is a thread not made yet.
    ahead_in: Option<i64>,
    /// The page each session picker shows.
    pickers: HashMap<i64, Picker>,
    /// The catch-up under way; the next one waits for it.
    catch_up: Option<tokio::task::JoinHandle<()>>,
    /// When each imported thread is worth looking at again.
    catch_up_due: Arc<std::sync::Mutex<HashMap<i64, Instant>>>,
    /// The harness's pickers, refreshed now and then.
    catalog: Option<(tokio::time::Instant, Catalog)>,
    /// Thread listings for harnesses whose commands depend on the folder.
    chat_catalogs: HashMap<CatalogKey, (tokio::time::Instant, Catalog)>,
    /// Listings being fetched in the background, one per key at a time.
    catalog_refreshing: HashMap<CatalogKey, PendingCatalog>,
    catalog_generation: u64,
    /// Listings that failed: when, and how long until the next try.
    catalog_failures: HashMap<CatalogKey, (tokio::time::Instant, Duration)>,
    catalog_tx: mpsc::UnboundedSender<CatalogRefresh>,
    catalog_rx: Option<mpsc::UnboundedReceiver<CatalogRefresh>>,
    /// Heartbeats and settings publishing run beside the loop, so a slow
    /// call never holds up a message; their results come back here.
    beat_tx: mpsc::UnboundedSender<Beat>,
    beat_rx: Option<mpsc::UnboundedReceiver<Beat>>,
    /// A heartbeat or publish is in flight.
    beating: bool,
    /// Its task, stopped before the last "offline" report so a late
    /// heartbeat never lands after it.
    beat_task: Option<tokio::task::JoinHandle<()>>,
    /// A heartbeat came due while one was in flight: it goes next.
    beat_again: bool,
    /// A new installation listing the apps haven't been sent yet.
    publish_pending: bool,
    /// The folders registered with the bridge, which threads pick from with
    /// the agent's own and the harness's.
    folder_source: Option<FolderSource>,
    reconnect: Reconnect,
    /// The harness health the last heartbeat reported.
    reported_health: Option<RuntimeHealth>,
    /// Told the harness health at every heartbeat, so the local service
    /// status matches what the apps show.
    health_observer: Option<HealthObserver>,
    /// What the apps were last told, republished when the catalog changes.
    published: Option<Vec<BotCapability>>,
    /// Chat → this bot's participation, and whether Inline said since that it
    /// changed.
    participation: HashMap<i64, (Option<proto::AgentParticipation>, bool)>,
    default_output_mode: OutputMode,
    /// Agent-only hops per thread tree: reply threads and subthreads count
    /// with the chat they hang off, so asking in a new thread doesn't reset it.
    loop_guards: LoopGuards,
    /// Chat → the root of its thread tree, the loop cap's scope.
    loop_roots: HashMap<i64, i64>,
    /// The album whose first photo last came as a reply, by chat.
    replied_albums: HashMap<i64, i64>,
    /// The album that last came with `/new`, `/fork` or `/btw`, by chat, and
    /// the thread it opened.
    opening_albums: HashMap<i64, (i64, i64)>,
    /// (chat, person) → when they were last told they can't use this agent,
    /// so a mention without access gets an answer instead of silence.
    access_notices: HashMap<(i64, i64), tokio::time::Instant>,
    skills: Option<SkillPublisher>,
    /// Skills by thread folder, briefly: Amp takes seconds to list them.
    listed_skills: HashMap<PathBuf, (tokio::time::Instant, Vec<Skill>)>,
    agent_profiles: Option<(BotAgentResolver, SqliteStore)>,
    /// Agent messages this agent acted on: their later edits only refresh context.
    acted_agent_messages: RecentMessages,
    /// Agent messages addressed to this agent that took a loop hop, acted on or
    /// not: a refused mention streamed in many edits takes one.
    counted_agent_messages: RecentMessages,
    /// Input ID → a voice message waiting for its transcript, as saved in
    /// the ledger (`voice.rs`).
    voice_holds: HashMap<String, super::ledger::VoiceHoldRecord>,
    /// When "working" is next repeated for held voice messages.
    voice_working_due: Option<tokio::time::Instant>,
    /// Answers on their way to people beside the loop (see [`Self::tell`]).
    answers: tokio::task::JoinSet<()>,
    /// Tests: sent messages as Inline holds them, read instead of asking.
    #[cfg(test)]
    cards: HashMap<(i64, i64), super::doc::Doc>,
    /// Tests: messages as Inline holds them, read instead of asking.
    #[cfg(test)]
    voice_lookups: HashMap<(i64, i64), proto::Message>,
    /// Tests: the "working" states sent for held voice messages.
    #[cfg(test)]
    voice_working_sent: Vec<(i64, bool)>,
    /// Tests: the bridge stops after a hold's input is saved for the work,
    /// before the work has it.
    #[cfg(test)]
    voice_stops_before_handoff: bool,
}

/// Inline did not answer about a thread the bridge doesn't know, so whether
/// its messages are for the agent is still open and they wait. What it last
/// said counts until it says something else: only a thread never read, or one
/// Inline said changed while nothing ran there, is unknown. So are whom a reply
/// answers and what its sender may do, when that decides whether the agent acts.
#[derive(Debug, thiserror::Error)]
#[error("Inline did not answer about {0:?}: {1}")]
struct Unknown(Question, api::ApiError);

/// What Inline has to answer before a chat's messages can be taken.
#[derive(Clone, Copy, Debug)]
enum Question {
    Thread,
    Participation,
    Message(i64),
    Access(i64),
}

/// Messages of one chat waiting for its work, or the answer to a [`Question`],
/// to be looked up.
struct HeldChat {
    /// Those a previous run took and never sent to the agent, oldest first.
    left: Vec<i64>,
    deliveries: VecDeque<LosslessEventDelivery>,
    /// Asks Inline again, beside the run loop.
    _lookup: skills::AbortOnDrop,
}

/// What a held chat waits for: its work, and the messages left from a
/// previous run as Inline has them now.
type HeldAnswer = (proto::GetAgentSessionResult, Vec<MessageRecord>);

/// A held chat's lookup, or why it could not be asked. `None` once Inline
/// answers a [`Question`] again.
type HeldLookup = (i64, Option<Result<HeldAnswer, LookupError>>);

/// Recent (chat, message) IDs, bounded so a long-lived bridge doesn't grow.
#[derive(Default)]
struct RecentMessages {
    ids: HashSet<(i64, i64)>,
    order: VecDeque<(i64, i64)>,
}

impl RecentMessages {
    const CAPACITY: usize = 4096;

    fn contains(&self, id: (i64, i64)) -> bool {
        self.ids.contains(&id)
    }

    /// False when `id` is already held.
    fn insert(&mut self, id: (i64, i64)) -> bool {
        if !self.ids.insert(id) {
            return false;
        }
        self.order.push_back(id);
        if self.order.len() > Self::CAPACITY
            && let Some(oldest) = self.order.pop_front()
        {
            self.ids.remove(&oldest);
        }
        true
    }
}

impl Runtime {
    pub(crate) fn new(
        config: V2Config,
        bot: InlineClient,
        owner: Arc<dyn OwnerCalls>,
        harness: Arc<dyn HarnessDriver>,
        tools: Option<Arc<Tools>>,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let ledger = Arc::new(Ledger::open(&config.ledger_path)?);
        let (moves_tx, moves) = mpsc::unbounded_channel();
        let (lead_tx, lead) = mpsc::unbounded_channel();
        let (catalog_tx, catalog_rx) = mpsc::unbounded_channel();
        let (beat_tx, beat_rx) = mpsc::unbounded_channel();
        let (lookup_tx, lookup_rx) = mpsc::unbounded_channel();
        if let Some(tools) = &tools {
            tools.set_lead(lead_tx.clone(), config.dm_chat_id);
            tools.set_ledger(ledger.clone());
        }
        let names = Arc::new(api::Names::new(bot.clone()));
        let access = Arc::new(Access {
            bot: bot.clone(),
            owner_user_id: config.owner_user_id,
            names: names.clone(),
            cache: tokio::sync::Mutex::new(None),
            resolved: tokio::sync::Mutex::new(HashMap::new()),
            generation: std::sync::atomic::AtomicU64::new(0),
            last: tokio::sync::Mutex::new(HashMap::new()),
        });
        // Each thread's settings, as a previous run left them.
        let mut thread_settings = HashMap::new();
        let mut bound_configs = HashMap::new();
        let moved = ledger.moves()?.into_iter().collect();
        for (chat_id, saved, bound) in ledger.threads()? {
            if let Ok(mut saved) = serde_json::from_str::<SettingsChange>(&saved) {
                saved.model = picked_model(config.vocabulary, saved.model);
                thread_settings.insert(chat_id, saved);
            }
            if let Some(Ok((model, effort))) = bound.map(|bound| serde_json::from_str(&bound)) {
                bound_configs.insert(chat_id, (picked_model(config.vocabulary, model), effort));
            }
        }
        let agent = Arc::new(Agent {
            bot,
            owner,
            access: access.clone(),
            harness,
            ledger,
            vocabulary: config.vocabulary,
            acp: config.acp,
            provider: config.provider(),
            agent_name: config.agent_name.clone(),
            installation_id: config.installation_id.clone(),
            owner_user_id: config.owner_user_id,
            bot_user_id: config.bot_user_id,
            folder: config.folder.clone(),
            tools,
            moves: moves_tx,
            lead: lead_tx,
            names,
            dm_chat_id: config.dm_chat_id,
            gate_budget: std::sync::Mutex::new(DailySpeakGateBudget::default()),
            spare: Default::default(),
            usage: std::sync::Mutex::new(Vec::new()),
            context: std::sync::Mutex::new(HashMap::new()),
            bound_projects: std::sync::Mutex::new(HashMap::new()),
            known_folders: std::sync::Mutex::new(Vec::new()),
            decisions: std::sync::Mutex::new(HashSet::new()),
            left: std::sync::Mutex::new(HashSet::new()),
            revised: std::sync::Mutex::new(HashMap::new()),
            sign_in: super::sign_in::SignIn::new(
                config.vocabulary,
                config.executable_path.as_deref(),
                &config.machine_label,
            ),
            taken_back: std::sync::Mutex::new(HashSet::new()),
        });
        Ok(Self {
            config,
            startup_activity: None,
            legacy_store: None,
            agent,
            access,
            works: HashMap::new(),
            downloads: HashMap::new(),
            held: HashMap::new(),
            looked_up: HashMap::new(),
            read_chat: None,
            lookup_tx,
            lookup_rx: Some(lookup_rx),
            connected: watch::Sender::new(()),
            moved,
            secret_cards: HashMap::new(),
            moves: Some(moves),
            lead: Some(lead),
            waiters: Vec::new(),
            unshown_tasks: HashMap::new(),
            lead_left: false,
            not_recovered: HashSet::new(),
            lead_stopped: HashSet::new(),
            recent_spawns: HashMap::new(),
            own_threads: HashMap::new(),
            follows: HashMap::new(),
            thread_settings,
            bound_configs,
            bound_projects: HashMap::new(),
            parents_checked: HashSet::new(),
            known_sessions: HashMap::new(),
            ahead_in: None,
            pickers: HashMap::new(),
            catch_up: None,
            catch_up_due: Arc::default(),
            catalog: None,
            chat_catalogs: HashMap::new(),
            catalog_refreshing: HashMap::new(),
            catalog_generation: 0,
            catalog_failures: HashMap::new(),
            catalog_tx,
            catalog_rx: Some(catalog_rx),
            beat_tx,
            beat_rx: Some(beat_rx),
            beating: false,
            beat_task: None,
            beat_again: false,
            publish_pending: false,
            folder_source: None,
            reconnect: Reconnect::default(),
            reported_health: None,
            health_observer: None,
            published: None,
            participation: HashMap::new(),
            default_output_mode: OutputMode::Detailed,
            loop_guards: LoopGuards::default(),
            loop_roots: HashMap::new(),
            replied_albums: HashMap::new(),
            opening_albums: HashMap::new(),
            access_notices: HashMap::new(),
            skills: None,
            listed_skills: HashMap::new(),
            agent_profiles: None,
            acted_agent_messages: RecentMessages::default(),
            counted_agent_messages: RecentMessages::default(),
            voice_holds: HashMap::new(),
            voice_working_due: None,
            answers: tokio::task::JoinSet::new(),
            #[cfg(test)]
            cards: HashMap::new(),
            #[cfg(test)]
            voice_lookups: HashMap::new(),
            #[cfg(test)]
            voice_working_sent: Vec::new(),
            #[cfg(test)]
            voice_stops_before_handoff: false,
        })
    }

    pub(crate) fn with_legacy_store(
        mut self,
        store: Arc<inline_agent_bridge::BridgeStore>,
    ) -> Self {
        self.legacy_store = Some(store);
        self
    }

    pub(crate) fn with_startup_activity(
        mut self,
        activity: crate::bridge::update_activity::Lease,
    ) -> Self {
        self.startup_activity = Some(activity);
        self
    }

    /// Lets threads pick their folder, among these and the harness's.
    pub(crate) fn with_folders(mut self, source: FolderSource) -> Self {
        self.folder_source = Some(source);
        self.learn_folders(&Catalog::default());
        self
    }

    /// Publishes installed skills and answers `/skill-name`.
    pub(crate) fn with_health_observer(
        mut self,
        observer: impl Fn(&RuntimeHealth) + Send + Sync + 'static,
    ) -> Self {
        self.health_observer = Some(Box::new(observer));
        self
    }

    pub(crate) fn with_skills(mut self, publisher: SkillPublisher) -> Self {
        self.skills = Some(publisher);
        self
    }

    /// Applies Skilled Agents to the messages addressed to them.
    pub(crate) fn with_agent_profiles(
        mut self,
        resolver: BotAgentResolver,
        store: SqliteStore,
    ) -> Self {
        self.agent_profiles = Some((resolver, store));
        self
    }

    /// Serves Inline events until `shutdown` resolves or the stream ends.
    pub(crate) async fn run(
        mut self,
        events: &mut LosslessEventReceiver,
        shutdown: impl std::future::Future<Output = ()>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        // Imported before recovery, so replayed requests from allowlisted
        // people find their grants. A passing failure (the connection still
        // coming up) is retried in the background, a refusal never.
        let _allowlist_import = if self.config.allowlist.is_empty() {
            None
        } else {
            let user_ids = self.config.allowlist.clone();
            match api::import_grants(&self.agent.bot, user_ids.clone()).await {
                Ok(()) => None,
                Err(error) if error.is_permanent() => {
                    log_allowlist_import_failure(&error);
                    None
                }
                Err(error) => {
                    log_allowlist_import_deferred(&error, ALLOWLIST_IMPORT_RETRY);
                    Some(skills::AbortOnDrop::spawn(retry_allowlist_import(
                        self.agent.bot.clone(),
                        user_ids,
                    )))
                }
            }
        };
        let _left_sessions = skills::AbortOnDrop::spawn(settle_left_sessions(
            self.agent.bot.clone(),
            self.config.bot_user_id,
            voice::now_ms(),
        ));
        super::secrets::keep_private(&self.secrets_dir());
        self.recover().await;
        let mut catalogs = self.catalog_rx.take().expect("run once");
        self.first_catalog().await;
        let _skill_sync = self.skills.clone().map(SkillPublisher::spawn);
        self.startup_activity.take();
        let mut beats = self.beat_rx.take().expect("run once");
        // The first tick beats at once; its answer sets the interval.
        let mut heartbeat = tokio::time::interval(DEFAULT_HEARTBEAT);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        tokio::pin!(shutdown);
        let mut moves = self.moves.take().expect("run once");
        let mut lead = self.lead.take().expect("run once");
        let mut connection = tokio::time::interval(CONNECTION_CHECK);
        connection.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut lookups = self.lookup_rx.take().expect("run once");
        let result = loop {
            if self.publish_pending && !self.beating {
                self.publish_pending = false;
                self.beat(false);
            }
            let voice_wake = self.voice_wake();
            tokio::select! {
                biased;
                _ = &mut shutdown => break Ok(()),
                // Before any delivery, so a subthread's first reply finds its work.
                Some((from, to)) = moves.recv() => self.moved_work(from, to),
                Some(refresh) = catalogs.recv() => self.apply_catalog(refresh),
                Some(beat) = beats.recv() => {
                    if let Some(interval) = self.beat_done(beat).await
                        && interval != heartbeat.period()
                    {
                        heartbeat = tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
                        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    }
                }
                Some(request) = lead.recv() => {
                    let started = Instant::now();
                    self.lead_request(request).await;
                    note_slow("lead", started);
                }
                () = async {
                    match voice_wake {
                        Some(at) => tokio::time::sleep_until(at).await,
                        None => std::future::pending().await,
                    }
                } => {
                    let started = Instant::now();
                    self.voice_tick(voice::now_ms()).await;
                    note_slow("voice", started);
                }
                _ = connection.tick() => {
                    let started = Instant::now();
                    self.keep_connected().await;
                    self.settle_task_cards().await;
                    if self.lead_left {
                        self.go_on_after_tasks().await;
                    }
                    self.open_what_goes_on().await;
                    super::sign_in::SignIn::tidy(&self.agent).await;
                    self.catch_up_idle_imports();
                    // A harness that needs setup shows in the apps right away.
                    if self.reported_health.as_ref() != Some(&self.agent.harness.describe().health) {
                        self.beat(true);
                    }
                    note_slow("connection", started);
                }
                _ = heartbeat.tick() => {
                    super::secrets::sweep(&self.secrets_dir(), std::time::SystemTime::now());
                    self.show_secrets().await;
                    self.beat(true)
                }
                Some((chat, result)) = lookups.recv(),
                    if !crate::bridge::update_activity::global().draining() =>
                {
                    let Some(_delivery_activity) = crate::bridge::update_activity::global().enter() else {
                        // An update is starting. Put the answer back: an update
                        // that gives up leaves this run loop going.
                        let _ = self.lookup_tx.send((chat, result));
                        continue;
                    };
                    let started = Instant::now();
                    if let Err(error) = self.take_held(chat, result).await {
                        break Err(error);
                    }
                    note_slow("held", started);
                }
                delivery = events.recv_delivery(), if !crate::bridge::update_activity::global().draining() => {
                    let Some(_delivery_activity) = crate::bridge::update_activity::global().enter() else { continue; };
                    let Some(delivery) = delivery else {
                        break Err("Inline bot event stream closed".to_owned());
                    };
                    if let Err(error) = self.deliver(delivery).await {
                        break Err(error);
                    }
                }
            }
        };
        if let Some(task) = self.beat_task.take() {
            task.abort();
        }
        // Inline may not answer, and the steps below matter more.
        let offline = self.report_status(proto::AgentRuntimeStatus::Offline, None);
        let _ = tokio::time::timeout(OFFLINE_REPORT_TIMEOUT, offline).await;
        // Input still downloading stays received, so the next start runs it.
        for (_, queue) in self.downloads.drain() {
            queue.cancel();
        }
        // A restart must not leave "Working" behind. A work stuck in a call
        // is let go without it.
        let works: Vec<WorkHandle> = self.works.drain().map(|(_, work)| work).collect();
        let finished = futures_util::future::join_all(works.iter().map(|work| work.tx.finish()));
        let _ = tokio::time::timeout(WORK_FINISH_TIMEOUT, finished).await;
        for work in works {
            work.task.abort();
        }
        // A button would wait for its answer for good.
        let told = async { while self.answers.join_next().await.is_some() {} };
        let _ = tokio::time::timeout(ANSWERS_FINISH_TIMEOUT, told).await;
        // Left connected, the client would take in what comes next and, with
        // nobody left to read it, count it as handled. Stopped, it leaves that
        // to the next start.
        let _ = tokio::time::timeout(CLIENT_STOP_TIMEOUT, self.agent.bot.shutdown()).await;
        result.map_err(|error| {
            std::io::Error::new(std::io::ErrorKind::ConnectionAborted, error).into()
        })
    }

    /// Handles one delivery and acknowledges it, or holds it with its chat.
    /// An error means the acknowledgement failed and the run must end.
    async fn deliver(&mut self, delivery: LosslessEventDelivery) -> Result<(), String> {
        let event = delivery.event().clone();
        self.deliver_as(delivery, &event).await
    }

    /// As [`Self::deliver`], for a delivery whose message reads like `event`
    /// by now.
    async fn deliver_as(
        &mut self,
        delivery: LosslessEventDelivery,
        event: &ClientEvent,
    ) -> Result<(), String> {
        let message = match event {
            ClientEvent::MessageStored { message } => {
                Some((message.chat_id.get(), message.message_id.get()))
            }
            _ => None,
        };
        // Behind a held message the chat's later ones wait too, so the agent
        // reads them in order. A stop goes ahead and drops them.
        if let Some((chat_id, _)) = message
            && !stops_work(event)
            && let Some(held) = self.held.get_mut(&chat_id)
        {
            held.deliveries.push_back(delivery);
            return Ok(());
        }
        let started = Instant::now();
        let failure = self.handle(event).await.err();
        note_slow(event_step(event), started);
        if let Some(error) = failure {
            // Inline could not say whether this is for the agent or which
            // work the chat has (a reconnect): the message is not taken yet,
            // so it waits with its chat.
            let unknown = error.downcast_ref().map(|Unknown(question, _)| *question);
            if let Some((chat_id, message_id)) = message
                && (unknown.is_some()
                    || matches!(error.downcast_ref(), Some(LookupError::Passing(_))))
            {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} message={message_id} held: {error}");
                self.hold(chat_id, message_id, Vec::new(), unknown)
                    .deliveries
                    .push_back(delivery);
                return Ok(());
            }
            log::warn!(target: "inline::bridge::v2", "event handling failed: {error}");
            if let Some((chat_id, message_id)) = message {
                self.not_taken(chat_id, message_id, &*error).await;
            }
        }
        // The input is in the ledger (or was refused visibly), so the
        // delivery can be acknowledged.
        let acked = Instant::now();
        delivery.ack().await.map_err(|error| error.to_string())?;
        note_slow("ack", acked);
        Ok(())
    }

    /// Never silently: tells the sender this message was not taken. When
    /// Inline is slow that goes on beside the run loop.
    async fn not_taken(
        &self,
        chat_id: i64,
        message_id: i64,
        error: &(dyn std::error::Error + Send + Sync),
    ) {
        let (agent, error) = (self.agent.clone(), error.to_string());
        let told = tokio::spawn(async move { refuse(&agent, chat_id, message_id, &error).await });
        let _ = tokio::time::timeout(WORK_LOOKUP_PATIENCE, told).await;
    }

    /// Holds a chat, with the messages `left` from a previous run, until its
    /// work is known, or the answer to an `unknown` question about the chat.
    /// When its work stays unknown those left are refused here, and go on
    /// waiting while not even that reaches Inline. `message_id` is the first
    /// that waits.
    fn hold(
        &mut self,
        chat_id: i64,
        message_id: i64,
        left: Vec<i64>,
        unknown: Option<Question>,
    ) -> &mut HeldChat {
        let (agent, tx) = (self.agent.clone(), self.lookup_tx.clone());
        let access = self.access.clone();
        let mut connected = self.connected.subscribe();
        let input = self.work_query(chat_id);
        self.held.entry(chat_id).or_insert_with(|| {
            let mut left_now = left.clone();
            let lookup = skills::AbortOnDrop::spawn(async move {
                if let Some(question) = unknown {
                    // People may be talking to each other here, so nobody is
                    // told that it waits, and it is never given up.
                    loop {
                        for wait in HELD_LOOKUP_RETRIES {
                            // Most often the connection was gone: asked again
                            // as soon as it is back.
                            let _ = tokio::time::timeout(wait, connected.changed()).await;
                            if answers(&agent.bot, &access, chat_id, question).await {
                                let _ = tx.send((chat_id, None));
                                return;
                            }
                        }
                        log::warn!(target: "inline::bridge::v2", "chat={chat_id} still held: Inline does not answer about {question:?}");
                    }
                }
                let tries = HELD_LOOKUP_RETRIES.len();
                let later = std::iter::repeat(HELD_LOOKUP_RETRIES[tries - 1]);
                for (index, wait) in HELD_LOOKUP_RETRIES.into_iter().chain(later).enumerate() {
                    tokio::time::sleep(wait).await;
                    let result =
                        look_up_held(&agent, &access, chat_id, input.clone(), &left_now).await;
                    let done = match &result {
                        Ok(_) => true,
                        Err(LookupError::Passing(_)) if index + 1 < tries => false,
                        Err(error) => refuse_left(&agent, chat_id, &mut left_now, error).await,
                    };
                    if done {
                        let _ = tx.send((chat_id, Some(result)));
                        return;
                    }
                    if index + 1 == HELD_LOOKUPS_BEFORE_NOTICE {
                        let text = format!(
                            "{} can't start this yet because Inline isn't answering. It keeps trying for a few minutes; /stop drops the message.",
                            agent.agent_name
                        );
                        reply_as(&agent, chat_id, message_id, &text).await;
                    }
                }
            });
            HeldChat {
                left,
                deliveries: VecDeque::new(),
                _lookup: lookup,
            }
        })
    }

    /// Takes a chat's held messages now that its work, or whom they are for,
    /// is known. When the work could not be looked up, those meant for the agent
    /// are refused as they are taken: the queue also holds what people said to
    /// each other.
    async fn take_held(
        &mut self,
        chat_id: i64,
        result: Option<Result<HeldAnswer, LookupError>>,
    ) -> Result<(), String> {
        let Some(mut held) = self.held.remove(&chat_id) else {
            return Ok(());
        };
        let mut read = Vec::new();
        match result {
            Some(Ok((work, found))) => {
                self.looked_up.insert(chat_id, Ok(work));
                read = found;
            }
            Some(Err(error)) => {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} held messages given up: {error}");
                // Final, so none of them is held again.
                let known = Err(LookupError::Final(error.to_string()));
                self.looked_up.insert(chat_id, known);
                // Those who sent these were told.
                held.left.clear();
            }
            None => {}
        }
        let mut left = held.left.into_iter();
        while let Some(message_id) = left.next() {
            if !self.take_left(chat_id, message_id, &read).await {
                let waiting = std::iter::once(message_id).chain(left).collect();
                self.hold(chat_id, message_id, waiting, None);
                break;
            }
        }
        // One edited while it waited goes as it reads now, in its old place.
        let mut newest = HashMap::new();
        for delivery in &held.deliveries {
            if let ClientEvent::MessageStored { message } = delivery.event() {
                newest.insert(message.message_id, delivery.event().clone());
            }
        }
        for delivery in held.deliveries {
            let now = match delivery.event() {
                ClientEvent::MessageStored { message } => newest.get(&message.message_id),
                _ => None,
            };
            let event = now.unwrap_or(delivery.event()).clone();
            self.deliver_as(delivery, &event).await?;
        }
        // Still there when it failed, or when none was for the agent.
        self.looked_up.remove(&chat_id);
        Ok(())
    }

    /// Whether Stop has a turn to end in this chat.
    fn turn_runs(&self, chat_id: i64) -> bool {
        self.works.get(&chat_id).is_some_and(WorkHandle::turn_runs)
    }

    /// Whether a file or a voice message is on its way to this chat's work.
    fn loads(&self, chat_id: i64) -> bool {
        let downloads = self.downloads.get(&chat_id);
        downloads.is_some_and(DownloadQueue::busy) || self.waits_for_voice(chat_id)
    }

    /// What Stop and `/release` end besides the turn of `work`. Voice messages
    /// waiting for their transcript stop waiting, and files still downloading
    /// are dropped with what waits behind them, unless Stop has a turn to end:
    /// then they run next.
    async fn stop_what_waits(&mut self, chat: i64, work: i64, control: Control) -> AlsoStopped {
        let stops = matches!(control, Control::Stop);
        let runs_next = stops && self.turn_runs(work);
        let mut also = AlsoStopped {
            loads: runs_next && self.loads(chat),
            ..AlsoStopped::default()
        };
        if !runs_next {
            if stops {
                also.voice = self.cancel_voice_holds(chat).await;
            }
            also.downloads = self.cancel_downloads(chat).await;
        }
        also.held = self.cancel_held(chat).await;
        also
    }

    /// Drops a chat's messages still waiting for its work (`/stop`,
    /// `/release`), returning how many there were.
    async fn cancel_held(&mut self, chat_id: i64) -> usize {
        let Some(held) = self.held.remove(&chat_id) else {
            return 0;
        };
        let mut dropped = HashSet::new();
        for message_id in held.left {
            let id = input_id(self.config.bot_user_id, chat_id, message_id, "direct");
            let _ = self.agent.ledger.set(&id, InputState::Discarded);
            dropped.insert(InlineId::new(message_id));
        }
        for delivery in held.deliveries {
            if let ClientEvent::MessageStored { message } = delivery.event()
                && !message.is_outgoing
                && !message.metadata.is_service
            {
                dropped.insert(message.message_id);
                if let Err(error) = self.discard(message) {
                    log::warn!(target: "inline::bridge::v2", "chat={chat_id} dropped message not recorded: {error}");
                }
            }
            // One that can't be acknowledged comes back after a restart.
            if let Err(error) = delivery.ack().await {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} dropped message not acknowledged: {error}");
            }
        }
        dropped.len()
    }

    /// Records a message as dropped before it was ever taken, so an edit of
    /// it, or a reply thread opened on it, does not run it after all.
    fn discard(&self, message: &MessageRecord) -> rusqlite::Result<()> {
        let (chat_id, message_id) = (message.chat_id.get(), message.message_id.get());
        for kind in ["direct", "command"] {
            let id = input_id(self.config.bot_user_id, chat_id, message_id, kind);
            let new = self
                .agent
                .ledger
                .begin(&id, chat_id, message_id, message.sender_id.get())?;
            if matches!(new, Begin::New { .. }) {
                self.agent.ledger.set(&id, InputState::Discarded)?;
            }
        }
        Ok(())
    }

    /// A message was deleted, or became a command: what no harness took of it
    /// yet does not run.
    async fn withdraw(&mut self, chat_id: i64, message_id: i64) -> rusqlite::Result<()> {
        // It waits with its chat, and is passed over when the chat goes on.
        let held = self.held.get(&chat_id).and_then(|held| {
            held.deliveries
                .iter()
                .find_map(|delivery| match delivery.event() {
                    ClientEvent::MessageStored { message }
                        if message.message_id.get() == message_id =>
                    {
                        Some(message.clone())
                    }
                    _ => None,
                })
        });
        if let Some(message) = held {
            self.discard(&message)?;
        }
        let id_for = |path| input_id(self.config.bot_user_id, chat_id, message_id, path);
        let mut unread = self.agent.ledger.unread(chat_id, message_id)?;
        // The lead's word to a task is one of its calls, which it counts on.
        unread.retain(|record| record.input_id != id_for("lead"));
        // `/new` and `/fork` wait in the thread they made.
        let started = self.agent.ledger.get(&id_for("new"))?;
        unread.extend(started.filter(|record| record.state.unread()));
        for record in unread {
            if record.state == InputState::Sent {
                if let Ok(id) = InputId::new(&record.input_id) {
                    self.agent.take_back(id);
                }
                continue;
            }
            self.cancel_voice_hold(&record.input_id).await;
            let ledger = &self.agent.ledger;
            let work = ledger.input_work(&record.input_id, record.chat_id)?;
            // At once: its work may still be busy opening the session.
            if self.agent.ledger.withdraw(&record.input_id)?
                && let (Some(work), Ok(id)) =
                    (self.works.get(&work), InputId::new(&record.input_id))
            {
                let _ = work.tx.send(Command::Withdraw(id)).await;
            }
        }
        Ok(())
    }

    /// How far a message got that was taken as input.
    fn input_state(&self, chat_id: i64, message_id: i64) -> rusqlite::Result<Option<InputState>> {
        let id = input_id(self.config.bot_user_id, chat_id, message_id, "direct");
        Ok(self.agent.ledger.get(&id)?.map(|record| record.state))
    }

    /// A message that waits came again: the agent reads it as it is now.
    async fn revise(&mut self, message: &MessageRecord, mut input: Input) -> rusqlite::Result<()> {
        let chat_id = message.chat_id.get();
        self.take_content(message, &mut input);
        if super::intake::command_name(message).is_none_or(|name| name == "queue") {
            let Ok(agent_id) = self.agent_profile(message, chat_id).await else {
                return Ok(());
            };
            input.content.text = self.as_skilled_agent(agent_id, input.content.text).await;
        }
        let work = self.agent.ledger.input_work(input.id.as_str(), chat_id)?;
        if let Some(work) = self.works.get(&work) {
            let revised = Revised {
                text: input.content.text,
                delivery: input.delivery,
                native_command: input.content.native_command,
            };
            self.agent.revise(input.id.clone(), revised);
            let _ = work.tx.send(Command::Revised(input.id)).await;
        }
        Ok(())
    }

    /// Fills in what a message says beside its text, returning its files.
    /// Media reaches the harness as local files, like v1. A voice message's
    /// transcript stands in for its audio.
    fn take_content(
        &self,
        message: &MessageRecord,
        input: &mut Input,
    ) -> Vec<inline_agent_bridge::InputAttachment> {
        let Some(content) = crate::bridge::runtime::normalize_inbound_content(
            &message.content,
            &message.metadata.entities,
            self.config.bot_user_id,
        ) else {
            return Vec::new();
        };
        if let voice::VoiceText::Transcript { duration_ms } = voice::VoiceText::of(message) {
            input.content.text = voice::transcript_text(duration_ms, &content.text);
            return Vec::new();
        }
        if input.content.text.trim().is_empty() {
            input.content.text = content.text;
        }
        content.attachments
    }

    /// Takes a message a previous run never sent, as Inline has it now, like
    /// one that just came: one deleted since does not run. `false` when Inline
    /// doesn't say after all whether it is for the agent: it waits again.
    async fn take_left(&mut self, chat_id: i64, message_id: i64, read: &[MessageRecord]) -> bool {
        let id = |kind| input_id(self.config.bot_user_id, chat_id, message_id, kind);
        let ledger = &self.agent.ledger;
        let direct = id("direct");
        let Some(message) = read
            .iter()
            .find(|message| message.message_id.get() == message_id)
        else {
            let _ = ledger.set(&direct, InputState::Discarded);
            return true;
        };
        let left = &self.agent.left;
        left.lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(direct.clone());
        let taken = match ledger.forget(&direct, &id("command")) {
            Ok(()) => self.on_message(message).await,
            Err(error) => Err(error.into()),
        };
        let Err(error) = taken else {
            return true;
        };
        if error.is::<Unknown>() {
            let sender = message.sender_id.get();
            let ledger = &self.agent.ledger;
            if ledger.begin(&direct, chat_id, message_id, sender).is_ok() {
                return false;
            }
        }
        self.not_taken(chat_id, message_id, &*error).await;
        true
    }

    /// Input a previous run may have sent is settled with its session and
    /// never sent again; input it certainly never sent runs now.
    async fn recover(&mut self) {
        // The restart ended whatever ran; a task that goes on says so.
        let cut_off = self.agent.ledger.running_children().unwrap_or_default();
        for child in &cut_off {
            let ledger = &self.agent.ledger;
            // Its card still says what it did before.
            if matches!(ledger.task_card(*child), Ok(None)) {
                let _ = ledger.save_task_card(*child, Some(DIRECTED));
            }
            let _ = ledger.set_child_status(*child, CUT_OFF);
        }
        let unresolved = match self.agent.ledger.unresolved() {
            Ok(records) => records,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "ledger unreadable: {error}");
                return;
            }
        };
        // Voice messages waiting for their transcript were never lost: they
        // resume below.
        let held = self.saved_voice_holds();
        // Written but unconfirmed: the thread's session settles them when it
        // opens, by what it shows it already consumed.
        let reports = self.task_reports(self.config.dm_chat_id);
        let tasks_over = super::lead::tasks_over_id(self.config.bot_user_id, &reports);
        let mut uncertain: HashMap<i64, Vec<(InputId, i64, i64)>> = HashMap::new();
        let mut left: HashMap<i64, Vec<i64>> = HashMap::new();
        for record in unresolved {
            if held.contains(&record.input_id) {
                continue;
            }
            if matches!(record.state, InputState::Unknown | InputState::Sent)
                && let Ok(input) = InputId::new(record.input_id.clone())
            {
                uncertain
                    .entry(
                        self.agent
                            .ledger
                            .input_work(&record.input_id, record.chat_id)
                            .unwrap_or(record.chat_id),
                    )
                    .or_default()
                    .push((input, record.chat_id, record.message_id));
                continue;
            }
            // Never written, so it never ran: its message is taken again.
            let (chat_id, message_id) = (record.chat_id, record.message_id);
            // A lead that was about to go on does so below.
            if record.input_id == tasks_over {
                let _ = self.agent.ledger.forget(&tasks_over, &tasks_over);
                continue;
            }
            if record.input_id == input_id(self.config.bot_user_id, chat_id, message_id, "direct") {
                left.entry(chat_id).or_default().push(message_id);
                continue;
            }
            // A `/new` task, a lead's direction or a widget press can't be
            // read back. Until its sender knows, the next start says it.
            let settled = self
                .reply(
                    record.chat_id,
                    record.message_id,
                    &format!(
                        "{} restarted before this ran. Reply again if it still needs doing.",
                        self.config.agent_name
                    ),
                )
                .await;
            if settled {
                let _ = self.agent.ledger.set(&record.input_id, InputState::Failed);
            }
        }
        for (chat_id, inputs) in uncertain {
            let opened = self
                .ensure_work(chat_id, None)
                .await
                .map_err(|error| error.to_string());
            if let Err(error) = opened {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} cannot settle inputs: {error}");
                for (input, request_chat_id, message_id) in inputs {
                    let settled = self.reply(
                        request_chat_id,
                        message_id,
                        &format!(
                            "{} restarted while this was being delivered and could not check whether it arrived. Check its native session before retrying.",
                            self.config.agent_name
                        ),
                    )
                    .await;
                    if settled {
                        let _ = self.agent.ledger.set(input.as_str(), InputState::Failed);
                    }
                }
                continue;
            }
            // Its output mode, and what a /stop there needs to know.
            self.refresh_mode(chat_id).await;
            if let Some(work) = self.works.get(&chat_id) {
                let _ = work.tx.send(Command::Reconcile { inputs }).await;
            }
        }
        for (chat_id, mut messages) in left {
            messages.sort_unstable();
            self.hold(chat_id, messages[0], messages, None);
        }
        // Consumed inputs can still have an unpublished final or interaction.
        // Restore those works too; no input is resent.
        match self.agent.ledger.output_chats() {
            Ok(chats) => {
                for chat_id in chats {
                    if self.works.contains_key(&chat_id) {
                        continue;
                    }
                    if self.ensure_work(chat_id, None).await.is_err() {
                        continue;
                    }
                    self.refresh_mode(chat_id).await;
                    if let Some(work) = self.works.get(&chat_id) {
                        let _ = work
                            .tx
                            .send(Command::Reconcile { inputs: Vec::new() })
                            .await;
                    }
                }
            }
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "cannot recover pending publication: {error}")
            }
        }
        // What waits for the owner to sign the agent in goes on by itself.
        let chats = self.agent.ledger.chats_signed_out().unwrap_or_default();
        self.not_recovered.extend(chats);
        self.open_what_goes_on().await;
        super::sign_in::SignIn::tidy(&self.agent).await;
        // Whatever their cards said, those tasks do nothing now.
        for task in self.agent.ledger.task_cards().unwrap_or_default() {
            if let Ok(Some(child)) = self.agent.ledger.child(task) {
                let status = child.status.unwrap_or_else(|| DIRECTED.to_owned());
                self.unshown_tasks.insert(task, status);
            }
        }
        self.settle_task_cards().await;
        // Task reports no lead input took yet reach their lead again.
        let leads: HashSet<i64> = self
            .agent
            .ledger
            .lead_events()
            .unwrap_or_default()
            .into_iter()
            .map(|event| event.lead_chat_id)
            .collect();
        for lead in leads {
            self.deliver_lead_events(lead).await;
        }
        self.go_on_after_tasks().await;
        self.resume_voice_holds().await;
        let _ = self.agent.ledger.prune(LEDGER_RETENTION_SECS);
    }

    /// Agent Settings, the composer chain and the empty-page Compose read
    /// these. A harness that cannot list its models yet keeps what an earlier
    /// run published, and is asked again with the next heartbeat. Later
    /// heartbeats reuse the last listing (listing can start a harness
    /// process) for up to ten minutes, so the harness's own folders, such as
    /// Codex projects, still reach the apps.
    ///
    /// Listing never runs here: a stale or missing listing is asked for in
    /// the background, and published when it arrives.
    /// The settings capabilities to publish, when they changed. Later
    /// heartbeats reuse the last listing; without one yet, a listing is
    /// asked for and nothing is published.
    fn capabilities_to_publish(&mut self) -> Option<Vec<BotCapability>> {
        let catalog = match &self.catalog {
            Some((at, catalog)) if at.elapsed() < CAPABILITIES_REFRESH => catalog.clone(),
            Some(_) => self.cached_catalog(),
            None => {
                self.cached_catalog();
                return None;
            }
        };
        let folders = self
            .folders(&catalog)
            .and_then(|folders| folders.catalog(&self.config.machine_label));
        let capabilities = settings::capabilities(&catalog, folders);
        (self.published.as_ref() != Some(&capabilities)).then_some(capabilities)
    }

    /// Publishes changed capabilities and, for a heartbeat, reports the
    /// runtime, in a task beside the loop; `beat_done` takes the answer. A
    /// beat already in flight is followed by one more, never two at once.
    fn beat(&mut self, report: bool) {
        if self.beating {
            self.beat_again |= report;
            self.publish_pending |= !report;
            return;
        }
        let capabilities = self.capabilities_to_publish();
        let report = report.then(|| {
            let health = self.agent.harness.describe().health;
            if let Some(observer) = &self.health_observer {
                observer(&health);
            }
            let (status, setup) = runtime_status(&health, &self.config.agent_name);
            (health, self.runtime_input(status, setup))
        });
        if capabilities.is_none() && report.is_none() {
            return;
        }
        self.beating = true;
        let bot = self.agent.bot.clone();
        let tx = self.beat_tx.clone();
        self.beat_task = Some(tokio::spawn(async move {
            let started = Instant::now();
            let published = match capabilities {
                Some(capabilities) => match bot.set_bot_capabilities(capabilities.clone()).await {
                    Ok(_) => Some(capabilities),
                    Err(error) => {
                        log::warn!(target: "inline::bridge::v2", "settings capabilities not published: {error}");
                        None
                    }
                },
                None => None,
            };
            let report = match report {
                Some((health, input)) => Some((
                    health,
                    api::report_runtime(&bot, input)
                        .await
                        .map_err(|error| log::warn!(target: "inline::bridge::v2", "heartbeat failed: {error}"))
                        .ok(),
                )),
                None => None,
            };
            note_slow(
                if report.is_some() {
                    "heartbeat"
                } else {
                    "publish_capabilities"
                },
                started,
            );
            let _ = tx.send(Beat { published, report });
        }));
    }

    /// Takes a beat's answer: what was published, the reported health, a
    /// new default output mode, and the next heartbeat interval.
    async fn beat_done(&mut self, beat: Beat) -> Option<Duration> {
        self.beating = false;
        if let Some(capabilities) = beat.published {
            self.published = Some(capabilities);
        }
        let interval = match beat.report {
            Some((health, Some(result))) => {
                self.reported_health = Some(health);
                if let Some(runtime) = &result.runtime {
                    let mode = output_mode(runtime.default_output_mode);
                    if mode != self.default_output_mode {
                        self.default_output_mode = mode;
                        let chats: Vec<i64> = self.works.keys().copied().collect();
                        for chat_id in chats {
                            self.refresh_mode(chat_id).await;
                        }
                    }
                }
                Some(Duration::from_secs(u64::from(
                    result.heartbeat_interval_seconds.max(15),
                )))
            }
            Some((_, None)) => Some(DEFAULT_HEARTBEAT),
            None => None,
        };
        if std::mem::take(&mut self.beat_again) {
            self.beat(true);
        }
        interval
    }

    fn runtime_input(
        &self,
        status: proto::AgentRuntimeStatus,
        setup: Option<proto::AgentRuntimeSetup>,
    ) -> proto::ReportAgentRuntimeInput {
        let info = self.agent.harness.describe();
        proto::ReportAgentRuntimeInput {
            provider: self.config.provider() as i32,
            status: status as i32,
            setup,
            machine_label: Some(self.config.machine_label.clone()),
            executable_path: self.config.executable_path.clone(),
            executable_version: info.executable.version.clone(),
            bridge_version: Some(env!("CARGO_PKG_VERSION").to_owned()),
            ..Default::default()
        }
    }

    async fn report_status(
        &self,
        status: proto::AgentRuntimeStatus,
        setup: Option<proto::AgentRuntimeSetup>,
    ) -> Option<proto::ReportAgentRuntimeResult> {
        api::report_runtime(&self.agent.bot, self.runtime_input(status, setup))
            .await
            .map_err(|error| log::warn!(target: "inline::bridge::v2", "heartbeat failed: {error}"))
            .ok()
    }

    async fn handle(
        &mut self,
        event: &ClientEvent,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        match event {
            ClientEvent::MessageStored { message } => self.on_message(message).await,
            ClientEvent::MessageDeleted {
                chat_id,
                message_id,
            } => Ok(self.withdraw(chat_id.get(), message_id.get()).await?),
            ClientEvent::MessageActionInvoked {
                interaction_id,
                chat_id,
                message_id,
                actor_user_id,
                data,
                ..
            } => {
                let toast = match serde_json::from_slice::<ActionData>(data) {
                    Ok(ActionData::ExtendLoop) => {
                        self.extend_loop(chat_id.get(), message_id.get(), actor_user_id.get())
                            .await
                    }
                    Ok(ActionData::RaiseGateBudget) => {
                        self.raise_gate_budget(chat_id.get(), message_id.get(), actor_user_id.get())
                            .await
                    }
                    Ok(ActionData::Plan { approve }) => {
                        self.on_plan(
                            interaction_id.get(),
                            chat_id.get(),
                            message_id.get(),
                            actor_user_id.get(),
                            approve,
                        )
                        .await
                    }
                    Ok(ActionData::Task { start }) => {
                        self.on_task(chat_id.get(), message_id.get(), actor_user_id.get(), start)
                            .await
                    }
                    Ok(ActionData::OpenSession { s }) => {
                        self.on_open_session(
                            chat_id.get(),
                            message_id.get(),
                            actor_user_id.get(),
                            &s,
                        )
                        .await
                    }
                    Ok(ActionData::MoreSessions { o, q }) => {
                        self.on_more_sessions(
                            chat_id.get(),
                            message_id.get(),
                            actor_user_id.get(),
                            o,
                            q,
                        )
                        .await
                    }
                    Ok(ActionData::ContinueIn { f }) => {
                        self.on_continue_in(
                            chat_id.get(),
                            message_id.get(),
                            actor_user_id.get(),
                            &f,
                        )
                        .await
                    }
                    Ok(ActionData::OtherFolders { o }) => {
                        self.on_other_folders(
                            chat_id.get(),
                            message_id.get(),
                            actor_user_id.get(),
                            o,
                        )
                        .await
                    }
                    Ok(ActionData::SignIn) => {
                        self.sign_in(chat_id.get(), message_id.get(), actor_user_id.get())
                    }
                    Ok(ActionData::DeclineSecret) => {
                        self.on_secret(
                            interaction_id.get(),
                            chat_id.get(),
                            message_id.get(),
                            actor_user_id.get(),
                            None,
                        )
                        .await
                    }
                    Ok(ActionData::NextStep { l }) => {
                        self.on_next_step(
                            interaction_id.get(),
                            chat_id.get(),
                            message_id.get(),
                            actor_user_id.get(),
                            &l,
                        )
                        .await
                    }
                    Ok(data) => {
                        let answer = self
                            .put(chat_id.get(), |reply| Command::Action {
                                message_id: message_id.get(),
                                actor: actor_user_id.get(),
                                data,
                                reply,
                            })
                            .await;
                        self.tell_presser(chat_id.get(), *interaction_id, answer);
                        return Ok(());
                    }
                    Err(_) => Some("This button is no longer active.".to_owned()),
                };
                self.answer(*interaction_id, toast).await;
                Ok(())
            }
            ClientEvent::MessageWidgetCalled {
                interaction_id,
                chat_id,
                message_id,
                actor_user_id,
                widget_id,
                name,
                payload,
            } => {
                let toast = self
                    .on_widget_call(
                        interaction_id.get(),
                        chat_id.get(),
                        message_id.get(),
                        actor_user_id.get(),
                        &widget_call_text(widget_id, name, payload, message_id.get()),
                    )
                    .await;
                self.answer(*interaction_id, toast).await;
                Ok(())
            }
            ClientEvent::MessageFormSubmitted {
                interaction_id,
                chat_id,
                message_id,
                actor_user_id,
                form_id,
                values,
            } => {
                if super::sign_in::is_form(form_id) {
                    let (card, actor) = (message_id.get(), actor_user_id.get());
                    let toast = self.sign_in_code(chat_id.get(), card, actor, values).await;
                    self.answer(*interaction_id, toast).await;
                    return Ok(());
                }
                if super::secrets::is_form(form_id) {
                    let toast = self
                        .on_secret(
                            interaction_id.get(),
                            chat_id.get(),
                            message_id.get(),
                            actor_user_id.get(),
                            Some(values),
                        )
                        .await;
                    self.answer(*interaction_id, toast).await;
                    return Ok(());
                }
                let answer = if is_question_form(form_id) {
                    self.put(chat_id.get(), |reply| Command::Form {
                        message_id: message_id.get(),
                        actor: actor_user_id.get(),
                        values: values.clone(),
                        reply,
                    })
                    .await
                } else {
                    Err("This form is no longer active.".to_owned())
                };
                self.tell_presser(chat_id.get(), *interaction_id, answer);
                Ok(())
            }
            ClientEvent::AgentSessionControlRequested {
                interaction_id,
                chat_id,
                agent_session_id,
                actor_user_id,
                op,
            } => {
                let chat = self
                    .works
                    .iter()
                    .find(|(_, work)| work.agent_session_id() == Some(agent_session_id.get()))
                    .map(|(chat, _)| *chat);
                let control = app_control(*op);
                let actor = actor_user_id.get();
                // Only someone who may stop the work stops what waits for it;
                // the work checks its own controls.
                let stops = match (chat, control) {
                    (Some(chat), Ok(Control::Stop)) if self.access.may_stop(actor).await => {
                        Some(chat)
                    }
                    _ => None,
                };
                let mut also = match stops {
                    Some(chat) => self.stop_what_waits(chat, chat, Control::Stop).await,
                    None => AlsoStopped::default(),
                };
                let answer = match (chat, control) {
                    (_, Err(answer)) => Err(answer.to_owned()),
                    (Some(chat), Ok(control)) => {
                        self.put(chat, |reply| Command::Control {
                            control,
                            actor,
                            reply,
                        })
                        .await
                    }
                    (None, _) => Err("This work is not running on its machine.".to_owned()),
                };
                if stops == Some(self.config.dm_chat_id) {
                    also.tasks = self.stop_tasks(self.config.dm_chat_id, actor).await;
                }
                let interaction = *interaction_id;
                self.tell(chat_id.get(), answer, move |agent, toast| async move {
                    answer_action(&agent, interaction, also.told_with(toast)).await;
                });
                Ok(())
            }
            // The agent's own work thread (a subthread: `/new` or
            // start_subthread) renamed in Inline renames its native session.
            // A group thread gave its title once, at the start (spec §15.7).
            ClientEvent::ChatUpserted { chat_id } => {
                let chat_id = chat_id.get();
                if !self.works.contains_key(&chat_id) {
                    // Read again with the next message, binding included.
                    self.own_threads.remove(&chat_id);
                    self.follows.remove(&chat_id);
                    return Ok(());
                }
                let Ok(state) = self.agent.bot.chat_state(InlineId::new(chat_id)).await else {
                    return Ok(());
                };
                let Some(dialog) = state.dialog else {
                    return Ok(());
                };
                // The composer chain of a thread bound to this agent keeps
                // its project, model and reasoning on the thread.
                if let Some((project, model, effort)) = dialog
                    .agent_context
                    .as_ref()
                    .filter(|context| context.bot_user_id.get() == self.config.bot_user_id)
                    .map(|context| {
                        context
                            .configuration
                            .clone()
                            .map(|configuration| {
                                (
                                    configuration.project_id,
                                    configuration.model_id,
                                    configuration.reasoning_effort_id,
                                )
                            })
                            .unwrap_or_default()
                    })
                {
                    self.bound_settings(chat_id, model, effort).await;
                    self.bound_project(chat_id, project).await;
                }
                if dialog.peer_user_id.is_none()
                    && dialog.parent_chat_id.is_some()
                    && let Some(title) = dialog.title.filter(|title| !title.trim().is_empty())
                    && let Some(work) = self.works.get(&chat_id)
                {
                    let _ = work.tx.send(Command::Title(title)).await;
                }
                Ok(())
            }
            ClientEvent::StatusChanged {
                status: ClientStatus::Connected,
                ..
            } => {
                self.connected.send_replace(());
                Ok(())
            }
            ClientEvent::AgentAccessChanged { chat_id, .. } => {
                // Who takes part in a chat says nothing about access.
                match chat_id {
                    Some(_) => self.access.invalidate().await,
                    None => self.access.changed().await,
                }
                let which = chat_id.map(InlineId::get);
                let works = &self.works;
                self.participation.retain(|chat_id, (_, changed)| {
                    let other = which.is_some_and(|which| which != *chat_id);
                    *changed |= !other;
                    other || works.contains_key(chat_id)
                });
                if let Some(chat_id) = which {
                    self.refresh_mode(chat_id).await;
                }
                Ok(())
            }
            ClientEvent::BotInteraction(BotInteractionEvent::ChatSettingsRequested {
                request_id,
                chat_id,
                actor_user_id,
                version,
                draft,
            }) => {
                let response = self
                    .chat_settings(chat_id.get(), actor_user_id.get(), *version, None)
                    .await;
                self.answer_settings(*request_id, response).await;
                if actor_user_id.get() == self.config.owner_user_id {
                    self.start_ahead(chat_id.get(), draft.as_ref()).await;
                }
                Ok(())
            }
            ClientEvent::BotInteraction(BotInteractionEvent::ChatSettingsItemInvoked {
                request_id,
                chat_id,
                actor_user_id,
                version,
                item_id,
                value,
                document_revision,
            }) => {
                let response = self
                    .chat_settings(
                        chat_id.get(),
                        actor_user_id.get(),
                        *version,
                        Some((item_id, value.as_ref(), document_revision)),
                    )
                    .await;
                self.answer_settings(*request_id, response).await;
                if actor_user_id.get() == self.config.owner_user_id {
                    self.start_ahead_again(chat_id.get()).await;
                }
                Ok(())
            }
            ClientEvent::BotInteraction(BotInteractionEvent::FilesystemRequested {
                request_id,
                chat_id,
                actor_user_id,
                operation,
                path,
                after,
                agent_session_id,
                query,
                limit,
                ..
            }) => {
                let response = self
                    .list_files(
                        chat_id.get(),
                        actor_user_id.get(),
                        *operation,
                        *agent_session_id,
                        FileQuery {
                            path,
                            after,
                            query: query.as_deref(),
                            limit: *limit,
                        },
                    )
                    .await;
                self.agent
                    .bot
                    .answer_bot_filesystem(proto::AnswerBotFilesystemInput {
                        request_id: *request_id,
                        response: Some(response),
                    })
                    .await?;
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// The client stops receiving events after a failure it does not retry
    /// on its own. Resuming it restarts delivery where it stopped, so the
    /// agent never goes quiet without a trace.
    async fn keep_connected(&mut self) {
        let snapshot = self.agent.bot.status_snapshot();
        if snapshot.status != ClientStatus::Disconnected {
            self.reconnect = Reconnect::default();
            return;
        }
        // A failure that keeps coming back is retried less and less often.
        let now = tokio::time::Instant::now();
        if self.reconnect.next.is_some_and(|next| now < next) {
            return;
        }
        self.reconnect.delay =
            (self.reconnect.delay * 2).clamp(CONNECTION_CHECK, MAX_RECONNECT_DELAY);
        self.reconnect.next = Some(now + self.reconnect.delay);
        log::warn!(
            target: "inline::bridge::v2",
            "Inline connection lost ({}); resuming",
            snapshot
                .failure
                .as_ref()
                .map_or("no detail".to_owned(), |failure| format!(
                    "{:?}: {}",
                    failure.category, failure.message
                ))
        );
        if let Err(error) = self.agent.bot.resume_session().await {
            log::warn!(target: "inline::bridge::v2", "resuming the Inline connection failed: {error}");
        }
    }

    /// This bot's follow mode in `chat_id`; `None` when it has made no choice.
    async fn following(&mut self, chat_id: i64) -> Result<Option<bool>, Unknown> {
        const RECHECK: std::time::Duration = std::time::Duration::from_secs(30);
        // A choice the agent or /follow made in this run is the newest.
        if let Some(choice) = self
            .agent
            .tools
            .as_ref()
            .and_then(|tools| tools.follow_choice(chat_id))
        {
            return Ok(Some(choice));
        }
        let known = self.follows.get(&chat_id).copied();
        if let Some((mode, read)) = known
            && (mode.is_some() || read.is_some_and(|read| read.elapsed() < RECHECK))
        {
            return Ok(mode);
        }
        if let Err(error) = self.read_thread(chat_id).await {
            log::warn!(target: "inline::bridge::v2", "chat={chat_id} follow lookup failed: {error}");
            // The agent works in its own threads until told not to.
            let own = self.own_threads.get(&chat_id) == Some(&true);
            if known.is_none() && !own && !error.is_permanent() {
                return Err(Unknown(Question::Thread, error));
            }
            let mode = known.and_then(|(mode, _)| mode);
            self.follows.insert(chat_id, (mode, Some(Instant::now())));
        }
        Ok(self.follows.get(&chat_id).and_then(|(mode, _)| *mode))
    }

    async fn set_following(&mut self, chat_id: i64, follow: bool) -> Result<(), String> {
        let mode = if follow {
            inline_client::DialogFollowMode::Following
        } else {
            inline_client::DialogFollowMode::Unfollowed
        };
        self.agent
            .bot
            .update_dialog_follow_mode(inline_client::UpdateDialogFollowModeRequest {
                chat_id: InlineId::new(chat_id),
                mode,
            })
            .await
            .map_err(|error| error.to_string())?;
        self.follows
            .insert(chat_id, (Some(follow), Some(Instant::now())));
        if let Some(tools) = &self.agent.tools {
            tools.record_follow(chat_id, follow);
        }
        Ok(())
    }

    /// Whether the chat is one of this agent's own threads (cached; a failed
    /// lookup is not).
    async fn is_own_thread(&mut self, chat_id: i64) -> Result<bool, Unknown> {
        if !self.own_threads.contains_key(&chat_id)
            && let Err(error) = self.read_thread(chat_id).await
        {
            if !error.is_permanent() {
                return Err(Unknown(Question::Thread, error));
            }
            log::debug!(target: "inline::bridge::v2", "chat={chat_id} lookup refused: {error}");
        }
        Ok(self.own_threads.get(&chat_id) == Some(&true))
    }

    /// Reads what decides whom a chat's messages are for: this bot's follow
    /// mode there and, the first time, whether it's the agent's own thread.
    async fn read_thread(&mut self, chat_id: i64) -> api::ApiResult<()> {
        let result = api::get_chat(&self.agent.bot, chat_id).await?;
        let mode = result.dialog.and_then(|dialog| dialog.follow_mode);
        let mode = match mode.map(proto::DialogFollowMode::try_from) {
            Some(Ok(proto::DialogFollowMode::Following)) => Some(true),
            Some(Ok(proto::DialogFollowMode::Unfollowed)) => Some(false),
            _ => None,
        };
        self.follows.insert(chat_id, (mode, Some(Instant::now())));
        self.read_chat = result.chat.clone().map(|chat| (chat_id, chat));
        if self.own_threads.contains_key(&chat_id) {
            return Ok(());
        }
        // Made by this agent's bot, or bound to it (an agent thread its owner
        // started in the app).
        let chat = result.chat.unwrap_or_default();
        let context = chat.agent_context;
        let bound = context.filter(|context| context.bot_user_id == self.config.bot_user_id);
        // A subthread of the owner's DM is part of the DM, as v1 treated it,
        // whoever opened it.
        let own = bound.is_some()
            || chat.created_by == Some(self.config.bot_user_id)
            || chat.parent_chat_id == Some(self.config.dm_chat_id);
        if let Some(context) = bound {
            let configuration = context.configuration.unwrap_or_default();
            self.bound_settings(
                chat_id,
                configuration.model_id,
                configuration.reasoning_effort_id,
            )
            .await;
            self.bound_project(chat_id, configuration.project_id).await;
        }
        self.own_threads.insert(chat_id, own);
        Ok(())
    }

    /// Agents went back and forth here without a person: this agent stops
    /// answering other agents and says so, with one tap to allow more.
    /// The root of `chat_id`'s thread tree, cached.
    async fn loop_scope(&mut self, chat_id: i64) -> i64 {
        if let Some(root) = self.loop_roots.get(&chat_id) {
            return *root;
        }
        let mut root = chat_id;
        for _ in 0..LOOP_SCOPE_DEPTH {
            let parent = self
                .agent
                .bot
                .chat_state(InlineId::new(root))
                .await
                .ok()
                .and_then(|state| state.dialog)
                .and_then(|dialog| dialog.parent_chat_id);
            match parent {
                Some(parent) => root = parent.get(),
                None => break,
            }
        }
        self.loop_roots.insert(chat_id, root);
        root
    }

    async fn loop_cap_reached(&self, chat_id: i64, limit: u32) {
        let text = format!(
            "{} stopped answering other agents here after {limit} agent messages in a row. A message from a person resets this.",
            self.config.agent_name
        );
        self.loop_notice(chat_id, &text).await;
    }

    async fn loop_notice(&self, chat_id: i64, text: &str) {
        let actions = button_rows(&[("Allow more", ActionData::ExtendLoop, ActionStyle::Default)]);
        if let Err(error) = api::send_doc(
            &self.agent.bot,
            chat_id,
            None,
            &paragraph(text),
            actions,
            Notify::Normal,
        )
        .await
        {
            log::warn!(target: "inline::bridge::v2", "loop cap notice failed: {error}");
        }
    }

    /// Answers a person who addressed the agent without access, at most once
    /// per chat every few hours, so they know to ask the owner instead of
    /// assuming the agent is broken.
    async fn access_notice(&mut self, chat_id: i64, group: &GroupMessage) {
        const QUIET: std::time::Duration = std::time::Duration::from_secs(6 * 60 * 60);
        let now = tokio::time::Instant::now();
        let key = (chat_id, group.author.user_id);
        if self
            .access_notices
            .get(&key)
            .is_some_and(|sent| now.duration_since(*sent) < QUIET)
        {
            return;
        }
        self.access_notices.insert(key, now);
        let owner = self.agent.names.of(self.config.owner_user_id).await;
        let text = format!(
            "I only take requests from {owner} and people they've added. {owner} can add you with /allowlist in their chat with {}.",
            self.config.agent_name
        );
        if let Err(error) = api::send_doc(
            &self.agent.bot,
            chat_id,
            Some(group.message_id),
            &paragraph(&text),
            None,
            Notify::Normal,
        )
        .await
        {
            log::warn!(target: "inline::bridge::v2", "access notice failed: {error}");
        }
    }

    async fn extend_loop(&mut self, chat_id: i64, message_id: i64, actor: i64) -> Option<String> {
        if !self
            .access
            .grants(actor)
            .await
            .permits(Operation::Configure)
        {
            return Some(NO_ACCESS.to_owned());
        }
        let scope = self.loop_scope(chat_id).await;
        self.loop_guards.extend(scope, DEFAULT_LOOP_CAP_HOPS);
        let agent = &self.config.agent_name;
        let goes_on = chat_id == self.config.dm_chat_id && self.agent.ledger.tasks_over(chat_id);
        let text = if goes_on {
            format!("{agent} may go on by itself {DEFAULT_LOOP_CAP_HOPS} more times here.")
        } else {
            format!(
                "{agent} answers other agents here again, for {DEFAULT_LOOP_CAP_HOPS} more agent messages."
            )
        };
        if goes_on {
            self.go_on_after_tasks().await;
        }
        let _ = api::edit_doc(
            &self.agent.bot,
            chat_id,
            message_id,
            &paragraph(&text),
            Some(proto::MessageActions::default()),
        )
        .await;
        Some(format!("Allowed {DEFAULT_LOOP_CAP_HOPS} more."))
    }

    async fn raise_gate_budget(
        &mut self,
        chat_id: i64,
        message_id: i64,
        actor: i64,
    ) -> Option<String> {
        if !self
            .access
            .grants(actor)
            .await
            .permits(Operation::Configure)
        {
            return Some(NO_ACCESS.to_owned());
        }
        let today = DayKey::from_unix(chrono::Utc::now().timestamp(), 0);
        self.agent
            .gate_budget
            .lock()
            .expect("gate budget")
            .raise_today(today, DEFAULT_DAILY_SPEAK_GATE_BUDGET);
        let text = format!(
            "{} weighs unaddressed messages again today, for {DEFAULT_DAILY_SPEAK_GATE_BUDGET} more checks.",
            self.config.agent_name
        );
        let _ = api::edit_doc(
            &self.agent.bot,
            chat_id,
            message_id,
            &paragraph(&text),
            Some(proto::MessageActions::default()),
        )
        .await;
        Some("Allowed more for today.".to_owned())
    }

    /// A subthread's settings taken from its parent's: model, reasoning,
    /// permissions and folder. A parent in No project gives it a No project
    /// folder of its own, unless `same_folder` (a fork resumes its session
    /// where that ran). None when the parent has none.
    fn parent_settings(
        &self,
        parent: i64,
        chat_id: i64,
        same_folder: bool,
    ) -> Result<Option<SettingsChange>, String> {
        let Some(mut settings) = self.thread_settings.get(&parent).cloned() else {
            return Ok(None);
        };
        if !same_folder
            && settings
                .folder
                .as_deref()
                .is_some_and(workspaces::is_managed)
        {
            settings.folder = Some(workspaces::allocate(&self.config.agent_name, chat_id)?);
        }
        Ok(Some(settings))
    }

    /// A reply thread or subthread nobody has set up starts from its
    /// parent's settings, as v1's reply threads did, so a person's choices
    /// carry on into it. Checked once per thread.
    async fn adopt_parent_settings(&mut self, chat_id: i64) {
        if !self.parents_checked.insert(chat_id) {
            return;
        }
        // Learns a bound thread's composer preset, which it keeps.
        let _ = self.is_own_thread(chat_id).await;
        if !self.may_adopt(chat_id) {
            return;
        }
        let Some(parent) = self
            .agent
            .bot
            .chat_state(InlineId::new(chat_id))
            .await
            .ok()
            .and_then(|state| state.dialog)
            .and_then(|dialog| dialog.parent_chat_id)
            .map(|parent| parent.get())
        else {
            return;
        };
        self.adopt_from(chat_id, parent).await;
    }

    /// Only a thread without settings of its own, a composer preset or a
    /// v1 session takes its parent's.
    fn may_adopt(&self, chat_id: i64) -> bool {
        !self.thread_settings.contains_key(&chat_id)
            && !self.bound_configs.contains_key(&chat_id)
            && self.v1_session(chat_id).is_none()
    }

    /// Gives `chat_id` its parent's settings, unless it may not adopt, the
    /// parent has none, or a session may already work there.
    pub(super) async fn adopt_from(&mut self, chat_id: i64, parent: i64) {
        if !self.may_adopt(chat_id)
            || !self.thread_settings.contains_key(&parent)
            || self.session_known(chat_id).await != Ok(false)
        {
            return;
        }
        match self.parent_settings(parent, chat_id, false) {
            Ok(Some(settings)) => {
                log::info!(target: "inline::bridge::v2", "chat={chat_id} starts from parent chat={parent}'s settings");
                self.thread_settings.insert(chat_id, settings);
                self.save_thread(chat_id);
            }
            Ok(None) => {}
            Err(reason) => {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} keeps the defaults: {reason}");
            }
        }
    }

    /// Saves a thread's settings so they survive a restart.
    fn save_thread(&self, chat_id: i64) {
        let settings = self
            .thread_settings
            .get(&chat_id)
            .cloned()
            .unwrap_or_default();
        let bound = self
            .bound_configs
            .get(&chat_id)
            .and_then(|bound| serde_json::to_string(bound).ok());
        let saved = serde_json::to_string(&settings)
            .map_err(|error| error.to_string())
            .and_then(|settings| {
                self.agent
                    .ledger
                    .save_thread(chat_id, &settings, bound.as_deref())
                    .map_err(|error| error.to_string())
            });
        if let Err(error) = saved {
            log::warn!(target: "inline::bridge::v2", "thread settings not saved: {error}");
        }
    }

    /// The permission mode a thread without its own pick runs in: the mode
    /// the agent's person last picked, else Full access. None when the host
    /// doesn't allow that mode: the thread then runs in the harness's own
    /// default, never in a broader mode than the person picked.
    fn permission_default(&self, catalog: &Catalog) -> Option<String> {
        let saved = self
            .agent
            .ledger
            .default_value(settings::DEFAULT_PERMISSION_KEY)
            .map_err(|error| {
                log::warn!(target: "inline::bridge::v2", "permission default unreadable: {error}");
            })
            .ok()
            .flatten();
        saved
            .or_else(|| match self.config.vocabulary {
                Vocabulary::Claude => Some(settings::PERMISSION_FULL_ACCESS[0].to_owned()),
                Vocabulary::Codex => Some(settings::PERMISSION_FULL_ACCESS[1].to_owned()),
                Vocabulary::OpenCode
                | Vocabulary::Amp
                | Vocabulary::Antigravity
                | Vocabulary::Pi
                | Vocabulary::Grok => None,
            })
            .filter(|mode| settings::permission_allowed(catalog, mode))
    }

    /// Someone picked a mode, so it decides again: the thread's lasting yes
    /// ends.
    fn end_thread_yes(&self, chat_id: i64) {
        if let Err(error) = self.agent.ledger.forget_thread_yes(chat_id) {
            log::warn!(target: "inline::bridge::v2", "chat={chat_id} lasting yes not ended: {error}");
        }
    }

    /// Keeps a person's permission pick as the agent's default for new
    /// threads.
    fn remember_permission(&self, chat_id: i64, change: &SettingsChange) {
        if change.permission_mode.is_some() {
            self.end_thread_yes(chat_id);
            if let Err(error) = self.agent.ledger.save_thread_plans(chat_id, false) {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} plan mode not ended: {error}");
            }
        }
        let Some(mode) = settings::permission_pick(change) else {
            return;
        };
        if let Err(error) = self
            .agent
            .ledger
            .save_default_value(settings::DEFAULT_PERMISSION_KEY, mode)
        {
            log::warn!(target: "inline::bridge::v2", "permission default not saved: {error}");
        }
    }

    /// A new session runs in its thread's permission mode. A thread without
    /// a pick takes the agent's default, kept so its chain shows what runs
    /// even after the default changes. A mode the host has since forbidden
    /// is dropped, or every open and retry would be refused.
    async fn pin_permissions(&mut self, chat_id: i64) {
        let catalog = self.catalog().await;
        let pinned = self
            .thread_settings
            .get(&chat_id)
            .and_then(|settings| settings.permission_mode.clone());
        let mode = self.opening_permission(chat_id, &catalog);
        if mode == pinned {
            return;
        }
        if let Some(mode) = &pinned {
            log::warn!(target: "inline::bridge::v2", "chat={chat_id} drops permission mode {mode}: this machine doesn't allow it");
        }
        self.thread_settings
            .entry(chat_id)
            .or_default()
            .permission_mode = mode;
        self.save_thread(chat_id);
    }

    /// The permission mode a work of this chat opens in now: the thread's
    /// own, unless this machine doesn't allow it, else the default.
    fn opening_permission(&self, chat_id: i64, catalog: &Catalog) -> Option<String> {
        self.thread_settings
            .get(&chat_id)
            .and_then(|settings| settings.permission_mode.clone())
            .filter(|mode| !settings::permission_forbidden(catalog, mode))
            .or_else(|| self.permission_default(catalog))
    }

    /// A bound thread's model and reasoning, as its composer chain set them.
    /// Absent means the agent's own; a chain that never had either says
    /// nothing about the thread.
    async fn bound_settings(
        &mut self,
        chat_id: i64,
        model: Option<String>,
        effort: Option<String>,
    ) {
        let model = picked_model(self.config.vocabulary, model);
        let seen = (model.clone(), effort.clone());
        if self.bound_configs.get(&chat_id) == Some(&seen) {
            return;
        }
        let untouched = seen == (None, None);
        if self.bound_configs.insert(chat_id, seen).is_none() && untouched {
            self.save_thread(chat_id);
            return;
        }
        let current = self
            .thread_settings
            .get(&chat_id)
            .cloned()
            .unwrap_or_default();
        // Empty takes back what was picked before.
        let or_own = |picked: Option<String>, before: &Option<String>| {
            picked.or_else(|| before.as_ref().map(|_| String::new()))
        };
        let change = SettingsChange {
            model: or_own(model, &current.model),
            effort: or_own(effort, &current.effort),
            ..SettingsChange::default()
        };
        let mut next = current.clone();
        settings::merge(&mut next, &change);
        if next == current {
            self.save_thread(chat_id);
            return;
        }
        self.thread_settings.insert(chat_id, next);
        self.save_thread(chat_id);
        if self.works.contains_key(&chat_id) {
            let _ = self
                .ask(chat_id, |reply| Command::Session {
                    op: SessionOp::Settings(change),
                    reply,
                })
                .await;
        }
    }

    /// The harness's pickers, kept for a minute. Listing can start a harness
    /// process and wait on it for a long time, so an old listing is answered
    /// at once and refreshed in the background; with none yet, the one in
    /// flight is waited for at most [`CATALOG_WAIT`].
    async fn catalog(&mut self) -> Catalog {
        let scope = CatalogScope {
            folder: Some(self.config.folder.clone()),
            session: None,
        };
        if let Some((at, catalog)) = &self.catalog {
            let catalog = catalog.clone();
            if at.elapsed() >= CATALOG_TTL {
                self.request_catalog(CatalogKey::Installation, scope);
            }
            return catalog;
        }
        let listing = self.request_catalog(CatalogKey::Installation, scope);
        self.wait_for_catalog(listing, CATALOG_WAIT).await;
        self.cached_catalog()
    }

    /// The installation listing as it is, asking for a newer one when it is
    /// old; never waits.
    fn cached_catalog(&mut self) -> Catalog {
        let fresh = matches!(&self.catalog, Some((at, _)) if at.elapsed() < CATALOG_TTL);
        if !fresh {
            self.request_catalog(
                CatalogKey::Installation,
                CatalogScope {
                    folder: Some(self.config.folder.clone()),
                    session: None,
                },
            );
        }
        self.catalog
            .as_ref()
            .map(|(_, catalog)| catalog.clone())
            .unwrap_or_default()
    }

    /// ACP commands and settings can depend on the thread's project. Do not
    /// reuse the installation-wide commands for a different folder: until the
    /// thread's own listing arrives, it gets the installation's pickers alone.
    async fn catalog_for_chat(&mut self, chat_id: i64) -> Catalog {
        if !matches!(
            self.config.vocabulary,
            Vocabulary::OpenCode
                | Vocabulary::Amp
                | Vocabulary::Antigravity
                | Vocabulary::Pi
                | Vocabulary::Grok
        ) {
            return self.catalog().await;
        }
        let folder = self.thread_folder(chat_id);
        let session = self
            .works
            .get(&chat_id)
            .and_then(WorkHandle::catalog_session);
        let key = CatalogKey::Chat {
            folder: folder.clone(),
            session: session.as_ref().map(|session| session.as_str().to_owned()),
        };
        let scope = CatalogScope {
            folder: Some(folder),
            session,
        };
        if let Some((at, catalog)) = self.chat_catalogs.get(&key) {
            let catalog = catalog.clone();
            if at.elapsed() >= CATALOG_TTL {
                self.request_catalog(key, scope);
            }
            return catalog;
        }
        let listing = self.request_catalog(key.clone(), scope);
        self.wait_for_catalog(listing, CATALOG_WAIT).await;
        if let Some((_, catalog)) = self.chat_catalogs.get(&key) {
            return catalog.clone();
        }
        let mut catalog = self.catalog().await;
        catalog.commands.clear();
        catalog.agents.clear();
        catalog.skills.clear();
        catalog
    }

    /// Lists in the background, once per key at a time, and not again
    /// until a failure's backoff has passed. Returns the listing in flight.
    fn request_catalog(&mut self, key: CatalogKey, scope: CatalogScope) -> Option<PendingCatalog> {
        if let Some(pending) = self.catalog_refreshing.get(&key) {
            return Some(pending.clone());
        }
        if let Some((at, retry)) = self.catalog_failures.get(&key)
            && at.elapsed() < *retry
        {
            return None;
        }
        self.catalog_generation += 1;
        let generation = self.catalog_generation;
        let harness = self.agent.harness.clone();
        let listing = async move {
            let started = Instant::now();
            let result = harness
                .catalog(scope)
                .await
                .map_err(|error| error.to_string());
            note_slow("catalog", started);
            result
        }
        .boxed()
        .shared();
        let pending = PendingCatalog {
            key: key.clone(),
            generation,
            listing: listing.clone(),
        };
        self.catalog_refreshing.insert(key.clone(), pending.clone());
        // Driven to the end even when no one waits, then handed to the loop.
        let tx = self.catalog_tx.clone();
        tokio::spawn(async move {
            let result = listing.await;
            let _ = tx.send(CatalogRefresh {
                key,
                generation,
                result,
            });
        });
        Some(pending)
    }

    /// Waits a bounded time for a listing in flight and keeps it if it came.
    async fn wait_for_catalog(&mut self, pending: Option<PendingCatalog>, limit: Duration) {
        let Some(pending) = pending else {
            return;
        };
        match tokio::time::timeout(limit, pending.listing).await {
            Ok(result) => {
                self.apply_catalog(CatalogRefresh {
                    key: pending.key,
                    generation: pending.generation,
                    result,
                });
            }
            Err(_) => log::warn!(
                target: "inline::bridge::v2",
                "slow step=catalog_wait ms={} (answered without a listing)",
                limit.as_millis()
            ),
        }
    }

    /// Keeps a finished listing, or backs off after a failure. A new
    /// installation listing is marked for publishing to the apps. A result
    /// already kept by a waiter, or overtaken by a newer request, is ignored.
    fn apply_catalog(&mut self, refresh: CatalogRefresh) {
        let CatalogRefresh {
            key,
            generation,
            result,
        } = refresh;
        if self
            .catalog_refreshing
            .get(&key)
            .is_none_or(|pending| pending.generation != generation)
        {
            return;
        }
        self.catalog_refreshing.remove(&key);
        let now = tokio::time::Instant::now();
        match result {
            Ok(catalog) => {
                self.catalog_failures.remove(&key);
                self.agent.record_limits(&catalog.usage);
                match key {
                    CatalogKey::Installation => {
                        self.learn_folders(&catalog);
                        self.catalog = Some((now, catalog));
                        // Published from the loop, not from the handler that
                        // happened to wait for it.
                        self.publish_pending = true;
                    }
                    CatalogKey::Chat { .. } => {
                        // Threads come and go; old listings would only be refreshed.
                        self.chat_catalogs
                            .retain(|_, (at, _)| at.elapsed() < CAPABILITIES_REFRESH);
                        self.chat_catalogs.insert(key, (now, catalog));
                    }
                }
            }
            Err(error) => {
                let retry = self
                    .catalog_failures
                    .get(&key)
                    .map_or(CATALOG_RETRY, |(_, retry)| {
                        retry.saturating_mul(2).min(MAX_CATALOG_RETRY)
                    });
                let first = !self.catalog_failures.contains_key(&key);
                self.catalog_failures
                    .retain(|_, (at, retry)| at.elapsed() < retry.saturating_mul(4));
                self.catalog_failures.insert(key, (now, retry));
                // Once per failing streak; the retries are quiet.
                if first {
                    log::warn!(target: "inline::bridge::v2", "catalog unavailable: {error}");
                } else {
                    log::debug!(target: "inline::bridge::v2", "catalog still unavailable: {error}");
                }
            }
        }
    }

    /// The first listing, waited for briefly before messages are taken so
    /// the apps and the first thread see the harness's pickers. A slower one
    /// is published when it arrives.
    async fn first_catalog(&mut self) {
        let listing = self.request_catalog(
            CatalogKey::Installation,
            CatalogScope {
                folder: Some(self.config.folder.clone()),
                session: None,
            },
        );
        self.wait_for_catalog(listing, FIRST_CATALOG_WAIT).await;
        // Published beside the loop, with the first heartbeat.
        self.publish_pending = self.catalog.is_some();
    }

    /// The installed skill `/name` means in this thread, if any. Inline's
    /// commands win, as they do over the harness's.
    async fn skill_for_command(&mut self, chat_id: i64, name: &str) -> Option<Skill> {
        if INLINE_COMMANDS.contains(&name) {
            return None;
        }
        let catalog = self.skills.as_ref()?.catalog.clone();
        let folder = self.thread_folder(chat_id);
        let cached = self
            .listed_skills
            .get(&folder)
            .filter(|(at, _)| at.elapsed() < CATALOG_TTL)
            .map(|(_, skills)| skills.clone());
        let skills = match cached {
            Some(skills) => skills,
            None => {
                // A failed read isn't cached, so the next command tries again.
                let skills = catalog.list(&folder).await?;
                self.listed_skills
                    .insert(folder, (tokio::time::Instant::now(), skills.clone()));
                skills
            }
        };
        skills.into_iter().find(|skill| skill.answers_to(name))
    }

    /// The thread's or mentioned Skilled Agent this message runs as (`Ok(None)`: this bot's
    /// default), applied with [`Self::as_skilled_agent`]. `Err` when it
    /// cannot run; the sender was told.
    async fn agent_profile(
        &self,
        message: &MessageRecord,
        chat_id: i64,
    ) -> Result<Option<i64>, ()> {
        let Some((resolver, store)) = &self.agent_profiles else {
            return Ok(None);
        };
        let bot_user_id = self.config.bot_user_id;
        let thread_agent = store
            .dialog(InlineId::new(chat_id))
            .await
            .ok()
            .flatten()
            .and_then(|dialog| dialog.agent_context)
            .filter(|context| context.bot_user_id.get() == bot_user_id)
            .and_then(|context| context.agent_id)
            .map(InlineId::get);
        let Some(agent_id) = thread_agent.or_else(|| mentioned_agent_id(message, bot_user_id))
        else {
            return Ok(None);
        };
        match resolver.resolve(agent_id).await {
            Some(agent) if agent.bot_user_id == bot_user_id => Ok(Some(agent_id)),
            Some(_) => {
                self.reply(
                    chat_id,
                    message.message_id.get(),
                    "The selected Skilled Agent does not belong to this provider.",
                )
                .await;
                Err(())
            }
            None => {
                self.reply(
                    chat_id,
                    message.message_id.get(),
                    "The selected Skilled Agent is unavailable, so I’m continuing with this bot’s default behavior.",
                )
                .await;
                Ok(None)
            }
        }
    }

    async fn forwards_command(&mut self, chat_id: i64, name: &str, grants: Grants) -> bool {
        if !harness_command_candidate(
            self.config.vocabulary,
            self.agent.harness.describe().manifest.as_ref(),
            name,
        ) || (INLINE_COMMANDS.contains(&name) && !grants.permits(Operation::Steer))
        {
            return false;
        }
        let knows = |catalog: &Catalog| catalog.commands.iter().any(|command| command.name == name);
        let catalog = self.catalog_for_chat(chat_id).await;
        // A thread whose own listing hasn't arrived yet forwards what the
        // installation knows, rather than refusing a real command.
        knows(&catalog) || (catalog.commands.is_empty() && knows(&self.catalog().await))
    }

    /// The folders threads pick from: the agent's own, the harness's in
    /// `catalog`, and the ones registered with the bridge.
    fn folders(&self, catalog: &Catalog) -> Option<Folders> {
        self.folder_source
            .as_ref()?
            .read(&self.config.folder, &catalog.folders)
            .map_err(
                |error| log::warn!(target: "inline::bridge::v2", "folders unavailable: {error}"),
            )
            .ok()
    }

    /// The works tell from these which repository a folder that is gone
    /// belonged to.
    fn learn_folders(&self, catalog: &Catalog) {
        let known = self.known_folders(self.folders(catalog).as_ref());
        *self
            .agent
            .known_folders
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = known;
    }

    fn known_folders(&self, folders: Option<&Folders>) -> Vec<PathBuf> {
        folders
            .map(Folders::paths)
            .unwrap_or_else(|| vec![self.config.folder.clone()])
    }

    /// Where this thread's work runs: its pick, else the agent's folder.
    fn thread_folder(&self, chat_id: i64) -> PathBuf {
        self.thread_settings
            .get(&chat_id)
            .and_then(|settings| settings.folder.clone())
            .unwrap_or_else(|| self.config.folder.clone())
    }

    /// Whether Inline knows a session for this thread's work, asked once
    /// per thread until a work runs here.
    async fn session_known(&mut self, chat_id: i64) -> Result<bool, String> {
        Ok(self.session_asked(chat_id).await?.0)
    }

    /// Whether the chat has a session, with Inline's answer if it was asked.
    async fn session_asked(
        &mut self,
        chat_id: i64,
    ) -> Result<(bool, Option<proto::GetAgentSessionResult>), String> {
        if let Some(known) = self.known_sessions.get(&chat_id) {
            return Ok((*known, None));
        }
        let (result, asked) = match self.looked_up.get(&chat_id) {
            Some(known) => (known.clone(), false),
            None => {
                let query = self.work_query(chat_id);
                (look_up(self.agent.owner.as_ref(), query).await, true)
            }
        };
        let result = result.map_err(|error| error.to_string())?;
        let answer = asked.then(|| result.clone());
        let known = result
            .connection
            .is_some_and(|connection| !connection.session_ref.is_empty())
            || self.v1_session(chat_id).is_some();
        self.known_sessions.insert(chat_id, known);
        Ok((known, answer))
    }

    /// A session works in this thread's folder, so it stays, unless the
    /// folder is gone.
    async fn folder_fixed(&mut self, chat_id: i64) -> bool {
        !missing_folder::is_gone(&self.thread_folder(chat_id)) && self.has_session(chat_id).await
    }

    async fn has_session(&mut self, chat_id: i64) -> bool {
        match self.works.get(&chat_id) {
            Some(work) if !work.task.is_finished() => *work.phase.borrow() != WorkPhase::None,
            _ => self.session_known(chat_id).await.unwrap_or(false),
        }
    }

    /// Sets the folder this thread's work opens its session in. A running
    /// work decides, since only it knows whether a session opened; a session
    /// keeps its folder, so the change is refused with how to work elsewhere,
    /// unless that folder is gone. `card` is the question this answers.
    async fn choose_folder(
        &mut self,
        chat_id: i64,
        folder: PathBuf,
        card: Option<i64>,
    ) -> Result<(), String> {
        if !folder.is_dir() {
            return Err(format!(
                "The folder {} is not available on this machine.",
                folder.display()
            ));
        }
        match self.works.get(&chat_id) {
            Some(work) if !work.task.is_finished() => {
                let stopped = || "This work stopped. Try again.".to_owned();
                let (reply, answer) = oneshot::channel();
                work.tx
                    .send(Command::Folder {
                        folder: folder.clone(),
                        card,
                        reply,
                    })
                    .await
                    .map_err(|_| stopped())?;
                tokio::time::timeout(WORK_ANSWER_TIMEOUT, answer)
                    .await
                    .map_err(|_| {
                        log::warn!(target: "inline::bridge::v2", "slow step=work_folder chat={chat_id}");
                        format!(
                            "{} is busy starting this thread; try the folder again in a moment.",
                            self.config.agent_name
                        )
                    })?
                    .map_err(|_| stopped())??;
            }
            // Whatever worked there goes on where it is told to.
            _ if missing_folder::is_gone(&self.thread_folder(chat_id)) => {}
            _ => {
                let known = self
                    .session_known(chat_id)
                    .await
                    .map_err(|error| format!("Couldn't check this thread's work: {error}"))?;
                if known {
                    return Err(settings::folder_fixed(&folder_label(
                        &self.thread_folder(chat_id),
                    )));
                }
            }
        }
        self.set_thread_folder(chat_id, folder);
        Ok(())
    }

    fn set_thread_folder(&mut self, chat_id: i64, folder: PathBuf) {
        let previous = self
            .thread_settings
            .entry(chat_id)
            .or_default()
            .folder
            .replace(folder.clone());
        self.save_thread(chat_id);
        if let Some(previous) = previous.filter(|previous| *previous != folder) {
            workspaces::forget(&previous);
        }
    }

    /// The folder a choice id stands for in this thread. No project is the
    /// thread's own folder in Documents/Inline, made now when it has none.
    fn chosen_folder(
        &self,
        chat_id: i64,
        id: &str,
        folders: Option<&Folders>,
    ) -> Result<PathBuf, String> {
        if id == NO_PROJECT_ID {
            let current = self.thread_folder(chat_id);
            return if workspaces::is_managed(&current) {
                std::fs::create_dir_all(&current)
                    .map(|()| current)
                    .map_err(|error| format!("Couldn't make the No project folder: {error}"))
            } else {
                workspaces::allocate(&self.config.agent_name, chat_id)
            };
        }
        folders
            .and_then(|folders| folders.folder(id).map(PathBuf::from))
            .ok_or_else(|| "That folder is not available on this machine.".to_owned())
    }

    /// A bound thread's project, as its composer chain set it, is the folder
    /// its work opens in. The apps offer the choice only until a session
    /// works there (they read Inline's record), so with no work here an
    /// unanswered lookup trusts the binding; a known session keeps its folder.
    async fn bound_project(&mut self, chat_id: i64, project: Option<String>) {
        let Some(project) = project else {
            return;
        };
        if self.bound_projects.get(&chat_id) == Some(&project) {
            return;
        }
        self.bound_projects.insert(chat_id, project.clone());
        if let Ok(mut projects) = self.agent.bound_projects.lock() {
            projects.insert(chat_id, project.clone());
        }
        let catalog = self.catalog().await;
        let folders = self.folders(&catalog);
        let folder = match self.chosen_folder(chat_id, &project, folders.as_ref()) {
            Ok(folder) => folder,
            Err(reason) => {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} project={project}: {reason}; the thread keeps its folder");
                return;
            }
        };
        let current = self.thread_folder(chat_id);
        if current == folder {
            return;
        }
        // A session whose folder is gone asks where to go on (`work`): the
        // project it is bound to is not an answer. So does one that Inline
        // could not be asked about.
        if missing_folder::is_gone(&current)
            && (self.has_session(chat_id).await || self.session_known(chat_id).await.is_err())
        {
            workspaces::forget(&folder);
            return;
        }
        let alive = self
            .works
            .get(&chat_id)
            .is_some_and(|work| !work.task.is_finished());
        let result = if alive || self.session_known(chat_id).await.is_ok() {
            self.choose_folder(chat_id, folder.clone(), None).await
        } else {
            self.set_thread_folder(chat_id, folder.clone());
            Ok(())
        };
        if let Err(reason) = result {
            workspaces::forget(&folder);
            log::info!(target: "inline::bridge::v2", "chat={chat_id} keeps its folder: {reason}");
        }
    }

    async fn settings_document(
        &mut self,
        chat_id: i64,
        catalog: &Catalog,
    ) -> BotChatSettingsDocument {
        let default = SettingsChange::default();
        let folder = self.thread_folder(chat_id);
        let label = folder_label(&folder);
        let folder_fixed = self.folder_fixed(chat_id).await;
        // A bound thread's folder is its composer chain's.
        let folders = if self.bound_configs.contains_key(&chat_id) {
            None
        } else {
            self.folders(catalog)
        };
        let options = folders.as_ref().map(Folders::options).unwrap_or_default();
        // Usage as the harness last reported it; none yet and the apps say so.
        let usage = self
            .agent
            .usage
            .lock()
            .map(|windows| windows.clone())
            .unwrap_or_default();
        let context = self
            .agent
            .context
            .lock()
            .ok()
            .and_then(|contexts| contexts.get(&chat_id).copied());
        let permission_default = self.permission_default(catalog);
        settings::document(&settings::DocumentFacts {
            catalog,
            settings: self.thread_settings.get(&chat_id).unwrap_or(&default),
            folder_label: &label,
            machine_label: &self.config.machine_label,
            folders: &options,
            folder_id: folders.as_ref().and_then(|folders| folders.id_of(&folder)),
            folder_fixed,
            can_compact: self.works.contains_key(&chat_id),
            compact_supported: native_operation_supported(
                self.config.vocabulary,
                self.agent.harness.describe().manifest.as_ref(),
                OpKind::Compact,
            ),
            usage: &usage,
            context,
            permission_default: permission_default.as_deref(),
        })
    }

    /// Agent Settings and the composer chain for one thread (spec §6):
    /// the owner or a CONFIGURE grantee reads and changes them.
    async fn chat_settings(
        &mut self,
        chat_id: i64,
        actor: i64,
        version: u32,
        invoked: Option<(&str, Option<&BotSettingsValue>, &str)>,
    ) -> BotChatSettingsResponse {
        if version != settings::SETTINGS_VERSION {
            return settings::problem(
                BotChatSettingsProblemCode::Unavailable,
                "This settings version is not supported. Update Inline and try again.",
                None,
            );
        }
        if !self
            .access
            .grants(actor)
            .await
            .permits(Operation::Configure)
        {
            return settings::problem(
                BotChatSettingsProblemCode::Unavailable,
                "Only the agent's owner, or someone they let configure it, can change these settings.",
                None,
            );
        }
        self.adopt_parent_settings(chat_id).await;
        let catalog = self.catalog_for_chat(chat_id).await;
        let current = self.settings_document(chat_id, &catalog).await;
        let Some((item_id, value, revision)) = invoked else {
            return BotChatSettingsResponse::Document(current);
        };
        if revision != current.revision {
            return settings::problem(
                BotChatSettingsProblemCode::Stale,
                "These settings changed. Here are the current ones.",
                Some(current),
            );
        }
        let op = match settings::invocation(item_id, value, &catalog) {
            Ok(settings::Invocation::Change(change)) => {
                settings::merge(self.thread_settings.entry(chat_id).or_default(), &change);
                self.save_thread(chat_id);
                self.remember_permission(chat_id, &change);
                SessionOp::Settings(change)
            }
            Ok(settings::Invocation::Folder(id)) => {
                let folders = self.folders(&catalog);
                let chosen = match self.chosen_folder(chat_id, &id, folders.as_ref()) {
                    Ok(folder) if folder == self.thread_folder(chat_id) => Ok(()),
                    Ok(folder) => {
                        let chosen = self.choose_folder(chat_id, folder.clone(), None).await;
                        if chosen.is_err() {
                            workspaces::forget(&folder);
                        }
                        chosen
                    }
                    Err(message) => Err(message),
                };
                let document = self.settings_document(chat_id, &catalog).await;
                return match chosen {
                    Ok(()) => BotChatSettingsResponse::Document(document),
                    Err(message) => settings::problem(
                        BotChatSettingsProblemCode::InvalidValue,
                        &message,
                        Some(document),
                    ),
                };
            }
            Ok(settings::Invocation::Compact) => SessionOp::Compact,
            Err(message) => {
                return settings::problem(
                    BotChatSettingsProblemCode::InvalidValue,
                    message,
                    Some(current),
                );
            }
        };
        if self.works.contains_key(&chat_id) {
            let _ = self
                .ask(chat_id, |reply| Command::Session { op, reply })
                .await;
        }
        BotChatSettingsResponse::Document(self.settings_document(chat_id, &catalog).await)
    }

    #[cfg(test)]
    pub(crate) fn spare(&self) -> Arc<super::spare::Spare> {
        self.agent.spare.clone()
    }

    /// The owner's app asked for this agent's settings. If they are writing
    /// to it, in a chat where it has no session yet or for a new thread, it
    /// starts now instead of with their message. Nothing is kept for the
    /// chat: what its work opens with is decided when that message comes.
    async fn start_ahead(&mut self, chat_id: i64, draft: Option<&BotDraft>) {
        // Signed out, what starts now is of no use once the owner signed in.
        if !self.agent.harness.opens_ahead()
            || super::sign_in::SignIn::open_card(&self.agent).is_some()
        {
            return;
        }
        let new_thread = draft.and_then(|draft| draft.new_thread.as_ref());
        if new_thread.is_none() && !self.may_start_ahead(chat_id, draft.is_some()).await {
            return;
        }
        // The settings just waited for this listing. Nobody waits again here.
        let Some((_, catalog)) = self.catalog.clone() else {
            return;
        };
        // A new thread is asked about in the agent's DM, and has no ID yet.
        let chat_id = new_thread.map_or(chat_id, |_| 0);
        let (folder, mut picked) = match new_thread {
            Some(context) => match self.new_thread_opens(context, &catalog) {
                Some(opens) => opens,
                None => return,
            },
            None => (
                self.thread_folder(chat_id),
                self.thread_settings
                    .get(&chat_id)
                    .cloned()
                    .unwrap_or_default(),
            ),
        };
        if missing_folder::is_gone(&folder) {
            return;
        }
        if workspaces::is_managed(&folder) {
            let _ = std::fs::create_dir_all(&folder);
        }
        picked.permission_mode = self.opening_permission(chat_id, &catalog);
        // The message's work fills in the other half the same way.
        if settings::is_half(&picked)
            && self.agent.harness.settings_go_together()
            && let Some(named) = settings::named(&picked, &catalog.models)
        {
            picked = named;
        }
        let spec = self.agent.open_spec(
            chat_id,
            OpenMode::Start,
            folder,
            settings::effective(&picked),
            self.effective_mode(None),
        );
        self.agent.spare.prepare(self.agent.harness.clone(), spec);
        self.ahead_in = Some(chat_id);
    }

    /// The owner changed this agent's settings in a chat. If it waits for
    /// their message there, it starts again with the change.
    async fn start_ahead_again(&mut self, chat_id: i64) {
        let waits = self.ahead_in == Some(chat_id) && self.agent.spare.is_waiting();
        let draft = waits.then_some(BotDraft { new_thread: None });
        self.start_ahead(chat_id, draft.as_ref()).await;
    }

    async fn may_start_ahead(&mut self, chat_id: i64, writing: bool) -> bool {
        chat_id != self.config.dm_chat_id
            && !self.works.contains_key(&chat_id)
            // The settings just asked Inline; no answer isn't asked again.
            && self.known_sessions.get(&chat_id) == Some(&false)
            && matches!(self.agent.ledger.import_of(chat_id), Ok(None))
            && self.v1_session(chat_id).is_none()
            // What is written here answers the work that asked.
            && self.work_that_asked_in(chat_id, None).is_none()
            && self.is_picked(chat_id, writing).await
    }

    /// What a new thread made with `context` opens in and with, as
    /// [`Self::bound_project`] and [`Self::bound_settings`] give it. None for
    /// No project, whose folder is named after the thread.
    fn new_thread_opens(
        &self,
        context: &AgentThreadContext,
        catalog: &Catalog,
    ) -> Option<(PathBuf, SettingsChange)> {
        let configuration = context.configuration.as_ref();
        let folder = match configuration.and_then(|it| it.project_id.as_deref()) {
            Some(NO_PROJECT_ID) => return None,
            Some(id) => self
                .folders(catalog)
                .and_then(|folders| folders.folder(id).map(PathBuf::from)),
            None => None,
        };
        let model = configuration.and_then(|it| it.model_id.clone());
        let mut picked = SettingsChange::default();
        let change = SettingsChange {
            model: picked_model(self.config.vocabulary, model),
            effort: configuration.and_then(|it| it.reasoning_effort_id.clone()),
            ..SettingsChange::default()
        };
        settings::merge(&mut picked, &change);
        Some((folder.unwrap_or_else(|| self.config.folder.clone()), picked))
    }

    /// Whether the owner, whose app just asked for this agent's settings
    /// here, picked it. Newer apps say that they are writing to it. Older
    /// ones leave it to guess: it is picked for the whole thread, or this is
    /// an @ in a chat it can't read. Opening a chat asks only the agents in it
    /// or in a chat above it, so that is nearly always an @.
    async fn is_picked(&mut self, chat_id: i64, writing: bool) -> bool {
        match self.is_own_thread(chat_id).await {
            Ok(_) if writing => true,
            Ok(true) => self.bound_configs.contains_key(&chat_id),
            // Nothing is learned about a chat this agent may not read.
            Ok(false) => !self.own_threads.contains_key(&chat_id),
            Err(_) => false,
        }
    }

    async fn answer_settings(&self, request_id: u64, response: BotChatSettingsResponse) {
        if let Err(error) = self
            .agent
            .bot
            .answer_bot_chat_settings(AnswerBotChatSettingsRequest {
                request_id,
                response,
            })
            .await
        {
            // The code (and the server's reason, which names the rule a
            // document broke) lead, so the error report groups by them.
            let error = api::ApiError::from(error);
            let code = error.log_code();
            log::warn!(target: "inline::bridge::v2", "settings answer failed {code}: {error}");
        }
    }

    /// A slash command other than the controls and `/queue`. The harness's
    /// own meanings win (spec §2); anything else is said to be unavailable,
    /// never sent as a prompt (§4.1).
    async fn command(
        &mut self,
        chat_id: i64,
        actor: i64,
        grants: Grants,
        name: &str,
        arguments: &str,
        mentions: &[i64],
    ) -> String {
        let item = match name {
            "model" => Some(settings::ITEM_MODEL),
            "reasoning" => Some(settings::ITEM_REASONING),
            "permissions" => Some(settings::ITEM_PERMISSIONS),
            _ => None,
        };
        if let Some(item) = item {
            if !grants.permits(Operation::Configure) {
                return "Only the agent's owner, or someone they let configure it, can change that."
                    .to_owned();
            }
            let catalog = self.catalog_for_chat(chat_id).await;
            let argument = arguments.trim();
            if argument.is_empty() {
                return settings::describe(
                    item,
                    &catalog,
                    self.thread_settings
                        .get(&chat_id)
                        .unwrap_or(&SettingsChange::default()),
                );
            }
            // Some agents have a permission mode called "default".
            let mut modes = catalog.permission_modes.iter();
            let mode = modes.find(|mode| {
                item == settings::ITEM_PERMISSIONS && mode.value.eq_ignore_ascii_case(argument)
            });
            let value = mode.map_or_else(
                || settings::command_value(argument),
                |mode| mode.value.as_str(),
            );
            let value = BotSettingsValue::String(value.to_owned());
            return match settings::invocation(item, Some(&value), &catalog) {
                Ok(settings::Invocation::Change(mut change)) => {
                    self.remember_permission(chat_id, &change);
                    // The default goes by name, as a new thread keeps it: an
                    // open session has nothing to go back to.
                    if change.permission_mode.as_deref() == Some("") {
                        let mode = self.permission_default(&catalog);
                        change.permission_mode = mode.or(change.permission_mode);
                    }
                    settings::merge(self.thread_settings.entry(chat_id).or_default(), &change);
                    self.save_thread(chat_id);
                    if self.works.contains_key(&chat_id) {
                        self.ask(chat_id, |reply| Command::Session {
                            op: SessionOp::Settings(change),
                            reply,
                        })
                        .await
                        .unwrap_or_else(|| "Set for this thread.".to_owned())
                    } else {
                        "Set for this thread, from the next message.".to_owned()
                    }
                }
                Ok(settings::Invocation::Compact | settings::Invocation::Folder(_)) => {
                    "Use /compact.".to_owned()
                }
                Err(message) => message.to_owned(),
            };
        }
        match name {
            "compact" | "clear" => {
                if !grants.permits(Operation::Steer) {
                    return NO_ACCESS.to_owned();
                }
                let kind = if name == "compact" {
                    OpKind::Compact
                } else {
                    OpKind::Clear
                };
                if !native_operation_supported(
                    self.config.vocabulary,
                    self.agent.harness.describe().manifest.as_ref(),
                    kind,
                ) {
                    return format!(
                        "{} cannot {name} this session. You can keep chatting here, or use /new for a fresh thread.",
                        self.config.agent_name
                    );
                }
                if !self.works.contains_key(&chat_id) {
                    if name == "compact" || self.config.vocabulary != Vocabulary::Claude {
                        return "Nothing is open in this thread yet.".to_owned();
                    }
                    // The session opens with the next message, empty then.
                    return match self.agent.ledger.clear_thread(chat_id) {
                        Ok(()) => super::work::CLEARED.to_owned(),
                        Err(error) => format!("Could not clear: {error}"),
                    };
                }
                let op = if name == "compact" {
                    SessionOp::Compact
                } else {
                    SessionOp::Clear
                };
                self.ask(chat_id, |reply| Command::Session { op, reply })
                    .await
                    .unwrap_or_else(|| "Done.".to_owned())
            }
            "terminal" if self.config.acp => {
                format!(
                    "Terminal handoff is not available for {}. Use /release to close this session, or keep chatting here.",
                    self.config.agent_name
                )
            }
            "status" => self.status(chat_id, actor).await,
            "help" => {
                let mut help = help_text(
                    &self.config.agent_name,
                    self.config.vocabulary,
                    self.config.acp,
                );
                if matches!(
                    self.config.vocabulary,
                    Vocabulary::OpenCode
                        | Vocabulary::Amp
                        | Vocabulary::Antigravity
                        | Vocabulary::Pi
                        | Vocabulary::Grok
                ) {
                    let catalog = self.catalog_for_chat(chat_id).await;
                    let info = self.agent.harness.describe();
                    let commands: Vec<_> = catalog
                        .commands
                        .iter()
                        .filter(|command| {
                            harness_command_candidate(
                                self.config.vocabulary,
                                info.manifest.as_ref(),
                                &command.name,
                            )
                        })
                        .take(24)
                        .collect();
                    if !commands.is_empty() {
                        help.push_str("\n\nProvider commands for this thread:");
                        for command in commands {
                            let name: String = command.name.chars().take(64).collect();
                            help.push_str(&format!("\n/{name}"));
                            let description: String = command
                                .description
                                .lines()
                                .next()
                                .unwrap_or_default()
                                .chars()
                                .take(120)
                                .collect();
                            if !description.is_empty() {
                                help.push_str(&format!(" · {description}"));
                            }
                        }
                    }
                }
                help
            }
            "plan" | "review" | "undo" => {
                if !grants.permits(Operation::Steer) {
                    return NO_ACCESS.to_owned();
                }
                let op = match (name, self.config.vocabulary) {
                    ("plan", Vocabulary::Codex) => SessionOp::Mode(
                        if arguments.trim().eq_ignore_ascii_case("off") {
                            "default"
                        } else {
                            "plan"
                        }
                        .to_owned(),
                    ),
                    ("plan", Vocabulary::Claude)
                        if arguments.trim().eq_ignore_ascii_case("off") =>
                    {
                        return "Approve or reject the plan to leave plan mode, or pick a mode with /permissions."
                            .to_owned();
                    }
                    ("plan", Vocabulary::Claude) => SessionOp::Mode("plan".to_owned()),
                    ("review", Vocabulary::Codex) => SessionOp::Review(
                        Some(arguments.trim().to_owned()).filter(|branch| !branch.is_empty()),
                    ),
                    ("undo", Vocabulary::Claude) => SessionOp::Undo,
                    // OpenCode's plan agent is a mode; build is its default.
                    ("plan", Vocabulary::OpenCode) if !self.config.acp => SessionOp::Mode(
                        if arguments.trim().eq_ignore_ascii_case("off") {
                            "build"
                        } else {
                            "plan"
                        }
                        .to_owned(),
                    ),
                    ("undo", Vocabulary::OpenCode) if !self.config.acp => SessionOp::Undo,
                    (other, _) => {
                        return format!(
                            "/{other} isn't available with {}. Send /help for what is.",
                            self.config.agent_name
                        );
                    }
                };
                if !self.works.contains_key(&chat_id) {
                    // The turn before a restart can still be undone.
                    let undoes = matches!(op, SessionOp::Undo)
                        && !self.moved.contains_key(&chat_id)
                        && match self.config.vocabulary {
                            // Opening it says why Inline can't tell.
                            Vocabulary::OpenCode => {
                                self.session_known(chat_id).await.unwrap_or(true)
                            }
                            _ => matches!(self.agent.ledger.undo_point(chat_id), Ok(Some(_))),
                        };
                    if !undoes {
                        return "Nothing is open in this thread yet. Send a message first."
                            .to_owned();
                    }
                    if let Err(error) = self.ensure_work(chat_id, None).await {
                        return format!("Could not open this thread: {error}");
                    }
                }
                if matches!(op, SessionOp::Mode(_)) {
                    self.end_thread_yes(chat_id);
                }
                self.ask(chat_id, |reply| Command::Session { op, reply })
                    .await
                    .unwrap_or_else(|| "Done.".to_owned())
            }
            "follow" | "unfollow" => {
                if !grants.permits(Operation::StartWork) {
                    return NO_ACCESS.to_owned();
                }
                if chat_id == self.config.dm_chat_id {
                    return "This is our DM; I always answer here.".to_owned();
                }
                let follow = name == "follow";
                match self.set_following(chat_id, follow).await {
                    Ok(()) if follow => "Following this thread.".to_owned(),
                    Ok(()) => "Unfollowed. I'll answer mentions and replies here.".to_owned(),
                    Err(error) => format!("Could not change that: {error}"),
                }
            }
            "allowlist" | "share" => self.allowlist(actor, arguments, mentions).await,
            "unshare" => {
                self.allowlist(actor, &format!("remove {arguments}"), mentions)
                    .await
            }
            "pause" => PAUSE_IS_GONE.to_owned(),
            "resume" => RESUME_IS_GONE.to_owned(),
            other => format!(
                "/{other} isn't available with {}. Send /help for what is.",
                self.config.agent_name
            ),
        }
    }

    /// `/allowlist`: the owner lists, adds or removes the people who may use
    /// and steer this agent. Inline holds the list; the bridge rechecks it on
    /// every message.
    async fn allowlist(&mut self, actor: i64, arguments: &str, mentions: &[i64]) -> String {
        if actor != self.config.owner_user_id {
            return "Only the agent's owner can change who may use it.".to_owned();
        }
        let remove = arguments
            .split_whitespace()
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case("remove"));
        if mentions.is_empty() {
            return match api::list_grants(&self.agent.bot).await {
                Ok(result) if result.grants.is_empty() => {
                    "Only you can use me. Add someone with /share @name.".to_owned()
                }
                Ok(result) => {
                    let mut names = Vec::new();
                    for grant in result.grants {
                        names.push(self.agent.names.of(grant.user_id).await);
                    }
                    format!(
                        "People who can use me: {}. Remove someone with /unshare @name.",
                        names.join(", ")
                    )
                }
                Err(error) => format!("Could not read the list: {error}"),
            };
        }
        let mut done = Vec::new();
        for &user in mentions
            .iter()
            .filter(|&&user| user != self.config.bot_user_id)
        {
            let result = if remove {
                api::delete_grant(&self.agent.bot, user).await
            } else {
                api::grant_use(&self.agent.bot, user).await
            };
            if let Err(error) = result {
                return format!("Could not change the list: {error}");
            }
            done.push(self.agent.names.of(user).await);
        }
        self.access.changed().await;
        match (remove, done.is_empty()) {
            (_, true) => "Mention the people to add or remove.".to_owned(),
            (false, false) => format!("{} can now use me.", done.join(", ")),
            (true, false) => format!("{} can no longer use me.", done.join(", ")),
        }
    }

    async fn status(&mut self, chat_id: i64, _actor: i64) -> String {
        let phase = self.works.get(&chat_id).map(|work| *work.phase.borrow());
        let state = match phase {
            None | Some(WorkPhase::None) => "Nothing has run in this thread yet.",
            Some(WorkPhase::Idle) => "Idle.",
            Some(WorkPhase::Running) => "Working.",
        };
        let catalog = self.catalog_for_chat(chat_id).await;
        let settings = self
            .thread_settings
            .get(&chat_id)
            .cloned()
            .unwrap_or_default();
        let info = self.agent.harness.describe();
        let mcp_servers = self.unavailable_mcp_servers(chat_id).await;
        format!(
            "{} on {}: {state}\nModel: {}. Reasoning: {}. Permissions: {}.\nFolder: {}. {} {}.{}{}",
            self.config.agent_name,
            self.config.machine_label,
            settings::shown(&settings.model),
            settings::shown(&settings.effort),
            settings::shown(&settings.permission_mode),
            folder_label(&self.thread_folder(chat_id)),
            match self.config.vocabulary {
                Vocabulary::Codex => "Codex",
                Vocabulary::Claude => "Claude Code",
                Vocabulary::OpenCode => "OpenCode",
                Vocabulary::Amp => "Amp",
                Vocabulary::Antigravity => "Antigravity",
                Vocabulary::Pi => "Pi",
                Vocabulary::Grok => "Grok Build",
            },
            info.executable
                .version
                .as_deref()
                .unwrap_or("(version unknown)"),
            if catalog.models.is_empty() {
                ""
            } else {
                " Models: /model."
            },
            mcp_server_lines(
                self.config.vocabulary,
                &self.config.machine_label,
                &mcp_servers
            )
        )
    }

    /// The MCP servers the thread's open session works without.
    async fn unavailable_mcp_servers(&self, chat_id: i64) -> Vec<UnavailableMcpServer> {
        let Some(work) = self.works.get(&chat_id) else {
            return Vec::new();
        };
        let (reply, answer) = oneshot::channel();
        if work.tx.send(Command::McpServers(reply)).await.is_err() {
            return Vec::new();
        }
        // A session still opening has nothing to say yet.
        match tokio::time::timeout(MCP_SERVERS_TIMEOUT, answer).await {
            Ok(Ok(servers)) => servers,
            _ => Vec::new(),
        }
    }

    /// A work moved into a subthread: it is that chat's work from now on.
    fn moved_work(&mut self, from: i64, to: i64) {
        // The DM's next session knows nothing of the tasks this one started.
        self.agent.ledger.await_no_tasks(from);
        if let Err(error) = self.agent.ledger.move_thread(from, to) {
            log::warn!(target: "inline::bridge::v2", "cannot persist moved work: {error}");
        }
        if let Some(settings) = self.thread_settings.get(&from).cloned() {
            self.thread_settings.insert(to, settings);
        }
        if let Some(bound) = self.bound_configs.get(&from).cloned() {
            self.bound_configs.insert(to, bound);
        }
        self.known_sessions.remove(&from);
        self.known_sessions.remove(&to);
        self.own_threads.insert(to, true);
        if let Some(work) = self.works.remove(&from) {
            self.works.insert(to, work);
        }
        for destination in self.moved.values_mut() {
            if *destination == from {
                *destination = to;
            }
        }
        if let Some(status) = self.unshown_tasks.remove(&from) {
            self.unshown_tasks.insert(to, status);
        }
        self.moved.insert(from, to);
    }

    /// Asks a work actor and waits for its toast. Only for what the loop goes
    /// on with; what is just told to people goes through [`Self::tell`].
    async fn ask(
        &self,
        chat_id: i64,
        command: impl FnOnce(oneshot::Sender<Option<String>>) -> Command,
    ) -> Option<String> {
        let answer = self.put(chat_id, command).await;
        work_answer(chat_id, &self.config.agent_name, answer).await
    }

    /// Queues a command with its work, in order with the chat's messages.
    /// Cards left in a chat the work moved out of still reach it.
    async fn put(
        &self,
        chat_id: i64,
        command: impl FnOnce(oneshot::Sender<Option<String>>) -> Command,
    ) -> WorkAnswer {
        let work = self.works.get(&chat_id).or_else(|| {
            self.moved
                .get(&chat_id)
                .and_then(|destination| self.works.get(destination))
        });
        let Some(work) = work else {
            return Err("This request is no longer pending.".to_owned());
        };
        let (reply, answer) = oneshot::channel();
        if work.tx.send(command(reply)).await.is_err() {
            return Err("This work stopped. Mention the agent to start it again.".to_owned());
        }
        Ok(answer)
    }

    /// Tells people what came of a queued command, beside the loop: the work
    /// can wait on its agent or on Inline, and other chats go on meanwhile.
    fn tell<F>(
        &mut self,
        chat_id: i64,
        answer: WorkAnswer,
        tell: impl FnOnce(Arc<Agent>, Option<String>) -> F + Send + 'static,
    ) where
        F: Future<Output = ()> + Send + 'static,
    {
        let agent = self.agent.clone();
        // An update waits until they were told.
        let lease = crate::bridge::update_activity::global().enter();
        while self.answers.try_join_next().is_some() {}
        self.answers.spawn(async move {
            let _lease = lease;
            let toast = work_answer(chat_id, &agent.agent_name, answer).await;
            tell(agent, toast).await;
        });
    }

    /// As [`Self::tell`], to whoever pressed a button.
    fn tell_presser(&mut self, chat_id: i64, interaction_id: InlineId, answer: WorkAnswer) {
        self.tell(chat_id, answer, move |agent, toast| async move {
            answer_action(&agent, interaction_id, toast).await;
        });
    }

    async fn answer(&self, interaction_id: InlineId, toast: Option<String>) {
        answer_action(&self.agent, interaction_id, toast).await;
    }

    /// Whether the reply is settled: posted, or refused for good.
    async fn reply(&self, chat_id: i64, message_id: i64, text: &str) -> bool {
        reply_as(&self.agent, chat_id, message_id, text).await
    }

    async fn participation_of(
        &mut self,
        chat_id: i64,
    ) -> Result<Option<proto::AgentParticipation>, Box<dyn std::error::Error + Send + Sync>> {
        if let Some((cached, false)) = self.participation.get(&chat_id) {
            return Ok(cached.clone());
        }
        let all = match api::participations(&self.agent.bot, chat_id).await {
            Ok(all) => all,
            Err(error) => {
                return match self.participation.get(&chat_id) {
                    Some((last, _)) => Ok(last.clone()),
                    None if error.is_permanent() => Err(error.into()),
                    None => Err(Unknown(Question::Participation, error).into()),
                };
            }
        };
        let participation = all
            .into_iter()
            .find(|participation| participation.bot_user_id == self.config.bot_user_id);
        self.participation
            .insert(chat_id, (participation.clone(), false));
        Ok(participation)
    }

    fn effective_mode(&self, participation: Option<&proto::AgentParticipation>) -> OutputMode {
        participation
            .and_then(|participation| participation.output_mode)
            .filter(|mode| *mode != proto::AgentOutputMode::Unspecified as i32)
            .map(output_mode)
            .unwrap_or(self.default_output_mode)
    }

    async fn refresh_mode(&mut self, chat_id: i64) {
        if !self.works.contains_key(&chat_id) {
            return;
        }
        let Ok(participation) = self.participation_of(chat_id).await else {
            return;
        };
        let mode = self.effective_mode(participation.as_ref());
        if let Some(work) = self.works.get(&chat_id) {
            let _ = work.tx.send(Command::SetMode(mode)).await;
        }
    }

    async fn on_message(
        &mut self,
        message: &MessageRecord,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        self.intake(message, None).await.map(drop)
    }

    /// A viewer's `inline.action` call from a widget in this agent's message:
    /// input from them as if they had replied to that message with
    /// `text`, under the same access and addressing rules. The toast for
    /// the viewer: none when it reached the agent.
    async fn on_widget_call(
        &mut self,
        call: impl Into<WidgetCall>,
        chat_id: i64,
        message_id: i64,
        actor: i64,
        text: &str,
    ) -> Option<String> {
        let message = MessageRecord {
            chat_id: InlineId::new(chat_id),
            message_id: InlineId::new(message_id),
            sender_id: InlineId::new(actor),
            timestamp: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |elapsed| elapsed.as_secs() as i64)
                .max(self.config.accept_messages_after),
            is_outgoing: false,
            content: inline_client::MessageContent::Text {
                text: text.to_owned(),
            },
            reply_to_message_id: Some(InlineId::new(message_id)),
            metadata: Default::default(),
            transaction: None,
        };
        match self.intake(&message, Some(call.into())).await {
            Ok(Some(IntakeDecision::Act { .. })) => None,
            Ok(decision) => Some(widget_call_refusal(decision).to_owned()),
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} widget call failed: {error}");
                Some("The agent couldn't take this. Try again.".to_owned())
            }
        }
    }

    /// One message's intake, and the decision it got (`None` when it was
    /// never weighed: a replay, the agent's own, a service row). With
    /// `widget_call` the message stands in for a widget call: it is acted on
    /// or refused, never kept as context.
    async fn intake(
        &mut self,
        message: &MessageRecord,
        widget_call: Option<WidgetCall>,
    ) -> Result<Option<IntakeDecision>, Box<dyn std::error::Error + Send + Sync>> {
        self.read_chat = None;
        // Message updates and reconnect catch-up can redeliver old input.
        // v2 has its own ledger, but work already accepted by v1 must never
        // run again after enabling v2. Read its receipt without changing it.
        if let Some(store) = &self.legacy_store
            && store.event_processed(&format!(
                "inline-message-{}-{}",
                message.chat_id, message.message_id
            ))?
        {
            return Ok(None);
        }
        if message.is_outgoing
            || message.timestamp < self.config.accept_messages_after
            // Service notices use the actor's user ID, but are not input
            // from that person, including in a followed or owned thread.
            || message.metadata.is_service
            || message.metadata.agent_session.is_some()
            // The subthread's first message is the input; its card in the
            // parent chat would start the same work a second time there.
            || super::super::routing::is_subthread_parent_card(message)
        {
            return Ok(None);
        }
        // A held voice message's transcript edit releases it; it was decided
        // on when it arrived.
        if widget_call.is_none() && self.voice_update(message).await {
            return Ok(None);
        }
        // A sender the local store has not met yet: ask Inline whether it is
        // an agent, so the loop cap sees agents it never saw before.
        let resolved;
        let message = if message.metadata.sender_is_bot.is_none() {
            let mut known = message.clone();
            known.metadata.sender_is_bot =
                Some(self.agent.names.is_bot(message.sender_id.get()).await);
            resolved = known;
            &resolved
        } else {
            message
        };
        // Streamed progress is one agent message, not a new bot-to-bot
        // invocation on every edit. Keep its latest context without counting
        // another loop hop or replaying a command/mention.
        let agent_message = (message.chat_id.get(), message.message_id.get());
        let already_handled = || -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
            if self.acted_agent_messages.contains(agent_message) {
                return Ok(true);
            }
            for kind in ["direct", "command"] {
                if self
                    .agent
                    .ledger
                    .get(&input_id(
                        self.config.bot_user_id,
                        agent_message.0,
                        agent_message.1,
                        kind,
                    ))?
                    .is_some()
                {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        if super::intake::is_agent_edit(message) && already_handled()? {
            if let Some(work) = self.works.get(&message.chat_id.get()) {
                let _ = work
                    .tx
                    .send(Command::Passive {
                        message: ContextMessage {
                            message_id: message.message_id.get(),
                            author_name: self.agent.names.of(message.sender_id.get()).await,
                            role: ContextAuthorRole::Agent,
                            reply_to: message.reply_to_message_id.map(InlineId::get),
                            text: super::intake::typed_text(message),
                        },
                    })
                    .await;
            }
            return Ok(None);
        }
        let chat_id = message.chat_id.get();
        // The agent's own threads are the ones it made (`/new`, a moved work's
        // subthread, `create_chat`) or that are bound to it. A shared thread it
        // was mentioned in stays a group thread, where only addressed
        // messages reach it.
        // This bot's follow mode in the thread (Inline's opener rule,
        // /follow or its tool). Unfollow wins, also in its own threads.
        let followed = if chat_id == self.config.dm_chat_id {
            None
        } else {
            self.following(chat_id).await?
        };
        let conversation = if chat_id == self.config.dm_chat_id {
            Conversation::Dm
        } else if followed != Some(false) && self.is_own_thread(chat_id).await? {
            Conversation::WorkThread
        } else {
            Conversation::Group
        };
        let sender_is_bot = message.metadata.sender_is_bot.unwrap_or(false);
        // The person an agent sender acts for (`User.bot_info`).
        let author_owner = if sender_is_bot {
            self.agent.names.owner_of(message.sender_id.get()).await
        } else {
            None
        };
        // What Inline did not say, and the message as it would be if that made
        // it one for the agent.
        let mut open = None;
        let replied = match message.reply_to_message_id {
            Some(id) => {
                let (mut replied, unread) = self
                    .replied_to(chat_id, id.get(), message.sender_id.get())
                    .await;
                open = unread;
                if widget_call.is_some() {
                    // Inline hands a press only to the bot that wrote the message.
                    let asked = replied.is_some_and(|(_, asked)| asked);
                    replied = Some((self.config.bot_user_id, asked));
                }
                replied
            }
            None => None,
        };
        let group = group_message(
            message,
            MessageFacts {
                bot_user_id: self.config.bot_user_id,
                bot_username: &self.config.bot_username,
                conversation,
                reply_author: replied.map(|(author, _)| author),
                reply_mentions_author: replied.is_some_and(|(_, mentions)| mentions),
                author_owner,
                author_name: self.agent.names.of(message.sender_id.get()).await,
            },
        );
        // An edit of a message that waits changes what it says, not whom it is
        // for. One that became a command goes on below.
        if widget_call.is_none()
            && group.command().is_none_or(|(name, _)| name == "queue")
            && self
                .input_state(chat_id, group.message_id)?
                .is_some_and(InputState::unread)
        {
            let required = match group.command() {
                Some(_) => Operation::Queue,
                None => Operation::Steer,
            };
            let id = input_id(self.config.bot_user_id, chat_id, group.message_id, "direct");
            if let Some(input) = direct_input(
                &IntakeDecision::Act {
                    reason: DirectReason::WorkThread,
                    join: false,
                    required,
                },
                &super::intake::as_typed(message, &group),
                self.config.owner_user_id,
                InputId::new(id)?,
                None,
                None,
            ) {
                self.revise(message, input).await?;
            }
            return Ok(None);
        }
        let mut meant = group.clone();
        if open.is_some()
            && let Some(reply) = &mut meant.reply_to
        {
            reply.author_user_id = self.config.bot_user_id;
            reply.mentions_author = true;
        }
        let sender = group.author.user_id;
        let (grants, error) = match group.command() {
            Some(("stop", _)) => self.access.look_up_to_stop(sender).await,
            _ => self.access.look_up(sender).await,
        };
        let mut allowed = grants;
        if let Some(error) = error.filter(|error| !error.is_permanent()) {
            allowed = Grants::OWNER;
            open.get_or_insert(Unknown(Question::Access(group.author.user_id), error));
        }
        let participation = match conversation {
            Conversation::Group => self.participation_of(chat_id).await?,
            _ => None,
        };
        let participation_mode = match conversation {
            // The DM and the agent's own threads always count as joined.
            Conversation::Dm | Conversation::WorkThread => Some(ParticipationMode::Active),
            Conversation::Group => participation.as_ref().and_then(|participation| {
                match proto::AgentParticipationMode::try_from(participation.mode) {
                    Ok(proto::AgentParticipationMode::Active) => Some(ParticipationMode::Active),
                    Ok(proto::AgentParticipationMode::MentionsOnly) => {
                        Some(ParticipationMode::MentionsOnly)
                    }
                    Ok(proto::AgentParticipationMode::Muted) => Some(ParticipationMode::Muted),
                    _ => None,
                }
            }),
        };
        let work = self
            .works
            .get(&chat_id)
            .map_or(WorkPhase::None, |work| *work.phase.borrow());
        let scope = self.loop_scope(chat_id).await;
        // Only agent messages addressed to this agent can start a loop with it;
        // others talking in the thread never count toward its cap. Each one
        // counts once, however often it is edited.
        let loop_verdict = if !group.author.kind.is_agent() {
            self.loop_guards.record(scope, false)
        } else if !matches!(
            classify_addressee(&group, self.config.bot_user_id),
            AddresseeKind::Me { .. }
        ) {
            LoopVerdict::Allowed { hops: 0 }
        } else if self.counted_agent_messages.insert(agent_message) {
            self.loop_guards.record(scope, true)
        } else {
            self.loop_guards.current(scope)
        };
        if let LoopVerdict::CapReached {
            limit,
            notify_owners: true,
            ..
        } = loop_verdict
        {
            self.loop_cap_reached(chat_id, limit).await;
        }
        let decide = |group: &GroupMessage, grants: Grants| {
            let decision = decide_intake(IntakeFacts {
                message: group,
                bot_user_id: self.config.bot_user_id,
                grants,
                work,
                participation: participation_mode,
                loop_verdict,
            });
            // In a group thread it follows, every message from a person with
            // access is for the agent; the thread stays a group thread for
            // placement and join context.
            match decision {
                IntakeDecision::Observe {
                    reason: ObserveReason::Unaddressed,
                    ..
                } if followed == Some(true)
                    && conversation == Conversation::Group
                    && !group.author.kind.is_agent()
                    && !matches!(
                        participation_mode,
                        Some(ParticipationMode::Muted | ParticipationMode::MentionsOnly)
                    ) =>
                {
                    let required = required_operation(group, work);
                    if grants.permits(required) {
                        IntakeDecision::Act {
                            reason: DirectReason::WorkThread,
                            join: false,
                            required,
                        }
                    } else {
                        decision
                    }
                }
                decision => decision,
            }
        };
        let acts = |decision: &IntakeDecision| matches!(decision, IntakeDecision::Act { .. });
        let decision = decide(&group, grants);
        if let Some(open) = open
            && !acts(&decision)
            && acts(&decide(&meant, allowed))
        {
            return Err(open.into());
        }
        if widget_call.is_none()
            && !group.author.kind.is_agent()
            && matches!(
                decision,
                IntakeDecision::Observe {
                    reason: ObserveReason::NotGranted,
                    ..
                } | IntakeDecision::Skip {
                    reason: inline_agent_bridge::group::SkipReason::NotGranted,
                }
            )
        {
            self.access_notice(chat_id, &group).await;
        }
        // Only an acted-on agent message counts as handled: a streamed reply
        // that was observed can still be edited into a handoff later.
        let acted = acts(&decision);
        let result = match decision {
            IntakeDecision::Act { join, required, .. } => {
                if join
                    && conversation == Conversation::Group
                    && let Err(error) =
                        api::join(&self.agent.bot, chat_id, self.config.bot_user_id).await
                {
                    log::warn!(target: "inline::bridge::v2", "join failed: {error}");
                }
                self.act(
                    message,
                    &group,
                    &decision,
                    required,
                    grants,
                    participation,
                    widget_call,
                )
                .await?;
                Ok(Some(decision))
            }
            IntakeDecision::Observe { .. } if widget_call.is_some() => Ok(Some(decision)),
            IntakeDecision::Observe { consider, .. } => {
                if let Some(work) = self.works.get(&chat_id) {
                    // Batched in the work and delivered at its next native
                    // boundary (spec §5.1).
                    let role = if group.author.user_id == self.config.owner_user_id {
                        ContextAuthorRole::Owner
                    } else if group.author.kind.is_agent() {
                        ContextAuthorRole::Agent
                    } else {
                        ContextAuthorRole::Teammate
                    };
                    let text = super::intake::as_typed(message, &group).text;
                    let _ = work
                        .tx
                        .send(Command::Passive {
                            message: ContextMessage {
                                message_id: group.message_id,
                                author_name: group.author.display_name.clone(),
                                role,
                                reply_to: message.reply_to_message_id.map(InlineId::get),
                                text: text.clone(),
                            },
                        })
                        .await;
                    if consider {
                        let _ = work
                            .tx
                            .send(Command::Consider {
                                message_id: group.message_id,
                                line: format!("{}: {text}", group.author.display_name),
                            })
                            .await;
                    }
                }
                Ok(Some(decision))
            }
            IntakeDecision::Skip { .. } => Ok(Some(decision)),
        };
        if result.is_ok() && acted && group.author.kind.is_agent() {
            self.acted_agent_messages.insert(agent_message);
        }
        result
    }

    /// Who wrote the replied-to message, and whether it mentioned `sender`: a
    /// reply to this agent's message from someone it asked is the answer it
    /// asked for (a hand-back). Read from Inline, not remembered, so it holds
    /// across restarts. `None` when Inline has no such message: then the reply
    /// is like any other message here. In the DM it counts as this agent's
    /// then, and while Inline doesn't say: nobody else can be meant there.
    async fn replied_to(
        &self,
        chat_id: i64,
        reply_id: i64,
        sender: i64,
    ) -> (Option<(i64, bool)>, Option<Unknown>) {
        let dm = chat_id == self.config.dm_chat_id;
        let mine = dm.then_some((self.config.bot_user_id, false));
        match api::get_messages(&self.agent.bot, chat_id, vec![reply_id]).await {
            Ok(messages) => {
                let mut messages = messages.iter();
                let replied = messages.find(|replied| replied.id == reply_id);
                let replied = replied.map(|replied| (replied.from_id, asked(replied, sender)));
                (replied.or(mine), None)
            }
            Err(error) => {
                log::debug!(target: "inline::bridge::v2", "chat={chat_id} reply lookup failed: {error}");
                if error.is_permanent() {
                    return (mine, None);
                }
                let unknown = Unknown(Question::Message(reply_id), error);
                (mine.or(Some((0, false))), Some(unknown))
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn act(
        &mut self,
        message: &MessageRecord,
        group: &GroupMessage,
        decision: &IntakeDecision,
        required: Operation,
        grants: Grants,
        participation: Option<proto::AgentParticipation>,
        widget_call: Option<WidgetCall>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let chat_id = group.chat_id;
        // Addressing the agent can make it follow (Inline's opener rule), so
        // an unknown follow mode is read again on the next message.
        if let Some((None, read)) = self.follows.get_mut(&chat_id) {
            *read = None;
        }
        // A command runs once per message. The same message comes back when
        // it is edited or updated (creating a reply thread updates its
        // parent), and must not run again: a second `/new` returned the same
        // thread and replaced its starting work.
        let input = self
            .input_state(chat_id, group.message_id)?
            .filter(|_| widget_call.is_none());
        let waits = input.is_some_and(InputState::waits);
        if let Some((name, _)) = group.command()
            && name != "queue"
        {
            let id = input_id(
                self.config.bot_user_id,
                chat_id,
                group.message_id,
                "command",
            );
            if let Begin::Seen(_) =
                self.agent
                    .ledger
                    .begin(&id, chat_id, group.message_id, group.author.user_id)?
                && !waits
            {
                return Ok(());
            }
            self.agent.ledger.set(&id, InputState::Consumed)?;
        }
        // The owner pasting a session's link or id in the DM opens it here.
        // A bare id that names no session here is an ordinary message.
        if group.command().is_none()
            && self.picker_refusal(chat_id, group.author.user_id).is_none()
            && let Some(pasted) = super::import::pasted_session(&group.text, self.config.vocabulary)
        {
            let summary = match pasted.explicit {
                true => None,
                false => match ProviderSessionId::new(pasted.id.clone()) {
                    Ok(session) => match tokio::time::timeout(
                        Duration::from_secs(10),
                        self.agent.harness.session(&session),
                    )
                    .await
                    {
                        Ok(Ok(Some(summary))) => Some(summary),
                        _ => None,
                    },
                    Err(_) => None,
                },
            };
            if pasted.explicit || summary.is_some() {
                let key = input_id(self.config.bot_user_id, chat_id, group.message_id, "open");
                if let Begin::New { .. } = self.agent.ledger.begin(
                    &key,
                    chat_id,
                    group.message_id,
                    group.author.user_id,
                )? {
                    let settled = match self
                        .open_native(&pasted.id, summary, group.message_id)
                        .await
                    {
                        Ok(()) => true,
                        Err(answer) => {
                            self.reply_markdown(chat_id, group.message_id, &answer)
                                .await
                        }
                    };
                    // Until then the next start says it did not run.
                    if settled {
                        self.agent.ledger.set(&key, InputState::Consumed)?;
                    }
                }
                return Ok(());
            }
        }
        let typed = super::intake::as_typed(message, group);
        if input.is_some_and(InputState::unread)
            && matches!(
                group.command(),
                Some((
                    "new"
                        | "fork"
                        | "btw"
                        | "sessions"
                        | "login"
                        | "stop"
                        | "release"
                        | "close"
                        | "terminal",
                    _
                ))
            )
        {
            self.withdraw(chat_id, group.message_id).await?;
        }
        let control = match group.command().map(|(name, _)| name) {
            Some(command @ ("new" | "fork" | "btw")) => {
                let kind = match command {
                    "new" => NewThread::Fresh,
                    "fork" => NewThread::Fork,
                    _ => NewThread::Aside,
                };
                return self
                    .new_thread(&typed, Some(message), grants, participation, kind)
                    .await;
            }
            Some("sessions") => return self.sessions_picker(group).await,
            Some("login") if self.agent.sign_in.works_here() => {
                let answer = self.login(chat_id, group.author.user_id).await;
                if let Some(answer) = answer {
                    self.reply(chat_id, group.message_id, &answer).await;
                }
                return Ok(());
            }
            Some("stop") => Some(Control::Stop),
            // `/close` is the v1 name, kept so habits and old menus still work.
            Some("release" | "close") => Some(Control::Release(ReleaseCause::Asked)),
            Some("terminal") if !self.config.acp => Some(Control::Release(ReleaseCause::Asked)),
            _ => None,
        };
        // Advertised commands go to the harness as typed. ACP may advertise
        // a slash command for an operation its structured API cannot perform.
        // Inline's controls and access/settings commands still win collisions.
        let forward = match group.command() {
            Some((name, _)) if control.is_none() => {
                self.forwards_command(chat_id, name, grants).await
            }
            _ => false,
        };
        let skill = match group.command() {
            Some((name, _)) if control.is_none() && !forward => {
                self.skill_for_command(chat_id, name).await
            }
            _ => None,
        };
        if let Some((name, _)) = group.command()
            && control.is_none()
            && name != "queue"
            && !forward
            && skill.is_none()
        {
            if waits {
                self.withdraw(chat_id, group.message_id).await?;
            }
            let arguments = command_arguments(&group.text, name);
            let answer = self
                .command(
                    chat_id,
                    group.author.user_id,
                    grants,
                    name,
                    arguments,
                    &mentioned_users(group),
                )
                .await;
            self.reply(chat_id, group.message_id, &answer).await;
            return Ok(());
        }
        if let Some(control) = control {
            let mut work = chat_id;
            if matches!(control, Control::Stop)
                && !self.works.contains_key(&chat_id)
                && let Some(asked) = self.work_that_asked_in(chat_id, None)
                // One of its own only has to be opened again.
                && matches!(self.has_kept_session(chat_id).await, Ok(false))
            {
                // Answers written here go to that work, and so does a stop.
                work = asked;
            }
            let mut also = match control {
                Control::Stop | Control::Release(_) if grants.permits(Operation::Stop) => {
                    self.stop_what_waits(chat_id, work, control).await
                }
                _ => AlsoStopped::default(),
            };
            let answer = if self.works.contains_key(&work) {
                self.put(work, |reply| Command::Control {
                    control,
                    actor: group.author.user_id,
                    reply,
                })
                .await
            } else {
                Err("Nothing is running in this thread.".to_owned())
            };
            // /stop in the DM also stops the lead's running tasks, after its own
            // turn: each can take a moment to answer.
            if chat_id == self.config.dm_chat_id && matches!(control, Control::Stop) {
                also.tasks = self.stop_tasks(chat_id, group.author.user_id).await;
            }
            let message_id = group.message_id;
            self.tell(chat_id, answer, move |agent, toast| async move {
                if let Some(text) = also.told_with(toast) {
                    reply_as(&agent, chat_id, message_id, &text).await;
                }
            });
            return Ok(());
        }
        // Each widget call is its own input, though calls share their message.
        let kind = widget_call.map_or_else(
            || "direct".to_owned(),
            |call| format!("widget-{}", call.interaction_id),
        );
        let id = input_id(self.config.bot_user_id, chat_id, group.message_id, &kind);
        let voice = voice::VoiceText::of(message);
        let asked_from = match widget_call {
            Some(call) => call.work,
            None => self.asked_from(group, required, grants).await?,
        };
        // The command is with an album's first photo: the rest goes there too.
        let album = message.metadata.grouped_id;
        let opened = self.opening_albums.get(&chat_id);
        let opened = opened.filter(|(it, _)| group.command().is_none() && album == Some(*it));
        let asked_from = asked_from.or(opened.map(|(_, thread)| *thread));
        let work_chat = asked_from.unwrap_or(chat_id);
        // What follows asks Inline a few things more and starts the agent:
        // the person sees now that their message is being worked on. Work
        // elsewhere that gets this answer says so there, and one that was
        // stopped only keeps it.
        if asked_from.is_none()
            && !self.only_keeps(chat_id, group, required)
            && !self.works.contains_key(&chat_id)
            && self.agent.ledger.get(&id)?.is_none()
        {
            let bot = self.agent.bot.clone();
            tokio::spawn(async move {
                let shown = api::send_working(&bot, chat_id, true);
                let _ = tokio::time::timeout(Duration::from_secs(2), shown).await;
            });
        }
        // Asked at most once: the work opens from the same answer.
        let mut asked = None;
        // Joining a group thread: the recent conversation comes along as
        // untrusted context (spec §5.3).
        let context = if asked_from.is_some() {
            None
        } else if group.conversation == Conversation::Group && !self.works.contains_key(&chat_id) {
            let anchor = self.anchor_context(chat_id).await;
            with_anchor(self.join_context(group).await, anchor)
        } else if group.conversation == Conversation::WorkThread
            && !self.works.contains_key(&chat_id)
        {
            let (known, answer) = self.session_asked(chat_id).await.unwrap_or((true, None));
            asked = answer;
            // A reply thread someone opened (in the DM, say) starts
            // from the message it hangs off.
            match known {
                true => None,
                false => with_anchor(None, self.anchor_context(chat_id).await),
            }
        } else {
            None
        };
        let input = if forward || skill.is_some() {
            let text = match (&skill, group.command()) {
                (Some(skill), Some((name, _))) => skills::activation_text(
                    self.config.vocabulary,
                    &skill.key,
                    command_arguments(&typed.text, name),
                ),
                _ => harness_command_text(&typed.text, &self.config.bot_username),
            };
            Some(Input {
                id: InputId::new(id.clone())?,
                content: InputContent {
                    text,
                    envelope: Some(envelope_of(group, self.config.owner_user_id)),
                    // A skill activation is a request in words, not a command.
                    native_command: skill.is_none(),
                    ..InputContent::default()
                },
                origin: origin_of(group, self.config.owner_user_id),
                delivery: Delivery::Turn,
            })
        } else {
            direct_input(
                decision,
                &typed,
                self.config.owner_user_id,
                InputId::new(id.clone())?,
                None,
                context,
            )
        };
        let Some(mut input) = input else {
            // A command this agent does not handle.
            return Ok(());
        };
        // Recorded before any download: an edit or a replay of a message
        // already taken never fetches its media again.
        if let Begin::Seen(_) =
            self.agent
                .ledger
                .begin(&id, chat_id, group.message_id, group.author.user_id)?
        {
            if waits {
                self.revise(message, input).await?;
            }
            return Ok(());
        }
        // A message that waits is for the same agent as one that doesn't.
        let agent_id = if group.command().is_none_or(|(name, _)| name == "queue") {
            match self.agent_profile(message, chat_id).await {
                Ok(agent_id) => agent_id,
                Err(()) => {
                    self.agent.ledger.set(&id, InputState::Consumed)?;
                    return Ok(());
                }
            }
        } else {
            None
        };
        let attachments = self.take_content(message, &mut input);
        if let Some(answer) = asked {
            self.looked_up.entry(chat_id).or_insert(Ok(answer));
        }
        let participation = participation.filter(|_| asked_from.is_none());
        let opened = match self.look_up_for_message(work_chat).await {
            Ok(()) => self.ensure_work(work_chat, participation.as_ref()).await,
            Err(error) => Err(error.into()),
        };
        if let Err(error) = opened {
            if !matches!(error.downcast_ref(), Some(LookupError::Passing(_))) {
                self.agent.ledger.set(&id, InputState::Failed)?;
            } else {
                // Never written anywhere: the held delivery takes it again.
                let command = input_id(
                    self.config.bot_user_id,
                    chat_id,
                    group.message_id,
                    "command",
                );
                self.agent.ledger.forget(&id, &command)?;
            }
            return Err(error);
        }
        let answers = asked_from.is_some() || required == Operation::HandBack;
        if answers && self.keeps_for_later(work_chat, group, &typed.text).await {
            self.agent.ledger.set(&id, InputState::Consumed)?;
            return Ok(());
        }
        let pending = PendingInput {
            id: input.id.clone(),
            sender: UserId(group.author.user_id),
            required,
        };
        if asked_from.is_some() {
            if !attachments.is_empty() {
                input.content.attachments = attachments;
            }
            self.agent.ledger.save_input_work(&id, work_chat)?;
            if let voice::VoiceText::Awaiting { duration_ms } = voice {
                let held = voice::Held {
                    input: input.clone(),
                    sender: group.author.user_id,
                    required,
                    answer_reply: false,
                    reply_to: None,
                    agent_id: None,
                    work: asked_from,
                };
                if self
                    .hold_voice(chat_id, group.message_id, duration_ms, &held)
                    .await
                {
                    return Ok(());
                }
            }
            // Its message is in the other chat: nothing here replies to it.
            return self
                .hand_over(work_chat, input, pending, 0, false, None)
                .await;
        }
        // An agent's answer to this agent's request is not quoted: quoting
        // would wake it again.
        let answer_reply = matches!(group.conversation, Conversation::Group)
            && !(required == Operation::HandBack && group.author.kind.is_agent());
        // Every photo of an album can say that it replies. The first answers;
        // the rest come after it as messages.
        let mut reply_to = group.reply_to.as_ref().map(|reply| reply.message_id);
        if reply_to.is_some()
            && let Some(album) = message.metadata.grouped_id
            && self.replied_albums.insert(chat_id, album) == Some(album)
        {
            reply_to = None;
        }
        if let voice::VoiceText::Awaiting { duration_ms } = voice {
            // Held without text or download; the transcript, or the audio
            // at the deadline, fills it in.
            let mut held = input.clone();
            held.content.text.clear();
            held.content.attachments = attachments.clone();
            let held = voice::Held {
                input: held,
                sender: group.author.user_id,
                required,
                answer_reply,
                reply_to,
                agent_id,
                work: None,
            };
            if self
                .hold_voice(chat_id, group.message_id, duration_ms, &held)
                .await
            {
                return Ok(());
            }
        }
        if !attachments.is_empty() {
            input.content.attachments = attachments;
        }
        input.content.text = self.as_skilled_agent(agent_id, input.content.text).await;
        self.hand_over(
            chat_id,
            input,
            pending,
            group.message_id,
            answer_reply,
            reply_to,
        )
        .await
    }

    /// Hands input to its work. Input with files still to download, and
    /// later input in the same chat, goes through the chat's download queue:
    /// a large file never holds up other chats, `/stop` or the connection,
    /// and the agent still reads the chat in order.
    async fn hand_over(
        &mut self,
        chat_id: i64,
        input: Input,
        pending: PendingInput,
        message_id: i64,
        answer_reply: bool,
        reply_to: Option<i64>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let behind_download = self
            .downloads
            .get(&chat_id)
            .is_some_and(DownloadQueue::busy);
        if !behind_download && !crate::bridge::runtime::needs_download(&input.content.attachments) {
            return self
                .send_input(chat_id, input, pending, message_id, answer_reply, reply_to)
                .await;
        }
        let id = input.id.as_str().to_owned();
        let Some(work) = self.works.get(&chat_id).map(|work| work.tx.clone()) else {
            self.agent.ledger.set(&id, InputState::Failed)?;
            return Err("the work stopped; send the message again".into());
        };
        // Held until the work has the input, so an update waits for the
        // download instead of cutting it off.
        let Some(activity) = crate::bridge::update_activity::global().enter() else {
            return self
                .send_input(chat_id, input, pending, message_id, answer_reply, reply_to)
                .await;
        };
        let (agent, dir, name) = (
            self.agent.clone(),
            self.config.attachments_dir.clone(),
            self.config.agent_name.clone(),
        );
        let queue = self
            .downloads
            .entry(chat_id)
            .or_insert_with(|| DownloadQueue::spawn(chat_id, agent, dir, name));
        if !queue.push(QueuedInput {
            work,
            input,
            pending,
            message_id,
            answer_reply,
            reply_to,
            activity,
        }) {
            self.downloads.remove(&chat_id);
            self.agent.ledger.set(&id, InputState::Failed)?;
            return Err("the work stopped; send the message again".into());
        }
        Ok(())
    }

    /// Drops a chat's input still waiting on a download (`/stop`,
    /// `/release`), returning how many messages it held.
    async fn cancel_downloads(&mut self, chat_id: i64) -> usize {
        let Some(queue) = self.downloads.remove(&chat_id) else {
            return 0;
        };
        let dropped = queue.cancel();
        let count = dropped.len();
        for (input, message_id) in dropped {
            let _ = self
                .agent
                .ledger
                .set(input.id.as_str(), InputState::Discarded);
            self.drop_input(chat_id, input, message_id).await;
        }
        count
    }

    /// Input that never reached its work: what came with it goes with the
    /// thread's next.
    async fn drop_input(&self, chat_id: i64, input: Input, message_id: i64) {
        if input.content.context.is_some()
            && let Some(work) = self.works.get(&chat_id)
        {
            let input = Box::new(input);
            let _ = work.tx.send(Command::Dropped { input, message_id }).await;
        }
    }

    /// Hands recorded input to the thread's work.
    async fn send_input(
        &mut self,
        chat_id: i64,
        input: Input,
        pending: PendingInput,
        message_id: i64,
        answer_reply: bool,
        reply_to: Option<i64>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        let id = input.id.as_str().to_owned();
        let Some(work) = self.works.get(&chat_id) else {
            self.agent.ledger.set(&id, InputState::Failed)?;
            return Err("the work stopped; send the message again".into());
        };
        if work
            .tx
            .send(Command::Input {
                input: Box::new(input),
                pending,
                message_id,
                answer_reply,
                reply_to,
            })
            .await
            .is_err()
        {
            self.works.remove(&chat_id);
            self.agent.ledger.set(&id, InputState::Failed)?;
            return Err("the work stopped; send the message again".into());
        }
        Ok(())
    }

    /// Recent messages of a group thread, as untrusted context for an agent
    /// joining it. Best effort: without history the agent still gets the
    /// message itself.
    async fn join_context(&self, group: &GroupMessage) -> Option<inline_agent_bridge::TurnContext> {
        use inline_agent_bridge::group::{
            ContextBudget, ContextParticipant, JoinContext, JoinContextInput, LinkedThread,
        };
        let before = Some(group.message_id);
        let Earlier {
            page,
            names,
            messages: recent,
        } = earlier_messages(&self.agent, group.chat_id, before, JOIN_CONTEXT_MESSAGES)
            .await
            .ok()?;
        // The trigger's reply chain, nearest first; ancestors older than the
        // fetched window are read one by one.
        let mut reply_chain = Vec::new();
        let cleared_at = self.agent.ledger.cleared_at(group.chat_id);
        let cleared_at = cleared_at.unwrap_or_default();
        let mut next = group.reply_to.as_ref().map(|reply| reply.message_id);
        while let Some(id) = next.take() {
            if reply_chain.len() >= JOIN_REPLY_CHAIN {
                break;
            }
            let message = match recent.iter().find(|message| message.message_id == id) {
                Some(message) => message.clone(),
                // From before a `/clear`, only what this message replies to.
                None if id <= cleared_at && !reply_chain.is_empty() => break,
                None => {
                    let found = read_message(&self.agent.bot, group.chat_id, id).await;
                    let Ok(Some(found)) = found else {
                        break;
                    };
                    context_message(&self.agent, &found, &names)
                }
            };
            next = message.reply_to;
            reply_chain.push(message);
        }
        let state = self
            .agent
            .bot
            .chat_state(InlineId::new(group.chat_id))
            .await
            .ok();
        let title = state
            .and_then(|state| state.dialog)
            .and_then(|dialog| dialog.title);
        let participants = match self
            .agent
            .bot
            .chat_participants(inline_client::ChatParticipantsRequest {
                chat_id: InlineId::new(group.chat_id),
            })
            .await
        {
            Ok(page) => page
                .participants
                .iter()
                .map(|participant| {
                    let id = participant.user_id.get();
                    let user = page.users.iter().find(|user| user.user_id.get() == id);
                    let name = user
                        .and_then(|user| {
                            user.display_name
                                .clone()
                                .or_else(|| user.first_name.clone())
                                .or_else(|| user.username.clone())
                        })
                        .or_else(|| names.get(&id).cloned())
                        .unwrap_or_else(|| format!("user {id}"));
                    ContextParticipant {
                        name,
                        role: context_role(
                            &self.agent,
                            id,
                            user.and_then(|user| user.is_bot).unwrap_or(false),
                        ),
                    }
                })
                .collect(),
            Err(error) => {
                log::debug!(target: "inline::bridge::v2", "participants unavailable: {error}");
                Vec::new()
            }
        };
        // Threads the trigger links to, with their titles when this agent
        // can see them.
        let mut linked = Vec::new();
        for entity in &group.entities {
            if let inline_agent_bridge::group::MessageEntity::Link { chat_id, .. } = entity
                && !linked
                    .iter()
                    .any(|thread: &LinkedThread| thread.chat_id == *chat_id)
            {
                let title = self
                    .agent
                    .bot
                    .chat_state(InlineId::new(*chat_id))
                    .await
                    .ok()
                    .and_then(|state| state.dialog)
                    .and_then(|dialog| dialog.title);
                linked.push(LinkedThread {
                    chat_id: *chat_id,
                    title,
                });
            }
        }
        // A thread's first message still tells the agent where it is.
        if title.is_none() && participants.is_empty() && recent.is_empty() && reply_chain.is_empty()
        {
            return None;
        }
        let context = JoinContext::build(
            &JoinContextInput {
                chat_id: group.chat_id,
                title,
                participants,
                recent,
                earlier_unfetched: (!page.has_more).then_some(0),
                reply_chain,
                linked,
                trigger_message_id: group.message_id,
            },
            ContextBudget::bytes(JOIN_CONTEXT_BYTES),
        );
        Some(inline_agent_bridge::TurnContext {
            instructions: String::new(),
            conversation: context.text,
        })
    }

    /// Where a reply thread or subthread hangs: its parent thread and the
    /// message it started from, as untrusted context.
    async fn anchor_context(&self, chat_id: i64) -> Option<String> {
        let chat = match &self.read_chat {
            Some((read, chat)) if *read == chat_id => chat.clone(),
            _ => api::get_chat(&self.agent.bot, chat_id).await.ok()?.chat?,
        };
        let parent = chat.parent_chat_id?;
        let title = self
            .agent
            .bot
            .chat_state(InlineId::new(parent))
            .await
            .ok()
            .and_then(|state| state.dialog)
            .and_then(|dialog| dialog.title);
        let place = if parent == self.config.dm_chat_id {
            "your owner's DM".to_owned()
        } else {
            match title {
                Some(title) => format!("\"{title}\""),
                None => "another thread".to_owned(),
            }
        };
        let mut text =
            format!("This thread is a subthread of {place} (inline://chat?id={parent}).");
        if let Some(message_id) = chat.parent_message_id
            && let Ok(messages) = api::get_messages(&self.agent.bot, parent, vec![message_id]).await
            && let Some(message) = messages.into_iter().next()
        {
            let author = self.agent.names.of(message.from_id).await;
            let body: String = message
                .message
                .unwrap_or_default()
                .chars()
                .take(ANCHOR_CHARS)
                .collect();
            text.push_str(&format!(
                " It started from this message there (message {message_id}):\n{author}: {body}"
            ));
        }
        Some(text)
    }

    /// The session Inline knows for a thread, asked again after a short
    /// wait when the lookup fails.
    async fn lookup_work(
        &mut self,
        chat_id: i64,
    ) -> Result<proto::GetAgentSessionResult, LookupError> {
        if let Some(known) = self.looked_up.remove(&chat_id) {
            return known;
        }
        let input = self.work_query(chat_id);
        let mut waits = WORK_LOOKUP_RETRIES.iter();
        loop {
            match look_up(self.agent.owner.as_ref(), input.clone()).await {
                Ok(result) => return Ok(result),
                Err(error @ LookupError::Final(_)) => return Err(error),
                Err(error) => match waits.next() {
                    Some(wait) => {
                        log::info!(
                            target: "inline::bridge::v2",
                            "chat={chat_id} work lookup failed, retrying in {wait:?}: {error}"
                        );
                        tokio::time::sleep(*wait).await;
                    }
                    None => return Err(error),
                },
            }
        }
    }

    fn work_query(&self, chat_id: i64) -> proto::GetAgentSessionInput {
        proto::GetAgentSessionInput {
            peer_id: Some(chat_peer(chat_id)),
            bot_user_id: self.config.bot_user_id,
            ..Default::default()
        }
    }

    /// Asks once for the work a message needs, so `ensure_work` finds it: a
    /// message has its delivery to come back with, the run loop has other
    /// chats to serve.
    async fn look_up_for_message(&mut self, chat_id: i64) -> Result<(), LookupError> {
        let running = self
            .works
            .get(&chat_id)
            .is_some_and(|work| !work.task.is_finished());
        if running {
            return Ok(());
        }
        // The failure of a held chat stays, for its next messages.
        if let Some(known) = self.looked_up.get(&chat_id) {
            return known.as_ref().map(drop).map_err(Clone::clone);
        }
        let work = look_up(self.agent.owner.as_ref(), self.work_query(chat_id)).await?;
        self.looked_up.insert(chat_id, Ok(work));
        Ok(())
    }

    /// Spawns the work actor for a thread, resuming the session the server
    /// knows. A failed lookup never starts a new session.
    async fn ensure_work(
        &mut self,
        chat_id: i64,
        participation: Option<&proto::AgentParticipation>,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if let Some(work) = self.works.get(&chat_id)
            && !work.task.is_finished()
        {
            return Ok(());
        }
        // Every path, recovery included, learns a bound thread's project
        // first: its session's registration must name it.
        let _ = self.is_own_thread(chat_id).await;
        let result = self.lookup_work(chat_id).await?;
        self.adopt_parent_settings(chat_id).await;
        self.pin_permissions(chat_id).await;
        let mut settings = self
            .thread_settings
            .get(&chat_id)
            .cloned()
            .unwrap_or_default();
        let legacy = self.v1_session(chat_id);
        // Keep the folder even when Inline already knows the legacy session.
        // Save it before adoption, so the next restart does not use the default.
        if settings.folder.is_none()
            && let Some((native, Some(folder))) = &legacy
            && result.connection.as_ref().is_none_or(|connection| {
                connection.session_ref.is_empty() || connection.session_ref == native.as_str()
            })
        {
            settings.folder = Some(folder.clone());
            self.thread_settings.insert(chat_id, settings.clone());
            self.save_thread(chat_id);
        }
        let known = match result.connection {
            Some(connection) if !connection.session_ref.is_empty() => Known {
                agent_session_id: connection.agent_session.map(|session| session.id),
                native: Some(session_now(&self.agent.ledger, connection.session_ref)?),
                from_v1: false,
                fork_from: None,
                fork_at: None,
            },
            // Inline knows no work here: a session still being opened here is
            // the one to go on in, and a thread v1 served goes on in its
            // session and folder.
            _ => match (self.agent.ledger.import_of(chat_id)?, legacy) {
                (Some(import), _) if import.agent_session_id.is_none() => Known {
                    native: Some(ProviderSessionId::new(import.session_ref)?),
                    ..Known::default()
                },
                (_, Some((native, _))) => Known {
                    agent_session_id: None,
                    native: Some(native),
                    from_v1: true,
                    fork_from: None,
                    fork_at: None,
                },
                _ => Known {
                    fork_from: self.agent.ledger.copy_of(chat_id)?,
                    ..Known::default()
                },
            },
        };
        let mode = self.effective_mode(participation);
        // A new work here takes the chat back from one that moved out.
        self.agent.ledger.forget_move(chat_id)?;
        self.moved.remove(&chat_id);
        // The work knows its session from now on.
        self.known_sessions.remove(&chat_id);
        self.works.insert(
            chat_id,
            super::work::spawn(self.agent.clone(), chat_id, known, mode, settings),
        );
        // A new DM work takes the task reports waiting for its next input.
        if chat_id == self.config.dm_chat_id {
            let reports: Vec<LeadEventRecord> = self
                .agent
                .ledger
                .lead_events()
                .unwrap_or_default()
                .into_iter()
                .filter(|report| report.lead_chat_id == chat_id)
                .collect();
            if !reports.is_empty()
                && let Some(work) = self.works.get(&chat_id)
            {
                let _ = work.tx.send(Command::LeadReports(reports)).await;
            }
        }
        Ok(())
    }

    /// The native session and folder v1 kept for a thread it served before
    /// this bridge moved to v2.
    fn v1_session(&self, chat_id: i64) -> Option<(ProviderSessionId, Option<PathBuf>)> {
        let store = self.legacy_store.as_ref()?;
        let installation =
            inline_agent_bridge::InstallationId::new(self.config.installation_id.clone()).ok()?;
        let (workspace_id, _, native) = store
            .latest_binding_for_chat(&installation, chat_id)
            .map_err(|error| {
                log::warn!(target: "inline::bridge::v2", "cannot read v1 sessions: {error}");
            })
            .ok()??;
        let folder = store
            .workspace(&installation, &workspace_id)
            .ok()
            .flatten()
            .map(|workspace| workspace.path);
        Some((native, folder))
    }

    /// `/sessions`: the owner's native sessions on this machine, newest
    /// first, each a button that opens it here with its whole conversation.
    async fn sessions_picker(
        &mut self,
        group: &GroupMessage,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if let Some(refusal) = self.picker_refusal(group.chat_id, group.author.user_id) {
            self.reply(group.chat_id, group.message_id, &refusal).await;
            return Ok(());
        }
        let search = super::import::search_words(command_arguments(&group.text, "sessions"));
        let page = match self.session_page(None, search.clone()).await {
            Ok(page) => page,
            Err(error) => {
                self.reply(group.chat_id, group.message_id, &error).await;
                return Ok(());
            }
        };
        let picker = Picker {
            page,
            offset: 0,
            search,
        };
        let (doc, actions) = self.show_picker(&picker).await;
        match api::send_doc(
            &self.agent.bot,
            group.chat_id,
            Some(group.message_id),
            &doc,
            Some(actions),
            Notify::Normal,
        )
        .await
        {
            Ok(message_id) => {
                self.pickers.insert(message_id, picker);
            }
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "session picker failed: {error}");
                self.reply(
                    group.chat_id,
                    group.message_id,
                    "Couldn't show your sessions. Try /sessions again.",
                )
                .await;
            }
        }
        Ok(())
    }

    /// Why this person cannot open native sessions here, if they cannot:
    /// sessions are the owner's own work on this machine, opened from the DM.
    fn picker_refusal(&self, chat_id: i64, actor: i64) -> Option<String> {
        if actor != self.config.owner_user_id {
            return Some(format!(
                "Only {}'s owner can open sessions from this machine.",
                self.config.agent_name
            ));
        }
        if chat_id != self.config.dm_chat_id {
            return Some(format!(
                "Send /sessions in your DM with {} to open a session from this machine.",
                self.config.agent_name
            ));
        }
        if !matches!(
            self.config.vocabulary,
            Vocabulary::Claude | Vocabulary::Codex
        ) {
            return Some(format!(
                "Opening sessions from this machine isn't available with {}.",
                self.config.agent_name
            ));
        }
        None
    }

    /// A picker page as a message. A session Inline already has, imported or
    /// started here, shows as a link to its thread.
    async fn show_picker(&self, picker: &Picker) -> (super::doc::Doc, proto::MessageActions) {
        let sessions = &picker.page.sessions;
        let threads = futures_util::future::join_all(
            sessions
                .iter()
                .map(|session| self.thread_of(&session.key.session)),
        )
        .await;
        let opened = sessions
            .iter()
            .zip(threads)
            .filter_map(|(session, thread)| {
                Some((session.key.session.to_string(), thread.ok().flatten()?))
            })
            .collect();
        super::import::picker(
            self.config.vocabulary,
            &super::import::PickerPage {
                sessions,
                offset: picker.offset,
                more: picker.page.next.is_some(),
                search: picker.search.as_deref(),
                opened: &opened,
            },
            now_seconds(),
        )
    }

    async fn session_page(
        &self,
        cursor: Option<SessionPageCursor>,
        search: Option<String>,
    ) -> Result<inline_agent_bridge::harness::SessionPage, String> {
        tokio::time::timeout(
            Duration::from_secs(20),
            self.agent.harness.sessions(SessionQuery {
                folder: None,
                archived: false,
                cursor,
                limit: Some(super::import::PICKER_PAGE),
                search,
            }),
        )
        .await
        .map_err(|_| {
            format!(
                "{} took too long to list its sessions. Try again.",
                self.config.vocabulary.product()
            )
        })?
        .map_err(|error| {
            format!(
                "Couldn't list {} sessions: {error}",
                self.config.vocabulary.product()
            )
        })
    }

    async fn on_more_sessions(
        &mut self,
        chat_id: i64,
        message_id: i64,
        actor: i64,
        offset: usize,
        search: Option<String>,
    ) -> Option<String> {
        if let Some(refusal) = self.picker_refusal(chat_id, actor) {
            return Some(refusal);
        }
        // After a restart the cursor is gone; Claude's is the offset itself.
        let cursor = match self.pickers.get(&message_id) {
            Some(picker) => picker.page.next.clone(),
            None => SessionPageCursor::new(offset.to_string()).ok(),
        };
        let page = match self.session_page(cursor, search.clone()).await {
            Ok(page) => page,
            Err(error) => return Some(error),
        };
        let picker = Picker {
            page,
            offset,
            search,
        };
        let (doc, actions) = self.show_picker(&picker).await;
        if let Err(error) =
            api::edit_doc(&self.agent.bot, chat_id, message_id, &doc, Some(actions)).await
        {
            return Some(format!("Couldn't show more sessions: {error}"));
        }
        self.pickers.insert(message_id, picker);
        None
    }

    async fn on_open_session(
        &mut self,
        chat_id: i64,
        message_id: i64,
        actor: i64,
        id: &str,
    ) -> Option<String> {
        if let Some(refusal) = self.picker_refusal(chat_id, actor) {
            return Some(refusal);
        }
        let summary = self
            .pickers
            .get(&message_id)
            .and_then(|picker| {
                picker
                    .page
                    .sessions
                    .iter()
                    .find(|session| session.key.session.as_str() == id)
            })
            .cloned();
        if let Err(answer) = self.open_native(id, summary, message_id).await {
            self.reply_markdown(chat_id, message_id, &answer).await;
        }
        // Its button becomes a link to its thread.
        if let Some(picker) = self.pickers.get(&message_id) {
            let (doc, actions) = self.show_picker(picker).await;
            if let Err(error) =
                api::edit_doc(&self.agent.bot, chat_id, message_id, &doc, Some(actions)).await
            {
                log::warn!(target: "inline::bridge::v2", "session picker refresh failed: {error}");
            }
        }
        None
    }

    /// What every tap on the question about a thread's missing folder needs:
    /// the folder that is gone, its repository and the folders to pick from.
    /// `Err` answers the tap: whoever tapped may not, or the thread already
    /// has a folder, which the card then says.
    async fn missing_folder(
        &mut self,
        chat_id: i64,
        message_id: i64,
        actor: i64,
    ) -> Result<(PathBuf, Option<PathBuf>, Option<Folders>), Option<String>> {
        if !self
            .access
            .grants(actor)
            .await
            .permits(Operation::Configure)
        {
            return Err(Some(NO_ACCESS.to_owned()));
        }
        let gone = self.thread_folder(chat_id);
        if !missing_folder::is_gone(&gone) {
            // It may be back while messages still wait for an answer.
            let control = Control::RunWaiting;
            self.ask(chat_id, |reply| Command::Control {
                control,
                actor,
                reply,
            })
            .await;
            let doc = missing_folder::already_in(&gone);
            return Err(self.settle_folder_card(chat_id, message_id, &doc).await);
        }
        let catalog = self.catalog().await;
        let folders = self.folders(&catalog);
        let known = self.known_folders(folders.as_ref());
        let repository = missing_folder::repository(&gone, &known);
        Ok((gone, repository, folders))
    }

    async fn settle_folder_card(
        &self,
        chat_id: i64,
        message_id: i64,
        doc: &super::doc::Doc,
    ) -> Option<String> {
        let none = Some(proto::MessageActions::default());
        api::edit_doc(&self.agent.bot, chat_id, message_id, doc, none)
            .await
            .err()
            .map(|error| {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} folder question not closed: {error}");
                "Couldn't update this message.".to_owned()
            })
    }

    /// A folder picked on the question: the thread goes on there.
    async fn on_continue_in(
        &mut self,
        chat_id: i64,
        message_id: i64,
        actor: i64,
        id: &str,
    ) -> Option<String> {
        let (gone, repository, folders) =
            match self.missing_folder(chat_id, message_id, actor).await {
                Ok(missing) => missing,
                Err(answer) => return answer,
            };
        // The repository need not be among the folders the agent lists.
        let folder = match repository {
            Some(repository) if folders::folder_id(&repository).as_deref() == Some(id) => {
                repository
            }
            _ => match self.chosen_folder(chat_id, id, folders.as_ref()) {
                Ok(folder) => folder,
                Err(reason) => return Some(reason),
            },
        };
        if let Err(reason) = self
            .choose_folder(chat_id, folder.clone(), Some(message_id))
            .await
        {
            workspaces::forget(&folder);
            return Some(reason);
        }
        let doc = missing_folder::settled_on(&gone, &folder);
        self.settle_folder_card(chat_id, message_id, &doc).await
    }

    /// "Another folder" on the question: the folders to pick from, in place.
    async fn on_other_folders(
        &mut self,
        chat_id: i64,
        message_id: i64,
        actor: i64,
        offset: usize,
    ) -> Option<String> {
        let (gone, repository, folders) =
            match self.missing_folder(chat_id, message_id, actor).await {
                Ok(missing) => missing,
                Err(answer) => return answer,
            };
        let options = match &folders {
            Some(folders) => folders.options(),
            None => vec![workspaces::choice()],
        };
        let doc = missing_folder::question(&self.config.agent_name, &gone, repository.as_deref());
        let actions = missing_folder::folder_choices(repository.as_deref(), &options, offset);
        api::edit_doc(&self.agent.bot, chat_id, message_id, &doc, Some(actions))
            .await
            .err()
            .map(|error| format!("Couldn't show the folders: {error}"))
    }

    /// Opens native session `id` from this machine in a new thread under the
    /// DM, with its whole conversation, and says where.
    async fn open_native(
        &mut self,
        id: &str,
        summary: Option<SessionSummary>,
        reply_to: i64,
    ) -> Result<(), String> {
        let product = self.config.vocabulary.product();
        let Ok(session) = ProviderSessionId::new(id.to_owned()) else {
            return Err(format!("That isn't a {product} session id."));
        };
        let summary = match summary {
            Some(summary) => summary,
            None => match self.agent.harness.session(&session).await {
                Ok(Some(summary)) => summary,
                Ok(None) => {
                    return Err(format!(
                        "There's no {product} session `{id}` on this machine."
                    ));
                }
                Err(error) => return Err(format!("Couldn't find that {product} session: {error}")),
            },
        };
        let title = super::import::session_title(&summary);
        // A session Inline already has opens where it is.
        match self.thread_of(&session).await {
            Ok(Some(chat_id)) => {
                return Err(format!(
                    "[{}](inline://chat?id={chat_id}) already has this session.",
                    link_text(&title)
                ));
            }
            Ok(None) => {}
            // Without an answer, opening it could make a second thread.
            Err(error) => {
                return Err(format!(
                    "Couldn't check whether that session is already here: {error}. Try again."
                ));
            }
        }
        let folder = summary
            .folder
            .clone()
            .unwrap_or_else(|| self.config.folder.clone());
        // The first message there asks where to go on.
        let missing = match missing_folder::is_gone(&folder) {
            true => format!(
                " Its folder is gone, so {} asks there where to go on.",
                self.config.agent_name
            ),
            false => String::new(),
        };
        let created = match self
            .agent
            .bot
            .create_reply_thread(CreateReplyThreadRequest {
                parent_chat_id: InlineId::new(self.config.dm_chat_id),
                parent_message_id: None,
                title: Some(title.clone()),
                description: None,
                emoji: None,
                participants: Vec::new(),
                agent_context: None,
            })
            .await
        {
            Ok(created) => created,
            Err(error) => return Err(format!("Couldn't make a thread for it: {error}")),
        };
        let chat_id = created.chat_id.get();
        self.own_threads.insert(chat_id, true);
        self.set_thread_folder(chat_id, folder.clone());
        // Saved before Inline is asked to record the session here, so a lost
        // connection or a restart from now on only delays it.
        self.agent
            .ledger
            .begin_import(chat_id, session.as_str())
            .map_err(|error| format!("Couldn't save it on this machine: {error}"))?;
        let link = format!("[{}](inline://chat?id={chat_id})", link_text(&title));
        // The work resumes the session on the first message here, after the
        // import (one pass at a time per thread).
        self.pin_permissions(chat_id).await;
        let mode = self.effective_mode(None);
        let work = super::work::spawn(
            self.agent.clone(),
            chat_id,
            Known {
                native: Some(session),
                ..Known::default()
            },
            mode,
            self.thread_settings
                .get(&chat_id)
                .cloned()
                .unwrap_or_default(),
        );
        let work_id = work.agent_session_id.clone();
        self.works.insert(chat_id, work);
        // A long conversation takes a moment; the bridge keeps answering.
        let agent = self.agent.clone();
        tokio::spawn(async move {
            let imported = super::import::pass(&agent, chat_id, Some(&folder)).await;
            if let Ok(Some(pass)) = &imported {
                super::work::learn_session_id(&work_id, pass.agent_session_id);
            }
            let answer = match imported {
                Ok(_) => {
                    format!("Opened {link} with its conversation. Continue it there.{missing}")
                }
                Err(error) => {
                    log::warn!(target: "inline::bridge::v2", "import failed chat={chat_id}: {error}");
                    match agent.ledger.import_of(chat_id) {
                        Ok(None) => format!("Couldn't open {link}: {error}."),
                        _ => format!(
                            "Opened {link}, but its conversation is still coming in ({error}). {} keeps trying.",
                            agent.agent_name
                        ),
                    }
                }
            };
            if let Err(error) = api::send_doc(
                &agent.bot,
                agent.dm_chat_id,
                Some(reply_to),
                &super::doc::Doc::markdown(&answer),
                None,
                Notify::Normal,
            )
            .await
            {
                log::warn!(target: "inline::bridge::v2", "open reply failed: {error}")
            }
        });
        Ok(())
    }

    /// The thread that already has this native session, by this bridge's
    /// record or Inline's.
    async fn thread_of(&self, session: &ProviderSessionId) -> Result<Option<i64>, String> {
        if let Ok(Some(record)) = self.agent.ledger.import_by_session(session.as_str()) {
            return Ok(Some(record.chat_id));
        }
        let was = self.agent.ledger.session_was(session.as_str());
        let named = was.map_err(|error| error.to_string())?;
        let result = self
            .connect_session(proto::ConnectAgentSessionInput {
                peer_id: None,
                bot_user_id: self.config.bot_user_id,
                provider: self.agent.provider as i32,
                instance_ref: self.config.installation_id.clone(),
                session_ref: named.unwrap_or_else(|| session.to_string()),
                ..Default::default()
            })
            .await?;
        let peer = result
            .agent_session
            .and_then(|session| session.peer_id)
            .and_then(|peer| peer.r#type);
        Ok(match peer {
            Some(proto::peer::Type::Chat(chat)) => Some(chat.chat_id),
            Some(proto::peer::Type::User(_)) | None => None,
        })
    }

    /// One session connect from the run loop, bounded: the loop serves every
    /// chat, so a call that never answers must not hold it.
    async fn connect_session(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> Result<proto::ConnectAgentSessionResult, String> {
        match tokio::time::timeout(WORK_LOOKUP_PATIENCE, self.agent.owner.connect(input)).await {
            Ok(result) => result,
            Err(_) => Err("Inline did not answer in time".to_owned()),
        }
    }

    /// Imported threads that are idle catch up with turns taken in the
    /// native app since, so they read in order when someone comes back.
    fn catch_up_idle_imports(&mut self) {
        if self
            .catch_up
            .as_ref()
            .is_some_and(|catch_up| !catch_up.is_finished())
        {
            return;
        }
        let Ok(imports) = self.agent.ledger.imports() else {
            return;
        };
        let now = Instant::now();
        let due = self.catch_up_due.lock().expect("catch-up").clone();
        let idle: Vec<_> = imports
            .into_iter()
            .filter(|record| due.get(&record.chat_id).is_none_or(|due| *due <= now))
            .filter(|record| {
                self.works.get(&record.chat_id).is_none_or(|work| {
                    work.task.is_finished()
                        || matches!(*work.phase.borrow(), WorkPhase::None | WorkPhase::Idle)
                })
            })
            .map(|record| {
                // A work holding the session open, which must reopen it to
                // see turns that arrive from elsewhere.
                let work = self
                    .works
                    .get(&record.chat_id)
                    .filter(|work| !work.task.is_finished())
                    .map(|work| (work.tx.clone(), work.agent_session_id.clone()));
                (
                    record.clone(),
                    self.thread_settings
                        .get(&record.chat_id)
                        .and_then(|settings| settings.folder.clone()),
                    work,
                )
            })
            .collect();
        if idle.is_empty() {
            return;
        }
        let agent = self.agent.clone();
        let due = self.catch_up_due.clone();
        self.catch_up = Some(tokio::spawn(async move {
            for (record, folder, work) in idle {
                let started = Instant::now();
                let pass = tokio::time::timeout(
                    Duration::from_secs(60),
                    super::import::pass(&agent, record.chat_id, folder.as_deref()),
                )
                .await;
                let quiet = match &pass {
                    Ok(Ok(Some(pass))) => pass
                        .updated_at
                        .is_none_or(|at| now_seconds() - at > IMPORT_QUIET_AFTER),
                    _ => true,
                };
                let wait = match quiet {
                    true => IMPORT_QUIET_CATCH_UP,
                    false => Duration::ZERO,
                }
                .max(started.elapsed() * IMPORT_COST_SHARE);
                due.lock()
                    .expect("catch-up")
                    .insert(record.chat_id, Instant::now() + wait);
                if let (Ok(Ok(Some(pass))), Some((_, work_id))) = (&pass, &work) {
                    super::work::learn_session_id(work_id, pass.agent_session_id);
                }
                match pass {
                    // Turns came in from another client: a session this
                    // bridge still holds open would answer without them, so
                    // it lets go quietly and the next message resumes it
                    // from what is on disk.
                    Ok(Ok(Some(pass))) if pass.created > 0 => {
                        if let Some((work, _)) = work {
                            let (reply, _) = oneshot::channel();
                            let _ = work
                                .send(Command::Control {
                                    control: Control::Release(ReleaseCause::Stale),
                                    actor: agent.owner_user_id,
                                    reply,
                                })
                                .await;
                        }
                    }
                    Ok(Ok(_)) => {}
                    Ok(Err(error)) => {
                        log::warn!(target: "inline::bridge::v2", "import catch-up failed chat={}: {error}", record.chat_id)
                    }
                    Err(_) => {
                        log::warn!(target: "inline::bridge::v2", "slow step=import_catch_up chat={}", record.chat_id)
                    }
                }
            }
        }));
    }

    /// Whether the reply is settled: posted, or refused for good.
    async fn reply_markdown(&self, chat_id: i64, message_id: i64, text: &str) -> bool {
        match api::send_doc(
            &self.agent.bot,
            chat_id,
            Some(message_id),
            &super::doc::Doc::markdown(text),
            None,
            Notify::Normal,
        )
        .await
        {
            Ok(_) => true,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "reply failed: {error}");
                !matches!(error.failure(), api::Failure::Retry(_))
            }
        }
    }

    /// The session `/fork` forks here: the work's own when it runs, else the
    /// one Inline records for the thread.
    async fn fork_source(&mut self, chat_id: i64) -> Option<(ProviderSessionId, Option<TurnId>)> {
        if self.agent.ledger.starts_empty(chat_id).ok()? {
            return None;
        }
        if let Some(point) = self
            .works
            .get(&chat_id)
            .filter(|work| !work.task.is_finished())
            .and_then(WorkHandle::fork_point)
        {
            return Some(point);
        }
        let result = self
            .agent
            .owner
            .lookup(proto::GetAgentSessionInput {
                peer_id: Some(chat_peer(chat_id)),
                bot_user_id: self.config.bot_user_id,
                ..Default::default()
            })
            .await
            .ok()?;
        session_now(&self.agent.ledger, result.connection?.session_ref)
            .ok()
            .map(|session| (session, None))
            .or_else(|| self.v1_session(chat_id).map(|(session, _)| (session, None)))
    }

    /// `/new`: a new Inline thread under this chat with a fresh native session.
    /// `/fork`: one whose session forks this thread's conversation so far;
    /// this thread and its session go on unchanged. `/btw`: a fork that only
    /// answers a question. `message` brings the files sent with the command.
    async fn new_thread(
        &mut self,
        group: &GroupMessage,
        message: Option<&MessageRecord>,
        grants: Grants,
        participation: Option<proto::AgentParticipation>,
        kind: NewThread,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        if !grants.permits(Operation::StartWork) {
            return Ok(());
        }
        let fork = kind != NewThread::Fresh;
        let task = group
            .text
            .trim_start()
            .trim_start_matches('/')
            .split_once(char::is_whitespace)
            .map(|(_, rest)| rest.trim().to_owned())
            .unwrap_or_default();
        if kind == NewThread::Aside && (self.config.acp || task.is_empty()) {
            let agent = &self.config.agent_name;
            let answer = match self.config.acp {
                true => format!(
                    "{agent} can't look back at this conversation from another thread. Use /queue to ask after this turn."
                ),
                false => "Write your question after /btw.".to_owned(),
            };
            self.reply(group.chat_id, group.message_id, &answer).await;
            return Ok(());
        }
        let fork_point = if fork {
            match self.fork_source(group.chat_id).await {
                Some(point) => Some(point),
                None => {
                    self.reply(
                        group.chat_id,
                        group.message_id,
                        match kind {
                            NewThread::Aside => {
                                "There's nothing here to look back at yet. Send your question as a message."
                            }
                            _ => {
                                "There's no session here to fork yet. Send a message first, or use /new."
                            }
                        },
                    )
                    .await;
                    return Ok(());
                }
            }
        } else {
            None
        };
        let created = self
            .agent
            .bot
            .create_reply_thread(CreateReplyThreadRequest {
                parent_chat_id: InlineId::new(group.chat_id),
                parent_message_id: Some(InlineId::new(group.message_id)),
                title: match kind {
                    NewThread::Fresh => None,
                    NewThread::Fork => Some(format!("{} fork", self.config.agent_name)),
                    NewThread::Aside => Some(question_title(&task)),
                },
                description: None,
                emoji: None,
                participants: Vec::new(),
                agent_context: None,
            })
            .await?;
        let chat_id = created.chat_id.get();
        self.own_threads.insert(chat_id, true);
        if let Some(album) = message.and_then(|message| message.metadata.grouped_id) {
            self.opening_albums.insert(group.chat_id, (album, chat_id));
        }
        // The new thread keeps its parent's model, reasoning, permissions
        // and folder. A fork works where its session did, so it resumes there.
        if let Some(mut settings) = self.parent_settings(group.chat_id, chat_id, fork)? {
            // As in Codex's side chats: a question is no long work.
            if kind == NewThread::Aside && settings.effort.as_deref() == Some("persistent") {
                settings.effort = None;
            }
            self.thread_settings.insert(chat_id, settings);
            self.save_thread(chat_id);
        }
        if fork {
            // Claude Code's plan mode is kept beside the settings.
            let ledger = &self.agent.ledger;
            if ledger.thread_plans(group.chat_id)? {
                ledger.save_thread_plans(chat_id, true)?;
            }
        }
        if kind == NewThread::Aside {
            self.agent.ledger.save_aside(chat_id)?;
        }
        if kind == NewThread::Fork {
            let text = format!(
                "Forked from [this conversation](inline://chat?id={}). Continue here; the original goes on there.",
                group.chat_id
            );
            if let Err(error) = api::send_doc(
                &self.agent.bot,
                chat_id,
                None,
                &super::doc::Doc::markdown(&text),
                None,
                Notify::Silent,
            )
            .await
            {
                log::warn!(target: "inline::bridge::v2", "fork notice failed: {error}");
            }
        }
        // The whole conversation so far, as the apps fork it: a point inside
        // it needs `--resume-session-at`, which newer Claude Code hides.
        let known = match fork_point {
            Some((session, _)) => {
                // Made at the first message there, also after a restart.
                self.agent.ledger.save_copy_of(chat_id, session.as_str())?;
                Known {
                    fork_from: Some(session),
                    ..Known::default()
                }
            }
            None => Known::default(),
        };
        self.pin_permissions(chat_id).await;
        let mode = self.effective_mode(participation.as_ref());
        self.works.insert(
            chat_id,
            super::work::spawn(
                self.agent.clone(),
                chat_id,
                known,
                mode,
                self.thread_settings
                    .get(&chat_id)
                    .cloned()
                    .unwrap_or_default(),
            ),
        );
        let mut content = InputContent {
            text: task,
            envelope: Some(envelope_of(group, self.config.owner_user_id)),
            ..InputContent::default()
        };
        if let Some(sent) = message.and_then(|message| {
            crate::bridge::runtime::normalize_inbound_content(
                &message.content,
                &message.metadata.entities,
                self.config.bot_user_id,
            )
        }) {
            content.attachments = sent.attachments;
        }
        if content.text.is_empty() && content.attachments.is_empty() {
            return Ok(());
        }
        let id = input_id(
            self.config.bot_user_id,
            group.chat_id,
            group.message_id,
            "new",
        );
        if let Begin::Seen(_) =
            self.agent
                .ledger
                .begin(&id, chat_id, group.message_id, group.author.user_id)?
        {
            return Ok(());
        }
        let input = Input {
            id: InputId::new(id)?,
            content,
            origin: origin_of(group, self.config.owner_user_id),
            delivery: Delivery::Turn,
        };
        let pending = PendingInput {
            id: input.id.clone(),
            sender: UserId(group.author.user_id),
            required: Operation::StartWork,
        };
        // `/new` starts the work in its own thread.
        self.hand_over(chat_id, input, pending, group.message_id, false, None)
            .await
    }

    async fn list_files(
        &mut self,
        chat_id: i64,
        actor: i64,
        operation: i32,
        agent_session_id: Option<i64>,
        query: FileQuery<'_>,
    ) -> proto::BotFilesystemResponse {
        use proto::bot_filesystem_response::Result as Reply;
        let problem = |message: &str| proto::BotFilesystemResponse {
            result: Some(Reply::Problem(message.to_owned())),
        };
        if operation != 3 {
            return problem("Browsing this machine is not available for this agent yet.");
        }
        if !self
            .access
            .grants(actor)
            .await
            .permits(Operation::StartWork)
        {
            return problem("You don't have access to this agent's files.");
        }
        let known = self
            .works
            .iter()
            .find(|(chat, work)| match agent_session_id {
                Some(id) => work.agent_session_id() == Some(id),
                None => **chat == chat_id,
            })
            .map(|(chat, _)| *chat);
        let Some(work_chat) = known else {
            return problem("This work is not open on this machine.");
        };
        let folder = self.thread_folder(work_chat);
        let path = query.path.to_owned();
        let after = query.after.to_owned();
        let text = query.query.map(str::to_owned);
        let limit = query.limit.unwrap_or(50).clamp(1, 200) as usize;
        match tokio::task::spawn_blocking(move || {
            crate::bridge::filesystem::work_files_listing(
                &folder,
                &path,
                text.as_deref(),
                &after,
                limit,
            )
        })
        .await
        {
            Ok(Ok(listing)) => proto::BotFilesystemResponse {
                result: Some(Reply::Listing(listing)),
            },
            Ok(Err(message)) => problem(message),
            Err(_) => problem("Listing the files failed."),
        }
    }
}

// ---------------------------------------------------------------
// Buttons of agent blocks (see `blocks`)
// ---------------------------------------------------------------

impl Runtime {
    /// A Codex plan card: Approve leaves Plan mode and sends "Implement the
    /// plan." as the person, as Codex's own app does; Keep planning only
    /// records the choice. A card already decided or replaced by a newer
    /// plan does nothing.
    async fn on_plan(
        &mut self,
        interaction_id: i64,
        chat_id: i64,
        message_id: i64,
        actor: i64,
        approve: bool,
    ) -> Option<String> {
        if !self.access.grants(actor).await.permits(Operation::Steer) {
            return Some(NO_ACCESS.to_owned());
        }
        let doc = match self.claim_card(chat_id, message_id).await {
            Ok(doc) => doc,
            Err(toast) => return toast,
        };
        let name = self.agent.names.of(actor).await;
        if !approve {
            self.decide(
                chat_id,
                message_id,
                doc,
                blocks::DecisionState::Declined,
                actor,
                None,
                &format!("Kept planning ({name})"),
            )
            .await;
            return None;
        }
        // Out of Plan mode before the input, which the work delivers in
        // order; back in it if the input is refused, since the card stays.
        let left_plan = self.works.contains_key(&chat_id);
        if left_plan {
            let _ = self
                .ask(chat_id, |reply| Command::Session {
                    op: SessionOp::Mode("default".to_owned()),
                    reply,
                })
                .await;
        }
        let refused = self
            .on_widget_call(
                interaction_id,
                chat_id,
                message_id,
                actor,
                blocks::plan_proposal::IMPLEMENT_MESSAGE,
            )
            .await;
        if refused.is_some() {
            if left_plan {
                let _ = self
                    .ask(chat_id, |reply| Command::Session {
                        op: SessionOp::Mode("plan".to_owned()),
                        reply,
                    })
                    .await;
            }
            self.agent.release_decision(chat_id, message_id);
            return refused;
        }
        self.decide(
            chat_id,
            message_id,
            doc,
            blocks::DecisionState::Accepted,
            actor,
            None,
            &format!("Approved by {name}"),
        )
        .await;
        None
    }

    /// A suggested task: Start runs it as `spawn_thread` would, with the
    /// title and brief the card holds; Dismiss declines it. A card already
    /// started or dismissed does nothing.
    async fn on_task(
        &mut self,
        chat_id: i64,
        message_id: i64,
        actor: i64,
        start: bool,
    ) -> Option<String> {
        if !self
            .access
            .grants(actor)
            .await
            .permits(Operation::StartWork)
        {
            return Some(NO_ACCESS.to_owned());
        }
        let doc = match self.claim_card(chat_id, message_id).await {
            Ok(doc) => doc,
            Err(toast) => return toast,
        };
        let name = self.agent.names.of(actor).await;
        if !start {
            self.decide(
                chat_id,
                message_id,
                doc,
                blocks::DecisionState::Declined,
                actor,
                None,
                &format!("Dismissed by {name}"),
            )
            .await;
            return None;
        }
        let Some((title, brief)) = blocks::task::read(&doc) else {
            self.agent.release_decision(chat_id, message_id);
            return Some("This suggestion is no longer available.".to_owned());
        };
        let task = SpawnTask {
            brief: brief.unwrap_or_else(|| title.clone()),
            title,
            model: None,
            reasoning: None,
            project: None,
            fork: false,
            // A retried press finds the task the first one started.
            call_id: format!("suggested-{chat_id}-{message_id}"),
        };
        let started = match self.spawn_task(chat_id, task).await {
            Ok(result) if result.success => serde_json::from_str::<Value>(&result.content)
                .ok()
                .and_then(|result| result["chat_id"].as_i64()),
            Ok(result) => {
                self.agent.release_decision(chat_id, message_id);
                return Some(result.content);
            }
            Err(error) => {
                self.agent.release_decision(chat_id, message_id);
                return Some(error);
            }
        };
        self.decide(
            chat_id,
            message_id,
            doc,
            blocks::DecisionState::Accepted,
            actor,
            started,
            &format!("Started by {name}"),
        )
        .await;
        None
    }

    /// A next-step answer: given to the agent as the person's reply to the
    /// box, which then loses its buttons. A box already answered does
    /// nothing.
    async fn on_next_step(
        &mut self,
        interaction_id: i64,
        chat_id: i64,
        message_id: i64,
        actor: i64,
        label: &str,
    ) -> Option<String> {
        let doc = match self.claim_card(chat_id, message_id).await {
            Ok(doc) => doc,
            Err(toast) => return toast,
        };
        let refused = self
            .on_widget_call(interaction_id, chat_id, message_id, actor, label)
            .await;
        if refused.is_some() {
            self.agent.release_decision(chat_id, message_id);
            return refused;
        }
        let name = self.agent.names.of(actor).await;
        self.decide(
            chat_id,
            message_id,
            doc,
            blocks::DecisionState::Accepted,
            actor,
            None,
            &format!("{label} (answered by {name})"),
        )
        .await;
        None
    }

    /// Opens the threads whose work goes on by itself. Tried again when Inline
    /// can't be reached yet.
    async fn open_what_goes_on(&mut self) {
        for chat_id in std::mem::take(&mut self.not_recovered) {
            if let Err(error) = self.ensure_work(chat_id, None).await {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} cannot go on: {error}");
                if !matches!(error.downcast_ref(), Some(LookupError::Final(_))) {
                    self.not_recovered.insert(chat_id);
                }
                continue;
            }
            self.refresh_mode(chat_id).await;
        }
    }

    /// Whose account the agent uses here is the owner's to say.
    fn sign_in(&self, chat_id: i64, card: i64, actor: i64) -> Option<String> {
        if actor != self.config.owner_user_id || chat_id != self.config.dm_chat_id {
            return Some(ONLY_THE_OWNER_SIGNS_IN.to_owned());
        }
        super::sign_in::SignIn::start(&self.agent, card);
        None
    }

    async fn sign_in_code(
        &self,
        chat_id: i64,
        card: i64,
        actor: i64,
        values: &[inline_client::FormValue],
    ) -> Option<String> {
        if actor != self.config.owner_user_id || chat_id != self.config.dm_chat_id {
            return Some(ONLY_THE_OWNER_SIGNS_IN.to_owned());
        }
        let code = values.iter().find_map(|value| match &value.value {
            Some(inline_client::FormFieldValue::Text(code)) => Some(code.trim()),
            _ => None,
        });
        let code = code.filter(|code| !code.is_empty());
        // Sent while the bridge was away, or the page is no longer the
        // agent's: a code works on its own page only.
        if !code.is_some_and(|code| self.agent.sign_in.code(card, code)) {
            super::sign_in::SignIn::ended(&self.agent, card).await;
        }
        None
    }

    /// `/login`, as Claude's own words tell people to type.
    async fn login(&self, chat_id: i64, user_id: i64) -> Option<String> {
        if user_id != self.config.owner_user_id {
            return Some(ONLY_THE_OWNER_SIGNS_IN.to_owned());
        }
        let card = super::sign_in::SignIn::ask(&self.agent, true).await;
        let agent = &self.config.agent_name;
        match card {
            None => Some("Couldn't start the sign-in. Try /login again.".to_owned()),
            Some(_) if chat_id == self.config.dm_chat_id => None,
            Some(_) => Some(format!("Sign in to {agent} in your direct chat with it.")),
        }
    }

    fn secrets_dir(&self) -> PathBuf {
        self.config.ledger_path.with_file_name("secrets")
    }

    /// The answer to a card that asks for a key: its `values`, or none when
    /// it was declined. Only the owner's counts: it ends up on their computer.
    async fn on_secret(
        &mut self,
        interaction_id: i64,
        chat_id: i64,
        message_id: i64,
        actor: i64,
        values: Option<&[inline_client::FormValue]>,
    ) -> Option<String> {
        use super::secrets;
        if actor != self.config.owner_user_id {
            return Some("Only the owner of this agent can answer this.".to_owned());
        }
        let Some(doc) = self.sent_doc(chat_id, message_id).await else {
            // The app sent its form and won't send it again.
            let say = (false, secrets::NOT_RECEIVED.to_owned());
            self.secret_cards.insert((chat_id, message_id), say);
            return Some(secrets::NOT_RECEIVED.to_owned());
        };
        let names = secrets::asked(&doc);
        if names.is_empty() || !self.agent.claim_decision(chat_id, message_id) {
            return None;
        }
        let saved = match values {
            None => Vec::new(),
            Some(values) => match secrets::save(&self.secrets_dir(), &names, values) {
                Ok(Some(saved)) => saved,
                failed => {
                    let problem = match failed {
                        Err(error) => {
                            log::warn!(target: "inline::bridge::v2", "chat={chat_id} a secret was not saved: {error}");
                            secrets::NOT_SAVED
                        }
                        Ok(_) => secrets::NOT_RECEIVED,
                    };
                    self.ask_secret_again(chat_id, message_id, doc, problem)
                        .await;
                    return Some(problem.to_owned());
                }
            },
        };
        let (told, outcome) = match values {
            Some(_) if saved.is_empty() => (secrets::told(&names, &saved), "Left empty"),
            Some(_) => (secrets::told(&names, &saved), "Saved on the computer"),
            None => (secrets::DECLINED.to_owned(), "Declined"),
        };
        // The work that asked can have moved into a subthread since.
        let moved = Some(self.task_now(chat_id));
        let call = WidgetCall {
            interaction_id,
            work: moved.filter(|now| *now != chat_id && !self.works.contains_key(&chat_id)),
        };
        let halted = self.agent.ledger.halted(call.work.unwrap_or(chat_id));
        // A No gives the agent nothing to do that Stop took away.
        let refused = if values.is_none() && halted {
            None
        } else {
            self.on_widget_call(call, chat_id, message_id, actor, &told)
                .await
        };
        if let Some(problem) = refused {
            secrets::forget(&saved);
            self.ask_secret_again(chat_id, message_id, doc, &problem)
                .await;
            return Some(problem);
        }
        self.show_secret(chat_id, message_id, doc, true, outcome)
            .await;
        None
    }

    async fn ask_secret_again(
        &mut self,
        chat_id: i64,
        message_id: i64,
        doc: super::doc::Doc,
        why: &str,
    ) {
        self.agent.release_decision(chat_id, message_id);
        self.show_secret(chat_id, message_id, doc, false, why).await;
    }

    /// Shows on a card that asks for a key what came of it, or `over` false,
    /// why it asks again. The next heartbeat tries again when Inline can't be
    /// reached.
    async fn show_secret(
        &mut self,
        chat_id: i64,
        message_id: i64,
        doc: super::doc::Doc,
        over: bool,
        say: &str,
    ) {
        let (doc, actions) = match over {
            true => (
                super::secrets::answered(&doc, say),
                Some(proto::MessageActions::default()),
            ),
            false => (super::secrets::asked_again(doc, say), None),
        };
        let edited = api::edit_doc(&self.agent.bot, chat_id, message_id, &doc, actions).await;
        match edited {
            Err(error) if matches!(error.failure(), api::Failure::Retry(_)) => {
                let card = (chat_id, message_id);
                self.secret_cards.insert(card, (over, say.to_owned()));
            }
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} card edit failed: {error}");
            }
            Ok(_) => {}
        }
    }

    async fn show_secrets(&mut self) {
        for ((chat_id, message_id), (over, say)) in std::mem::take(&mut self.secret_cards) {
            match self.read_doc(chat_id, message_id).await {
                Ok(Some(doc)) if !super::secrets::asked(&doc).is_empty() => {
                    self.show_secret(chat_id, message_id, doc, over, &say).await;
                }
                Err(error) if matches!(error.failure(), api::Failure::Retry(_)) => {
                    self.secret_cards.insert((chat_id, message_id), (over, say));
                }
                _ => {}
            }
        }
    }

    /// A decision card a button press may act on: still pending on Inline,
    /// and not being decided by an earlier press whose edit has not landed.
    /// The caller owns the claim and releases it if the action is refused.
    /// Otherwise the toast to answer with: none for a later press, which
    /// does nothing.
    async fn claim_card(
        &self,
        chat_id: i64,
        message_id: i64,
    ) -> Result<super::doc::Doc, Option<String>> {
        let Some(doc) = self.sent_doc(chat_id, message_id).await else {
            return Err(Some("This card couldn't be read. Try again.".to_owned()));
        };
        if !blocks::is_pending(&doc) || !self.agent.claim_decision(chat_id, message_id) {
            return Err(None);
        }
        Ok(doc)
    }

    /// One of this bot's messages as Inline holds it.
    async fn sent_doc(&self, chat_id: i64, message_id: i64) -> Option<super::doc::Doc> {
        self.read_doc(chat_id, message_id)
            .await
            .unwrap_or_else(|error| {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} reading a card failed: {error}");
                None
            })
    }

    async fn read_doc(
        &self,
        chat_id: i64,
        message_id: i64,
    ) -> api::ApiResult<Option<super::doc::Doc>> {
        #[cfg(test)]
        if let Some(doc) = self.cards.get(&(chat_id, message_id)) {
            return Ok(Some(doc.clone()));
        }
        let messages = api::get_messages(&self.agent.bot, chat_id, vec![message_id]).await?;
        let message = messages.iter().find(|message| message.id == message_id);
        Ok(message.map(blocks::message_doc))
    }

    /// Edits a claimed card (`doc`, as Inline held it when claimed) to its
    /// outcome and clears its buttons.
    #[allow(clippy::too_many_arguments)]
    async fn decide(
        &self,
        chat_id: i64,
        message_id: i64,
        mut doc: super::doc::Doc,
        state: blocks::DecisionState,
        actor: i64,
        started: Option<i64>,
        note: &str,
    ) {
        if !blocks::resolve(&mut doc, state, Some(actor), started, Some(note)) {
            return;
        }
        if let Err(error) = api::edit_doc(
            &self.agent.bot,
            chat_id,
            message_id,
            &doc,
            Some(proto::MessageActions::default()),
        )
        .await
        {
            log::warn!(target: "inline::bridge::v2", "chat={chat_id} card edit failed: {error}");
        }
    }
}

// ---------------------------------------------------------------
// The DM lead and its task subthreads (see `lead.rs`)
// ---------------------------------------------------------------

impl Runtime {
    async fn lead_request(&mut self, request: LeadRequest) {
        // The tool gave up waiting: acting now would surprise the lead, which
        // was told it may not have happened.
        let abandoned = match &request {
            LeadRequest::Spawn { reply, .. }
            | LeadRequest::Send { reply, .. }
            | LeadRequest::Stop { reply, .. }
            | LeadRequest::List { reply, .. }
            | LeadRequest::Wait { reply, .. }
            | LeadRequest::NotifyOwner { reply, .. } => reply.is_closed(),
            LeadRequest::State { .. } | LeadRequest::Report(_) => false,
        };
        if abandoned {
            return;
        }
        match request {
            LeadRequest::Spawn {
                caller,
                task,
                reply,
            } => {
                let result = match self.spawn_task(caller, task).await {
                    Ok(result) => result,
                    Err(error) => HostToolResult::failure(error),
                };
                let _ = reply.send(result);
            }
            LeadRequest::Wait {
                caller,
                targets,
                reply,
            } => {
                let targets: Vec<i64> = targets.into_iter().map(|it| self.task_now(it)).collect();
                if let Err(error) = self.lead_only(caller) {
                    let _ = reply.send(HostToolResult::failure(error));
                } else if let Some(result) = self.wait_now(caller, &targets) {
                    self.tell_waiter(caller, reply, result).await;
                } else {
                    self.waiters.retain(|(_, reply)| !reply.is_closed());
                    self.waiters.push((targets, reply));
                }
            }
            LeadRequest::Send {
                caller,
                target,
                text,
                mode,
                interrupt,
                call_id,
                reply,
            } => {
                let target = self.task_now(target);
                let result = match self
                    .send_to_task(caller, target, text, mode, interrupt, &call_id)
                    .await
                {
                    Ok(result) => result,
                    Err(error) => HostToolResult::failure(error),
                };
                let _ = reply.send(result);
            }
            LeadRequest::Stop {
                caller,
                target,
                reply,
            } => {
                let target = self.task_now(target);
                let result = match self.stop_task(caller, target).await {
                    Ok(result) => result,
                    Err(error) => HostToolResult::failure(error),
                };
                let _ = reply.send(result);
            }
            LeadRequest::List { caller, reply } => {
                let result = match self.list_tasks(caller) {
                    Ok(result) => result,
                    Err(error) => HostToolResult::failure(error),
                };
                let _ = reply.send(result);
            }
            LeadRequest::NotifyOwner {
                caller,
                text,
                call_id,
                reply,
            } => {
                let result = match self.notify_owner(caller, text, &call_id).await {
                    Ok(result) => result,
                    Err(error) => HostToolResult::failure(error),
                };
                let _ = reply.send(result);
            }
            LeadRequest::State {
                child_chat_id,
                state,
            } => self.task_state(child_chat_id, state).await,
            LeadRequest::Report(report) => self.task_report(report).await,
        }
    }

    /// The thread a task goes on in: its lead may know it by the one it was
    /// moved or forked out of.
    fn task_now(&self, target: i64) -> i64 {
        self.moved.get(&target).copied().unwrap_or(target)
    }

    /// A task with a turn running or its session still starting.
    fn task_running(&self, chat: i64) -> bool {
        self.works.get(&chat).is_some_and(|work| {
            !work.task.is_finished()
                && matches!(*work.phase.borrow(), WorkPhase::Running | WorkPhase::None)
        })
    }

    /// Whether a work goes on by itself, once the owner signed in.
    fn goes_on_later(&self, chat: i64) -> bool {
        let signed_out = self.agent.ledger.signed_out(chat).ok().flatten();
        signed_out.is_some_and(|it| !it.stopped)
    }

    /// Stops a task's running turn. Bounded, so one busy work never holds
    /// up every chat.
    async fn halt_task(&self, chat: i64, actor: i64) -> Option<String> {
        let phase = self.works.get(&chat).map(|work| *work.phase.borrow());
        match phase {
            Some(WorkPhase::Running) => {}
            Some(WorkPhase::Idle) if self.goes_on_later(chat) => {}
            Some(WorkPhase::None) => {
                return Some(
                    "It is still starting, so there is nothing to stop yet; its brief will run."
                        .to_owned(),
                );
            }
            _ => return Some("Nothing is running there.".to_owned()),
        }
        tokio::time::timeout(
            TASK_CONTROL_TIMEOUT,
            self.ask(chat, |reply| Command::Control {
                control: Control::StopTask,
                actor,
                reply,
            }),
        )
        .await
        .unwrap_or_else(|_| Some("The task did not answer in time.".to_owned()))
    }

    /// Records a task's status and shows it on the lead's card.
    async fn set_task_status(&mut self, child_chat_id: i64, status: &str) {
        let Ok(Some(child)) = self.agent.ledger.child(child_chat_id) else {
            return;
        };
        let _ = self.agent.ledger.set_child_status(child_chat_id, status);
        self.show_task_status(child_chat_id, &child, status).await;
    }

    /// The card follows the task while it runs. Its status stays "running"
    /// until its turn ends: a lead that waits for it goes on waiting.
    async fn task_state(&mut self, child_chat_id: i64, state: TaskState) {
        let Ok(Some(child)) = self.agent.ledger.child(child_chat_id) else {
            return;
        };
        let status = child.status.as_deref().unwrap_or(DIRECTED);
        match state {
            // One its lead stopped to give it something else goes on with that.
            TaskState::Stopped { by_lead: true } if !self.lead_stopped.contains(&child_chat_id) => {
            }
            TaskState::Stopped { by_lead } => {
                self.set_task_status(child_chat_id, "stopped").await;
                self.stopped_task(child_chat_id, &child, by_lead).await;
            }
            TaskState::Refused => {
                self.set_task_status(child_chat_id, "failed").await;
                let ledger = &self.agent.ledger;
                if ledger.awaited(child_chat_id) == Some(Awaited::Works) {
                    self.tell_lead(child_chat_id, &child, super::lead::REFUSED)
                        .await;
                    let ledger = &self.agent.ledger;
                    ledger.set_awaited(child_chat_id, Some(Awaited::Over));
                    self.go_on_after_tasks().await;
                }
            }
            // It goes on where it left off, and so does whoever waits for it.
            TaskState::CutOff => self.set_task_status(child_chat_id, CUT_OFF).await,
            TaskState::Running { directed: true } if status != DIRECTED => {
                self.set_task_status(child_chat_id, DIRECTED).await;
                let ledger = &self.agent.ledger;
                ledger.set_awaited(child_chat_id, Some(Awaited::Works));
            }
            TaskState::Running { .. } => {
                self.show_task_status(child_chat_id, &child, DIRECTED).await;
            }
            TaskState::Waits(why) => self.show_task_status(child_chat_id, &child, why).await,
            TaskState::Idle => self.show_task_status(child_chat_id, &child, status).await,
        }
        if matches!(
            state,
            TaskState::Stopped { .. } | TaskState::Refused | TaskState::CutOff
        ) {
            self.answer_waiters().await;
        }
    }

    /// A stopped task is over without a result. A lead that stopped it itself
    /// goes on without it. One a person stopped is only told: a Stop starts
    /// nothing, so when nothing else runs the lead waits for them.
    async fn stopped_task(&mut self, child_chat_id: i64, child: &ChildRecord, by_lead: bool) {
        let ledger = &self.agent.ledger;
        if ledger.awaited(child_chat_id) != Some(Awaited::Works) {
            return;
        }
        ledger.set_awaited(child_chat_id, None);
        if by_lead {
            self.go_on_after_tasks().await;
            return;
        }
        if ledger.tasks_over(child.lead_chat_id) {
            ledger.await_no_tasks(child.lead_chat_id);
        }
        self.tell_lead(child_chat_id, child, super::lead::STOPPED_BY_OWNER)
            .await;
    }

    /// The lead reads how a task ended that has no report of its own.
    async fn tell_lead(&mut self, child_chat_id: i64, child: &ChildRecord, how: &str) {
        let event = LeadEventRecord {
            event_id: uuid::Uuid::new_v4().to_string(),
            lead_chat_id: child.lead_chat_id,
            child_chat_id,
            text: super::lead::ended_text(&child.title, child_chat_id, how),
        };
        if let Err(error) = self.agent.ledger.add_lead_event(&event) {
            log::warn!(target: "inline::bridge::v2", "cannot keep how a task ended: {error}");
        }
        self.deliver_lead_events(child.lead_chat_id).await;
    }

    /// Once all the tasks the lead waits for are over it goes on by itself,
    /// as often as agents may answer each other without a person.
    async fn go_on_after_tasks(&mut self) {
        let lead = self.config.dm_chat_id;
        self.lead_left = false;
        if !self.agent.ledger.tasks_over(lead) {
            return;
        }
        if let Err(error) = self.ensure_work(lead, None).await {
            log::warn!(target: "inline::bridge::v2", "lead={lead} cannot go on: {error}");
            self.lead_left = true;
            return;
        }
        let scope = self.loop_scope(lead).await;
        if let LoopVerdict::CapReached {
            limit,
            notify_owners,
            ..
        } = self.loop_guards.record(scope, true)
        {
            if notify_owners {
                let text = format!(
                    "{} went on by itself {limit} times in a row here. It waits for you now.",
                    self.config.agent_name
                );
                self.loop_notice(lead, &text).await;
            }
            return;
        }
        if let Some(work) = self.works.get(&lead) {
            let _ = work.tx.send(Command::TasksOver).await;
        }
    }

    /// A task ended without an answer: a lead that waits for it goes on.
    async fn answer_waiters(&mut self) {
        let lead = self.config.dm_chat_id;
        for (targets, reply) in std::mem::take(&mut self.waiters) {
            match self.wait_now(lead, &targets) {
                Some(result) => self.tell_waiter(lead, reply, result).await,
                None => self.waiters.push((targets, reply)),
            }
        }
    }

    /// Answers a `wait_tasks` call. The results in it don't come again.
    async fn tell_waiter(
        &mut self,
        lead: i64,
        reply: oneshot::Sender<HostToolResult>,
        (result, told): (HostToolResult, Vec<LeadEventRecord>),
    ) {
        if reply.send(result).is_err() || told.is_empty() {
            return;
        }
        let tasks: Vec<i64> = told.iter().map(|event| event.child_chat_id).collect();
        self.agent.ledger.heard_from_tasks(lead, &tasks, false);
        for event in &told {
            let _ = self.agent.ledger.remove_lead_event(&event.event_id);
        }
        let heard = told.into_iter().map(|event| event.event_id).collect();
        if let Some(work) = self.works.get(&lead) {
            let _ = work.tx.send(Command::LeadHeard(heard)).await;
        }
    }

    async fn show_task_status(&mut self, child_chat_id: i64, child: &ChildRecord, status: &str) {
        let shown = self.agent.ledger.task_card(child_chat_id).ok().flatten();
        let mut shown = shown.or_else(|| child.status.clone());
        // After an edit that failed, nobody knows what the card says.
        let unsure = self.unshown_tasks.remove(&child_chat_id).is_some();
        let saved = self.agent.ledger.child(child_chat_id).ok().flatten();
        let differs = |shown: &str| {
            let saved = saved.as_ref();
            saved.is_some_and(|child| child.status.as_deref() != Some(shown))
        };
        if (unsure || shown.as_deref() != Some(status))
            && let Some(card) = child.card_message_id
        {
            let text = card_text(&self.config.agent_name, &child.title, child_chat_id, status);
            let edited = api::edit_markdown(&self.agent.bot, child.lead_chat_id, card, &text);
            match edited.await {
                Ok(()) => shown = Some(status.to_owned()),
                Err(error) => {
                    log::warn!(target: "inline::bridge::v2", "task card edit failed: {error}");
                    // A card that is gone needs no other try.
                    if matches!(error.failure(), api::Failure::Retry(_)) {
                        self.unshown_tasks.insert(child_chat_id, status.to_owned());
                        // It may have got through all the same.
                        if differs(status) {
                            shown = Some(status.to_owned());
                        }
                    } else {
                        shown = Some(status.to_owned());
                    }
                }
            }
        }
        // Kept while the card says something else than the task's status, for
        // a restart to put right.
        let differs = shown.filter(|shown| differs(shown));
        if let Err(error) = self
            .agent
            .ledger
            .save_task_card(child_chat_id, differs.as_deref())
        {
            log::warn!(target: "inline::bridge::v2", "task card not recorded: {error}");
        }
    }

    /// Tries the cards again whose last edit did not get through.
    async fn settle_task_cards(&mut self) {
        for (child_chat_id, status) in self.unshown_tasks.clone() {
            if let Ok(Some(child)) = self.agent.ledger.child(child_chat_id) {
                self.show_task_status(child_chat_id, &child, &status).await;
            } else {
                self.unshown_tasks.remove(&child_chat_id);
            }
        }
    }

    fn lead_only(&self, caller: i64) -> Result<(), String> {
        if caller == self.config.dm_chat_id {
            Ok(())
        } else {
            Err("Only the session in your owner's DM runs task subthreads.".to_owned())
        }
    }

    /// `spawn_thread`: a task subthread of the DM with a fresh session that
    /// inherits the lead's settings, the brief as its first visible message,
    /// and the lead's card in the DM.
    async fn spawn_task(&mut self, caller: i64, task: SpawnTask) -> Result<HostToolResult, String> {
        self.lead_only(caller)?;
        self.recent_spawns
            .retain(|_, (_, at)| at.elapsed() < SPAWN_RETRY_WINDOW);
        let key = (caller, task.title.clone(), task.brief.clone());
        if let Some((child, _)) = self.recent_spawns.get(&key) {
            return Ok(spawned(*child, &task.title, true));
        }
        let (fork_from, fork_at) = if task.fork {
            let (session, turn) = self
                .works
                .get(&caller)
                .and_then(WorkHandle::fork_point)
                .ok_or("Your session is not open here, so a task cannot fork it. Start it with a brief.")?;
            (Some(session), turn)
        } else {
            (None, None)
        };
        let running = self
            .agent
            .ledger
            .children(caller)
            .map_err(|error| format!("Could not read your tasks: {error}"))?
            .into_iter()
            .filter(|(chat, _)| self.task_running(*chat))
            .count();
        if running >= MAX_RUNNING_TASKS {
            return Err(format!(
                "{running} tasks are already running. Wait for one to finish, or stop one with stop_thread."
            ));
        }
        // Listing can start a harness process; only a choice needs it.
        let catalog = if task.model.is_some() || task.reasoning.is_some() || task.project.is_some()
        {
            self.catalog().await
        } else {
            Catalog::default()
        };
        let mut settings = self
            .thread_settings
            .get(&caller)
            .cloned()
            .unwrap_or_default();
        settings.folder = None;
        if let Some(model) = task.model.clone() {
            if !catalog.models.is_empty()
                && !catalog.models.iter().any(|option| option.value == model)
            {
                let models: Vec<&str> = catalog
                    .models
                    .iter()
                    .map(|option| option.value.as_str())
                    .collect();
                return Err(format!(
                    "Unknown model {model}. Models: {}.",
                    models.join(", ")
                ));
            }
            settings.model = Some(model);
        }
        if let Some(reasoning) = task.reasoning.clone() {
            let model = settings.model.as_deref();
            let option = catalog
                .models
                .iter()
                .find(|option| Some(option.value.as_str()) == model)
                .or_else(|| catalog.models.iter().find(|option| option.is_default));
            if let Some(option) = option
                && !option.reasoning.is_empty()
                && !option
                    .reasoning
                    .iter()
                    .any(|effort| effort.value == reasoning)
            {
                let efforts: Vec<&str> = option
                    .reasoning
                    .iter()
                    .map(|effort| effort.value.as_str())
                    .collect();
                return Err(format!(
                    "Unknown reasoning effort {reasoning} for {}. Efforts: {}.",
                    option.value,
                    efforts.join(", ")
                ));
            }
            settings.effort = Some(reasoning);
        }
        let folders = self.folders(&catalog);
        if let Some(project) = task.project.as_deref()
            && project != NO_PROJECT_ID
            && folders
                .as_ref()
                .and_then(|folders| folders.folder(project))
                .is_none()
        {
            let options = folders
                .map(|folders| {
                    folders
                        .options()
                        .into_iter()
                        .map(|folder| format!("{} ({})", folder.id, folder.label))
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            return Err(format!("Unknown project {project}. Projects: {options}."));
        }
        let created = self
            .agent
            .bot
            .create_reply_thread(CreateReplyThreadRequest {
                parent_chat_id: InlineId::new(caller),
                parent_message_id: None,
                title: Some(task.title.clone()),
                description: None,
                emoji: None,
                participants: Vec::new(),
                agent_context: None,
            })
            .await
            .map_err(|error| format!("Inline could not create the subthread: {error}"))?;
        let child = created.chat_id.get();
        self.own_threads.insert(child, true);
        self.recent_spawns.insert(key, (child, Instant::now()));
        // The task works in the project chosen for it, else the lead's; a
        // lead in No project gives it a No project folder of its own.
        let folder = match task.project.as_deref() {
            Some(project) => Some(self.chosen_folder(child, project, folders.as_ref())?),
            None => match self
                .thread_settings
                .get(&caller)
                .and_then(|settings| settings.folder.clone())
            {
                Some(folder) if workspaces::is_managed(&folder) => {
                    Some(workspaces::allocate(&self.config.agent_name, child)?)
                }
                folder => folder,
            },
        };
        settings.folder = folder;
        self.thread_settings.insert(child, settings);
        self.save_thread(child);
        self.pin_permissions(child).await;
        let settings = self
            .thread_settings
            .get(&child)
            .cloned()
            .unwrap_or_default();
        let card = api::send_markdown(
            &self.agent.bot,
            caller,
            None,
            &card_text(&self.config.agent_name, &task.title, child, "running"),
            crate::bridge::helpers::interaction_random_id("v2-lead-card", &task.call_id).get(),
        )
        .await
        .map_err(|error| log::warn!(target: "inline::bridge::v2", "task card failed: {error}"))
        .ok();
        self.agent
            .ledger
            .add_child(
                child,
                &ChildRecord {
                    lead_chat_id: caller,
                    lead_session_id: self
                        .works
                        .get(&caller)
                        .and_then(WorkHandle::agent_session_id),
                    title: task.title.clone(),
                    card_message_id: card,
                    status: Some(DIRECTED.to_owned()),
                },
            )
            .map_err(|error| format!("Could not record the task: {error}"))?;
        let mode = self.effective_mode(None);
        self.works.insert(
            child,
            super::work::spawn(
                self.agent.clone(),
                child,
                Known {
                    fork_from,
                    fork_at,
                    ..Known::default()
                },
                mode,
                settings,
            ),
        );
        if let Err(error) = self
            .direct_task(
                child,
                &format!("**Task**\n\n{}", task.brief),
                task.brief,
                Some(TASK_INSTRUCTIONS),
                Delivery::Turn,
                crate::bridge::helpers::interaction_random_id("v2-lead-task", &task.call_id).get(),
            )
            .await
        {
            // An empty task holds no slot; its thread stays for a retry by hand.
            if let Some(work) = self.works.remove(&child) {
                work.task.abort();
            }
            self.recent_spawns.retain(|_, (task, _)| *task != child);
            self.set_task_status(child, "failed to start").await;
            return Err(format!(
                "The task's thread {child} was created but its brief was not delivered: {error}"
            ));
        }
        self.agent.ledger.set_awaited(child, Some(Awaited::Works));
        Ok(spawned(child, &task.title, false))
    }

    /// Posts the lead's direction in a task's thread and gives it to its
    /// work as a message typed there would: a turn, or a steer of the
    /// running one.
    async fn direct_task(
        &mut self,
        chat: i64,
        visible: &str,
        text: String,
        instructions: Option<&str>,
        delivery: Delivery,
        // Stable per tool call, so a retry posts the same message.
        random_id: i64,
    ) -> Result<(), String> {
        let message_id = api::send_markdown(&self.agent.bot, chat, None, visible, random_id)
            .await
            .map_err(|error| format!("Inline could not post in the thread: {error}"))?;
        let id = input_id(self.config.bot_user_id, chat, message_id, "lead");
        let begun = self
            .agent
            .ledger
            .begin(&id, chat, message_id, self.config.owner_user_id)
            .map_err(|error| format!("Could not record the direction: {error}"))?;
        // A retried tool call posts the same message; it ran already.
        if let Begin::Seen(_) = begun {
            return Ok(());
        }
        self.ensure_work(chat, None)
            .await
            .map_err(|error| error.to_string())?;
        let mut content = InputContent::text(text);
        content.envelope = Some(inline_agent_bridge::harness::MessageEnvelope {
            chat_id: chat,
            message_id: Some(message_id),
            from_user_id: Some(self.config.bot_user_id),
            from: Some(self.config.agent_name.clone()),
            role: inline_agent_bridge::harness::SenderRole::Lead,
            place: inline_agent_bridge::harness::Place::WorkThread,
            reply_to_message_id: None,
            reply_to_user_id: None,
            sent_at: None,
        });
        if let Some(instructions) = instructions {
            content.context = Some(inline_agent_bridge::TurnContext {
                instructions: instructions.to_owned(),
                conversation: String::new(),
            });
        }
        let input = Input {
            id: InputId::new(id).map_err(|error| error.to_string())?,
            content,
            origin: inline_agent_bridge::harness::Origin::Agent {
                bot: UserId(self.config.bot_user_id),
                work: inline_agent_bridge::harness::WorkRef {
                    chat: inline_agent_bridge::harness::ChatId(self.config.dm_chat_id),
                    session: None,
                },
            },
            delivery,
        };
        let pending = PendingInput {
            id: input.id.clone(),
            // The lead acts for its owner.
            sender: UserId(self.config.owner_user_id),
            required: Operation::StartWork,
        };
        let work = self
            .works
            .get(&chat)
            .ok_or("The thread's work did not start.")?;
        work.tx
            .send(Command::Input {
                input: Box::new(input),
                pending,
                message_id,
                answer_reply: false,
                reply_to: None,
            })
            .await
            .map_err(|_| "The thread's work stopped. Try again.".to_owned())
    }

    /// The threads a lead may direct: its tasks and this agent's own work
    /// threads. Anywhere else it posts with send_message.
    async fn directable(&mut self, caller: i64, target: i64) -> Result<(), String> {
        self.lead_only(caller)?;
        if target == caller {
            return Err("That is this thread.".to_owned());
        }
        let task = matches!(self.agent.ledger.child(target), Ok(Some(_)));
        let own = task || {
            let own = self.is_own_thread(target).await;
            own.map_err(|error| error.to_string())?
        };
        if own {
            Ok(())
        } else {
            Err("Only your task subthreads and your own work threads take direction. Use send_message to post elsewhere.".to_owned())
        }
    }

    async fn send_to_task(
        &mut self,
        caller: i64,
        target: i64,
        text: String,
        mode: SendMode,
        interrupt: bool,
        call_id: &str,
    ) -> Result<HostToolResult, String> {
        self.directable(caller, target).await?;
        if mode == SendMode::Note {
            return self.note_task(target, text, call_id).await;
        }
        // Queue only means something while a turn runs.
        let running = self
            .works
            .get(&target)
            .is_some_and(|work| *work.phase.borrow() == WorkPhase::Running);
        let queued = mode == SendMode::Queue && running && !interrupt;
        let delivery = if queued {
            Delivery::Queue
        } else {
            Delivery::Turn
        };
        let interrupted = interrupt && running;
        if interrupted {
            let _ = self.halt_task(target, self.config.owner_user_id).await;
        }
        let visible = format!("**From the DM**\n\n{text}");
        let random_id = crate::bridge::helpers::interaction_random_id("v2-lead-send", call_id);
        let sent = self.direct_task(target, &visible, text, None, delivery, random_id.get());
        if let Err(error) = sent.await {
            // Nothing follows the turn it stopped, which may take a moment.
            if interrupted {
                self.lead_stopped.insert(target);
            }
            return Err(error);
        }
        self.lead_stopped.remove(&target);
        self.set_task_status(target, DIRECTED).await;
        self.agent.ledger.set_awaited(target, Some(Awaited::Works));
        Ok(HostToolResult::success(
            json!({
                "chat_id": target,
                "sent": true,
                "queued": queued,
            })
            .to_string(),
        ))
    }

    /// `send_to_thread` mode note: posted there, and context for the task's
    /// next turn without starting one (Codex's queue-only `send_message`).
    async fn note_task(
        &mut self,
        target: i64,
        text: String,
        call_id: &str,
    ) -> Result<HostToolResult, String> {
        let message_id = api::send_markdown(
            &self.agent.bot,
            target,
            None,
            &format!("**Note from the DM**\n\n{text}"),
            crate::bridge::helpers::interaction_random_id("v2-lead-note", call_id).get(),
        )
        .await
        .map_err(|error| format!("Inline could not post in the thread: {error}"))?;
        self.ensure_work(target, None)
            .await
            .map_err(|error| error.to_string())?;
        if let Some(work) = self.works.get(&target) {
            let _ = work
                .tx
                .send(Command::Passive {
                    message: ContextMessage {
                        message_id,
                        author_name: format!(
                            "{} (your lead in your owner's DM)",
                            self.config.agent_name
                        ),
                        role: ContextAuthorRole::Agent,
                        reply_to: None,
                        text,
                    },
                })
                .await;
        }
        Ok(HostToolResult::success(
            json!({"chat_id": target, "noted": true}).to_string(),
        ))
    }

    /// `wait_tasks` answered at once: a named task already finished, or
    /// nothing is running to wait for.
    fn wait_now(
        &self,
        lead: i64,
        targets: &[i64],
    ) -> Option<(HostToolResult, Vec<LeadEventRecord>)> {
        let children = self.agent.ledger.children(lead).unwrap_or_default();
        let running = |chat: i64| {
            children
                .iter()
                .any(|(child, record)| *child == chat && record.status.as_deref() == Some(DIRECTED))
        };
        // What they said and the lead hasn't read yet.
        let mut told = self.task_reports(lead);
        told.retain(|event| {
            targets.contains(&event.child_chat_id) && !running(event.child_chat_id)
        });
        let finished: Vec<Value> = targets
            .iter()
            .filter(|chat| !running(**chat))
            .filter_map(|chat| {
                children
                    .iter()
                    .find(|(child, _)| child == chat)
                    .map(|(child, record)| {
                        let mut finished = json!({
                            "chat_id": child,
                            "title": record.title,
                            "status": record.status,
                        });
                        let said: Vec<&str> = told
                            .iter()
                            .filter(|event| event.child_chat_id == *child)
                            .map(|event| event.text.as_str())
                            .collect();
                        if said.is_empty() {
                            finished["note"] = json!("Finished earlier; read its thread with get_messages for the answer.");
                        } else {
                            finished["report"] = json!(said.join("\n\n"));
                        }
                        finished
                    })
            })
            .collect();
        if !finished.is_empty() {
            return Some((json_result(&json!({"finished": finished})), told));
        }
        let any_running = if targets.is_empty() {
            children.iter().any(|(chat, _)| running(*chat))
        } else {
            targets.iter().any(|chat| running(*chat))
        };
        (!any_running).then(|| {
            let none = json!({
                "finished": [],
                "note": "None of those tasks is running.",
            });
            (json_result(&none), Vec::new())
        })
    }

    async fn stop_task(&mut self, caller: i64, target: i64) -> Result<HostToolResult, String> {
        self.directable(caller, target).await?;
        if !self.works.contains_key(&target) {
            return Ok(HostToolResult::success("Nothing is running there."));
        }
        self.lead_stopped.insert(target);
        let toast = self.halt_task(target, self.config.owner_user_id).await;
        if toast.is_none() {
            self.set_task_status(target, "stopped").await;
        }
        Ok(HostToolResult::success(
            toast.unwrap_or_else(|| "Stopped.".to_owned()),
        ))
    }

    /// `/stop` in the DM: the lead's running tasks stop too.
    async fn stop_tasks(&mut self, lead: i64, actor: i64) -> usize {
        self.agent.ledger.await_no_tasks(lead);
        let children = self.agent.ledger.children(lead).unwrap_or_default();
        let mut stopped = 0;
        for (chat, _) in children {
            let running = self
                .works
                .get(&chat)
                .is_some_and(|work| *work.phase.borrow() == WorkPhase::Running);
            if !running && !self.goes_on_later(chat) {
                continue;
            }
            self.lead_stopped.insert(chat);
            if self.halt_task(chat, actor).await.is_none() {
                self.set_task_status(chat, "stopped").await;
                stopped += 1;
            }
        }
        stopped
    }

    /// The DM lead's tasks and this agent's other works; any work may read
    /// it.
    fn list_tasks(&self, caller: i64) -> Result<HostToolResult, String> {
        let lead = self.config.dm_chat_id;
        let phase = |chat: &i64| {
            self.works
                .get(chat)
                .filter(|work| !work.task.is_finished())
                .map(|work| match *work.phase.borrow() {
                    WorkPhase::None => "starting",
                    WorkPhase::Idle => "idle",
                    WorkPhase::Running => "working",
                })
        };
        let children = self
            .agent
            .ledger
            .children(lead)
            .map_err(|error| format!("Could not read your tasks: {error}"))?;
        let tasks: Vec<Value> = children
            .iter()
            .map(|(chat, child)| {
                json!({
                    "chat_id": chat,
                    "title": child.title,
                    "link": format!("inline://chat?id={chat}"),
                    "state": phase(chat).unwrap_or("not loaded"),
                    "last_result": child.status,
                })
            })
            .collect();
        let others: Vec<Value> = self
            .works
            .keys()
            .filter(|chat| {
                **chat != lead
                    && **chat != caller
                    && !children.iter().any(|(child, _)| child == *chat)
            })
            .filter_map(|chat| {
                phase(chat).map(|state| {
                    json!({
                        "chat_id": chat,
                        "link": format!("inline://chat?id={chat}"),
                        "state": state,
                    })
                })
            })
            .collect();
        Ok(json_result(&json!({
            "tasks": tasks,
            "other_works": others,
            "hint": "Read a thread with get_messages; find others with list_my_threads or search_chats.",
        })))
    }

    /// `notify_owner`: a work outside the DM tells the owner there, and the
    /// lead sees it with its next input.
    async fn notify_owner(
        &mut self,
        caller: i64,
        text: String,
        call_id: &str,
    ) -> Result<HostToolResult, String> {
        let dm = self.config.dm_chat_id;
        if caller == dm {
            return Err("You are in your owner's DM already; answer here.".to_owned());
        }
        let title = self
            .agent
            .bot
            .chat_state(InlineId::new(caller))
            .await
            .ok()
            .and_then(|state| state.dialog)
            .and_then(|dialog| dialog.title)
            .map(|title| title.replace(['[', ']'], ""))
            .unwrap_or_else(|| "a thread".to_owned());
        let message_id = api::send_markdown(
            &self.agent.bot,
            dm,
            None,
            &format!("From [{title}](inline://chat?id={caller}):\n\n{text}"),
            crate::bridge::helpers::interaction_random_id("v2-notify-owner", call_id).get(),
        )
        .await
        .map_err(|error| format!("Inline could not post in your owner's DM: {error}"))?;
        let event = LeadEventRecord {
            event_id: report_event_id(
                self.config.bot_user_id,
                caller,
                &format!("notify-{message_id}"),
                "",
            ),
            lead_chat_id: dm,
            child_chat_id: caller,
            text: format!(
                "Note your work in inline://chat?id={caller} posted to your owner here (not a message from your owner):\n{text}"
            ),
        };
        if let Err(error) = self.agent.ledger.add_lead_event(&event) {
            log::warn!(target: "inline::bridge::v2", "cannot keep the owner note: {error}");
        }
        self.deliver_lead_events(dm).await;
        Ok(HostToolResult::success(
            json!({"chat_id": dm, "message_id": message_id}).to_string(),
        ))
    }

    /// A task's turn ended: its card shows it, and its lead hears it.
    async fn task_report(&mut self, report: TaskReport) {
        let Ok(Some(child)) = self.agent.ledger.child(report.child_chat_id) else {
            return;
        };
        self.set_task_status(report.child_chat_id, report.status())
            .await;
        // A lead waiting on this task takes the result in its running turn.
        if report.directed {
            self.waiters.retain(|(_, reply)| !reply.is_closed());
            if let Some(index) = self.waiters.iter().position(|(targets, _)| {
                targets.is_empty() || targets.contains(&report.child_chat_id)
            }) {
                let (_, reply) = self.waiters.remove(index);
                let finished = json!({"finished": [{
                    "chat_id": report.child_chat_id,
                    "title": child.title,
                    "status": report.status(),
                    "answer": report.answer,
                }]});
                if reply.send(json_result(&finished)).is_ok() {
                    if report.over() {
                        self.agent.ledger.set_awaited(report.child_chat_id, None);
                        self.go_on_after_tasks().await;
                    }
                    return;
                }
            }
        }
        let event = LeadEventRecord {
            event_id: report_event_id(
                self.config.bot_user_id,
                report.child_chat_id,
                &report.turn,
                report.answer.as_deref().unwrap_or_default(),
            ),
            lead_chat_id: child.lead_chat_id,
            child_chat_id: report.child_chat_id,
            text: if report.directed {
                report_text(&child.title, report.child_chat_id, &report)
            } else {
                note_text(&child.title, report.child_chat_id, report.status())
            },
        };
        if let Err(error) = self.agent.ledger.add_lead_event(&event) {
            log::warn!(target: "inline::bridge::v2", "cannot keep task report: {error}");
        }
        let ledger = &self.agent.ledger;
        if report.over() && ledger.awaited(report.child_chat_id) == Some(Awaited::Works) {
            ledger.set_awaited(report.child_chat_id, Some(Awaited::Over));
        }
        self.deliver_lead_events(child.lead_chat_id).await;
        self.go_on_after_tasks().await;
    }

    /// What tasks reported and their lead hasn't read yet, oldest first.
    fn task_reports(&self, lead: i64) -> Vec<LeadEventRecord> {
        let mut reports = self.agent.ledger.lead_events().unwrap_or_default();
        reports.retain(|event| event.lead_chat_id == lead);
        reports
    }

    /// The lead's work takes its pending reports; it runs them between its
    /// own turns.
    async fn deliver_lead_events(&mut self, lead: i64) {
        let events = self.task_reports(lead);
        if events.is_empty() {
            return;
        }
        if let Err(error) = self.ensure_work(lead, None).await {
            log::warn!(target: "inline::bridge::v2", "lead={lead} cannot take task reports: {error}");
            return;
        }
        if let Some(work) = self.works.get(&lead) {
            let _ = work.tx.send(Command::LeadReports(events)).await;
        }
    }
}

/// How long the lead's tools wait for a task's work to answer a control.
const TASK_CONTROL_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the same spawn_thread call returns the task it already started.
const SPAWN_RETRY_WINDOW: Duration = Duration::from_secs(120);

/// spawn_thread's answer for a started task.
fn spawned(child: i64, title: &str, again: bool) -> HostToolResult {
    let mut result = json!({
        "chat_id": child,
        "link": format!("inline://chat?id={child}"),
        "title": title,
        "note": "The task runs in its own session. Your owner sees its answer in the subthread and on your card. Once all your tasks are over you go on by yourself, with their results.",
    });
    if again {
        result["already_started"] = json!(true);
    }
    HostToolResult::success(result.to_string())
}
/// Characters of a reply thread's starting message given as context.
const ANCHOR_CHARS: usize = 2_000;

/// Join context with the thread's anchor first.
fn with_anchor(
    context: Option<inline_agent_bridge::TurnContext>,
    anchor: Option<String>,
) -> Option<inline_agent_bridge::TurnContext> {
    let Some(anchor) = anchor else {
        return context;
    };
    let mut context = context.unwrap_or(inline_agent_bridge::TurnContext {
        instructions: String::new(),
        conversation: String::new(),
    });
    context.conversation = if context.conversation.is_empty() {
        anchor
    } else {
        format!("{anchor}\n\n{}", context.conversation)
    };
    Some(context)
}

/// The most of a widget call's payload a turn shows: the server's own cap.
const MAX_WIDGET_PAYLOAD_BYTES: usize = 4 * 1024;

/// A press that says something to the agent, in the place of a message.
#[derive(Clone, Copy)]
struct WidgetCall {
    interaction_id: i64,
    /// The work it is for, when that is no longer the chat's own.
    work: Option<i64>,
}

impl From<i64> for WidgetCall {
    fn from(interaction_id: i64) -> Self {
        Self {
            interaction_id,
            work: None,
        }
    }
}

/// A widget call as the turn's text. Every part is the viewer's, so it is
/// untrusted input like any message they type; the payload is cut to 4 KiB.
fn widget_call_text(widget_id: &str, name: &str, payload: &[u8], message_id: i64) -> String {
    let clean = |text: &str| -> String {
        text.chars()
            .map(|character| {
                if character.is_control() {
                    ' '
                } else {
                    character
                }
            })
            .collect()
    };
    let full = String::from_utf8_lossy(payload);
    let mut end = full.len().min(MAX_WIDGET_PAYLOAD_BYTES);
    while !full.is_char_boundary(end) {
        end -= 1;
    }
    let mut payload = clean(full[..end].trim());
    if end < full.len() {
        payload.push('…');
    }
    let mut text = format!("[Widget call] {}", clean(name));
    if !payload.is_empty() {
        text.push(' ');
        text.push_str(&payload);
    }
    text.push_str(&format!(
        " (from the widget \"{}\" on message {message_id})",
        clean(widget_id)
    ));
    text
}

/// Why a widget call did not reach the agent, for the viewer's toast.
fn widget_call_refusal(decision: Option<IntakeDecision>) -> &'static str {
    use inline_agent_bridge::group::SkipReason;
    match decision {
        Some(
            IntakeDecision::Observe {
                reason: ObserveReason::NotGranted,
                ..
            }
            | IntakeDecision::Skip {
                reason: SkipReason::NotGranted,
            },
        ) => "You don't have access to ask this agent.",
        Some(IntakeDecision::Skip {
            reason: SkipReason::Muted | SkipReason::NotParticipating,
        }) => "This agent isn't taking requests in this thread.",
        Some(
            IntakeDecision::Observe {
                reason: ObserveReason::LoopCapReached,
                ..
            }
            | IntakeDecision::Skip {
                reason: SkipReason::LoopCapReached,
            },
        ) => "This agent has paused here for now.",
        _ => "This widget isn't connected to the agent here.",
    }
}

/// Text for a Markdown link label.
fn link_text(text: &str) -> String {
    text.replace(['[', ']'], "")
}

fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default()
}

fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

fn json_result(value: &Value) -> HostToolResult {
    HostToolResult::success(value.to_string())
}

struct FileQuery<'a> {
    path: &'a str,
    after: &'a str,
    query: Option<&'a str>,
    limit: Option<u32>,
}

/// A folder as people know it: its name, or No project.
fn folder_label(folder: &Path) -> String {
    workspaces::label(folder)
}

/// The text after `/name` (and an optional `@bot`), trimmed.
/// People the message mentions, in order.
fn mentioned_users(message: &GroupMessage) -> Vec<i64> {
    message
        .entities
        .iter()
        .filter_map(|entity| match entity {
            inline_agent_bridge::group::MessageEntity::Mention {
                target: inline_agent_bridge::group::Mention::User { user_id },
                ..
            } => Some(*user_id),
            _ => None,
        })
        .collect()
}

/// What a new thread's session knows of the thread it was asked in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NewThread {
    /// `/new`: nothing.
    Fresh,
    /// `/fork`: all of it, to go on with it.
    Fork,
    /// `/btw`: all of it, to answer a question.
    Aside,
}

/// A thread named after the question asked in it: its first line, or as many
/// whole words of it as fit.
fn question_title(question: &str) -> String {
    const FITS: usize = 60;
    let line = question.lines().next().unwrap_or_default().trim();
    if line.chars().count() <= FITS {
        return line.to_owned();
    }
    let cut: String = line.chars().take(FITS).collect();
    let words = cut.rsplit_once(char::is_whitespace);
    format!(
        "{}…",
        words.map_or(cut.as_str(), |(words, _)| words.trim_end())
    )
}

/// What a control in the apps does here, or the answer when it does nothing.
fn app_control(op: i32) -> Result<Control, &'static str> {
    match proto::AgentSessionControl::try_from(op) {
        Ok(proto::AgentSessionControl::Stop) => Ok(Control::Stop),
        // Older apps still show Resume where a thread was paused.
        Ok(proto::AgentSessionControl::Resume) => Err("Send a message to go on."),
        _ => Err("That control is not supported."),
    }
}

const ONLY_THE_OWNER_SIGNS_IN: &str = "Only the owner of this agent can sign it in.";

/// What someone who still types `/pause` or `/resume` reads.
const PAUSE_IS_GONE: &str = "There is no /pause any more. Use /stop, then send a message to go on.";
const RESUME_IS_GONE: &str = "There is no /resume any more. Send a message to go on.";

/// Commands Inline answers itself; the harness's own commands with these
/// names are not forwarded.
pub(crate) const INLINE_COMMANDS: &[&str] = &[
    "new",
    "fork",
    "btw",
    "login",
    "sessions",
    "stop",
    "pause",
    "resume",
    "release",
    "close",
    "terminal",
    "queue",
    "model",
    "reasoning",
    "permissions",
    "compact",
    "clear",
    "status",
    "help",
    "follow",
    "unfollow",
    "allowlist",
    "share",
    "unshare",
    "plan",
    "review",
    "undo",
];

fn native_operation_supported(
    vocabulary: Vocabulary,
    manifest: Option<&inline_agent_bridge::harness::CapabilityManifest>,
    kind: OpKind,
) -> bool {
    manifest.map_or(
        // Native harnesses learn their manifest when their first session
        // opens. An absent manifest must not remove Claude's existing UI.
        !matches!(
            vocabulary,
            Vocabulary::OpenCode
                | Vocabulary::Amp
                | Vocabulary::Antigravity
                | Vocabulary::Pi
                | Vocabulary::Grok
        ),
        |manifest| manifest.availability.op(kind).is_supported(),
    )
}

fn harness_command_candidate(
    vocabulary: Vocabulary,
    manifest: Option<&inline_agent_bridge::harness::CapabilityManifest>,
    name: &str,
) -> bool {
    if !INLINE_COMMANDS.contains(&name) {
        return true;
    }
    if !matches!(
        vocabulary,
        Vocabulary::OpenCode
            | Vocabulary::Amp
            | Vocabulary::Antigravity
            | Vocabulary::Pi
            | Vocabulary::Grok
    ) {
        return false;
    }
    let kind = match name {
        "compact" => OpKind::Compact,
        "clear" => OpKind::Clear,
        "plan" => OpKind::Mode,
        "review" => OpKind::Review,
        "undo" => OpKind::RewindFiles,
        _ => return false,
    };
    !native_operation_supported(vocabulary, manifest, kind)
}

/// A harness command as the person typed it, without Inline's `@bot` suffix.
fn harness_command_text(text: &str, bot_username: &str) -> String {
    let text = text.trim_start();
    let (command, rest) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
    let command = command
        .strip_suffix(&format!("@{bot_username}"))
        .unwrap_or(command);
    format!("{command} {}", rest.trim()).trim_end().to_owned()
}

/// `/help`: what this agent answers to.
fn downloads_stopped(count: usize) -> String {
    if count == 1 {
        "Stopped downloading the attached file.".to_owned()
    } else {
        format!("Stopped {count} messages still downloading.")
    }
}

pub(super) fn held_dropped(count: usize) -> String {
    if count == 1 {
        "Dropped the message that was still waiting.".to_owned()
    } else {
        // What people said to each other waited too, so no number.
        "Dropped the messages that were still waiting.".to_owned()
    }
}

/// Claude Code's own model was once listed as "default" too, which is no pick.
fn picked_model(vocabulary: Vocabulary, model: Option<String>) -> Option<String> {
    model.filter(|model| vocabulary != Vocabulary::Claude || model != "default")
}

/// Whether a stored message is a command that ends work. Who may send it is
/// checked when it is handled.
fn stops_work(event: &ClientEvent) -> bool {
    let ClientEvent::MessageStored { message } = event else {
        return false;
    };
    matches!(
        super::intake::command_name(message).as_deref(),
        Some("stop" | "release" | "close")
    )
}

/// Whether Inline answers a question about a chat again.
async fn answers(bot: &InlineClient, access: &Access, chat_id: i64, question: Question) -> bool {
    let error = match question {
        Question::Thread => api::get_chat(bot, chat_id).await.err(),
        Question::Participation => api::participations(bot, chat_id).await.err(),
        Question::Message(id) => api::get_messages(bot, chat_id, vec![id]).await.err(),
        Question::Access(user_id) => access.look_up(user_id).await.1,
    };
    error.is_none_or(|error| error.is_permanent())
}

/// One lookup of a thread's work, bounded.
async fn look_up(
    owner: &dyn OwnerCalls,
    input: proto::GetAgentSessionInput,
) -> Result<proto::GetAgentSessionResult, LookupError> {
    let error = match tokio::time::timeout(WORK_LOOKUP_PATIENCE, owner.lookup(input)).await {
        Ok(Ok(result)) => return Ok(result),
        Ok(Err(LookupError::Final(error))) => {
            log::warn!(target: "inline::bridge::v2", "work lookup refused: {error}");
            return Err(LookupError::Final(
                "Inline doesn't let it work in this chat. Its owner may not have access here."
                    .to_owned(),
            ));
        }
        Ok(Err(LookupError::Passing(error))) => error,
        Err(_) => "Inline did not answer in time".to_owned(),
    };
    Err(LookupError::Passing(format!(
        "could not look up this thread's work: {error}"
    )))
}

/// What a held chat waits for, in one try.
async fn look_up_held(
    agent: &Agent,
    access: &Access,
    chat_id: i64,
    input: proto::GetAgentSessionInput,
    left: &[i64],
) -> Result<HeldAnswer, LookupError> {
    let work = look_up(agent.owner.as_ref(), input).await?;
    let mut read = Vec::new();
    for &message_id in left {
        let message = read_message(&agent.bot, chat_id, message_id);
        match tokio::time::timeout(WORK_LOOKUP_PATIENCE, message).await {
            Ok(Ok(message)) => read.extend(message),
            // Not the bot's to read any more.
            Ok(Err(error)) if !matches!(error.failure(), api::Failure::Retry(_)) => {}
            _ => {
                return Err(LookupError::Passing(
                    "could not read this message again".to_owned(),
                ));
            }
        }
    }
    // They are taken again only once Inline answers all it takes to tell
    // whether they are for the agent.
    let mut questions = Vec::new();
    if !read.is_empty() && chat_id != agent.dm_chat_id {
        questions.extend([Question::Thread, Question::Participation]);
        for message in &read {
            questions.push(Question::Access(message.sender_id.get()));
            let replied = message.reply_to_message_id.map(InlineId::get);
            questions.extend(replied.map(Question::Message));
        }
    }
    for question in questions {
        let answered = answers(&agent.bot, access, chat_id, question);
        let answered = tokio::time::timeout(WORK_LOOKUP_PATIENCE, answered).await;
        if !matches!(answered, Ok(true)) {
            return Err(LookupError::Passing(
                "could not tell whether this is for the agent".to_owned(),
            ));
        }
    }
    Ok((work, read))
}

/// Tells the senders of messages left from a previous run that they were not
/// taken, and says whether all of them know by now.
async fn refuse_left(
    agent: &Agent,
    chat_id: i64,
    left: &mut Vec<i64>,
    error: &LookupError,
) -> bool {
    while let Some(&message_id) = left.first() {
        if !refuse(agent, chat_id, message_id, &error.to_string()).await {
            return false;
        }
        let id = input_id(agent.bot_user_id, chat_id, message_id, "direct");
        let _ = agent.ledger.set(&id, InputState::Failed);
        left.remove(0);
    }
    true
}

/// The session a thread goes on in: the one Inline names, or the one that took
/// its place when it was gone.
fn session_now(
    ledger: &Ledger,
    named: String,
) -> Result<ProviderSessionId, Box<dyn std::error::Error + Send + Sync>> {
    let now = ledger.session_now(&named)?;
    Ok(ProviderSessionId::new(now.unwrap_or(named))?)
}

/// What a chat said before a message, oldest first.
pub(super) struct Earlier {
    pub(super) page: inline_client::HistoryPage,
    pub(super) names: HashMap<i64, String>,
    pub(super) messages: Vec<ContextMessage>,
}

/// A chat's newest messages, or its newest before `before`, as untrusted
/// context for the agent. What was said before a `/clear` stays out.
pub(super) async fn earlier_messages(
    agent: &Agent,
    chat_id: i64,
    before: Option<i64>,
    limit: u32,
) -> Result<Earlier, api::ApiError> {
    let mut page = agent
        .bot
        .history(inline_client::HistoryRequest {
            chat_id: InlineId::new(chat_id),
            limit: Some(limit),
            before_message_id: before.map(InlineId::new),
            after_message_id: None,
        })
        .await
        .map_err(api::ApiError::from)?;
    let cleared_at = agent.ledger.cleared_at(chat_id).unwrap_or_default();
    let said = page.messages.len();
    page.messages
        .retain(|message| message.message_id.get() > cleared_at);
    page.has_more &= page.messages.len() == said;
    let mut names: HashMap<i64, String> = HashMap::new();
    for user in &page.users {
        let id = user.user_id.get();
        let name = user
            .display_name
            .clone()
            .or_else(|| user.first_name.clone())
            .or_else(|| user.username.clone());
        if let Some(name) = name {
            agent.names.remember(id, name.clone()).await;
            names.insert(id, name);
        }
    }
    let mut messages: Vec<ContextMessage> = page
        .messages
        .iter()
        .map(|message| context_message(agent, message, &names))
        .collect();
    messages.sort_by_key(|message| message.message_id);
    Ok(Earlier {
        page,
        names,
        messages,
    })
}

fn context_role(agent: &Agent, sender: i64, is_bot: bool) -> ContextAuthorRole {
    if sender == agent.bot_user_id {
        ContextAuthorRole::Me
    } else if sender == agent.owner_user_id {
        ContextAuthorRole::Owner
    } else if is_bot {
        ContextAuthorRole::Agent
    } else {
        ContextAuthorRole::Teammate
    }
}

fn context_message(
    agent: &Agent,
    message: &MessageRecord,
    names: &HashMap<i64, String>,
) -> ContextMessage {
    let sender = message.sender_id.get();
    ContextMessage {
        message_id: message.message_id.get(),
        author_name: names
            .get(&sender)
            .cloned()
            .unwrap_or_else(|| format!("user {sender}")),
        role: context_role(agent, sender, super::intake::is_agent_authored(message)),
        reply_to: message.reply_to_message_id.map(InlineId::get),
        text: super::intake::typed_text(message),
    }
}

/// One message as Inline has it now, unless it was deleted.
async fn read_message(
    bot: &InlineClient,
    chat_id: i64,
    message_id: i64,
) -> Result<Option<MessageRecord>, api::ApiError> {
    let page = bot
        .history(inline_client::HistoryRequest {
            chat_id: InlineId::new(chat_id),
            limit: Some(1),
            before_message_id: Some(InlineId::new(message_id + 1)),
            after_message_id: None,
        })
        .await?;
    let mut messages = page.messages.into_iter();
    Ok(messages.find(|message| message.message_id.get() == message_id))
}

/// A work's answer to a queued command, or why there is none to wait for.
type WorkAnswer = Result<oneshot::Receiver<Option<String>>, String>;

/// What people are told of a queued command. It is carried out in order either
/// way; a work still opening its session answers later.
async fn work_answer(chat_id: i64, agent_name: &str, answer: WorkAnswer) -> Option<String> {
    let answer = match answer {
        Ok(answer) => answer,
        Err(text) => return Some(text),
    };
    match tokio::time::timeout(WORK_ANSWER_TIMEOUT, answer).await {
        Ok(answer) => answer.unwrap_or(None),
        Err(_) => {
            log::warn!(target: "inline::bridge::v2", "slow step=work_answer chat={chat_id}");
            Some(format!(
                "{agent_name} is busy; this applies as soon as it's ready."
            ))
        }
    }
}

async fn answer_action(agent: &Agent, interaction_id: InlineId, toast: Option<String>) {
    let request = AnswerMessageActionRequest {
        interaction_id,
        toast,
    };
    if let Err(error) = agent.bot.answer_message_action(request).await {
        log::warn!(target: "inline::bridge::v2", "action answer failed: {error}");
    }
}

/// What a control ended besides the turn.
#[derive(Default)]
struct AlsoStopped {
    voice: usize,
    downloads: usize,
    held: usize,
    tasks: usize,
    /// One that still loads runs next.
    loads: bool,
}

impl AlsoStopped {
    /// The work's answer, with this added.
    fn told_with(&self, toast: Option<String>) -> Option<String> {
        let loading = || "Stopped. The message that is still loading runs next.".to_owned();
        let toast = toast.or_else(|| self.loads.then(loading));
        let toast = match toast {
            Some(toast) if self.voice > 0 && toast.starts_with("Nothing is running") => {
                Some(format!(
                    "Stopped waiting for {} voice message{}.",
                    if self.voice == 1 {
                        "the".to_owned()
                    } else {
                        self.voice.to_string()
                    },
                    plural(self.voice)
                ))
            }
            toast => toast,
        };
        let toast = match (self.downloads, toast) {
            (0, toast) => toast,
            (count, Some(toast)) if toast.starts_with("Nothing is running") => {
                Some(downloads_stopped(count))
            }
            (count, Some(toast)) => Some(format!("{toast} {}", downloads_stopped(count))),
            (count, None) => Some(downloads_stopped(count)),
        };
        let toast = match (self.held, toast) {
            (0, toast) => toast,
            (count, Some(toast)) if toast.starts_with("Nothing is running") => {
                Some(held_dropped(count))
            }
            (count, Some(toast)) => Some(format!("{toast} {}", held_dropped(count))),
            (count, None) => Some(held_dropped(count)),
        };
        match (self.tasks, toast) {
            (0, toast) => toast,
            (count, None) => Some(format!(
                "Also stopped {count} running task{}.",
                plural(count)
            )),
            (count, Some(toast)) if toast.starts_with("Nothing is running") => {
                Some(format!("Stopped {count} running task{}.", plural(count)))
            }
            (count, Some(toast)) => Some(format!(
                "{toast} Stopped {count} running task{}.",
                plural(count)
            )),
        }
    }
}

/// A short reply from the agent to one message.
/// Whether the reply is settled: posted, or refused for good.
async fn reply_as(agent: &Agent, chat_id: i64, message_id: i64, text: &str) -> bool {
    let random_id = rand::random::<i64>().abs().max(1);
    reply_once(agent, chat_id, message_id, text, random_id).await
}

/// Tells a message's sender that it was not taken. Said again it is the same
/// reply, so one that was slow to arrive never shows twice.
async fn refuse(agent: &Agent, chat_id: i64, message_id: i64, error: &str) -> bool {
    let text = format!("{} could not take this: {error}", agent.agent_name);
    let key = format!("{chat_id}:{message_id}");
    let random_id = crate::bridge::helpers::interaction_random_id("v2-not-taken", &key).get();
    reply_once(agent, chat_id, message_id, &text, random_id).await
}

async fn reply_once(
    agent: &Agent,
    chat_id: i64,
    message_id: i64,
    text: &str,
    random_id: i64,
) -> bool {
    let mut builder = DocBuilder::new();
    builder.paragraph(text);
    match api::send_doc_as(
        &agent.bot,
        chat_id,
        Some(message_id),
        &builder.finish(),
        None,
        Notify::Normal,
        random_id,
    )
    .await
    {
        Ok(_) => true,
        Err(error) => {
            log::warn!(target: "inline::bridge::v2", "reply failed: {error}");
            !matches!(error.failure(), api::Failure::Retry(_))
        }
    }
}

/// One chat's input waiting on file downloads. A task downloads each
/// input's files, then hands it to the work, in the order it came.
struct DownloadQueue {
    tx: mpsc::UnboundedSender<QueuedInput>,
    /// Input pushed and not yet handed to its work, with its message.
    waiting: Arc<std::sync::Mutex<Vec<(Input, i64)>>>,
    task: tokio::task::JoinHandle<()>,
}

struct QueuedInput {
    work: CommandSender,
    input: Input,
    pending: PendingInput,
    message_id: i64,
    answer_reply: bool,
    reply_to: Option<i64>,
    activity: crate::bridge::update_activity::Lease,
}

impl DownloadQueue {
    fn spawn(chat_id: i64, agent: Arc<Agent>, dir: PathBuf, agent_name: String) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<QueuedInput>();
        let waiting = Arc::new(std::sync::Mutex::new(Vec::<(Input, i64)>::new()));
        let left = waiting.clone();
        let task = tokio::spawn(async move {
            while let Some(queued) = rx.recv().await {
                let QueuedInput {
                    work,
                    mut input,
                    pending,
                    message_id,
                    answer_reply,
                    reply_to,
                    activity,
                } = queued;
                input.content.attachments =
                    crate::bridge::runtime::materialize_inbound_attachments(
                        &input.content.attachments,
                        &dir,
                    )
                    .await;
                let id = input.id.clone();
                let command = Command::Input {
                    input: Box::new(input),
                    pending,
                    message_id,
                    answer_reply,
                    reply_to,
                };
                let sent = work.send_leased(command, activity).await;
                // Only now may later input skip the queue. No await since the
                // send, so a cancel never discards input the work has.
                left.lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .retain(|(waiting, _)| waiting.id != id);
                if sent.is_err() {
                    let _ = agent.ledger.set(id.as_str(), InputState::Failed);
                    reply_as(
                        &agent,
                        chat_id,
                        message_id,
                        &format!(
                            "{agent_name} could not take this: the work stopped; send the message again"
                        ),
                    )
                    .await;
                }
            }
        });
        Self { tx, waiting, task }
    }

    /// Whether earlier input is still on its way to the work.
    fn busy(&self) -> bool {
        !self
            .waiting
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .is_empty()
    }

    /// Queues input behind what is already waiting; false if the task ended.
    fn push(&self, input: QueuedInput) -> bool {
        let queued = (input.input.clone(), input.message_id);
        let mut waiting = self
            .waiting
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if self.tx.send(input).is_err() {
            return false;
        }
        waiting.push(queued);
        true
    }

    /// Stops the downloads and drops the input still waiting, returning it.
    /// Its leases go with it.
    fn cancel(self) -> Vec<(Input, i64)> {
        self.task.abort();
        std::mem::take(
            &mut *self
                .waiting
                .lock()
                .unwrap_or_else(|error| error.into_inner()),
        )
    }
}

fn help_text(agent_name: &str, vocabulary: Vocabulary, acp: bool) -> String {
    if acp
        || matches!(
            vocabulary,
            Vocabulary::Amp | Vocabulary::Antigravity | Vocabulary::Pi | Vocabulary::Grok
        )
    {
        return format!(
            "{agent_name} commands:\n/status · current model and folder\n/model, /reasoning, /permissions · settings for this thread\n/stop · stop the current turn\n/new <task> · a new thread with a fresh session\n/follow, /unfollow · choose which messages to answer\n/share @name, /unshare @name · who may use me (owner)\n/release · close this session while preserving its history\nThe agent's advertised commands and installed skills work as you type them."
        );
    }
    let native = match vocabulary {
        Vocabulary::Codex => {
            "/plan, /plan off · Codex plan mode\n/review [branch] · Codex reviews your changes\nInstalled Codex skills work as /skill-name.\n"
        }
        Vocabulary::Claude => {
            "/plan · Claude plan mode\n/undo · undo the last turn's file changes\nClaude's own commands and skills work as you type them.\n"
        }
        Vocabulary::OpenCode => {
            "/plan, /plan off · OpenCode's plan agent, or back to build\n/undo · undo the last message, its answer and file changes\nOpenCode's own commands and skills work as you type them; /terminal opens this session in OpenCode alongside Inline.\n"
        }
        Vocabulary::Amp | Vocabulary::Antigravity | Vocabulary::Pi | Vocabulary::Grok => {
            unreachable!("ACP providers and Pi have capability-limited help above")
        }
    };
    let context = if vocabulary == Vocabulary::Claude {
        "/compact, /clear · shrink or reset the session's context"
    } else {
        "/compact · shrink the session's context"
    };
    let aside = match acp {
        true => "",
        false => "/btw <question> · ask in a new thread while the work here goes on\n",
    };
    let sessions = match vocabulary {
        Vocabulary::Codex | Vocabulary::Claude => {
            "/sessions [words] · open a session from this machine here, with its whole conversation (or paste its link or id)\n"
        }
        _ => "",
    };
    let login = match vocabulary {
        Vocabulary::Codex | Vocabulary::Claude => "/login · sign me in on my computer (owner)\n",
        _ => "",
    };
    format!(
        "{agent_name} commands:\n\
         /status · what I'm doing, my model and folder\n\
         /model, /reasoning, /permissions · change them for this thread\n\
         /stop · stop the current turn\n\
         /queue <message> · run it after the current turn\n\
         {context}\n\
         /new <task> · a new thread with a fresh session\n\
         /fork [message] · continue this conversation in a new thread; this one stays as it is\n\
         {aside}\
         {sessions}\
         /follow, /unfollow · answer every message in this thread, or only mentions and replies\n\
         /share @name, /unshare @name · who may use me (owner)\n\
         {login}\
         /release · let the session go; /terminal · continue it in a terminal\n\
         {native}"
    )
    .trim_end()
    .to_owned()
}

fn command_arguments<'a>(text: &'a str, name: &str) -> &'a str {
    let lower = text.to_ascii_lowercase();
    let Some(start) = lower.find(&format!("/{name}")) else {
        return "";
    };
    let rest = &text[start + name.len() + 1..];
    let rest = match rest.split_once(char::is_whitespace) {
        Some((token, after)) if token.starts_with('@') || token.is_empty() => after,
        Some((_, after)) => after,
        None => "",
    };
    rest.trim()
}

fn output_mode(mode: i32) -> OutputMode {
    match proto::AgentOutputMode::try_from(mode) {
        Ok(proto::AgentOutputMode::Friendly) => OutputMode::Friendly,
        _ => OutputMode::Detailed,
    }
}

/// A crash leaves its sessions as they last reported, such as "Working", though
/// the agent ended with the bridge. They are idle until this bridge runs
/// something in them. `revision` is from before it did, so whatever their works
/// report since wins.
async fn settle_left_sessions(bot: InlineClient, bot_user_id: i64, revision: i64) {
    let sessions = loop {
        match api::active_sessions(&bot).await {
            Ok(sessions) => break sessions,
            Err(error) if error.is_permanent() => {
                log::warn!(target: "inline::bridge::v2", "sessions left by the last run not read: {error}");
                return;
            }
            Err(_) => tokio::time::sleep(LEFT_SESSIONS_RETRY).await,
        }
    };
    for session in sessions {
        // OpenCode's own service goes on without the bridge. A usage limit or a
        // session open elsewhere can still be true. Only an older version could
        // pause, and that ended with it.
        let ran = session
            .state
            .as_ref()
            .is_some_and(|state| match state.run_state() {
                proto::AgentRunState::Paused => true,
                proto::AgentRunState::Working
                | proto::AgentRunState::Waiting
                | proto::AgentRunState::Stopping
                | proto::AgentRunState::Releasing => {
                    session.provider() != proto::AgentSessionProvider::OpenCode
                        && state.waiting_reason() != proto::AgentWaitingReason::Limit
                }
                _ => false,
            });
        if session.bot_user_id != bot_user_id || !ran {
            continue;
        }
        let idle = proto::AgentSessionState {
            run_state: proto::AgentRunState::Idle as i32,
            revision,
            ..Default::default()
        };
        while let Err(error) = api::update_session_state(&bot, session.id, idle.clone()).await {
            if error.is_permanent() {
                log::warn!(target: "inline::bridge::v2", "session {} left by the last run not settled: {error}", session.id);
                break;
            }
            tokio::time::sleep(LEFT_SESSIONS_RETRY).await;
        }
    }
}

/// Tries the allowlist import again while the failure is a passing one. The
/// server only imports into a bot with no grants yet, so a repeat after a
/// lost answer changes nothing.
async fn retry_allowlist_import(bot: InlineClient, user_ids: Vec<i64>) {
    let mut delay = ALLOWLIST_IMPORT_RETRY;
    for attempt in 1..=ALLOWLIST_IMPORT_ATTEMPTS {
        tokio::time::sleep(delay).await;
        match api::import_grants(&bot, user_ids.clone()).await {
            Ok(()) => return,
            Err(error) if error.is_permanent() || attempt == ALLOWLIST_IMPORT_ATTEMPTS => {
                log_allowlist_import_failure(&error);
                return;
            }
            Err(error) => {
                delay = (delay * 2).min(MAX_RECONNECT_DELAY);
                log_allowlist_import_deferred(&error, delay);
            }
        }
    }
}

/// The error's code comes first, so the bridge's error report groups by it
/// (`allowlist_import_failed_permission_denied`) even when the detail after
/// the colon is withheld.
fn log_allowlist_import_failure(error: &api::ApiError) {
    let code = error.log_code();
    log::warn!(target: "inline::bridge::v2", "allowlist import failed {code}: {error}");
}

/// A passing failure is not an error report: it says what happened and when
/// the next try is, without the word the report filter looks for.
fn log_allowlist_import_deferred(error: &api::ApiError, retry_in: Duration) {
    log::info!(
        target: "inline::bridge::v2",
        "allowlist import deferred ({}), retrying in {}s",
        error.code(),
        retry_in.as_secs()
    );
}

type HealthObserver = Box<dyn Fn(&RuntimeHealth) + Send + Sync>;

pub(crate) fn needs_sign_in(health: &RuntimeHealth) -> bool {
    matches!(
        health,
        RuntimeHealth::NeedsSetup {
            reason: SetupReason::SignIn
        }
    )
}

/// The fix a harness needing setup asks for, as the apps word it.
pub(crate) fn setup_text(health: &RuntimeHealth, agent_name: &str) -> Option<String> {
    runtime_status(health, agent_name)
        .1
        .and_then(|setup| setup.text)
}

/// What the apps show for the harness's health: online, or what to fix.
fn runtime_status(
    health: &RuntimeHealth,
    agent_name: &str,
) -> (proto::AgentRuntimeStatus, Option<proto::AgentRuntimeSetup>) {
    use proto::agent_runtime_setup::Reason;
    let RuntimeHealth::NeedsSetup { reason } = health else {
        return (proto::AgentRuntimeStatus::Online, None);
    };
    let (code, text, min_version) = match reason {
        SetupReason::UpdateRuntime { min_version, found } => (
            Reason::UpdateRuntime,
            match found {
                Some(found) => {
                    format!("Update {agent_name} to {min_version} or later (found {found}).")
                }
                None if min_version.is_empty() => {
                    format!("Update {agent_name} to its latest version.")
                }
                None => format!("Update {agent_name} to {min_version} or later."),
            },
            Some(min_version.clone()).filter(|version| !version.is_empty()),
        ),
        SetupReason::UpdateInline { detail } => (
            Reason::UpdateInline,
            format!("Update the Inline CLI to work with this {agent_name} ({detail})."),
            None,
        ),
        SetupReason::ExecutableMissing { path } => (
            Reason::ExecutableMissing,
            format!("{agent_name} is no longer at {path}. Reinstall it or run setup again."),
            None,
        ),
        SetupReason::ExecutableChanged { path, detail } => (
            Reason::ExecutableChanged,
            format!("{agent_name} at {path} changed ({detail}). Run setup again to trust it."),
            None,
        ),
        SetupReason::SignIn => (
            Reason::SignIn,
            format!("Sign in to {agent_name} on this machine."),
            None,
        ),
        SetupReason::FolderUnavailable { path } => (
            Reason::FolderUnavailable,
            format!("The folder {path} is not available on this machine."),
            None,
        ),
        SetupReason::Harness { message, .. } => (Reason::Other, message.clone(), None),
    };
    (
        proto::AgentRuntimeStatus::NeedsSetup,
        Some(proto::AgentRuntimeSetup {
            reason: code as i32,
            text: Some(text),
            min_version,
        }),
    )
}

/// Why an agent might say it has no access to something it is set up with, and
/// what brings it back.
fn mcp_server_lines(
    vocabulary: Vocabulary,
    machine: &str,
    servers: &[UnavailableMcpServer],
) -> String {
    let names = |needs_sign_in: bool| {
        servers
            .iter()
            .filter(|server| server.needs_sign_in == needs_sign_in)
            .map(|server| server.name.as_str())
            .collect::<Vec<_>>()
    };
    let mut lines = String::new();
    let sign_in = names(true);
    if let Some(first) = sign_in.first() {
        lines.push_str(&format!(
            "\nMCP servers that need sign-in: {}.",
            sign_in.join(", ")
        ));
        match vocabulary {
            Vocabulary::Claude => {
                lines.push_str(&format!(" Run /mcp in Claude Code on {machine}."));
            }
            Vocabulary::Codex => {
                lines.push_str(&format!(" Run `codex mcp login {first}` on {machine}."));
            }
            _ => {}
        }
    }
    let failed = names(false);
    if !failed.is_empty() {
        lines.push_str(&format!(
            "\nMCP servers that didn't start: {}.",
            failed.join(", ")
        ));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_names_the_mcp_servers_an_agent_works_without() {
        let server = |name: &str, needs_sign_in| UnavailableMcpServer {
            name: name.to_owned(),
            needs_sign_in,
        };
        let servers = [
            server("fly", true),
            server("coolify", false),
            server("sentry", true),
        ];
        assert_eq!(
            mcp_server_lines(Vocabulary::Claude, "Studio", &servers),
            "\nMCP servers that need sign-in: fly, sentry. Run /mcp in Claude Code on Studio.\
             \nMCP servers that didn't start: coolify."
        );
        assert_eq!(
            mcp_server_lines(Vocabulary::Codex, "Studio", &servers[..1]),
            "\nMCP servers that need sign-in: fly. Run `codex mcp login fly` on Studio."
        );
        assert_eq!(mcp_server_lines(Vocabulary::Claude, "Studio", &[]), "");
    }

    #[test]
    fn harness_commands_go_to_the_harness_as_typed_without_the_bot_suffix() {
        assert_eq!(harness_command_text("/review", "claude_bot"), "/review");
        assert_eq!(
            harness_command_text("/deploy@claude_bot staging now", "claude_bot"),
            "/deploy staging now"
        );
        for name in [
            "help",
            "follow",
            "allowlist",
            "share",
            "unshare",
            "plan",
            "review",
            "undo",
            "compact",
            "close",
        ] {
            assert!(INLINE_COMMANDS.contains(&name), "{name} is Inline's");
        }
    }

    #[test]
    fn help_names_each_harness_own_commands() {
        let codex = help_text("Codex", Vocabulary::Codex, false);
        assert!(codex.contains("/review") && !codex.contains("/undo"));
        assert!(codex.contains("/compact") && !codex.contains("/clear"));
        let claude = help_text("Claude", Vocabulary::Claude, false);
        assert!(claude.contains("/undo") && claude.contains("skills"));
        assert!(claude.contains("/compact, /clear"));
        assert!(claude.contains("/share") && claude.contains("/follow"));
        for help in [codex, claude] {
            assert!(help.contains("/stop"));
            assert!(!help.contains("/pause") && !help.contains("/resume"));
        }
    }

    #[test]
    fn command_arguments_follow_the_command_and_its_bot() {
        assert_eq!(command_arguments("/model luna", "model"), "luna");
        assert_eq!(
            command_arguments("/model@codex_bot  luna ", "model"),
            "luna"
        );
        assert_eq!(
            command_arguments("@Codex /reasoning high", "reasoning"),
            "high"
        );
        assert_eq!(command_arguments("/status", "status"), "");
        assert_eq!(command_arguments("/MODEL Sol", "model"), "Sol");
    }

    #[test]
    fn a_harness_that_needs_setup_reports_the_fix() {
        let (status, setup) = runtime_status(&RuntimeHealth::Ready, "Codex");
        assert_eq!(status, proto::AgentRuntimeStatus::Online);
        assert!(setup.is_none());
        let (status, setup) = runtime_status(
            &RuntimeHealth::NeedsSetup {
                reason: SetupReason::UpdateRuntime {
                    min_version: "0.150.0".to_owned(),
                    found: Some("0.140.0".to_owned()),
                },
            },
            "Codex",
        );
        assert_eq!(status, proto::AgentRuntimeStatus::NeedsSetup);
        let setup = setup.unwrap();
        assert_eq!(
            setup.reason,
            proto::agent_runtime_setup::Reason::UpdateRuntime as i32
        );
        assert_eq!(setup.min_version.as_deref(), Some("0.150.0"));
        assert!(setup.text.unwrap().contains("found 0.140.0"));
    }

    #[test]
    fn a_threads_anchor_comes_before_its_conversation() {
        assert_eq!(with_anchor(None, None), None);
        let only = with_anchor(None, Some("Anchor".to_owned())).unwrap();
        assert_eq!(only.conversation, "Anchor");
        let joined = with_anchor(
            Some(inline_agent_bridge::TurnContext {
                instructions: "keep".to_owned(),
                conversation: "Recent".to_owned(),
            }),
            Some("Anchor".to_owned()),
        )
        .unwrap();
        assert_eq!(joined.conversation, "Anchor\n\nRecent");
        assert_eq!(joined.instructions, "keep");
    }
}

#[path = "voice.rs"]
mod voice;

#[path = "back.rs"]
mod back;
pub(super) use voice::is_audio_text;

#[cfg(test)]
#[path = "faults.rs"]
mod faults;

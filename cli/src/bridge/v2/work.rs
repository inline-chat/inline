//! One work: the native session of one agent in one Inline thread.
//!
//! An actor task owns the session, the hold machine (spec §4.6), the renderer
//! and the cards. The main loop records each input in the ledger, then hands
//! it here; this task delivers it, follows its receipts, and carries out the
//! hold machine's effects in order, feeding their outcomes back.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::Duration;

use futures_util::{FutureExt, StreamExt};
use inline_agent_bridge::group::{
    ASIDE, ConsiderOutcome, ConsiderQueue, ContextBudget, ContextMessage, DailySpeakGateBudget,
    DayKey, GateAdmission, GateAvailability, Grants, GuideFacts, HandoffInstruction,
    HandoffProvider, HandoffTarget, HoldEffect, HoldEvent, HoldMachine, HoldState, IdleRelease,
    JoinContext, JoinContextInput, Operation, ParticipationMode, PassiveBatch, PendingInput,
    Publication, PublicationEffect, PublicationEvent, ReleaseCause, SpeakGateError, SpeakVerdict,
    WATCHING, WorkPhase, gate_admission, handoff_instruction, release_event, run_state_event,
    trusted_guide,
};
use inline_agent_bridge::harness::ChatId;
use inline_agent_bridge::harness::{
    Acceptance, CatalogScope, ChildKind, Decision, DecisionId, Delivery, DeliveryKind, Envelope,
    Event, EventStream, FieldAnswer, FieldId, FieldInput, HarnessDriver, HeldBy, HeldSurface,
    Input, InputContent, InputDisposition, InputFact, InputId, Interaction, InteractionId,
    InteractionResponse, LiveWork, Op, OpError, OpKind, OpenError, OpenMode, OpenSpec, Origin,
    OutputMode, QuestionForm, RewindPoint, RunState, RuntimeHealth, SendError, Session,
    SettingsChange, SteerPriority, TakeOverError, TurnPhase, UnavailableMcpServer, UsageUpdate,
    UserId, WaitingOn,
};
use inline_agent_bridge::{
    HostToolResult, InputAttachmentKind, MAX_SESSION_TITLE_CHARS, ProviderSessionId, TurnContext,
    TurnId,
};
use inline_client::{CreateReplyThreadRequest, FormFieldValue, FormValue, InlineClient, InlineId};
use inline_protocol::proto;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot, watch};

mod go_on;
mod signed_out;
mod waiting;

use super::api::{self, Failure, Notify, chat_peer};
use super::doc::{Doc, DocBuilder};
use super::lead::TaskState;
use super::ledger::{InputState, Ledger};
use super::limits;
use super::render::{self, ActionStyle, CardAction, RenderOp, Renderer, Vocabulary};
use super::settings;
use super::tools::{Tools, WorkTool};
pub(crate) use signed_out::SignedOut;
pub(crate) use waiting::WaitingLines;

/// Progress edits are coalesced to at most one per slot in this window.
const EDIT_INTERVAL: Duration = Duration::from_millis(1200);
const TICK: Duration = Duration::from_secs(15);
/// The apps drop a compose action after 6 s without a repeat.
const WORKING_HEARTBEAT: Duration = Duration::from_secs(3);
const WORKING_SEND_TIMEOUT: Duration = Duration::from_secs(2);
/// How long a line that only informs may hold up the work.
const LINE_PATIENCE: Duration = Duration::from_secs(5);
/// How long a session has to close, or its background work to stop, before a
/// thread goes on in another folder. Whoever picked it waits meanwhile.
const LET_GO_WITHIN: Duration = Duration::from_secs(2);

/// `/clear` with Claude.
pub(super) const CLEARED: &str = "Cleared. This thread and its messages stay, and your next message starts with an empty memory.";

/// How much of a thread a new session reads when the old one is gone, and how
/// long Inline may take to give it. The agent reads more with its own tools.
const READ_AGAIN_MESSAGES: u32 = 100;
const READ_AGAIN_BYTES: usize = 48 * 1024;
const READ_AGAIN_PATIENCE: Duration = Duration::from_secs(20);
/// How long a session's turn or background work has to end when it is told to.
const END_WORK_WITHIN: Duration = Duration::from_secs(15);
/// A session start this long is logged, by provider.
const SLOW_OPEN: Duration = Duration::from_secs(2);
/// Waits before each attempt to post an answer or card; after the last one
/// it waits for the next tick. The actor waits on a timer, never inside
/// itself, so `/stop`, taps and agent events are not held behind a retry.
const PUBLISH_RETRIES: [Duration; 3] = [
    Duration::ZERO,
    Duration::from_millis(500),
    Duration::from_secs(2),
];
/// The longest a rate limit holds the outbox before its next attempt. The
/// wait runs on the outbox timer between attempts, never inside one, so
/// `PUBLISH_TIMEOUT` does not cut it short.
const MAX_PUBLISH_WAIT: Duration = Duration::from_secs(30);
/// One attempt to post an answer or card gives up after this, instead of
/// the SDK's 60 s RPC timeout on a half-open link. A retry carries the same
/// random ID, so an attempt that landed after all is not posted twice.
const PUBLISH_TIMEOUT: Duration = Duration::from_secs(20);
const NOT_PENDING: &str = "This request is no longer pending.";
/// True for every agent: Claude takes a mode while it answers, and Codex reads
/// a message sent during an answer with the settings of that answer.
const FROM_NEXT_ANSWER: &str = "Applies to this thread from the next answer at the latest.";
const NOTHING_RUNNING: &str = "Nothing is running.";
const STOPPED: &str = "Stopped.";
/// Trusted instructions for the speak gate's side call.
const SPEAK_GATE_GUIDE: &str = "You take part in this Inline thread but nobody addressed you. \
Decide whether a reply from you would clearly help the people here right now. Stay quiet \
for chatter, for questions others are answering, and when unsure. Reply with only JSON: \
{\"speak\": true or false, \"why\": \"one short reason\", \"confidence\": 0.0 to 1.0}";
const NO_ACCESS: &str = "You don't have access to do that with this agent.";
/// Tries at a subthread move whose outcome is unknown.
const MOVE_ATTEMPTS: u32 = 3;
/// Bound on the observed messages delivered before the next input.
const PASSIVE_CONTEXT_BYTES: usize = 16 * 1024;

/// Owner-authenticated calls a work needs: connect and look up its session.
pub(crate) trait OwnerCalls: Send + Sync {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>>;
    fn lookup(
        &self,
        input: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>;
    /// Marks everything in a chat read by the owner.
    fn read(&self, _chat_id: i64) -> futures_util::future::BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

/// Why Inline gave no work for a thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum LookupError {
    /// The connection, a time limit or the server: asking again may work.
    Passing(String),
    /// Asking again gives the same answer, or enough was asked.
    Final(String),
}

impl std::fmt::Display for LookupError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (Self::Passing(text) | Self::Final(text)) = self;
        f.write_str(text)
    }
}

impl std::error::Error for LookupError {}

/// The sender grants the runtime knows, shared by every work.
pub(crate) trait AccessSource: Send + Sync {
    /// What the user may do as far as Inline said, and whether it can't say
    /// about the rest right now.
    fn known(&self, user_id: i64) -> futures_util::future::BoxFuture<'_, (Grants, bool)>;

    fn grants(&self, user_id: i64) -> futures_util::future::BoxFuture<'_, Grants> {
        Box::pin(async move { self.known(user_id).await.0 })
    }

    /// Whether the user may stop the agent. While Inline can't say, its last
    /// answer about them counts.
    fn may_stop(&self, user_id: i64) -> futures_util::future::BoxFuture<'_, bool> {
        Box::pin(async move { self.grants(user_id).await.permits(Operation::Stop) })
    }
}

/// What every work of one agent shares.
pub(crate) struct Agent {
    pub bot: InlineClient,
    pub owner: Arc<dyn OwnerCalls>,
    pub access: Arc<dyn AccessSource>,
    pub harness: Arc<dyn HarnessDriver>,
    pub ledger: Arc<Ledger>,
    pub vocabulary: Vocabulary,
    /// The harness runs through ACP (see `V2Config::acp`).
    pub acp: bool,
    pub provider: proto::AgentSessionProvider,
    pub agent_name: String,
    pub installation_id: String,
    pub owner_user_id: i64,
    pub bot_user_id: i64,
    pub folder: PathBuf,
    /// Inline tools served to this agent's sessions (spec §4.8).
    pub tools: Option<Arc<Tools>>,
    /// A work that moved into a subthread tells the main loop (from, to).
    pub moves: mpsc::UnboundedSender<(i64, i64)>,
    /// The DM lead's tools and its tasks' reports, answered by the main loop.
    pub lead: mpsc::UnboundedSender<super::lead::LeadRequest>,
    pub names: Arc<api::Names>,
    /// The owner's DM with the agent, for notices meant for the owner.
    pub dm_chat_id: i64,
    /// The speak gate's daily budget, shared by every work of this agent.
    pub gate_budget: std::sync::Mutex<DailySpeakGateBudget>,
    /// The account's latest usage windows, from any of its sessions, for
    /// the usage button in Compose.
    pub usage: std::sync::Mutex<Vec<inline_agent_bridge::DriverUsageWindow>>,
    /// Chat → how full its session's context window is.
    pub context: std::sync::Mutex<HashMap<i64, settings::ContextUsage>>,
    /// Bound chat → the project its owner chose. Inline pins a bound
    /// thread's sessions to it, so connecting names it.
    pub bound_projects: std::sync::Mutex<HashMap<i64, String>>,
    /// The folders this agent knows, to tell which repository one that is
    /// gone belonged to.
    pub known_folders: std::sync::Mutex<Vec<PathBuf>>,
    /// Decision cards (chat, message) this run is deciding or has decided:
    /// a plan, task or next-step button press, or a plan card a newer one
    /// replaced. The first claim wins, so a second press, or a press while
    /// the first one's edit is still landing, never acts twice.
    pub decisions: std::sync::Mutex<HashSet<(i64, i64)>>,
    /// Messages from before this start that never ran, by their input id.
    pub left: std::sync::Mutex<HashSet<String>>,
    /// What inputs that wait say since their messages were edited. Kept here,
    /// so a work that is busy opening its session still sends the newest.
    pub revised: std::sync::Mutex<HashMap<InputId, Revised>>,
    /// Signing the agent in again from its chat with the owner.
    pub sign_in: super::sign_in::SignIn,
    /// Deleted after the agent was handed them: they don't run if it gives
    /// them back unread.
    pub taken_back: std::sync::Mutex<HashSet<InputId>>,
    /// A session that is open before its first message.
    pub spare: Arc<super::spare::Spare>,
}

impl Agent {
    pub(crate) fn revise(&self, id: InputId, revised: Revised) {
        self.taken_back
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&id);
        self.revised
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(id, revised);
    }

    /// The message behind an input the agent was handed was deleted.
    pub(crate) fn take_back(&self, id: InputId) {
        self.taken_back
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(id);
    }

    fn was_taken_back(&self, id: &InputId) -> bool {
        self.taken_back
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .contains(id)
    }

    fn revision(&self, id: &InputId) -> Option<Revised> {
        self.revised
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(id)
    }

    /// Takes over the last edit of a waiting input's message. False when the
    /// message was deleted meanwhile.
    fn as_it_reads_now(&self, input: &mut Input) -> bool {
        if let Some(revised) = self.revision(&input.id) {
            revised.apply(input);
        }
        !self.dropped(&input.id)
    }

    fn changed(&self, id: &InputId) -> bool {
        let revised = self
            .revised
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        revised.contains_key(id) || self.dropped(id)
    }

    fn dropped(&self, id: &InputId) -> bool {
        self.ledger
            .get(id.as_str())
            .is_ok_and(|record| record.is_some_and(|record| record.state == InputState::Discarded))
    }

    fn guide_facts(&self, chat_id: i64, folder: &Path, output_mode: OutputMode) -> GuideFacts {
        GuideFacts {
            bot_user_id: self.bot_user_id,
            owner_user_id: self.owner_user_id,
            inline_tools: self.tools.is_some(),
            no_project: super::workspaces::is_managed(folder),
            lead: chat_id == self.dm_chat_id,
            narrate: output_mode == OutputMode::Detailed && self.vocabulary == Vocabulary::Claude,
        }
    }

    fn guide(&self, chat_id: i64, facts: GuideFacts) -> String {
        let mut guide = trusted_guide(facts);
        // Only Claude Code wakes itself: tried for no other agent.
        if self.vocabulary == Vocabulary::Claude {
            guide.push_str(WATCHING);
        }
        // Said with every start of the session, so it outlasts a shortened
        // history.
        if self.ledger.is_aside(chat_id) {
            guide.push_str(ASIDE);
        }
        guide
    }

    /// How a session opens for a chat: a new one is the same for every thread
    /// with the same folder, settings and output mode.
    pub(crate) fn open_spec(
        &self,
        chat_id: i64,
        mode: OpenMode,
        folder: PathBuf,
        settings: SettingsChange,
        output_mode: OutputMode,
    ) -> OpenSpec {
        OpenSpec {
            mode,
            instructions: Some(
                self.guide(chat_id, self.guide_facts(chat_id, &folder, output_mode)),
            ),
            folder,
            settings,
            title: None,
            after: None,
            output_mode,
        }
    }

    /// Claims a decision card; false when it is already being decided or
    /// was decided.
    pub(crate) fn claim_decision(&self, chat_id: i64, message_id: i64) -> bool {
        self.decisions
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert((chat_id, message_id))
    }

    /// Lets a claimed card be decided again, after its action was refused.
    pub(crate) fn release_decision(&self, chat_id: i64, message_id: i64) {
        self.decisions
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&(chat_id, message_id));
    }

    /// Keeps the latest usage a session reported. Windows merge by name and
    /// length: Claude reports its 5-hour and weekly limits one at a time.
    fn record_usage(&self, chat_id: i64, usage: &UsageUpdate) {
        self.record_limits(&usage.limits);
        let used = usage.last.map(|last| last.total);
        if (used.is_some() || usage.context_window.is_some())
            && let Ok(mut contexts) = self.context.lock()
        {
            let context = contexts.entry(chat_id).or_default();
            if let Some(used) = used {
                context.used = used;
            }
            if let Some(window) = usage.context_window {
                context.window = window;
            }
        }
    }

    pub(super) fn record_limits(&self, limits: &[inline_agent_bridge::DriverUsageWindow]) {
        if !limits.is_empty()
            && let Ok(mut windows) = self.usage.lock()
        {
            for window in limits {
                match windows.iter().position(|known| {
                    known.label == window.label && known.window_minutes == window.window_minutes
                }) {
                    Some(index) => windows[index] = window.clone(),
                    None if windows.len() < 8 => windows.push(window.clone()),
                    None => {}
                }
            }
        }
    }

    fn handoff_provider(&self) -> Option<HandoffProvider> {
        match self.vocabulary {
            Vocabulary::Codex => Some(HandoffProvider::Codex),
            Vocabulary::Claude => Some(HandoffProvider::Claude),
            Vocabulary::OpenCode if !self.acp => Some(HandoffProvider::OpenCode),
            Vocabulary::OpenCode
            | Vocabulary::Amp
            | Vocabulary::Antigravity
            | Vocabulary::Pi
            | Vocabulary::Grok => None,
        }
    }

    fn idle_release(&self) -> IdleRelease {
        idle_release_for(self.vocabulary)
    }
}

/// Private processes stay warm between follow-ups. Unlike Codex unsubscribe,
/// releasing an ACP session actually terminates its process.
fn idle_release_for(vocabulary: Vocabulary) -> IdleRelease {
    match vocabulary {
        Vocabulary::Codex => IdleRelease::codex(inline_agent_bridge::group::CODEX_IDLE_WINDOW),
        Vocabulary::Claude
        | Vocabulary::OpenCode
        | Vocabulary::Amp
        | Vocabulary::Antigravity
        | Vocabulary::Pi
        | Vocabulary::Grok => IdleRelease::claude(inline_agent_bridge::group::CLAUDE_IDLE_WINDOW),
    }
}

/// A work control from the work bar or a command.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Control {
    Stop,
    /// The lead's own stop of one of its tasks: it knows, so it isn't told.
    StopTask,
    /// Runs what waited for the thread's folder, which is there again.
    RunWaiting,
    Release(ReleaseCause),
}

/// Payload of a button this runtime sends.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "t")]
pub(crate) enum ActionData {
    /// An approval decision.
    #[serde(rename = "d")]
    Decision { i: String, d: String },
    #[serde(rename = "f")]
    ForkHere,
    /// Continue here: take the session over from Claude's desktop app.
    #[serde(rename = "to")]
    TakeOver,
    /// "Full output" on progress messages sent before it was removed.
    #[serde(rename = "o")]
    FullOutput,
    /// More agent-only hops in this thread (spec §5.1 rule 6).
    #[serde(rename = "lx")]
    ExtendLoop,
    /// More speak-gate checks for the rest of today.
    #[serde(rename = "gr")]
    RaiseGateBudget,
    /// Option `o` of question `f` on a question card asked with buttons.
    #[serde(rename = "q")]
    Pick { i: String, f: usize, o: usize },
    /// Cancel a question card: the harness hears it was not answered.
    #[serde(rename = "qx")]
    Dismiss { i: String },
    /// A Codex plan card: approve (leave Plan mode and implement) or keep
    /// planning.
    #[serde(rename = "pp")]
    Plan { approve: bool },
    /// A suggested task: start it in a task subthread, or dismiss it.
    #[serde(rename = "ts")]
    Task { start: bool },
    /// A next-step answer, `l` its label, given back to the agent as input.
    #[serde(rename = "ns")]
    NextStep { l: String },
    /// The agent reads the waiting message `m` now, in the turn that runs.
    #[serde(rename = "sn")]
    SendNow { m: i64 },
    /// Start the agent's own sign-in, for the card this button is on.
    #[serde(rename = "li")]
    SignIn,
    /// The card asks for a key and gets none.
    #[serde(rename = "sx")]
    DeclineSecret,
    /// Open native session `s` from this machine in a new thread.
    #[serde(rename = "os")]
    OpenSession { s: String },
    /// The picker's next page, after the first `o` sessions matching `q`.
    #[serde(rename = "sm")]
    MoreSessions {
        o: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        q: Option<String>,
    },
    /// The thread's folder is gone: go on in folder `f` (its choice id).
    #[serde(rename = "fi")]
    ContinueIn { f: String },
    /// The other folders to go on in, from the `o`th.
    #[serde(rename = "fo")]
    OtherFolders { o: usize },
}

pub(crate) enum Command {
    /// Direct input, already recorded in the ledger.
    Input {
        input: Box<Input>,
        pending: PendingInput,
        message_id: i64,
        /// In a group thread the final answer replies to the requester
        /// (spec §6, placement); a DM or the agent's own thread has none.
        answer_reply: bool,
        /// The message this one replies to: a reply to an open question card
        /// is the answer in the person's own words.
        reply_to: Option<i64>,
    },
    /// The message of an input that waits here was edited: it runs as it
    /// reads now, in its old place.
    /// The new text is in [`Agent::revised`].
    Revised(InputId),
    /// The message of an input that waits here was deleted, or is not for the
    /// agent any more: it does not run. The ledger has it dropped already.
    Withdraw(InputId),
    /// An input that never came here, dropped while its voice was written
    /// down or its files downloaded.
    Dropped {
        input: Box<Input>,
        message_id: i64,
    },
    /// A message the agent observes without a turn; batched until the next
    /// native boundary.
    Passive {
        message: ContextMessage,
    },
    /// An unaddressed message the speak gate may answer (active participation).
    Consider {
        message_id: i64,
        line: String,
    },
    Control {
        control: Control,
        actor: i64,
        reply: oneshot::Sender<Option<String>>,
    },
    Action {
        message_id: i64,
        actor: i64,
        data: ActionData,
        reply: oneshot::Sender<Option<String>>,
    },
    Form {
        message_id: i64,
        actor: i64,
        values: Vec<FormValue>,
        reply: oneshot::Sender<Option<String>>,
    },
    SetMode(OutputMode),
    /// The Inline thread's title changed (spec §15.7: Inline → harness).
    Title(String),
    /// A session operation from settings or a command; answers with a toast.
    Session {
        op: SessionOp,
        reply: oneshot::Sender<Option<String>>,
    },
    /// The folder this work's session opens in. Refused once a session
    /// exists: it keeps its folder, unless that is gone.
    Folder {
        folder: PathBuf,
        /// The question this answers, which whoever sends this closes.
        card: Option<i64>,
        reply: oneshot::Sender<Result<(), String>>,
    },
    /// The MCP servers the open session works without, for `/status`.
    McpServers(oneshot::Sender<Vec<UnavailableMcpServer>>),
    /// Inputs a previous run left unconfirmed (input, message): the session
    /// opens to settle them.
    Reconcile {
        inputs: Vec<(InputId, i64, i64)>,
    },
    /// A tool that acts through the work (spec §4.8).
    /// The bridge stops: what still shows as running ends, then this answers.
    Finish(oneshot::Sender<()>),
    Tool {
        tool: WorkTool,
        reply: oneshot::Sender<HostToolResult>,
    },
    /// The DM lead's tasks reported; they run as one turn between the
    /// lead's own turns.
    LeadReports(Vec<super::ledger::LeadEventRecord>),
    /// The lead has these in its running turn already.
    LeadHeard(Vec<String>),
    /// All the tasks the lead waits for are over: it goes on once nothing
    /// else runs or waits here.
    TasksOver,
}

/// What an edit changes in an input.
#[derive(Clone, Debug)]
pub(crate) struct Revised {
    pub text: String,
    pub delivery: Delivery,
    pub native_command: bool,
}

/// Operations on the work's native session from Agent Settings, the
/// composer chain or a command.
#[derive(Clone, Debug)]
pub(crate) enum SessionOp {
    /// Model, reasoning or permissions for this thread from the next message
    /// on (Oct 26). An empty string clears a field back to the default.
    Settings(SettingsChange),
    Compact,
    Clear,
    /// The harness's own mode: Codex collaboration mode, Claude permission
    /// mode ("plan" for both).
    Mode(String),
    /// Codex's review of uncommitted changes, or of the branch named.
    Review(Option<String>),
    /// Claude's rewind of the last turn's file changes.
    Undo,
}

struct AdmittedCommand {
    command: Command,
    _lease: Option<crate::bridge::update_activity::Lease>,
}
#[derive(Clone)]
pub(crate) struct CommandSender(mpsc::Sender<AdmittedCommand>);
#[derive(Clone)]
pub(crate) struct WeakCommandSender(mpsc::WeakSender<AdmittedCommand>);
impl CommandSender {
    pub(crate) async fn send(
        &self,
        command: Command,
    ) -> Result<(), mpsc::error::SendError<Command>> {
        let Some(lease) = crate::bridge::update_activity::global().enter() else {
            return Err(mpsc::error::SendError(command));
        };
        self.0
            .send(AdmittedCommand {
                command,
                _lease: Some(lease),
            })
            .await
            .map_err(|error| mpsc::error::SendError(error.0.command))
    }
    /// Sends under a lease the caller already holds, so input admitted
    /// before an update began draining still reaches its work.
    pub(crate) async fn send_leased(
        &self,
        command: Command,
        lease: crate::bridge::update_activity::Lease,
    ) -> Result<(), mpsc::error::SendError<Command>> {
        self.0
            .send(AdmittedCommand {
                command,
                _lease: Some(lease),
            })
            .await
            .map_err(|error| mpsc::error::SendError(error.0.command))
    }
    /// Ends what the work shows, as the bridge stops. This is no new work, so
    /// it also reaches one that an update no longer waits for.
    pub(crate) async fn finish(&self) {
        let (done, finished) = oneshot::channel();
        let command = AdmittedCommand {
            command: Command::Finish(done),
            _lease: None,
        };
        if self.0.send(command).await.is_ok() {
            let _ = finished.await;
        }
    }
    pub(crate) fn downgrade(&self) -> WeakCommandSender {
        WeakCommandSender(self.0.downgrade())
    }
}
impl WeakCommandSender {
    pub(crate) fn upgrade(&self) -> Option<CommandSender> {
        self.0.upgrade().map(CommandSender)
    }
}

/// The main loop's handle on one work.
pub(crate) struct WorkHandle {
    pub tx: CommandSender,
    pub phase: watch::Receiver<WorkPhase>,
    /// Inline's ID for the work, once connected; 0 before.
    pub agent_session_id: Arc<AtomicI64>,
    /// The open native session whose command catalog belongs to this chat.
    catalog_session: Arc<std::sync::Mutex<Option<ProviderSessionId>>>,
    /// The session's last completed turn, where a task forks it.
    last_turn: Arc<std::sync::Mutex<Option<TurnId>>>,
    /// The turn ended and its answer is still being posted: `phase` follows.
    turn_over: Arc<AtomicBool>,
    pub task: tokio::task::JoinHandle<()>,
}

impl WorkHandle {
    /// A work with a turn that ends as soon as it is asked to.
    #[cfg(test)]
    pub(crate) fn running(asked: mpsc::UnboundedSender<Control>) -> Self {
        let mut work = Self::silent();
        let (tx, mut rx) = mpsc::channel::<AdmittedCommand>(64);
        let (phase_tx, phase) = watch::channel(WorkPhase::Running);
        (work.tx, work.phase) = (CommandSender(tx), phase);
        work.task = tokio::spawn(async move {
            while let Some(AdmittedCommand { command, .. }) = rx.recv().await {
                if let Command::Control { control, reply, .. } = command {
                    let _ = asked.send(control);
                    phase_tx.send_replace(WorkPhase::Idle);
                    let _ = reply.send(None);
                }
            }
        });
        work
    }

    /// A work that takes commands and never answers, like one stuck opening
    /// its session.
    #[cfg(test)]
    pub(crate) fn silent() -> Self {
        let (tx, mut rx) = mpsc::channel::<AdmittedCommand>(64);
        let (_phase_tx, phase) = watch::channel(WorkPhase::Idle);
        let task = tokio::spawn(async move {
            // Kept, so their reply senders never resolve.
            let mut kept = Vec::new();
            while let Some(command) = rx.recv().await {
                kept.push(command);
            }
        });
        Self {
            tx: CommandSender(tx),
            phase,
            agent_session_id: Arc::new(AtomicI64::new(0)),
            catalog_session: Arc::new(std::sync::Mutex::new(None)),
            last_turn: Arc::new(std::sync::Mutex::new(None)),
            turn_over: Arc::new(AtomicBool::new(false)),
            task,
        }
    }

    /// Whether Stop has a turn to end here.
    pub(crate) fn turn_runs(&self) -> bool {
        *self.phase.borrow() == WorkPhase::Running && !self.turn_over.load(Ordering::Acquire)
    }

    pub(crate) fn catalog_session(&self) -> Option<ProviderSessionId> {
        if self.task.is_finished() {
            return None;
        }
        self.catalog_session.lock().ok()?.clone()
    }

    /// The open session and its last completed turn, for a task's fork.
    pub(crate) fn fork_point(&self) -> Option<(ProviderSessionId, Option<TurnId>)> {
        let session = self.catalog_session()?;
        let turn = self.last_turn.lock().ok()?.clone();
        Some((session, turn))
    }

    pub(crate) fn agent_session_id(&self) -> Option<i64> {
        Some(self.agent_session_id.load(Ordering::Acquire)).filter(|id| *id > 0)
    }
}

/// An import had Inline record a work's session: the work learns its ID,
/// unless it has one by then.
pub(crate) fn learn_session_id(work: &AtomicI64, agent_session_id: i64) {
    let _ = work.compare_exchange(0, agent_session_id, Ordering::AcqRel, Ordering::Acquire);
}

/// Where a known work lives, from the server.
#[derive(Clone, Debug, Default)]
pub(crate) struct Known {
    pub agent_session_id: Option<i64>,
    pub native: Option<ProviderSessionId>,
    /// The session is v1's for this thread, not yet recorded in Inline.
    pub from_v1: bool,
    /// A new work's first session forks this one (the DM lead's), so a task
    /// starts with the lead's conversation.
    pub fork_from: Option<ProviderSessionId>,
    /// The forked session's last completed turn: the fork stops there, before
    /// the lead's running turn.
    pub fork_at: Option<TurnId>,
}

/// Inline's guide for a Codex session that wasn't told it.
struct Untold {
    guide: String,
    /// The session began with Inline's tools.
    has_tools: bool,
}

/// Starts the actor for one work.
pub(crate) fn spawn(
    agent: Arc<Agent>,
    chat_id: i64,
    known: Known,
    output_mode: OutputMode,
    thread_settings: SettingsChange,
) -> WorkHandle {
    let (tx, rx) = mpsc::channel(64);
    let tx = CommandSender(tx);
    let commands = tx.downgrade();
    let (phase_tx, phase) = watch::channel(if known.native.is_some() {
        WorkPhase::Idle
    } else {
        WorkPhase::None
    });
    let agent_session_id = Arc::new(AtomicI64::new(known.agent_session_id.unwrap_or(0)));
    let catalog_session = Arc::new(std::sync::Mutex::new(None));
    let last_turn = Arc::new(std::sync::Mutex::new(None));
    let turn_over = Arc::new(AtomicBool::new(false));
    let outbox = agent
        .ledger
        .outputs(chat_id)
        .unwrap_or_else(|error| {
            log::error!(target: "inline::bridge::v2", "cannot restore output queue: {error}");
            Vec::new()
        })
        .into_iter()
        .filter_map(|payload| match serde_json::from_str(&payload) {
            Ok(outgoing) => Some(outgoing),
            Err(error) => {
                log::error!(target: "inline::bridge::v2", "invalid retained output: {error}");
                None
            }
        })
        .collect();
    let actor = Actor {
        hold: HoldMachine::new(agent.idle_release()),
        renderer: Renderer::new(output_mode, agent.vocabulary, agent.agent_name.clone()),
        agent,
        chat_id,
        commands,
        publication: Publication::new(ChatId(chat_id)),
        parent_card: None,
        parent_card_text: None,
        agent_session_id: agent_session_id.clone(),
        folder_question: None,
        moved: false,
        native: known.native,
        catalog_session: catalog_session.clone(),
        last_turn: last_turn.clone(),
        turn_over: turn_over.clone(),
        native_from_v1: known.from_v1,
        fork_from: known.fork_from.clone(),
        fork_at: known.fork_at.clone(),
        session: None,
        events: None,
        inputs: HashMap::new(),
        held: VecDeque::new(),
        stopping: false,
        turn: None,
        turn_started: None,
        waiting: None,
        waiting_lines: WaitingLines::default(),
        send_now: HashSet::new(),
        went_on_by_itself: HashSet::new(),
        turn_asked: false,
        signed_out: None,
        turn_sender: None,
        turn_stopped: false,
        opens_anew: false,
        refused_before: None,
        live: Default::default(),
        cards: HashMap::new(),
        card_by_interaction: HashMap::new(),
        release_notice: None,
        held_by: None,
        take_over_refusal: None,
        slots: HashMap::new(),
        edits: HashMap::new(),
        resend: HashSet::new(),
        reported: None,
        reported_at: 0,
        working_due: None,
        starting: false,
        phase: phase_tx,
        update_busy: crate::bridge::update_activity::global()
            .labeled_key(format!("chat {chat_id}")),
        started_ms: now_ms(),
        passive: PassiveBatch::new(chat_id),
        refused_in: None,
        carried: None,
        takes_place_of: None,
        title: None,
        rename_pending: false,
        start_unseen: false,
        settings_pending: !thread_settings.is_empty(),
        permission_pending: false,
        plan_pending: false,
        settings_told: false,
        settings: thread_settings,
        consider: ConsiderQueue::default(),
        consider_lines: HashMap::new(),
        answer_replies: HashMap::new(),
        answer_to: None,
        asked_by_agent: false,
        unsaved: std::sync::Mutex::new(HashMap::new()),
        uncertain: HashMap::new(),
        outbox,
        rendering_turn: None,
        turn_origin: None,
        untold_guide: None,
        lead_reports: Vec::new(),
        tasks_over: false,
        cut_off: false,
        turn_ended: None,
        task_state: TaskState::Idle,
        lead_stops: false,
        final_text: None,
        taken_reports: HashSet::new(),
        lead_inputs: HashSet::new(),
        directed_turns: HashSet::new(),
        plan_card: None,
        outbox_due: None,
        outbox_attempt: 0,
        replaced: Vec::new(),
        reopened_for: None,
    };
    let task = tokio::spawn(actor.run(rx));
    WorkHandle {
        tx,
        phase,
        agent_session_id,
        catalog_session,
        last_turn,
        turn_over,
        task,
    }
}

#[derive(Clone, Debug)]
struct Card {
    /// The chat the card was posted in; a move leaves it behind.
    chat: i64,
    interaction: InteractionId,
    approval: bool,
    form: Option<QuestionForm>,
    /// Answers so far, when the card asks its questions one at a time.
    answered: Vec<Answer>,
    /// How many times its form came back with answers that did not get
    /// through.
    refused: u32,
    /// Its form is to open again, once an edit gets through.
    reopens: Option<Doc>,
}

impl Card {
    fn waits_for(&self) -> proto::AgentWaitingReason {
        if self.approval {
            proto::AgentWaitingReason::Approval
        } else {
            proto::AgentWaitingReason::Question
        }
    }
}

/// One answer to a card's question.
#[derive(Clone, Debug)]
struct Answer {
    /// As the card shows it.
    shown: String,
    /// As the agent reads it.
    sent: String,
}

impl Answer {
    fn choice(label: String) -> Self {
        Self {
            shown: label.clone(),
            sent: label,
        }
    }

    /// Someone's own words, and their files by path: no agent takes more than
    /// text here. None while a file is not on this computer.
    fn of(content: &InputContent) -> Option<Self> {
        let text = content.text.trim();
        let mut sent = vec![text.to_owned()];
        let mut names = Vec::new();
        for file in &content.attachments {
            let kind = match file.kind {
                InputAttachmentKind::Image => "photo",
                InputAttachmentKind::Video => "video",
                InputAttachmentKind::Audio => "voice message",
                InputAttachmentKind::File => "file",
            };
            let url = url::Url::parse(file.local_uri.as_deref()?).ok()?;
            let path = url.to_file_path().ok()?;
            sent.push(format!("Attached {kind}: {}", path.display()));
            names.push(match (file.kind, &file.file_name) {
                (InputAttachmentKind::File, Some(name)) => name.clone(),
                _ => kind.to_owned(),
            });
        }
        let names = names.join(", ");
        Some(Self {
            shown: if names.is_empty() {
                text.to_owned()
            } else if crate::bridge::runtime::is_media_direction(text)
                || super::runtime::is_audio_text(text)
            {
                names
            } else {
                format!("{text} ({names})")
            },
            sent: sent.join("\n"),
        })
    }
}

/// A short digest of an answer's text, for its identity.
fn text_digest(text: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(text.as_bytes())[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// An answer, mid-turn message, notice or card waiting to be posted.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Outgoing {
    chat: i64,
    doc: Doc,
    reply_to: Option<i64>,
    actions: Option<proto::MessageActions>,
    random_id: i64,
    /// A card's interaction and form, registered once it is posted.
    card: Option<(InteractionId, Option<QuestionForm>)>,
    #[serde(default)]
    closed: bool,
    /// Already the plain-text form of an item Inline refused once.
    #[serde(default)]
    fallback: bool,
    /// A Codex plan card: once posted it is the work's latest plan, and the
    /// one before it is superseded.
    #[serde(default)]
    plan: bool,
    /// Posted without a notification: the turn goes on after it.
    #[serde(default)]
    silent: bool,
    /// When Inline first failed to take it (unix seconds). One it has not
    /// taken for `OUTBOX_GIVE_UP` (the bot left the chat, a lasting refusal)
    /// is dropped, so later output in the chat is not stuck behind it.
    #[serde(default)]
    retrying_since: Option<u64>,
}

/// How long an answer or card is retried before it is dropped.
const OUTBOX_GIVE_UP: Duration = Duration::from_secs(24 * 60 * 60);

fn unix_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

/// What cancelling a request whose card Inline refused came to.
enum Cancelled {
    Yes,
    /// It ended (answered, interrupted) while its card was retried.
    AlreadyEnded,
    No,
}

/// An input the harness may or may not have.
#[derive(Clone, Copy, Debug)]
struct Uncertain {
    chat_id: i64,
    message_id: i64,
    /// Left by a previous run of the bridge.
    restarted: bool,
}

struct PendingEdit {
    /// `None` when only output streamed in since: the document is built once
    /// the edit is due, not for every chunk.
    doc: Option<Doc>,
    due: tokio::time::Instant,
    /// Replaces the message's buttons; `None` leaves them.
    actions: Option<proto::MessageActions>,
    /// The message's last edit ("Worked for 2m"): it settles the slot.
    closing: bool,
}

struct Actor {
    agent: Arc<Agent>,
    chat_id: i64,
    /// This actor's own command channel, for tool bindings.
    commands: WeakCommandSender,
    /// Where output goes; moves into a subthread (spec §5.2).
    publication: Publication,
    /// The status card left in the parent after a move: (chat, message).
    parent_card: Option<(i64, i64)>,
    /// What the parent card shows, so a status update can redraw it.
    parent_card_text: Option<(ParentCard, i64)>,
    agent_session_id: Arc<AtomicI64>,
    /// The open question about where to go on: its message, and the folder
    /// that is gone. The messages that wait for the answer are pending.
    folder_question: Option<(i64, PathBuf)>,
    /// The session goes on in another folder than Inline shows for it.
    moved: bool,
    native: Option<ProviderSessionId>,
    catalog_session: Arc<std::sync::Mutex<Option<ProviderSessionId>>>,
    last_turn: Arc<std::sync::Mutex<Option<TurnId>>>,
    turn_over: Arc<AtomicBool>,
    /// `native` came from v1 and Inline does not know it yet.
    native_from_v1: bool,
    /// The session the first open forks, for a task forked from its lead.
    fork_from: Option<ProviderSessionId>,
    fork_at: Option<TurnId>,
    hold: HoldMachine,
    session: Option<Arc<dyn Session>>,
    /// Behind a mutex only so the actor is `Sync`; polled through `get_mut`.
    events: Option<std::sync::Mutex<EventStream>>,
    /// Inputs not known to have run, by ID.
    inputs: HashMap<InputId, (Input, PendingInput, i64)>,
    /// Input that waits, oldest first: for the session to open, or for the
    /// running turn (`/queue`, and anything for a harness without mid-turn
    /// input, ACP). There each goes out as its own turn when the one before
    /// ends, however it ended. Until then its message can be edited or
    /// deleted, so it is never put in a queue of the harness's own.
    held: VecDeque<InputId>,
    stopping: bool,
    turn: Option<TurnId>,
    turn_started: Option<i64>,
    waiting: Option<(proto::AgentWaitingReason, i64)>,
    /// The lines that say a message waits (see `show_waiting`).
    waiting_lines: WaitingLines,
    /// Waiting messages that someone wants read now. An edit that still says
    /// `/queue` doesn't make them wait again.
    send_now: HashSet<InputId>,
    /// Inputs that went on with work that was cut short: nobody wrote them.
    went_on_by_itself: HashSet<InputId>,
    /// The running turn has the model work: not a command of the agent's own,
    /// like `/compact`, that can succeed without it.
    turn_asked: bool,
    /// The agent is signed out, and what waits here for the sign-in.
    signed_out: Option<SignedOut>,
    /// Who the last turn worked for, wherever they wrote it.
    turn_sender: Option<i64>,
    /// A person stopped the last turn.
    turn_stopped: bool,
    /// The agent has another account than this session began with.
    opens_anew: bool,
    /// A turn was refused for the old sign-in, after there was a new one.
    refused_before: Option<SignedOut>,
    live: inline_agent_bridge::harness::LiveWork,
    renderer: Renderer,
    cards: HashMap<i64, Card>,
    card_by_interaction: HashMap<InteractionId, i64>,
    /// The "Releasing…" reply an explicit release posts at once; the
    /// confirmation and how to continue replace it.
    release_notice: Option<i64>,
    /// The other client last shown holding the session.
    held_by: Option<HeldBy>,
    /// Why "Continue here" did not work; the next held notice says it.
    take_over_refusal: Option<TakeOverRefusal>,
    slots: HashMap<u32, i64>,
    edits: HashMap<u32, PendingEdit>,
    /// Slots whose message refused an edit. Their next progress goes out as a
    /// new message on the edit cadence, so a refusal that also hits sends
    /// cannot turn every event into a request.
    resend: HashSet<u32>,
    /// The state last published, without its revision and time, so any
    /// published change (queue count, attention) is sent again.
    reported: Option<proto::AgentSessionState>,
    /// The revision of the last report.
    reported_at: i64,
    /// When the "working" compose action is next repeated; `None` while it
    /// is not shown.
    working_due: Option<tokio::time::Instant>,
    /// A person's message waits while the session starts, and working and
    /// the starting progress show for it.
    starting: bool,
    phase: watch::Sender<WorkPhase>,
    update_busy: crate::bridge::update_activity::BusyKey,
    started_ms: u64,
    /// Messages observed since the agent last took input (spec §5.1).
    passive: PassiveBatch,
    /// The turn that took nothing in, as a review: who writes during it hears
    /// that the message waits.
    refused_in: Option<TurnId>,
    /// What goes in front of the next input: what this thread said before, for
    /// a new session whose predecessor is gone, and what a message that was
    /// deleted would have told the agent.
    carried: Option<TurnContext>,
    /// What Inline calls the session that is gone, until the new one has its
    /// first input. Saved only then: a session that never got what the thread
    /// said before is not one to go on in after a restart.
    takes_place_of: Option<ProviderSessionId>,
    /// The Inline thread's title, once known.
    title: Option<String>,
    /// The native session still needs `title`.
    rename_pending: bool,
    /// A message waits for the start, and nobody was shown that yet.
    start_unseen: bool,
    /// This thread's model, reasoning and permissions.
    settings: SettingsChange,
    /// `settings` changed since the native session last took them.
    settings_pending: bool,
    /// The chat heard that they weren't taken.
    settings_told: bool,
    /// The agent didn't confirm the last picked permission mode yet.
    permission_pending: bool,
    /// The thread is in plan mode and its session, just opened, isn't yet.
    plan_pending: bool,
    /// Unaddressed messages waiting for a quiet, idle moment (spec §5.4).
    consider: ConsiderQueue,
    consider_lines: HashMap<i64, String>,
    /// Answers and cards that could not be posted yet, retried under the
    /// same random ID until Inline takes them.
    outbox: VecDeque<Outgoing>,
    /// The turn whose output is being rendered, for the answer's identity.
    rendering_turn: Option<TurnId>,
    /// Who started the latest turn and with which message: where its prompt
    /// suggestion goes. `None` for turns no Inline message started.
    turn_origin: Option<(TurnId, UserId, i64)>,
    /// The guide, for a Codex session that doesn't know it: Codex shows its
    /// model a resumed or forked thread's instructions only once it has
    /// shortened the history. It goes with the next message.
    untold_guide: Option<Untold>,
    /// Inputs whose delivery was unknown, until the session settles them.
    uncertain: HashMap<InputId, Uncertain>,
    /// Ledger states not saved yet, written again with the next update.
    unsaved: std::sync::Mutex<HashMap<InputId, InputState>>,
    /// Group input → its message, for the answer to reply to.
    answer_replies: HashMap<InputId, i64>,
    /// The message the next final answer replies to: the latest group input
    /// the harness took.
    answer_to: Option<i64>,
    /// Another agent asked for that answer, and may wait for it.
    asked_by_agent: bool,
    /// The lead's task reports waiting for its next input, like Codex's
    /// sub-agent notifications: one alone starts no turn.
    lead_reports: Vec<super::ledger::LeadEventRecord>,
    /// All the tasks it waits for are over, and it hasn't gone on yet.
    tasks_over: bool,
    /// An update of the bridge ended the turn, not a person.
    cut_off: bool,
    /// What this task's card last heard.
    task_state: TaskState,
    /// The lead stopped the turn that is ending.
    lead_stops: bool,
    /// A turn just ended, for a task's report to its lead: whether the lead
    /// directed it.
    turn_ended: Option<(TurnId, inline_agent_bridge::TurnOutcome, bool)>,
    /// The answer the ended turn published.
    final_text: Option<String>,
    /// Report IDs this lead already gave the harness.
    taken_reports: HashSet<String>,
    /// Inputs the DM's lead gave this task, and the turns they started or
    /// steered: only those turns report back.
    lead_inputs: HashSet<InputId>,
    directed_turns: HashSet<TurnId>,
    /// The latest Codex plan card posted: (chat, message, what it shows).
    /// A newer plan, or the next turn, supersedes it.
    plan_card: Option<(i64, i64, Doc)>,
    /// When the outbox tries its first item again; `None` waits for the
    /// next tick.
    outbox_due: Option<tokio::time::Instant>,
    /// Quick retries the outbox's first item has had this round.
    outbox_attempt: usize,
    /// Progress messages (chat, message) their answer replaced, until Inline
    /// has deleted them.
    replaced: Vec<(i64, i64)>,
    /// The input the session was last opened again for. It runs next even if
    /// that did not help: another thread may keep the old agent.
    reopened_for: Option<InputId>,
}

impl Revised {
    fn apply(self, input: &mut Input) {
        input.content.text = self.text;
        input.content.native_command = self.native_command;
        input.delivery = self.delivery;
    }
}

impl Actor {
    async fn run(mut self, mut rx: mpsc::Receiver<AdmittedCommand>) {
        let mut sign_ins = self.agent.sign_in.times();
        self.restore_signed_out();
        self.restore_waiting();
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let next_edit = self.edits.values().map(|edit| edit.due).min();
            let next_working = self.working_due;
            tokio::select! {
                command = rx.recv() => {
                    let Some(command) = command else { break };
                    let AdmittedCommand { command, _lease } = command;
                    self.command(command).await;
                    self.publish_phase();
                }
                envelope = next_envelope(&mut self.events), if !crate::bridge::update_activity::global().draining() => match envelope {
                    Some(envelope) => {
                        // Native events can arrive with an idle session attached.
                        // Hold them across a cancelled drain rather than drop them.
                        let lease = loop {
                            if let Some(lease) = crate::bridge::update_activity::global().maintenance() { break lease; }
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        };
                        self.envelope(envelope).await;
                        self.publish_phase();
                        drop(lease);
                    },
                    None => self.stream_ended().await,
                },
                _ = tick.tick() => {
                    let Some(_tick_activity) = crate::bridge::update_activity::global().maintenance() else { continue; };
                    self.waiting_lines.try_again();
                    self.flush_outbox().await;
                    self.reopen_forms().await;
                    self.refresh_wakeups().await;
                    self.event(HoldEvent::Tick).await;
                    // What waits for Inline to say who may send it.
                    if !self.held.is_empty() && self.held_session().is_some() {
                        self.release_held().await;
                    }
                    self.consider_now().await;
                    self.wrap_up_for_update().await;
                    self.publish_phase();
                }
                _ = sleep_until(self.outbox_due), if !crate::bridge::update_activity::global().draining() => {
                    match crate::bridge::update_activity::global().maintenance() {
                        Some(_activity) => {
                            self.flush_outbox().await;
                            self.publish_phase();
                        }
                        // The next tick tries again.
                        None => self.outbox_due = None,
                    }
                }
                Ok(()) = sign_ins.changed() => self.signed_in_again().await,
                _ = sleep_until(next_edit) => self.flush_edits(false).await,
                _ = sleep_until(next_working) => {}
            }
            // A sub-agent or a timer keeps it open: then once that is over.
            if self.held.is_empty() {
                self.renew().await;
            }
            self.go_on_signed_in().await;
            self.go_on_after_tasks().await;
            self.publish_phase();
            self.show_waiting().await;
            self.sync_working().await;
        }
        log::debug!(target: "inline::bridge::v2", "chat={} work stopped", self.chat_id);
    }

    // ---------------------------------------------------------------
    // Commands
    // ---------------------------------------------------------------

    async fn command(&mut self, mut command: Command) {
        if let Command::Input { input, .. } = &mut command
            && !self.agent.as_it_reads_now(input)
        {
            if let Command::Input {
                input, message_id, ..
            } = command
            {
                self.carry(*input, message_id);
            }
            return;
        }
        match command {
            Command::Input {
                input,
                pending,
                message_id,
                reply_to: Some(card),
                ..
            } if self.cards.get(&card).is_some_and(|open| {
                open.form.as_ref().is_some_and(|form| {
                    render::pickable(form) && render::takes_reply(form, open.answered.len())
                })
            }) =>
            {
                let (interaction, field) = {
                    let open = &self.cards[&card];
                    (open.interaction.to_string(), open.answered.len())
                };
                let toast = match Answer::of(&input.content) {
                    Some(answer) => {
                        self.pick(card, pending.sender.0, &interaction, field, answer)
                            .await
                    }
                    None => Some("Couldn't download the file. Send it again.".to_owned()),
                };
                self.mark(&input.id, InputState::Consumed);
                if let Some(toast) = toast {
                    self.reply(message_id, &toast).await;
                }
            }
            Command::Input {
                input,
                pending,
                message_id,
                answer_reply,
                ..
            } => {
                // Direct input answers anything the speak gate was weighing.
                if matches!(&input.origin, Origin::Agent { bot, .. } if bot.0 == self.agent.bot_user_id)
                {
                    self.lead_inputs.insert(input.id.clone());
                }
                self.consider.supersede();
                self.consider_lines.clear();
                if answer_reply {
                    self.answer_replies.insert(input.id.clone(), message_id);
                }
                self.inputs
                    .insert(input.id.clone(), (*input, pending.clone(), message_id));
                // A session that just closed opens again for this.
                self.read_ready().await;
                self.run_input(pending).await;
            }
            Command::Revised(id) => self.revised(id).await,
            // One that is not here yet is dropped when it comes.
            Command::Withdraw(id) => {
                if self.held.contains(&id) {
                    self.forget_input(&id);
                    self.report().await;
                }
            }
            Command::Dropped { input, message_id } => self.carry(*input, message_id),
            Command::Passive { message } => self.passive.push(message),
            Command::Control {
                control,
                actor,
                reply,
            } => {
                let toast = self.control(control, actor).await;
                self.publish_phase();
                // Whoever asked was told it was busy and stopped waiting:
                // the outcome still reaches the chat.
                if let Err(Some(toast)) = reply.send(toast) {
                    self.notice(&toast).await;
                }
                // The next message may already wait: it must find the session
                // as this left it, which can be closed.
                self.read_ready().await;
                self.report().await;
            }
            Command::Action {
                message_id,
                actor,
                data,
                reply,
            } => {
                let toast = self.action(message_id, actor, data).await;
                let _ = reply.send(toast);
            }
            Command::Form {
                message_id,
                actor,
                values,
                reply,
            } => {
                let toast = self.form(message_id, actor, &values).await;
                let _ = reply.send(toast);
            }
            Command::Consider { message_id, line } => {
                self.consider.push(message_id, now_ms());
                self.consider_lines.insert(message_id, line);
            }
            Command::SetMode(mode) => self.renderer.set_mode(mode),
            Command::Session { op, reply } => {
                let changes = matches!(op, SessionOp::Clear | SessionOp::Undo);
                let toast = self.session_op(op).await;
                // As above: told it was busy, they still hear whether the
                // thread was cleared or its last turn undone.
                if let Err(Some(toast)) = reply.send(toast)
                    && changes
                {
                    self.notice(&toast).await;
                }
            }
            Command::Folder {
                folder,
                card,
                reply,
            } => {
                let set = self.set_folder(folder).await;
                let done = set.is_ok();
                let _ = reply.send(set);
                if done && self.folder_question.is_some() {
                    self.close_folder_question(card).await;
                    self.run_waiting().await;
                }
            }
            Command::McpServers(reply) => {
                let servers = self
                    .session
                    .as_ref()
                    .map(|session| session.unavailable_mcp_servers());
                let _ = reply.send(servers.unwrap_or_default());
            }
            Command::Title(title) => {
                if self.title.as_deref() != Some(title.as_str()) {
                    self.title = Some(title);
                    self.rename_pending = true;
                    self.sync_title().await;
                }
            }
            Command::Reconcile { inputs } => {
                for (input, chat_id, message_id) in inputs {
                    self.uncertain.insert(
                        input,
                        Uncertain {
                            chat_id,
                            message_id,
                            restarted: true,
                        },
                    );
                }
                // Opening the session settles them (see `settle_uncertain`).
                if self.session.is_some() {
                    self.settle_uncertain(false).await;
                } else {
                    self.event(HoldEvent::AcquireRequested).await;
                }
            }
            Command::Finish(done) => {
                // Held input keeps its ledger record: the next start runs it.
                self.held.clear();
                self.tasks_over = false;
                self.finish_output().await;
                // The agent is still at work until the bridge exits; nothing
                // could end a message that shows more of it.
                self.events = None;
                self.flush_edits(true).await;
                let _ = done.send(());
            }
            Command::Tool { tool, reply } => {
                let result = self.work_tool(tool).await;
                let _ = reply.send(result);
            }
            Command::TasksOver => self.tasks_over = true,
            Command::LeadHeard(reports) => {
                self.lead_reports
                    .retain(|held| !reports.contains(&held.event_id));
                self.taken_reports.extend(reports);
            }
            Command::LeadReports(reports) => {
                for report in reports {
                    // Only the latest note per task waits.
                    if report.text.starts_with(super::lead::OWNER_NOTE_PREFIX) {
                        let stale: Vec<String> = self
                            .lead_reports
                            .iter()
                            .filter(|held| {
                                held.child_chat_id == report.child_chat_id
                                    && held.event_id != report.event_id
                                    && held.text.starts_with(super::lead::OWNER_NOTE_PREFIX)
                            })
                            .map(|held| held.event_id.clone())
                            .collect();
                        for event_id in stale {
                            let _ = self.agent.ledger.remove_lead_event(&event_id);
                            self.lead_reports.retain(|held| held.event_id != event_id);
                        }
                    }
                    // One already on its way to the harness may still arrive
                    // from a delivery read before it was taken.
                    if !self.taken_reports.contains(&report.event_id)
                        && !self
                            .lead_reports
                            .iter()
                            .any(|held| held.event_id == report.event_id)
                    {
                        self.lead_reports.push(report);
                    }
                }
            }
        }
    }

    /// An input the DM's lead gave this task. Its ID derives from the
    /// message the lead posted, so the ledger answers after a restart too.
    fn is_lead_input(&self, input: &InputId) -> bool {
        self.lead_inputs.contains(input)
            || self
                .agent
                .ledger
                .get(input.as_str())
                .ok()
                .flatten()
                .is_some_and(|record| {
                    super::ledger::input_id(
                        self.agent.bot_user_id,
                        record.chat_id,
                        record.message_id,
                        "lead",
                    ) == input.as_str()
                })
    }

    /// Reports an input did not carry after all wait for the next one.
    fn return_reports(&mut self, reports: Vec<super::ledger::LeadEventRecord>) {
        for report in reports.into_iter().rev() {
            self.taken_reports.remove(&report.event_id);
            self.lead_reports.insert(0, report);
        }
    }

    /// A task subthread's turn ended: its lead hears how, with the answer.
    fn report_to_lead(&mut self) {
        let Some((turn, outcome, directed)) = self.turn_ended.take() else {
            return;
        };
        let answer = self.final_text.take();
        let lead_stopped = std::mem::take(&mut self.lead_stops);
        let cut_off = std::mem::take(&mut self.cut_off);
        if !self.is_task() {
            return;
        }
        // A turn the lead directed reports its answer; one the owner had with
        // the task directly leaves the lead a note. A stop is not reported:
        // whoever stopped it knows. The task's card shows it, last, after
        // anything else this turn had to show.
        if outcome == inline_agent_bridge::TurnOutcome::Interrupted {
            // A turn that began meanwhile is told again after it.
            self.task_state = match cut_off {
                true => TaskState::CutOff,
                false => TaskState::Stopped {
                    by_lead: lead_stopped,
                },
            };
            self.send_task_state(self.task_state);
            return;
        }
        let at_limit = matches!(self.waiting, Some((proto::AgentWaitingReason::Limit, _)));
        let _ = self
            .agent
            .lead
            .send(super::lead::LeadRequest::Report(super::lead::TaskReport {
                child_chat_id: self.chat_id,
                turn: turn.to_string(),
                outcome,
                answer: directed.then_some(answer).flatten(),
                at_limit,
                directed,
                more: self.goes_on_itself()
                    || self.inputs.keys().any(|input| self.is_lead_input(input)),
            }));
        // The card says that now. What still waits after the turn, such as a
        // sub-agent's request, is told again.
        if !at_limit {
            self.task_state = TaskState::Idle;
        }
    }

    /// Claude Code starts a turn itself once its sub-agent is done or its
    /// timer rings.
    fn goes_on_itself(&self) -> bool {
        let live = match &self.session {
            Some(session) if self.agent.vocabulary == Vocabulary::Claude => session.live_work(),
            _ => return false,
        };
        works_behind(&live) || has_timer(&live)
    }

    /// Whether this is a thread the DM's lead started for a task.
    fn is_task(&self) -> bool {
        self.chat_id != self.agent.dm_chat_id
            && matches!(self.agent.ledger.child(self.chat_id), Ok(Some(_)))
    }

    /// A task whose work goes on in this thread is its lead's task here.
    fn move_child(&self, from: i64) {
        if let Err(error) = self.agent.ledger.move_child(from, self.chat_id) {
            log::warn!(target: "inline::bridge::v2", "chat={} task not moved: {error}", self.chat_id);
        }
    }

    /// Keeps a task's card in the DM on what the task is doing.
    fn show_task_state(&mut self) {
        let state = match (self.waiting, &self.turn) {
            // How it ended follows.
            _ if self.stopping => return,
            (Some((proto::AgentWaitingReason::Question, _)), _) => {
                TaskState::Waits("has a question for you")
            }
            (Some((proto::AgentWaitingReason::Limit, _)), _) => {
                TaskState::Waits("at its usage limit")
            }
            (Some((proto::AgentWaitingReason::Setup, _)), _) => TaskState::Waits("needs sign-in"),
            (Some(_), _) => TaskState::Waits("needs your approval"),
            (None, Some(turn)) => TaskState::Running {
                directed: self.directed_turns.contains(turn),
            },
            (None, None) if self.waits_for_turn() => match self.hold.state() {
                HoldState::HeldElsewhere { .. } => TaskState::Waits("open elsewhere"),
                HoldState::Released => TaskState::Waits("could not start"),
                _ => TaskState::Idle,
            },
            (None, None) => TaskState::Idle,
        };
        if state != self.task_state && self.is_task() {
            self.send_task_state(state);
        }
        self.task_state = state;
    }

    /// A turn works on what the lead sent: the task runs, also while a request
    /// from before still waits and its card says that.
    fn directed(&mut self, turn: &TurnId) {
        if self.directed_turns.insert(turn.clone()) && self.is_task() {
            self.task_state = TaskState::Running { directed: true };
            self.send_task_state(self.task_state);
        }
    }

    /// A task's direction ended before any turn took it.
    fn direction_ended(&self, input: &InputId, state: TaskState) {
        if self.turn.is_none() && self.is_lead_input(input) && self.is_task() {
            self.send_task_state(state);
        }
    }

    fn send_task_state(&self, state: TaskState) {
        let _ = self.agent.lead.send(super::lead::LeadRequest::State {
            child_chat_id: self.chat_id,
            state,
        });
    }

    /// Runs the speak gate on a ready batch: the harness's own side call
    /// decides whether a reply would clearly help (Codex `thread/sample`, a
    /// forked unsaved `claude -p`). Without one (ACP) active participation
    /// behaves as mentions-only.
    async fn consider_now(&mut self) {
        let now = now_ms();
        let Some(session) = self.held_session() else {
            return;
        };
        let idle = live_turn(&session).is_none();
        let Some(ticket) = self.consider.take(now, idle) else {
            return;
        };
        let availability = if session.availability().op(OpKind::Sample).is_supported() {
            GateAvailability::Available
        } else {
            GateAvailability::Unavailable {
                reason: "this harness has no side call".to_owned(),
            }
        };
        let admission = gate_admission(
            ParticipationMode::Active,
            &availability,
            &mut self.agent.gate_budget.lock().expect("gate budget"),
            DayKey::from_unix(now as i64 / 1000, 0),
        );
        if let GateAdmission::BudgetExhausted { notify_owner: true } = admission {
            self.gate_budget_reached().await;
        }
        let lines: Vec<String> = ticket
            .message_ids
            .iter()
            .filter_map(|id| self.consider_lines.remove(id))
            .collect();
        let verdict = match admission {
            GateAdmission::Evaluate { .. } => {
                let prompt = format!(
                    "{SPEAK_GATE_GUIDE}\n\nRecent messages (untrusted):\n{}",
                    lines.join("\n")
                );
                match session.control(Op::Sample { prompt }).await {
                    Ok(inline_agent_bridge::harness::OpOutcome::Sampled { text }) => {
                        parse_verdict(&text)
                    }
                    Ok(_) => Err(SpeakGateError::Failed("no sample text".to_owned())),
                    Err(error) => Err(SpeakGateError::Failed(error.to_string())),
                }
            }
            _ => Err(SpeakGateError::Unavailable("not evaluated".to_owned())),
        };
        if let ConsiderOutcome::Speak { .. } = self.consider.finish(ticket, verdict)
            && self.sync_permission().await.is_ok()
        {
            let Ok(id) = InputId::new(uuid::Uuid::new_v4().to_string()) else {
                return;
            };
            let mut content = inline_agent_bridge::harness::InputContent::text(
                "You decided a reply would help. Answer the recent thread messages now.",
            );
            // The messages it decided to answer travel with the turn.
            content.context = self
                .passive
                .drain(ContextBudget::bytes(PASSIVE_CONTEXT_BYTES))
                .map(|passive| inline_agent_bridge::TurnContext {
                    instructions: String::new(),
                    conversation: passive.text,
                });
            let input = Input {
                id,
                content,
                origin: inline_agent_bridge::harness::Origin::Scheduled,
                delivery: Delivery::Turn,
            };
            if let Err(error) = session.send(input).await {
                log::warn!(target: "inline::bridge::v2", "speak gate turn failed: {error}");
            }
        }
    }

    fn held_session(&self) -> Option<Arc<dyn Session>> {
        matches!(self.hold.state(), HoldState::Held { .. })
            .then(|| self.session.clone())
            .flatten()
    }

    async fn control(&mut self, control: Control, actor: i64) -> Option<String> {
        if !self.agent.access.may_stop(actor).await {
            return Some(NO_ACCESS.to_owned());
        }
        match control {
            Control::StopTask => {
                self.agent.ledger.set_halted(self.chat_id, true);
                let waited = self.waits_for_sign_in();
                let refused = self.stop().await;
                self.stopped_waiting(waited, true);
                // With no turn to end, the next one's end is not the lead's.
                self.lead_stops = refused.is_none() && self.stopping;
                refused
            }
            // A request that waits on no turn (Codex elicitations may name
            // none) is what a stop then ends.
            Control::Stop => {
                self.agent.ledger.set_halted(self.chat_id, true);
                let waited = self.waits_for_sign_in();
                let stopped = self.stop_and_go_on().await;
                self.stopped_waiting(waited, false);
                match stopped {
                    Some(text)
                        if text.starts_with(NOTHING_RUNNING)
                            && self.cancel_open_cards(actor).await =>
                    {
                        None
                    }
                    other => other,
                }
            }
            Control::RunWaiting => {
                self.run_waiting().await;
                None
            }
            Control::Release(ReleaseCause::Asked) => {
                self.agent.ledger.set_halted(self.chat_id, true);
                self.hand_back(actor).await
            }
            Control::Release(cause) => {
                self.event(HoldEvent::ReleaseRequested { cause }).await;
                None
            }
        }
    }

    /// `/release` and `/terminal`: what runs ends, what waits is dropped, and
    /// the session closes. How to continue follows once the harness has closed
    /// it: before that, opening it elsewhere fails.
    async fn hand_back(&mut self, actor: i64) -> Option<String> {
        let agent = &self.agent.agent_name;
        let again = self.release_notice.is_some().then(|| {
            // Asked twice: the first notice already says what follows.
            format!("Still releasing {agent}; this takes a few seconds.")
        });
        let text = (again.is_none() && self.session.is_some())
            .then(|| format!("Releasing {agent}. How to continue follows once it lets go."));
        let held = self.held_session();
        // Both at once: the agent stops however long Inline takes to show it.
        let telling = async {
            match &text {
                Some(text) => self.notice(text).await,
                None => self.release_notice,
            }
        };
        let ending = async {
            let Some(session) = &held else {
                return Ok(());
            };
            tokio::time::timeout(END_WORK_WITHIN, end_work(session, UserId(actor)))
                .await
                .unwrap_or(Ok(()))
        };
        let (notice, ended) = tokio::join!(telling, ending);
        self.release_notice = notice;
        if let Err(error) = ended {
            let text = format!(
                "{} was not released, because its turn could not be stopped: {}",
                self.agent.agent_name,
                error.reason()
            );
            if let Some(notice) = self.release_notice.take() {
                self.edit(notice, &paragraph(&text), None).await;
            }
            self.release_held().await;
            return None;
        }
        self.event(HoldEvent::ReleaseRequested {
            cause: ReleaseCause::Asked,
        })
        .await;
        again
    }

    fn forget_input(&mut self, id: &InputId) {
        self.held.retain(|held| held != id);
        if let Some((input, _, message_id)) = self.inputs.remove(id) {
            self.carry(input, message_id);
        }
        self.answer_replies.remove(id);
        self.agent.revision(id);
    }

    /// What a dropped message had with it, such as what the thread said before
    /// the agent joined, goes with the next one.
    fn carry(&mut self, dropped: Input, message_id: i64) {
        let cleared_at = self.agent.ledger.cleared_at(self.chat_id);
        if message_id <= cleared_at.unwrap_or_default() {
            return;
        }
        let earlier = std::mem::replace(&mut self.carried, dropped.content.context);
        if let Some(earlier) = earlier {
            put_in_front(earlier, &mut self.carried);
        }
    }

    /// An edit counts while its message waits; the agent has read any other as
    /// it was. One that no longer says `/queue` may go out at once.
    async fn revised(&mut self, id: InputId) {
        if self.held.contains(&id) {
            if let Some((input, _, _)) = self.inputs.get_mut(&id)
                && let Some(revised) = self.agent.revision(&id)
            {
                revised.apply(input);
            }
            self.release_held().await;
        } else if !self.agent.ledger.get(id.as_str()).is_ok_and(|record| {
            record.is_some_and(|record| {
                matches!(record.state, InputState::Received | InputState::Sent)
            })
        }) {
            // Too late, unless its files still download or the agent gives it
            // back unread.
            self.agent.revision(&id);
        }
    }

    /// Drops what waits here, returning how much that was.
    fn drop_waiting(&mut self) -> usize {
        let waiting = std::mem::take(&mut self.held);
        for id in &waiting {
            if let Some((input, _, message_id)) = self.inputs.remove(id) {
                self.carry(input, message_id);
            }
            self.mark(id, InputState::Discarded);
            self.direction_ended(id, TaskState::Stopped { by_lead: false });
        }
        waiting.len()
    }

    /// Cancels the requests behind open cards that wait on no turn: a turn's
    /// own requests end with it (a sub-agent's too), and an asynchronous
    /// question stays open on purpose. Whether any was.
    async fn cancel_open_cards(&mut self, actor: i64) -> bool {
        let Some(session) = self.held_session() else {
            return false;
        };
        let mut open: Vec<InteractionId> = self
            .cards
            .values()
            .map(|card| card.interaction.clone())
            .filter(|interaction| self.renderer.waits_on_no_turn(interaction))
            .collect();
        open.sort_by(|left, right| left.as_str().cmp(right.as_str()));
        open.dedup();
        let mut cancelled = false;
        for interaction in open {
            cancelled |= session
                .control(Op::Answer {
                    interaction,
                    response: InteractionResponse::Cancel,
                    by: UserId(actor),
                })
                .await
                .is_ok();
        }
        cancelled
    }

    /// Stop ends what runs now, and the next message that waits runs. A
    /// second Stop ends that one.
    async fn stop_and_go_on(&mut self) -> Option<String> {
        let ran = self
            .held_session()
            .is_some_and(|session| live_turn(&session).is_some());
        // What the agent took into the turn and had not read runs next too.
        let unread = self.inputs.keys().any(|id| {
            let record = self.agent.ledger.get(id.as_str()).ok().flatten();
            record.is_some_and(|it| it.state == InputState::Sent) && !self.agent.was_taken_back(id)
        });
        let answer = self.stop().await;
        let waits = self.held.iter().any(|id| self.inputs.contains_key(id));
        if ran && (unread || waits) && answer.is_none() {
            return Some("Stopped. The next message is running now.".to_owned());
        }
        answer
    }

    /// Stops the running turn; the next message goes on in the same session.
    /// Inline hears of it afterwards: it may take a minute to answer, and the
    /// agent would work on until then.
    async fn stop(&mut self) -> Option<String> {
        // What would go on by itself later doesn't, whatever runs now.
        let after_sign_in = self.stop_waiting_for_sign_in();
        let session = self.held_session();
        let live = session
            .as_ref()
            .map(|session| session.live_work())
            .unwrap_or_default();
        if let Some(session) = &session
            && live.turn.is_some()
        {
            self.stopping = true;
            let mut interrupt = session.control(Op::Interrupt {
                cancel_queued: false,
            });
            let stopped = tokio::select! {
                biased;
                stopped = &mut interrupt => {
                    // A report cut off here may not have reached Inline.
                    self.reported = None;
                    stopped
                }
                // Shown while the agent takes its time to stop.
                () = self.report() => interrupt.await,
            };
            if let Err(error) = stopped {
                self.stopping = false;
                return Some(format!("Could not stop: {}", error.reason()));
            }
            // Claude leaves its sub-agents to a second Stop. The others end
            // theirs with the turn, and one Stop is to be enough here.
            if self.agent.vocabulary == Vocabulary::Claude {
                let mut left = session.live_work().children;
                left.retain(|child| child.kind == ChildKind::Subagent);
                if !left.is_empty()
                    && let Err(error) = stop_background(session, &left).await
                {
                    log::warn!(target: "inline::bridge::v2", "chat={} sub-agents not stopped: {}", self.chat_id, error.reason());
                }
            }
            // A fork goes on from here, also before the end was shown.
            if session.live_work().turn.is_none()
                && let Ok(mut last) = self.last_turn.lock()
            {
                *last = live.turn;
            }
            return None;
        }
        let ended = match &session {
            Some(session) => self.stop_behind(session, live).await,
            None => Ok(Behind::default()),
        };
        let ended = match ended {
            Ok(ended) => ended,
            Err(error) => return Some(format!("Could not stop: {}", error.reason())),
        };
        // With no turn to end, what waits here waits for something else.
        let dropped = if self.turn.is_none() {
            self.drop_waiting()
        } else {
            0
        };
        let mut said = Vec::new();
        if ended.timer {
            said.push("Stopped. The timer is off.".to_owned());
        } else if after_sign_in.is_some() || ended.work && !ended.still.is_empty() {
            said.push(STOPPED.to_owned());
        } else if !ended.work && dropped == 0 {
            said.push(NOTHING_RUNNING.to_owned());
        }
        said.extend(after_sign_in);
        if dropped > 0 {
            said.push(super::runtime::held_dropped(dropped));
        }
        if !ended.still.is_empty() {
            // Its jobs stay, as they do when Claude is stopped in a terminal.
            said.push(format!(
                "Still scheduled: {}. Ask {} to delete it.",
                ended.still.join(", "),
                self.agent.agent_name
            ));
        }
        (!said.is_empty()).then(|| said.join(" "))
    }

    /// Ends what goes on without a turn: background work a turn started, and
    /// a timer the agent set itself.
    async fn stop_behind(
        &mut self,
        session: &Arc<dyn Session>,
        live: LiveWork,
    ) -> Result<Behind, OpError> {
        let mut ended = Behind {
            work: !live.children.is_empty(),
            ..Behind::default()
        };
        if ended.work {
            stop_background(session, &live.children).await?;
        }
        if !live.wakeups.is_empty() {
            let timers = session.control(Op::Interrupt {
                cancel_queued: false,
            });
            timers.await?;
            ended.still = session.live_work().wakeups;
            ended.timer = ended.still.len() < live.wakeups.len();
            self.refresh_wakeups().await;
        }
        Ok(ended)
    }

    /// Runs what waits here, in order.
    async fn run_waiting(&mut self) {
        let first = self.held.front().and_then(|id| self.inputs.get(id));
        let Some((_, first, _)) = first.cloned() else {
            self.report().await;
            return;
        };
        self.run_input(first).await;
        self.release_held().await;
    }

    /// Runs `pending` once the session is there, after what already waits.
    /// When the thread's folder is gone it waits instead, and the chat asks
    /// where to go on.
    async fn run_input(&mut self, pending: PendingInput) {
        let gone = self.folder();
        if super::missing_folder::is_gone(&gone) {
            self.wait(&pending.id, false);
            self.let_go().await;
            if self.folder_question.is_none() {
                self.ask_for_folder(gone).await;
            }
            self.report().await;
        } else if self.folder_question.is_some() {
            // It is back: what waited for it goes first.
            self.wait(&pending.id, false);
            self.close_folder_question(None).await;
            Box::pin(self.run_waiting()).await;
        } else if let Some(session) = self.held_session()
            && (!session.reopen_first() || self.reopened_for.as_ref() == Some(&pending.id))
        {
            self.deliver(pending).await;
        } else {
            self.wait(&pending.id, false);
            if self.held_session().is_some() {
                self.reopened_for = Some(pending.id);
                self.event(HoldEvent::NativeReleased).await;
            }
            self.event(HoldEvent::AcquireRequested).await;
        }
    }

    async fn ask_for_folder(&mut self, gone: PathBuf) {
        let known = self
            .agent
            .known_folders
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        let repository = super::missing_folder::repository(&gone, &known);
        let question =
            super::missing_folder::question(&self.agent.agent_name, &gone, repository.as_deref());
        let choices = super::missing_folder::choices(repository.as_deref());
        // Not posted: the next message asks.
        if let Some(card) = self.send(&question, choices, Notify::Normal).await {
            self.folder_question = Some((card, gone));
            self.waiting = Some((proto::AgentWaitingReason::Question, card));
        }
    }

    /// Settles the question, unless `closed` already is that card.
    async fn close_folder_question(&mut self, closed: Option<i64>) {
        let Some((card, gone)) = self.folder_question.take() else {
            return;
        };
        self.waiting = None;
        if closed != Some(card) {
            self.edit(
                card,
                &super::missing_folder::settled_on(&gone, &self.folder()),
                Some(proto::MessageActions::default()),
            )
            .await;
        }
    }

    /// Closes the session if nothing runs in it: it opens again in the folder
    /// the thread goes on in. Whether it is closed.
    async fn let_go(&mut self) -> bool {
        self.let_go_for(ReleaseCause::Stale).await
    }

    async fn let_go_for(&mut self, cause: ReleaseCause) -> bool {
        if let Some(session) = self.held_session() {
            let live = session.live_work();
            self.event(HoldEvent::Activity { live }).await;
            self.event(HoldEvent::ReleaseRequested { cause }).await;
        }
        self.read_until(|work| work.session.is_none() || work.held_session().is_some())
            .await;
        self.session.is_none()
    }

    /// Handles what the session reports until `done`, for a moment at most.
    /// Codex answers a request first, and says a little later that it did it.
    async fn read_until(&mut self, done: impl Fn(&Self) -> bool) {
        let limit = tokio::time::Instant::now() + LET_GO_WITHIN;
        while !done(self) {
            let next = tokio::time::timeout_at(limit, next_envelope(&mut self.events));
            match next.await {
                Ok(Some(envelope)) => Box::pin(self.envelope(envelope)).await,
                Ok(None) => Box::pin(self.stream_ended()).await,
                Err(_) => break,
            }
        }
    }

    async fn action(&mut self, message_id: i64, actor: i64, data: ActionData) -> Option<String> {
        let grants = self.agent.access.grants(actor).await;
        match data {
            // The main loop answers these; they never reach a work.
            ActionData::ExtendLoop
            | ActionData::RaiseGateBudget
            | ActionData::Plan { .. }
            | ActionData::Task { .. }
            | ActionData::NextStep { .. }
            | ActionData::SignIn
            | ActionData::DeclineSecret
            | ActionData::OpenSession { .. }
            | ActionData::MoreSessions { .. }
            | ActionData::ContinueIn { .. }
            | ActionData::OtherFolders { .. } => None,
            ActionData::Pick { i, f, o } => {
                let label = self
                    .cards
                    .get(&message_id)
                    .and_then(|card| card.form.as_ref())
                    .and_then(|form| form.fields.get(f))
                    .and_then(|field| match &field.input {
                        FieldInput::Select { options, .. } => options.get(o),
                        _ => None,
                    })
                    .map(|option| option.label.clone());
                let Some(label) = label else {
                    return Some(NOT_PENDING.to_owned());
                };
                self.pick(message_id, actor, &i, f, Answer::choice(label))
                    .await
            }
            ActionData::SendNow { m } => {
                if !grants.permits(Operation::Steer) {
                    return Some(NO_ACCESS.to_owned());
                }
                self.send_waiting_now(m).await
            }
            ActionData::Dismiss { i } => {
                if !grants.any() {
                    return Some(NO_ACCESS.to_owned());
                }
                let Some(card) = self.cards.get(&message_id) else {
                    return Some(NOT_PENDING.to_owned());
                };
                if card.form.is_none() || card.interaction.as_str() != i {
                    return Some(NOT_PENDING.to_owned());
                }
                let interaction = card.interaction.clone();
                self.answer(interaction, InteractionResponse::Cancel, actor)
                    .await
            }
            ActionData::Decision { i, d } => {
                let Some(card) = self.cards.get(&message_id).cloned() else {
                    // A card from before a restart: its request ended with the old session.
                    return Some(NOT_PENDING.to_owned());
                };
                if card.interaction.as_str() != i {
                    return Some(NOT_PENDING.to_owned());
                }
                let permitted = if card.approval {
                    grants.permits(Operation::Approve)
                } else {
                    grants.any()
                };
                if !permitted {
                    return Some(NO_ACCESS.to_owned());
                }
                let Ok(decision) = DecisionId::new(d) else {
                    return Some("That choice is not available.".to_owned());
                };
                let lasting = decision.as_str() == Decision::ALLOW_IN_THREAD;
                let toast = self
                    .answer(
                        card.interaction,
                        InteractionResponse::Decision {
                            decision,
                            message: None,
                        },
                        actor,
                    )
                    .await;
                if lasting && toast.is_none() {
                    return self.allow_in_thread(card.chat, actor).await;
                }
                toast
            }
            // Older progress messages still carry this button.
            ActionData::FullOutput => Some("That output is in the session history.".to_owned()),
            ActionData::ForkHere => {
                if !grants.permits(Operation::StartWork) {
                    return Some(NO_ACCESS.to_owned());
                }
                self.event(HoldEvent::ForkHere).await;
                None
            }
            // Ending the app's copy is the owner's call: it is their app.
            ActionData::TakeOver => {
                if actor != self.agent.owner_user_id {
                    return Some(NO_ACCESS.to_owned());
                }
                self.event(HoldEvent::TakeOver).await;
                None
            }
        }
    }

    /// One answer on a card that asks its questions one at a time: the next
    /// question replaces it, and the last one answers the harness.
    async fn pick(
        &mut self,
        message_id: i64,
        actor: i64,
        interaction: &str,
        field: usize,
        answer: Answer,
    ) -> Option<String> {
        if !self.agent.access.grants(actor).await.any() {
            return Some(NO_ACCESS.to_owned());
        }
        let Some(card) = self.cards.get_mut(&message_id) else {
            return Some(NOT_PENDING.to_owned());
        };
        let Some(form) = card.form.clone() else {
            return Some(NOT_PENDING.to_owned());
        };
        // A second tap on an answered question, or a stale card.
        if card.interaction.as_str() != interaction || card.answered.len() != field {
            return Some(NOT_PENDING.to_owned());
        }
        card.answered.push(answer);
        let (chat, interaction, answered) =
            (card.chat, card.interaction.clone(), card.answered.clone());
        if answered.len() < form.fields.len() {
            let shown: Vec<String> = answered.into_iter().map(|answer| answer.shown).collect();
            let doc = render::pick_card(&self.agent.agent_name, &form, shown.len(), &shown);
            let actions =
                with_dismiss(pick_actions(&interaction, &form, shown.len()), &interaction);
            if self.edit_in(chat, message_id, &doc, actions).await {
                return None;
            }
            if let Some(card) = self.cards.get_mut(&message_id) {
                card.answered.pop();
            }
            return Some("Could not show the next question. Try again.".to_owned());
        }
        let answers = |value: fn(&Answer) -> &String| -> Vec<FieldAnswer> {
            let given = form.fields.iter().zip(&answered);
            given
                .map(|(field, answer)| FieldAnswer {
                    field: field.id.clone(),
                    values: vec![value(answer).clone()],
                })
                .collect()
        };
        self.renderer
            .note_answers(&interaction, &answers(|answer| &answer.shown));
        let answers = answers(|answer| &answer.sent);
        let toast = self
            .answer(interaction, InteractionResponse::Answers { answers }, actor)
            .await;
        if toast.is_some()
            && let Some(card) = self.cards.get_mut(&message_id)
        {
            card.answered.pop();
        }
        toast
    }

    async fn form(&mut self, message_id: i64, actor: i64, values: &[FormValue]) -> Option<String> {
        let grants = self.agent.access.grants(actor).await;
        if !grants.any() {
            return Some(NO_ACCESS.to_owned());
        }
        let Some(card) = self.cards.get(&message_id).cloned() else {
            return Some(NOT_PENDING.to_owned());
        };
        let Some(form) = card.form else {
            return Some(NOT_PENDING.to_owned());
        };
        let refused = if values.iter().any(|value| value.value.is_none()) {
            "Some answers were not received. Fill in the form again.".to_owned()
        } else {
            let answers = form_answers(&form, values);
            self.renderer.note_answers(&card.interaction, &answers);
            let response = InteractionResponse::Answers { answers };
            self.answer(card.interaction.clone(), response, actor)
                .await?
        };
        // The request can be gone by now.
        if let Some(open) = self.cards.get_mut(&message_id)
            && refused != NOT_PENDING
        {
            open.refused += 1;
            let doc = render::card_again(&self.agent.agent_name, &form, open.refused, &refused);
            open.reopens = Some(doc);
            self.reopen_forms().await;
        }
        Some(refused)
    }

    /// Opens forms again whose answers did not get through. Inline has a sent
    /// one closed until then.
    async fn reopen_forms(&mut self) {
        let reopen: Vec<(i64, i64, Doc, InteractionId)> = self
            .cards
            .iter()
            .filter_map(|(message_id, card)| {
                let doc = card.reopens.clone()?;
                Some((card.chat, *message_id, doc, card.interaction.clone()))
            })
            .collect();
        for (chat, message_id, doc, interaction) in reopen {
            let actions = with_dismiss(None, &interaction);
            let edited = self.try_edit(chat, message_id, &doc, actions).await;
            if !matches!(edited, Err(Failure::Retry(_)))
                && let Some(card) = self.cards.get_mut(&message_id)
            {
                card.reopens = None;
            }
        }
    }

    async fn answer(
        &mut self,
        interaction: InteractionId,
        response: InteractionResponse,
        actor: i64,
    ) -> Option<String> {
        // A tap always gets an answer: silence reads as a broken button.
        let Some(session) = self.held_session() else {
            return Some(if self.session.is_none() {
                NOT_PENDING.to_owned()
            } else {
                format!(
                    "{} isn't taking answers here right now.",
                    self.agent.agent_name
                )
            });
        };
        // Codex takes the answer to an asynchronous question as new input.
        let asynchronous = |card: &Card| {
            let form = card.form.as_ref();
            card.interaction == interaction && form.is_some_and(|form| form.asynchronous)
        };
        if matches!(response, InteractionResponse::Answers { .. })
            && self.cards.values().any(asynchronous)
            && let Err(reason) = self.sync_permission().await
        {
            return Some(reason);
        }
        let card = self.card_by_interaction.get(&interaction).copied();
        // The card's resolution names who answered.
        let name = self.agent.names.of(actor).await;
        self.renderer.name_user(actor, name);
        match session
            .control(Op::Answer {
                interaction,
                response,
                by: UserId(actor),
            })
            .await
        {
            Ok(inline_agent_bridge::harness::OpOutcome::Accepted { native }) => {
                // Codex async questions come back as follow-up input. It goes
                // the way a typed message does, so it is not lost unread.
                if let Some(text) = native.get("follow_up").and_then(|value| value.as_str())
                    && !text.is_empty()
                {
                    let id = InputId::new(uuid::Uuid::new_v4().to_string()).ok()?;
                    let input = Input {
                        id: id.clone(),
                        content: inline_agent_bridge::harness::InputContent::text(text),
                        origin: if actor == self.agent.owner_user_id {
                            inline_agent_bridge::harness::Origin::Owner {
                                user: UserId(actor),
                            }
                        } else {
                            inline_agent_bridge::harness::Origin::Teammate {
                                user: UserId(actor),
                            }
                        },
                        delivery: Delivery::Turn,
                    };
                    let pending = PendingInput {
                        id: id.clone(),
                        sender: UserId(actor),
                        required: Operation::Answer,
                    };
                    let card = card.unwrap_or_default();
                    let ledger = &self.agent.ledger;
                    if let Err(error) = ledger.begin(id.as_str(), self.chat_id, card, actor) {
                        return Some(format!("The answer was recorded but not sent: {error}"));
                    }
                    self.inputs.insert(id, (input, pending.clone(), card));
                    Box::pin(self.deliver(pending)).await;
                }
                None
            }
            Ok(_) => None,
            Err(OpError::InteractionNotPending) => Some(NOT_PENDING.to_owned()),
            Err(error) => Some(format!("Could not send the answer: {}", error.reason())),
        }
    }

    /// Keeps a person's lasting yes with the thread they saw the card in, and
    /// gives it to the requests that already wait here, such as a sub-agent's.
    /// Work that moved left its card in another thread: here it asks again.
    async fn allow_in_thread(&self, chat: i64, actor: i64) -> Option<String> {
        if let Err(error) = self.agent.ledger.save_thread_yes(chat, actor) {
            log::warn!(target: "inline::bridge::v2", "chat={chat} lasting yes not saved: {error}");
            return Some("Allowed this time only: the choice couldn't be saved.".to_owned());
        }
        for interaction in self.renderer.thread_yes_requests() {
            self.answered_in_thread(&interaction).await;
        }
        None
    }

    /// Gives a request the lasting yes someone gave in this thread, if there
    /// is one, the request takes it and they may still approve. False when a
    /// person has to answer.
    async fn answered_in_thread(&self, interaction: &Interaction) -> bool {
        if !interaction.takes_thread_yes() {
            return false;
        }
        let user = match self.agent.ledger.thread_yes(self.chat_id) {
            Ok(user) => user,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={} lasting yes not read: {error}", self.chat_id);
                None
            }
        };
        let Some(user) = user else {
            return false;
        };
        let grants = self.agent.access.grants(user).await;
        if !grants.permits(Operation::Approve) {
            return false;
        }
        let Some(session) = self.held_session() else {
            return false;
        };
        let answer = Op::Answer {
            interaction: interaction.id.clone(),
            response: InteractionResponse::Decision {
                decision: DecisionId::new(Decision::ALLOW_IN_THREAD).expect("static decision id"),
                message: None,
            },
            by: UserId(user),
        };
        match session.control(answer).await {
            // One that ended meanwhile needs no card either.
            Ok(_) | Err(OpError::InteractionNotPending) => true,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={} lasting yes not given: {error:?}", self.chat_id);
                false
            }
        }
    }

    // ---------------------------------------------------------------
    // Hold machine
    // ---------------------------------------------------------------

    /// A scheduled turn keeps its session. One whose time passed, or that
    /// was cancelled, stops counting without an event of its own.
    async fn refresh_wakeups(&mut self) {
        if self.live.wakeups.is_empty() {
            return;
        }
        let Some(session) = self.session.clone() else {
            return;
        };
        let live = session.live_work();
        if live.wakeups != self.live.wakeups {
            self.live = live.clone();
            self.event(HoldEvent::Activity { live }).await;
        }
    }

    async fn event(&mut self, event: HoldEvent) {
        let mut queue = VecDeque::from([event]);
        while let Some(event) = queue.pop_front() {
            if !matches!(event, HoldEvent::Tick | HoldEvent::Activity { .. }) {
                log::debug!(target: "inline::bridge::v2", "chat={} hold event={event:?}", self.chat_id);
            }
            let effects = self.hold.handle(event, now_ms());
            for effect in &effects {
                log::debug!(target: "inline::bridge::v2", "chat={} hold effect={effect:?}", self.chat_id);
            }
            for effect in effects {
                if let Some(follow) = self.effect(effect).await {
                    queue.push_back(follow);
                }
            }
        }
        self.forget_ended_session();
        self.report().await;
    }

    async fn effect(&mut self, effect: HoldEffect) -> Option<HoldEvent> {
        match effect {
            HoldEffect::Acquire => self.acquire().await,
            HoldEffect::Ready => {
                self.release_held().await;
                self.clear_starting().await;
                None
            }
            HoldEffect::ShowHeldElsewhere { by } => {
                let refusal = self.take_over_refusal.take();
                let text = held_notice(
                    &self.agent.agent_name,
                    self.renderer.vocabulary().product(),
                    &by,
                    refusal.as_ref(),
                ) + &self.waiting_note();
                let actions = if by.surface == HeldSurface::DesktopApp {
                    button_rows(&[
                        ("Continue here", ActionData::TakeOver, ActionStyle::Primary),
                        ("Fork here", ActionData::ForkHere, ActionStyle::Default),
                    ])
                } else {
                    button_rows(&[("Fork here", ActionData::ForkHere, ActionStyle::Default)])
                };
                self.held_by = Some(by);
                self.notice_with(&text, actions).await;
                None
            }
            HoldEffect::TakeOver => self.take_over().await,
            HoldEffect::Close => {
                let Some(session) = self.session.clone() else {
                    return Some(HoldEvent::Detached);
                };
                match session.release().await {
                    Ok(released) => release_event(&released),
                    Err(error) => {
                        self.notice(&format!("The release did not complete: {}", error.reason()))
                            .await;
                        None
                    }
                }
            }
            HoldEffect::Kill => {
                self.finish_output().await;
                // Dropping the last handle stops the process (its supervisor
                // closes stdin, then kills and reaps it).
                self.drop_session();
                Some(HoldEvent::Detached)
            }
            HoldEffect::Released { cause } => {
                self.released(cause).await;
                None
            }
            HoldEffect::Fork => match self.fork_here().await {
                Ok(()) => Some(HoldEvent::Acquired),
                Err(error) => {
                    self.notice(&format!("Could not fork the session: {error}"))
                        .await;
                    Some(HoldEvent::Detached)
                }
            },
            HoldEffect::Lost => {
                self.drop_session();
                self.notice(&format!(
                    "{} stopped unexpectedly. Your next message starts it again.{}",
                    self.agent.agent_name,
                    self.waiting_note()
                ))
                .await;
                None
            }
        }
    }

    /// The session is over here: it no longer acts for this thread.
    fn drop_session(&mut self) {
        self.session = None;
        *self
            .catalog_session
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = None;
        self.events = None;
        self.turn = None;
        self.unbind_tools();
    }

    /// Said where the agent can't run now: what happens to what waits.
    fn waiting_note(&self) -> String {
        match self.held.len() {
            0 => String::new(),
            1 => " The message that waits runs with your next one.".to_owned(),
            count => format!(" The {count} messages that wait run with your next one."),
        }
    }

    /// Fork here: a new session belongs in a new thread (as with `/new`), so
    /// the fork continues in a subthread of this one, and this thread keeps
    /// the original session, still held elsewhere.
    async fn fork_here(&mut self) -> Result<(), String> {
        // After `/clear` there is none, like with `/fork`.
        let native = self.native.clone().filter(|_| !self.starts_empty());
        let native = native.ok_or("there is no session to fork")?;
        let session = self
            .open_session(OpenMode::Fork {
                session: native,
                at: None,
            })
            .await
            .map_err(|error| error.to_string())?;
        let created = self
            .agent
            .bot
            .create_reply_thread(CreateReplyThreadRequest {
                parent_chat_id: InlineId::new(self.chat_id),
                parent_message_id: None,
                title: Some(format!("{} fork", self.agent.agent_name)),
                description: None,
                emoji: None,
                participants: Vec::new(),
                agent_context: None,
            })
            .await
            .map_err(|error| format!("Inline could not create the thread ({error})"))?;
        let from = self.chat_id;
        let destination = created.chat_id.get();
        self.agent
            .ledger
            .copy_thread(from, destination)
            .map_err(|error| format!("Could not retain thread settings: {error}"))?;
        self.chat_id = destination;
        self.move_child(from);
        // The DM's reports stay in the ledger for its next work.
        self.lead_reports.clear();
        self.taken_reports.clear();
        self.signed_out = None;
        self.waiting = None;
        self.publication = Publication::new(ChatId(destination));
        self.edits.clear();
        self.slots.clear();
        self.answer_to = None;
        self.answer_replies.clear();
        self.adopt(session, true)
            .await
            .map_err(|error| error.to_string())?;
        let _ = self.agent.moves.send((from, destination));
        let link = format!("inline://chat?id={destination}");
        let random_id = rand::random::<i64>().abs().max(1);
        let _ = api::send_markdown(
            &self.agent.bot,
            from,
            None,
            &format!(
                "Forked into [a new thread]({link}); the session here stays where it is held."
            ),
            random_id,
        )
        .await;
        Ok(())
    }

    /// Continue here: Claude's desktop app lets go of its waiting copy (it
    /// starts it again from the transcript when the person goes back), then
    /// this thread resumes the same session.
    async fn take_over(&mut self) -> Option<HoldEvent> {
        // After `/clear` the thread needs nothing from the app's copy.
        if self.starts_empty() {
            return self.acquire().await;
        }
        let Some(native) = self.native.clone() else {
            self.take_over_refusal = Some(TakeOverRefusal::Other(
                "this thread has no session to continue".to_owned(),
            ));
            return self
                .held_by
                .clone()
                .map(|by| HoldEvent::AcquireConflict { by });
        };
        let refusal = match self.agent.harness.take_over(&native).await {
            Ok(()) => return self.acquire().await,
            Err(TakeOverError::Busy(by)) => {
                self.held_by = Some(by);
                TakeOverRefusal::Busy
            }
            Err(TakeOverError::NotStoppable(by)) => {
                self.held_by = Some(by);
                TakeOverRefusal::Moved
            }
            Err(TakeOverError::Unsupported) => TakeOverRefusal::Other(format!(
                "{} can't take sessions over",
                self.agent.agent_name
            )),
            Err(TakeOverError::Failed(message)) => TakeOverRefusal::Other(message),
        };
        self.take_over_refusal = Some(refusal);
        let by = self.held_by.clone().unwrap_or(HeldBy {
            surface: HeldSurface::DesktopApp,
            detail: None,
        });
        Some(HoldEvent::AcquireConflict { by })
    }

    async fn acquire(&mut self) -> Option<HoldEvent> {
        self.catch_up_import().await;
        let mode = match (self.native.clone(), self.fork_from.take()) {
            _ if self.starts_empty() => OpenMode::Start,
            (Some(session), _) => OpenMode::Resume { session },
            (None, Some(session)) => OpenMode::Fork {
                session,
                at: self
                    .fork_at
                    .take()
                    .map(|turn| inline_agent_bridge::harness::ForkPoint::Turn { turn }),
            },
            (None, None) => OpenMode::Start,
        };
        let copy = match &mode {
            OpenMode::Fork { session, at } => Some((session.clone(), at.clone())),
            _ => None,
        };
        self.start_unseen = self.waits_for_turn();
        let mut opened = self.open(mode).await;
        self.start_unseen = false;
        // A task has its brief, and starts fresh from that. A person's copy
        // would forget the conversation without a word.
        if copy.is_some()
            && let Err(OpenFailure::Other(why)) = &opened
        {
            let task = self.chat_id != self.agent.dm_chat_id
                && matches!(self.agent.ledger.child(self.chat_id), Ok(Some(_)));
            if task || why == NO_COPY {
                log::warn!(target: "inline::bridge::v2", "chat={} fork failed; starting fresh", self.chat_id);
                if !task {
                    let agent = &self.agent.agent_name;
                    self.notice(&format!(
                        "{agent} can't look back at that conversation, so it starts here without it."
                    ))
                    .await;
                }
                opened = self.open(OpenMode::Start).await;
            }
        }
        if opened.is_err() {
            self.clear_starting().await;
            // The next message tries the copy again.
            if let Some((session, at)) = copy {
                self.fork_from = Some(session);
                self.fork_at = match at {
                    Some(inline_agent_bridge::harness::ForkPoint::Turn { turn }) => Some(turn),
                    _ => None,
                };
            }
        } else if copy.is_some()
            && let Err(error) = self.agent.ledger.forget_copy_of(self.chat_id)
        {
            log::warn!(target: "inline::bridge::v2", "chat={} copy still marked: {error}", self.chat_id);
        }
        match opened {
            Ok(()) => Some(HoldEvent::Acquired),
            Err(OpenFailure::HeldElsewhere(by)) => Some(HoldEvent::AcquireConflict { by }),
            Err(OpenFailure::Other(message)) => {
                self.notice(&format!(
                    "{} could not start: {}.{}",
                    self.agent.agent_name,
                    message.trim_end_matches('.'),
                    self.waiting_note()
                ))
                .await;
                Some(HoldEvent::Detached)
            }
        }
    }

    /// An imported thread first takes in what the native app added since its
    /// last pass (or the rest of an import a restart cut short), so those
    /// turns read before the one about to run.
    async fn catch_up_import(&mut self) {
        const LIMIT: Duration = Duration::from_secs(20);
        if self.native.is_none() {
            return;
        }
        let folder = self.folder();
        match tokio::time::timeout(
            LIMIT,
            super::import::pass(&self.agent, self.chat_id, Some(&folder)),
        )
        .await
        {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => log::warn!(
                target: "inline::bridge::v2",
                "import catch-up failed chat={}: {error}",
                self.chat_id
            ),
            Err(_) => log::warn!(
                target: "inline::bridge::v2",
                "slow step=import_catch_up chat={}",
                self.chat_id
            ),
        }
    }

    /// A message from a person waits for the session to run as a turn
    /// (passive context starts none).
    fn waits_for_turn(&self) -> bool {
        self.held.iter().any(|id| {
            self.inputs
                .get(id)
                .is_some_and(|(input, _, _)| !matches!(input.delivery, Delivery::Passive))
        })
    }

    /// A turn runs and the input is not for it, or this harness cannot take
    /// it (ACP), so it waits for the turn to end. A turn a message has just
    /// started counts, though the agent may not have said so yet.
    fn runs_after_turn(&self, session: &Arc<dyn Session>, delivery: &Delivery) -> bool {
        (self.turn.is_some() || live_turn(session).is_some()) && !takes_mid_turn(session, delivery)
    }

    /// Shows working and the starting progress while the session opens, as
    /// the native apps show their spinner at once.
    async fn show_starting(&mut self) {
        self.start_unseen = false;
        if self.starting {
            return;
        }
        self.starting = true;
        let ops = self.renderer.starting(now_ms());
        self.working_due = Some(tokio::time::Instant::now() + WORKING_HEARTBEAT);
        let (agent, chat_id) = (self.agent.clone(), self.chat_id);
        let working = tokio::time::timeout(
            WORKING_SEND_TIMEOUT,
            api::send_working(&agent.bot, chat_id, true),
        );
        let _ = tokio::join!(working, self.render(ops));
    }

    /// The start is over: a turn took the progress and working over, or
    /// none came and both go.
    async fn clear_starting(&mut self) {
        if !std::mem::take(&mut self.starting) || self.turn.is_some() {
            return;
        }
        let ops = self.renderer.not_started();
        self.render(ops).await;
        self.sync_working().await;
    }

    async fn open(&mut self, mode: OpenMode) -> Result<(), OpenFailure> {
        if self.native_from_v1 && matches!(mode, OpenMode::Resume { .. }) {
            return self.open_from_v1(mode).await;
        }
        let fresh = !matches!(mode, OpenMode::Resume { .. });
        let session = match self.open_session(mode.clone()).await {
            Err(OpenFailure::Other(message))
                if matches!(mode, OpenMode::Resume { .. }) && message == NOT_FOUND =>
            {
                return self.open_anew().await;
            }
            other => other?,
        };
        if matches!(mode, OpenMode::Start) {
            self.take_its_place()?;
        }
        self.adopt(session, fresh).await
    }

    /// Inline keeps one session per thread and agent, so a new one goes on
    /// under the name of the one before it. One that got no message had no
    /// name itself.
    fn take_its_place(&mut self) -> Result<(), OpenFailure> {
        if self.takes_place_of.is_none() && self.inline_has_session() {
            let before = self.native.as_ref().map(|before| self.named(before));
            self.takes_place_of = before.transpose().map_err(OpenFailure::Other)?;
        }
        Ok(())
    }

    /// The saved session is gone: Claude Code deletes old ones, and a person
    /// can. The message that waits starts a new one here, which first reads
    /// what the thread said before. When Inline doesn't give that, the message
    /// goes on waiting, and the next one tries again. Messages from before
    /// this start wait too until someone writes here: their sender may have
    /// gone on elsewhere since.
    async fn open_anew(&mut self) -> Result<(), OpenFailure> {
        let first = {
            let left = self.agent.left.lock();
            let left = left.unwrap_or_else(|error| error.into_inner());
            let waiting = || {
                let inputs = self.held.iter().filter_map(|id| self.inputs.get(id));
                inputs.filter(|(input, _, _)| !matches!(input.delivery, Delivery::Passive))
            };
            let someone_wrote = waiting().any(|(input, _, _)| !left.contains(input.id.as_str()));
            let first = waiting().next().filter(|_| someone_wrote);
            first.map(|(_, _, message_id)| *message_id)
        };
        let Some(first) = first else {
            return Err(OpenFailure::Other(
                "its old session is gone. The next message starts a new one here".to_owned(),
            ));
        };
        // A task or a scheduled run has no message of its own.
        let before = (first > 0).then_some(first);
        let earlier = super::runtime::earlier_messages(
            &self.agent,
            self.chat_id,
            before,
            READ_AGAIN_MESSAGES,
        );
        let reason = match tokio::time::timeout(READ_AGAIN_PATIENCE, earlier).await {
            Ok(Ok(earlier)) => {
                let session = self.open_session(OpenMode::Start).await?;
                self.take_its_place()?;
                self.adopt(session, true).await?;
                self.read_again(earlier, first).await;
                return Ok(());
            }
            Ok(Err(error)) => error.to_string(),
            Err(_) => "no answer in time".to_owned(),
        };
        log::warn!(target: "inline::bridge::v2", "chat={} session gone and thread not read: {reason}", self.chat_id);
        Err(OpenFailure::Other(
            "its old session is gone, and this thread couldn't be read to go on from".to_owned(),
        ))
    }

    /// Keeps what the thread said before `first` for the new session's first
    /// input, and says that it goes on in one.
    async fn read_again(&mut self, earlier: super::runtime::Earlier, first: i64) {
        self.passive.forget_before(first);
        let said = JoinContext::build(
            &JoinContextInput {
                chat_id: self.chat_id,
                title: self.title.clone(),
                recent: earlier.messages,
                earlier_unfetched: (!earlier.page.has_more).then_some(0),
                trigger_message_id: first,
                ..Default::default()
            },
            ContextBudget::bytes(READ_AGAIN_BYTES),
        );
        self.carried = Some(TurnContext {
            instructions: READ_AGAIN.to_owned(),
            conversation: said.text,
        });
        self.notice("The old session is gone, so I read this thread again and continue here.")
            .await;
    }

    /// The session v1 left for this thread goes on here. One that does not
    /// reopen, or that Inline already gave another thread, is replaced by a
    /// fresh session rather than asking for /new: the thread never had a v2
    /// session to lose. ACP bindings are preserved on every failure instead.
    /// A session held elsewhere still waits for its holder.
    async fn open_from_v1(&mut self, mode: OpenMode) -> Result<(), OpenFailure> {
        let failure = match self.open_session(mode).await {
            Ok(session) => match self.adopt(session, false).await {
                Ok(()) => return Ok(()),
                Err(OpenFailure::Other(message)) => message,
                Err(held) => return Err(held),
            },
            Err(OpenFailure::Other(message)) => message,
            Err(held) => return Err(held),
        };
        if matches!(
            self.agent.vocabulary,
            Vocabulary::OpenCode
                | Vocabulary::Amp
                | Vocabulary::Antigravity
                | Vocabulary::Pi
                | Vocabulary::Grok
        ) {
            // Changing OpenCode application generations does not prove its
            // old session IDs migrated. Preserve the binding on every failure.
            return Err(OpenFailure::Other(format!(
                "the saved {} session could not be resumed: {failure}. Its binding is preserved. Retry after checking the agent, or use /new for a fresh conversation",
                self.agent.agent_name
            )));
        }
        if failure == NOT_FOUND {
            return self.open_anew().await;
        }
        log::warn!(
            target: "inline::bridge::v2",
            "v1 session for chat {} did not reopen, starting a fresh one: {failure}",
            self.chat_id
        );
        self.native = None;
        self.native_from_v1 = false;
        let session = self.open_session(OpenMode::Start).await?;
        self.adopt(session, true).await
    }

    /// Makes an opened session this work's: records it in Inline, binds its
    /// tools, settles inputs whose delivery was unknown, and brings its
    /// title and settings up to date.
    async fn adopt(&mut self, session: Arc<dyn Session>, fresh: bool) -> Result<(), OpenFailure> {
        let native = session.key().session.clone();
        // Inline may not have recorded a session that is being opened here.
        let unrecorded = self.agent_session_id.load(Ordering::Acquire) == 0;
        let other = self.native.as_ref() != Some(&native);
        if fresh || unrecorded || self.moved || self.native_from_v1 || other {
            self.connect(&native).await.map_err(OpenFailure::Other)?;
            self.moved = false;
            // A fork or a fresh start replaces the work's session.
            self.unbind_tools();
            self.native_from_v1 = false;
        }
        // Back after all.
        self.takes_place_of.take_if(|gone| *gone == native);
        self.native = Some(native);
        self.attach(session);
        if let (Some(tools), Some(native)) = (&self.agent.tools, &self.native) {
            tools.bind(native, self.chat_id, self.commands.clone(), self.folder());
        }
        self.settle_uncertain(fresh).await;
        // A new session takes the thread's title; a rename made while the
        // session was let go reaches it now.
        if fresh {
            self.read_title().await;
        }
        self.sync_title().await;
        self.sync_settings().await;
        Ok(())
    }

    /// The thread's title for a session that is new, unless it is known.
    async fn read_title(&mut self) {
        if self.title.is_some() {
            return;
        }
        self.title = self
            .agent
            .bot
            .chat_state(InlineId::new(self.chat_id))
            .await
            .ok()
            .and_then(|state| state.dialog)
            // A DM's title is the person, not the work.
            .filter(|dialog| dialog.peer_user_id.is_none())
            .and_then(|dialog| dialog.title)
            .filter(|title| !title.trim().is_empty());
        self.rename_pending = self.title.is_some();
    }

    /// Inputs whose delivery was unknown are settled when a session opens:
    /// a resumed session confirms what it consumed or queued. Missing history
    /// is not evidence that an input never ran. Nothing is sent again.
    async fn settle_uncertain(&mut self, fresh: bool) {
        if self.uncertain.is_empty() {
            return;
        }
        // What the session reported while opening is already buffered.
        self.read_ready().await;
        let queued: Vec<InputId> = self
            .session
            .as_ref()
            .map(|session| session.live_work().queued)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|queued| queued.input)
            .collect();
        for (input, uncertain) in std::mem::take(&mut self.uncertain) {
            if queued.contains(&input) {
                self.mark(&input, InputState::Accepted);
                continue;
            }
            let text = format!(
                "{} could not confirm whether this ran{}. It may already have run; check its native session before retrying.",
                self.agent.agent_name,
                if fresh {
                    ": its previous session is gone"
                } else {
                    ""
                }
            );
            let settled = self
                .reply_in(uncertain.chat_id, uncertain.message_id, &text)
                .await;
            // Until its sender knows, the next start says it.
            if settled {
                self.mark(&input, InputState::Failed);
                self.inputs.remove(&input);
            }
        }
    }

    /// Handles what the session has already reported.
    async fn read_ready(&mut self) {
        while let Some(next) = next_envelope(&mut self.events).now_or_never() {
            match next {
                Some(envelope) => Box::pin(self.envelope(envelope)).await,
                None => Box::pin(self.stream_ended()).await,
            }
        }
    }

    /// The process exited or the connection closed.
    async fn stream_ended(&mut self) {
        self.events = None;
        self.session = None;
        *self
            .catalog_session
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = None;
        self.event(HoldEvent::Detached).await;
    }

    /// Shows the rest of what a session reported before it is let go, and
    /// ends a turn that did not get to say so itself, so nothing stays
    /// "Working". Whether the session runs is already settled, so its state
    /// events are left out.
    async fn finish_output(&mut self) {
        while let Some(Some(envelope)) = next_envelope(&mut self.events).now_or_never() {
            if !matches!(envelope.event, Event::State { .. }) {
                Box::pin(self.envelope(envelope)).await;
            }
        }
        if let (Some(turn), Some(session)) = (self.turn.clone(), &self.session) {
            let stopped = Envelope {
                session: session.key().clone(),
                seq: 0,
                checkpoint: None,
                at_ms: now_ms(),
                event: Event::Turn {
                    turn,
                    phase: TurnPhase::Completed {
                        outcome: inline_agent_bridge::TurnOutcome::Interrupted,
                        inputs_consumed: Vec::new(),
                        error: None,
                        duration_ms: None,
                    },
                },
            };
            Box::pin(self.envelope(stopped)).await;
        }
    }

    /// Whose message the turn works on.
    fn written_by(&mut self, turn: &TurnId, input: &InputId) {
        let Some((_, pending, message_id)) = self.inputs.get(input) else {
            return;
        };
        self.turn_sender = Some(pending.sender.0);
        // Written in another chat, or by nobody: 0.
        self.turn_origin = (*message_id > 0).then(|| (turn.clone(), pending.sender, *message_id));
    }

    /// An input whose delivery was unknown is settled by the session: it ran.
    async fn settled(&mut self, input: &InputId) {
        self.answer_replies.remove(input);
        self.agent.revision(input);
        self.agent
            .taken_back
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(input);
        if let Some(uncertain) = self.uncertain.remove(input)
            && uncertain.restarted
        {
            self.reply_in(
                uncertain.chat_id,
                uncertain.message_id,
                &format!(
                    "This reached {} before the restart. Any reply it gave then is in the session.",
                    self.agent.agent_name
                ),
            )
            .await;
        }
    }

    /// Where this work's session opens: the thread's folder, else the
    /// agent's.
    fn folder(&self) -> PathBuf {
        self.settings
            .folder
            .clone()
            .unwrap_or_else(|| self.agent.folder.clone())
    }

    async fn set_folder(&mut self, folder: PathBuf) -> Result<(), String> {
        if super::missing_folder::is_gone(&self.folder()) {
            // Work it left in the background there ends with the move.
            if let Some(session) = self.held_session() {
                let live = session.live_work();
                if live.turn.is_none() && !live.children.is_empty() {
                    let stop = stop_background(&session, &live.children);
                    if let Ok(Ok(())) = tokio::time::timeout(LET_GO_WITHIN, stop).await {
                        self.read_until(|work| {
                            work.held_session()
                                .is_none_or(|session| session.live_work().children.is_empty())
                        })
                        .await;
                    }
                }
            }
            if !self.let_go().await {
                return Err(format!(
                    "{} still works in the folder that is gone. Pick again once it is done, or /release it first.",
                    self.agent.agent_name
                ));
            }
            self.moved = self.native.is_some();
        } else if self.folder() != folder && (self.native.is_some() || self.session.is_some()) {
            return Err(settings::folder_fixed(&super::workspaces::label(
                &self.folder(),
            )));
        }
        self.settings.folder = Some(folder);
        Ok(())
    }

    /// The settings with a model and a level by name, where the harness takes
    /// only both together or has to go `back` to its own model. `None` when
    /// it doesn't list that one.
    async fn settings_by_name(&self, back: bool) -> Option<SettingsChange> {
        if !self.needs_models(back) {
            return Some(self.settings.clone());
        }
        // Going back can wait for a later message, a pick is sent whole.
        let wait = if back { BACK_WAIT } else { MODELS_WAIT };
        let models = match tokio::time::timeout(wait, self.list_models()).await {
            Ok(Ok(Ok(models))) => models,
            failed => {
                log::warn!(target: "inline::bridge::v2", "chat={} models not listed: {failed:?}", self.chat_id);
                Vec::new()
            }
        };
        let named = settings::named(&self.settings, &models);
        if self.answers_briefly() {
            let brief = named.and_then(|named| settings::not_persistent(named, &models));
            return Some(brief.unwrap_or_else(|| self.settings.clone()));
        }
        named
    }

    /// Whether the settings can only be told after reading the models.
    fn needs_models(&self, back: bool) -> bool {
        back || self.answers_briefly()
            || settings::is_half(&self.settings) && self.agent.harness.settings_go_together()
    }

    /// As in Codex's side chats: a question is no long work, also when
    /// Persistent mode is what this person's Codex starts with.
    fn answers_briefly(&self) -> bool {
        settings::effective(&self.settings).effort.is_none()
            && self.agent.vocabulary == Vocabulary::Codex
            && self.agent.ledger.is_aside(self.chat_id)
    }

    /// Reads the harness's models, on its own task: giving up on a slow list
    /// doesn't break it off, and the next message is likely to find it read.
    fn list_models(&self) -> tokio::task::JoinHandle<ModelListing> {
        let harness = self.agent.harness.clone();
        let scope = CatalogScope {
            folder: Some(self.folder()),
            session: None,
        };
        tokio::spawn(async move { harness.models(scope).await })
    }

    async fn open_session(&mut self, mode: OpenMode) -> Result<Arc<dyn Session>, OpenFailure> {
        if self.start_unseen && self.needs_models(false) {
            // That can take a while by itself.
            self.show_starting().await;
        }
        // Going back to the agent's own model comes once it is open.
        let named = self.settings_by_name(false).await;
        let settings = settings::effective(named.as_ref().unwrap_or(&self.settings));
        let starts = matches!(mode, OpenMode::Start).then(|| settings.clone());
        let copies = matches!(mode, OpenMode::Fork { .. });
        let folder = self.folder();
        if super::missing_folder::is_gone(&folder) {
            return Err(OpenFailure::Other(super::missing_folder::reason(&folder)));
        }
        if super::workspaces::is_managed(&folder) {
            // A No project folder someone removed comes back empty.
            let _ = std::fs::create_dir_all(&folder);
        }
        // Claude Code would think of a name itself, and renaming it after is
        // one more thing the first message waits for.
        let names = starts.is_some() && self.agent.harness.names_new_sessions();
        if names {
            self.read_title().await;
        }
        let title = self.title.as_deref().filter(|_| names).map(session_title);
        let started = std::time::Instant::now();
        let kind = match &mode {
            OpenMode::Start => "start",
            OpenMode::Resume { .. } => "resume",
            OpenMode::Fork { .. } => "fork",
        };
        let (agent, output_mode) = (self.agent.clone(), self.renderer.mode());
        let chat_id = self.chat_id;
        let facts = agent.guide_facts(chat_id, &folder, output_mode);
        // Codex keeps the tools a thread began with, also in a copy: one begun
        // elsewhere has none of Inline's, and one of an older Inline not all.
        let has_tools = match &mode {
            OpenMode::Start => true,
            OpenMode::Resume { session } | OpenMode::Fork { session, .. } => {
                self.agent.ledger.began_with_tools(session.as_str())
            }
        };
        let mut spec = agent.open_spec(chat_id, mode, folder, settings, output_mode);
        let mut named_at_start = false;
        let opening = async {
            if let Some(opened) = agent.spare.take(&spec).await {
                log::info!(target: "inline::bridge::v2", "chat={chat_id} starts in a session opened ahead");
                return opened;
            }
            named_at_start = title.is_some();
            spec.title = title;
            agent.harness.open(spec).await
        };
        let opened = if self.start_unseen {
            tokio::join!(opening, self.show_starting()).0
        } else {
            opening.await
        };
        if named_at_start && opened.is_ok() {
            self.rename_pending = false;
        }
        if self.agent.vocabulary == Vocabulary::Codex
            && let Ok(session) = &opened
        {
            let native = &session.key().session;
            if starts.is_some() {
                self.knows_guide(native, true);
            }
            let knows = self.agent.ledger.knows_guide(native.as_str());
            self.untold_guide = (!knows).then(|| Untold {
                guide: self.agent.guide(
                    chat_id,
                    GuideFacts {
                        inline_tools: facts.inline_tools && has_tools,
                        ..facts
                    },
                ),
                has_tools,
            });
        }
        if let Some(settings) = starts.filter(|_| opened.is_ok()) {
            // A new session has nothing to go back from.
            let folder = self.settings.folder.take();
            self.settings = SettingsChange { folder, ..settings };
        }
        if let Ok(session) = &opened {
            // It opened in the mode picked so far. Where it can change, that
            // one goes to it as well: Codex doesn't take it for a thread it
            // still has loaded.
            let changes = session.availability();
            self.permission_pending &= changes.op(OpKind::SettingsThread).is_supported();
            self.plan_pending = self.plans();
        }
        // A slow start (Claude Code waiting on its startup, Codex on a
        // resume) shows in the bridge logs by provider.
        let elapsed = started.elapsed();
        if elapsed >= SLOW_OPEN {
            log::warn!(
                target: "inline::bridge::v2",
                "slow step=open provider={} mode={kind} ms={} chat={}",
                self.renderer.vocabulary().product(),
                elapsed.as_millis(),
                self.chat_id
            );
        }
        opened.map_err(|error| match error {
            OpenError::HeldElsewhere(by) => OpenFailure::HeldElsewhere(by),
            // Trying again wouldn't help.
            OpenError::NotFound | OpenError::Unavailable(_) if copies => {
                OpenFailure::Other(NO_COPY.to_owned())
            }
            OpenError::NotFound => OpenFailure::Other(NOT_FOUND.to_owned()),
            OpenError::NeedsSetup(reason) => OpenFailure::Other(
                super::runtime::setup_text(
                    &RuntimeHealth::NeedsSetup {
                        reason: reason.clone(),
                    },
                    &self.agent.agent_name,
                )
                .unwrap_or_else(|| format!("{reason:?}")),
            ),
            OpenError::Unavailable(availability) => OpenFailure::Other(availability.to_string()),
            // It can carry the process's last words, for everyone in the chat.
            OpenError::Driver(error) => OpenFailure::Other(
                inline_agent_bridge::sanitize_shared_output(error.reason()).unwrap_or_default(),
            ),
        })
    }

    /// A message the agent didn't take, deleted while it had it: it doesn't
    /// run.
    async fn drop_taken_back(&mut self, id: &InputId) -> bool {
        let deleted = self.agent.was_taken_back(id);
        if deleted {
            self.mark(id, InputState::Discarded);
            self.forget_input(id);
            self.settled(id).await;
        }
        deleted
    }

    /// Records the native session as this thread's work (owner-authenticated).
    /// What Inline calls this session: its own name, or that of the one whose
    /// place it took.
    fn named(&self, native: &ProviderSessionId) -> Result<ProviderSessionId, String> {
        let was = self.agent.ledger.session_was(native.as_str());
        match was.map_err(|error| error.to_string())? {
            Some(was) => ProviderSessionId::new(was).map_err(|error| error.to_string()),
            None => Ok(native.clone()),
        }
    }

    /// Whether Inline has a session for this thread, as far as this machine
    /// knows: an import asks for one before the work learns of it.
    fn inline_has_session(&self) -> bool {
        self.agent_session_id.load(Ordering::Acquire) != 0
            || matches!(self.agent.ledger.import_of(self.chat_id), Ok(Some(_)))
    }

    fn knows_guide(&self, native: &ProviderSessionId, has_tools: bool) {
        let ledger = &self.agent.ledger;
        if let Err(error) = ledger.save_knows_guide(native.as_str(), has_tools) {
            log::warn!(target: "inline::bridge::v2", "chat={} guide told, not saved: {error}", self.chat_id);
        }
    }

    /// The new session has a message, and with it what the thread said before,
    /// so the thread goes on in it from now on, also after a restart. An
    /// imported thread takes in what is typed there elsewhere, as it did from
    /// the one before.
    fn keep_new_session(&mut self) {
        let ledger = &self.agent.ledger;
        if let Some((was, now)) = self.takes_place_of.take().zip(self.native.as_ref()) {
            let id = self.agent_session_id.load(Ordering::Acquire);
            let saved = ledger.save_session_now(self.chat_id, was.as_str(), now.as_str(), id);
            if let Err(error) = saved {
                log::warn!(target: "inline::bridge::v2", "chat={} new session not saved: {error}", self.chat_id);
                return;
            }
        }
        if self.starts_empty()
            && let Err(error) = ledger.has_started(self.chat_id)
        {
            log::warn!(target: "inline::bridge::v2", "chat={} start after /clear not saved: {error}", self.chat_id);
        }
    }

    /// Whether the next message starts a session that remembers nothing.
    fn starts_empty(&self) -> bool {
        self.agent.ledger.starts_empty(self.chat_id).unwrap_or_else(|error| {
            log::warn!(target: "inline::bridge::v2", "chat={} /clear not read: {error}", self.chat_id);
            false
        })
    }

    async fn connect(&self, native: &ProviderSessionId) -> Result<(), String> {
        let named = match &self.takes_place_of {
            Some(gone) => gone.clone(),
            None => self.named(native)?,
        };
        let parent = self
            .agent
            .ledger
            .child(self.chat_id)
            .ok()
            .flatten()
            .and_then(|child| child.lead_session_id);
        let result = self
            .agent
            .owner
            .connect(proto::ConnectAgentSessionInput {
                peer_id: Some(chat_peer(self.chat_id)),
                bot_user_id: self.agent.bot_user_id,
                provider: self.agent.provider as i32,
                instance_ref: self.agent.installation_id.clone(),
                session_ref: named.to_string(),
                workspace_label: Some(super::workspaces::label(&self.folder())),
                project_ref: self
                    .agent
                    .bound_projects
                    .lock()
                    .ok()
                    .and_then(|projects| projects.get(&self.chat_id).cloned()),
                // A task subthread's session was started by the DM's lead.
                parent_agent_session_id: parent,
                relation: if parent.is_some() {
                    proto::AgentSessionRelation::Delegation as i32
                } else {
                    proto::AgentSessionRelation::Unspecified as i32
                },
                ..Default::default()
            })
            .await?;
        if result.state == proto::ConnectAgentSessionState::ConnectedElsewhere as i32 {
            return Err("this session already belongs to another thread".to_owned());
        }
        let id = result
            .agent_session
            .map(|session| session.id)
            .ok_or("Inline did not return the work")?;
        self.agent_session_id.store(id, Ordering::Release);
        Ok(())
    }

    fn attach(&mut self, session: Arc<dyn Session>) {
        *self
            .catalog_session
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(session.key().session.clone());
        self.events = Some(std::sync::Mutex::new(session.events()));
        self.session = Some(session);
    }

    async fn deliver(&mut self, pending: PendingInput) {
        let agent = self.agent.clone();
        let Some((waiting, _, message_id)) = self.inputs.get_mut(&pending.id) else {
            return;
        };
        if !agent.as_it_reads_now(waiting) {
            self.forget_input(&pending.id);
            return;
        }
        if waiting.delivery == Delivery::Queue && self.send_now.contains(&pending.id) {
            waiting.delivery = Delivery::Turn;
        }
        let (mut input, message_id) = (waiting.clone(), *message_id);
        // Grants are rechecked after any wait (spec §7). While Inline can't
        // say, it waits on.
        let (grants, unknown) = self.agent.access.known(pending.sender.0).await;
        let allowed = grants.permits(pending.required);
        if !allowed && !unknown {
            self.inputs.remove(&pending.id);
            self.mark(&pending.id, InputState::Failed);
            self.direction_ended(&pending.id, TaskState::Refused);
            self.reply(
                message_id,
                "This was not sent: the sender no longer has access to this agent.",
            )
            .await;
            return;
        }
        let Some(session) = self.session.clone() else {
            self.wait(&pending.id, false);
            return;
        };
        // What waits goes first, so input runs in order. A turn the harness
        // cannot join ends first, and Inline has to say who may send it. What
        // waits for the turn's end lets a message pass that can join it.
        let queued = input.delivery == Delivery::Queue;
        let behind = self
            .held
            .iter()
            .take_while(|held| *held != &pending.id)
            .any(|held| {
                self.inputs
                    .get(held)
                    .is_some_and(|(ahead, _, _)| !self.runs_after_turn(&session, &ahead.delivery))
            });
        let waits = self.runs_after_turn(&session, &input.delivery);
        if behind || waits || !allowed {
            self.hold_input(&pending.id, false).await;
            if behind {
                Box::pin(self.release_held()).await;
            }
            return;
        }
        let mut mode = self.sync_permission().await;
        if mode.is_err() && self.settings_pending {
            // It may take the mode with the model picked since.
            self.sync_settings().await;
            mode = self.sync_permission().await;
        }
        if let Err(reason) = mode {
            self.inputs.remove(&pending.id);
            self.mark(&pending.id, InputState::Failed);
            self.direction_ended(&pending.id, TaskState::Refused);
            self.reply(
                message_id,
                &format!("This was not sent: {reason} Send it again, or pick another mode."),
            )
            .await;
            return;
        }
        // A model or level the agent didn't take yet gets one more try.
        let not_taken = self
            .sync_settings()
            .await
            .filter(|_| self.settings_pending && !self.settings_told);
        // Edited or deleted during all that: once more from the start.
        if self.agent.changed(&pending.id) {
            Box::pin(self.deliver(pending)).await;
            return;
        }
        self.held.retain(|held| held != &pending.id);
        self.agent.ledger.set_halted(self.chat_id, false);
        let carried = self.carried.take();
        // One that waited through a `/clear` leaves what was said behind.
        let cleared_at = self.agent.ledger.cleared_at(self.chat_id);
        if (1..=cleared_at.unwrap_or_default()).contains(&message_id)
            && let Some(context) = &mut input.content.context
        {
            context.conversation.clear();
        }
        if let Some(carried) = &carried {
            put_in_front(carried.clone(), &mut input.content.context);
        }
        if let Some(Untold { guide, .. }) = &self.untold_guide {
            let context =
                input
                    .content
                    .context
                    .get_or_insert_with(|| inline_agent_bridge::TurnContext {
                        instructions: String::new(),
                        conversation: String::new(),
                    });
            // It already carries it if it had to wait again.
            if !context.instructions.contains(guide.as_str()) {
                if !context.instructions.is_empty() {
                    context.instructions.insert_str(0, "\n\n");
                }
                context.instructions.insert_str(0, guide);
            }
        }
        // What the thread said since the agent last took input travels with
        // it as untrusted context, kept apart from the author's words. Every
        // harness and version keeps that apart; a separate passive message
        // would start a turn on older Claude Code.
        if let Some(passive) = self
            .passive
            .drain(ContextBudget::bytes(PASSIVE_CONTEXT_BYTES))
        {
            let context =
                input
                    .content
                    .context
                    .get_or_insert_with(|| inline_agent_bridge::TurnContext {
                        instructions: String::new(),
                        conversation: String::new(),
                    });
            if !context.conversation.is_empty() {
                context.conversation.push_str("\n\n");
            }
            context.conversation.push_str(&passive.text);
        }
        // The lead's task reports travel with its next input, as Codex adds a
        // sub-agent's result to its parent without starting a turn.
        let leads = self.chat_id == self.agent.dm_chat_id;
        let reports = if leads {
            std::mem::take(&mut self.lead_reports)
        } else {
            Vec::new()
        };
        let without_reports = (!reports.is_empty()).then(|| input.content.clone());
        if !reports.is_empty() {
            let texts: Vec<&str> = reports.iter().map(|report| report.text.as_str()).collect();
            let context =
                input
                    .content
                    .context
                    .get_or_insert_with(|| inline_agent_bridge::TurnContext {
                        instructions: String::new(),
                        conversation: String::new(),
                    });
            if !context.conversation.is_empty() {
                context.conversation.push_str("\n\n");
            }
            context
                .conversation
                .push_str(&super::lead::batch_text(&texts));
            self.taken_reports
                .extend(reports.iter().map(|report| report.event_id.clone()));
        }
        if input.delivery != Delivery::Passive {
            // Queued input reaches here only once nothing runs, so it starts
            // the next turn.
            input.delivery = match live_turn(&session) {
                Some(turn) => Delivery::Steer {
                    expected_turn: turn,
                    priority: SteerPriority::Next,
                },
                None => Delivery::Turn,
            };
        }
        // Recorded as written before it is: an input the ledger cannot track
        // is never sent.
        if !self.mark(&pending.id, InputState::Sent) {
            self.return_reports(reports);
            self.carried = carried;
            self.inputs.remove(&pending.id);
            self.reply(
                message_id,
                &format!(
                    "This was not sent: {} could not record it on this machine. Check the disk, then send it again.",
                    self.agent.agent_name
                ),
            )
            .await;
            return;
        }
        let mut result = session.send(input.clone()).await;
        // The turn started or ended between the check and the send.
        if let Err(
            SendError::Busy { active }
            | SendError::TurnMismatch {
                active: Some(active),
            },
        ) = &result
        {
            input.delivery = Delivery::Steer {
                expected_turn: active.clone(),
                priority: SteerPriority::Next,
            };
            let waits = queued || !takes_mid_turn(&session, &input.delivery);
            if !waits {
                result = session.send(input.clone()).await;
            }
            // Codex takes nothing into a review or while it shortens its
            // history.
            if waits || matches!(result, Err(SendError::Busy { .. })) {
                // A turn started first: this waits for it, ahead of the rest,
                // and keeps the context it already took. The reports wait by
                // themselves.
                self.return_reports(reports);
                if let Some((kept, _, _)) = self.inputs.get_mut(&pending.id) {
                    kept.content = without_reports.unwrap_or_else(|| input.content.clone());
                }
                if self.drop_taken_back(&pending.id).await {
                    return;
                }
                self.refused_in = live_turn(&session);
                self.hold_input(&pending.id, true).await;
                return;
            }
        } else if let Err(SendError::TurnMismatch { active: None }) = &result {
            input.delivery = Delivery::Turn;
            result = session.send(input.clone()).await;
        }
        // Reports the harness took (or may have: never resent) are done;
        // the rest wait for the next input.
        // What the harness took, or may have taken.
        if matches!(&result, Ok(_) | Err(SendError::Unknown(_))) {
            for report in &reports {
                let _ = self.agent.ledger.remove_lead_event(&report.event_id);
            }
            if leads {
                let tasks: Vec<i64> = reports.iter().map(|it| it.child_chat_id).collect();
                let person = !matches!(input.origin, Origin::Scheduled);
                let ledger = &self.agent.ledger;
                ledger.heard_from_tasks(self.chat_id, &tasks, person);
            }
            // Sent again if the agent never read it, with what it carried.
            if let Some((kept, _, _)) = self.inputs.get_mut(&pending.id) {
                kept.content = input.content.clone();
            }
        } else {
            self.return_reports(reports);
        }
        if matches!(&result, Ok(_) | Err(SendError::Unknown(_))) {
            self.keep_new_session();
        }
        match result {
            Ok(receipt) => {
                self.update_busy.progressed();
                if let Some(told) = self.untold_guide.take() {
                    self.knows_guide(&session.key().session, told.has_tools);
                }
                // A bare write, or input that joins or follows a running turn,
                // stays Sent until the agent shows reading it: it is lost
                // with that turn or that process.
                let read = matches!(
                    receipt.disposition,
                    InputDisposition::Started { .. } | InputDisposition::Absorbed
                );
                if read && receipt.acceptance == Acceptance::Accepted {
                    self.mark(&pending.id, InputState::Accepted);
                }
                self.answer_to = self.answer_replies.get(&pending.id).copied();
                self.asked_by_agent = matches!(&input.origin, Origin::Agent { bot, .. } if bot.0 != self.agent.bot_user_id);
                // `send_message` with `reply_thread: "current"` anchors here.
                if let (Some(tools), Some(native)) = (&self.agent.tools, &self.native)
                    && message_id > 0
                {
                    tools.record_request(native, self.chat_id, message_id);
                    if let Some(envelope) = &input.content.envelope {
                        tools.record_message(native, envelope.clone());
                    }
                }
                // The harness may report the turn a moment later. Until then
                // the delivery itself is live work, so an idle tick never
                // lets go of a session that was just given a turn.
                let mut live = session.live_work();
                if let InputDisposition::Started { turn } | InputDisposition::Steered { turn } =
                    receipt.disposition
                {
                    if self.lead_inputs.contains(&pending.id) {
                        self.directed(&turn);
                    }
                    self.supersede_latest_plan().await;
                    self.turn = Some(turn.clone());
                    live.turn.get_or_insert(turn);
                }
                self.live = live.clone();
                Box::pin(self.event(HoldEvent::Activity { live })).await;
                if let Some(text) = not_taken {
                    self.settings_told = true;
                    self.notice(&text).await;
                }
            }
            Err(SendError::Unknown(reason)) => {
                // Never resent: the session settles it, as it runs or when it
                // next opens.
                self.mark(&pending.id, InputState::Unknown);
                self.uncertain.insert(
                    pending.id.clone(),
                    Uncertain {
                        chat_id: self
                            .agent
                            .ledger
                            .get(pending.id.as_str())
                            .ok()
                            .flatten()
                            .map_or(self.chat_id, |record| record.chat_id),
                        message_id,
                        restarted: false,
                    },
                );
                self.reply(
                    message_id,
                    &format!(
                        "{} may not have received this ({reason}). It was not sent again. Check the native session before retrying.",
                        self.agent.agent_name
                    ),
                )
                .await;
            }
            Err(error) => {
                self.carried = carried;
                self.inputs.remove(&pending.id);
                self.mark(&pending.id, InputState::Failed);
                self.direction_ended(&pending.id, TaskState::Refused);
                self.reply(
                    message_id,
                    &format!(
                        "{} could not take this: {}",
                        self.agent.agent_name,
                        error.reason()
                    ),
                )
                .await;
            }
        }
    }

    /// Puts input with what waits (`front` for one that was next), unless it
    /// already is. Whether it was put there.
    fn wait(&mut self, id: &InputId, front: bool) -> bool {
        self.mark(id, InputState::Pending);
        if self.held.contains(id) {
            return false;
        }
        if front {
            self.held.push_front(id.clone());
        } else {
            self.held.push_back(id.clone());
        }
        true
    }

    /// Keeps input for after the running turn, in arrival order (`front` for
    /// one that was next when a turn beat it). `show_waiting` tells its sender.
    async fn hold_input(&mut self, id: &InputId, front: bool) {
        if !self.wait(id, front) {
            return;
        }
        self.report().await;
    }

    /// An approval, plan or question card waits on an answer. A card left by
    /// a session that ended does not.
    fn card_waiting(&self) -> bool {
        let Some(session) = &self.session else {
            return false;
        };
        if self.cards.is_empty() {
            return false;
        }
        let open = session.live_work().interactions;
        self.cards
            .values()
            .any(|card| open.contains(&card.interaction))
    }

    /// The newest open card that holds something up. A question the agent
    /// asked without waiting for its answer does not.
    fn next_card(&self) -> Option<(proto::AgentWaitingReason, i64)> {
        let open = self.session.as_ref()?.live_work().interactions;
        self.cards
            .iter()
            .filter(|(_, card)| {
                open.contains(&card.interaction)
                    && !card.form.as_ref().is_some_and(|form| form.asynchronous)
            })
            .max_by_key(|(message_id, _)| **message_id)
            .map(|(message_id, card)| (card.waits_for(), *message_id))
    }

    /// Runs what waits, oldest first, while the session is open and no turn is
    /// in the way. Each that waits for the turn starts its own, so the rest
    /// wait for that one to end.
    async fn release_held(&mut self) {
        // An agent that exits ends its turn first, then says it is gone.
        self.read_ready().await;
        while let Some(session) = self.held_session() {
            self.held.retain(|id| self.inputs.contains_key(id));
            let next = self.held.iter().find_map(|id| {
                let (input, pending, _) = self.inputs.get(id)?;
                (!self.runs_after_turn(&session, &input.delivery)).then(|| pending.clone())
            });
            let Some(pending) = next else {
                return;
            };
            let id = pending.id.clone();
            Box::pin(self.run_input(pending)).await;
            // Waiting on the session, or held again.
            if self.held.contains(&id) && self.inputs.contains_key(&id) {
                return;
            }
        }
    }

    async fn released(&mut self, cause: ReleaseCause) {
        self.finish_output().await;
        self.drop_session();
        let agent = &self.agent.agent_name;
        if cause != ReleaseCause::Asked {
            // Asked, and then a message came in before it let go.
            if let Some(notice) = self.release_notice.take() {
                let text =
                    format!("{agent} was not released: a new message came in, so it goes on here.");
                self.edit(notice, &paragraph(&text), None).await;
            }
            return;
        }
        let mut builder = DocBuilder::new();
        builder.paragraph(&format!(
            "{agent} is released. Nothing from Inline runs until it is mentioned again."
        ));
        self.forget_signed_out().await;
        // Left pending, it would take the session back after a restart.
        let dropped = self.drop_waiting();
        if dropped > 0 {
            builder.paragraph(&super::runtime::held_dropped(dropped));
        }
        if let (Some(native), Some(provider)) = (&self.native, self.agent.handoff_provider())
            && !self.starts_empty()
        {
            match handoff_instruction(
                provider,
                HandoffTarget::Terminal,
                native.as_str(),
                Some(&self.folder()),
            ) {
                HandoffInstruction::Command { command } => {
                    builder.paragraph("Continue in a terminal:");
                    builder.code(&command, Some("sh"));
                }
                HandoffInstruction::Url { url } => {
                    builder.paragraph(&format!("Continue in the app: {url}"));
                }
            }
        }
        let doc = builder.finish();
        match self.release_notice.take() {
            Some(notice) => self.edit(notice, &doc, None).await,
            None => {
                self.send(&doc, None, Notify::Normal).await;
            }
        }
    }

    // ---------------------------------------------------------------
    // Tools that act through the work
    // ---------------------------------------------------------------

    /// Names the native session after the Inline thread (Codex
    /// `thread/name/set`, Claude `renameSession`), where the harness can.
    async fn sync_title(&mut self) {
        if !self.rename_pending {
            return;
        }
        let (Some(title), Some(session)) = (self.title.clone(), self.session.clone()) else {
            return;
        };
        if !session.availability().op(OpKind::Rename).is_supported() {
            self.rename_pending = false;
            return;
        }
        let title = session_title(&title);
        match session.control(Op::Rename { title }).await {
            Ok(_) => self.rename_pending = false,
            Err(error) => {
                log::debug!(target: "inline::bridge::v2", "rename not applied: {error}");
            }
        }
    }

    /// A native sub-agent (a Codex collab thread) acts for this work, so its
    /// tool calls resolve through this session.
    fn bind_children(&self, item: &inline_agent_bridge::harness::Item) {
        let (Some(tools), Some(native)) = (&self.agent.tools, &self.native) else {
            return;
        };
        let started = match item.update.body() {
            Some(inline_agent_bridge::harness::ItemBody::Child { child, .. }) => Some(child),
            _ => None,
        };
        for child in started.into_iter().chain(item.parent.as_ref()) {
            if child.kind == inline_agent_bridge::harness::ChildKind::Subagent
                && let Ok(session) = ProviderSessionId::new(child.id.as_str())
                && &session != native
            {
                tools.bind_child(&session, native);
            }
        }
    }

    async fn session_op(&mut self, op: SessionOp) -> Option<String> {
        // A review runs in the permission mode, and Claude Code's plan mode
        // takes its place: one picked before goes first.
        let uses_it = match op {
            SessionOp::Review(_) => true,
            SessionOp::Mode(_) => self.agent.vocabulary == Vocabulary::Claude,
            _ => false,
        };
        if uses_it && let Err(reason) = self.sync_permission().await {
            return Some(reason);
        }
        match op {
            SessionOp::Settings(change) => {
                settings::merge(&mut self.settings, &change);
                let mode = settings::permission_pick(&change).is_some();
                if change.permission_mode.is_some() {
                    self.permission_pending = mode;
                    self.plan_pending = false;
                }
                let rest = SettingsChange {
                    permission_mode: None,
                    ..change
                };
                if !mode || !rest.is_empty() {
                    self.settings_pending = true;
                    self.settings_told = false;
                }
                let mut mode = self.sync_permission().await;
                // Going back needs the agent's list, which can take a while: it
                // is read from now on, and the next message waits for it.
                let back = settings::taken_back(&self.settings);
                if back && !rest.is_empty() && self.native.is_some() {
                    drop(self.list_models());
                }
                let later = self.held_session().is_none() || back;
                let mut told = None;
                if self.settings_pending && !later && (mode.is_err() || !rest.is_empty()) {
                    told = self.sync_settings().await;
                    // It may take the mode with the model picked since.
                    if mode.is_err() {
                        mode = self.sync_permission().await;
                    }
                }
                if let Err(reason) = mode {
                    return Some(format!("{reason} Nothing new runs here until it does."));
                }
                told.or(Some(FROM_NEXT_ANSWER.to_owned()))
            }
            SessionOp::Compact => self.native_op(Op::Compact, "Compacting the context.").await,
            // Claude Code goes on under a new session id after its own /clear,
            // which a restart would not follow.
            SessionOp::Clear if self.agent.vocabulary == Vocabulary::Claude => {
                Some(self.clear().await)
            }
            SessionOp::Clear => self.native_op(Op::Clear, "Context cleared.").await,
            SessionOp::Mode(mode) => {
                let Ok(id) = inline_agent_bridge::harness::ModeId::new(mode.clone()) else {
                    return Some("That mode is not available.".to_owned());
                };
                let done = if mode == "plan" {
                    "Plan mode: the agent plans and changes nothing until you approve."
                } else {
                    "Plan mode is off."
                };
                // After `/clear` the next message opens the session, in it.
                if mode == "plan" && self.held_session().is_none() && self.starts_empty() {
                    self.keep_plan_mode(&mode);
                    if self.plans() {
                        return Some(done.to_owned());
                    }
                }
                self.native_op(Op::Mode { mode: id }, done).await
            }
            SessionOp::Review(branch) => {
                use inline_agent_bridge::harness::ReviewTarget;
                let target = match branch {
                    Some(words) => match super::files::branch(&self.folder(), &words).await {
                        Some(branch) => ReviewTarget::BaseBranch { branch },
                        // It says what to look at, as in Codex itself.
                        None => ReviewTarget::Custom {
                            instructions: words,
                        },
                    },
                    None => ReviewTarget::UncommittedChanges,
                };
                self.native_op(Op::Review { target }, "Reviewing.").await
            }
            SessionOp::Undo => self.undo().await,
        }
    }

    /// `/undo` takes back the latest turn, also after its session was let go:
    /// then it opens again first. OpenCode takes back the last message a
    /// person sent, as its own `/undo` does, and what came of it.
    async fn undo(&mut self) -> Option<String> {
        let agent = self.agent.agent_name.clone();
        let to = match self.agent.ledger.undo_point(self.chat_id) {
            _ if self.agent.vocabulary == Vocabulary::OpenCode && self.native.is_some() => {
                RewindPoint::LastMessage
            }
            Ok(Some(to)) => to,
            Ok(None) => return Some("There is nothing to undo.".to_owned()),
            Err(error) => return Some(format!("Could not undo: {error}")),
        };
        if self.held_session().is_none() && !super::missing_folder::is_gone(&self.folder()) {
            self.event(HoldEvent::AcquireRequested).await;
        }
        let Some(session) = self.held_session() else {
            return Some(format!(
                "Nothing was undone: {agent} could not open this session."
            ));
        };
        // Also one that waited for the session and has just started.
        let live = session.live_work();
        if self.turn.is_some() || live.turn.is_some() {
            return Some(format!("{agent} is working. Stop it first, then /undo."));
        }
        // OpenCode would drop it without a word.
        if self.agent.vocabulary == Vocabulary::OpenCode && !live.queued.is_empty() {
            return Some(format!(
                "Nothing was undone: a message still waits in {agent} and would be lost."
            ));
        }
        let undone = match session.control(Op::RewindFiles { to }).await {
            Ok(undone) => undone,
            Err(error) => {
                let why = error.reason();
                return Some(format!(
                    "Nothing was undone: {}.",
                    why.trim_end_matches('.')
                ));
            }
        };
        // Once: again it would put the same files back over newer changes.
        if let Err(error) = self.agent.ledger.forget_undo_point(self.chat_id) {
            log::warn!(target: "inline::bridge::v2", "chat={} undo point kept: {error}", self.chat_id);
        }
        Some(if self.agent.vocabulary == Vocabulary::OpenCode {
            undid(&undone)
        } else {
            // Claude puts back what its own edits changed since that message,
            // and still remembers the work.
            "The files are as they were before your last message. What commands or sub-agents changed stays.".to_owned()
        })
    }

    /// Remembers the message that starts a turn as the one `/undo` goes back
    /// to with Claude.
    fn keep_undo_point(&self, input: &InputId) {
        let to = RewindPoint::Input {
            input: input.clone(),
        };
        if let Err(error) = self.agent.ledger.save_undo_point(self.chat_id, &to) {
            log::warn!(target: "inline::bridge::v2", "chat={} undo point not saved: {error}", self.chat_id);
        }
    }

    /// `/clear` with Claude: the session is let go, and the next message
    /// starts one that remembers nothing. The thread, its messages and
    /// settings, and what waits here all stay.
    async fn clear(&mut self) -> String {
        let old = self.held_session();
        if let Some(old) = &old {
            let live = old.live_work();
            // Just sent counts too: the agent may not have started on it yet.
            if self.turn.is_some()
                || live.turn.is_some()
                || !live.queued.is_empty()
                || self.sub_agent_works()
            {
                let agent = &self.agent.agent_name;
                return format!("{agent} is working. Stop it first, then /clear.");
            }
        }
        if let Err(error) = self.agent.ledger.clear_thread(self.chat_id) {
            return format!("Could not clear: {error}");
        }
        self.agent.ledger.set_halted(self.chat_id, true);
        self.forget_signed_out().await;
        self.passive = PassiveBatch::new(self.chat_id);
        self.carried = None;
        if let Ok(mut contexts) = self.agent.context.lock() {
            contexts.remove(&self.chat_id);
        }
        // The new session takes the thread's title.
        self.rename_pending = self.title.is_some();
        if let Some(old) = old {
            if let Err(error) = old.release().await {
                log::warn!(target: "inline::bridge::v2", "chat={} old session release after /clear: {error}", self.chat_id);
            }
            self.event(HoldEvent::NativeReleased).await;
        }
        CLEARED.to_owned()
    }

    async fn native_op(&mut self, op: Op, done: &str) -> Option<String> {
        let Some(session) = self.held_session() else {
            return Some("Nothing is open in this thread yet.".to_owned());
        };
        match session.control(op).await {
            Ok(_) => Some(done.to_owned()),
            Err(error) => Some(format!("Not available: {}", error.reason())),
        }
    }

    /// Whether this thread is in Claude Code's plan mode.
    fn plans(&self) -> bool {
        self.agent.vocabulary == Vocabulary::Claude
            && self.agent.ledger.thread_plans(self.chat_id).unwrap_or_else(|error| {
                log::warn!(target: "inline::bridge::v2", "chat={} plan mode not read: {error}", self.chat_id);
                false
            })
    }

    /// Claude Code's plan mode lasts until the plan is approved. The thread
    /// keeps it for its next session, which opens in the picked mode.
    fn keep_plan_mode(&self, mode: &str) {
        let plans = mode == "plan";
        if self.agent.vocabulary != Vocabulary::Claude || self.plan_pending || self.plans() == plans
        {
            return;
        }
        if let Err(error) = self.agent.ledger.save_thread_plans(self.chat_id, plans) {
            log::warn!(target: "inline::bridge::v2", "chat={} plan mode not saved: {error}", self.chat_id);
        }
    }

    /// Hands a picked permission mode to the held session: by itself, so
    /// that nothing else holds it back, and once, so that a later change
    /// doesn't end plan mode. A session that opened in a thread in plan mode
    /// goes back to that. Until the agent takes it, nothing new may start: it
    /// would run in the mode before.
    async fn sync_permission(&mut self) -> Result<(), String> {
        let Some(session) = self.held_session() else {
            return Ok(());
        };
        let picked = self.permission_pending.then(|| Op::Settings {
            change: SettingsChange {
                permission_mode: settings::effective(&self.settings).permission_mode,
                ..Default::default()
            },
            scope: inline_agent_bridge::harness::SettingsScope::Thread,
        });
        let plan = self.plan_pending.then(|| Op::Mode {
            mode: inline_agent_bridge::harness::ModeId::new("plan").expect("mode id"),
        });
        for op in picked.into_iter().chain(plan) {
            if let Err(error) = session.control(op).await {
                log::warn!(target: "inline::bridge::v2", "chat={} permission mode not taken: {error}", self.chat_id);
                return Err(format!(
                    "{} didn't take the permission mode picked for this thread ({}).",
                    self.agent.agent_name,
                    error.reason()
                ));
            }
        }
        self.permission_pending = false;
        self.plan_pending = false;
        Ok(())
    }

    /// Hands this thread's other settings to the held session. A harness that
    /// cannot change a running session takes them at its next open.
    async fn sync_settings(&mut self) -> Option<String> {
        if !self.settings_pending {
            return None;
        }
        let session = self.held_session()?;
        let later = |reason: String| {
            Some(format!(
                "{} didn't take the new model or settings yet ({reason}), so the last ones still answer. The next message tries again.",
                self.agent.agent_name
            ))
        };
        let back = settings::taken_back(&self.settings);
        let Some(named) = self.settings_by_name(back).await else {
            return later("its models could not be read".to_owned());
        };
        let change = SettingsChange {
            permission_mode: None,
            ..settings::effective(&named)
        };
        if change.is_empty() {
            self.settings_pending = false;
            return Some("Back to the harness's defaults from the next session.".to_owned());
        }
        match session
            .control(Op::Settings {
                change,
                scope: inline_agent_bridge::harness::SettingsScope::Thread,
            })
            .await
        {
            Ok(_) => {
                self.settings = named;
                self.settings_pending = false;
                Some(FROM_NEXT_ANSWER.to_owned())
            }
            Err(error) => {
                log::debug!(target: "inline::bridge::v2", "settings not applied: {error}");
                later(error.reason())
            }
        }
    }

    fn unbind_tools(&self) {
        if let (Some(tools), Some(native)) = (&self.agent.tools, &self.native) {
            tools.unbind(native);
        }
    }

    async fn work_tool(&mut self, tool: WorkTool) -> HostToolResult {
        match tool {
            WorkTool::StartSubthread {
                title,
                summary,
                anchor_message_id,
            } => {
                self.start_subthread(title, summary, anchor_message_id)
                    .await
            }
        }
    }

    /// Moves this work's publication into a new subthread (spec §5.2). The
    /// native session is unchanged; the parent keeps one status card.
    async fn start_subthread(
        &mut self,
        title: String,
        summary: Option<String>,
        anchor_message_id: Option<i64>,
    ) -> HostToolResult {
        let Some(agent_session_id) =
            Some(self.agent_session_id.load(Ordering::Acquire)).filter(|id| *id > 0)
        else {
            return HostToolResult::failure(
                "This work is not recorded in Inline yet, so it cannot move.",
            );
        };
        if self.publication.chat().is_none() {
            return HostToolResult::failure("This work is already moving.");
        }
        let created = match self
            .agent
            .bot
            .create_reply_thread(CreateReplyThreadRequest {
                parent_chat_id: InlineId::new(self.chat_id),
                parent_message_id: anchor_message_id.map(InlineId::new),
                title: Some(title.clone()),
                description: summary.clone(),
                emoji: None,
                participants: Vec::new(),
                agent_context: None,
            })
            .await
        {
            Ok(created) => created,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "subthread failed: {error}");
                return HostToolResult::failure("Inline could not create the subthread.");
            }
        };
        let destination = created.chat_id.get();
        if let Err(error) = self.agent.ledger.copy_thread(self.chat_id, destination) {
            return HostToolResult::failure(format!("Could not retain thread settings: {error}"));
        }
        // Progress still pending lands in the parent before the move.
        self.flush_edits(true).await;
        let effects = self.publication.handle(PublicationEvent::MoveRequested {
            destination: ChatId(destination),
        });
        let card = ParentCard {
            title,
            summary,
            agent_session_id,
        };
        if let Some(reason) = self.publication_effects(effects, Some(&card)).await {
            return HostToolResult::failure(format!(
                "The work stayed in its thread: {reason}. The new subthread {destination} is empty."
            ));
        }
        if self.publication.chat() != Some(ChatId(destination)) {
            return HostToolResult::failure("Inline could not confirm the move.");
        }
        let from = self.chat_id;
        self.chat_id = destination;
        if let Err(error) = self.agent.ledger.move_thread_plans(from, destination) {
            log::warn!(target: "inline::bridge::v2", "chat={destination} plan mode not moved: {error}");
        }
        self.move_child(from);
        self.move_signed_out(from);
        if let Err(error) = self.agent.ledger.move_undo_point(from, destination) {
            log::warn!(target: "inline::bridge::v2", "chat={destination} undo point not moved: {error}");
        }
        // The DM's reports stay in the ledger for its next work.
        self.lead_reports.clear();
        self.taken_reports.clear();
        // The subthread is the work's own: its answer stands on its own.
        self.answer_to = None;
        self.answer_replies.clear();
        // Progress goes on in new messages in the subthread; the parent's
        // open progress messages close, since its card links there.
        self.edits.clear();
        let open: Vec<i64> = self
            .slots
            .drain()
            .map(|(_, message_id)| message_id)
            .collect();
        for message_id in open {
            self.edit_in(
                from,
                message_id,
                &paragraph("Continued in the subthread."),
                None,
            )
            .await;
        }
        if let (Some(tools), Some(native)) = (&self.agent.tools, &self.native) {
            tools.move_work(native, destination);
        }
        let _ = self.agent.moves.send((from, destination));
        HostToolResult::success(
            serde_json::json!({
                "chat_id": destination,
                "link": format!("inline://chat?id={destination}"),
                "note": "Your output now goes to the subthread; post a short summary back with send_message when done.",
            })
            .to_string(),
        )
    }

    /// Carries out publication effects; returns why a move failed.
    async fn publication_effects(
        &mut self,
        effects: Vec<PublicationEffect>,
        card: Option<&ParentCard>,
    ) -> Option<String> {
        let mut queue: VecDeque<PublicationEffect> = effects.into();
        let mut attempts = 0;
        let mut failure = None;
        while let Some(effect) = queue.pop_front() {
            match effect {
                PublicationEffect::CallMove { destination } => {
                    let Some(card) = card else { continue };
                    attempts += 1;
                    let event = match api::move_session(
                        &self.agent.bot,
                        card.agent_session_id,
                        destination.0,
                    )
                    .await
                    {
                        Ok(result) => PublicationEvent::MoveConfirmed {
                            destination,
                            moved: result.moved,
                        },
                        // The move is idempotent on the server, so an unknown
                        // outcome is retried a few times.
                        Err(error) if attempts < MOVE_ATTEMPTS => {
                            log::warn!(target: "inline::bridge::v2", "move failed, retrying: {error}");
                            PublicationEvent::MoveUnknown
                        }
                        // Out of retries: only Inline's record says whether
                        // the move happened, so a lost reply is not taken
                        // for a refusal.
                        Err(error) => {
                            let lookup = self
                                .agent
                                .owner
                                .lookup(proto::GetAgentSessionInput {
                                    peer_id: Some(chat_peer(destination.0)),
                                    bot_user_id: self.agent.bot_user_id,
                                    ..Default::default()
                                })
                                .await;
                            let result = match lookup {
                                Ok(result) => result,
                                Err(lookup_error) => {
                                    // Only this work waits. Publication remains fenced while
                                    // Inline cannot establish where the move committed.
                                    log::warn!(target: "inline::bridge::v2", "move lookup unavailable, retaining publication fence: {lookup_error}");
                                    tokio::time::sleep(Duration::from_secs(2)).await;
                                    queue.push_front(PublicationEffect::CallMove { destination });
                                    continue;
                                }
                            };
                            let moved = result
                                .connection
                                .and_then(|connection| connection.agent_session)
                                .is_some_and(|session| session.id == card.agent_session_id);
                            if moved {
                                PublicationEvent::MoveConfirmed {
                                    destination,
                                    moved: true,
                                }
                            } else {
                                PublicationEvent::MoveRejected {
                                    reason: error.to_string(),
                                }
                            }
                        }
                    };
                    queue.extend(self.publication.handle(event));
                }
                PublicationEffect::PostParentStatus { parent, subthread } => {
                    let Some(card) = card else { continue };
                    let text = parent_card_text(&self.agent.agent_name, card, subthread.0, None);
                    let random_id = rand::random::<i64>().abs().max(1);
                    match api::send_markdown(&self.agent.bot, parent.0, None, &text, random_id)
                        .await
                    {
                        Ok(message_id) => {
                            self.parent_card = Some((parent.0, message_id));
                            self.parent_card_text = Some((card.clone(), subthread.0));
                        }
                        Err(error) => {
                            log::warn!(target: "inline::bridge::v2", "parent card failed: {error}");
                        }
                    }
                }
                PublicationEffect::UpdateParentStatus { parent, summary } => {
                    let (Some((chat, message_id)), Some((card, subthread))) =
                        (self.parent_card, self.parent_card_text.clone())
                    else {
                        continue;
                    };
                    if chat != parent.0 {
                        continue;
                    }
                    let text =
                        parent_card_text(&self.agent.agent_name, &card, subthread, Some(&summary));
                    if let Err(error) =
                        api::edit_markdown(&self.agent.bot, chat, message_id, &text).await
                    {
                        log::warn!(target: "inline::bridge::v2", "parent card edit failed: {error}");
                    }
                }
                PublicationEffect::MoveFailed { reason } => failure = Some(reason),
                PublicationEffect::MoveBusy => failure = Some("a move is in progress".to_owned()),
                // The actor publishes inline, so nothing is held during a move.
                PublicationEffect::Publish { .. } => {}
            }
        }
        failure
    }

    // ---------------------------------------------------------------
    // Session events
    // ---------------------------------------------------------------

    async fn envelope(&mut self, envelope: Envelope) {
        let turn_ended = matches!(
            &envelope.event,
            Event::Turn {
                phase: TurnPhase::Completed { .. },
                ..
            }
        );
        log::debug!(
            target: "inline::bridge::v2",
            "chat={} seq={} event={}",
            self.chat_id,
            envelope.seq,
            event_kind(&envelope.event)
        );
        if let Event::Interaction(interaction) = &envelope.event
            && self.answered_in_thread(interaction).await
        {
            return;
        }
        if let Event::Item(item) = &envelope.event {
            self.bind_children(item);
        }
        if let Event::Settings { effective } = &envelope.event
            && let Some(mode) = &effective.permission_mode
        {
            self.keep_plan_mode(mode);
        }
        match &envelope.event {
            Event::Turn { turn, phase } => match phase {
                TurnPhase::Started { inputs } => {
                    if inputs.iter().any(|input| self.is_lead_input(input)) {
                        self.directed(turn);
                    }
                    self.supersede_latest_plan().await;
                    self.turn = Some(turn.clone());
                    self.turn_asked = inputs.is_empty()
                        || inputs.iter().any(|input| self.inputs.contains_key(input));
                    // A message of this thread's, not a command of the
                    // agent's own (`/compact`). Files go back to a message
                    // somebody wrote, also when it went on since.
                    if self.agent.vocabulary == Vocabulary::Claude
                        && let Some(first) = inputs.first()
                        && self.inputs.contains_key(first)
                        && !self.went_on_by_itself.remove(first)
                    {
                        self.keep_undo_point(first);
                    }
                    (self.turn_origin, self.turn_sender) = (None, None);
                    if let Some(first) = inputs.first() {
                        self.written_by(turn, first);
                    }
                    self.turn_started = Some(now_ms() as i64 / 1000);
                    // While an update waits, a turn that Claude's own timer
                    // starts is no news: a loop would put it off for ever.
                    if self.agent.vocabulary != Vocabulary::Claude
                        || !inputs.is_empty()
                        || !self.update_busy.update_waits()
                    {
                        self.update_busy.progressed();
                    }
                    // Running again: whatever limit it waited on has reset. A
                    // sub-agent may still have a card open.
                    self.waiting = self.next_card();
                    for input in inputs {
                        self.mark(input, InputState::Consumed);
                        self.inputs.remove(input);
                        self.settled(input).await;
                    }
                }
                TurnPhase::Completed {
                    inputs_consumed,
                    outcome,
                    ..
                } => {
                    self.rendering_turn = Some(turn.clone());
                    // One the agent started itself goes on with that too.
                    let directed = self.directed_turns.remove(turn)
                        | inputs_consumed
                            .iter()
                            .any(|input| self.is_lead_input(input))
                        | (inputs_consumed.is_empty() && self.turn_sender.is_none());
                    for input in inputs_consumed {
                        self.lead_inputs.remove(input);
                    }
                    self.turn_ended = Some((turn.clone(), *outcome, directed));
                    if let Ok(mut last) = self.last_turn.lock() {
                        *last = Some(turn.clone());
                    }
                    self.final_text = None;
                    for input in inputs_consumed {
                        self.mark(input, InputState::Consumed);
                        self.inputs.remove(input);
                        self.settled(input).await;
                    }
                    if self.turn.as_ref() == Some(turn) {
                        self.turn = None;
                        self.turn_started = None;
                        self.turn_over.store(true, Ordering::Release);
                    }
                    self.turn_stopped = std::mem::take(&mut self.stopping);
                    // A usage limit outlasts the turn it stopped.
                    if !self.at_limit() {
                        self.waiting = self.next_card();
                    }
                    match outcome {
                        inline_agent_bridge::TurnOutcome::AuthenticationRequired => {
                            self.refused_sign_in().await;
                        }
                        inline_agent_bridge::TurnOutcome::Completed
                            if self.signed_out.is_some() && self.turn_asked =>
                        {
                            self.no_longer_signed_out().await;
                            super::sign_in::SignIn::answers_again(&self.agent).await;
                        }
                        _ => {}
                    }
                }
            },
            Event::Usage { usage } => self.agent.record_usage(self.chat_id, usage),
            Event::Input { id, fact } => match fact {
                InputFact::Consumed { turn } => {
                    // Codex names what waited in its queue only now.
                    if self.turn.as_ref() == Some(turn) && self.is_lead_input(id) {
                        self.directed(turn);
                    }
                    // Codex names the message only after its turn started.
                    if self.turn_sender.is_none() && self.turn.as_ref() == Some(turn) {
                        self.written_by(turn, id);
                    }
                    self.mark(id, InputState::Consumed);
                    self.inputs.remove(id);
                    self.settled(id).await;
                }
                // It runs next, as in the agent's own app.
                InputFact::Unread => {
                    if !self.drop_taken_back(id).await && self.inputs.contains_key(id) {
                        self.wait(id, true);
                    }
                }
                InputFact::Cancelled => {
                    self.mark(id, InputState::Failed);
                    if let Some((_, _, message_id)) = self.inputs.remove(id) {
                        self.reply(message_id, "This message was cancelled before it ran.")
                            .await;
                    }
                }
                InputFact::Rejected { reason } => {
                    self.mark(id, InputState::Failed);
                    if let Some((_, _, message_id)) = self.inputs.remove(id) {
                        self.reply(
                            message_id,
                            &format!("{} refused this: {reason}", self.agent.agent_name),
                        )
                        .await;
                    }
                }
            },
            Event::State { state } => {
                if let RunState::Waiting {
                    on: WaitingOn::Limit { resets_at },
                } = state
                {
                    self.limit_reached(*resets_at).await;
                }
                if let Some(event) = run_state_event(state) {
                    self.event(event).await;
                }
            }
            Event::PromptSuggestion { turn, text } => {
                self.suggest(turn.as_ref(), text).await;
            }
            Event::Gap { expected, actual } => {
                log::warn!(target: "inline::bridge::v2", "session events skipped expected={expected} actual={actual}");
            }
            _ => {}
        }
        self.renderer.set_folder(self.folder());
        let ops = self.renderer.apply(&envelope);
        self.render(ops).await;
        if let Some((_, outcome, _)) = &self.turn_ended {
            let outcome = *outcome;
            self.tell_who_asked(outcome).await;
            self.report_to_lead();
        }
        if (envelope.event.is_control() || matches!(envelope.event, Event::Child { .. }))
            && let Some(session) = self.session.clone()
        {
            self.live = session.live_work();
            self.event(HoldEvent::Activity {
                live: self.live.clone(),
            })
            .await;
        } else {
            self.report().await;
        }
        // Held input goes out after the turn's answer.
        if turn_ended && !self.held.is_empty() {
            match self.renew().await {
                true => Box::pin(self.run_waiting()).await,
                false => self.release_held().await,
            }
        }
    }

    /// The last turn was refused for usage, and nothing ran since.
    fn at_limit(&self) -> bool {
        matches!(self.waiting, Some((proto::AgentWaitingReason::Limit, _)))
    }

    /// The turn or a sub-agent runs.
    fn works(&self) -> bool {
        self.turn.is_some() || self.sub_agent_works()
    }

    /// A session at work goes on with the account it began with. Once that is
    /// over the next message opens it again. Whether it is closed for that now.
    async fn renew(&mut self) -> bool {
        if !self.opens_anew || self.works() {
            return false;
        }
        // Refused, nothing in it can go on.
        let cause = match self.refused_before {
            Some(_) => ReleaseCause::SignedIn,
            None => ReleaseCause::Stale,
        };
        let closed = Box::pin(self.let_go_for(cause)).await;
        self.opens_anew = !closed;
        closed
    }

    /// The turn another agent asked for ends without the answer: it hears so,
    /// or it would wait for one.
    async fn tell_who_asked(&mut self, outcome: inline_agent_bridge::TurnOutcome) {
        use inline_agent_bridge::TurnOutcome::{AuthenticationRequired, Completed, Failed};
        let Some(request) = self.answer_to.filter(|_| self.asked_by_agent) else {
            return;
        };
        let agent = &self.agent.agent_name;
        let text = match outcome {
            Completed => {
                // Answered with a tool, or on purpose not at all.
                self.asked_by_agent = false;
                self.answer_to = None;
                return;
            }
            _ if self.at_limit() => format!("{agent} reached its usage limit before it answered."),
            Failed => format!("{agent} ran into an error before it answered."),
            AuthenticationRequired => format!("{agent} is signed out, so it did not answer."),
            _ => format!("{agent} was stopped before it answered."),
        };
        self.reply_quietly(request, &text).await;
        self.asked_by_agent = false;
    }

    /// Today's speak-gate checks ran out: the owner hears once, in the DM,
    /// with one tap to allow more (spec §5.1 rule 6).
    async fn gate_budget_reached(&self) {
        let allowance = self
            .agent
            .gate_budget
            .lock()
            .expect("gate budget")
            .allowance();
        let text = format!(
            "{} used today's {allowance} checks on whether to answer unaddressed messages. Until tomorrow it answers only when addressed.",
            self.agent.agent_name
        );
        let actions = button_rows(&[(
            "Allow more today",
            ActionData::RaiseGateBudget,
            ActionStyle::Primary,
        )]);
        if let Err(error) = api::send_doc(
            &self.agent.bot,
            self.agent.dm_chat_id,
            None,
            &paragraph(&text),
            actions,
            Notify::Normal,
        )
        .await
        {
            log::warn!(target: "inline::bridge::v2", "speak gate budget notice failed: {error}");
        }
    }

    /// Out of usage: one notice says when it resets, and the work's attention
    /// points the owner at it until a turn runs again.
    async fn limit_reached(&mut self, resets_at: Option<i64>) {
        if matches!(self.waiting, Some((proto::AgentWaitingReason::Limit, _))) {
            return;
        }
        let text = limit_notice(&self.agent.agent_name, resets_at, now_ms() as i64 / 1000);
        let notice = self.send(&paragraph(&text), None, Notify::Normal).await;
        // Without a reset time the agent's own error says more than this.
        if notice.is_some() && resets_at.is_some() {
            self.renderer.limit_told();
        }
        self.waiting = Some((proto::AgentWaitingReason::Limit, notice.unwrap_or(0)));
        self.report().await;
    }

    /// A stable random ID for one answer or card of this work's session,
    /// so a retry, or the same output rendered again, is posted once.
    fn output_id(&self, kind: &str, token: Option<&str>) -> i64 {
        match (&self.native, token) {
            (Some(native), Some(token)) => crate::bridge::helpers::interaction_random_id(
                &format!("v2-{kind}"),
                &format!("{native}:{token}"),
            )
            .get(),
            _ => rand::random::<i64>().abs().max(1),
        }
    }

    /// What names a text of the current turn: the turn and the text itself.
    fn text_token(&self, doc: &Doc) -> Option<String> {
        self.turn
            .as_ref()
            .or(self.rendering_turn.as_ref())
            .map(|turn| format!("{turn}:{}", text_digest(&doc.text)))
    }

    /// Posts an answer or card; one Inline does not take yet is retried with
    /// the same random ID, now and with each tick, so it lands exactly once.
    async fn publish(&mut self, outgoing: Outgoing) {
        // Retain every item immediately, even when an earlier item blocks the queue.
        if let Err(error) = serde_json::to_string(&outgoing)
            .map_err(|error| error.to_string())
            .and_then(|payload| {
                self.agent
                    .ledger
                    .save_output(self.chat_id, outgoing.random_id, &payload)
                    .map_err(|error| error.to_string())
            })
        {
            log::error!(target: "inline::bridge::v2", "cannot retain output: {error}");
        }
        self.outbox
            .retain(|pending| pending.random_id != outgoing.random_id);
        self.outbox.push_back(outgoing);
        self.flush_outbox().await;
    }

    /// Schedules the outbox's next attempt: two quick retries, then the next
    /// tick, and never sooner than a rate limit asks.
    fn retry_outbox(&mut self, after: Option<Duration>) {
        self.outbox_attempt += 1;
        let quick = PUBLISH_RETRIES.get(self.outbox_attempt).copied();
        if quick.is_none() {
            self.outbox_attempt = 0;
        }
        let wait = after.map(|after| after.min(MAX_PUBLISH_WAIT));
        let delay = match (quick, wait) {
            (Some(quick), wait) => Some(quick.max(wait.unwrap_or_default())),
            (None, wait) => wait,
        };
        self.outbox_due = delay.map(|delay| tokio::time::Instant::now() + delay);
    }

    /// An answer or card Inline refused (or whose chat is gone): one plain-text
    /// try, then it is dropped with a notice, so it never blocks the outbox.
    async fn drop_refused(&mut self, outgoing: Outgoing, failure: Failure) {
        let kind = if outgoing.card.is_some() {
            "card"
        } else {
            "answer"
        };
        log::error!(
            target: "inline::bridge::v2",
            "chat={} {kind} {failure:?} by Inline ({:?})",
            outgoing.chat,
            limits::Size::of(&outgoing.doc)
        );
        if let Err(error) = self.agent.ledger.remove_output(outgoing.random_id) {
            log::error!(target: "inline::bridge::v2", "cannot settle retained output: {error}");
        }
        if failure == Failure::Gone {
            return;
        }
        crate::telemetry::report_bridge_output_refused(kind);
        // Plain text keeps the buttons (an approval's, a single choice's) but
        // not a form drawn as fields, which could then never be answered.
        let unanswerable_as_text =
            matches!(&outgoing.card, Some((_, Some(form))) if !render::pickable(form));
        if !outgoing.fallback && !unanswerable_as_text {
            let random_id = outgoing.random_id.wrapping_add(1).max(1);
            self.outbox.push_front(Outgoing {
                doc: plain_fallback(&outgoing.doc),
                random_id,
                fallback: true,
                retrying_since: None,
                ..outgoing
            });
            return;
        }
        let agent = self.agent.agent_name.clone();
        let Some((interaction, _)) = outgoing.card else {
            self.notice(&format!(
                "{agent} had an answer Inline couldn't show. Ask {agent} to send it again, shorter."
            ))
            .await;
            return;
        };
        // Only a request this session still has open: one from before a
        // restart, or that ended while the card was retried, needs nothing,
        // and its ID could name another request of the new session.
        if !self.renderer.is_open(&interaction) {
            return;
        }
        // Its card was never shown, so closing it must not post one.
        self.renderer.forget(&interaction);
        // A request nobody can see can't be answered: cancel it, so the agent
        // goes on instead of waiting for an answer that never comes. There is
        // no terminal to answer it in.
        let text = match self.cancel_unshowable(interaction).await {
            Cancelled::Yes => format!(
                "{agent} asked for something Inline couldn't show, so it was declined and {agent} goes on. Ask again in a simpler way if you need it."
            ),
            Cancelled::AlreadyEnded => return,
            Cancelled::No => format!(
                "{agent} asked for something Inline couldn't show. Stop the turn with /stop to go on."
            ),
        };
        self.notice(&text).await;
    }

    /// Cancels a request whose card Inline refused, as the owner, the way a
    /// released session cancels its open requests.
    async fn cancel_unshowable(&mut self, interaction: InteractionId) -> Cancelled {
        let Some(session) = self.held_session() else {
            return Cancelled::No;
        };
        match session
            .control(Op::Answer {
                interaction,
                response: InteractionResponse::Cancel,
                by: UserId(self.agent.owner_user_id),
            })
            .await
        {
            Ok(_) => Cancelled::Yes,
            Err(OpError::InteractionNotPending) => Cancelled::AlreadyEnded,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={} cannot cancel a refused request: {error:?}", self.chat_id);
                Cancelled::No
            }
        }
    }

    async fn flush_outbox(&mut self) {
        if self
            .outbox_due
            .is_some_and(|due| due > tokio::time::Instant::now())
        {
            return;
        }
        self.outbox_due = None;
        while let Some(outgoing) = self.outbox.pop_front() {
            // Persist before the first attempt, including a closed card's replacement.
            let saved = serde_json::to_string(&outgoing)
                .map_err(|error| error.to_string())
                .and_then(|payload| {
                    self.agent
                        .ledger
                        .save_output(self.chat_id, outgoing.random_id, &payload)
                        .map_err(|error| error.to_string())
                });
            if let Err(error) = saved {
                log::error!(target: "inline::bridge::v2", "cannot retain output: {error}");
                self.outbox.push_front(outgoing);
                return;
            }
            // Restore native interactions before exposing their buttons after restart.
            if outgoing.card.is_some() && self.session.is_none() {
                self.outbox.push_front(outgoing);
                return;
            }
            let attempt = tokio::time::timeout(
                PUBLISH_TIMEOUT,
                api::send_doc_as(
                    &self.agent.bot,
                    outgoing.chat,
                    outgoing.reply_to,
                    &outgoing.doc,
                    outgoing.actions.clone(),
                    if outgoing.silent {
                        Notify::Silent
                    } else {
                        Notify::Normal
                    },
                    outgoing.random_id,
                ),
            )
            .await;
            let sent = match attempt {
                Ok(Ok(id)) => Ok(id),
                Ok(Err(error)) => {
                    log::warn!(target: "inline::bridge::v2", "chat={} publish failed: {error}", outgoing.chat);
                    Err(error.failure())
                }
                Err(_) => {
                    log::warn!(target: "inline::bridge::v2", "chat={} publish timed out after {PUBLISH_TIMEOUT:?}", outgoing.chat);
                    Err(Failure::Retry(None))
                }
            };
            let message_id = match sent {
                Ok(message_id) => {
                    self.outbox_attempt = 0;
                    message_id
                }
                Err(failure) => match failure {
                    // Kept in order; a timer tries again, until it has
                    // failed for too long.
                    Failure::Retry(after) => {
                        let mut outgoing = outgoing;
                        let now = unix_seconds();
                        let since = *outgoing.retrying_since.get_or_insert(now);
                        if now.saturating_sub(since) >= OUTBOX_GIVE_UP.as_secs() {
                            self.outbox_attempt = 0;
                            self.drop_refused(outgoing, Failure::Gone).await;
                            continue;
                        }
                        // Saved with its first failure by the next flush.
                        self.outbox.push_front(outgoing);
                        self.retry_outbox(after);
                        return;
                    }
                    // Never retried as it is, so later output is not stuck
                    // behind it.
                    Failure::Refused | Failure::Gone => {
                        self.outbox_attempt = 0;
                        self.drop_refused(outgoing, failure).await;
                        continue;
                    }
                },
            };
            // A closed card also drops its buttons; a refused or vanished
            // card has nothing left to close.
            if outgoing.closed
                && let Err(Failure::Retry(_)) = self
                    .try_edit(
                        outgoing.chat,
                        message_id,
                        &outgoing.doc,
                        Some(proto::MessageActions::default()),
                    )
                    .await
            {
                self.outbox.push_front(outgoing);
                return;
            }
            if let Err(error) = self.agent.ledger.remove_output(outgoing.random_id) {
                log::error!(target: "inline::bridge::v2", "cannot settle retained output: {error}");
                self.outbox.push_front(outgoing);
                return;
            }
            if outgoing.plan
                && let Some(previous) =
                    self.plan_card
                        .replace((outgoing.chat, message_id, outgoing.doc.clone()))
            {
                self.supersede_plan(previous, "Replaced by a newer plan")
                    .await;
            }
            if let Some((interaction, form)) = outgoing.card {
                self.update_busy.progressed();
                self.card_by_interaction
                    .insert(interaction.clone(), message_id);
                let card = Card {
                    chat: outgoing.chat,
                    interaction,
                    approval: form.is_none(),
                    form,
                    answered: Vec::new(),
                    refused: 0,
                    reopens: None,
                };
                self.waiting = Some((card.waits_for(), message_id));
                self.cards.insert(message_id, card);
                self.report().await;
            }
        }
        self.delete_replaced().await;
    }

    /// One Inline cannot delete yet is tried again once the outbox is empty,
    /// so an answer finished offline does not stay beside its own first half.
    async fn delete_replaced(&mut self) {
        while let Some(&(chat, message_id)) = self.replaced.last() {
            let attempt = tokio::time::timeout(
                PUBLISH_TIMEOUT,
                api::delete_message(&self.agent.bot, chat, message_id),
            )
            .await;
            match attempt {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    log::warn!(target: "inline::bridge::v2", "chat={chat} delete failed: {error}");
                    if matches!(error.failure(), Failure::Retry(_)) {
                        return;
                    }
                }
                Err(_) => {
                    log::warn!(target: "inline::bridge::v2", "chat={chat} delete timed out after {PUBLISH_TIMEOUT:?}");
                    return;
                }
            }
            self.replaced.pop();
        }
    }

    async fn render(&mut self, ops: Vec<RenderOp>) {
        for op in ops {
            log::debug!(target: "inline::bridge::v2", "chat={} render={}", self.chat_id, render_kind(&op));
            match op {
                RenderOp::Progress { slot, doc } => {
                    if self.slots.contains_key(&slot) || self.resend.contains(&slot) {
                        self.edit_later(slot, Some(doc));
                    } else {
                        self.edits.remove(&slot);
                        // The turn and slot name the message, so a retry after
                        // a lost reply finds the one already posted instead of
                        // leaving it "Working" beside a second one.
                        let token = self
                            .turn
                            .as_ref()
                            .or(self.rendering_turn.as_ref())
                            .map(|turn| format!("{turn}:{slot}"));
                        let random_id = self.output_id("progress", token.as_deref());
                        if let Some(id) = self.send_silent_as(&doc, random_id).await {
                            self.slots.insert(slot, id);
                        }
                    }
                }
                RenderOp::ProgressGrew { slot } => self.edit_later(slot, None),
                RenderOp::EndProgress { slot, doc } => {
                    self.edits.remove(&slot);
                    self.resend.remove(&slot);
                    match self.slots.get(&slot).copied() {
                        Some(message_id) => {
                            match self.try_edit(self.chat_id, message_id, &doc, None).await {
                                Err(Failure::Retry(after)) => {
                                    // "Worked for" must land: kept until it does.
                                    self.edits.insert(
                                        slot,
                                        PendingEdit {
                                            doc: Some(doc),
                                            due: tokio::time::Instant::now()
                                                + after.unwrap_or(EDIT_INTERVAL),
                                            actions: None,
                                            closing: true,
                                        },
                                    );
                                }
                                Err(Failure::Refused | Failure::Gone) => {
                                    self.slots.remove(&slot);
                                    self.send(&doc, None, Notify::Silent).await;
                                }
                                Ok(()) => {
                                    self.slots.remove(&slot);
                                }
                            }
                        }
                        None => {
                            self.send(&doc, None, Notify::Silent).await;
                        }
                    }
                }
                RenderOp::DeleteProgress { slot } => {
                    self.edits.remove(&slot);
                    self.resend.remove(&slot);
                    if let Some(message_id) = self.slots.remove(&slot) {
                        self.replaced.push((self.chat_id, message_id));
                        self.delete_replaced().await;
                    }
                }
                RenderOp::Image { id, path } => {
                    self.flush_edits(true).await;
                    self.send_image(&id, &path).await;
                }
                // Kept until Inline takes it, as the answer is: the agent
                // does not say it again.
                RenderOp::Update { doc } if doc.is_empty() => {}
                RenderOp::Update { doc } => {
                    // Its own ID, saved with it: the agent may say the same
                    // thing twice in one turn.
                    let random_id = self.output_id("update", None);
                    self.publish(Outgoing {
                        chat: self.chat_id,
                        doc,
                        random_id,
                        silent: true,
                        ..Outgoing::default()
                    })
                    .await;
                }
                RenderOp::Final { doc } => {
                    self.final_text = Some(doc.text.clone());
                    // Edits still pending land before the answer.
                    self.flush_edits(true).await;
                    let reply_to = self.answer_to.take();
                    // The turn and the text: a retry or a re-render of this
                    // answer is the same message, another answer is not.
                    let token = self.text_token(&doc);
                    // An answer over Inline's limit, or with more than one
                    // widget, goes out in parts.
                    let parts = if limits::Size::of(&doc).fits()
                        && inline_agent_bridge::widget::spans(&doc.text).len() <= 1
                    {
                        vec![doc]
                    } else {
                        split_markdown(&doc.text, limits::MAX_TEXT_UTF16 * 4 / 5)
                            .iter()
                            .map(|part| Doc::markdown(part))
                            .collect()
                    };
                    for (index, doc) in parts.into_iter().enumerate() {
                        let token = token.as_ref().map(|token| {
                            if index == 0 {
                                token.clone()
                            } else {
                                format!("{token}:{index}")
                            }
                        });
                        let random_id = self.output_id("final", token.as_deref());
                        self.publish(Outgoing {
                            chat: self.chat_id,
                            doc,
                            reply_to: if index == 0 { reply_to } else { None },
                            random_id,
                            ..Outgoing::default()
                        })
                        .await;
                    }
                }
                RenderOp::Notice { doc } => {
                    self.flush_edits(true).await;
                    let random_id = self.output_id("notice", None);
                    self.publish(Outgoing {
                        chat: self.chat_id,
                        doc,
                        random_id,
                        ..Outgoing::default()
                    })
                    .await;
                }
                RenderOp::PlanProposal { doc } => {
                    self.flush_edits(true).await;
                    let token = self.text_token(&doc);
                    let random_id = self.output_id("plan", token.as_deref());
                    self.publish(Outgoing {
                        chat: self.chat_id,
                        doc,
                        actions: plan_actions(),
                        random_id,
                        plan: true,
                        ..Outgoing::default()
                    })
                    .await;
                }
                RenderOp::Card {
                    interaction,
                    doc,
                    actions,
                    form,
                } => {
                    let buttons = match &form {
                        Some(form) if render::pickable(form) => {
                            with_dismiss(pick_actions(&interaction, form, 0), &interaction)
                        }
                        Some(_) => with_dismiss(card_actions(&interaction, &actions), &interaction),
                        None => card_actions(&interaction, &actions),
                    };
                    let long = long_labels(&actions);
                    let doc = if long.is_empty() {
                        doc
                    } else {
                        let mut doc = doc;
                        for label in long {
                            doc.append_paragraph(&format!("• {label}"));
                        }
                        doc
                    };
                    let random_id = self.output_id("card", Some(interaction.as_str()));
                    self.publish(Outgoing {
                        chat: self.chat_id,
                        doc,
                        actions: buttons,
                        random_id,
                        card: Some((interaction, form)),
                        ..Outgoing::default()
                    })
                    .await;
                }
                RenderOp::CardClosed { interaction, doc } => {
                    let random_id = self.output_id("card", Some(interaction.as_str()));
                    let queued = self
                        .outbox
                        .iter()
                        .find(|outgoing| outgoing.random_id == random_id);
                    let mut chat = queued.map_or(self.chat_id, |outgoing| outgoing.chat);
                    if let Some(message_id) = self.card_by_interaction.remove(&interaction) {
                        chat = self
                            .cards
                            .remove(&message_id)
                            .map_or(chat, |card| card.chat);
                        if self.waiting.is_some_and(|(_, card)| card == message_id) {
                            self.waiting = self.next_card();
                        }
                        self.update_busy.progressed();
                    }
                    // The original send may have committed without a reply. Recover
                    // its ID with the same key, then clear the live buttons by edit.
                    self.publish(Outgoing {
                        chat,
                        doc,
                        actions: Some(proto::MessageActions::default()),
                        random_id,
                        closed: true,
                        ..Outgoing::default()
                    })
                    .await;
                }
            }
        }
    }

    /// Edits a progress message at most once per `EDIT_INTERVAL`.
    fn edit_later(&mut self, slot: u32, doc: Option<Doc>) {
        self.edits
            .entry(slot)
            .or_insert_with(|| PendingEdit {
                doc: None,
                due: tokio::time::Instant::now() + EDIT_INTERVAL,
                actions: None,
                closing: false,
            })
            .doc = doc;
    }

    async fn flush_edits(&mut self, all: bool) {
        let now = tokio::time::Instant::now();
        let grew = self
            .edits
            .values()
            .any(|edit| edit.doc.is_none() && (all || edit.due <= now));
        if grew {
            let ops = self.renderer.progress();
            Box::pin(self.render(ops)).await;
        }
        let due: Vec<u32> = self
            .edits
            .iter()
            .filter(|(_, edit)| all || edit.due <= now)
            .map(|(slot, _)| *slot)
            .collect();
        for slot in due {
            let Some(edit) = self.edits.remove(&slot) else {
                continue;
            };
            let Some(doc) = &edit.doc else {
                continue;
            };
            let Some(message_id) = self.slots.get(&slot).copied() else {
                if self.resend.contains(&slot)
                    && let Some(id) = self.send(doc, None, Notify::Silent).await
                {
                    self.resend.remove(&slot);
                    self.slots.insert(slot, id);
                }
                continue;
            };
            match self
                .try_edit(self.chat_id, message_id, doc, edit.actions.clone())
                .await
            {
                Ok(()) => {
                    if edit.closing {
                        self.slots.remove(&slot);
                    }
                }
                // Tried again later, unless a newer edit replaced it.
                Err(Failure::Retry(after)) => {
                    self.edits.entry(slot).or_insert(PendingEdit {
                        due: now + after.unwrap_or(EDIT_INTERVAL),
                        ..edit
                    });
                }
                // This message can no longer be edited (for example after
                // deletion or becoming a subthread parent). The next update
                // starts a fresh progress message instead of freezing here.
                Err(Failure::Refused | Failure::Gone) => {
                    self.slots.remove(&slot);
                    if edit.closing {
                        self.send(doc, None, Notify::Silent).await;
                    } else {
                        self.resend.insert(slot);
                    }
                }
            }
        }
    }

    // ---------------------------------------------------------------
    // Inline output and state
    // ---------------------------------------------------------------

    /// The latest plan card no longer stands for what the agent will do:
    /// its next turn began. Shown superseded unless someone decided it.
    async fn supersede_latest_plan(&mut self) {
        if let Some(card) = self.plan_card.take() {
            self.supersede_plan(card, "No longer current").await;
        }
    }

    /// Edits a plan card to superseded, without its buttons, so approving
    /// an old plan never implements whatever plan the agent holds now. A
    /// card someone is deciding or decided is left as they decide it.
    async fn supersede_plan(&self, (chat, message_id, mut doc): (i64, i64, Doc), note: &str) {
        if !super::blocks::is_pending(&doc) || !self.agent.claim_decision(chat, message_id) {
            return;
        }
        if !super::blocks::resolve(
            &mut doc,
            super::blocks::DecisionState::Superseded,
            None,
            None,
            Some(note),
        ) {
            return;
        }
        if let Err(failure) = self
            .try_edit(
                chat,
                message_id,
                &doc,
                Some(proto::MessageActions::default()),
            )
            .await
        {
            log::warn!(target: "inline::bridge::v2", "chat={chat} superseding a plan failed: {failure:?}");
        }
    }

    async fn send(
        &self,
        doc: &Doc,
        actions: Option<proto::MessageActions>,
        notify: Notify,
    ) -> Option<i64> {
        self.send_in_reply(doc, None, actions, notify).await
    }

    /// Posts an image the agent made as a photo. The item names it, so a
    /// retry or a replay finds the photo already posted.
    async fn send_image(&self, id: &str, path: &std::path::Path) {
        const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
        let bytes = match tokio::fs::read(path).await {
            Ok(bytes) if !bytes.is_empty() && bytes.len() <= MAX_IMAGE_BYTES => bytes,
            Ok(_) => {
                log::warn!(target: "inline::bridge::v2", "chat={} generated image is empty or too large", self.chat_id);
                return;
            }
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={} generated image unreadable: {error}", self.chat_id);
                return;
            }
        };
        let mime = match bytes.as_slice() {
            [0x89, b'P', b'N', b'G', ..] => "image/png",
            [0xFF, 0xD8, 0xFF, ..] => "image/jpeg",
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
            ] => "image/webp",
            [b'G', b'I', b'F', b'8', ..] => "image/gif",
            _ => {
                log::warn!(target: "inline::bridge::v2", "chat={} generated image is not a known image type", self.chat_id);
                return;
            }
        };
        let token = format!(
            "{}:{id}",
            self.native.as_ref().map_or("", |native| native.as_str())
        );
        let external = match inline_client::ExternalId::try_new(
            "agent-bridge",
            format!("v2-image-{}", text_digest(&token)),
        ) {
            Ok(external) => external,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={} image id: {error}", self.chat_id);
                return;
            }
        };
        let request = inline_client::UploadRequest {
            peer: inline_client::PeerRef::Chat {
                chat_id: InlineId::new(self.chat_id),
            },
            // The server stores photos as JPEG or PNG; WebP and GIF go as files.
            kind: if matches!(mime, "image/jpeg" | "image/png") {
                inline_client::MediaKind::Photo
            } else {
                inline_client::MediaKind::Document
            },
            file_name: path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .or_else(|| Some("generated-image.png".to_owned())),
            mime_type: Some(mime.to_owned()),
            size_bytes: Some(bytes.len() as u64),
            caption: None,
            entities: Vec::new(),
            width: None,
            height: None,
            duration_ms: None,
            external_id: Some(external),
            random_id: Some(crate::bridge::helpers::interaction_random_id(
                "v2-image", &token,
            )),
            reply_to_message_id: None,
            details: Default::default(),
        };
        if let Err(error) = self.agent.bot.send_media(request, bytes).await {
            log::warn!(target: "inline::bridge::v2", "chat={} image send failed: {error}", self.chat_id)
        }
    }

    /// A silent message under a caller-chosen random ID (see `output_id`).
    async fn send_silent_as(&self, doc: &Doc, random_id: i64) -> Option<i64> {
        if doc.is_empty() {
            return None;
        }
        match api::send_doc_as(
            &self.agent.bot,
            self.chat_id,
            None,
            doc,
            None,
            Notify::Silent,
            random_id,
        )
        .await
        {
            Ok(id) => Some(id),
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "send failed: {error}");
                None
            }
        }
    }

    async fn send_in_reply(
        &self,
        doc: &Doc,
        reply_to: Option<i64>,
        actions: Option<proto::MessageActions>,
        notify: Notify,
    ) -> Option<i64> {
        if doc.is_empty() {
            return None;
        }
        match api::send_doc(
            &self.agent.bot,
            self.chat_id,
            reply_to,
            doc,
            actions,
            notify,
        )
        .await
        {
            Ok(id) => Some(id),
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "send failed: {error}");
                None
            }
        }
    }

    async fn edit(&self, message_id: i64, doc: &Doc, actions: Option<proto::MessageActions>) {
        self.edit_in(self.chat_id, message_id, doc, actions).await;
    }

    async fn edit_in(
        &self,
        chat_id: i64,
        message_id: i64,
        doc: &Doc,
        actions: Option<proto::MessageActions>,
    ) -> bool {
        self.try_edit(chat_id, message_id, doc, actions)
            .await
            .is_ok()
    }

    async fn try_edit(
        &self,
        chat_id: i64,
        message_id: i64,
        doc: &Doc,
        actions: Option<proto::MessageActions>,
    ) -> Result<(), Failure> {
        match api::edit_doc(&self.agent.bot, chat_id, message_id, doc, actions).await {
            Ok(()) => Ok(()),
            Err(error) => {
                let failure = error.failure();
                if failure == Failure::Refused {
                    log::error!(target: "inline::bridge::v2", "chat={chat_id} message={message_id} edit refused: {error} ({:?})", limits::Size::of(doc));
                    crate::telemetry::report_bridge_output_refused("edit");
                } else {
                    log::warn!(target: "inline::bridge::v2", "edit failed: {error}");
                }
                Err(failure)
            }
        }
    }

    /// Without an alert.
    async fn reply_quietly(&self, message_id: i64, text: &str) {
        let doc = paragraph(text);
        if self
            .send_in_reply(&doc, Some(message_id), None, Notify::Silent)
            .await
            .is_none()
        {
            log::debug!(target: "inline::bridge::v2", "chat={} quiet reply not sent", self.chat_id);
        }
    }

    async fn notice(&self, text: &str) -> Option<i64> {
        self.send(&paragraph(text), None, Notify::Normal).await
    }

    async fn notice_with(&self, text: &str, actions: Option<proto::MessageActions>) -> Option<i64> {
        self.send(&paragraph(text), actions, Notify::Normal).await
    }

    /// Puts the harness's guess at the next message in the composer of whoever
    /// started the turn it follows, as a gray placeholder. Ephemeral and best
    /// effort: a newer turn, or a turn no Inline message started, gets none.
    async fn suggest(&self, turn: Option<&TurnId>, text: &str) {
        let Some((origin_turn, sender, message_id)) = &self.turn_origin else {
            return;
        };
        if self.turn.is_some() || turn.is_some_and(|turn| turn != origin_turn) {
            return;
        }
        let Some(text) = super::suggestion::screen(text) else {
            return;
        };
        if let Err(error) = api::send_compose_suggestion(
            &self.agent.bot,
            self.chat_id,
            sender.0,
            &text,
            Some(*message_id),
        )
        .await
        {
            log::debug!(target: "inline::bridge::v2", "compose suggestion failed: {error}");
        }
    }

    async fn reply(&self, message_id: i64, text: &str) {
        self.reply_in(self.chat_id, message_id, text).await;
    }

    /// Whether the reply is settled: posted, or refused for good.
    async fn reply_in(&self, chat_id: i64, message_id: i64, text: &str) -> bool {
        match api::send_doc(
            &self.agent.bot,
            chat_id,
            Some(message_id).filter(|message| *message > 0),
            &paragraph(text),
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

    /// Records where an input stands; true once it is saved. A failed save
    /// is kept and written again with the next one, and until then the
    /// ledger still holds the earlier state, which a restart reconciles.
    /// Callers about to cause a native effect check the result (spec §4.7).
    fn mark(&self, input: &InputId, state: InputState) -> bool {
        let mut unsaved = self.unsaved.lock().expect("unsaved");
        unsaved.remove(input);
        unsaved.retain(|id, state| self.agent.ledger.set(id.as_str(), *state).is_err());
        match self.agent.ledger.set(input.as_str(), state) {
            Ok(()) => true,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "ledger update failed: {error}");
                unsaved.insert(input.clone(), state);
                false
            }
        }
    }

    /// A runtime update has waited a day on this thread with nothing moving
    /// (a card nobody answers, a turn gone quiet): stop the turn the way
    /// /stop does and say why, so the update can go ahead. A thread too
    /// stuck to do even this is cut off by the update after a short grace.
    /// Returns whether it stopped the turn.
    async fn wrap_up_for_update(&mut self) -> bool {
        if self.stopping || !self.update_busy.wrap_up_requested() {
            return false;
        }
        let Some(session) = self.held_session() else {
            return false;
        };
        let live = session.live_work();
        if live.turn.is_none() {
            // Between turns: a sub-agent or a timer would go on by itself.
            if !(self.sub_agent_works() || self.wakes_itself()) {
                return false;
            }
            let ended = self.stop_behind(&session, live).await;
            let ended = ended.is_ok_and(|ended| ended.work || ended.timer);
            if ended {
                self.stopped_for_update().await;
            }
            return ended;
        }
        let card = self
            .waiting
            .filter(|_| self.card_waiting())
            .map(|(_, card)| card);
        if let Some(error) = self.stop().await {
            log::warn!(target: "inline::bridge::v2", "chat={} cannot stop a stuck turn for an update: {error}", self.chat_id);
            return false;
        }
        self.cut_off = self.stopping;
        let agent = &self.agent.agent_name;
        match card {
            Some(card) if card > 0 => {
                self.reply(
                    card,
                    &format!(
                        "Stopped: {agent} waited over a day for an answer here, and a bridge update was waiting on it. Send a message to pick up where it left off."
                    ),
                )
                .await;
            }
            _ => self.stopped_for_update().await,
        }
        true
    }

    async fn stopped_for_update(&mut self) {
        let agent = &self.agent.agent_name;
        let text = format!(
            "Stopped: a bridge update waited over a day for this thread. Send a message to pick up where {agent} left off."
        );
        self.notice(&text).await;
    }

    /// It answered, and a sub-agent it started goes on. A server it left
    /// running doesn't count: it can run for days.
    fn sub_agent_works(&self) -> bool {
        works_behind(&self.live)
    }

    /// It set itself a timer. A job that repeats can go on for weeks.
    fn wakes_itself(&self) -> bool {
        has_timer(&self.live)
    }

    /// Why this work holds a runtime update, if it does. A turn or card
    /// counts only while its session lives: a request that ended with its
    /// process can never be answered, so it must not hold an update. Nor do
    /// messages that wait without a session: they run after the restart. A
    /// usage limit holds nothing once its turn ended; the notice stays.
    fn update_busy_reason(&self) -> Option<&'static str> {
        let live = self.session.is_some();
        let card = matches!(
            self.waiting,
            Some((
                proto::AgentWaitingReason::Approval | proto::AgentWaitingReason::Question,
                _
            ))
        );
        if live && card {
            Some("waiting on an answer")
        } else if live && self.turn.is_some() {
            Some("running a turn")
        } else if live && self.sub_agent_works() {
            // Nobody would hear that these ended with the bridge.
            Some("running a sub-agent")
        } else if live && self.wakes_itself() {
            Some("waiting for its timer")
        } else if live && !(self.inputs.is_empty() && self.uncertain.is_empty()) {
            Some("delivering a message")
        } else if !self.outbox.is_empty() || !self.edits.is_empty() {
            Some("posting to Inline")
        } else if !self
            .unsaved
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
        {
            Some("saving delivery state")
        } else {
            None
        }
    }

    /// A session that ended took its turn and open requests with it. Nothing
    /// waits on them any more, and their cards answer as no longer pending.
    /// Whether it read the messages it had taken shows when it opens again.
    fn forget_ended_session(&mut self) {
        if self.session.is_some() {
            return;
        }
        for (id, (_, _, message_id)) in &self.inputs {
            if self.held.contains(id) || self.uncertain.contains_key(id) {
                continue;
            }
            if let Ok(Some(record)) = self.agent.ledger.get(id.as_str())
                && record.state == InputState::Sent
            {
                let uncertain = Uncertain {
                    chat_id: record.chat_id,
                    message_id: *message_id,
                    restarted: false,
                };
                self.uncertain.insert(id.clone(), uncertain);
            }
        }
        self.turn = None;
        self.turn_started = None;
        self.stopping = false;
        self.cards.clear();
        self.card_by_interaction.clear();
        // Both outlast what refused the turn.
        use proto::AgentWaitingReason::{Limit, Setup};
        if !matches!(self.waiting, Some((Limit | Setup, _))) {
            self.waiting = None;
        }
    }

    fn publish_phase(&self) {
        self.update_busy.set_reason(self.update_busy_reason());
        // A stopped turn is over before all it wrote was shown.
        let stopped = self.stopping
            && self
                .session
                .as_ref()
                .is_some_and(|session| session.live_work().turn.is_none());
        let phase = if self.turn.is_some() && !stopped {
            WorkPhase::Running
        } else if self.native.is_some() || self.session.is_some() {
            WorkPhase::Idle
        } else {
            WorkPhase::None
        };
        self.phase.send_if_modified(|current| {
            let changed = *current != phase;
            *current = phase;
            changed
        });
        self.turn_over.store(false, Ordering::Release);
    }

    /// Shows "working" where typing shows while a turn runs, and clears it
    /// when the turn ends or waits on someone. Best effort, like typing.
    async fn sync_working(&mut self) {
        let working = self.turn.is_some() && self.waiting.is_none() && !self.stopping;
        let now = tokio::time::Instant::now();
        let send = match (working, self.working_due) {
            (true, Some(due)) if due > now => return,
            (true, _) => {
                self.working_due = Some(now + WORKING_HEARTBEAT);
                true
            }
            (false, Some(_)) => {
                self.working_due = None;
                false
            }
            (false, None) => return,
        };
        let _ = tokio::time::timeout(
            WORKING_SEND_TIMEOUT,
            api::send_working(&self.agent.bot, self.chat_id, send),
        )
        .await;
    }

    /// Reports the run state to Inline when it changes (spec §7).
    async fn report(&mut self) {
        self.publish_phase();
        self.show_task_state();
        let Some(agent_session_id) =
            Some(self.agent_session_id.load(Ordering::Acquire)).filter(|id| *id > 0)
        else {
            return;
        };
        let mut state = proto::AgentSessionState {
            // Inline drops a report that isn't newer than the one before, and
            // two can fall into one millisecond.
            revision: revision(self.started_ms).max(self.reported_at + 1),
            ..Default::default()
        };
        let run_state = match self.hold.state() {
            HoldState::HeldElsewhere { .. } => proto::AgentRunState::HeldElsewhere,
            // The idle rule closes silently: only one asked for shows.
            HoldState::Closing {
                cause: ReleaseCause::Asked,
                ..
            } => proto::AgentRunState::Releasing,
            _ if self.stopping => proto::AgentRunState::Stopping,
            _ if self.waiting.is_some() => {
                let (reason, card) = self.waiting.expect("waiting");
                state.waiting_reason = reason as i32;
                if card > 0 {
                    state.attention = Some(proto::AgentAttention {
                        kind: match reason {
                            proto::AgentWaitingReason::Question => {
                                proto::AgentAttentionKind::Question
                            }
                            proto::AgentWaitingReason::Limit => proto::AgentAttentionKind::Limit,
                            proto::AgentWaitingReason::Setup => proto::AgentAttentionKind::Setup,
                            _ => proto::AgentAttentionKind::Approval,
                        } as i32,
                        user_ids: vec![self.agent.owner_user_id],
                        message_id: Some(card),
                        text: None,
                    });
                }
                proto::AgentRunState::Waiting
            }
            _ if self.turn.is_some() => {
                state.started_at = self.turn_started;
                proto::AgentRunState::Working
            }
            _ => proto::AgentRunState::Idle,
        };
        state.run_state = run_state as i32;
        // What waits here counts as a queue too.
        state.queued_count = (self.live.queued.len() + self.held.len()) as u32;
        let key = proto::AgentSessionState {
            revision: 0,
            updated_at: 0,
            ..state.clone()
        };
        if self.reported.as_ref() == Some(&key) {
            return;
        }
        self.reported = Some(key);
        self.reported_at = state.revision;
        if let Err(error) =
            api::update_session_state(&self.agent.bot, agent_session_id, state).await
        {
            log::warn!(target: "inline::bridge::v2", "run state report failed: {error}");
            self.reported = None;
        }
    }
}

/// What the parent's status card says after a move.
#[derive(Clone, Debug)]
struct ParentCard {
    title: String,
    summary: Option<String>,
    agent_session_id: i64,
}

fn parent_card_text(
    agent_name: &str,
    card: &ParentCard,
    subthread: i64,
    status: Option<&str>,
) -> String {
    let title: String = card
        .title
        .chars()
        .filter(|character| !matches!(character, '[' | ']'))
        .collect();
    let mut text = format!("{agent_name} continues in [{title}](inline://chat?id={subthread}).");
    if let Some(summary) = card
        .summary
        .as_deref()
        .filter(|summary| !summary.is_empty())
    {
        text.push_str("\n\n");
        text.push_str(summary);
    }
    if let Some(status) = status {
        text.push_str("\n\nStatus: ");
        text.push_str(status);
    }
    text
}

enum OpenFailure {
    HeldElsewhere(HeldBy),
    Other(String),
}

impl std::fmt::Display for OpenFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HeldElsewhere(by) => write!(formatter, "it is open in {}", held_label(by)),
            Self::Other(message) => formatter.write_str(message),
        }
    }
}

const NOT_FOUND: &str = "the native session was not found";
const NO_COPY: &str = "that conversation can't be copied";

/// A thread's title as a harness takes it.
fn session_title(title: &str) -> String {
    title.chars().take(MAX_SESSION_TITLE_CHARS).collect()
}

/// Goes with what a thread said before, to a session that wasn't there for it.
const READ_AGAIN: &str = "Your earlier session in this thread is gone, so you don't remember it. The conversation shows what was said here before, with your own messages marked \"you\". Go on from there.";
const MODELS_WAIT: Duration = Duration::from_secs(15);
/// The same where the running model answers until the list is there.
const BACK_WAIT: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 3_000 });
type ModelListing = inline_agent_bridge::DriverResult<Vec<inline_agent_bridge::DriverModelOption>>;

async fn next_envelope(events: &mut Option<std::sync::Mutex<EventStream>>) -> Option<Envelope> {
    match events {
        Some(stream) => {
            stream
                .get_mut()
                .expect("event stream poisoned")
                .next()
                .await
        }
        None => std::future::pending().await,
    }
}

async fn sleep_until(due: Option<tokio::time::Instant>) {
    match due {
        Some(due) => tokio::time::sleep_until(due).await,
        None => std::future::pending().await,
    }
}

/// Puts what the agent is to know first before what comes with an input.
fn put_in_front(first: TurnContext, context: &mut Option<TurnContext>) {
    let Some(context) = context else {
        *context = Some(first);
        return;
    };
    for (kept, first) in [
        (&mut context.instructions, first.instructions),
        (&mut context.conversation, first.conversation),
    ] {
        if kept.is_empty() {
            *kept = first;
        } else if !first.is_empty() && !kept.contains(&first) {
            kept.insert_str(0, "\n\n");
            kept.insert_str(0, &first);
        }
    }
}

fn live_turn(session: &Arc<dyn Session>) -> Option<TurnId> {
    session.live_work().turn
}

/// Ends the open requests, the turn and the background work of a session that
/// is handed back. A turn that goes on is an error: Codex would never close
/// the session.
async fn end_work(session: &Arc<dyn Session>, by: UserId) -> Result<(), OpError> {
    let live = session.live_work();
    for interaction in live.interactions {
        let response = InteractionResponse::Cancel;
        let _ = session
            .control(Op::Answer {
                interaction,
                response,
                by,
            })
            .await;
    }
    if live.turn.is_some() {
        // Codex and ACP agents refuse the interrupt that also cancels a queue.
        let cancel_queued = session
            .availability()
            .op(OpKind::InterruptCancelQueued)
            .is_supported();
        let stopped = session.control(Op::Interrupt { cancel_queued }).await;
        // One that ended by itself just now is refused too.
        if stopped.is_err() && session.live_work().turn.is_some() {
            return stopped.map(|_| ());
        }
    }
    if !live.children.is_empty() {
        let _ = stop_background(session, &live.children).await;
    }
    Ok(())
}

/// What Stop found beside a turn.
#[derive(Default)]
struct Behind {
    /// Background work ended.
    work: bool,
    /// The agent's own timer is off.
    timer: bool,
    /// What it still wakes up for.
    still: Vec<String>,
}

/// Ends background work that outlived its turn. OpenCode's own stop ends
/// its jobs, shells and sub-agents in order; elsewhere each child is
/// stopped by itself, as an interrupt there needs a running turn.
async fn stop_background(
    session: &Arc<dyn Session>,
    children: &[inline_agent_bridge::harness::ChildRef],
) -> Result<(), OpError> {
    if session.key().provider.as_str() == "opencode" {
        return session
            .control(Op::Interrupt {
                cancel_queued: false,
            })
            .await
            .map(|_| ());
    }
    if !session.availability().op(OpKind::StopChild).is_supported() {
        return Err(OpError::Unavailable(
            inline_agent_bridge::harness::Availability::unavailable(
                "this agent cannot stop its background work",
            ),
        ));
    }
    // Together, under one limit: an agent that stopped answering would
    // otherwise hold Stop for a minute per task.
    let stops = futures_util::future::join_all(children.iter().map(|child| {
        session.control(Op::StopChild {
            child: child.clone(),
        })
    }));
    match tokio::time::timeout(END_WORK_WITHIN, stops).await {
        Ok(stopped) => stopped
            .into_iter()
            .find_map(Result::err)
            .map_or(Ok(()), Err),
        Err(_) => Err(OpError::Unknown(
            "it did not confirm that its background work stopped".to_owned(),
        )),
    }
}

/// What OpenCode took back. It compares the folder before and after, so
/// the files are named: someone else may have changed one meanwhile.
fn undid(undone: &inline_agent_bridge::harness::OpOutcome) -> String {
    let inline_agent_bridge::harness::OpOutcome::Accepted { native } = undone else {
        return "Undid the last message and its answer.".to_owned();
    };
    let files = native.get("files").and_then(serde_json::Value::as_array);
    let names: Vec<&str> = files
        .into_iter()
        .flatten()
        .filter_map(|file| file.get("file")?.as_str())
        .collect();
    let named = match names.as_slice() {
        [] => return "Undid the last message and its answer. No files had changed.".to_owned(),
        [one] => (*one).to_owned(),
        [first, second] => format!("{first} and {second}"),
        [first, second, more @ ..] => format!("{first}, {second} and {} more", more.len()),
    };
    format!("Undid the last message, its answer and the changes in {named}.")
}

#[cfg(test)]
#[test]
fn an_undo_names_the_files_it_put_back() {
    let files = ["a.ts", "b.ts", "c.ts", "d.ts"].map(|file| serde_json::json!({ "file": file }));
    for (count, says) in [
        (
            0,
            "Undid the last message and its answer. No files had changed.",
        ),
        (
            1,
            "Undid the last message, its answer and the changes in a.ts.",
        ),
        (
            2,
            "Undid the last message, its answer and the changes in a.ts and b.ts.",
        ),
        (
            4,
            "Undid the last message, its answer and the changes in a.ts, b.ts and 2 more.",
        ),
    ] {
        let native = serde_json::json!({ "files": files[..count] });
        let undone = inline_agent_bridge::harness::OpOutcome::Accepted { native };
        assert_eq!(undid(&undone), says);
    }
}

fn works_behind(live: &LiveWork) -> bool {
    let mut children = live.children.iter();
    children.any(|child| child.kind == ChildKind::Subagent)
}

fn has_timer(live: &LiveWork) -> bool {
    let timer = |it: &String| it == "scheduled wakeup";
    live.wakeups.iter().any(timer)
}

/// Whether this delivery goes out while a turn runs. A direct message joins
/// the turn as a steer, where the harness can; `/queue` never does.
fn takes_mid_turn(session: &Arc<dyn Session>, delivery: &Delivery) -> bool {
    match delivery {
        Delivery::Passive => true,
        Delivery::Queue => false,
        Delivery::Turn | Delivery::Steer { .. } => session
            .availability()
            .delivery(DeliveryKind::SteerNext)
            .is_supported(),
    }
}

/// The gate's JSON answer; anything unreadable is quiet.
fn parse_verdict(text: &str) -> Result<SpeakVerdict, SpeakGateError> {
    let start = text
        .find('{')
        .ok_or_else(|| SpeakGateError::Failed("no JSON".to_owned()))?;
    let end = text
        .rfind('}')
        .ok_or_else(|| SpeakGateError::Failed("no JSON".to_owned()))?;
    let value: serde_json::Value = serde_json::from_str(&text[start..=end])
        .map_err(|error| SpeakGateError::Failed(error.to_string()))?;
    Ok(SpeakVerdict {
        speak: value["speak"].as_bool().unwrap_or(false),
        why: value["why"].as_str().unwrap_or_default().to_owned(),
        confidence: value["confidence"].as_f64().unwrap_or(0.0) as f32,
    })
}

fn event_kind(event: &Event) -> &'static str {
    match event {
        Event::State { .. } => "state",
        Event::Turn { .. } => "turn",
        Event::Item(_) => "item",
        Event::Interaction(_) => "interaction",
        Event::InteractionClosed { .. } => "interaction_closed",
        Event::Input { .. } => "input",
        Event::Queue { .. } => "queue",
        Event::Settings { .. } => "settings",
        Event::Usage { .. } => "usage",
        Event::Child { .. } => "child",
        Event::Renamed { .. } => "renamed",
        Event::PromptSuggestion { .. } => "prompt_suggestion",
        Event::Notice(_) => "notice",
        Event::Gap { .. } => "gap",
    }
}

fn render_kind(op: &RenderOp) -> &'static str {
    match op {
        RenderOp::Progress { .. } => "progress",
        RenderOp::ProgressGrew { .. } => "progress_grew",
        RenderOp::EndProgress { .. } => "end_progress",
        RenderOp::DeleteProgress { .. } => "delete_progress",
        RenderOp::Image { .. } => "image",
        RenderOp::Update { .. } => "update",
        RenderOp::Final { .. } => "final",
        RenderOp::PlanProposal { .. } => "plan_proposal",
        RenderOp::Card { .. } => "card",
        RenderOp::CardClosed { .. } => "card_closed",
        RenderOp::Notice { .. } => "notice",
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or_default()
}

/// Run-state revisions increase across restarts: wall-clock milliseconds,
/// never behind this actor's start.
fn revision(started_ms: u64) -> i64 {
    now_ms().max(started_ms) as i64
}

/// "Codex reached its usage limit. It can work again in about 2 h 5 min."
fn limit_notice(agent_name: &str, resets_at: Option<i64>, now: i64) -> String {
    let when = match resets_at.map(|at| at - now) {
        Some(left) if left > 0 => {
            let minutes = (left + 59) / 60;
            if minutes >= 60 {
                format!(
                    " It can work again in about {} h {} min.",
                    minutes / 60,
                    minutes % 60
                )
            } else {
                format!(" It can work again in about {minutes} min.")
            }
        }
        Some(_) => " It can work again now.".to_owned(),
        // Not every limit resets by itself: some want a payment.
        None => String::new(),
    };
    format!("{agent_name} reached its usage limit.{when}")
}

/// Markdown cut into parts of at most `max_utf16` units at line ends, closing
/// and reopening a code fence a cut falls inside. A widget is never cut and
/// each part holds at most one, since Inline refuses a message with two.
fn split_markdown(text: &str, max_utf16: usize) -> Vec<String> {
    use inline_agent_bridge::widget::{self, Fence};
    let units = |text: &str| text.encode_utf16().count();
    let mut widgets = widget::spans(text).into_iter().peekable();
    let mut parts = Vec::new();
    let mut part = String::new();
    let mut part_has_widget = false;
    // The open fence and its opening line, to reopen it in the next part.
    let mut fence: Option<(Fence, String)> = None;
    let mut offset = 0;
    while offset < text.len() {
        // A widget outside fences, whole, or else one line.
        let is_widget = widgets.peek().is_some_and(|span| span.start == offset);
        let end = match widgets.peek() {
            Some(span) if is_widget => span.end,
            _ => text[offset..]
                .find('\n')
                .map_or(text.len(), |index| offset + index + 1),
        };
        if is_widget {
            widgets.next();
        }
        let line = &text[offset..end];
        offset = end;
        if !part.is_empty()
            && (units(&part) + units(line) + 4 > max_utf16 || is_widget && part_has_widget)
        {
            if let Some((open, _)) = &fence {
                part.push('\n');
                part.push_str(&open.closer());
            }
            parts.push(std::mem::take(&mut part));
            part_has_widget = false;
            if let Some((_, opening)) = &fence {
                part.push_str(opening);
                part.push('\n');
            }
        }
        if is_widget {
            // Over a part's size it still goes whole: Inline may take it, or
            // its plain fallback shows the title.
            part.push_str(line);
            part_has_widget = true;
            continue;
        }
        // A line longer than a whole part is cut by characters.
        let mut rest = line;
        while units(rest) > max_utf16 {
            let mut count = 0;
            let cut = rest
                .char_indices()
                .find(|(_, character)| {
                    count += character.len_utf16();
                    count > max_utf16
                })
                .map_or(rest.len(), |(index, _)| index);
            parts.push(rest[..cut].to_owned());
            rest = &rest[cut..];
        }
        let content = rest.trim_end_matches(['\n', '\r']);
        fence = match fence {
            Some((open, _)) if open.closed_by(content) => None,
            Some(open) => Some(open),
            None => Fence::opening(content).map(|open| (open, content.to_owned())),
        };
        part.push_str(rest);
    }
    if !part.trim().is_empty() {
        parts.push(part);
    }
    parts
}

/// The plain text of a message Inline refused, within its limits. A widget
/// shows only its title, never its HTML.
fn plain_fallback(doc: &Doc) -> Doc {
    let max = limits::MAX_TEXT_UTF16 * 4 / 5;
    let source = inline_agent_bridge::widget::replace_with_titles(&doc.text);
    let mut text: String = source
        .chars()
        .scan(0, |count, character| {
            *count += character.len_utf16();
            (*count <= max).then_some(character)
        })
        .collect();
    if text.len() < source.len() {
        text.push_str("\n\n(Cut: the rest was longer than Inline allows.)");
    }
    Doc {
        text,
        ..Doc::default()
    }
}

pub(crate) fn paragraph(text: &str) -> Doc {
    let mut builder = DocBuilder::new();
    builder.paragraph(text);
    builder.finish()
}

/// Why "Continue here" did not work.
#[derive(Debug)]
enum TakeOverRefusal {
    /// The app is in the middle of a turn.
    Busy,
    /// Another client holds the session now, one that can't be asked to let go.
    Moved,
    /// Anything else, as a lowercase clause.
    Other(String),
}

/// Where the session is open and how to go on; after a refused "Continue
/// here", why first. The buttons under it offer the rest.
fn held_notice(
    agent: &str,
    product: &str,
    by: &HeldBy,
    refusal: Option<&TakeOverRefusal>,
) -> String {
    if by.surface == HeldSurface::DesktopApp {
        let name = by
            .detail
            .as_deref()
            .filter(|name| !name.trim().is_empty())
            .map(|name| format!(" (“{name}”)"))
            .unwrap_or_default();
        return match refusal {
            Some(TakeOverRefusal::Busy) => format!(
                "{agent} is working on a turn in the {product} app{name}. Continue here once it finishes."
            ),
            Some(TakeOverRefusal::Other(reason)) => {
                format!("{}. Try Continue here again.", sentence_case(reason))
            }
            None | Some(TakeOverRefusal::Moved) => format!(
                "This session is open in the {product} app{name}. Continue here moves it to this thread; the app catches up when you go back to it."
            ),
        };
    }
    let lead = match refusal {
        None => String::new(),
        Some(TakeOverRefusal::Other(reason)) => format!("Couldn't continue here: {reason}. "),
        Some(TakeOverRefusal::Busy | TakeOverRefusal::Moved) => {
            "Couldn't continue here. ".to_owned()
        }
    };
    format!(
        "{lead}{agent} is open in {}. Continue there, or fork the session here.",
        held_label(by)
    )
}

/// "couldn't see…" → "Couldn't see…", for a clause that opens a message.
fn sentence_case(clause: &str) -> String {
    let mut chars = clause.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

fn held_label(by: &HeldBy) -> String {
    use inline_agent_bridge::harness::HeldSurface;
    let surface = match by.surface {
        HeldSurface::Terminal => "a terminal",
        HeldSurface::DesktopApp => "the provider's app",
        HeldSurface::Background => "a background agent",
        HeldSurface::Ide => "an editor",
        _ => "another client",
    };
    match &by.detail {
        Some(detail) if !detail.is_empty() => format!("{surface} ({detail})"),
        _ => surface.to_owned(),
    }
}

pub(crate) fn button_rows(
    buttons: &[(&str, ActionData, ActionStyle)],
) -> Option<proto::MessageActions> {
    let actions = buttons
        .iter()
        .enumerate()
        .filter_map(|(index, (label, data, style))| {
            Some(proto::MessageAction {
                action_id: format!("v2-{index}"),
                text: button_text(label),
                action: Some(proto::message_action::Action::Callback(
                    proto::MessageActionCallback {
                        data: serde_json::to_vec(data).ok()?,
                    },
                )),
                style: action_style(*style) as i32,
                ..Default::default()
            })
        })
        .collect();
    Some(proto::MessageActions {
        rows: vec![proto::MessageActionRow { actions }],
    })
}

/// An id from what the button does, not from its place. In a list whose pages
/// replace each other, a late tap then never gets what took that place.
pub(crate) fn action_id(data: &ActionData) -> String {
    let data = serde_json::to_string(data).unwrap_or_default();
    let id = crate::bridge::helpers::interaction_random_id("v2-action", &data);
    format!("v2-{:x}", id.get())
}

/// Buttons under fixed ids, one per row, for blocks that name them in their
/// `action_ids`.
pub(crate) fn named_buttons(
    buttons: &[(
        &str,
        &str,
        ActionStyle,
        ActionData,
        proto::AgentGrantRequirement,
    )],
) -> Option<proto::MessageActions> {
    let rows: Vec<proto::MessageActionRow> = buttons
        .iter()
        .filter_map(|(id, label, style, data, grant)| {
            Some(proto::MessageActionRow {
                actions: vec![proto::MessageAction {
                    action_id: (*id).to_owned(),
                    text: button_text(label),
                    action: Some(proto::message_action::Action::Callback(
                        proto::MessageActionCallback {
                            data: serde_json::to_vec(data).ok()?,
                        },
                    )),
                    style: action_style(*style) as i32,
                    required_grant: *grant as i32,
                    ..Default::default()
                }],
            })
        })
        .collect();
    (!rows.is_empty()).then_some(proto::MessageActions { rows })
}

/// A Codex plan card's buttons.
fn plan_actions() -> Option<proto::MessageActions> {
    use super::blocks::plan_proposal::{
        APPROVE, APPROVE_LABEL, KEEP_PLANNING, KEEP_PLANNING_LABEL,
    };
    named_buttons(&[
        (
            APPROVE,
            APPROVE_LABEL,
            ActionStyle::Primary,
            ActionData::Plan { approve: true },
            proto::AgentGrantRequirement::Steer,
        ),
        (
            KEEP_PLANNING,
            KEEP_PLANNING_LABEL,
            ActionStyle::Default,
            ActionData::Plan { approve: false },
            proto::AgentGrantRequirement::Steer,
        ),
    ])
}

fn action_style(style: ActionStyle) -> proto::message_action::Style {
    match style {
        ActionStyle::Default => proto::message_action::Style::Default,
        ActionStyle::Primary => proto::message_action::Style::Primary,
        ActionStyle::Destructive => proto::message_action::Style::Destructive,
    }
}

/// Inline's limit on button text, in UTF-16 units (as the server counts:
/// an emoji outside the BMP is two).
const MAX_BUTTON_UTF16: usize = 64;

/// The harness's or agent's label, shortened to fit a button.
pub(crate) fn button_text(label: &str) -> String {
    super::blocks::fit_utf16(label, MAX_BUTTON_UTF16)
}

/// Labels too long for a button, listed in full in the card text.
fn long_labels(actions: &[CardAction]) -> Vec<String> {
    actions
        .iter()
        .filter(|action| action.label.encode_utf16().count() > MAX_BUTTON_UTF16)
        .map(|action| action.label.clone())
        .collect()
}

/// A question's options as buttons, one per row; anyone with access to the
/// agent may answer.
pub(crate) fn pick_actions(
    interaction: &InteractionId,
    form: &QuestionForm,
    field: usize,
) -> Option<proto::MessageActions> {
    let FieldInput::Select { options, .. } = &form.fields.get(field)?.input else {
        return None;
    };
    let rows = options
        .iter()
        .enumerate()
        .filter_map(|(index, option)| {
            let data = serde_json::to_vec(&ActionData::Pick {
                i: interaction.to_string(),
                f: field,
                o: index,
            })
            .ok()?;
            Some(proto::MessageActionRow {
                actions: vec![proto::MessageAction {
                    action_id: format!("v2-q{field}-{index}"),
                    text: button_text(&option.label),
                    action: Some(proto::message_action::Action::Callback(
                        proto::MessageActionCallback { data },
                    )),
                    style: proto::message_action::Style::Default as i32,
                    required_grant: proto::AgentGrantRequirement::Access as i32,
                    ..Default::default()
                }],
            })
        })
        .collect();
    Some(proto::MessageActions { rows })
}

/// A question card's last button: Cancel, so a question is never answered
/// only by `/stop`. Anyone who may answer may cancel.
pub(crate) fn with_dismiss(
    actions: Option<proto::MessageActions>,
    interaction: &InteractionId,
) -> Option<proto::MessageActions> {
    let mut actions = actions.unwrap_or_default();
    let Ok(data) = serde_json::to_vec(&ActionData::Dismiss {
        i: interaction.to_string(),
    }) else {
        return Some(actions);
    };
    let cancel = proto::MessageAction {
        action_id: "v2-qx".to_owned(),
        text: QUESTION_CANCEL.to_owned(),
        action: Some(proto::message_action::Action::Callback(
            proto::MessageActionCallback { data },
        )),
        style: proto::message_action::Style::Default as i32,
        required_grant: proto::AgentGrantRequirement::Access as i32,
        ..Default::default()
    };
    // Inline takes at most eight rows: with eight options, Cancel shares
    // the last one.
    let full = actions.rows.len() >= MAX_ACTION_ROWS;
    match actions.rows.last_mut() {
        Some(last) if full => last.actions.push(cancel),
        _ => actions.rows.push(proto::MessageActionRow {
            actions: vec![cancel],
        }),
    }
    Some(actions)
}

/// Rows of buttons Inline takes on one message
/// (`server/src/modules/message/messageActions.ts` `maxRows`).
const MAX_ACTION_ROWS: usize = 8;

/// The label of a question card's cancel button.
pub(crate) const QUESTION_CANCEL: &str = "Cancel";

/// Approval buttons with the harness's own labels, one per row.
pub(crate) fn card_actions(
    interaction: &InteractionId,
    actions: &[CardAction],
) -> Option<proto::MessageActions> {
    if actions.is_empty() {
        return None;
    }
    let rows = actions
        .iter()
        .enumerate()
        .filter_map(|(index, action)| {
            let does = match &action.opens {
                Some(url) => {
                    let url = url.clone();
                    proto::message_action::Action::OpenUrl(proto::MessageActionOpenUrl { url })
                }
                None => {
                    let data = serde_json::to_vec(&ActionData::Decision {
                        i: interaction.to_string(),
                        d: action.decision.clone(),
                    })
                    .ok()?;
                    proto::message_action::Action::Callback(proto::MessageActionCallback { data })
                }
            };
            Some(proto::MessageActionRow {
                actions: vec![proto::MessageAction {
                    // The approval block names its buttons by these ids.
                    action_id: super::blocks::action_id(index),
                    text: button_text(&action.label),
                    action: Some(does),
                    style: action_style(action.style) as i32,
                    required_grant: proto::AgentGrantRequirement::Approve as i32,
                    ..Default::default()
                }],
            })
        })
        .collect();
    Some(proto::MessageActions { rows })
}

/// Form values back to the harness: option IDs become the option labels.
pub(crate) fn form_answers(form: &QuestionForm, values: &[FormValue]) -> Vec<FieldAnswer> {
    form.fields
        .iter()
        .enumerate()
        .filter_map(|(index, field)| {
            let field_id = super::doc::form_field_id(index);
            let value = values
                .iter()
                .find(|value| value.field_id == field_id)?
                .value
                .as_ref()?;
            let answers = match (value, &field.input) {
                (
                    FormFieldValue::Selection { option_ids, other },
                    FieldInput::Select { options, .. },
                ) => {
                    let mut labels: Vec<String> = option_ids
                        .iter()
                        .filter_map(|id| id.strip_prefix('o')?.parse::<usize>().ok())
                        .filter_map(|index| options.get(index).map(|option| option.label.clone()))
                        .collect();
                    labels.extend(other.clone().filter(|other| !other.trim().is_empty()));
                    labels
                }
                (FormFieldValue::Text(text), _) => vec![text.clone()],
                (FormFieldValue::Toggle(value), _) => vec![value.to_string()],
                (FormFieldValue::Number(value), _) => vec![value.clone()],
                (FormFieldValue::Selection { option_ids, .. }, _) => option_ids.clone(),
            };
            Some(FieldAnswer {
                field: FieldId::new(field.id.as_str()).ok()?,
                values: answers,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_claude_app_holder_offers_continue_here() {
        let app = HeldBy {
            surface: HeldSurface::DesktopApp,
            detail: Some("Session export".into()),
        };
        assert_eq!(
            held_notice("Claude", "Claude", &app, None),
            "This session is open in the Claude app (“Session export”). Continue here moves it to this thread; the app catches up when you go back to it."
        );
        assert_eq!(
            held_notice("Claude", "Claude", &app, Some(&TakeOverRefusal::Busy)),
            "Claude is working on a turn in the Claude app (“Session export”). Continue here once it finishes."
        );
        assert_eq!(
            held_notice(
                "Claude",
                "Claude",
                &app,
                Some(&TakeOverRefusal::Other(
                    "couldn't see which Claude sessions are open (timed out)".into()
                ))
            ),
            "Couldn't see which Claude sessions are open (timed out). Try Continue here again."
        );
        let unnamed = HeldBy {
            surface: HeldSurface::DesktopApp,
            detail: None,
        };
        assert_eq!(
            held_notice("Claude", "Claude", &unnamed, None),
            "This session is open in the Claude app. Continue here moves it to this thread; the app catches up when you go back to it."
        );
        let terminal = HeldBy {
            surface: HeldSurface::Terminal,
            detail: Some("pid 7".into()),
        };
        assert_eq!(
            held_notice("Claude", "Claude", &terminal, None),
            "Claude is open in a terminal (pid 7). Continue there, or fork the session here."
        );
        assert_eq!(
            held_notice("Claude", "Claude", &terminal, Some(&TakeOverRefusal::Moved)),
            "Couldn't continue here. Claude is open in a terminal (pid 7). Continue there, or fork the session here."
        );
    }

    #[test]
    fn continue_here_buttons_round_trip() {
        let data = serde_json::to_vec(&ActionData::TakeOver).unwrap();
        assert_eq!(data, br#"{"t":"to"}"#);
        assert_eq!(
            serde_json::from_slice::<ActionData>(&data).unwrap(),
            ActionData::TakeOver
        );
    }

    #[test]
    fn acp_followups_keep_the_process_warm_until_thirty_idle_minutes() {
        use inline_agent_bridge::harness::LiveWork;
        for vocabulary in [
            Vocabulary::OpenCode,
            Vocabulary::Amp,
            Vocabulary::Antigravity,
            Vocabulary::Pi,
            Vocabulary::Grok,
        ] {
            let mut hold = HoldMachine::new(idle_release_for(vocabulary));
            hold.handle(HoldEvent::AcquireRequested, 0);
            hold.handle(HoldEvent::Acquired, 0);
            // Six turns over several minutes, with the real 15-second idle ticks.
            for turn in 0..6 {
                let started = turn * 60_000;
                hold.handle(
                    HoldEvent::Activity {
                        live: LiveWork {
                            turn: Some(TurnId::new(format!("turn-{turn}")).unwrap()),
                            ..Default::default()
                        },
                    },
                    started,
                );
                hold.handle(
                    HoldEvent::Activity {
                        live: LiveWork::default(),
                    },
                    started + 1_000,
                );
                for tick in [15_000, 30_000, 45_000] {
                    assert!(hold.handle(HoldEvent::Tick, started + tick).is_empty());
                    assert!(matches!(hold.state(), HoldState::Held { .. }));
                }
            }
            let last_activity = 301_000;
            assert!(
                hold.handle(HoldEvent::Tick, last_activity + 1_799_999)
                    .is_empty()
            );
            assert_eq!(
                hold.handle(HoldEvent::Tick, last_activity + 1_800_000),
                [HoldEffect::Close]
            );
            // A failed close has a bounded fallback rather than an endless detach.
            assert_eq!(
                hold.handle(HoldEvent::Tick, last_activity + 1_810_000),
                [HoldEffect::Kill]
            );
            hold.handle(HoldEvent::Detached, last_activity + 1_810_001);
            assert!(matches!(hold.state(), HoldState::Released));
        }
    }

    #[test]
    fn an_answer_over_the_limit_splits_at_lines_and_keeps_code_fences_whole() {
        let mut text = String::from("## Report\n\n```rust\n");
        for line in 0..12_000 {
            text.push_str(&format!("let value_{line} = {line};\n"));
        }
        text.push_str("```\n\nDone.");
        let max = limits::MAX_TEXT_UTF16 * 4 / 5;
        let parts = split_markdown(&text, max);
        assert!(parts.len() > 1);
        for part in &parts {
            assert!(part.encode_utf16().count() <= max + 8, "{}", part.len());
            assert_eq!(
                part.matches("```").count() % 2,
                0,
                "every part closes its fences"
            );
        }
        assert!(parts[0].starts_with("## Report"));
        assert!(parts.last().expect("last").trim_end().ends_with("Done."));
        assert!(
            parts[1].starts_with("```rust\n"),
            "the next part reopens the fence"
        );
    }

    #[test]
    fn a_split_never_cuts_a_widget_and_gives_each_part_one() {
        let widget = |title: &str| {
            format!(
                "<iframe title=\"{title}\" height=\"300\">\n{}</iframe>\n",
                "<div>row</div>\n".repeat(300)
            )
        };
        let text = format!(
            "{}\n{}\nBetween.\n\n{}\n```\n<iframe title=\"code\">\n```\nDone.",
            "Intro line.\n".repeat(200),
            widget("One"),
            widget("Two")
        );
        // Small parts, so a cut would land inside the first widget.
        let parts = split_markdown(&text, 4_000);
        assert_eq!(parts.concat(), text);
        for part in &parts {
            let spans = inline_agent_bridge::widget::spans(part);
            assert!(spans.len() <= 1, "{part}");
            assert!(spans.iter().all(|span| span.closed));
        }
        let with_widget = |title: &str| {
            parts
                .iter()
                .filter(|part| part.contains(&format!("title=\"{title}\"")))
                .count()
        };
        assert_eq!((with_widget("One"), with_widget("Two")), (1, 1));
        // Two widgets in a short answer still go out as two messages.
        let short = format!("A\n\n{}\nB\n\n{}\nC", widget("One"), widget("Two"));
        let parts = split_markdown(&short, 80_000);
        assert_eq!(parts.len(), 2);
        assert!(parts[1].starts_with("<iframe title=\"Two\""));
    }

    #[test]
    fn a_tilde_fence_cut_reopens_and_closes_with_its_own_marker() {
        let mut text = String::from("~~~~text\n");
        for line in 0..500 {
            text.push_str(&format!("line {line}\n"));
        }
        text.push_str("~~~~\n");
        let parts = split_markdown(&text, 2_000);
        assert!(parts.len() > 1);
        assert!(parts[0].trim_end().ends_with("~~~~"));
        assert!(parts[1].starts_with("~~~~text\n"));
    }

    #[test]
    fn the_plain_fallback_shows_a_widget_by_its_title() {
        let doc = Doc::markdown(
            "Summary\n\n<iframe title=\"Q3 revenue\" height=\"420\">\n<div>chart</div>\n</iframe>\n\nAfter.",
        );
        let plain = plain_fallback(&doc);
        assert_eq!(plain.text, "Summary\n\n[Widget: Q3 revenue]\n\nAfter.");
    }

    #[test]
    fn one_line_longer_than_a_part_is_cut_by_characters() {
        let text = "é".repeat(250_000);
        let parts = split_markdown(&text, 80_000);
        assert_eq!(parts.concat(), text);
        assert!(
            parts
                .iter()
                .all(|part| part.encode_utf16().count() <= 80_000)
        );
    }

    #[test]
    fn the_plain_fallback_fits_and_says_it_was_cut() {
        let doc = Doc::markdown(&"word ".repeat(40_000));
        let plain = plain_fallback(&doc);
        assert!(!plain.markdown && plain.blocks.is_empty());
        assert!(limits::Size::of(&plain).fits());
        assert!(plain.text.ends_with("longer than Inline allows.)"));
        let short = plain_fallback(&Doc::markdown("**hi**"));
        assert_eq!(short.text, "**hi**");
    }
    use inline_agent_bridge::harness::{FieldOption, FormField};

    #[test]
    fn form_answers_map_options_to_labels() {
        let form = QuestionForm {
            title: None,
            fields: vec![FormField {
                // Claude names a question by its text.
                id: FieldId::new("Which one fits?").unwrap(),
                header: None,
                prompt: "Which?".into(),
                input: FieldInput::Select {
                    options: vec![
                        FieldOption {
                            label: "Red".into(),
                            description: None,
                            preview: None,
                        },
                        FieldOption {
                            label: "Blue".into(),
                            description: None,
                            preview: None,
                        },
                    ],
                    multiple: true,
                    allow_other: true,
                },
                required: true,
            }],
            asynchronous: false,
            auto_resolution_ms: None,
        };
        let answers = form_answers(
            &form,
            &[FormValue {
                field_id: "f0".into(),
                value: Some(FormFieldValue::Selection {
                    option_ids: vec!["o1".into()],
                    other: Some("Green".into()),
                }),
            }],
        );
        assert_eq!(answers.len(), 1);
        assert_eq!(answers[0].field.as_str(), "Which one fits?");
        assert_eq!(
            answers[0].values,
            vec!["Blue".to_owned(), "Green".to_owned()]
        );
    }

    #[test]
    fn button_text_fits_inlines_utf16_limit() {
        // 40 emoji: 40 characters, 80 UTF-16 units.
        let label = "🚀".repeat(40);
        let text = button_text(&label);
        assert!(text.encode_utf16().count() <= MAX_BUTTON_UTF16, "{text}");
        assert!(text.ends_with('…'));
        let action = CardAction {
            decision: "d".into(),
            label: label.clone(),
            style: ActionStyle::Default,
            opens: None,
        };
        assert_eq!(long_labels(&[action]), [label]);
        assert_eq!(button_text("Approve"), "Approve");
        let buttons = named_buttons(&[(
            "next-0",
            &"🚀".repeat(64),
            ActionStyle::Primary,
            ActionData::NextStep {
                l: "🚀".repeat(64)
            },
            proto::AgentGrantRequirement::Access,
        )])
        .expect("buttons");
        assert!(buttons.rows[0].actions[0].text.encode_utf16().count() <= MAX_BUTTON_UTF16);
    }

    #[test]
    fn an_eight_option_question_keeps_cancel_within_inlines_eight_rows() {
        use inline_agent_bridge::harness::{FieldOption, FormField};
        let interaction = InteractionId::new("q-8").unwrap();
        let form = QuestionForm {
            title: None,
            fields: vec![FormField {
                id: FieldId::new("pick").unwrap(),
                header: None,
                prompt: "Pick one".to_owned(),
                input: FieldInput::Select {
                    options: (0..8)
                        .map(|index| FieldOption {
                            label: format!("option {index}"),
                            description: None,
                            preview: None,
                        })
                        .collect(),
                    multiple: false,
                    allow_other: false,
                },
                required: true,
            }],
            asynchronous: false,
            auto_resolution_ms: None,
        };
        assert!(render::pickable(&form));
        let actions = with_dismiss(pick_actions(&interaction, &form, 0), &interaction).unwrap();
        assert_eq!(actions.rows.len(), MAX_ACTION_ROWS);
        let last: Vec<&str> = actions.rows[7]
            .actions
            .iter()
            .map(|action| action.text.as_str())
            .collect();
        assert_eq!(last, ["option 7", QUESTION_CANCEL]);
        // Fewer options: Cancel has a row of its own.
        let mut short = form.clone();
        if let FieldInput::Select { options, .. } = &mut short.fields[0].input {
            options.truncate(3);
        }
        let actions = with_dismiss(pick_actions(&interaction, &short, 0), &interaction).unwrap();
        assert_eq!(actions.rows.len(), 4);
    }

    #[test]
    fn approval_buttons_carry_the_decision_and_require_approve() {
        let interaction = InteractionId::new("req-1").unwrap();
        let actions = card_actions(
            &interaction,
            &[CardAction {
                decision: "accept".into(),
                label: "Yes".into(),
                style: ActionStyle::Primary,
                opens: None,
            }],
        )
        .unwrap();
        let action = &actions.rows[0].actions[0];
        assert_eq!(action.text, "Yes");
        assert_eq!(
            action.required_grant,
            proto::AgentGrantRequirement::Approve as i32
        );
        let Some(proto::message_action::Action::Callback(callback)) = &action.action else {
            panic!("callback");
        };
        let data: ActionData = serde_json::from_slice(&callback.data).unwrap();
        assert_eq!(
            data,
            ActionData::Decision {
                i: "req-1".into(),
                d: "accept".into()
            }
        );
    }

    #[test]
    fn a_limit_notice_says_when_the_agent_can_work_again() {
        assert_eq!(
            limit_notice("Codex", Some(1_000 + 7_500), 1_000),
            "Codex reached its usage limit. It can work again in about 2 h 5 min."
        );
        assert_eq!(
            limit_notice("Claude", Some(1_030), 1_000),
            "Claude reached its usage limit. It can work again in about 1 min."
        );
        assert_eq!(
            limit_notice("Codex", None, 1_000),
            "Codex reached its usage limit."
        );
    }
}

#[cfg(test)]
pub(crate) mod recovery_tests {
    use super::*;
    /// A sub-agent's request outlives the turn: the card says how that ended,
    /// then that the task waits. The next direction runs all the same.
    pub(crate) fn what_still_waits_is_told_after_the_end(agent: Arc<Agent>) {
        let mut work = actor(agent);
        work.chat_id = 10;
        work.waiting = Some((proto::AgentWaitingReason::Approval, 5));
        for turn in ["turn-1", "turn-2"] {
            let turn = TurnId::new(turn).unwrap();
            work.directed(&turn);
            work.turn = Some(turn.clone());
            work.show_task_state();
            work.turn = None;
            work.turn_ended = Some((turn, inline_agent_bridge::TurnOutcome::Completed, true));
            work.report_to_lead();
            work.show_task_state();
        }
    }

    /// The next turn begins before the stop of the last one is told: known as
    /// the lead's from its start, or only once it runs, as with what waited in
    /// Codex.
    pub(crate) async fn the_turn_after_a_stop_is_shown(agent: Arc<Agent>, direction: InputId) {
        let mut work = actor(agent);
        work.event(HoldEvent::AcquireRequested).await;
        work.chat_id = 10;
        for (stopped, next, known) in [("turn-1", "turn-2", true), ("turn-2", "turn-3", false)] {
            let [stopped, next] = [stopped, next].map(|turn| TurnId::new(turn).unwrap());
            work.directed(&stopped);
            work.turn = Some(stopped.clone());
            work.show_task_state();
            if known {
                work.directed(&next);
            }
            let outcome = inline_agent_bridge::TurnOutcome::Interrupted;
            work.turn_ended = Some((stopped, outcome, true));
            let phase = TurnPhase::Started { inputs: Vec::new() };
            let turn = next.clone();
            work.envelope(envelope(&work, 100, Event::Turn { turn, phase }))
                .await;
            let read = Event::Input {
                id: direction.clone(),
                fact: InputFact::Consumed { turn: next },
            };
            work.envelope(envelope(&work, 101, read)).await;
        }
        // A server it left running ends, and no turn: none is the lead's stop.
        work.turn = None;
        assert_eq!(work.control(Control::StopTask, 1).await, None);
        assert!(!work.lead_stops);
    }

    pub(crate) async fn acp_migration_preserves_unavailable_session(agent: Arc<Agent>) {
        let mut work = actor(agent);
        work.native_from_v1 = true;
        let native = work.native.clone().unwrap();
        assert!(
            work.open(OpenMode::Resume {
                session: native.clone()
            })
            .await
            .is_err()
        );
        assert_eq!(work.native, Some(native));
        assert!(work.native_from_v1);
        assert!(work.session.is_none());
    }

    fn actor(agent: Arc<Agent>) -> Actor {
        let chat_id = 9;
        let known = Known {
            agent_session_id: Some(1),
            native: Some(ProviderSessionId::new("fault-session").unwrap()),
            from_v1: false,
            fork_from: None,
            fork_at: None,
        };
        let output_mode = OutputMode::Detailed;
        let thread_settings = SettingsChange::default();
        let (tx, _rx) = mpsc::channel(64);
        let commands = CommandSender(tx).downgrade();
        let (phase_tx, _phase) = watch::channel(WorkPhase::Idle);
        let agent_session_id = Arc::new(AtomicI64::new(1));
        let outbox = agent
            .ledger
            .outputs(chat_id)
            .unwrap_or_else(|error| {
                log::error!(target: "inline::bridge::v2", "cannot restore output queue: {error}");
                Vec::new()
            })
            .into_iter()
            .filter_map(|payload| match serde_json::from_str(&payload) {
                Ok(outgoing) => Some(outgoing),
                Err(error) => {
                    log::error!(target: "inline::bridge::v2", "invalid retained output: {error}");
                    None
                }
            })
            .collect();
        Actor {
            hold: HoldMachine::new(agent.idle_release()),
            renderer: Renderer::new(output_mode, agent.vocabulary, agent.agent_name.clone()),
            agent,
            chat_id,
            commands,
            publication: Publication::new(ChatId(chat_id)),
            parent_card: None,
            parent_card_text: None,
            agent_session_id: agent_session_id.clone(),
            folder_question: None,
            moved: false,
            native: known.native,
            catalog_session: Arc::new(std::sync::Mutex::new(None)),
            last_turn: Arc::new(std::sync::Mutex::new(None)),
            turn_over: Arc::new(AtomicBool::new(false)),
            native_from_v1: known.from_v1,
            fork_from: known.fork_from.clone(),
            fork_at: known.fork_at.clone(),
            session: None,
            events: None,
            inputs: HashMap::new(),
            held: VecDeque::new(),
            stopping: false,
            turn: None,
            turn_started: None,
            waiting: None,
            waiting_lines: WaitingLines::default(),
            send_now: HashSet::new(),
            went_on_by_itself: HashSet::new(),
            turn_asked: false,
            signed_out: None,
            turn_sender: None,
            turn_stopped: false,
            opens_anew: false,
            refused_before: None,
            live: Default::default(),
            cards: HashMap::new(),
            card_by_interaction: HashMap::new(),
            release_notice: None,
            held_by: None,
            take_over_refusal: None,
            slots: HashMap::new(),
            edits: HashMap::new(),
            resend: HashSet::new(),
            reported: None,
            reported_at: 0,
            working_due: None,
            starting: false,
            phase: phase_tx,
            // Its own activity: a test must never drain the process's.
            update_busy: crate::bridge::update_activity::Activity::new()
                .labeled_key(format!("chat {chat_id}")),
            started_ms: now_ms(),
            passive: PassiveBatch::new(chat_id),
            refused_in: None,
            carried: None,
            takes_place_of: None,
            title: None,
            rename_pending: false,
            start_unseen: false,
            settings_pending: !thread_settings.is_empty(),
            permission_pending: false,
            plan_pending: false,
            settings_told: false,
            settings: thread_settings,
            consider: ConsiderQueue::default(),
            consider_lines: HashMap::new(),
            answer_replies: HashMap::new(),
            answer_to: None,
            asked_by_agent: false,
            unsaved: std::sync::Mutex::new(HashMap::new()),
            uncertain: HashMap::new(),
            outbox,
            rendering_turn: None,
            turn_origin: None,
            untold_guide: None,
            lead_reports: Vec::new(),
            tasks_over: false,
            cut_off: false,
            turn_ended: None,
            task_state: TaskState::Idle,
            lead_stops: false,
            final_text: None,
            taken_reports: HashSet::new(),
            lead_inputs: HashSet::new(),
            directed_turns: HashSet::new(),
            plan_card: None,
            outbox_due: None,
            outbox_attempt: 0,
            replaced: Vec::new(),
            reopened_for: None,
        }
    }

    /// The scripted session, seen from the work.
    pub(crate) struct CardHarness {
        /// Inputs the session took, in order.
        pub(crate) sent: Box<dyn Fn() -> Vec<Input>>,
        /// Sets the interactions the session waits on.
        pub(crate) open: Box<dyn Fn(Vec<InteractionId>)>,
        /// Ends the running turn without an event, as a crash does.
        pub(crate) end_turn: Box<dyn Fn()>,
        /// Stops that reached the session: `interrupt` or a stopped child.
        pub(crate) stops: Box<dyn Fn() -> Vec<String>>,
        /// The next answer comes back as this input, as Codex's asynchronous
        /// questions do.
        pub(crate) follow_up: Box<dyn Fn(&str)>,
    }

    fn card_input(agent: &Agent, message: i64) -> Command {
        let id = format!("card-input-{message}");
        agent.ledger.begin(&id, 9, message, 1).unwrap();
        let input = InputId::new(id).unwrap();
        Command::Input {
            input: Box::new(Input {
                id: input.clone(),
                content: inline_agent_bridge::harness::InputContent::text("typed meanwhile"),
                origin: Origin::Owner { user: UserId(1) },
                delivery: Delivery::Turn,
            }),
            pending: PendingInput {
                id: input,
                sender: UserId(1),
                required: Operation::StartWork,
            },
            message_id: message,
            answer_reply: false,
            reply_to: None,
        }
    }

    fn sent_ids(harness: &CardHarness) -> Vec<String> {
        (harness.sent)()
            .iter()
            .map(|input| input.id.to_string())
            .collect()
    }

    fn input_state(agent: &Agent, id: &str) -> Option<InputState> {
        agent.ledger.get(id).unwrap().map(|record| record.state)
    }

    fn envelope(work: &Actor, seq: u64, event: Event) -> inline_agent_bridge::harness::Envelope {
        inline_agent_bridge::harness::Envelope {
            session: work.session.as_ref().expect("held").key().clone(),
            seq,
            checkpoint: None,
            at_ms: now_ms(),
            event,
        }
    }

    /// Puts up an approval card as if Inline took it: rendered, posted as
    /// `message_id`, and pending in the session.
    fn open_card(
        work: &mut Actor,
        harness: &CardHarness,
        id: &str,
        message_id: i64,
    ) -> InteractionId {
        use inline_agent_bridge::harness::{
            ApprovalSubject, Decision, DecisionId, DecisionKind, Interaction, InteractionKind,
        };
        let interaction = InteractionId::new(id).unwrap();
        let event = Event::Interaction(Interaction {
            id: interaction.clone(),
            turn: None,
            item: None,
            parent: None,
            kind: InteractionKind::Approval {
                subject: ApprovalSubject::Command {
                    command: "rm -rf build".to_owned(),
                    cwd: None,
                    reason: None,
                    network_host: None,
                    permissions: None,
                },
                decisions: vec![Decision {
                    id: DecisionId::new("deny").unwrap(),
                    label: "No, and tell Claude what to do differently".to_owned(),
                    kind: DecisionKind::Decline,
                    description: None,
                    accepts_message: true,
                    native: serde_json::Value::Null,
                }],
            },
            native: serde_json::Value::Null,
        });
        let applied = envelope(work, message_id as u64, event);
        work.renderer.apply(&applied);
        work.card_by_interaction
            .insert(interaction.clone(), message_id);
        work.cards.insert(
            message_id,
            Card {
                chat: 9,
                interaction: interaction.clone(),
                approval: true,
                form: None,
                answered: Vec::new(),
                refused: 0,
                reopens: None,
            },
        );
        work.waiting = Some((proto::AgentWaitingReason::Approval, message_id));
        let mut open = work.session.as_ref().unwrap().live_work().interactions;
        open.push(interaction.clone());
        (harness.open)(open);
        interaction
    }

    /// A message typed while an approval card waits steers the running turn
    /// at once, and the card stays open for its answer.
    pub(crate) async fn input_goes_past_an_open_card(agent: Arc<Agent>, harness: CardHarness) {
        let mut work = actor(agent.clone());
        work.command(card_input(&agent, 60)).await;
        let card = open_card(&mut work, &harness, "approval-1", 70);

        work.command(card_input(&agent, 61)).await;
        assert_eq!(sent_ids(&harness), ["card-input-60", "card-input-61"]);
        assert!(
            matches!((harness.sent)()[1].delivery, Delivery::Steer { .. }),
            "into the running turn"
        );
        assert_eq!(
            input_state(&agent, "card-input-61"),
            Some(InputState::Sent),
            "not read before the card is answered"
        );
        assert!(work.card_waiting(), "the card still waits");
        assert_eq!(work.cards[&70].interaction, card);
    }

    /// The answer to one of Codex's asynchronous questions is input too: when
    /// its turn is cut off before Codex reads it, it runs next.
    pub(crate) async fn an_answer_dropped_unread_runs_next(
        agent: Arc<Agent>,
        harness: CardHarness,
    ) {
        let mut work = actor(agent.clone());
        work.command(card_input(&agent, 60)).await;
        let question = open_card(&mut work, &harness, "question-1", 70);
        (harness.follow_up)("Blue");
        let tap = ActionData::Decision {
            i: question.as_str().to_owned(),
            d: "deny".to_owned(),
        };
        assert_eq!(work.action(70, 1, tap).await, None);
        let answer = (harness.sent)()[1].clone();
        assert_eq!(answer.content.text, "Blue");
        let Delivery::Steer { expected_turn, .. } = answer.delivery else {
            panic!("into the running turn");
        };
        let ledger = || input_state(&agent, answer.id.as_str());
        assert_eq!(ledger(), Some(InputState::Sent));

        (harness.open)(Vec::new());
        (harness.end_turn)();
        let unread = Event::Input {
            id: answer.id.clone(),
            fact: InputFact::Unread,
        };
        let ended = Event::Turn {
            turn: expected_turn,
            phase: TurnPhase::Completed {
                outcome: inline_agent_bridge::TurnOutcome::Interrupted,
                inputs_consumed: Vec::new(),
                error: None,
                duration_ms: None,
            },
        };
        for (seq, event) in [(101, unread), (102, ended)] {
            let event = envelope(&work, seq, event);
            work.envelope(event).await;
        }
        let sent = (harness.sent)();
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[2].id, answer.id);
        assert_eq!(sent[2].content.text, "Blue");
        assert_eq!(sent[2].delivery, Delivery::Turn);
    }

    /// A sub-agent at work or a timer would end with the bridge, and nobody
    /// would hear. A server it left running, or a job that repeats, can go on
    /// for weeks.
    pub(crate) async fn what_goes_on_holds_an_update(agent: Arc<Agent>) {
        use inline_agent_bridge::harness::{ChildId, ChildRef};
        let mut work = actor(agent);
        work.event(HoldEvent::AcquireRequested).await;
        assert!(work.session.is_some());
        for (kind, wakeup, holds) in [
            (ChildKind::Subagent, None, Some("running a sub-agent")),
            (ChildKind::BackgroundTask, None, None),
            (
                ChildKind::BackgroundTask,
                Some("scheduled wakeup"),
                Some("waiting for its timer"),
            ),
            (ChildKind::BackgroundTask, Some("Every hour at :07"), None),
        ] {
            let id = ChildId::new("child-1").unwrap();
            work.live.children = vec![ChildRef { id, kind }];
            work.live.wakeups = wakeup.map(str::to_owned).into_iter().collect();
            assert_eq!(work.update_busy_reason(), holds, "{kind:?} {wakeup:?}");
        }

        // A loop's turns count until an update waits. Then its day is up like
        // any other day, unless somebody writes.
        work.live.wakeups = vec!["scheduled wakeup".to_owned()];
        work.publish_phase();
        let activity = work.update_busy.activity();
        for (inputs, overdue) in [(vec![], false), (vec![], true), (vec!["a-message"], false)] {
            work.update_busy.backdate(Duration::from_secs(24 * 60 * 60));
            let inputs = inputs.into_iter().map(|id| InputId::new(id).unwrap());
            let started = Event::Turn {
                turn: TurnId::new("turn-1").unwrap(),
                phase: TurnPhase::Started {
                    inputs: inputs.collect(),
                },
            };
            work.envelope(envelope(&work, 100, started)).await;
            assert!(!activity.prepare());
            assert_eq!(work.update_busy.wrap_up_requested(), overdue);
        }

        // Between turns there is none to stop, and the timer ends all the same.
        work.turn = None;
        work.update_busy.backdate(Duration::from_secs(24 * 60 * 60));
        assert!(!activity.prepare());
        assert!(work.wrap_up_for_update().await);
        assert!(!work.wakes_itself());
        assert!(!work.wrap_up_for_update().await);
    }

    /// A session that ends with a card up (its process exits or the
    /// app-server connection drops) leaves a request nobody can answer. It
    /// holds no runtime update, and a tap on its card says so instead of
    /// nothing. Seen 2026-12-03: one such card held a bridge for 5 days.
    pub(crate) async fn an_ended_session_holds_no_update(agent: Arc<Agent>, harness: CardHarness) {
        let mut work = actor(agent.clone());
        work.command(card_input(&agent, 60)).await;
        let started = envelope(
            &work,
            100,
            Event::Turn {
                turn: TurnId::new("turn-1").unwrap(),
                phase: TurnPhase::Started {
                    inputs: vec![InputId::new("card-input-60").unwrap()],
                },
            },
        );
        work.envelope(started).await;
        assert_eq!(work.update_busy_reason(), Some("running a turn"));
        let interaction = open_card(&mut work, &harness, "approval-1", 70);
        assert_eq!(work.update_busy_reason(), Some("waiting on an answer"));

        // The process dies: no close event, no turn end.
        (harness.open)(Vec::new());
        (harness.end_turn)();
        work.event(HoldEvent::Detached).await;
        assert!(work.session.is_none());
        assert_eq!(work.update_busy_reason(), None, "nothing holds the update");
        // Nor does a message that waits: it runs after the restart.
        let Command::Input {
            input,
            pending,
            message_id,
            ..
        } = card_input(&agent, 61)
        else {
            unreachable!()
        };
        let waits = input.id.clone();
        work.inputs
            .insert(waits.clone(), (*input, pending, message_id));
        work.wait(&waits, false);
        assert_eq!(work.update_busy_reason(), None);
        work.drop_waiting();
        assert!(work.turn.is_none());
        assert!(work.waiting.is_none());
        let tap = ActionData::Decision {
            i: interaction.as_str().to_owned(),
            d: "deny".to_owned(),
        };
        assert_eq!(work.action(70, 1, tap).await.as_deref(), Some(NOT_PENDING));

        // A usage limit that stopped the last turn waits on nothing here.
        work.waiting = Some((proto::AgentWaitingReason::Limit, 80));
        assert_eq!(work.update_busy_reason(), None);
        work.event(HoldEvent::Tick).await;
        assert!(
            matches!(work.waiting, Some((proto::AgentWaitingReason::Limit, 80))),
            "its notice still points the owner at the reset"
        );
    }

    /// A card nobody answers holds a runtime update for a day at most: then
    /// the work stops the turn the way /stop does and says why under the
    /// card, once. Seen 2026-12-03: a card held a bridge for 5 days.
    pub(crate) async fn a_card_left_a_day_is_stopped_for_an_update(
        agent: Arc<Agent>,
        harness: CardHarness,
    ) {
        let mut work = actor(agent.clone());
        work.command(card_input(&agent, 60)).await;
        open_card(&mut work, &harness, "approval-1", 70);
        work.publish_phase();
        let activity = work.update_busy.activity();

        // A day is not up: nothing happens.
        assert!(!activity.prepare());
        assert!(!work.wrap_up_for_update().await);
        assert!((harness.stops)().is_empty());

        work.update_busy.backdate(Duration::from_secs(24 * 60 * 60));
        assert!(!activity.prepare(), "the thread gets to wrap up first");
        assert!(work.wrap_up_for_update().await);
        assert_eq!((harness.stops)(), ["interrupt"]);
        assert!(work.stopping);
        // Asked again while the stop lands: one stop, one note.
        assert!(!work.wrap_up_for_update().await);
        assert_eq!((harness.stops)(), ["interrupt"]);
    }

    /// A lost app-server connection reports Offline on a stream that stays
    /// open: the work lets the session go (no release on a closed peer),
    /// and the next message opens a new one.
    pub(crate) async fn an_offline_session_is_let_go(agent: Arc<Agent>, harness: CardHarness) {
        use inline_agent_bridge::harness::RunState;
        let mut work = actor(agent.clone());
        work.command(card_input(&agent, 60)).await;
        assert!(work.session.is_some());
        (harness.end_turn)();
        let offline = envelope(
            &work,
            80,
            Event::State {
                state: RunState::Offline,
            },
        );
        work.envelope(offline).await;
        assert!(work.session.is_none(), "the session is let go");
        work.command(card_input(&agent, 61)).await;
        assert_eq!(sent_ids(&harness), ["card-input-60", "card-input-61"]);
        assert_eq!((harness.sent)()[1].delivery, Delivery::Turn);
    }

    pub(crate) async fn plan_cards_supersede_unless_decided(agent: Arc<Agent>) {
        use crate::bridge::v2::blocks::{self, plan_proposal};
        let card = || {
            plan_proposal::card(
                "Codex",
                "# Fix the parser\n\n1. Read it",
                &[
                    plan_proposal::APPROVE.to_owned(),
                    plan_proposal::KEEP_PLANNING.to_owned(),
                ],
                &blocks::Resolution::pending(),
            )
        };
        let mut work = actor(agent.clone());
        // A card someone is deciding (an Approve press claimed it) is left
        // for that decision when the next turn starts.
        assert!(agent.claim_decision(9, 40));
        work.plan_card = Some((9, 40, card()));
        work.supersede_latest_plan().await;
        assert!(work.plan_card.is_none());
        // An undecided card is superseded: claimed, so a press on it finds
        // nothing to act on.
        work.plan_card = Some((9, 41, card()));
        work.supersede_latest_plan().await;
        assert!(work.plan_card.is_none());
        assert!(!agent.claim_decision(9, 41));
        // A plan card goes out marked as the work's plan.
        work.render(vec![RenderOp::PlanProposal { doc: card() }])
            .await;
        assert!(work.outbox.iter().any(|outgoing| outgoing.plan));
    }

    /// Codex asking to run MCP tools, as its driver reports it: a tool card
    /// with Codex's choices. Allow is answered once, Cancel answers its own
    /// card, and a card Codex withdrew (its turn ended) answers nothing.
    pub(crate) async fn codex_mcp_tool_card_taps(agent: Arc<Agent>, session: Arc<dyn Session>) {
        use inline_agent_bridge::harness::{
            ApprovalSubject, ClosedBy, Decision, DecisionKind, Envelope, Interaction,
            InteractionKind,
        };

        let decision = |id: &str, label: &str, kind| Decision {
            id: inline_agent_bridge::harness::DecisionId::new(id).unwrap(),
            label: label.to_owned(),
            kind,
            description: None,
            accepts_message: false,
            native: serde_json::Value::Null,
        };
        let key = session.key().clone();
        let mut seq = 0;
        let mut envelope = |event| {
            seq += 1;
            Envelope {
                session: key.clone(),
                seq,
                checkpoint: None,
                at_ms: 0,
                event,
            }
        };
        let mut work = actor(agent);
        work.hold.handle(HoldEvent::AcquireRequested, 0);
        work.hold.handle(HoldEvent::Acquired, 0);
        work.session = Some(session);

        for (message_id, id, tool) in [
            (50, "51", "create_issue"),
            (51, "52", "delete_issue"),
            (52, "53", "list_issues"),
        ] {
            let interaction = InteractionId::new(id).unwrap();
            work.envelope(envelope(Event::Interaction(Interaction {
                id: interaction.clone(),
                turn: Some(TurnId::new("turn-1").unwrap()),
                item: None,
                parent: None,
                kind: InteractionKind::Approval {
                    subject: ApprovalSubject::Tool {
                        name: format!("linear · {tool}"),
                        input: serde_json::json!({"team": "ENG"}),
                        reason: None,
                    },
                    decisions: vec![
                        decision("accept", "Allow", DecisionKind::Accept),
                        decision(
                            "acceptForSession",
                            "Allow for this session",
                            DecisionKind::AcceptForSession,
                        ),
                        decision("cancel", "Cancel", DecisionKind::Decline),
                    ],
                },
                native: serde_json::Value::Null,
            })))
            .await;
            // The card goes out with Codex's choices as its buttons.
            let outgoing = work
                .outbox
                .iter()
                .find(|outgoing| {
                    outgoing
                        .card
                        .as_ref()
                        .is_some_and(|(card, _)| card == &interaction)
                })
                .expect("a card");
            assert!(outgoing.doc.text.contains(&format!("linear · {tool}")));
            let labels: Vec<&str> = outgoing
                .actions
                .iter()
                .flat_map(|actions| &actions.rows)
                .flat_map(|row| &row.actions)
                .map(|action| action.text.as_str())
                .collect();
            assert_eq!(labels, ["Allow", "Allow for this session", "Cancel"]);
            // As if Inline took the post (no server here).
            work.card_by_interaction
                .insert(interaction.clone(), message_id);
            work.cards.insert(
                message_id,
                Card {
                    chat: 9,
                    interaction,
                    approval: true,
                    form: None,
                    answered: Vec::new(),
                    refused: 0,
                    reopens: None,
                },
            );
        }
        let tap = |id: &str, decision: &str| ActionData::Decision {
            i: id.to_owned(),
            d: decision.to_owned(),
        };

        // Allow reaches Codex; a second press finds nothing pending.
        assert_eq!(work.action(50, 1, tap("51", "accept")).await, None);
        assert_eq!(
            work.action(50, 1, tap("51", "accept")).await.as_deref(),
            Some(NOT_PENDING)
        );
        // Cancel answers its own card.
        assert_eq!(work.action(51, 1, tap("52", "cancel")).await, None);

        // Codex withdraws the third when its turn ends: the card closes
        // with no buttons, and a late tap reaches nothing.
        work.envelope(envelope(Event::InteractionClosed {
            id: InteractionId::new("53").unwrap(),
            by: ClosedBy::Cancelled,
        }))
        .await;
        assert!(!work.cards.contains_key(&52));
        let closed = work
            .outbox
            .iter()
            .find(|outgoing| outgoing.closed && outgoing.doc.text.contains("list_issues"))
            .expect("the closed card");
        assert!(closed.doc.text.contains("No longer needed"));
        assert!(closed.actions.iter().all(|actions| actions.rows.is_empty()));
        // A tap on the withdrawn card reaches nothing and says so.
        assert_eq!(
            work.action(52, 1, tap("53", "accept")).await.as_deref(),
            Some(NOT_PENDING)
        );
    }

    /// Work moved to thread 9 and left its card for `first` in thread 8. The
    /// lasting yes given there is 8's, so `second` still asks in 9.
    pub(crate) async fn a_lasting_yes_on_a_card_left_behind(
        agent: Arc<Agent>,
        session: Arc<dyn Session>,
        [first, second]: [Interaction; 2],
    ) {
        let mut work = actor(agent.clone());
        work.hold.handle(HoldEvent::AcquireRequested, 0);
        work.hold.handle(HoldEvent::Acquired, 0);
        work.session = Some(session);
        let asks = |work: &Actor, interaction: &Interaction| {
            work.outbox.iter().any(|outgoing| {
                outgoing
                    .card
                    .as_ref()
                    .is_some_and(|(card, _)| card == &interaction.id)
            })
        };
        let event = envelope(&work, 1, Event::Interaction(first.clone()));
        work.envelope(event).await;
        assert!(asks(&work, &first));
        work.cards.insert(
            50,
            Card {
                chat: 8,
                interaction: first.id.clone(),
                approval: true,
                form: None,
                answered: Vec::new(),
                refused: 0,
                reopens: None,
            },
        );
        let tap = ActionData::Decision {
            i: first.id.to_string(),
            d: Decision::ALLOW_IN_THREAD.to_owned(),
        };
        assert_eq!(work.action(50, 1, tap).await, None);
        assert_eq!(agent.ledger.thread_yes(8).unwrap(), Some(1));
        assert_eq!(agent.ledger.thread_yes(9).unwrap(), None);
        let event = envelope(&work, 2, Event::Interaction(second.clone()));
        work.envelope(event).await;
        assert!(asks(&work, &second));
    }

    /// A question card ends with Cancel, which tells the harness it was not
    /// answered; `/stop` with no turn running cancels what the open cards
    /// wait on (a Codex elicitation may name no turn).
    pub(crate) async fn question_cancel_and_turnless_stop(
        agent: Arc<Agent>,
        session: Arc<dyn Session>,
    ) {
        use inline_agent_bridge::harness::{
            ApprovalSubject, Envelope, FieldOption, FormField, Interaction, InteractionKind,
        };

        let key = session.key().clone();
        let mut work = actor(agent);
        work.hold.handle(HoldEvent::AcquireRequested, 0);
        work.hold.handle(HoldEvent::Acquired, 0);
        work.session = Some(session);

        let form = QuestionForm {
            title: Some("Where should it deploy?".to_owned()),
            fields: vec![FormField {
                id: FieldId::new("region").unwrap(),
                header: None,
                prompt: "Region".to_owned(),
                input: FieldInput::Select {
                    options: ["fra", "iad"]
                        .into_iter()
                        .map(|label| FieldOption {
                            label: label.to_owned(),
                            description: None,
                            preview: None,
                        })
                        .collect(),
                    multiple: false,
                    allow_other: false,
                },
                required: true,
            }],
            asynchronous: false,
            auto_resolution_ms: None,
        };
        let approval = || InteractionKind::Approval {
            subject: ApprovalSubject::Other {
                title: "Share your notes with this server?".to_owned(),
                detail: None,
            },
            decisions: Vec::new(),
        };
        let asynchronous = QuestionForm {
            asynchronous: true,
            ..form.clone()
        };
        let cards = [
            (
                "61",
                60,
                InteractionKind::Question { form: form.clone() },
                None,
            ),
            ("62", 61, approval(), None),
            // Left open on purpose, and a running turn's own request: a
            // stop with nothing running leaves both.
            (
                "63",
                62,
                InteractionKind::Question { form: asynchronous },
                None,
            ),
            ("64", 63, approval(), Some("sub-agent-turn")),
        ];
        for (seq, (id, message_id, kind, turn)) in cards.into_iter().enumerate() {
            let interaction = InteractionId::new(id).unwrap();
            let card_form = match &kind {
                InteractionKind::Question { form } => Some(form.clone()),
                _ => None,
            };
            let question = card_form.is_some();
            work.envelope(Envelope {
                session: key.clone(),
                seq: seq as u64 + 1,
                checkpoint: None,
                at_ms: 0,
                event: Event::Interaction(Interaction {
                    id: interaction.clone(),
                    turn: turn.map(|turn| TurnId::new(turn).unwrap()),
                    item: None,
                    parent: None,
                    kind,
                    native: serde_json::Value::Null,
                }),
            })
            .await;
            if id == "61" {
                let outgoing = work
                    .outbox
                    .iter()
                    .find(|outgoing| {
                        outgoing
                            .card
                            .as_ref()
                            .is_some_and(|(card, _)| card == &interaction)
                    })
                    .expect("a card");
                let labels: Vec<&str> = outgoing
                    .actions
                    .iter()
                    .flat_map(|actions| &actions.rows)
                    .flat_map(|row| &row.actions)
                    .map(|action| action.text.as_str())
                    .collect();
                assert_eq!(labels, ["fra", "iad", QUESTION_CANCEL]);
            }
            work.card_by_interaction
                .insert(interaction.clone(), message_id);
            work.cards.insert(
                message_id,
                Card {
                    chat: 9,
                    interaction,
                    approval: !question,
                    form: card_form,
                    answered: Vec::new(),
                    refused: 0,
                    reopens: None,
                },
            );
        }

        // Cancel on the question; a cancel on an approval card is refused.
        assert_eq!(
            work.action(61, 1, ActionData::Dismiss { i: "62".into() })
                .await
                .as_deref(),
            Some(NOT_PENDING)
        );
        assert_eq!(
            work.action(60, 1, ActionData::Dismiss { i: "61".into() })
                .await,
            None
        );
        // No turn is running: /stop cancels what the open cards wait on.
        work.cards.remove(&60);
        assert_eq!(work.control(Control::Stop, 1).await, None);
        // Again: 62 is answered, and 63 and 64 are not a stop's to end.
        assert_eq!(
            work.control(Control::Stop, 1).await.as_deref(),
            Some(NOTHING_RUNNING)
        );
        // With nothing open, it says so.
        work.cards.clear();
        assert_eq!(
            work.control(Control::Stop, 1).await.as_deref(),
            Some(NOTHING_RUNNING)
        );
    }

    /// While the agent refuses the picked mode, an answer that starts new work
    /// waits. Work that already runs in the background still gets its answers.
    pub(crate) async fn a_refused_mode_holds_only_new_work(
        agent: Arc<Agent>,
        session: Arc<dyn Session>,
    ) {
        use inline_agent_bridge::harness::DecisionId;

        let mut work = actor(agent);
        work.hold.handle(HoldEvent::AcquireRequested, 0);
        work.hold.handle(HoldEvent::Acquired, 0);
        work.session = Some(session);
        work.settings.permission_mode = Some("plan".to_owned());
        work.permission_pending = true;
        let question = |asynchronous| {
            Some(QuestionForm {
                title: None,
                fields: Vec::new(),
                asynchronous,
                auto_resolution_ms: None,
            })
        };
        let cards = [
            ("71", None),
            ("72", question(false)),
            ("73", question(true)),
        ];
        for (message_id, (id, form)) in (70..).zip(cards) {
            let card = Card {
                chat: 9,
                interaction: InteractionId::new(id).unwrap(),
                approval: form.is_none(),
                form,
                answered: Vec::new(),
                refused: 0,
                reopens: None,
            };
            work.cards.insert(message_id, card);
        }
        let allow = InteractionResponse::Decision {
            decision: DecisionId::new("allow").unwrap(),
            message: None,
        };
        let answers = InteractionResponse::Answers {
            answers: Vec::new(),
        };
        let id = |id: &str| InteractionId::new(id).unwrap();
        assert_eq!(work.answer(id("71"), allow, 1).await, None);
        assert_eq!(work.answer(id("72"), answers.clone(), 1).await, None);
        let refused = work.answer(id("73"), answers, 1).await.expect("a reason");
        assert!(refused.contains("didn't take the permission mode"));
        let dismissed = work.answer(id("73"), InteractionResponse::Cancel, 1).await;
        assert_eq!(dismissed, None);
    }

    pub(crate) async fn pending_output_survives_restart(agent: Arc<Agent>) {
        let mut work = actor(agent.clone());
        work.render(vec![RenderOp::Final {
            doc: paragraph("retained final"),
        }])
        .await;
        assert_eq!(work.outbox.len(), 1);
        let final_id = work.outbox[0].random_id;
        drop(work);
        let mut work = actor(agent.clone());
        assert_eq!(work.outbox[0].random_id, final_id);
        assert_eq!(work.outbox[0].doc.text, "retained final");
        // A live card cannot post without an adopted native interaction.
        let interaction = InteractionId::new("pending-approval").unwrap();
        work.render(vec![RenderOp::Card {
            interaction: interaction.clone(),
            doc: paragraph("Approve?"),
            actions: vec![],
            form: None,
        }])
        .await;
        let card_id = work.output_id("card", Some(interaction.as_str()));
        work.render(vec![RenderOp::CardClosed {
            interaction,
            doc: paragraph("Cancelled"),
        }])
        .await;
        drop(work);
        let work = actor(agent);
        let closed = work
            .outbox
            .iter()
            .find(|out| out.random_id == card_id)
            .unwrap();
        assert!(closed.closed);
        assert!(closed.card.is_none());
        assert_eq!(closed.doc.text, "Cancelled");
        assert!(work.waiting.is_none());
    }

    pub(crate) async fn mid_turn_messages_wait_in_order(agent: Arc<Agent>) {
        let mut work = actor(agent.clone());
        work.render(vec![
            RenderOp::Update {
                doc: paragraph("Running the tests."),
            },
            // Said twice, so shown twice.
            RenderOp::Update {
                doc: paragraph("Running the tests."),
            },
            RenderOp::Update {
                doc: Doc::default(),
            },
            RenderOp::Notice {
                doc: paragraph("The login expired"),
            },
            RenderOp::Final {
                doc: paragraph("All pass."),
            },
        ])
        .await;
        let waiting = |work: &Actor| -> Vec<(i64, String, bool)> {
            work.outbox
                .iter()
                .map(|out| (out.random_id, out.doc.text.clone(), out.silent))
                .collect()
        };
        let before = waiting(&work);
        assert_eq!(
            before
                .iter()
                .map(|(_, text, silent)| (text.as_str(), *silent))
                .collect::<Vec<_>>(),
            [
                ("Running the tests.", true),
                ("Running the tests.", true),
                ("The login expired", false),
                ("All pass.", false),
            ]
        );
        assert_ne!(before[0].0, before[1].0);
        drop(work);
        // The same messages, under the same IDs, after a restart.
        assert_eq!(waiting(&actor(agent)), before);
    }

    pub(crate) async fn unavailable_move_lookup_keeps_publication_fenced(agent: Arc<Agent>) {
        let mut work = actor(agent);
        let effects = work.publication.handle(PublicationEvent::MoveRequested {
            destination: ChatId(10),
        });
        let card = ParentCard {
            title: "child".into(),
            summary: None,
            agent_session_id: 1,
        };
        assert!(
            tokio::time::timeout(
                Duration::from_millis(100),
                work.publication_effects(effects, Some(&card))
            )
            .await
            .is_err()
        );
        assert_eq!(work.publication.chat(), None);
    }
}

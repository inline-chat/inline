//! Provider-neutral foundation for Inline's local coding-agent bridge.
//!
//! The crate separates provider adapters ([`AgentDriver`]) from Inline-native
//! policy, durable state, and presentation. Drivers
//! report optional behavior through [`DriverCapabilities`]; its conservative
//! default advertises no optional capability, so callers can degrade to queued
//! direction, fresh sessions, or unavailable controls without probing a
//! provider by trial and error.

mod agent_child;
mod command;
mod driver;
pub mod group;
mod model;
mod policy;
mod presentation;
mod process_host;
mod session_continuity;
mod shell_parts;
mod store;
pub mod widget;

pub use agent_child::AgentChild;
pub use driver::{
    ActivityDetail, ActivityDetailStyle, ActivitySemanticKind, ActivityStatus, ActivityTextStream,
    ActivityUpsert, AgentDriver, AgentEvent, AgentEventReceiver, AgentEventSender,
    AgentMessagePhase, AgentMessageUpdate, ApplyTiming, ApprovalDecision, ApprovalOption,
    ApprovalRequest, AuthenticationRequired, DriverCapabilities, DriverCommand,
    DriverCommandChoice, DriverCommandInput, DriverError, DriverFuture, DriverModelOption,
    DriverResult, DriverSettingOption, DriverSettingsCatalog, DriverUsageWindow, FileChange,
    HostToolCall, HostToolConfiguration, HostToolFuture, HostToolHandler, HostToolResult,
    HostToolSpec, HostToolTransport, PlanStep, PlanStepStatus, Question, QuestionAnswer,
    QuestionOption, QuestionRequest, ResumeSessionSpec, SessionReplay, SessionSpec, StartedTurn,
    StdioMcpServer, StdioMcpTool, SteeringSupport, TurnContext, TurnInput, TurnOptions,
    TurnOutcome, TurnTiming,
};
pub use model::{
    BindingKey, Direction, DirectionId, InputAttachment, InputAttachmentKind, InstallationId,
    OutputAttachment, OutputAttachmentKind, ProviderId, ProviderSessionId, QueueItemId, TurnId,
    WorkspaceId,
};
pub use policy::{OperatorPolicy, OperatorPolicyError};
pub use presentation::{
    ActivityKind, NativeToolActivity, VisibilityMode, WORKING_STATUS, hide_begun_private_value,
    hide_private_values, keep_private, native_tool_activity, sanitize_diagnostic_text,
    sanitize_shared_command, sanitize_shared_output, sanitize_visible_command,
    sanitize_visible_text, sanitize_visible_transcript, semantic_activity_title,
};
pub use process_host::{
    ProcessHostConfig, ProcessHostError, reap_stale_process_host, run_process_host,
};
/// Bridge v2 session-scoped harness contract (spec §4.2).
pub use session_continuity::harness;
pub use session_continuity::{
    MAX_SESSION_PREVIEW_CHARS, MAX_SESSION_TITLE_CHARS, ProviderInstanceRef, ProviderSessionRef,
    SessionAvailability, SessionCheckpoint, SessionContractError, SessionPageCursor,
    SessionSummary,
};
pub use store::{
    ApprovalClaim, ApprovalClaimContext, ApprovalClaimOutcome, ApprovalRecord, ApprovalState,
    BridgeStore, ChatSettingsField, ChatSettingsRecord, CommandChoiceAction,
    CommandChoiceClaimContext, CommandChoiceClaimOutcome, CommandChoiceRequest, CommandChoiceState,
    DurableProgress, HistoryImportState, HostToolCallClaim, HostToolCallRecord, InboundRecord,
    InboundState, InboundUndoOutcome, InstallationRecord, InterruptedInbound,
    MAX_ACTIVE_SESSION_PICKERS, MAX_RECENT_WORKSPACES, MAX_SESSION_PICKER_ITEMS,
    OperatorAllowlistClaimContext, OperatorAllowlistClaimOutcome, OperatorAllowlistDecision,
    OperatorAllowlistRequest, OperatorAllowlistState, PendingAgentOutputLink, PendingApproval,
    PendingCommandChoiceRequest, PendingFinalSend, PendingOperatorAllowlistRequest,
    PendingQuestion, PendingSessionPicker, QuestionClaimContext, QuestionClaimLocator,
    QuestionClaimOutcome, QuestionRecord, QuestionResolution, QuestionState, QueueRecord,
    QueueState, ReplyThreadMode, ReplyThreadOverride, ReplyThreadOverrideUpdateOutcome,
    SESSION_PICKER_PAGE_SIZE, SessionPickerAction, SessionPickerClaimContext,
    SessionPickerClaimOutcome, SessionPickerCompletion, SessionPickerRecord, SessionPickerState,
    SessionPickerThreadGate, SettingsUpdateOutcome, StoreError, StoreResult, WorkspaceChoice,
    WorkspaceFilesystemIdentity, WorkspaceRecord,
};

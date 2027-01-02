#![doc = include_str!("../README.md")]
#![warn(missing_docs)]
#![forbid(unsafe_code)]

use std::{fmt, str::FromStr};

use serde::{Deserialize, Serialize};
use thiserror::Error;

mod account;
mod entities;

/// Backend/store boundary for client runtime operations.
pub mod backend;

/// Bot capability and chat-settings contracts.
pub mod bot_settings;

/// Async client facade and runner.
pub mod runtime;

/// Realtime connector boundary.
pub mod realtime;

/// SDK-backed backend implementation.
pub mod sdk_backend;

/// Inline-native update discovery and bucket recovery policy.
pub mod sync;

/// Durable store boundary.
pub mod store;
mod store_schema;

/// Native Inline client request and record types.
pub mod types;

pub use backend::{
    BackendError, BackendResult, ClientBackend, InMemoryBackend, OperationOutcome, SendTextOutcome,
};
pub use bot_settings::{
    AgentConfigurationCatalog, AgentModelCatalog, AgentModelOption, AgentProjectCatalog,
    AgentProjectOption, AgentReasoningCatalog, AgentReasoningEffortOption,
    AnswerBotChatSettingsRequest, BotCapability, BotCapabilityKind, BotChatSettingsControl,
    BotChatSettingsDocument, BotChatSettingsFolder, BotChatSettingsFolderOption,
    BotChatSettingsInfoTone, BotChatSettingsItem, BotChatSettingsProblem,
    BotChatSettingsProblemCode, BotChatSettingsResponse, BotChatSettingsSection,
    BotChatSettingsSelectOption, InvokeBotChatSettingsItemRequest, RequestBotChatSettingsRequest,
};
pub use inline_sdk::ClientIdentity;
pub use realtime::{
    FakeRealtimeAttempt, FakeRealtimeConnector, RealtimeConnectRequest, RealtimeConnectionInfo,
    RealtimeConnector, SdkRealtimeConnector,
};
pub use runtime::{
    ClientCommandError, ClientRequestError, ClientRunner, DEFAULT_COMMAND_QUEUE_CAPACITY,
    DEFAULT_EVENT_QUEUE_CAPACITY, DEFAULT_LOSSLESS_EVENT_QUEUE_CAPACITY,
    DEFAULT_MAX_CONCURRENT_REQUESTS, InlineClient, InlineClientBuilder, InlineClientRuntime,
    LosslessEventDelivery, LosslessEventReceiver, ReconnectPolicy,
};
pub use sdk_backend::{SdkBackend, SdkBackendBuildError, SdkBackendBuilder};
pub use store::{
    AccountDirectoryState, AccountDirectoryWrite, AccountStateSnapshot, ChatStateSnapshot,
    ClientEventDelivery, ClientStore, InMemoryStore, PendingSyncBatch, SqliteStore, StoreError,
    StoreResult, StoredReaction, StoredReadState, StoredSession, StoredTransaction, SyncBucketKey,
    SyncBucketPeer, SyncBucketState, SyncState,
};
pub use sync::SyncConfig;
pub use types::{
    AddChatParticipantRequest, AgentSessionMessageMetadata, AgentThreadConfiguration,
    AgentThreadContext, AnswerMessageActionRequest, AuthContactKind, AuthCredential,
    AuthStartRequest, AuthStartResult, AuthToken, AuthVerifyRequest, AuthVerifyResult,
    ChatCreateParticipant, ChatParticipantRecord, ChatParticipantsPage, ChatParticipantsRequest,
    ClientStatusSnapshot, ConnectRequest, ConversationKind, CreateDmRequest,
    CreateReplyThreadRequest, CreateThreadRequest, CreatedChat, DeleteChatRequest,
    DeleteMessageRequest, DialogFollowMode, DialogNotificationMode, DialogRecord, DialogsOrder,
    DialogsPage, DialogsRequest, EditInteractiveMessageRequest, EditMessageRequest, HistoryPage,
    HistoryRequest, InitialEventPolicy, MediaKind, MessageActionButton, MessageActionKind,
    MessageActionRecord, MessageActionRow, MessageActions, MessageAttachmentRecord, MessageContent,
    MessageEntityRecord, MessageForwardRecord, MessageMetadata, MessageMutation, MessageRecord,
    MessageReplyThreadRecord, MessageViaRecord, NotificationMode, NudgeKind, PeerRef,
    PinMessageRequest, ReactRequest, ReadRequest, RemoveChatParticipantRequest, ReplyThreadAnchor,
    ReplyThreadAnchorRequest, ReplyThreadAnchorResult, SearchUsersRequest,
    SendInteractiveTextRequest, SendNotificationMode, SendTextRequest, SetDialogArchivedRequest,
    SetDialogPinnedRequest, SetMarkedUnreadRequest, SpaceMemberRecord, SpaceMemberRole,
    SpaceMembersPage, SpaceMembersRequest, SpaceRecord, TypingRequest, UpdateChatInfoRequest,
    UpdateDialogFollowModeRequest, UpdateDialogNotificationsRequest, UploadHandle,
    UploadMediaDetails, UploadRequest, UploadThumbnail, UserRecord, UserSettingsRecord, UsersPage,
    UsersRequest,
};

/// Published package version.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Informational lossless bucket-sync schema implemented by this client release.
///
/// Runtime compatibility is determined from each page's structure and explicit
/// sequence accounting rather than exact revision equality.
pub const CORE_SYNC_SCHEMA_REVISION: u32 = 1;

/// Errors returned by public `inline-client` helper types.
#[derive(Clone, Debug, Error, PartialEq, Eq)]
#[non_exhaustive]
pub enum ClientError {
    /// A required string field was empty or whitespace-only.
    #[error("{field} must not be empty")]
    EmptyField {
        /// Field name.
        field: &'static str,
    },

    /// A string field exceeded its public API limit.
    #[error("{field} is too long ({len} > {max})")]
    FieldTooLong {
        /// Field name.
        field: &'static str,
        /// Actual length in bytes.
        len: usize,
        /// Maximum allowed length in bytes.
        max: usize,
    },

    /// A string field contained ASCII control characters.
    #[error("{field} must not contain ASCII control characters")]
    ControlCharacter {
        /// Field name.
        field: &'static str,
    },
}

fn validate_token<'a>(
    field: &'static str,
    value: &'a str,
    max_len: usize,
) -> Result<&'a str, ClientError> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(ClientError::EmptyField { field });
    }
    if trimmed.len() > max_len {
        return Err(ClientError::FieldTooLong {
            field,
            len: trimmed.len(),
            max: max_len,
        });
    }
    if trimmed.chars().any(|ch| ch.is_ascii_control()) {
        return Err(ClientError::ControlCharacter { field });
    }
    Ok(trimmed)
}

/// Opaque Inline ID used by high-level client events.
///
/// Inline server IDs are represented as signed 64-bit integers across existing
/// clients. This wrapper avoids mixing user, chat, and message IDs with other
/// integers in public event structures while keeping serialization simple.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct InlineId(i64);

impl InlineId {
    /// Creates an Inline ID from its raw wire value.
    pub const fn new(value: i64) -> Self {
        Self(value)
    }

    /// Returns the raw wire value.
    pub const fn get(self) -> i64 {
        self.0
    }
}

impl From<i64> for InlineId {
    fn from(value: i64) -> Self {
        Self::new(value)
    }
}

impl fmt::Display for InlineId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// Deterministic random ID attached to an Inline mutation.
///
/// Hosts should derive this from their own durable event or operation ID plus
/// message content so retries after restart remain idempotent.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RandomId(i64);

impl RandomId {
    /// Creates a random ID wrapper from a caller-provided deterministic value.
    pub const fn new(value: i64) -> Self {
        Self(value)
    }

    /// Returns the raw random ID.
    pub const fn get(self) -> i64 {
        self.0
    }
}

impl From<i64> for RandomId {
    fn from(value: i64) -> Self {
        Self::new(value)
    }
}

impl fmt::Display for RandomId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// Opaque host-provided ID used for idempotency and echo reconciliation.
///
/// Hosts can use their own source namespaces, such as `host-event` or
/// `agent-task`. The core client treats this as metadata and does not depend on
/// host-specific semantics.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ExternalId {
    source: String,
    id: String,
}

impl ExternalId {
    /// Maximum source namespace length in bytes.
    pub const MAX_SOURCE_LEN: usize = 64;

    /// Maximum external ID length in bytes.
    pub const MAX_ID_LEN: usize = 512;

    /// Creates a validated external ID.
    pub fn try_new(source: impl AsRef<str>, id: impl AsRef<str>) -> Result<Self, ClientError> {
        let source = validate_token("source", source.as_ref(), Self::MAX_SOURCE_LEN)?;
        let id = validate_token("id", id.as_ref(), Self::MAX_ID_LEN)?;
        Ok(Self {
            source: source.to_owned(),
            id: id.to_owned(),
        })
    }

    /// Returns the source namespace.
    pub fn source(&self) -> &str {
        &self.source
    }

    /// Returns the source-local external ID.
    pub fn id(&self) -> &str {
        &self.id
    }
}

/// Stable client transaction ID.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TransactionId(String);

impl TransactionId {
    /// Maximum transaction ID length in bytes.
    pub const MAX_LEN: usize = 128;

    /// Creates a validated transaction ID.
    pub fn try_new(value: impl AsRef<str>) -> Result<Self, ClientError> {
        Ok(Self(
            validate_token("transaction_id", value.as_ref(), Self::MAX_LEN)?.to_owned(),
        ))
    }

    /// Returns the transaction ID string.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for TransactionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl FromStr for TransactionId {
    type Err = ClientError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Self::try_new(value)
    }
}

/// Identity data used to reconcile a mutation across host, client, and server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransactionIdentity {
    /// Stable client transaction ID.
    pub transaction_id: TransactionId,
    /// Optional host-provided idempotency key.
    pub external_id: Option<ExternalId>,
    /// Inline mutation random ID.
    pub random_id: RandomId,
    /// Temporary local message ID, when the mutation created one.
    pub temporary_message_id: Option<InlineId>,
    /// Final server message ID, when known.
    pub final_message_id: Option<InlineId>,
}

impl TransactionIdentity {
    /// Creates a transaction identity before a temporary or final message ID is known.
    pub fn new(
        transaction_id: TransactionId,
        external_id: Option<ExternalId>,
        random_id: RandomId,
    ) -> Self {
        Self {
            transaction_id,
            external_id,
            random_id,
            temporary_message_id: None,
            final_message_id: None,
        }
    }

    /// Records the temporary message ID assigned by optimistic local state.
    pub fn with_temporary_message_id(mut self, message_id: impl Into<InlineId>) -> Self {
        self.temporary_message_id = Some(message_id.into());
        self
    }

    /// Records the final server message ID.
    pub fn with_final_message_id(mut self, message_id: impl Into<InlineId>) -> Self {
        self.final_message_id = Some(message_id.into());
        self
    }
}

/// High-level connection/auth state for apps, bridges, and agents.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum ClientStatus {
    /// Client is not connected.
    Disconnected,
    /// Client is establishing a session.
    Connecting,
    /// Client is connected and able to send/receive realtime updates.
    Connected,
    /// Client lost realtime connectivity and is retrying.
    Reconnecting,
    /// Client needs interactive auth before it can connect.
    AuthRequired,
    /// Client credentials expired and a relogin or refresh is required.
    AuthExpired,
    /// The account was logged out or invalidated elsewhere.
    LoggedOut,
    /// The client is shutting down.
    ShuttingDown,
}

/// Stable error categories exposed to client hosts.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum ClientErrorCategory {
    /// Caller supplied invalid input.
    InvalidInput,
    /// Authentication is missing.
    AuthRequired,
    /// Authentication expired and must be refreshed.
    AuthExpired,
    /// The user must relogin interactively.
    ReloginRequired,
    /// Network connectivity failed.
    Network,
    /// Operation timed out.
    Timeout,
    /// A mutation may have committed, but no authoritative result arrived.
    CommitOutcomeUnknown,
    /// Remote server rate limited the operation.
    RateLimited,
    /// Local and remote protocol versions are incompatible.
    ProtocolMismatch,
    /// The target entity was not found.
    NotFound,
    /// The account does not have permission for the operation.
    PermissionDenied,
    /// The operation is unsupported by the current client or server.
    Unsupported,
    /// The operation conflicted with newer state.
    Conflict,
    /// An internal client error occurred.
    Internal,
}

impl ClientErrorCategory {
    /// A stable `snake_case` name for logs and error reports: never carries
    /// ids, paths or server text.
    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidInput => "invalid_input",
            Self::AuthRequired => "auth_required",
            Self::AuthExpired => "auth_expired",
            Self::ReloginRequired => "relogin_required",
            Self::Network => "network",
            Self::Timeout => "timeout",
            Self::CommitOutcomeUnknown => "commit_outcome_unknown",
            Self::RateLimited => "rate_limited",
            Self::ProtocolMismatch => "protocol_mismatch",
            Self::NotFound => "not_found",
            Self::PermissionDenied => "permission_denied",
            Self::Unsupported => "unsupported",
            Self::Conflict => "conflict",
            Self::Internal => "internal",
        }
    }
}

/// Redacted failure value suitable for status endpoints and bridge errors.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientFailure {
    /// Machine-readable category.
    pub category: ClientErrorCategory,
    /// Human-readable message with secrets and message bodies redacted.
    pub message: String,
}

impl ClientFailure {
    /// Creates a redacted failure.
    pub fn new(category: ClientErrorCategory, message: impl Into<String>) -> Self {
        Self {
            category,
            message: message.into(),
        }
    }
}

/// State of a durable client transaction.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum TransactionState {
    /// Transaction is queued locally.
    Queued,
    /// Transaction was sent to the realtime or API transport.
    Sent,
    /// Transport acknowledged receipt, but final server result is not known.
    Acked,
    /// Server result completed and final state was applied.
    Completed,
    /// Transaction failed permanently or exhausted retries.
    Failed,
    /// Transaction was cancelled locally.
    Cancelled,
}

/// Transaction event emitted after client state changes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransactionEvent {
    /// Mutation identity and reconciliation IDs.
    pub identity: TransactionIdentity,
    /// Current transaction state.
    pub state: TransactionState,
    /// Redacted failure, present for failed transactions.
    pub failure: Option<ClientFailure>,
}

/// Reliability class for events delivered to hosts.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum EventReliability {
    /// Event must be delivered or recovered from durable state.
    Lossless,
    /// Event may be dropped under backpressure.
    BestEffort,
}

/// Value supplied by an Inline bot-settings control invocation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum BotSettingsValue {
    /// Toggle value.
    Bool(bool),
    /// Select or other string-backed value.
    String(String),
}

/// Ephemeral bot-owned control interaction delivered outside sync buckets.
///
/// These requests are routed through the single lossless host stream so they
/// are not silently dropped under local backpressure, but they have no durable
/// delivery ID and must be answered within the server broker deadline.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum BotInteractionEvent {
    /// An owner requested private remote filesystem metadata or registration.
    FilesystemRequested {
        /// Server-owned reply correlation ID.
        request_id: u64,
        /// Authorized conversation routing context.
        chat_id: InlineId,
        /// Authenticated requesting owner.
        actor_user_id: InlineId,
        /// Target bot identity.
        bot_user_id: InlineId,
        /// Exact host selected by the owner.
        host_installation_id: String,
        /// Version-one filesystem operation number.
        operation: i32,
        /// Remote directory path; never log this value.
        path: String,
        /// Exclusive filename cursor; never log this value.
        after: String,
        /// `LIST_WORK_FILES`: the work whose folder is listed.
        #[serde(default)]
        agent_session_id: Option<i64>,
        /// `LIST_WORK_FILES`: file-name query; never log this value.
        #[serde(default)]
        query: Option<String>,
        /// `LIST_WORK_FILES`: requested page size.
        #[serde(default)]
        limit: Option<u32>,
    },
    /// A client opened the bot settings surface for a chat.
    ChatSettingsRequested {
        /// Broker request ID used by the bot's answer RPC.
        request_id: u64,
        /// Chat whose bot settings were requested.
        chat_id: InlineId,
        /// User who opened the settings surface.
        actor_user_id: InlineId,
        /// Settings document version requested by the client.
        version: u32,
        /// The message that user is writing to this bot, if they are.
        #[serde(default)]
        draft: Option<BotDraft>,
    },
    /// A client invoked one item from the current bot settings document.
    ChatSettingsItemInvoked {
        /// Broker request ID used by the bot's answer RPC.
        request_id: u64,
        /// Chat whose bot setting was invoked.
        chat_id: InlineId,
        /// User who invoked the setting.
        actor_user_id: InlineId,
        /// Settings document version requested by the client.
        version: u32,
        /// Bot-owned stable item identifier.
        item_id: String,
        /// Optional new control value.
        value: Option<BotSettingsValue>,
        /// Revision the client rendered before invoking the item.
        document_revision: String,
    },
}

/// A message someone is writing to a bot and hasn't sent.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BotDraft {
    /// Sending it creates a new thread with this. Absent, it goes to the chat
    /// the request names.
    pub new_thread: Option<AgentThreadContext>,
}

/// One submitted form field.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FormValue {
    /// The field ID.
    pub field_id: String,
    /// The value; `None` when the server redacted a secret.
    pub value: Option<FormFieldValue>,
}

/// A submitted form field's value. Text may be a secret, so it is never
/// written to logs or the event outbox.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum FormFieldValue {
    /// Text, including secret text.
    Text(String),
    /// Selected option IDs and the optional "Other" answer.
    Selection {
        /// Selected option IDs.
        option_ids: Vec<String>,
        /// The "Other" text.
        other: Option<String>,
    },
    /// A toggle.
    Toggle(bool),
    /// A number, as the shortest decimal text that round-trips.
    Number(String),
}

impl fmt::Debug for FormFieldValue {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text(_) => formatter.write_str("Text(<redacted>)"),
            Self::Selection { option_ids, other } => formatter
                .debug_struct("Selection")
                .field("option_ids", option_ids)
                .field("has_other", &other.is_some())
                .finish(),
            Self::Toggle(value) => formatter.debug_tuple("Toggle").field(value).finish(),
            Self::Number(value) => formatter.debug_tuple("Number").field(value).finish(),
        }
    }
}

/// Committed client event for apps, bridges, agents, and hosts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub enum ClientEvent {
    /// Connection/auth status changed.
    StatusChanged {
        /// New client status.
        status: ClientStatus,
        /// Optional redacted failure details.
        failure: Option<ClientFailure>,
    },
    /// A durable transaction changed state.
    TransactionChanged(TransactionEvent),
    /// Ephemeral bot settings/control interaction requiring prompt host handling.
    BotInteraction(BotInteractionEvent),
    /// A chat was inserted or updated in the local store.
    ChatUpserted {
        /// Inline chat ID.
        chat_id: InlineId,
    },
    /// A chat was deleted from durable client state.
    ChatDeleted {
        /// Inline chat ID.
        chat_id: InlineId,
    },
    /// The authenticated user gained effective access to a chat.
    UserAddedToChat {
        /// Inline chat ID.
        chat_id: InlineId,
    },
    /// The authenticated user lost effective access to a chat.
    UserRemovedFromChat {
        /// Inline chat ID.
        chat_id: InlineId,
    },
    /// The participant snapshot for a chat changed.
    ChatParticipantsChanged {
        /// Inline chat ID.
        chat_id: InlineId,
    },
    /// A user was inserted or updated in the local store.
    UserUpserted {
        /// Inline user ID.
        user_id: InlineId,
    },
    /// A space was inserted or updated in durable client state.
    SpaceUpserted {
        /// Inline space ID.
        space_id: InlineId,
    },
    /// Durable membership for a space changed.
    SpaceMemberChanged {
        /// Inline space ID.
        space_id: InlineId,
        /// Inline user ID.
        user_id: InlineId,
        /// Whether the member was removed.
        removed: bool,
    },
    /// Durable global user settings changed.
    UserSettingsChanged {},
    /// A bot message action was invoked and requires lossless host handling.
    MessageActionInvoked {
        /// Server interaction ID.
        interaction_id: InlineId,
        /// Chat containing the action.
        chat_id: InlineId,
        /// Message containing the action.
        message_id: InlineId,
        /// User who invoked the action.
        actor_user_id: InlineId,
        /// Bot-defined action ID.
        action_id: String,
        /// Opaque bot-defined payload.
        data: Vec<u8>,
    },
    /// A viewer's `inline.action(name, payload)` call from a widget in a bot
    /// message; answered like an action. Every field is viewer-supplied.
    MessageWidgetCalled {
        /// Server interaction ID.
        interaction_id: InlineId,
        /// Chat containing the widget.
        chat_id: InlineId,
        /// Message containing the widget.
        message_id: InlineId,
        /// User who used the widget.
        actor_user_id: InlineId,
        /// The widget's ID within its message.
        widget_id: String,
        /// The call's name.
        name: String,
        /// UTF-8 JSON, at most 4 KiB; empty for none.
        payload: Vec<u8>,
    },
    /// A bot message form was submitted; answered like an action.
    MessageFormSubmitted {
        /// Server interaction ID.
        interaction_id: InlineId,
        /// Chat containing the form.
        chat_id: InlineId,
        /// Message containing the form.
        message_id: InlineId,
        /// User who submitted the form.
        actor_user_id: InlineId,
        /// The form ID.
        form_id: String,
        /// Submitted values; secret values are present only in the live delivery.
        values: Vec<FormValue>,
    },
    /// Someone used a work bar control on one of this bot's agent sessions.
    AgentSessionControlRequested {
        /// Server interaction ID.
        interaction_id: InlineId,
        /// Chat the control was used in.
        chat_id: InlineId,
        /// The controlled session.
        agent_session_id: InlineId,
        /// User who used the control.
        actor_user_id: InlineId,
        /// `AgentSessionControl` value: stop, pause or resume.
        op: i32,
    },
    /// Agent grants or participation changed; reread them before acting.
    AgentAccessChanged {
        /// Chat whose participation changed, when it was a participation change.
        chat_id: Option<InlineId>,
        /// Grant subject, when it was a grant change.
        user_id: Option<InlineId>,
    },
    /// A previously invoked message action received a UI response.
    MessageActionAnswered {
        /// Server interaction ID.
        interaction_id: InlineId,
        /// Optional toast text supplied by the bot.
        toast: Option<String>,
    },
    /// A message was inserted or updated in the local store.
    MessageUpserted {
        /// Inline chat ID.
        chat_id: InlineId,
        /// Inline message ID.
        message_id: InlineId,
    },
    /// A message was inserted or updated and the committed record is available.
    MessageStored {
        /// Committed message record.
        message: MessageRecord,
    },
    /// A message was deleted or unsent.
    MessageDeleted {
        /// Inline chat ID.
        chat_id: InlineId,
        /// Inline message ID.
        message_id: InlineId,
    },
    /// Stored history was cleared for a chat, optionally before a timestamp.
    ChatHistoryCleared {
        /// Inline chat ID.
        chat_id: InlineId,
        /// Unix timestamp cutoff; `None` means all history.
        before_date: Option<i64>,
    },
    /// Reactions for a message changed.
    ReactionChanged {
        /// Inline chat ID.
        chat_id: InlineId,
        /// Inline message ID.
        message_id: InlineId,
        /// Inline user ID that changed the reaction.
        user_id: InlineId,
        /// Reaction emoji.
        reaction: String,
        /// Whether the reaction was removed.
        removed: bool,
    },
    /// Read state changed for a chat.
    ReadStateChanged {
        /// Inline chat ID.
        chat_id: InlineId,
    },
    /// Typing state changed.
    Typing {
        /// Inline chat ID.
        chat_id: InlineId,
        /// Inline user ID.
        user_id: InlineId,
        /// Whether the user is typing.
        is_typing: bool,
    },
    /// Transient user presence changed.
    UserStatusChanged {
        /// Inline user ID.
        user_id: InlineId,
        /// `Some(true)` for online, `Some(false)` for offline, or `None` when hidden/unknown.
        is_online: Option<bool>,
        /// Last-online Unix timestamp, when disclosed.
        last_online: Option<i64>,
    },
    /// Transient bot activity/presence changed for a peer.
    BotPresenceChanged {
        /// Inline bot user ID.
        bot_user_id: InlineId,
        /// Resolved chat ID, when available.
        chat_id: Option<InlineId>,
        /// Stable protobuf presence kind name.
        kind: String,
        /// Optional bot-supplied status comment.
        comment: Option<String>,
        /// Whether the bot avatar changed.
        avatar_changed: bool,
    },
    /// A notification-class message update was received.
    NewMessageNotification {
        /// Message referenced by the notification.
        message: MessageRecord,
        /// Stable protobuf notification reason name.
        reason: String,
    },
}

impl ClientEvent {
    /// Events delivered to the host but never stored in the event outbox:
    /// form submissions can carry secrets. A crash before the host handles
    /// one leaves the form open to submit again.
    pub const fn is_never_persisted(&self) -> bool {
        matches!(self, Self::MessageFormSubmitted { .. })
    }

    /// Returns the event delivery reliability class.
    pub const fn reliability(&self) -> EventReliability {
        match self {
            Self::Typing { .. }
            | Self::UserStatusChanged { .. }
            | Self::BotPresenceChanged { .. }
            | Self::NewMessageNotification { .. } => EventReliability::BestEffort,
            Self::StatusChanged { .. }
            | Self::TransactionChanged(_)
            | Self::BotInteraction(_)
            | Self::ChatUpserted { .. }
            | Self::ChatDeleted { .. }
            | Self::UserAddedToChat { .. }
            | Self::UserRemovedFromChat { .. }
            | Self::ChatParticipantsChanged { .. }
            | Self::UserUpserted { .. }
            | Self::SpaceUpserted { .. }
            | Self::SpaceMemberChanged { .. }
            | Self::UserSettingsChanged { .. }
            | Self::MessageActionInvoked { .. }
            | Self::MessageWidgetCalled { .. }
            | Self::MessageFormSubmitted { .. }
            | Self::AgentSessionControlRequested { .. }
            | Self::AgentAccessChanged { .. }
            | Self::MessageActionAnswered { .. }
            | Self::MessageUpserted { .. }
            | Self::MessageStored { .. }
            | Self::MessageDeleted { .. }
            | Self::ChatHistoryCleared { .. }
            | Self::ReactionChanged { .. }
            | Self::ReadStateChanged { .. } => EventReliability::Lossless,
        }
    }
}

/// Convenient imports for common client consumers.
pub mod prelude {
    pub use crate::{
        AddChatParticipantRequest, AnswerBotChatSettingsRequest, AuthCredential, AuthToken,
        BackendError, BackendResult, BotCapability, BotCapabilityKind, BotChatSettingsControl,
        BotChatSettingsDocument, BotChatSettingsFolder, BotChatSettingsFolderOption,
        BotChatSettingsInfoTone, BotChatSettingsItem, BotChatSettingsProblem,
        BotChatSettingsProblemCode, BotChatSettingsResponse, BotChatSettingsSection,
        BotChatSettingsSelectOption, BotInteractionEvent, BotSettingsValue, ClientBackend,
        ClientCommandError, ClientError, ClientErrorCategory, ClientEvent, ClientEventDelivery,
        ClientFailure, ClientIdentity, ClientRequestError, ClientRunner, ClientStatus, ClientStore,
        ConnectRequest, DEFAULT_COMMAND_QUEUE_CAPACITY, DEFAULT_EVENT_QUEUE_CAPACITY,
        DEFAULT_LOSSLESS_EVENT_QUEUE_CAPACITY, DeleteChatRequest, DeleteMessageRequest,
        DialogFollowMode, DialogNotificationMode, DialogRecord, DialogsPage, DialogsRequest,
        EditMessageRequest, EventReliability, ExternalId, FakeRealtimeAttempt,
        FakeRealtimeConnector, HistoryPage, HistoryRequest, InMemoryBackend, InMemoryStore,
        InlineClient, InlineClientBuilder, InlineClientRuntime, InlineId,
        InvokeBotChatSettingsItemRequest, LosslessEventDelivery, LosslessEventReceiver,
        MessageContent, MessageMutation, MessageRecord, NotificationMode, PeerRef, RandomId,
        ReactRequest, ReadRequest, RealtimeConnectRequest, RealtimeConnectionInfo,
        RealtimeConnector, ReconnectPolicy, RemoveChatParticipantRequest,
        RequestBotChatSettingsRequest, SdkBackend, SdkBackendBuildError, SdkBackendBuilder,
        SdkRealtimeConnector, SendTextOutcome, SendTextRequest, SetMarkedUnreadRequest,
        SpaceMemberRecord, SpaceMemberRole, SpaceRecord, SqliteStore, StoreError, StoreResult,
        StoredReaction, StoredReadState, StoredSession, StoredTransaction, SyncBucketKey,
        SyncBucketPeer, SyncBucketState, SyncConfig, SyncState, TransactionEvent, TransactionId,
        TransactionIdentity, TransactionState, TypingRequest, UpdateChatInfoRequest,
        UpdateDialogFollowModeRequest, UpdateDialogNotificationsRequest, UploadHandle,
        UploadRequest, UserSettingsRecord, VERSION,
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_id_rejects_empty_values() {
        assert_eq!(
            ExternalId::try_new("host-event", " "),
            Err(ClientError::EmptyField { field: "id" })
        );
    }

    #[test]
    fn transaction_identity_records_message_ids() {
        let identity = TransactionIdentity::new(
            TransactionId::try_new("txn-1").unwrap(),
            Some(ExternalId::try_new("host-event", "event-1").unwrap()),
            RandomId::new(42),
        )
        .with_temporary_message_id(-1)
        .with_final_message_id(100);

        assert_eq!(identity.random_id.get(), 42);
        assert_eq!(identity.temporary_message_id.unwrap().get(), -1);
        assert_eq!(identity.final_message_id.unwrap().get(), 100);
    }

    #[test]
    fn typing_is_best_effort() {
        let event = ClientEvent::Typing {
            chat_id: InlineId::new(1),
            user_id: InlineId::new(2),
            is_typing: true,
        };

        assert_eq!(event.reliability(), EventReliability::BestEffort);
    }
}

//! Records, enums and errors that cross the FFI boundary, and their
//! conversions from `inline-client` types.

use inline_client::{
    BackendError, ClientCommandError, ClientErrorCategory, ClientEvent, ClientRequestError,
    ClientStatus, ConversationKind, DialogRecord, DialogsPage, HistoryPage, MediaKind,
    MessageContent, MessageMutation, MessageRecord, StoreError, TransactionState, UserRecord,
};

/// Where the core keeps its data and which Inline server it talks to.
#[derive(Clone, Debug, uniffi::Record)]
pub struct CoreConfig {
    /// Directory for the core's SQLite database. Created when missing.
    pub data_dir: String,
    /// HTTP API base, e.g. `https://api.inline.chat/v1`.
    pub api_base_url: String,
    /// Realtime WebSocket base, e.g. `wss://api.inline.chat/realtime`.
    pub realtime_url: String,
    /// Client name reported to the server, e.g. `inline-android`.
    pub client_name: String,
    /// Client version reported to the server.
    pub client_version: String,
    /// Stable ID for this install, generated once and kept by the host (a
    /// UUID). The server keeps one session per user and device, so two
    /// devices with the same ID sign each other out.
    pub device_id: String,
    /// Optional device name shown in the account's session list.
    pub device_name: Option<String>,
    /// Pinned Inline Protocol server keys. Empty means Inline's production
    /// ring; a custom server publishes its own at `/.well-known/inline-protocol`.
    pub server_keys: Vec<ServerKey>,
}

/// One pinned Inline Protocol server RSA key, as the server publishes it.
#[derive(Clone, Debug, uniffi::Record)]
pub struct ServerKey {
    /// Base64url modulus.
    pub modulus: String,
    /// Base64url exponent.
    pub exponent: String,
    /// Signed decimal fingerprint.
    pub fingerprint: String,
}

/// Result of asking the server to send a login code.
#[derive(Clone, Debug, uniffi::Record)]
pub struct LoginChallenge {
    /// Whether the address already belongs to an account.
    pub existing_user: bool,
    /// Whether sign-up needs an invite code first.
    pub needs_invite_code: bool,
    /// Pass back to `finish_email_login` unchanged.
    pub challenge_token: Option<String>,
}

/// The signed-in account.
#[derive(Clone, Debug, uniffi::Record)]
pub struct Account {
    /// Inline user ID.
    pub user_id: i64,
}

/// Connection and session state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ConnectionStatus {
    /// No connection and no attempt in progress.
    Disconnected,
    /// First connection attempt.
    Connecting,
    /// Connected and syncing or synced.
    Connected,
    /// Lost the connection; retrying.
    Reconnecting,
    /// No stored session; sign in.
    AuthRequired,
    /// The session expired; sign in again.
    AuthExpired,
    /// Signed out on purpose.
    LoggedOut,
    /// The core is stopping.
    ShuttingDown,
}

impl From<ClientStatus> for ConnectionStatus {
    fn from(status: ClientStatus) -> Self {
        match status {
            ClientStatus::Disconnected => Self::Disconnected,
            ClientStatus::Connecting => Self::Connecting,
            ClientStatus::Connected => Self::Connected,
            ClientStatus::Reconnecting => Self::Reconnecting,
            ClientStatus::AuthRequired => Self::AuthRequired,
            ClientStatus::AuthExpired => Self::AuthExpired,
            ClientStatus::LoggedOut => Self::LoggedOut,
            ClientStatus::ShuttingDown => Self::ShuttingDown,
            _ => Self::Disconnected,
        }
    }
}

/// What kind of conversation a dialog is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum DialogKind {
    /// Not known from the cached snapshot.
    Unknown,
    /// One-to-one conversation.
    DirectMessage,
    /// Thread or group chat.
    Chat,
}

/// One row of the chat list.
#[derive(Clone, Debug, uniffi::Record)]
pub struct Dialog {
    /// Inline chat ID.
    pub chat_id: i64,
    /// Conversation kind.
    pub kind: DialogKind,
    /// Title, when the chat has one (direct messages use the peer's name).
    pub title: Option<String>,
    /// The other user of a direct message.
    pub peer_user_id: Option<i64>,
    /// Chat emoji.
    pub emoji: Option<String>,
    /// Parent space.
    pub space_id: Option<i64>,
    /// Latest message ID the server reported.
    pub last_message_id: Option<i64>,
    /// Unread messages.
    pub unread_count: u32,
    /// Pinned in the chat list.
    pub pinned: bool,
    /// Archived.
    pub archived: bool,
}

/// A user referenced by dialogs or messages.
#[derive(Clone, Debug, uniffi::Record)]
pub struct User {
    /// Inline user ID.
    pub user_id: i64,
    /// Preferred display name.
    pub display_name: Option<String>,
    /// Username without `@`.
    pub username: Option<String>,
    /// First name.
    pub first_name: Option<String>,
    /// Last name.
    pub last_name: Option<String>,
    /// Bot account.
    pub is_bot: bool,
}

/// A page of the chat list with the users it mentions.
#[derive(Clone, Debug, uniffi::Record)]
pub struct DialogList {
    /// Dialogs in display order.
    pub dialogs: Vec<Dialog>,
    /// Users referenced by the dialogs.
    pub users: Vec<User>,
    /// Cursor for the next page.
    pub next_cursor: Option<String>,
}

/// Message content kind.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum MessageKind {
    /// Text only.
    Text,
    /// Photo.
    Photo,
    /// Video.
    Video,
    /// File.
    Document,
    /// Voice note.
    Voice,
    /// Content this client version cannot show.
    Unsupported,
}

/// One message.
#[derive(Clone, Debug, uniffi::Record)]
pub struct Message {
    /// Inline chat ID.
    pub chat_id: i64,
    /// Inline message ID.
    pub message_id: i64,
    /// Sender user ID.
    pub sender_id: i64,
    /// Unix seconds.
    pub timestamp: i64,
    /// Sent by the signed-in user.
    pub is_outgoing: bool,
    /// Content kind.
    pub kind: MessageKind,
    /// Text, or the media caption.
    pub text: Option<String>,
    /// Message this one replies to.
    pub reply_to_message_id: Option<i64>,
    /// Unix seconds of the last edit.
    pub edited_at: Option<i64>,
    /// Local send transaction, for matching an optimistic row.
    pub transaction_id: Option<String>,
}

/// A page of history in chronological order.
#[derive(Clone, Debug, uniffi::Record)]
pub struct MessagePage {
    /// Messages, oldest first.
    pub messages: Vec<Message>,
    /// Users referenced by the messages.
    pub users: Vec<User>,
    /// Whether older history exists.
    pub has_more: bool,
    /// Whether a cached page has no gaps, so it can be shown without a fetch.
    pub complete: bool,
}

/// State of an outgoing message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SendState {
    /// Saved locally, not sent yet.
    Queued,
    /// Sent; waiting for the server.
    Sent,
    /// The server accepted it.
    Acked,
    /// Stored with its final ID.
    Completed,
    /// Failed; see the error.
    Failed,
    /// Cancelled.
    Cancelled,
}

impl From<TransactionState> for SendState {
    fn from(state: TransactionState) -> Self {
        match state {
            TransactionState::Queued => Self::Queued,
            TransactionState::Sent => Self::Sent,
            TransactionState::Acked => Self::Acked,
            TransactionState::Completed => Self::Completed,
            TransactionState::Failed => Self::Failed,
            TransactionState::Cancelled => Self::Cancelled,
            _ => Self::Failed,
        }
    }
}

/// Result of sending a message.
#[derive(Clone, Debug, uniffi::Record)]
pub struct SentMessage {
    /// Local transaction ID; matches `Message::transaction_id` and send events.
    pub transaction_id: String,
    /// Final message ID, once known.
    pub message_id: Option<i64>,
    /// Transaction state after this attempt.
    pub state: SendState,
}

impl From<MessageMutation> for SentMessage {
    fn from(mutation: MessageMutation) -> Self {
        Self {
            transaction_id: mutation.transaction.transaction_id.as_str().to_owned(),
            message_id: mutation
                .message_id
                .or(mutation.transaction.final_message_id)
                .map(|id| id.get()),
            state: mutation
                .state
                .map(SendState::from)
                .unwrap_or(SendState::Sent),
        }
    }
}

/// Everything the core tells the host, in commit order, on one callback.
#[derive(Clone, Debug, uniffi::Enum)]
pub enum CoreEvent {
    /// Connection or session state changed.
    StatusChanged {
        /// New status.
        status: ConnectionStatus,
    },
    /// A message was stored (new, edited or reconciled).
    MessageStored {
        /// The stored message.
        message: Message,
    },
    /// A sent message got its server ID.
    MessageIdAssigned {
        /// Chat ID.
        chat_id: i64,
        /// Server message ID.
        message_id: i64,
    },
    /// A message was deleted.
    MessageDeleted {
        /// Chat ID.
        chat_id: i64,
        /// Message ID.
        message_id: i64,
    },
    /// A chat's history was cleared.
    ChatHistoryCleared {
        /// Chat ID.
        chat_id: i64,
    },
    /// A chat or its dialog row changed; re-read it.
    ChatChanged {
        /// Chat ID.
        chat_id: i64,
    },
    /// A chat was removed.
    ChatDeleted {
        /// Chat ID.
        chat_id: i64,
    },
    /// A user changed; re-read it.
    UserChanged {
        /// User ID.
        user_id: i64,
    },
    /// A reaction was added or removed.
    ReactionChanged {
        /// Chat ID.
        chat_id: i64,
        /// Message ID.
        message_id: i64,
        /// Reacting user.
        user_id: i64,
        /// Emoji.
        reaction: String,
        /// Removed rather than added.
        removed: bool,
    },
    /// Read position or unread count changed.
    ReadStateChanged {
        /// Chat ID.
        chat_id: i64,
    },
    /// Someone started or stopped typing.
    Typing {
        /// Chat ID.
        chat_id: i64,
        /// Typing user.
        user_id: i64,
        /// Started rather than stopped.
        is_typing: bool,
    },
    /// An outgoing message changed state.
    SendStateChanged {
        /// Local transaction ID.
        transaction_id: String,
        /// New state.
        state: SendState,
        /// Final message ID, once known.
        message_id: Option<i64>,
    },
    /// An event kind this surface does not model yet.
    Other {
        /// Event name.
        name: String,
    },
}

/// Stable error categories.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum ErrorCategory {
    /// Bad input from the host.
    InvalidInput,
    /// Sign in first.
    AuthRequired,
    /// The session expired.
    AuthExpired,
    /// Sign in again.
    ReloginRequired,
    /// Network failure; retry.
    Network,
    /// Timed out; retry.
    Timeout,
    /// The write may or may not have happened.
    CommitOutcomeUnknown,
    /// Slow down.
    RateLimited,
    /// Client and server disagree on the protocol.
    ProtocolMismatch,
    /// Not found.
    NotFound,
    /// Not allowed.
    PermissionDenied,
    /// Not supported.
    Unsupported,
    /// Conflicting state.
    Conflict,
    /// Internal failure.
    Internal,
}

impl From<ClientErrorCategory> for ErrorCategory {
    fn from(category: ClientErrorCategory) -> Self {
        match category {
            ClientErrorCategory::InvalidInput => Self::InvalidInput,
            ClientErrorCategory::AuthRequired => Self::AuthRequired,
            ClientErrorCategory::AuthExpired => Self::AuthExpired,
            ClientErrorCategory::ReloginRequired => Self::ReloginRequired,
            ClientErrorCategory::Network => Self::Network,
            ClientErrorCategory::Timeout => Self::Timeout,
            ClientErrorCategory::CommitOutcomeUnknown => Self::CommitOutcomeUnknown,
            ClientErrorCategory::RateLimited => Self::RateLimited,
            ClientErrorCategory::ProtocolMismatch => Self::ProtocolMismatch,
            ClientErrorCategory::NotFound => Self::NotFound,
            ClientErrorCategory::PermissionDenied => Self::PermissionDenied,
            ClientErrorCategory::Unsupported => Self::Unsupported,
            ClientErrorCategory::Conflict => Self::Conflict,
            _ => Self::Internal,
        }
    }
}

/// Errors returned to the host.
#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum CoreError {
    /// The request failed.
    #[error("{message}")]
    Failed {
        /// Stable category for handling.
        category: ErrorCategory,
        /// Redacted message.
        message: String,
        /// Server-requested wait, when rate limited.
        retry_after_seconds: Option<u64>,
    },
    /// The core was shut down.
    #[error("the Inline core is shut down")]
    Closed,
}

impl CoreError {
    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self::Failed {
            category: ErrorCategory::Internal,
            message: message.into(),
            retry_after_seconds: None,
        }
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::Failed {
            category: ErrorCategory::InvalidInput,
            message: message.into(),
            retry_after_seconds: None,
        }
    }
}

impl From<BackendError> for CoreError {
    fn from(error: BackendError) -> Self {
        Self::Failed {
            category: error.category.into(),
            message: error.message,
            retry_after_seconds: error.retry_after_seconds,
        }
    }
}

impl From<ClientRequestError> for CoreError {
    fn from(error: ClientRequestError) -> Self {
        match error {
            ClientRequestError::Backend(error) => error.into(),
            ClientRequestError::Command(ClientCommandError::Closed) => Self::Closed,
            other => Self::internal(other.to_string()),
        }
    }
}

impl From<StoreError> for CoreError {
    fn from(error: StoreError) -> Self {
        Self::Failed {
            category: error.category.into(),
            message: error.message,
            retry_after_seconds: None,
        }
    }
}

pub(crate) fn dialog(record: &DialogRecord) -> Dialog {
    Dialog {
        chat_id: record.chat_id.get(),
        kind: match record.kind {
            ConversationKind::DirectMessage => DialogKind::DirectMessage,
            ConversationKind::Chat => DialogKind::Chat,
            _ => DialogKind::Unknown,
        },
        title: record.title.clone(),
        peer_user_id: record.peer_user_id.map(|id| id.get()),
        emoji: record.emoji.clone(),
        space_id: record.space_id.map(|id| id.get()),
        last_message_id: record.last_message_id.map(|id| id.get()),
        unread_count: record.unread_count.unwrap_or(0),
        pinned: record.pinned.unwrap_or(false),
        archived: record.archived.unwrap_or(false),
    }
}

pub(crate) fn user(record: &UserRecord) -> User {
    User {
        user_id: record.user_id.get(),
        display_name: record.display_name.clone(),
        username: record.username.clone(),
        first_name: record.first_name.clone(),
        last_name: record.last_name.clone(),
        is_bot: record.is_bot.unwrap_or(false),
    }
}

pub(crate) fn dialog_list(page: DialogsPage) -> DialogList {
    DialogList {
        dialogs: page.dialogs.iter().map(dialog).collect(),
        users: page.users.iter().map(user).collect(),
        next_cursor: page.next_cursor,
    }
}

pub(crate) fn message(record: &MessageRecord) -> Message {
    let (kind, text) = match &record.content {
        MessageContent::Text { text } => (MessageKind::Text, Some(text.clone())),
        MessageContent::Media { kind, caption, .. } => (
            match kind {
                MediaKind::Photo => MessageKind::Photo,
                MediaKind::Video => MessageKind::Video,
                MediaKind::Document => MessageKind::Document,
                MediaKind::Voice => MessageKind::Voice,
                _ => MessageKind::Unsupported,
            },
            caption.clone(),
        ),
        _ => (MessageKind::Unsupported, None),
    };
    Message {
        chat_id: record.chat_id.get(),
        message_id: record.message_id.get(),
        sender_id: record.sender_id.get(),
        timestamp: record.timestamp,
        is_outgoing: record.is_outgoing,
        kind,
        text,
        reply_to_message_id: record.reply_to_message_id.map(|id| id.get()),
        edited_at: record.metadata.edit_timestamp,
        transaction_id: record
            .transaction
            .as_ref()
            .map(|transaction| transaction.transaction_id.as_str().to_owned()),
    }
}

pub(crate) fn message_page(page: HistoryPage) -> MessagePage {
    MessagePage {
        messages: page.messages.iter().map(message).collect(),
        users: page.users.iter().map(user).collect(),
        has_more: page.has_more,
        complete: page.complete,
    }
}

pub(crate) fn event(event: &ClientEvent) -> CoreEvent {
    match event {
        ClientEvent::StatusChanged { status, .. } => CoreEvent::StatusChanged {
            status: (*status).into(),
        },
        ClientEvent::MessageStored { message: record } => CoreEvent::MessageStored {
            message: message(record),
        },
        ClientEvent::MessageUpserted {
            chat_id,
            message_id,
        } => CoreEvent::MessageIdAssigned {
            chat_id: chat_id.get(),
            message_id: message_id.get(),
        },
        ClientEvent::MessageDeleted {
            chat_id,
            message_id,
        } => CoreEvent::MessageDeleted {
            chat_id: chat_id.get(),
            message_id: message_id.get(),
        },
        ClientEvent::ChatHistoryCleared { chat_id, .. } => CoreEvent::ChatHistoryCleared {
            chat_id: chat_id.get(),
        },
        ClientEvent::ChatUpserted { chat_id }
        | ClientEvent::UserAddedToChat { chat_id }
        | ClientEvent::ChatParticipantsChanged { chat_id } => CoreEvent::ChatChanged {
            chat_id: chat_id.get(),
        },
        ClientEvent::ChatDeleted { chat_id } | ClientEvent::UserRemovedFromChat { chat_id } => {
            CoreEvent::ChatDeleted {
                chat_id: chat_id.get(),
            }
        }
        ClientEvent::UserUpserted { user_id } => CoreEvent::UserChanged {
            user_id: user_id.get(),
        },
        ClientEvent::ReactionChanged {
            chat_id,
            message_id,
            user_id,
            reaction,
            removed,
        } => CoreEvent::ReactionChanged {
            chat_id: chat_id.get(),
            message_id: message_id.get(),
            user_id: user_id.get(),
            reaction: reaction.clone(),
            removed: *removed,
        },
        ClientEvent::ReadStateChanged { chat_id } => CoreEvent::ReadStateChanged {
            chat_id: chat_id.get(),
        },
        ClientEvent::Typing {
            chat_id,
            user_id,
            is_typing,
        } => CoreEvent::Typing {
            chat_id: chat_id.get(),
            user_id: user_id.get(),
            is_typing: *is_typing,
        },
        ClientEvent::TransactionChanged(transaction) => CoreEvent::SendStateChanged {
            transaction_id: transaction.identity.transaction_id.as_str().to_owned(),
            state: transaction.state.into(),
            message_id: transaction.identity.final_message_id.map(|id| id.get()),
        },
        other => CoreEvent::Other {
            name: event_name(other).to_owned(),
        },
    }
}

fn event_name(event: &ClientEvent) -> &'static str {
    match event {
        ClientEvent::BotInteraction(_) => "bot_interaction",
        ClientEvent::SpaceUpserted { .. } => "space_upserted",
        ClientEvent::SpaceMemberChanged { .. } => "space_member_changed",
        ClientEvent::UserSettingsChanged { .. } => "user_settings_changed",
        ClientEvent::MessageActionInvoked { .. } => "message_action_invoked",
        ClientEvent::MessageWidgetCalled { .. } => "message_widget_called",
        ClientEvent::MessageFormSubmitted { .. } => "message_form_submitted",
        ClientEvent::AgentSessionControlRequested { .. } => "agent_session_control_requested",
        ClientEvent::AgentAccessChanged { .. } => "agent_access_changed",
        ClientEvent::MessageActionAnswered { .. } => "message_action_answered",
        ClientEvent::UserStatusChanged { .. } => "user_status_changed",
        ClientEvent::BotPresenceChanged { .. } => "bot_presence_changed",
        ClientEvent::NewMessageNotification { .. } => "new_message_notification",
        _ => "unknown",
    }
}

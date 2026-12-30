//! Native Inline client request and record types.
//!
//! These are first-class Inline concepts. Bridge protocol envelopes, HTTP
//! routes, adapter DTOs, and process-management details belong in adapter
//! adapter crates, not in `inline-client`.

use std::fmt;

use inline_sdk::{InlineProtocolAuthorization, InlineProtocolPublicKey};
use serde::{Deserialize, Serialize};

use crate::{
    ClientError, ClientFailure, ClientStatus, ExternalId, InlineId, RandomId, TransactionIdentity,
    TransactionState, validate_token,
};

/// Secret bearer-style auth token accepted by the client connect command.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AuthToken(String);

impl AuthToken {
    /// Maximum token length in bytes.
    pub const MAX_LEN: usize = 8192;

    /// Creates a validated auth token.
    pub fn try_new(value: impl AsRef<str>) -> Result<Self, ClientError> {
        Ok(Self(
            validate_token("auth_token", value.as_ref(), Self::MAX_LEN)?.to_owned(),
        ))
    }

    /// Exposes the token for transport/auth code.
    ///
    /// Callers should avoid logging this value.
    pub fn expose_secret(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for AuthToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("AuthToken(\"[redacted]\")")
    }
}

/// Credential supplied during client connect.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
pub enum AuthCredential {
    /// Existing Inline access token.
    AccessToken {
        /// Secret access token.
        token: AuthToken,
    },
    /// Inline Protocol V3 credentials. The temporary key is the sole
    /// application-session authority; the permanent key exists only to bind a
    /// replacement after a server restart.
    InlineProtocolV3 {
        /// Long-lived account authorization used only for temporary-key binding.
        permanent: InlineProtocolAuthorization,
        /// Short-lived application-session authorization.
        temporary: InlineProtocolAuthorization,
        /// Pinned public key ring used for one-shot temporary-key regeneration.
        public_keys: Vec<InlineProtocolPublicKey>,
    },
}

impl AuthCredential {
    /// Returns the access token only when bearer/V2 owns the session.
    pub fn access_token(&self) -> Option<&AuthToken> {
        match self {
            Self::AccessToken { token } => Some(token),
            Self::InlineProtocolV3 { .. } => None,
        }
    }
}

impl fmt::Debug for AuthCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AccessToken { .. } => f
                .debug_struct("AccessToken")
                .field("token", &"[redacted]")
                .finish(),
            Self::InlineProtocolV3 {
                permanent,
                temporary,
                public_keys,
            } => f
                .debug_struct("InlineProtocolV3")
                .field("permanent", permanent)
                .field("temporary", temporary)
                .field("public_key_count", &public_keys.len())
                .finish(),
        }
    }
}

/// Inline peer reference used by client operations.
#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PeerRef {
    /// Direct-message peer by user ID.
    User {
        /// Inline user ID.
        user_id: InlineId,
    },
    /// Chat peer by chat ID.
    Chat {
        /// Inline chat ID.
        chat_id: InlineId,
    },
    /// Thread peer by thread ID, used by existing Inline APIs that expose threads.
    Thread {
        /// Inline thread ID.
        thread_id: InlineId,
    },
}

/// Request to connect or reconnect the client.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectRequest {
    /// Auth credential.
    pub auth: AuthCredential,
    /// Optional account/store namespace chosen by the host.
    pub account_namespace: Option<String>,
    /// Controls whether a brand-new durable store exposes existing account
    /// history to the event consumer during its first synchronization.
    #[serde(default)]
    pub initial_event_policy: InitialEventPolicy,
}

/// First-synchronization delivery policy for a durable client store.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InitialEventPolicy {
    /// Preserve the normal client behavior and deliver committed history.
    #[default]
    ReplayExisting,
    /// Seed the exact durable cursor without exposing pre-seed history. Once a
    /// cursor exists, reconnects resume normally and never suppress new work.
    StartAfterCurrent,
    /// Like `StartAfterCurrent`, but takes the server's current position
    /// without reading the history at all. The store starts with no chats,
    /// users or dialogs; the host fetches what it needs on demand.
    StartAtCurrentPosition,
}

impl ConnectRequest {
    /// Creates a connect request.
    pub fn new(auth: AuthCredential) -> Self {
        Self {
            auth,
            account_namespace: None,
            initial_event_policy: InitialEventPolicy::default(),
        }
    }

    /// Sets the account/store namespace.
    pub fn with_account_namespace(mut self, namespace: impl Into<String>) -> Self {
        self.account_namespace = Some(namespace.into());
        self
    }

    /// Seeds a brand-new store at the current exact server cursor before
    /// enabling event delivery.
    pub fn start_after_current(mut self) -> Self {
        self.initial_event_policy = InitialEventPolicy::StartAfterCurrent;
        self
    }

    /// Starts a brand-new store at the server's current position without
    /// reading existing history (see `InitialEventPolicy::StartAtCurrentPosition`).
    pub fn start_at_current_position(mut self) -> Self {
        self.initial_event_policy = InitialEventPolicy::StartAtCurrentPosition;
        self
    }
}

impl fmt::Debug for ConnectRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConnectRequest")
            .field("auth", &self.auth)
            .field(
                "account_namespace",
                &self.account_namespace.as_ref().map(|_| "[redacted]"),
            )
            .field("initial_event_policy", &self.initial_event_policy)
            .finish()
    }
}

/// Contact method used for client-owned Inline login.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthContactKind {
    /// Email code login.
    Email,
    /// SMS code login.
    Phone,
}

impl AuthContactKind {
    /// Returns the stable wire string for this contact kind.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Email => "email",
            Self::Phone => "phone",
        }
    }
}

/// Request to send an Inline login code.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthStartRequest {
    /// Contact address or phone number.
    pub contact: String,
    /// Contact kind.
    pub kind: AuthContactKind,
    /// Optional human-readable device name.
    pub device_name: Option<String>,
}

impl fmt::Debug for AuthStartRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthStartRequest")
            .field("contact", &"[redacted]")
            .field("kind", &self.kind)
            .field("device_name", &self.device_name)
            .finish()
    }
}

/// Response from sending an Inline login code.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthStartResult {
    /// Whether the contact belongs to an existing user.
    pub existing_user: bool,
    /// Whether the flow needs an invite code before login can continue.
    pub needs_invite_code: bool,
    /// Opaque challenge token required by some email verification flows.
    pub challenge_token: Option<String>,
}

impl fmt::Debug for AuthStartResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthStartResult")
            .field("existing_user", &self.existing_user)
            .field("needs_invite_code", &self.needs_invite_code)
            .field(
                "challenge_token",
                &self.challenge_token.as_ref().map(|_| "[redacted]"),
            )
            .finish()
    }
}

/// Request to verify an Inline login code.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthVerifyRequest {
    /// Contact address or phone number used in the start step.
    pub contact: String,
    /// Contact kind.
    pub kind: AuthContactKind,
    /// Verification code from email or SMS.
    pub code: String,
    /// Opaque email challenge token from the start step, when present.
    pub challenge_token: Option<String>,
    /// Optional human-readable device name.
    pub device_name: Option<String>,
    /// Optional account/store namespace chosen by the host.
    pub account_namespace: Option<String>,
}

impl fmt::Debug for AuthVerifyRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthVerifyRequest")
            .field("contact", &"[redacted]")
            .field("kind", &self.kind)
            .field("code", &"[redacted]")
            .field(
                "challenge_token",
                &self.challenge_token.as_ref().map(|_| "[redacted]"),
            )
            .field("device_name", &self.device_name)
            .field(
                "account_namespace",
                &self.account_namespace.as_ref().map(|_| "[redacted]"),
            )
            .finish()
    }
}

/// Response from verifying an Inline login code.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuthVerifyResult {
    /// Verified Inline user ID.
    pub user_id: InlineId,
    /// Account/store namespace persisted by the client.
    pub account_namespace: String,
    /// Updated client status after persisting the session.
    pub status: ClientStatusSnapshot,
}

impl fmt::Debug for AuthVerifyResult {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AuthVerifyResult")
            .field("user_id", &self.user_id)
            .field("account_namespace", &"[redacted]")
            .field("status", &self.status)
            .finish()
    }
}

/// Request to list dialogs.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DialogsRequest {
    /// Optional page size.
    pub limit: Option<u32>,
    /// Optional opaque pagination cursor.
    pub cursor: Option<String>,
    /// Ordering contract used for this traversal.
    #[serde(default)]
    pub order: DialogsOrder,
}

/// Dialog traversal ordering.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DialogsOrder {
    /// User-facing recent-activity order. Offset cursors can shift while chats
    /// are active and should not be used for full reconciliation scans.
    #[default]
    RecentActivity,
    /// Stable chat-ID keyset order for mutation-safe reconciliation scans.
    StableChatId,
}

/// Request to fetch chat history.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Optional page size.
    pub limit: Option<u32>,
    /// Optional exclusive upper message bound.
    pub before_message_id: Option<InlineId>,
    /// Optional exclusive lower message bound for newer-message startup catch-up.
    pub after_message_id: Option<InlineId>,
}

/// Request to fetch chat participants.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatParticipantsRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
}

/// Request to add a user to an Inline chat.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddChatParticipantRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Inline user ID to add.
    pub user_id: InlineId,
}

/// Request to remove a user from an Inline chat.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoveChatParticipantRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Inline user ID to remove.
    pub user_id: InlineId,
}

/// Request to update mutable Inline chat metadata.
///
/// `None` leaves a field unchanged. An empty emoji clears the current icon.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateChatInfoRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Replacement title, when changing it.
    pub title: Option<String>,
    /// Replacement emoji, or an empty string to clear it.
    pub emoji: Option<String>,
}

/// Request to delete an Inline chat when the authenticated user is allowed to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteChatRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
}

/// User participant supplied when creating an Inline chat.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCreateParticipant {
    /// Inline user ID.
    pub user_id: InlineId,
}

impl From<InlineId> for ChatCreateParticipant {
    fn from(user_id: InlineId) -> Self {
        Self { user_id }
    }
}

/// Request to create or open a direct message chat.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateDmRequest {
    /// Inline user ID to chat with.
    pub user_id: InlineId,
}

/// Request to create a regular Inline thread chat.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateThreadRequest {
    /// Optional explicit title.
    pub title: Option<String>,
    /// Optional parent space ID.
    pub space_id: Option<InlineId>,
    /// Optional description.
    pub description: Option<String>,
    /// Optional emoji/icon.
    pub emoji: Option<String>,
    /// Whether everyone in the parent space can access the chat.
    pub is_public: bool,
    /// Direct child participants.
    #[serde(default)]
    pub participants: Vec<ChatCreateParticipant>,
}

/// Request to create a child Inline thread, optionally anchored to a message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateReplyThreadRequest {
    /// Required parent chat for inherited access and navigation.
    pub parent_chat_id: InlineId,
    /// Optional parent message anchor. When set, this is a reply thread.
    pub parent_message_id: Option<InlineId>,
    /// Optional explicit title.
    pub title: Option<String>,
    /// Optional description.
    pub description: Option<String>,
    /// Optional emoji/icon.
    pub emoji: Option<String>,
    /// Direct child participants.
    #[serde(default)]
    pub participants: Vec<ChatCreateParticipant>,
    /// Optional Agent target and execution preset for this new, independent Chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_context: Option<AgentThreadContext>,
}

/// Request for the message an Inline reply thread hangs off.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyThreadAnchorRequest {
    /// The reply thread's own chat.
    pub chat_id: InlineId,
}

/// The message an Inline reply thread hangs off.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyThreadAnchor {
    /// The reply thread's own chat.
    pub chat_id: InlineId,
    /// Chat that holds the anchor message.
    pub parent_chat_id: InlineId,
    /// Message the thread replies to.
    pub parent_message_id: InlineId,
}

/// Answer to [`ReplyThreadAnchorRequest`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyThreadAnchorResult {
    /// `None` when the chat isn't a reply thread, or its parent isn't visible
    /// to this account.
    #[serde(default)]
    pub anchor: Option<ReplyThreadAnchor>,
}

/// Notification behavior for one outgoing message.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SendNotificationMode {
    /// Deliver the message with normal notification behavior.
    #[default]
    Normal,
    /// Deliver the message without notifying participants.
    Silent,
}

/// Request to send a text message.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendTextRequest {
    /// Target peer.
    pub peer: PeerRef,
    /// Message text.
    pub text: String,
    /// Explicit message entities using UTF-16 offsets in text or caption.
    #[serde(default, deserialize_with = "deserialize_entities")]
    pub entities: Vec<MessageEntityRecord>,
    /// Optional host-provided idempotency key.
    pub external_id: Option<ExternalId>,
    /// Optional deterministic random ID supplied by the host.
    pub random_id: Option<RandomId>,
    /// Optional reply target.
    pub reply_to_message_id: Option<InlineId>,
    /// Whether the server should parse supported Markdown into message entities.
    #[serde(default)]
    pub parse_markdown: bool,
    /// Notification behavior for this message.
    #[serde(default)]
    pub notification_mode: SendNotificationMode,
}

impl SendTextRequest {
    /// Creates a text-send request.
    pub fn new(peer: PeerRef, text: impl Into<String>) -> Self {
        Self {
            peer,
            text: text.into(),
            entities: Vec::new(),
            external_id: None,
            random_id: None,
            reply_to_message_id: None,
            parse_markdown: false,
            notification_mode: SendNotificationMode::Normal,
        }
    }
}

impl fmt::Debug for SendTextRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SendTextRequest")
            .field("peer", &self.peer)
            .field("text_len", &self.text.len())
            .field("entity_count", &self.entities.len())
            .field("external_id", &self.external_id)
            .field("random_id", &self.random_id)
            .field("reply_to_message_id", &self.reply_to_message_id)
            .field("parse_markdown", &self.parse_markdown)
            .field("notification_mode", &self.notification_mode)
            .finish()
    }
}

/// Request to edit a text message.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EditMessageRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Inline message ID.
    pub message_id: InlineId,
    /// Replacement message text.
    pub text: String,
    /// Explicit message entities using UTF-16 offsets in text or caption.
    #[serde(default, deserialize_with = "deserialize_entities")]
    pub entities: Vec<MessageEntityRecord>,
    /// Optional host-provided idempotency key.
    pub external_id: Option<ExternalId>,
    /// Whether the server should parse supported Markdown into message entities.
    #[serde(default)]
    pub parse_markdown: bool,
}

/// Bot-authored interactive action attached to a message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageActionButton {
    /// Stable bot-defined action identifier.
    pub action_id: String,
    /// Short label rendered on the button.
    pub text: String,
    /// Behavior invoked by the button.
    pub kind: MessageActionKind,
}

/// Behavior for an interactive message action.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum MessageActionKind {
    /// Notify the bot and include opaque callback data.
    Callback {
        /// Opaque bot-defined data, bounded by the Inline service.
        data: Vec<u8>,
    },
    /// Copy text locally without invoking the bot.
    CopyText {
        /// Text copied by the client.
        text: String,
    },
}

/// One horizontal row of message action buttons.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageActionRow {
    /// Buttons in display order.
    pub actions: Vec<MessageActionButton>,
}

/// Interactive actions attached to a message.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageActions {
    /// Rows in display order. An empty list clears actions during an edit.
    pub rows: Vec<MessageActionRow>,
}

/// Request to send text with interactive bot actions atomically.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendInteractiveTextRequest {
    /// Normal text-send fields and idempotency identity.
    pub message: SendTextRequest,
    /// Actions attached to the resulting message.
    pub actions: MessageActions,
}

/// Request to edit message text and replace or clear interactive actions.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EditInteractiveMessageRequest {
    /// Normal text-edit fields.
    pub message: EditMessageRequest,
    /// Replacement actions. Empty rows clear all existing actions.
    pub actions: MessageActions,
}

impl fmt::Debug for EditMessageRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EditMessageRequest")
            .field("chat_id", &self.chat_id)
            .field("message_id", &self.message_id)
            .field("text_len", &self.text.len())
            .field("entity_count", &self.entities.len())
            .field("external_id", &self.external_id)
            .field("parse_markdown", &self.parse_markdown)
            .finish()
    }
}

/// Request to delete or unsend a message.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteMessageRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Inline message ID.
    pub message_id: InlineId,
    /// Optional host-provided idempotency key.
    pub external_id: Option<ExternalId>,
}

/// Request to add or remove a reaction.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReactRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Inline message ID.
    pub message_id: InlineId,
    /// Reaction key, usually an emoji.
    pub reaction: String,
    /// Whether to remove instead of add the reaction.
    pub remove: bool,
    /// Optional host-provided idempotency key.
    pub external_id: Option<ExternalId>,
}

/// Request to mark messages read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Highest message ID to mark read, when known.
    pub max_message_id: Option<InlineId>,
}

/// Pins or unpins one message for everyone in a chat.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PinMessageRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Inline-local message ID.
    pub message_id: InlineId,
    /// Whether to remove the pin instead of adding it.
    #[serde(default)]
    pub unpin: bool,
}

/// Request to set the explicit marked-unread state for a chat.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetMarkedUnreadRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Whether the chat should be explicitly marked unread.
    pub unread: bool,
}

/// Request to pin or unpin a chat in the authenticated user's chat list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetDialogPinnedRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Whether the chat is pinned. Inline also unarchives a chat it pins.
    pub pinned: bool,
}

/// Request to archive or unarchive a chat in the authenticated user's chat list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetDialogArchivedRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Whether the chat is archived.
    pub archived: bool,
}

/// Request to set or clear a per-dialog notification override.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateDialogNotificationsRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Explicit mode, or `None` to inherit the account-wide setting.
    pub mode: Option<DialogNotificationMode>,
}

/// Request to set the authenticated user's native reply-thread follow mode.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateDialogFollowModeRequest {
    /// Inline chat/thread ID.
    pub chat_id: InlineId,
    /// Explicit native follow mode.
    pub mode: DialogFollowMode,
}

/// Request to set typing state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TypingRequest {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Whether the current user is typing.
    pub is_typing: bool,
}

/// Response to a previously invoked bot message action.
///
/// The interaction ID comes from [`crate::ClientEvent::MessageActionInvoked`].
/// A toast is optional so callers can acknowledge an action without presenting
/// additional UI.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnswerMessageActionRequest {
    /// Server interaction ID to answer.
    pub interaction_id: InlineId,
    /// Optional short toast shown to the user who invoked the action.
    pub toast: Option<String>,
}

/// Request to upload and send media.
///
/// Raw bytes are intentionally passed as a separate argument to
/// [`crate::InlineClient::send_media`] so paths and transport-specific upload
/// bodies do not become part of the reusable request type.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadRequest {
    /// Target peer.
    pub peer: PeerRef,
    /// Inline media kind requested by the host.
    pub kind: MediaKind,
    /// Optional original file name.
    pub file_name: Option<String>,
    /// Optional MIME type.
    pub mime_type: Option<String>,
    /// Optional content length in bytes.
    pub size_bytes: Option<u64>,
    /// Optional caption.
    pub caption: Option<String>,
    /// Explicit message entities using UTF-16 offsets in text or caption.
    #[serde(default, deserialize_with = "deserialize_entities")]
    pub entities: Vec<MessageEntityRecord>,
    /// Optional media width in pixels.
    pub width: Option<u32>,
    /// Optional media height in pixels.
    pub height: Option<u32>,
    /// Optional media duration in milliseconds.
    pub duration_ms: Option<u64>,
    /// Optional host-provided idempotency key.
    pub external_id: Option<ExternalId>,
    /// Optional deterministic random ID supplied by the host.
    pub random_id: Option<RandomId>,
    /// Optional reply target.
    pub reply_to_message_id: Option<InlineId>,
    /// How Inline presents the media: sticker, animation or voice waveform.
    #[serde(flatten)]
    pub details: UploadMediaDetails,
}

/// Presentation details for an upload. Everything defaults to a plain upload.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadMediaDetails {
    /// Send the photo as a sticker.
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_sticker: bool,
    /// Upload the video as an animation (a GIF): looped and silent.
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_animated: bool,
    /// Send it without an alert.
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_silent: bool,
    /// Voice waveform, one byte (0-255) per sample. Inline keeps up to 2048.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waveform: Option<Vec<u8>>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl fmt::Debug for UploadRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UploadRequest")
            .field("peer", &self.peer)
            .field("kind", &self.kind)
            .field("file_name", &self.file_name)
            .field("mime_type", &self.mime_type)
            .field("size_bytes", &self.size_bytes)
            .field("caption_len", &self.caption.as_ref().map(String::len))
            .field("entity_count", &self.entities.len())
            .field("width", &self.width)
            .field("height", &self.height)
            .field("duration_ms", &self.duration_ms)
            .field("external_id", &self.external_id)
            .field("random_id", &self.random_id)
            .field("reply_to_message_id", &self.reply_to_message_id)
            .field("details", &self.details)
            .finish()
    }
}

/// Encoded raster thumbnail accompanying a media upload.
#[derive(Clone, PartialEq, Eq)]
pub struct UploadThumbnail {
    /// Encoded raster image bytes.
    pub bytes: Vec<u8>,
    /// Safe file name sent to Inline.
    pub file_name: String,
    /// Raster image MIME type.
    pub mime_type: String,
}

impl fmt::Debug for UploadThumbnail {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("UploadThumbnail")
            .field("bytes_len", &self.bytes.len())
            .field("file_name", &self.file_name)
            .field("mime_type", &self.mime_type)
            .finish()
    }
}

/// Snapshot returned by status APIs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientStatusSnapshot {
    /// Current client status.
    pub status: ClientStatus,
    /// Optional redacted failure.
    pub failure: Option<ClientFailure>,
}

impl ClientStatusSnapshot {
    /// Creates a status snapshot.
    pub fn current(status: ClientStatus) -> Self {
        Self {
            status,
            failure: None,
        }
    }
}

/// Authoritative source conversation identity, independent of its audience.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationKind {
    /// Older cache records or partial data have not established a source peer.
    #[default]
    Unknown,
    /// Source peer addresses one other user.
    DirectMessage,
    /// Source peer addresses an ordinary chat, including child threads.
    Chat,
}

/// Dialog item returned by the client.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DialogRecord {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Source conversation identity; never inferred from participant count.
    #[serde(default)]
    pub kind: ConversationKind,
    /// Whether nullable structural fields came from a complete source snapshot.
    #[serde(default)]
    pub structure_known: bool,
    /// Chat bucket sequence covered by the structural snapshot, when supplied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structure_seq: Option<i32>,
    /// Source description; absent in a known snapshot means explicitly cleared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Other user ID when this dialog is a direct message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_user_id: Option<InlineId>,
    /// Display title, when known.
    pub title: Option<String>,
    /// Chat emoji/icon, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emoji: Option<String>,
    /// Last known message ID, when known.
    pub last_message_id: Option<InlineId>,
    /// Highest message ID currently stored by `inline-client`, when known.
    pub synced_through_message_id: Option<InlineId>,
    /// Unread count, when known.
    pub unread_count: Option<u32>,
    /// Parent Inline space ID, when this chat belongs to a space.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub space_id: Option<InlineId>,
    /// Structural parent chat when this dialog is a linked subthread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_chat_id: Option<InlineId>,
    /// Parent message anchor when this dialog is a reply thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_message_id: Option<InlineId>,
    /// Optional Agent target and execution preset owned by this Chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_context: Option<AgentThreadContext>,
    /// Whether the chat is visible to all eligible members of its parent space.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_public: Option<bool>,
    /// Whether the dialog is archived.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,
    /// Whether the dialog is pinned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned: Option<bool>,
    /// Whether the dialog belongs to the stable sidebar inbox.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open: Option<bool>,
    /// Whether the dialog is hidden from normal chat lists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_list_hidden: Option<bool>,
    /// Stable fractional normal-list order, when assigned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub order: Option<String>,
    /// Stable fractional pinned-list order, when assigned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_order: Option<String>,
    /// Per-dialog notification override, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification_mode: Option<DialogNotificationMode>,
    /// Reply-thread follow mode, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_mode: Option<DialogFollowMode>,
    /// Ordered pinned message IDs, newest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned_message_ids: Vec<InlineId>,
}

impl DialogRecord {
    /// Creates an empty dialog record for a chat ID.
    pub fn new(chat_id: InlineId) -> Self {
        Self {
            chat_id,
            kind: ConversationKind::Unknown,
            structure_known: false,
            structure_seq: None,
            description: None,
            peer_user_id: None,
            title: None,
            emoji: None,
            last_message_id: None,
            synced_through_message_id: None,
            unread_count: None,
            space_id: None,
            parent_chat_id: None,
            parent_message_id: None,
            agent_context: None,
            is_public: None,
            archived: None,
            pinned: None,
            open: None,
            chat_list_hidden: None,
            order: None,
            pinned_order: None,
            notification_mode: None,
            follow_mode: None,
            pinned_message_ids: Vec::new(),
        }
    }
}

/// One Chat's fixed Agent target and optional provider-native execution preset.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentThreadContext {
    /// Backing Inline bot account.
    pub bot_user_id: InlineId,
    /// Optional Skilled Agent profile owned by the backing bot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<InlineId>,
    /// Optional Project, Model, and Reasoning selections.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configuration: Option<AgentThreadConfiguration>,
}

/// Provider-owned selections applied natively before a Chat turn starts.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentThreadConfiguration {
    /// Opaque project/workspace identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    /// Opaque provider model identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    /// Opaque provider reasoning-effort identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort_id: Option<String>,
}

/// Per-dialog notification override.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DialogNotificationMode {
    /// Notify for all messages.
    All,
    /// Notify only for mentions.
    Mentions,
    /// Do not notify for this dialog.
    None,
}

/// Reply-thread automatic surfacing policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DialogFollowMode {
    /// Automatically surface activity from this reply thread.
    Following,
    /// Explicitly opt out of automatic surfacing for ordinary activity.
    Unfollowed,
}

/// A page of dialogs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DialogsPage {
    /// Dialogs in display order.
    pub dialogs: Vec<DialogRecord>,
    /// Users referenced by dialogs/messages in this page.
    #[serde(default)]
    pub users: Vec<UserRecord>,
    /// Opaque cursor for the next page.
    pub next_cursor: Option<String>,
}

/// User profile summary returned by the client.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserRecord {
    /// Inline user ID.
    pub user_id: InlineId,
    /// Display name suitable for host-visible user profiles.
    pub display_name: Option<String>,
    /// Username, when available.
    pub username: Option<String>,
    /// First name, when available.
    pub first_name: Option<String>,
    /// Last name, when available.
    pub last_name: Option<String>,
    /// Profile/avatar CDN URL, when Inline exposes one.
    pub avatar_url: Option<String>,
    /// Whether this user is a bot.
    pub is_bot: Option<bool>,
}

/// Durable Inline space summary.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceRecord {
    /// Inline space ID.
    pub space_id: InlineId,
    /// Space display name.
    pub name: String,
    /// Whether the authenticated user created the space.
    pub creator: bool,
    /// Unix timestamp when the space was created.
    pub date: i64,
    /// Whether this is a public community space.
    pub is_public: Option<bool>,
    /// Authoritative realtime sequence captured with this space snapshot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<i32>,
    /// Whether the space uses grid layout, when the setting has been loaded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_enabled: Option<bool>,
    /// Space photo download URL. It is signed and expires; use
    /// `photo_file_unique_id` to tell photos apart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub photo_url: Option<String>,
    /// Stable identity of the space photo's file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub photo_file_unique_id: Option<String>,
}

/// Inline space membership role.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpaceMemberRole {
    /// Space owner.
    Owner,
    /// Space administrator.
    Admin,
    /// Regular space member.
    Member,
}

/// Durable Inline space member state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceMemberRecord {
    /// Inline space ID.
    pub space_id: InlineId,
    /// Inline user ID.
    pub user_id: InlineId,
    /// Membership role, when supplied by the server.
    pub role: Option<SpaceMemberRole>,
    /// Unix timestamp when the user joined.
    pub date: i64,
    /// Whether the member may access public chats in this space.
    pub can_access_public_chats: bool,
}

/// Global notification policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationMode {
    /// Notify for all messages.
    All,
    /// Disable notifications.
    None,
    /// Notify for mentions.
    Mentions,
    /// Notify only for important messages.
    ImportantOnly,
    /// Notify only for direct mentions.
    OnlyMentions,
}

/// Durable user notification settings relevant to generic clients.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserSettingsRecord {
    /// Global notification mode, when set.
    pub notification_mode: Option<NotificationMode>,
    /// Whether notification sounds are disabled.
    pub silent: Option<bool>,
    /// Whether zen mode requires a mention.
    pub zen_mode_requires_mention: Option<bool>,
    /// Whether zen mode uses default rules.
    pub zen_mode_uses_default_rules: Option<bool>,
    /// Custom zen-mode rules.
    pub zen_mode_custom_rules: Option<String>,
    /// Whether direct-message notifications are disabled.
    pub disable_dm_notifications: Option<bool>,
}

/// Message content returned by the client.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
#[non_exhaustive]
pub enum MessageContent {
    /// Plain text content.
    Text {
        /// Message text.
        text: String,
    },
    /// Media content represented by an Inline file ID or opaque media handle.
    Media {
        /// Inline media kind.
        kind: MediaKind,
        /// Opaque Inline file/media ID.
        file_id: String,
        /// Download URL, usually an Inline CDN URL.
        url: Option<String>,
        /// Optional MIME type.
        mime_type: Option<String>,
        /// Optional file name.
        file_name: Option<String>,
        /// Optional caption.
        caption: Option<String>,
        /// Optional content length in bytes.
        size_bytes: Option<u64>,
        /// Optional media width in pixels.
        width: Option<u32>,
        /// Optional media height in pixels.
        height: Option<u32>,
        /// Optional media duration in milliseconds.
        duration_ms: Option<u64>,
    },
    /// Unsupported content placeholder.
    Unsupported {
        /// Redacted reason suitable for hosts.
        reason: String,
    },
}

/// Inline media kind exposed by client message descriptors.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum MediaKind {
    /// Photo/image media.
    Photo,
    /// Video media.
    Video,
    /// Document/file media.
    Document,
    /// Voice/audio media.
    Voice,
}

impl fmt::Debug for MessageContent {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Text { text } => f
                .debug_struct("Text")
                .field("text_len", &text.len())
                .finish(),
            Self::Media {
                kind,
                file_id,
                url,
                mime_type,
                file_name,
                caption,
                size_bytes,
                width,
                height,
                duration_ms,
            } => f
                .debug_struct("Media")
                .field("kind", kind)
                .field("file_id", file_id)
                .field("has_url", &url.is_some())
                .field("mime_type", mime_type)
                .field("file_name", file_name)
                .field("caption_len", &caption.as_ref().map(String::len))
                .field("size_bytes", size_bytes)
                .field("width", width)
                .field("height", height)
                .field("duration_ms", duration_ms)
                .finish(),
            Self::Unsupported { reason } => f
                .debug_struct("Unsupported")
                .field("reason", reason)
                .finish(),
        }
    }
}

/// Entity metadata needed to interpret message addressing without reparsing
/// presentation text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageEntityRecord {
    /// Stable protobuf entity kind, such as `TYPE_MENTION` or
    /// `TYPE_BOT_COMMAND`. Unknown numeric kinds use `TYPE_UNKNOWN_<number>`.
    pub kind: String,
    /// UTF-16 offset in the message text.
    pub offset: i64,
    /// UTF-16 length in the message text.
    pub length: i64,
    /// Mentioned user, when this is a direct mention.
    pub user_id: Option<InlineId>,
    /// Globally unique Agent specialization on the mentioned bot, when present.
    pub agent_id: Option<InlineId>,
    /// Mentioned group, when this is a group mention.
    pub group_id: Option<InlineId>,
    /// Referenced chat/thread, when present.
    pub chat_id: Option<InlineId>,
    /// Optional display or link value carried by the entity.
    pub value: Option<String>,
}

// Accept omitted and JSON-null entity lists from older durable requests and
// language bindings. Serialization always emits an explicit array.
fn deserialize_entities<'de, D>(deserializer: D) -> Result<Vec<MessageEntityRecord>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<Vec<MessageEntityRecord>>::deserialize(deserializer)?.unwrap_or_default())
}

/// Bounded source profile lookup by known public IDs. This proves only profile
/// visibility; mutation permissions remain the source service's responsibility.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsersRequest {
    /// At most 50 positive source IDs.
    pub user_ids: Vec<InlineId>,
}

/// Bounded source search using the authenticated viewer's discovery policy.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchUsersRequest {
    /// Name or username query, without email/phone enumeration.
    pub query: String,
    /// Result cap, clamped to 1–20.
    pub limit: Option<u32>,
}

/// Source profile results. Search results never imply an exhaustive directory.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsersPage {
    /// Public user profiles returned for this request.
    pub users: Vec<UserRecord>,
    /// Whether all explicitly requested IDs were returned; always false for search.
    pub complete: bool,
}

/// Bounded member view for one accessible workspace.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceMembersRequest {
    /// Workspace to inspect; the source checks access when refreshing.
    pub space_id: InlineId,
    /// Maximum returned records, clamped to 1–100.
    pub limit: Option<u32>,
    /// Stable user-ID pagination cursor.
    pub cursor: Option<String>,
    /// Refresh from the source before reading the first page.
    #[serde(default)]
    pub refresh: bool,
}

/// Account-scoped member page; cached roles never grant mutation authority.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpaceMembersPage {
    /// Workspace members in ascending user-ID order.
    pub members: Vec<SpaceMemberRecord>,
    /// Public profiles for members on this page.
    pub users: Vec<UserRecord>,
    /// Whether this is the end of a successfully refreshed complete roster.
    pub complete: bool,
    /// Next stable user-ID cursor, if more cached records remain.
    pub next_cursor: Option<String>,
}

/// A bounded, provider-neutral summary of one structured message attachment.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageAttachmentRecord {
    /// Inline attachment identity.
    pub attachment_id: InlineId,
    /// Stable attachment kind: `external_task`, `url_preview`, or `unknown`.
    pub kind: String,
    /// Human-readable title when supplied by Inline.
    pub title: Option<String>,
    /// Validated remote URL when supplied by Inline.
    pub url: Option<String>,
    /// Provider or application label when supplied by Inline.
    pub provider: Option<String>,
    /// URL preview description.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// URL preview image download URL (signed, expiring).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_url: Option<String>,
    /// URL preview image width in pixels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_width: Option<u32>,
    /// URL preview image height in pixels.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image_height: Option<u32>,
}

/// Visible metadata for one bot message action. Opaque callback payloads are
/// intentionally not copied into history records.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageActionRecord {
    /// Bot-owned stable action identifier.
    pub action_id: String,
    /// Visible button label.
    pub label: String,
    /// Stable action kind: `callback`, `copy_text`, `open_url`, `open_link`,
    /// `compose`, or `unknown`.
    pub kind: String,
    /// Destination of an `open_url` action, as the bot supplied it. It may be
    /// an app scheme, not only http(s).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// Durable agent-session provenance attached only to synchronized session rows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSessionMessageMetadata {
    /// Stable Inline session identity; provider session IDs remain server-private.
    pub agent_session_id: i64,
    /// Numeric `AgentSessionProvider` protobuf value.
    pub provider: i32,
    /// Numeric `AgentSessionMessageRole` protobuf value.
    pub role: i32,
    /// Numeric `AgentSessionMessageRelation` protobuf value.
    pub relation: i32,
}

/// The agent a message was signed by: a known app (`codex`, `claude-code`)
/// or one of the sender's bots.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageViaRecord {
    /// Known agent app id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    /// The sender's bot that wrote it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot_user_id: Option<InlineId>,
    /// The name shown for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Origin of a forwarded message.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageForwardRecord {
    /// Original sender.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_user_id: Option<InlineId>,
    /// Original chat, when it was forwarded from a chat rather than a DM.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_chat_id: Option<InlineId>,
    /// Original message ID in that chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_message_id: Option<InlineId>,
}

/// A nudge: a tap on the shoulder that notifies even where plain messages
/// would not.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NudgeKind {
    /// An ordinary nudge.
    Normal,
    /// An urgent nudge (🚨), which notifies even with notifications off.
    Urgent,
}

/// Reply thread hanging off a message.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageReplyThreadRecord {
    /// The reply thread's own chat.
    pub chat_id: InlineId,
    /// Messages in the thread when this record was sent.
    #[serde(default)]
    pub reply_count: u32,
}

/// Addressing and presentation metadata retained alongside message content.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageMetadata {
    /// Whether Inline marked the authenticated viewer as mentioned.
    #[serde(default)]
    pub mentioned: Option<bool>,
    /// Unix timestamp of the latest edit, when present.
    #[serde(default)]
    pub edit_timestamp: Option<i64>,
    /// Monotonic server edit revision, when present.
    #[serde(default)]
    pub revision: Option<i64>,
    /// Whether the sender is known to be a bot from the durable user record.
    #[serde(default)]
    pub sender_is_bot: Option<bool>,
    /// Whether Inline identified this row as a service event rather than a
    /// message composed by its attributed sender.
    #[serde(default)]
    pub is_service: bool,
    /// Structured text entities with their original UTF-16 ranges.
    #[serde(default)]
    pub entities: Vec<MessageEntityRecord>,
    /// Structured attachment summaries.
    #[serde(default)]
    pub attachments: Vec<MessageAttachmentRecord>,
    /// Visible action metadata without opaque callback bytes.
    #[serde(default)]
    pub actions: Vec<MessageActionRecord>,
    /// Present when this row was imported from or linked to an agent session.
    #[serde(default)]
    pub agent_session: Option<AgentSessionMessageMetadata>,
    /// The agent that wrote this message for its sender ("via Codex"), when
    /// it was signed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<MessageViaRecord>,
    /// Where a forwarded message came from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forward: Option<MessageForwardRecord>,
    /// Reply thread hanging off this message, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_thread: Option<MessageReplyThreadRecord>,
    /// Whether the photo was sent as a sticker.
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_sticker: bool,
    /// Whether the video is an animation (a GIF): looped and silent.
    #[serde(default, skip_serializing_if = "is_false")]
    pub is_animated: bool,
    /// Whether the sender sent it without a notification.
    #[serde(default, skip_serializing_if = "is_false")]
    pub silent: bool,
    /// Nudge kind, when the message is a nudge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nudge: Option<NudgeKind>,
    /// Album identity shared by media sent together, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grouped_id: Option<i64>,
    /// Voice waveform, one byte (0-255) per sample.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waveform: Option<Vec<u8>>,
    /// Future JSON metadata retained across persistence and adapter replay.
    #[serde(flatten)]
    pub extra: std::collections::BTreeMap<String, serde_json::Value>,
}

/// Message record returned by history/detail commands.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageRecord {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Inline message ID.
    pub message_id: InlineId,
    /// Sender user ID.
    pub sender_id: InlineId,
    /// Unix timestamp in seconds.
    pub timestamp: i64,
    /// Whether the message was sent by the current user.
    pub is_outgoing: bool,
    /// Message content.
    pub content: MessageContent,
    /// Optional reply target.
    pub reply_to_message_id: Option<InlineId>,
    /// Addressing, revision, attachment, action, and sender metadata.
    #[serde(default)]
    pub metadata: MessageMetadata,
    /// Optional transaction identity for local/pending sends.
    pub transaction: Option<TransactionIdentity>,
}

/// A page of chat history.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryPage {
    /// Messages in chronological order.
    pub messages: Vec<MessageRecord>,
    /// Users referenced by messages in this page, when available.
    #[serde(default)]
    pub users: Vec<UserRecord>,
    /// Whether older history exists.
    pub has_more: bool,
    /// Opaque cursor for the next page, when available.
    pub next_cursor: Option<String>,
    /// Whether a cached page is known to have no gaps, so a host can show it
    /// without asking the server. Always false for pages from the server.
    #[serde(default)]
    pub complete: bool,
}

/// Chat participant returned by the client.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatParticipantRecord {
    /// Inline user ID.
    pub user_id: InlineId,
    /// Unix timestamp in seconds when the participant was added, when known.
    pub date: Option<i64>,
}

/// A chat participant snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatParticipantsPage {
    /// Users who currently have direct or group-derived access to the chat.
    pub participants: Vec<ChatParticipantRecord>,
    /// User profiles referenced by participants.
    #[serde(default)]
    pub users: Vec<UserRecord>,
}

/// Chat created or opened by the client.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreatedChat {
    /// Inline chat ID.
    pub chat_id: InlineId,
    /// Display title, when known.
    pub title: Option<String>,
    /// Parent chat ID for child/reply threads.
    pub parent_chat_id: Option<InlineId>,
    /// Parent message ID for reply-thread chats.
    pub parent_message_id: Option<InlineId>,
}

/// A message mutation acknowledgement.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MessageMutation {
    /// Transaction identity for reconciliation.
    pub transaction: TransactionIdentity,
    /// Final message ID, when already known.
    pub message_id: Option<InlineId>,
    /// Durable transaction state after this send attempt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<TransactionState>,
    /// Redacted terminal or retryable failure details, when present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<ClientFailure>,
}

/// Uploaded file/media handle returned by the client.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UploadHandle {
    /// Opaque Inline file/media ID.
    pub file_id: String,
    /// Optional MIME type.
    pub mime_type: Option<String>,
    /// Optional content length in bytes.
    pub size_bytes: Option<u64>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{TransactionId, TransactionIdentity};

    #[test]
    fn auth_token_debug_is_redacted() {
        let token = AuthToken::try_new("secret-token").unwrap();

        assert_eq!(format!("{token:?}"), "AuthToken(\"[redacted]\")");
        assert_eq!(token.expose_secret(), "secret-token");
    }

    #[test]
    fn session_namespace_debug_is_redacted() {
        let request = ConnectRequest::new(AuthCredential::AccessToken {
            token: AuthToken::try_new("token").unwrap(),
        })
        .with_account_namespace("secret-namespace");

        let rendered = format!("{request:?}");
        assert!(rendered.contains("[redacted]"));
        assert!(!rendered.contains("secret-namespace"));
    }

    #[test]
    fn inline_protocol_credentials_round_trip_without_bearer_authority() {
        let credential = AuthCredential::InlineProtocolV3 {
            permanent: InlineProtocolAuthorization {
                key: [1; 256],
                key_id: [2; 8],
                server_salt: 3,
                temporary: false,
                expires_at: None,
            },
            temporary: InlineProtocolAuthorization {
                key: [4; 256],
                key_id: [5; 8],
                server_salt: 6,
                temporary: true,
                expires_at: Some(2_000_000_000),
            },
            public_keys: vec![InlineProtocolPublicKey {
                modulus: "modulus".into(),
                exponent: "AQAB".into(),
                fingerprint: "42".into(),
            }],
        };

        let encoded = serde_json::to_string(&credential).expect("serialize V3 credential");
        let decoded: AuthCredential =
            serde_json::from_str(&encoded).expect("deserialize V3 credential");

        assert_eq!(decoded, credential);
        assert!(decoded.access_token().is_none());
        assert!(!format!("{decoded:?}").contains("1, 1, 1, 1"));
    }

    #[test]
    fn initial_event_policy_is_backward_compatible_and_explicit() {
        let legacy = serde_json::json!({
            "auth": { "type": "access_token", "token": "token" },
            "account_namespace": "bridge"
        });
        let decoded: ConnectRequest = serde_json::from_value(legacy).unwrap();
        assert_eq!(
            decoded.initial_event_policy,
            InitialEventPolicy::ReplayExisting
        );

        let seeded = ConnectRequest::new(AuthCredential::AccessToken {
            token: AuthToken::try_new("token").unwrap(),
        })
        .start_after_current();
        assert_eq!(
            seeded.initial_event_policy,
            InitialEventPolicy::StartAfterCurrent
        );
    }

    #[test]
    fn send_text_debug_redacts_body() {
        let req = SendTextRequest::new(
            PeerRef::User {
                user_id: InlineId::new(42),
            },
            "hello private world",
        );
        let rendered = format!("{req:?}");

        assert!(rendered.contains("text_len"));
        assert!(rendered.contains("notification_mode"));
        assert!(!rendered.contains("hello private world"));
    }

    #[test]
    fn send_text_notification_mode_is_backward_compatible_and_explicit() {
        let normal = SendTextRequest::new(
            PeerRef::User {
                user_id: InlineId::new(42),
            },
            "hello",
        );
        assert_eq!(normal.notification_mode, SendNotificationMode::Normal);
        assert!(!normal.parse_markdown);

        let mut legacy = serde_json::to_value(&normal).expect("serialize request");
        legacy
            .as_object_mut()
            .expect("request object")
            .remove("notification_mode");
        let decoded: SendTextRequest = serde_json::from_value(legacy).expect("legacy request");
        assert_eq!(decoded.notification_mode, SendNotificationMode::Normal);
        assert!(!decoded.parse_markdown);

        let mut silent = normal;
        silent.notification_mode = SendNotificationMode::Silent;
        assert!(format!("{silent:?}").contains("Silent"));
    }

    #[test]
    fn edit_markdown_is_backward_compatible_and_debug_safe() {
        let request = EditMessageRequest {
            entities: Vec::new(),
            chat_id: InlineId::new(7),
            message_id: InlineId::new(8),
            text: "private terminal result".to_string(),
            external_id: None,
            parse_markdown: true,
        };
        let rendered = format!("{request:?}");
        assert!(rendered.contains("parse_markdown"));
        assert!(!rendered.contains("private terminal result"));

        let mut legacy = serde_json::to_value(&request).expect("serialize request");
        legacy
            .as_object_mut()
            .expect("request object")
            .remove("parse_markdown");
        let decoded: EditMessageRequest = serde_json::from_value(legacy).expect("legacy request");
        assert!(!decoded.parse_markdown);
    }

    #[test]
    fn persisted_send_edit_upload_requests_default_entities_and_retain_explicit_ranges() {
        let send = SendTextRequest::new(
            PeerRef::Chat {
                chat_id: InlineId::new(7),
            },
            "😀 hello",
        );
        let edit = EditMessageRequest {
            chat_id: InlineId::new(7),
            message_id: InlineId::new(8),
            text: "😀 hello".into(),
            entities: Vec::new(),
            external_id: None,
            parse_markdown: false,
        };
        let upload = UploadRequest {
            peer: send.peer,
            kind: MediaKind::Document,
            file_name: None,
            mime_type: None,
            size_bytes: None,
            caption: Some("😀 hello".into()),
            entities: Vec::new(),
            width: None,
            height: None,
            duration_ms: None,
            external_id: None,
            random_id: None,
            reply_to_message_id: None,
            details: UploadMediaDetails::default(),
        };
        let entity = serde_json::json!({"kind":"TYPE_BOLD", "offset":3,"length":5,"user_id":null,"agent_id":null,"group_id":null,"chat_id":null,"value":null});
        for (kind, mut json) in [
            ("send", serde_json::to_value(send).unwrap()),
            ("edit", serde_json::to_value(edit).unwrap()),
            ("upload", serde_json::to_value(upload).unwrap()),
        ] {
            assert_eq!(json["entities"], serde_json::json!([]));
            json.as_object_mut().unwrap().remove("entities");
            let decode = |json: serde_json::Value| -> Vec<MessageEntityRecord> {
                match kind {
                    "send" => {
                        serde_json::from_value::<SendTextRequest>(json)
                            .unwrap()
                            .entities
                    }
                    "edit" => {
                        serde_json::from_value::<EditMessageRequest>(json)
                            .unwrap()
                            .entities
                    }
                    _ => {
                        serde_json::from_value::<UploadRequest>(json)
                            .unwrap()
                            .entities
                    }
                }
            };
            assert!(decode(json.clone()).is_empty());
            json["entities"] = serde_json::Value::Null;
            assert!(decode(json.clone()).is_empty());
            json["entities"] = serde_json::json!([entity.clone()]);
            let entities = decode(json);
            assert_eq!((entities[0].offset, entities[0].length), (3, 5));
        }
    }

    #[test]
    fn incoming_metadata_retains_future_fields_and_unknown_entity_kinds() {
        let json = serde_json::json!({
            "entities": [{"kind": "TYPE_UNKNOWN_910", "offset": 0, "length": 2,
                "user_id": null, "agent_id": null, "group_id": null, "chat_id": null, "value": "opaque"}],
            "future_metadata": {"enabled": true, "nested": [1, "value", null]},
            "future_null": null
        });
        let metadata: MessageMetadata = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(metadata.entities[0].kind, "TYPE_UNKNOWN_910");
        assert_eq!(metadata.extra["future_metadata"], json["future_metadata"]);
        let encoded = serde_json::to_value(&metadata).unwrap();
        assert_eq!(encoded["future_metadata"], json["future_metadata"]);
        assert!(encoded.as_object().unwrap().contains_key("future_null"));
        assert_eq!(
            serde_json::from_value::<MessageMetadata>(encoded).unwrap(),
            metadata
        );
        assert!(
            serde_json::from_str::<MessageMetadata>("{}")
                .unwrap()
                .extra
                .is_empty()
        );
    }

    #[test]
    fn history_page_redacts_message_text_in_debug() {
        let message = MessageRecord {
            chat_id: InlineId::new(1),
            message_id: InlineId::new(2),
            sender_id: InlineId::new(3),
            timestamp: 1_783_452_698,
            is_outgoing: false,
            content: MessageContent::Text {
                text: "private message".to_owned(),
            },
            reply_to_message_id: None,
            metadata: MessageMetadata::default(),
            transaction: Some(TransactionIdentity::new(
                TransactionId::try_new("txn-1").unwrap(),
                None,
                RandomId::new(1),
            )),
        };
        let rendered = format!("{message:?}");

        assert!(rendered.contains("text_len"));
        assert!(!rendered.contains("private message"));
    }
}

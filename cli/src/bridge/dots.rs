//! ChatGPT Dots bridge: an Inline bot that stands in for the owner's Dot.
//!
//! Runs as one provider installation of the owner's bridge service, so it
//! shares setup, the launchd/systemd service, health, and logs with the
//! coding-agent bridges. Unlike them it has no turns to run: it hands the bot
//! DM to the provider-neutral [`inline_relay::Relay`] with the Dots connector.

use std::io;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use inline_client::{
    AnswerMessageActionRequest, ClientEvent, ClientStore, EditInteractiveMessageRequest,
    EditMessageRequest, ExternalId, InlineClient, InlineId, LosslessEventReceiver, MediaKind,
    MessageActionButton, MessageActionKind, MessageActionRow, MessageActions, MessageContent,
    PeerRef, ReactRequest, SendInteractiveTextRequest, SendNotificationMode, SendTextRequest,
    SqliteStore, TypingRequest, UploadRequest,
};
use inline_dots::{
    CodexAppServerTokenSource, ConnectorSettings, DotsClient, DotsConfig, DotsConnector,
};
use inline_relay::{
    BoxFuture, Button, ConnectorHealth, FileData, InlineError, InlineEvent, InlineMedia,
    InlinePost, InlineResult, InlineSide, Person, Relay, RelayConfig, RelayHealth, RelayStore,
};
use sha2::{Digest, Sha256};

use super::account::ProviderInstallationConfig;
use super::connector_watch::ConnectorWatch;
use super::helpers::interaction_random_id;
use super::supervisor::{ProviderConnectionLease, ProviderReadiness};

/// Provider id of the Dots bridge.
pub(crate) const DOTS_PROVIDER_ID: &str = "dots";
/// Default bot name when the Dot has none.
pub(crate) const DOTS_DISPLAY_NAME: &str = "ChatGPT Dot";
const EXTERNAL_SOURCE: &str = "dots-bridge";
/// An Inline event that keeps failing for a reason other than an outage is
/// retried this long, then dropped, so a server error during a deploy
/// doesn't lose it but a broken event doesn't repeat forever.
const EVENT_RETRY_FOR: Duration = Duration::from_secs(5 * 60);
/// The longest wait between two tries of a failing event.
const EVENT_RETRY_MAX_WAIT: Duration = Duration::from_secs(30);

/// Said wherever the owner shares a relayed bot (Dots, Muse, Grok Bot), for as
/// long as the relay answers in the owner's DM only.
pub(crate) fn owner_only_note(bot: &str) -> String {
    format!(
        "For now {bot} only answers you, in a direct message. Answering other people and chats is coming soon with an update."
    )
}

/// The bot's side of the owner DM, on the bridge's `InlineClient`.
pub(crate) struct BotDm {
    bot: InlineClient,
    store: SqliteStore,
    chat_id: InlineId,
    http: reqwest::Client,
    profile: Option<ProfileSync>,
    /// The owner's session: posts, edits, and reactions the owner made in
    /// ChatGPT appear in Inline as the owner's own.
    owner: Option<Arc<super::owner_control::OwnerControl>>,
    /// The remote app's name, for owner messages posted by the bot.
    network: &'static str,
}

/// Mirrors the Dot's name and photo onto the bot through a short-lived owner
/// session (bot profiles are owner-managed). Only fields still managed by
/// the bridge change: a name or photo the owner set by hand is kept.
pub(crate) struct ProfileSync {
    pub(crate) config: crate::config::Config,
    pub(crate) owner_auth: inline_client::AuthCredential,
    pub(crate) bot_user_id: i64,
    pub(crate) state_dir: std::path::PathBuf,
    pub(crate) bundled_avatar_id: Option<String>,
    /// Make the bot private once (Dots made before access lists were open).
    pub(crate) make_private_once: bool,
}

/// Marker holding the bot name the bridge last set (absent when the owner
/// chose a name at setup).
pub(crate) const MANAGED_NAME_FILE: &str = "dots-managed-name";
const MANAGED_AVATAR_FILE: &str = "dots-managed-avatar";
/// Present once this Dot's bot was made private in Inline.
const PRIVATE_ACCESS_FILE: &str = "dots-private-access";

impl ProfileSync {
    fn marker(&self, file: &str) -> Option<String> {
        std::fs::read_to_string(self.state_dir.join(file))
            .ok()
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    }

    fn set_marker(&self, file: &str, value: &str) -> io::Result<()> {
        std::fs::write(self.state_dir.join(file), value)
    }

    async fn apply(&self, name: Option<&str>, avatar: Option<&FileData>) -> Result<(), String> {
        use inline_protocol::proto;
        let mut owner =
            crate::owner_session::OwnerSession::connect(&self.config, self.owner_auth.clone())
                .await
                .map_err(|error| error.to_string())?;
        let bots = owner
            .call(proto::ListBotsInput {
                include_managed: None,
            })
            .await
            .map_err(|error| error.to_string())?
            .bots;
        let bot = bots
            .into_iter()
            .find(|bot| bot.id == self.bot_user_id)
            .ok_or_else(|| "the bridge bot no longer exists".to_owned())?;
        // A Dot answers only its owner and the people it is shared with. Dots
        // made before Inline enforced access lists stayed open to everyone, so
        // others saw a composer for a Dot that refused them. Make this one
        // private once; the owner can open it again in the bot's chat info.
        if self.make_private_once
            && self.marker(PRIVATE_ACCESS_FILE).is_none()
            && owner
                .call(proto::UpdateAgentSettingsInput {
                    bot_user_id: self.bot_user_id,
                    default_output_mode: None,
                    open_to_everyone: Some(false),
                })
                .await
                .is_ok()
        {
            let _ = self.set_marker(PRIVATE_ACCESS_FILE, "1");
        }
        if let Some(name) = name {
            let current = bot.first_name.as_deref().unwrap_or("").trim().to_owned();
            if current != name {
                let Some(managed) = self.marker(MANAGED_NAME_FILE) else {
                    return Ok(());
                };
                if current != managed {
                    // Renamed by hand; stop following the Dot's name.
                    return Ok(());
                }
                owner
                    .call(proto::UpdateBotProfileInput {
                        bot_user_id: self.bot_user_id,
                        name: Some(name.to_owned()),
                        photo_file_unique_id: None,
                        username: None,
                    })
                    .await
                    .map_err(|error| error.to_string())?;
            }
            self.set_marker(MANAGED_NAME_FILE, name)
                .map_err(|error| error.to_string())?;
        }
        if let Some(avatar) = avatar {
            let current = bot
                .profile_photo
                .as_ref()
                .and_then(|photo| photo.file_unique_id.clone());
            let managed = self
                .marker(MANAGED_AVATAR_FILE)
                .or_else(|| self.bundled_avatar_id.clone());
            if current.is_some() && current != managed {
                return Ok(());
            }
            let path = self.state_dir.join("dots-avatar-upload");
            tokio::fs::write(&path, &avatar.bytes)
                .await
                .map_err(|error| error.to_string())?;
            let upload = owner
                .upload(inline_sdk::NativeUploadInput::new(
                    &path,
                    &avatar.name,
                    &avatar.mime,
                    proto::UploadKind::Photo,
                ))
                .await
                .map_err(|error| error.to_string());
            let _ = tokio::fs::remove_file(&path).await;
            let upload = upload?;
            owner
                .call(proto::UpdateBotProfileInput {
                    bot_user_id: self.bot_user_id,
                    name: None,
                    photo_file_unique_id: Some(upload.file_unique_id.clone()),
                    username: None,
                })
                .await
                .map_err(|error| error.to_string())?;
            self.set_marker(MANAGED_AVATAR_FILE, &upload.file_unique_id)
                .map_err(|error| error.to_string())?;
        }
        Ok(())
    }
}

impl BotDm {
    pub(crate) fn new(
        bot: InlineClient,
        store: SqliteStore,
        chat_id: InlineId,
        profile: Option<ProfileSync>,
        owner: Option<Arc<super::owner_control::OwnerControl>>,
    ) -> io::Result<Self> {
        let http = crate::identity::http_client_builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(io::Error::other)?;
        Ok(Self {
            bot,
            store,
            chat_id,
            http,
            profile,
            owner,
            network: "ChatGPT",
        })
    }

    /// Names the remote app in owner messages the bot posts ("You, in …").
    #[cfg_attr(not(any(feature = "muse", feature = "grokbot")), allow(dead_code))]
    pub(crate) fn with_network(mut self, network: &'static str) -> Self {
        self.network = network;
        self
    }

    fn external(key: &str) -> InlineResult<ExternalId> {
        let digest = Sha256::digest(key.as_bytes());
        let id: String = digest[..16]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        ExternalId::try_new(EXTERNAL_SOURCE, id)
            .map_err(|error| InlineError::new(error.to_string()))
    }

    fn actions(rows: &[Vec<Button>]) -> MessageActions {
        MessageActions {
            rows: rows
                .iter()
                .map(|row| MessageActionRow {
                    actions: row
                        .iter()
                        .map(|button| MessageActionButton {
                            action_id: button.id.clone(),
                            text: button.label.clone(),
                            kind: MessageActionKind::Callback {
                                data: button.data.clone(),
                            },
                        })
                        .collect(),
                })
                .collect(),
        }
    }
}

fn inline_error<E: std::error::Error + 'static>(error: E) -> InlineError {
    let message = super::safe_diagnostic(&error.to_string());
    if super::is_typed_transient(&error) {
        InlineError::transient(message)
    } else {
        InlineError::new(message)
    }
}

fn download_error(error: reqwest::Error) -> InlineError {
    let transient = error.is_connect() || error.is_timeout();
    let message = super::safe_diagnostic(&error.without_url().to_string());
    if transient {
        InlineError::transient(message)
    } else {
        InlineError::new(message)
    }
}

/// Inline's uploads take photos as JPEG or PNG only; other images (GIF,
/// WebP) still arrive, as files.
fn media_kind(mime: &str) -> MediaKind {
    match mime.split(';').next().unwrap_or("").trim() {
        "image/jpeg" | "image/png" => MediaKind::Photo,
        _ => MediaKind::Document,
    }
}

/// Writes Inline's formatting entities back as Markdown, so a link or code
/// the owner sends from Inline reaches the agent intact. Offsets are UTF-16.
pub(crate) fn entities_to_markdown(
    text: &str,
    entities: &[inline_client::MessageEntityRecord],
) -> String {
    if entities.is_empty() {
        return text.to_owned();
    }
    // UTF-16 offset of every char boundary, so entity ranges map to bytes.
    let mut boundaries = Vec::with_capacity(text.len() + 1);
    let mut units = 0i64;
    for (byte, character) in text.char_indices() {
        boundaries.push((units, byte));
        units += character.len_utf16() as i64;
    }
    boundaries.push((units, text.len()));
    let byte_at = |offset: i64| {
        boundaries
            .iter()
            .find(|(unit, _)| *unit >= offset)
            .map(|(_, byte)| *byte)
            .unwrap_or(text.len())
    };
    // (byte, is_close, nesting key, marker)
    let mut marks: Vec<(usize, bool, i64, String)> = Vec::new();
    for entity in entities {
        let (open, close) = match entity.kind.as_str() {
            "TYPE_BOLD" => ("**".to_owned(), "**".to_owned()),
            "TYPE_ITALIC" => ("_".to_owned(), "_".to_owned()),
            "TYPE_STRIKETHROUGH" => ("~~".to_owned(), "~~".to_owned()),
            "TYPE_CODE" => ("`".to_owned(), "`".to_owned()),
            "TYPE_PRE" => ("```\n".to_owned(), "\n```".to_owned()),
            "TYPE_TEXT_URL" => match entity.value.as_deref().filter(|url| !url.is_empty()) {
                Some(url) => ("[".to_owned(), format!("]({url})")),
                None => continue,
            },
            // Commands keep who they name, for `/share @name`.
            "TYPE_MENTION" if text.trim_start().starts_with('/') => match entity.user_id {
                Some(user) => (
                    "[".to_owned(),
                    format!("](inline://user?id={})", user.get()),
                ),
                None => continue,
            },
            // Mentions, plain URLs, and emails are already in the text.
            _ => continue,
        };
        if entity.length <= 0 {
            continue;
        }
        let start = byte_at(entity.offset);
        let end = byte_at(entity.offset + entity.length);
        if start >= end {
            continue;
        }
        marks.push((start, false, -entity.length, open));
        marks.push((end, true, entity.length, close));
    }
    // Closes before opens at the same spot; outer entities open first and
    // close last.
    marks.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.cmp(&a.1)).then(a.2.cmp(&b.2)));
    let mut out = String::with_capacity(text.len() + marks.len() * 4);
    let mut cursor = 0;
    for (byte, _, _, marker) in marks {
        out.push_str(&text[cursor..byte]);
        out.push_str(&marker);
        cursor = byte;
    }
    out.push_str(&text[cursor..]);
    out
}

impl BotDm {
    async fn send_post(&self, chat_id: InlineId, post: &InlinePost) -> InlineResult<i64> {
        {
            let external_id = Self::external(&post.key)?;
            let random_id = interaction_random_id("dots", &post.key);
            let owner = post
                .as_owner
                .then(|| self.owner.as_ref().map(|owner| owner.client()))
                .flatten();
            let client = owner.as_ref().unwrap_or(&self.bot);
            // Without an owner session, fall back to a labeled bot post.
            let fallback_text;
            let text = if post.as_owner && owner.is_none() && !post.text.is_empty() {
                fallback_text = inline_relay::render::owner_mirror(self.network, &post.text);
                fallback_text.as_str()
            } else {
                post.text.as_str()
            };
            let notification_mode = if post.silent {
                SendNotificationMode::Silent
            } else {
                SendNotificationMode::Normal
            };
            let peer = PeerRef::Chat { chat_id };
            let reply_to_message_id = post.reply_to.map(InlineId::new);
            let mutation = if let Some(file) = &post.file {
                let request = UploadRequest {
                    entities: Vec::new(),
                    peer,
                    kind: media_kind(&file.mime),
                    file_name: Some(file.name.clone()),
                    mime_type: Some(file.mime.clone()),
                    size_bytes: Some(file.bytes.len() as u64),
                    caption: (!text.trim().is_empty()).then(|| text.to_owned()),
                    width: None,
                    height: None,
                    duration_ms: None,
                    external_id: Some(external_id),
                    random_id: Some(random_id),
                    reply_to_message_id,
                    details: Default::default(),
                };
                client
                    .send_media(request, file.bytes.clone())
                    .await
                    .map_err(inline_error)?
            } else {
                let mut message = SendTextRequest::new(peer, text);
                message.reply_to_message_id = reply_to_message_id;
                message.external_id = Some(external_id);
                message.random_id = Some(random_id);
                message.parse_markdown = true;
                message.notification_mode = notification_mode;
                if post.buttons.is_empty() {
                    client.send_text(message).await.map_err(inline_error)?
                } else {
                    self.bot
                        .send_interactive_text(SendInteractiveTextRequest {
                            message,
                            actions: Self::actions(&post.buttons),
                        })
                        .await
                        .map_err(inline_error)?
                }
            };
            mutation
                .message_id
                .map(InlineId::get)
                .ok_or_else(|| InlineError::new("Inline accepted the message without an id"))
        }
    }

    async fn edit_text(
        &self,
        chat_id: InlineId,
        message_id: i64,
        text: &str,
        buttons: Option<&[Vec<Button>]>,
    ) -> InlineResult<()> {
        let message = EditMessageRequest {
            entities: Vec::new(),
            chat_id,
            message_id: InlineId::new(message_id),
            text: text.to_owned(),
            external_id: None,
            parse_markdown: true,
        };
        match buttons {
            None => self.bot.edit_message(message).await.map_err(inline_error),
            // Sending the action set lets an edit clear buttons.
            Some(rows) => self
                .bot
                .edit_interactive_message(EditInteractiveMessageRequest {
                    message,
                    actions: Self::actions(rows),
                })
                .await
                .map_err(inline_error),
        }
    }

    /// `/share`, `/unshare`, `/allowlist`: who else may use this bot, kept as
    /// agent grants in Inline like the other bridges.
    async fn share_command(&self, name: &str, arguments: &str) -> InlineResult<Option<String>> {
        let remove = match name {
            "share" => false,
            "unshare" => true,
            "allowlist" => arguments
                .split_whitespace()
                .next()
                .is_some_and(|word| word.eq_ignore_ascii_case("remove")),
            _ => return Ok(None),
        };
        let users = command_user_ids(arguments);
        if users.is_empty() {
            let grants = super::v2::api::list_grants(&self.bot)
                .await
                .map_err(inline_error)?
                .grants;
            let mut names = Vec::new();
            for grant in grants {
                names.push(self.user_name(grant.user_id).await);
            }
            let note = owner_only_note("it");
            return Ok(Some(if names.is_empty() {
                format!("This bot isn't shared with anyone. {note}")
            } else {
                format!(
                    "This bot is shared with {}. {note}\n\nRemove someone with /unshare @name.",
                    names.join(", ")
                )
            }));
        }
        let mut done = Vec::new();
        for user in users {
            if remove {
                super::v2::api::delete_grant(&self.bot, user).await
            } else {
                super::v2::api::grant_use(&self.bot, user).await
            }
            .map_err(inline_error)?;
            done.push(self.user_name(user).await);
        }
        Ok(Some(if remove {
            format!("This bot is no longer shared with {}.", done.join(", "))
        } else {
            format!(
                "This bot is shared with {}. {}",
                done.join(", "),
                owner_only_note("it")
            )
        }))
    }

    async fn user_name(&self, user_id: i64) -> String {
        user_display_name(&self.bot, &self.store, user_id).await
    }
}

/// A user's name: the bot's local copy, else Inline, else their id.
/// The sender as the agent's request card shows them: name and @username.
async fn guest_person(bot: &InlineClient, store: &SqliteStore, user_id: i64) -> Person {
    let username = store
        .user(InlineId::new(user_id))
        .await
        .ok()
        .flatten()
        .and_then(|user| user.username)
        .filter(|username| !username.trim().is_empty());
    Person {
        name: user_display_name(bot, store, user_id).await,
        username,
    }
}

async fn user_display_name(bot: &InlineClient, store: &SqliteStore, user_id: i64) -> String {
    let local = store.user(InlineId::new(user_id)).await.ok().flatten();
    let local = local.and_then(|user| {
        let full = [user.first_name.as_deref(), user.last_name.as_deref()]
            .into_iter()
            .flatten()
            .map(str::trim)
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        (!full.is_empty()).then_some(full).or(user.username)
    });
    if let Some(name) = local {
        return name;
    }
    super::v2::api::get_users(bot, vec![user_id])
        .await
        .ok()
        .and_then(|users| users.into_iter().find(|user| user.id == user_id))
        .and_then(|user| super::v2::api::display_name(&user))
        .unwrap_or_else(|| format!("user {user_id}"))
}

/// User ids in command arguments: mention links (`inline://user?id=N`) and
/// bare numbers.
pub(crate) fn command_user_ids(arguments: &str) -> Vec<i64> {
    let mut ids = Vec::new();
    for (index, _) in arguments.match_indices("inline://user?id=") {
        let digits: String = arguments[index + "inline://user?id=".len()..]
            .chars()
            .take_while(char::is_ascii_digit)
            .collect();
        ids.extend(digits.parse::<i64>().ok());
    }
    for word in arguments.split_whitespace() {
        ids.extend(word.parse::<i64>().ok().filter(|id| *id > 0));
    }
    ids.sort_unstable();
    ids.dedup();
    ids
}

impl InlineSide for BotDm {
    fn post<'a>(&'a self, post: &'a InlinePost) -> BoxFuture<'a, InlineResult<i64>> {
        Box::pin(self.send_post(self.chat_id, post))
    }

    fn first_name(&self, user_id: i64) -> BoxFuture<'_, Option<String>> {
        Box::pin(async move {
            let given = |name: Option<String>| name.filter(|name| !name.trim().is_empty());
            let local = self.store.user(InlineId::new(user_id)).await.ok().flatten();
            if let Some(name) = local.and_then(|user| given(user.first_name)) {
                return Some(name);
            }
            let users = super::v2::api::get_users(&self.bot, vec![user_id]).await;
            let user = users.ok()?.into_iter().find(|user| user.id == user_id)?;
            given(user.first_name.clone()).or_else(|| super::v2::api::display_name(&user))
        })
    }

    fn post_in<'a>(
        &'a self,
        chat_id: i64,
        post: &'a InlinePost,
    ) -> BoxFuture<'a, InlineResult<i64>> {
        Box::pin(async move {
            // Guests only ever get bot posts.
            let post = InlinePost {
                as_owner: false,
                ..post.clone()
            };
            self.send_post(InlineId::new(chat_id), &post).await
        })
    }

    fn edit_in<'a>(
        &'a self,
        chat_id: i64,
        message_id: i64,
        text: &'a str,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(self.edit_text(InlineId::new(chat_id), message_id, text, None))
    }

    fn command<'a>(
        &'a self,
        name: &'a str,
        arguments: &'a str,
    ) -> BoxFuture<'a, InlineResult<Option<String>>> {
        Box::pin(self.share_command(name, arguments))
    }

    fn edit_as_owner<'a>(
        &'a self,
        message_id: i64,
        text: &'a str,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            let Some(owner) = &self.owner else {
                return self.edit(message_id, text, None).await;
            };
            owner
                .client()
                .edit_message(EditMessageRequest {
                    entities: Vec::new(),
                    chat_id: self.chat_id,
                    message_id: InlineId::new(message_id),
                    text: text.to_owned(),
                    external_id: None,
                    parse_markdown: true,
                })
                .await
                .map_err(inline_error)
        })
    }

    fn react_as_owner<'a>(
        &'a self,
        message_id: i64,
        emoji: &'a str,
        remove: bool,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            // A bot reaction would misattribute it; skip without a session.
            let Some(owner) = &self.owner else {
                return Ok(());
            };
            owner
                .client()
                .react(ReactRequest {
                    chat_id: self.chat_id,
                    message_id: InlineId::new(message_id),
                    reaction: emoji.to_owned(),
                    remove,
                    external_id: None,
                })
                .await
                .map_err(inline_error)
        })
    }

    fn edit<'a>(
        &'a self,
        message_id: i64,
        text: &'a str,
        buttons: Option<&'a [Vec<Button>]>,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(self.edit_text(self.chat_id, message_id, text, buttons))
    }

    fn react<'a>(
        &'a self,
        message_id: i64,
        emoji: &'a str,
        remove: bool,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            self.bot
                .react(ReactRequest {
                    chat_id: self.chat_id,
                    message_id: InlineId::new(message_id),
                    reaction: emoji.to_owned(),
                    remove,
                    external_id: None,
                })
                .await
                .map_err(inline_error)
        })
    }

    fn typing(&self, active: bool) -> BoxFuture<'_, InlineResult<()>> {
        Box::pin(async move {
            self.bot
                .typing(TypingRequest {
                    chat_id: self.chat_id,
                    is_typing: active,
                })
                .await
                .map_err(inline_error)
        })
    }

    fn typing_in(&self, chat_id: i64, active: bool) -> BoxFuture<'_, InlineResult<()>> {
        Box::pin(async move {
            self.bot
                .typing(TypingRequest {
                    chat_id: InlineId::new(chat_id),
                    is_typing: active,
                })
                .await
                .map_err(inline_error)
        })
    }

    fn answer_action<'a>(
        &'a self,
        interaction_id: i64,
        toast: Option<&'a str>,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            self.bot
                .answer_message_action(AnswerMessageActionRequest {
                    interaction_id: InlineId::new(interaction_id),
                    toast: toast.map(str::to_owned),
                })
                .await
                .map_err(inline_error)
        })
    }

    fn mark_read(&self, message_id: i64) -> BoxFuture<'_, InlineResult<()>> {
        Box::pin(async move {
            self.bot
                .read(inline_client::ReadRequest {
                    chat_id: self.chat_id,
                    max_message_id: Some(InlineId::new(message_id)),
                })
                .await
                .map_err(inline_error)
        })
    }

    fn update_profile<'a>(
        &'a self,
        name: Option<&'a str>,
        avatar: Option<&'a FileData>,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            let Some(profile) = &self.profile else {
                return Ok(());
            };
            profile
                .apply(name, avatar)
                .await
                .map_err(|error| InlineError::new(super::safe_diagnostic(&error)))
        })
    }

    fn fetch_media<'a>(
        &'a self,
        media: &'a InlineMedia,
        limit: usize,
    ) -> BoxFuture<'a, InlineResult<FileData>> {
        Box::pin(async move {
            if media.size.is_some_and(|size| size as usize > limit) {
                return Err(InlineError::new(format!(
                    "the file is larger than {} MiB",
                    limit / 1024 / 1024
                )));
            }
            let url = media
                .url
                .as_deref()
                .and_then(|url| reqwest::Url::parse(url).ok())
                .filter(|url| url.scheme() == "https")
                .ok_or_else(|| InlineError::new("the file has no download link yet"))?;
            let response = self.http.get(url).send().await.map_err(download_error)?;
            if !response.status().is_success() {
                return Err(InlineError::new(format!(
                    "download failed with HTTP {}",
                    response.status().as_u16()
                )));
            }
            let header_mime = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(|value| value.split(';').next().unwrap_or("").trim().to_owned());
            let mut bytes = Vec::new();
            let mut stream = response.bytes_stream();
            use futures_util::StreamExt;
            while let Some(chunk) = stream.next().await {
                let chunk = chunk.map_err(download_error)?;
                if bytes.len() + chunk.len() > limit {
                    return Err(InlineError::new(format!(
                        "the file is larger than {} MiB",
                        limit / 1024 / 1024
                    )));
                }
                bytes.extend_from_slice(&chunk);
            }
            let mime = media
                .mime
                .clone()
                .filter(|mime| !mime.is_empty())
                .or(header_mime)
                .unwrap_or_else(|| "application/octet-stream".into());
            Ok(FileData {
                name: media.name.clone().unwrap_or_else(|| "file".into()),
                mime,
                bytes,
            })
        })
    }
}

/// A text message to the Dot from someone other than the owner: in their DM
/// with the bot, or a chat where they mentioned it. Whether they may use it
/// is checked separately.
pub(crate) struct GuestCandidate {
    pub(crate) chat_id: i64,
    pub(crate) message_id: i64,
    pub(crate) sender_id: i64,
    pub(crate) from_owner: bool,
    pub(crate) mentioned: bool,
    pub(crate) text: String,
}

pub(crate) fn guest_candidate(
    event: &ClientEvent,
    dm_chat_id: InlineId,
    owner_user_id: i64,
) -> Option<GuestCandidate> {
    let ClientEvent::MessageStored { message } = event else {
        return None;
    };
    if message.chat_id == dm_chat_id
        || message.is_outgoing
        || message.metadata.is_service
        || super::routing::is_subthread_parent_card(message)
    {
        return None;
    }
    let MessageContent::Text { text } = &message.content else {
        return None;
    };
    Some(GuestCandidate {
        chat_id: message.chat_id.get(),
        message_id: message.message_id.get(),
        sender_id: message.sender_id.get(),
        from_owner: message.sender_id.get() == owner_user_id,
        mentioned: message.metadata.mentioned == Some(true),
        text: entities_to_markdown(text, &message.metadata.entities),
    })
}

/// Whether `dialog` is a subthread of the owner's DM with the bot, at any
/// depth.
async fn is_dm_subthread(
    bot: &InlineClient,
    store: &SqliteStore,
    chat_id: InlineId,
    dialog: Option<&inline_client::DialogRecord>,
    dm_chat_id: InlineId,
) -> bool {
    if chat_id == dm_chat_id || dialog.is_some_and(|dialog| dialog.peer_user_id.is_some()) {
        return false;
    }
    let mut parent = match dialog.and_then(|dialog| dialog.parent_chat_id) {
        Some(parent) => Some(parent),
        None => server_chat_parent(bot, chat_id).await,
    };
    for _ in 0..8 {
        match parent {
            Some(chat_id) if chat_id == dm_chat_id => return true,
            Some(chat_id) => {
                let local = store.dialog(chat_id).await.ok().flatten();
                if local
                    .as_ref()
                    .is_some_and(|dialog| dialog.peer_user_id.is_some())
                {
                    return false;
                }
                parent = match local.and_then(|dialog| dialog.parent_chat_id) {
                    Some(parent) => Some(parent),
                    None => server_chat_parent(bot, chat_id).await,
                };
            }
            None => return false,
        }
    }
    false
}

/// A chat's parent as the server has it, remembered for the life of the
/// process (a chat never changes parent). The local copy is not enough: a
/// subthread opened without a parent message sends the bot no chat update, so
/// its first message leaves a local row with no parent, and the title update
/// that follows carries none either. A failed lookup is not remembered.
async fn server_chat_parent(bot: &InlineClient, chat_id: InlineId) -> Option<InlineId> {
    static PARENTS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<i64, Option<i64>>>,
    > = std::sync::OnceLock::new();
    let parents = PARENTS.get_or_init(Default::default);
    if let Some(known) = parents
        .lock()
        .ok()
        .and_then(|parents| parents.get(&chat_id.get()).copied())
    {
        return known.map(InlineId::new);
    }
    match super::v2::api::get_chat(bot, chat_id.get()).await {
        Ok(result) => {
            let parent = result.chat.and_then(|chat| chat.parent_chat_id);
            if let Ok(mut parents) = parents.lock() {
                parents.insert(chat_id.get(), parent);
            }
            parent.map(InlineId::new)
        }
        Err(error) => {
            log::warn!(target: "inline::bridge::dots", "chat {} parent lookup failed: {error}", chat_id.get());
            None
        }
    }
}

/// Turns a candidate into a relay event when the sender may use the Dot.
/// People need it shared with them; any chat but their own DM with the bot
/// also needs a mention. The owner can mention it anywhere, and needs none in
/// a subthread of their DM, which gets its own thread with the Dot. While the
/// relay answers its owner only, everyone who asks elsewhere is let through:
/// the relay says so and doesn't ask the Dot.
async fn admit_guest(
    bot: &InlineClient,
    store: &SqliteStore,
    dm_chat_id: InlineId,
    answers_other_chats: bool,
    candidate: GuestCandidate,
) -> Option<InlineEvent> {
    let dialog = store
        .dialog(InlineId::new(candidate.chat_id))
        .await
        .ok()
        .flatten();
    if candidate.from_owner
        && is_dm_subthread(
            bot,
            store,
            InlineId::new(candidate.chat_id),
            dialog.as_ref(),
            dm_chat_id,
        )
        .await
    {
        return Some(InlineEvent::Guest {
            chat_id: candidate.chat_id,
            message_id: candidate.message_id,
            sender_name: None,
            chat_title: dialog.and_then(|dialog| dialog.title),
            from: None,
            threaded: true,
            text: candidate.text,
        });
    }
    let direct = dialog
        .as_ref()
        .and_then(|dialog| dialog.peer_user_id)
        .is_some_and(|peer| peer.get() == candidate.sender_id);
    if !direct && !candidate.mentioned {
        return None;
    }
    let chat_title = (!direct)
        .then(|| dialog.and_then(|dialog| dialog.title))
        .flatten();
    if candidate.from_owner {
        return Some(InlineEvent::Guest {
            chat_id: candidate.chat_id,
            message_id: candidate.message_id,
            sender_name: None,
            chat_title,
            from: Some(guest_person(bot, store, candidate.sender_id).await),
            threaded: false,
            text: candidate.text,
        });
    }
    let allowed = !answers_other_chats
        || match super::v2::api::get_agent_access(bot, 0, candidate.sender_id).await {
            Ok(access) => {
                access.is_owner
                    || access
                        .operations
                        .contains(&(inline_protocol::proto::AgentGrantOperation::Invoke as i32))
            }
            Err(error) => {
                log::warn!(target: "inline::bridge::dots", "access check failed: {error}");
                false
            }
        };
    if !allowed {
        if direct {
            let mut reply = SendTextRequest::new(
                PeerRef::Chat {
                    chat_id: InlineId::new(candidate.chat_id),
                },
                "This bot hasn't been shared with you. Its owner can share it with /share.",
            );
            reply.reply_to_message_id = Some(InlineId::new(candidate.message_id));
            if let Ok(external_id) = BotDm::external(&format!(
                "guest-denied:{}:{}",
                candidate.chat_id, candidate.message_id
            )) {
                reply.external_id = Some(external_id);
            }
            if let Err(error) = bot.send_text(reply).await {
                log::warn!(target: "inline::bridge::dots", "denial not sent: {error}");
            }
        }
        return None;
    }
    let from = guest_person(bot, store, candidate.sender_id).await;
    Some(InlineEvent::Guest {
        chat_id: candidate.chat_id,
        message_id: candidate.message_id,
        sender_name: Some(from.name.clone()),
        chat_title,
        from: Some(from),
        threaded: false,
        text: candidate.text,
    })
}

/// One bot's relay as the bridge runs it: the remote side in a worker that
/// restarts with backoff, the Inline side here. Shared by every bridge built
/// on the relay (Dots, Muse, Grok Bot).
pub(crate) struct RelayHost<'a> {
    /// Log prefix, for a bridge serving several bots; empty for one.
    pub(crate) label: &'a str,
    pub(crate) log_target: &'static str,
    /// The remote network, as in "reconnecting to Muse".
    pub(crate) network: &'a str,
    pub(crate) relay: Arc<Relay>,
    pub(crate) bot: &'a InlineClient,
    pub(crate) inline_events: &'a mut LosslessEventReceiver,
    pub(crate) dm_chat_id: InlineId,
    /// When the bot was set up, in seconds. As with the coding agents,
    /// messages from before it are not input; `0` takes them all.
    pub(crate) accept_messages_after: i64,
    pub(crate) connection_lease: Option<&'a ProviderConnectionLease>,
    pub(crate) report: &'a (dyn Fn(&RelayHealth) + Sync),
}

/// Serves `host` until `stop` completes or the Inline event stream ends.
/// `map` turns a lossless Inline event into a relay event (`None` skips it);
/// an event the relay can't apply stays unacknowledged and comes back.
/// Serves one relay until `stop`. Inline events in the DM go to the relay;
/// a guest's message elsewhere is admitted through `guest_store` first.
pub(crate) async fn serve_relay(
    host: RelayHost<'_>,
    stop: impl std::future::Future<Output = ()>,
    guest_store: &SqliteStore,
    owner_user_id: i64,
) -> Result<(), String> {
    let RelayHost {
        label,
        log_target: target,
        network,
        relay,
        bot,
        inline_events,
        dm_chat_id,
        accept_messages_after,
        connection_lease,
        report,
    } = host;
    let at = if label.is_empty() {
        String::new()
    } else {
        format!("{label}: ")
    };
    // Typing is best-effort and only on the broadcast stream.
    let mut best_effort = bot.subscribe();
    let (stop_remote, remote_stopped) = tokio::sync::watch::channel(false);
    let mut remote = {
        let relay = relay.clone();
        tokio::spawn(async move { relay.run_remote(remote_stopped).await })
    };
    let mut health = relay.health();
    report(&health.borrow());
    let mut watch = ConnectorWatch::default();
    watch.observe(health.borrow().connector.as_ref());
    let mut remote_delay = Duration::from_secs(3);
    // Per unacknowledged delivery: failed tries and when the first failed.
    let mut failures: std::collections::HashMap<u64, (u32, tokio::time::Instant)> =
        std::collections::HashMap::new();
    tokio::pin!(stop);
    let result = loop {
        tokio::select! {
            _ = &mut stop => break Ok(()),
            outcome = &mut remote => {
                match outcome {
                    Ok(Ok(())) => log::warn!(target: target, "{at}remote worker ended unexpectedly"),
                    Ok(Err(error)) => log::warn!(target: target, "{at}remote worker failed: {error}"),
                    Err(error) => log::warn!(target: target, "{at}remote worker task failed: {error}"),
                }
                // Keep a sign-in problem visible; anything else is a reconnect.
                if !matches!(health.borrow().connector, Some(ConnectorHealth::NeedsLogin(_))) {
                    relay.set_connector_health(ConnectorHealth::Degraded(format!(
                        "reconnecting to {network}"
                    )));
                }
                report(&health.borrow());
                let relay = relay.clone();
                let mut remote_stopped = stop_remote.subscribe();
                let delay = remote_delay;
                remote = tokio::spawn(async move {
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {}
                        _ = remote_stopped.changed() => return Ok(()),
                    }
                    relay.run_remote(remote_stopped).await
                });
                remote_delay = (remote_delay * 2).min(Duration::from_secs(120));
            }
            changed = health.changed() => {
                if changed.is_ok() {
                    if matches!(health.borrow().connector, Some(ConnectorHealth::Ready)) {
                        remote_delay = Duration::from_secs(3);
                    }
                    report(&health.borrow());
                    watch.observe(health.borrow().connector.as_ref());
                }
            }
            (kind, reason) = watch.overdue() => {
                log::warn!(target: target, "{at}down for half an hour");
                crate::telemetry::report_bridge_connector_down(target, kind, &reason);
            }
            event = best_effort.recv() => {
                if let Ok(event @ ClientEvent::Typing { .. }) = event
                    && let Some(event) = relay_event(&event, dm_chat_id)
                    && let Err(error) = relay.handle_inline(event).await
                {
                    log::debug!(target: target, "{at}typing not applied: {error}");
                }
            }
            delivery = inline_events.recv_delivery() => {
                let Some(delivery) = delivery else {
                    break Err("Inline event stream ended".to_string());
                };
                if let Some(lease) = connection_lease {
                    lease.observe(delivery.event(), bot);
                }
                let mapped = match guest_candidate(delivery.event(), dm_chat_id, owner_user_id) {
                    _ if is_older_message(delivery.event(), accept_messages_after) => None,
                    Some(candidate) => {
                        let others = relay.answers_other_chats();
                        admit_guest(bot, guest_store, dm_chat_id, others, candidate).await
                    }
                    None => relay_event(delivery.event(), dm_chat_id),
                };
                if let Some(event) = mapped
                    && let Err(error) = relay.handle_inline(event).await
                {
                    // Unacknowledged deliveries come back. An outage is
                    // retried until it clears; any other failure (a server
                    // error during a deploy, say) is retried for
                    // EVENT_RETRY_FOR and then dropped, so it doesn't repeat
                    // whatever it already did forever.
                    let (tries, failing_for) = match delivery.delivery_id() {
                        Some(id) => {
                            let entry = failures
                                .entry(id)
                                .or_insert((0, tokio::time::Instant::now()));
                            entry.0 += 1;
                            (entry.0, entry.1.elapsed())
                        }
                        // Without an id it can't come back to be retried.
                        None => (1, EVENT_RETRY_FOR),
                    };
                    if error.is_transient() || failing_for < EVENT_RETRY_FOR {
                        log::warn!(target: target, "{at}inline event not applied, retrying: {error}");
                        let wait = if error.is_transient() {
                            Duration::from_secs(2)
                        } else {
                            Duration::from_secs(2u64.saturating_pow(tries.min(5)))
                                .min(EVENT_RETRY_MAX_WAIT)
                        };
                        tokio::time::sleep(wait).await;
                        continue;
                    }
                    log::warn!(target: target, "{at}inline event dropped after {tries} tries: {error}");
                }
                if let Some(id) = delivery.delivery_id() {
                    failures.remove(&id);
                }
                if let Err(error) = delivery.ack().await {
                    break Err(error.to_string());
                }
            }
        }
    };
    let _ = stop_remote.send(true);
    match tokio::time::timeout(Duration::from_secs(10), &mut remote).await {
        Ok(Ok(Err(error))) => log::warn!(target: target, "{at}relay stopped: {error}"),
        Ok(Err(error)) => log::warn!(target: target, "{at}relay task failed: {error}"),
        Err(_) => {
            remote.abort();
            let _ = remote.await;
        }
        _ => {}
    }
    result
}

/// Maps relay health onto the supervisor's readiness for an installation.
pub(crate) fn report_readiness(
    readiness: Option<&ProviderReadiness>,
    installation_id: &str,
    health: &RelayHealth,
    sign_in: &dyn Fn(&str) -> String,
) {
    let Some(readiness) = readiness else { return };
    match &health.connector {
        Some(ConnectorHealth::NeedsLogin(detail)) => {
            readiness.mark_needs_setup(installation_id, &sign_in(detail))
        }
        Some(ConnectorHealth::Degraded(detail)) => {
            readiness.mark_restarting_with_detail(installation_id, detail)
        }
        Some(ConnectorHealth::Ready) => readiness.mark_ready(installation_id),
        None => readiness.mark_restarting(installation_id),
    }
}

/// Whether `event` is a message sent before `accept_messages_after`. A bot
/// that starts for the first time, or without its local data, is handed what
/// was said in its chats before.
fn is_older_message(event: &ClientEvent, accept_messages_after: i64) -> bool {
    matches!(event, ClientEvent::MessageStored { message } if message.timestamp < accept_messages_after)
}

/// Maps a bot client event to a relay event for the owner DM. Events from
/// other chats, from the bot itself, and service rows are dropped.
pub(crate) fn relay_event(event: &ClientEvent, dm_chat_id: InlineId) -> Option<InlineEvent> {
    match event {
        ClientEvent::MessageStored { message } => {
            if message.chat_id != dm_chat_id
                || message.is_outgoing
                || message.metadata.is_service
                // The subthread's own message goes to the Dot, in a thread.
                || super::routing::is_subthread_parent_card(message)
            {
                return None;
            }
            let edited = message.metadata.edit_timestamp.is_some();
            // Edited messages arrive as the same id; the relay sends each id
            // once, so an edit of a delivered message is not resent, while a
            // message edited before the bridge saw it goes out as edited.
            let (text, media) = match &message.content {
                MessageContent::Text { text } => {
                    (entities_to_markdown(text, &message.metadata.entities), None)
                }
                MessageContent::Media {
                    url,
                    mime_type,
                    file_name,
                    caption,
                    size_bytes,
                    ..
                } => (
                    entities_to_markdown(
                        caption.as_deref().unwrap_or_default(),
                        &message.metadata.entities,
                    ),
                    Some(InlineMedia {
                        url: url.clone(),
                        name: file_name.clone(),
                        mime: mime_type.clone(),
                        size: *size_bytes,
                    }),
                ),
                // Visible rather than silently dropped.
                _ => {
                    return Some(InlineEvent::Unsupported {
                        message_id: message.message_id.get(),
                        sender_id: message.sender_id.get(),
                    });
                }
            };
            Some(InlineEvent::Message {
                message_id: message.message_id.get(),
                sender_id: message.sender_id.get(),
                text,
                reply_to: message.reply_to_message_id.map(InlineId::get),
                media,
                edited,
            })
        }
        ClientEvent::MessageDeleted {
            chat_id,
            message_id,
        } if *chat_id == dm_chat_id => Some(InlineEvent::Deleted {
            message_id: message_id.get(),
        }),
        ClientEvent::Typing {
            chat_id,
            user_id,
            is_typing,
        } if *chat_id == dm_chat_id => Some(InlineEvent::Typing {
            user_id: user_id.get(),
            active: *is_typing,
        }),
        ClientEvent::ReactionChanged {
            chat_id,
            message_id,
            user_id,
            reaction,
            removed,
        } if *chat_id == dm_chat_id => Some(InlineEvent::Reaction {
            message_id: message_id.get(),
            user_id: user_id.get(),
            emoji: reaction.clone(),
            removed: *removed,
        }),
        ClientEvent::MessageActionInvoked {
            interaction_id,
            chat_id,
            message_id,
            actor_user_id,
            data,
            ..
        } if *chat_id == dm_chat_id => Some(InlineEvent::Action {
            interaction_id: interaction_id.get(),
            message_id: message_id.get(),
            actor_id: actor_user_id.get(),
            data: data.clone(),
        }),
        _ => None,
    }
}

/// Builds the Dots client for a Codex executable.
pub(crate) fn dots_client(codex: &Path) -> Result<DotsClient, inline_dots::DotsError> {
    DotsClient::new(
        DotsConfig::default(),
        Arc::new(CodexAppServerTokenSource::new(codex)),
    )
}

/// Checks the Codex login and finds the Dot; used by setup and doctor.
pub(crate) async fn preflight(codex: &Path) -> Result<inline_dots::DotRoom, String> {
    let client = dots_client(codex).map_err(|error| error.to_string())?;
    inline_dots::discover(&client)
        .await
        .map_err(|error| error.to_string())
}

/// Whether this Codex/ChatGPT login has a Dot to bridge. Bounded so agent
/// discovery stays quick; a slow or failed check counts as unavailable.
pub(crate) async fn available(codex: &Path, timeout: Duration) -> bool {
    matches!(
        tokio::time::timeout(timeout, preflight(codex)).await,
        Ok(Ok(_))
    )
}

pub(crate) struct DotsLaunch<'a> {
    pub(crate) installation: &'a ProviderInstallationConfig,
    pub(crate) owner_user_id: i64,
    pub(crate) dm_chat_id: InlineId,
    pub(crate) bot: InlineClient,
    pub(crate) bot_store: SqliteStore,
    pub(crate) inline_events: LosslessEventReceiver,
    pub(crate) connection_lease: &'a ProviderConnectionLease,
    pub(crate) readiness: Option<&'a ProviderReadiness>,
    pub(crate) external_shutdown: Option<tokio::sync::watch::Receiver<bool>>,
    pub(crate) standalone_runtime: bool,
    pub(crate) profile: Option<ProfileSync>,
    pub(crate) owner_control: Option<Arc<super::owner_control::OwnerControl>>,
}

/// Serves the Dots relay until shutdown.
pub(crate) async fn run_dots_relay(
    launch: DotsLaunch<'_>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let DotsLaunch {
        installation,
        owner_user_id,
        dm_chat_id,
        bot,
        bot_store,
        mut inline_events,
        connection_lease,
        readiness,
        mut external_shutdown,
        standalone_runtime,
        profile,
        owner_control,
    } = launch;
    let client = dots_client(&installation.executable)?;
    let connector = Arc::new(DotsConnector::new(client, ConnectorSettings::default()));
    let store = Arc::new(RelayStore::open(
        &installation.state_dir.join("dots-relay.sqlite"),
    )?);
    let side = Arc::new(BotDm::new(
        bot.clone(),
        bot_store.clone(),
        dm_chat_id,
        profile,
        owner_control,
    )?);
    let relay = Arc::new(
        Relay::new(
            connector,
            side,
            store,
            RelayConfig {
                owner_user_id,
                agent_name: "Dot".into(),
                network_name: "ChatGPT".into(),
                request_salt: format!("bot-{}", installation.bot_user_id),
                mirror_owner_default: true,
            },
        )
        // ChatGPT's own reason already says how (`codex login`).
        .with_sign_out_notice(""),
    );
    relay.recover().await?;
    let installation_id = installation.installation_id.clone();
    let report = |health: &RelayHealth| {
        report_readiness(readiness, &installation_id, health, &|detail| {
            format!("ChatGPT: {detail}")
        })
    };
    eprintln!(
        "ChatGPT Dots bridge ready for @{}.",
        installation.bot_username
    );
    let stop = async {
        tokio::select! {
            _ = super::wait_for_standalone_termination(standalone_runtime) => {}
            _ = super::setup::wait_for_control_shutdown(&mut external_shutdown) => {}
        }
    };
    let result = serve_relay(
        RelayHost {
            label: "",
            log_target: "inline::bridge::dots",
            network: "ChatGPT",
            relay,
            bot: &bot,
            inline_events: &mut inline_events,
            dm_chat_id,
            accept_messages_after: installation.accept_messages_after,
            connection_lease: Some(connection_lease),
            report: &report,
        },
        stop,
        &bot_store,
        owner_user_id,
    )
    .await
    .map_err(io::Error::other);
    bot.shutdown().await?;
    Ok(result?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_client::{MessageMetadata, MessageRecord};

    fn stored(chat: i64, outgoing: bool, content: MessageContent, edited: bool) -> ClientEvent {
        ClientEvent::MessageStored {
            message: MessageRecord {
                chat_id: InlineId::new(chat),
                message_id: InlineId::new(9),
                sender_id: InlineId::new(100),
                timestamp: 1,
                is_outgoing: outgoing,
                content,
                reply_to_message_id: Some(InlineId::new(3)),
                metadata: MessageMetadata {
                    edit_timestamp: edited.then_some(2),
                    ..Default::default()
                },
                transaction: None,
            },
        }
    }

    #[test]
    fn only_owner_dm_messages_reach_the_relay() {
        let dm = InlineId::new(42);
        let text = MessageContent::Text { text: "hi".into() };
        assert_eq!(
            relay_event(&stored(42, false, text.clone(), false), dm),
            Some(InlineEvent::Message {
                message_id: 9,
                sender_id: 100,
                text: "hi".into(),
                reply_to: Some(3),
                media: None,
                edited: false,
            })
        );
        assert_eq!(
            relay_event(&stored(43, false, text.clone(), false), dm),
            None
        );
        assert_eq!(
            relay_event(&stored(42, true, text.clone(), false), dm),
            None
        );
        assert!(matches!(
            relay_event(&stored(42, false, text, true), dm),
            Some(InlineEvent::Message { message_id: 9, .. })
        ));
    }

    /// An agent that only notes what it is sent.
    #[derive(Default)]
    struct NotingAgent {
        sent: std::sync::Mutex<Vec<String>>,
    }

    impl inline_relay::Connector for NotingAgent {
        fn capabilities(&self) -> inline_relay::Capabilities {
            inline_relay::Capabilities {
                reactions: false,
                send_files: false,
                max_file_bytes: 0,
                edits: false,
                turns: false,
                reply_threads: false,
                interrupt: false,
                request_ids: true,
            }
        }
        fn run<'a>(
            &'a self,
            _checkpoint: Option<String>,
            events: tokio::sync::mpsc::Sender<inline_relay::ConnectorEvent>,
        ) -> BoxFuture<'a, inline_relay::ConnectorResult<()>> {
            Box::pin(async move {
                let ready = inline_relay::ConnectorEvent::Health(ConnectorHealth::Ready);
                let _ = events.send(ready).await;
                events.closed().await;
                Ok(())
            })
        }
        fn send<'a>(
            &'a self,
            message: &'a inline_relay::OutboundMessage,
        ) -> BoxFuture<'a, inline_relay::ConnectorResult<String>> {
            Box::pin(async move {
                let mut sent = self.sent.lock().unwrap();
                sent.push(message.text.clone());
                Ok(format!("remote-{}", sent.len()))
            })
        }
        fn find_sent<'a>(
            &'a self,
            _request_id: &'a str,
            _reply_to: Option<&'a str>,
        ) -> BoxFuture<'a, inline_relay::ConnectorResult<Option<String>>> {
            Box::pin(async { Ok(None) })
        }
        fn set_reaction<'a>(
            &'a self,
            _message_id: &'a str,
            _emoji: Option<&'a str>,
        ) -> BoxFuture<'a, inline_relay::ConnectorResult<()>> {
            Box::pin(async { Ok(()) })
        }
        fn fetch_file<'a>(
            &'a self,
            _message_id: &'a str,
            _file: &'a inline_relay::RemoteFile,
        ) -> BoxFuture<'a, inline_relay::ConnectorResult<Option<FileData>>> {
            Box::pin(async { Ok(None) })
        }
        fn answer_confirmation<'a>(
            &'a self,
            _message_id: &'a str,
            _key: &'a str,
            _accept: bool,
        ) -> BoxFuture<'a, inline_relay::ConnectorResult<inline_relay::ConfirmationAnswer>>
        {
            Box::pin(async { Ok(inline_relay::ConfirmationAnswer::Applied) })
        }
        fn describe(&self) -> BoxFuture<'_, String> {
            Box::pin(async { String::new() })
        }
    }

    /// The owner writing `text` at `timestamp`, naming the bot.
    fn said(chat: i64, id: i64, timestamp: i64, text: &str) -> ClientEvent {
        let content = MessageContent::Text { text: text.into() };
        let ClientEvent::MessageStored { mut message } = stored(chat, false, content, false) else {
            unreachable!();
        };
        message.message_id = InlineId::new(id);
        message.timestamp = timestamp;
        message.reply_to_message_id = None;
        message.metadata.mentioned = Some(true);
        ClientEvent::MessageStored { message }
    }

    /// Runs a bridge set up at `setup` over `state` while `events` arrive,
    /// until the agent was sent `last`. Returns what the agent was sent, and
    /// what the bot said, by chat and the message it replied to.
    async fn bridge_run(
        state: &Path,
        setup: i64,
        events: Vec<ClientEvent>,
        last: &str,
    ) -> (Vec<String>, Vec<(i64, i64, String)>) {
        const OWNER: i64 = 100;
        let dm_chat_id = InlineId::new(42);
        let backend = inline_client::InMemoryBackend::new();
        backend.push_event_batch(events);
        let bot = InlineClient::builder().backend(backend).build().spawn();
        let mut inline_events = bot.take_lossless_events().unwrap();
        bot.connect(inline_client::ConnectRequest::new(
            inline_client::AuthCredential::AccessToken {
                token: inline_client::AuthToken::try_new("synthetic-bot").unwrap(),
            },
        ))
        .await
        .unwrap();
        let mut seen = bot.subscribe();
        let bot_store = SqliteStore::open_in_memory().unwrap();
        let agent = Arc::new(NotingAgent::default());
        let relay = Arc::new(Relay::new(
            agent.clone(),
            Arc::new(BotDm::new(bot.clone(), bot_store.clone(), dm_chat_id, None, None).unwrap()),
            Arc::new(RelayStore::open(state).unwrap()),
            RelayConfig {
                owner_user_id: OWNER,
                agent_name: "Agent".into(),
                network_name: "Network".into(),
                request_salt: "bot-1".into(),
                mirror_owner_default: true,
            },
        ));
        relay.recover().await.unwrap();
        let arrived = async {
            while times(&agent.sent.lock().unwrap(), last) == 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        let served = serve_relay(
            RelayHost {
                label: "",
                log_target: "inline::bridge::dots",
                network: "Network",
                relay,
                bot: &bot,
                inline_events: &mut inline_events,
                dm_chat_id,
                accept_messages_after: setup,
                connection_lease: None,
                report: &|_| {},
            },
            arrived,
            &bot_store,
            OWNER,
        );
        tokio::time::timeout(Duration::from_secs(20), served)
            .await
            .expect("the last message reaches the agent")
            .unwrap();
        bot.shutdown().await.unwrap();
        let mut posted = Vec::new();
        while let Ok(event) = seen.try_recv() {
            if let ClientEvent::MessageStored { message } = event
                && message.is_outgoing
                && let MessageContent::Text { text } = message.content
            {
                let parent = message.reply_to_message_id.map_or(0, InlineId::get);
                posted.push((message.chat_id.get(), parent, text));
            }
        }
        (agent.sent.lock().unwrap().clone(), posted)
    }

    fn times(sent: &[String], word: &str) -> usize {
        sent.iter().filter(|text| text.contains(word)).count()
    }

    #[tokio::test]
    async fn messages_from_before_setup_are_not_sent_to_the_agent() {
        const SETUP: i64 = 1_000;
        let folder = tempfile::tempdir().unwrap();
        let state = folder.path().join("relay.sqlite");
        // What the chats hold when the bridge starts for the first time.
        let before_start = vec![
            said(42, 1, 10, "old-direct"),
            said(42, 2, SETUP - 1, "just-before-setup"),
            said(57, 3, 20, "old-elsewhere"),
            said(42, 4, SETUP, "at-setup"),
            said(42, 5, SETUP + 30, "before-the-start"),
        ];
        let (first, posted) =
            bridge_run(&state, SETUP, before_start.clone(), "before-the-start").await;
        assert_eq!(first.len(), 2, "{first:?}");
        assert!(posted.is_empty(), "{posted:?}");
        assert_eq!(times(&first, "at-setup"), 1);
        assert_eq!(times(&first, "before-the-start"), 1);

        // A restart that is handed everything again sends only what is new.
        let mut again = before_start.clone();
        again.push(said(42, 6, SETUP + 60, "after-the-restart"));
        let (second, _) = bridge_run(&state, SETUP, again, "after-the-restart").await;
        assert_eq!(second.len(), 1, "{second:?}");

        // Without a saved setup time nothing is left out.
        let unknown = folder.path().join("unknown.sqlite");
        let (all, posted) = bridge_run(&unknown, 0, before_start, "before-the-start").await;
        for word in [
            "old-direct",
            "just-before-setup",
            "at-setup",
            "before-the-start",
        ] {
            assert_eq!(times(&all, word), 1, "{word}: {all:?}");
        }
        assert_eq!(posted.len(), 1, "{posted:?}");
    }

    #[tokio::test]
    async fn in_other_chats_everyone_is_told_the_bot_only_answers_its_owner() {
        let by = |sender: i64, event: ClientEvent, mentioned: bool| {
            let ClientEvent::MessageStored { mut message } = event else {
                unreachable!();
            };
            message.sender_id = InlineId::new(sender);
            message.metadata.mentioned = Some(mentioned);
            ClientEvent::MessageStored { message }
        };
        let folder = tempfile::tempdir().unwrap();
        // Nobody the bot is shared with: Inline isn't even asked.
        let events = vec![
            said(57, 1, 10, "owner-elsewhere"),
            by(200, said(57, 2, 11, "someone-elsewhere"), true),
            by(200, said(57, 3, 12, "not-to-the-bot"), false),
            said(42, 4, 13, "owner-direct"),
        ];
        let state = folder.path().join("relay.sqlite");
        let (sent, posted) = bridge_run(&state, 0, events, "owner-direct").await;
        assert_eq!(sent, ["owner-direct"]);
        let sentence = |who: &str| {
            format!(
                "I only answer {who} in a direct message for now. Answering here is coming soon with an update."
            )
        };
        assert_eq!(
            posted,
            [(57, 1, sentence("you")), (57, 2, sentence("my owner")),]
        );
    }

    #[test]
    fn a_subthread_card_never_reaches_the_dot() {
        let dm = InlineId::new(42);
        let ClientEvent::MessageStored { mut message } = stored(
            42,
            false,
            MessageContent::Text {
                text: "Started a subthread: hi".into(),
            },
            false,
        ) else {
            unreachable!();
        };
        message.metadata.entities = vec![inline_client::MessageEntityRecord {
            kind: "TYPE_THREAD".into(),
            offset: 21,
            length: 2,
            user_id: None,
            agent_id: None,
            group_id: None,
            chat_id: Some(InlineId::new(57)),
            value: None,
        }];
        let in_dm = ClientEvent::MessageStored {
            message: message.clone(),
        };
        assert_eq!(relay_event(&in_dm, dm), None);
        message.chat_id = InlineId::new(43);
        let elsewhere = ClientEvent::MessageStored { message };
        assert!(guest_candidate(&elsewhere, dm, 100).is_none());
    }

    #[test]
    fn media_keeps_caption_and_link() {
        let media = MessageContent::Media {
            kind: MediaKind::Photo,
            file_id: "f".into(),
            url: Some("https://cdn.inline.chat/f".into()),
            mime_type: Some("image/png".into()),
            file_name: Some("a.png".into()),
            caption: Some("look".into()),
            size_bytes: Some(5),
            width: None,
            height: None,
            duration_ms: None,
        };
        let Some(InlineEvent::Message { text, media, .. }) =
            relay_event(&stored(42, false, media, false), InlineId::new(42))
        else {
            panic!("expected a message");
        };
        assert_eq!(text, "look");
        assert_eq!(
            media.unwrap().url.as_deref(),
            Some("https://cdn.inline.chat/f")
        );
    }

    #[test]
    fn reactions_and_clicks_are_scoped_to_the_dm() {
        let dm = InlineId::new(42);
        let reaction = ClientEvent::ReactionChanged {
            chat_id: InlineId::new(41),
            message_id: InlineId::new(1),
            user_id: InlineId::new(100),
            reaction: "👍".into(),
            removed: false,
        };
        assert_eq!(relay_event(&reaction, dm), None);
    }

    #[test]
    fn dots_provider_is_registered() {
        let asset = super::super::provider::provider_profile_asset(DOTS_PROVIDER_ID).unwrap();
        super::super::provider::validate_provider_profile_asset(asset).unwrap();
        assert_eq!(
            super::super::provider::provider_display_name(DOTS_PROVIDER_ID),
            Some(DOTS_DISPLAY_NAME)
        );
        let commands: Vec<_> = super::super::setup::agent_command_catalog(DOTS_PROVIDER_ID)
            .into_iter()
            .map(|command| command.command)
            .collect();
        assert_eq!(commands, ["help", "status", "mirror", "share"]);
    }

    #[test]
    fn deletes_typing_and_unknown_content_are_mapped() {
        let dm = InlineId::new(42);
        assert_eq!(
            relay_event(
                &ClientEvent::MessageDeleted {
                    chat_id: dm,
                    message_id: InlineId::new(5)
                },
                dm
            ),
            Some(InlineEvent::Deleted { message_id: 5 })
        );
        assert_eq!(
            relay_event(
                &ClientEvent::Typing {
                    chat_id: dm,
                    user_id: InlineId::new(100),
                    is_typing: true
                },
                dm
            ),
            Some(InlineEvent::Typing {
                user_id: 100,
                active: true
            })
        );
        let unsupported = MessageContent::Unsupported {
            reason: "poll".into(),
        };
        assert_eq!(
            relay_event(&stored(42, false, unsupported, false), dm),
            Some(InlineEvent::Unsupported {
                message_id: 9,
                sender_id: 100
            })
        );
    }

    fn entity(
        kind: &str,
        offset: i64,
        length: i64,
        value: Option<&str>,
    ) -> inline_client::MessageEntityRecord {
        inline_client::MessageEntityRecord {
            kind: kind.into(),
            offset,
            length,
            user_id: None,
            agent_id: None,
            group_id: None,
            chat_id: None,
            value: value.map(str::to_owned),
        }
    }

    #[test]
    fn guests_are_other_people_writing_outside_the_owner_dm() {
        let dm = InlineId::new(42);
        let text = MessageContent::Text { text: "hi".into() };
        let candidate = guest_candidate(&stored(43, false, text.clone(), false), dm, 1).unwrap();
        assert_eq!(
            (
                candidate.chat_id,
                candidate.message_id,
                candidate.sender_id,
                candidate.mentioned,
                candidate.text.as_str()
            ),
            (43, 9, 100, false, "hi")
        );
        assert!(guest_candidate(&stored(42, false, text.clone(), false), dm, 1).is_none());
        assert!(guest_candidate(&stored(43, true, text.clone(), false), dm, 1).is_none());
        // The owner can use their Dot outside the DM too.
        assert!(
            guest_candidate(&stored(43, false, text, false), dm, 100)
                .unwrap()
                .from_owner
        );
    }

    #[test]
    fn share_commands_name_users_by_mention_or_id() {
        let mention = inline_client::MessageEntityRecord {
            user_id: Some(InlineId::new(12)),
            ..entity("TYPE_MENTION", 7, 6, None)
        };
        let text = entities_to_markdown("/share @alice", std::slice::from_ref(&mention));
        assert_eq!(text, "/share [@alice](inline://user?id=12)");
        assert_eq!(
            command_user_ids("[@alice](inline://user?id=12) 7"),
            vec![7, 12]
        );
        assert!(command_user_ids("remove").is_empty());
        // Ordinary messages keep mentions as plain text.
        assert_eq!(
            entities_to_markdown("hi @alice", &[entity("TYPE_MENTION", 3, 6, None)]),
            "hi @alice"
        );
    }

    #[test]
    fn inline_formatting_reaches_the_agent_as_markdown() {
        let text = "see docs and run ls now";
        let entities = [
            entity("TYPE_TEXT_URL", 4, 4, Some("https://example.com/docs")),
            entity("TYPE_CODE", 17, 2, None),
            entity("TYPE_BOLD", 0, 3, None),
        ];
        assert_eq!(
            entities_to_markdown(text, &entities),
            "**see** [docs](https://example.com/docs) and run `ls` now"
        );
        // UTF-16 offsets past an emoji, and a nested bold link.
        let text = "👋 hi there";
        let entities = [
            entity("TYPE_BOLD", 3, 8, None),
            entity("TYPE_TEXT_URL", 6, 5, Some("https://x.y")),
        ];
        assert_eq!(
            entities_to_markdown(text, &entities),
            "👋 **hi [there](https://x.y)**"
        );
        assert_eq!(entities_to_markdown("plain", &[]), "plain");
        assert_eq!(
            entities_to_markdown("@sam hi", &[entity("TYPE_MENTION", 0, 4, None)]),
            "@sam hi"
        );
    }

    #[test]
    fn images_upload_as_photos() {
        assert_eq!(media_kind("image/png; charset=binary"), MediaKind::Photo);
        assert_eq!(media_kind("image/png"), MediaKind::Photo);
        assert_eq!(media_kind("application/pdf"), MediaKind::Document);
        assert_eq!(media_kind("image/webp"), MediaKind::Document);
    }
}

#[cfg(test)]
mod packaging_tests {
    // Evaluate the globs used by these context filters, including directory
    // exclusions and ordered negation. No Docker daemon is needed.
    fn included(path: &str, rules: &str) -> bool {
        let mut included = true;
        for line in rules
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
        {
            let (allow, pattern) = line.strip_prefix('!').map_or((false, line), |p| (true, p));
            let pattern = pattern.trim_matches('/');
            let mut regex = String::from("^");
            if !pattern.contains('/') && pattern != "**" {
                regex.push_str("(?:.*/)?");
            }
            let mut chars = pattern.chars().peekable();
            while let Some(c) = chars.next() {
                match c {
                    '*' if chars.peek() == Some(&'*') => {
                        chars.next();
                        if chars.peek() == Some(&'/') {
                            chars.next();
                            regex.push_str("(?:.*/)?");
                        } else {
                            regex.push_str(".*");
                        }
                    }
                    '*' => regex.push_str("[^/]*"),
                    '?' => regex.push_str("[^/]"),
                    c => regex.push_str(&regex::escape(&c.to_string())),
                }
            }
            regex.push_str("(?:/.*)?$");
            if regex::Regex::new(&regex).unwrap().is_match(path) {
                included = allow;
            }
        }
        included
    }

    #[test]
    fn dots_docker_context_keeps_rust_inputs_and_excludes_local_artifacts() {
        let rules = include_str!("../../packaging/dots/Dockerfile.dockerignore");
        let root_rules = include_str!("../../../.dockerignore");
        assert!(
            !included("cli/Cargo.toml", root_rules),
            "the root filter excludes the CLI"
        );
        for path in [
            "Cargo.toml",
            "Cargo.lock",
            "rust-toolchain.toml",
            "cli/Cargo.toml",
            "cli/build.rs",
            "cli/src/main.rs",
            "cli/assets/provider-avatars/dots.png",
            "cli/packaging/dots/entrypoint.sh",
            "cli/src/bridge/adapter_locks/amp/dist/index.js",
            "crates/dots/src/client.rs",
            "crates/relay/src/store.rs",
            "vendor/agent-client-protocol/Cargo.toml",
            "proto/core.proto",
            "skills/inline/SKILL.md",
            "skills/inline/agents/openai.yaml",
            "skills/inline/references/inline-cli.md",
        ] {
            assert!(
                included(path, rules),
                "required build input excluded: {path}"
            );
        }
        for path in [
            "target/debug/inline",
            "cli/target/debug/inline",
            "cli/node_modules/package/index.js",
            ".git/config",
            "cli/.env",
            "crates/relay/state.sqlite",
            "cli/debug.log",
        ] {
            assert!(!included(path, rules), "local artifact included: {path}");
        }
    }
}

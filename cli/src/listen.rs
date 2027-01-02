//! `inline listen`: stream the signed-in account's matching events as JSON
//! lines so an agent can wake on a message instead of polling.
//!
//! Events come from `inline-client`'s lossless stream, which recovers gaps
//! through sync. Filters run here, against what the account already
//! receives; no server-side subscription exists. A named listener keeps its
//! store and dedupe watermarks on disk and resumes after the last
//! acknowledged event (at-least-once: a crash before acknowledging replays
//! that event with the same `id`).

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use chrono::{TimeZone, Utc};
use clap::{Args, ValueEnum};
use inline_client::{
    ClientEvent, ClientIdentity, ClientStatus, ClientStore, ConnectRequest, ConversationKind,
    DialogNotificationMode, DialogRecord, InMemoryStore, InlineClient, InlineId, MediaKind,
    MessageContent, MessageRecord, NotificationMode, NudgeKind, SdkBackend, SqliteStore,
    UserRecord, UsersRequest,
};
use inline_protocol::proto;
use serde::{Deserialize, Serialize};

use crate::auth::AuthStore;
use crate::config::Config;
use crate::errors::{CliError, ReportedExit};
use crate::message_wait::{WAIT_TIMEOUT_EXIT_CODE, parse_wait_duration};
use crate::output;
use crate::state::LocalDb;

pub(crate) const LISTEN_HELP: &str = r#"Examples:
  inline listen --json                                   new messages to you, any chat
  inline listen --sender-id 42 --json                    anything user 42 posts
  inline listen --chat-id 123 --with-threads --json      a chat and its threads
  inline listen --user-id 42 --once --timeout 2h --json  the next DM from user 42
  inline listen --mentions-me --contains deploy --json
  inline listen --event message.created,reaction.added --chat-id 123 --json
  inline listen --name triage --space-id 7 --json        resumable across restarts
  inline listen --name agent --notifying --json          what would notify you
  inline listen --addressed-to-me --json                 DMs, mentions and replies to you

Filters: values of one flag are alternatives (comma-separated or repeated).
Where (--chat-id, --user-id, --space-id) are alternatives too; where, who
(--sender-id) and what (--mentions-me, --addressed-to-me, --notifying,
--contains) must all match. Your own messages and reactions are skipped unless
you pass --include-own.

--notifying delivers the new messages Inline would notify you about, by your
notification settings: a chat's own setting, else its parent chat's, else your
global one. Set what an agent watches the way a person would, for example
everything in two chats, mentions in the rest. Silent messages never notify;
an album notifies once. --addressed-to-me delivers messages that are for you
whatever the settings: every DM message, mentions of you (directly or through
a group), and replies to your messages.

Output with --json is one compact JSON object per line. The first line is
{"type":"ready",...} once the subscription is live; then one line per event:
  {"type":"message.created","id":"msg:123:456","at":"…","chatId":123,
   "messageId":456,"chat":{…},"from":{…},"message":{"text":"…",…}}
Types: message.created, message.updated, message.deleted, reaction.added,
reaction.removed. message.deleted covers messages sent while listening.
Deduplicate by "id": a named listener may replay its last event after a
crash.

Agents: run it in the background and treat each stdout line as a wake-up, or
pass --once so the process exiting is the signal. --count N stops after N
events. --timeout ends the run; with no event it prints {"type":"timeout"}
and exits 124. Connection drops are retried.

Without --name, events start now. With --name, a listener resumes after its
last delivered event, so nothing sent between runs is missed; one process per
name. To wait again and again, rerun the same named listener:
  inline listen --name inbox --once --json
"#;

#[derive(Copy, Clone, Debug, PartialEq, Eq, Hash, ValueEnum, Serialize, Deserialize)]
pub(crate) enum ListenEvent {
    #[value(name = "message.created")]
    #[serde(rename = "message.created")]
    MessageCreated,
    #[value(name = "message.updated")]
    #[serde(rename = "message.updated")]
    MessageUpdated,
    #[value(name = "message.deleted")]
    #[serde(rename = "message.deleted")]
    MessageDeleted,
    #[value(name = "reaction.added")]
    #[serde(rename = "reaction.added")]
    ReactionAdded,
    #[value(name = "reaction.removed")]
    #[serde(rename = "reaction.removed")]
    ReactionRemoved,
}

impl ListenEvent {
    fn name(self) -> &'static str {
        match self {
            Self::MessageCreated => "message.created",
            Self::MessageUpdated => "message.updated",
            Self::MessageDeleted => "message.deleted",
            Self::ReactionAdded => "reaction.added",
            Self::ReactionRemoved => "reaction.removed",
        }
    }
}

#[derive(Args, Debug)]
pub(crate) struct ListenArgs {
    #[arg(
        long = "event",
        short = 'e',
        value_enum,
        value_delimiter = ',',
        default_value = "message.created",
        help = "Event types to deliver"
    )]
    events: Vec<ListenEvent>,

    #[arg(
        long = "chat-id",
        short = 'c',
        value_delimiter = ',',
        value_parser = crate::validation::chat_id_arg,
        value_name = "CHAT_ID",
        help = "Only these chats"
    )]
    chat_ids: Vec<i64>,

    #[arg(
        long = "user-id",
        short = 'u',
        value_delimiter = ',',
        value_name = "USER_ID",
        help = "Only the DM with these users (never creates one)"
    )]
    user_ids: Vec<i64>,

    #[arg(
        long = "space-id",
        value_delimiter = ',',
        value_name = "SPACE_ID",
        help = "Only chats in these spaces"
    )]
    space_ids: Vec<i64>,

    #[arg(
        long,
        help = "With --chat-id, also match threads and subthreads under those chats"
    )]
    with_threads: bool,

    #[arg(
        long = "sender-id",
        value_delimiter = ',',
        value_name = "USER_ID",
        help = "Only messages or reactions by these users"
    )]
    sender_ids: Vec<i64>,

    #[arg(long, help = "Only messages that mention you")]
    mentions_me: bool,

    #[arg(
        long,
        help = "Only messages addressed to you: DMs, mentions of you (directly or through a group), and replies to your messages, quoted or in their threads"
    )]
    addressed_to_me: bool,

    #[arg(
        long,
        help = "Only new messages that would notify you, by your Inline notification settings"
    )]
    notifying: bool,

    #[arg(
        long = "contains",
        value_name = "TEXT",
        help = "Only messages whose text or caption contains this, ignoring case (repeat for any of several)"
    )]
    contains: Vec<String>,

    #[arg(long, help = "Also deliver your own messages and reactions")]
    include_own: bool,

    #[arg(
        long,
        help = "Exit after the first matching event (same as --count 1)",
        conflicts_with = "count"
    )]
    once: bool,

    #[arg(long, value_name = "N", help = "Exit after this many matching events")]
    count: Option<u64>,

    #[arg(
        long,
        value_name = "DURATION",
        help = "Stop after this long, e.g. 90s, 30m, 2h (max 24h)"
    )]
    timeout: Option<String>,

    #[arg(
        long,
        value_name = "NAME",
        help = "Durable listener name: resume after the last delivered event across restarts"
    )]
    name: Option<String>,
}

// ---------------------------------------------------------------------------
// Filtering

#[derive(Debug, Default)]
struct Filter {
    events: HashSet<ListenEvent>,
    chat_ids: HashSet<i64>,
    user_ids: HashSet<i64>,
    space_ids: HashSet<i64>,
    with_threads: bool,
    sender_ids: HashSet<i64>,
    mentions_me: bool,
    addressed_to_me: bool,
    notifying: bool,
    contains: Vec<String>,
    include_own: bool,
    me: Option<i64>,
}

/// What a filter needs to know about one event.
#[derive(Debug)]
struct Candidate<'a> {
    event: ListenEvent,
    chat_id: i64,
    /// Author of a message or user who reacted; unknown for deletions.
    actor_id: Option<i64>,
    outgoing: bool,
    mentioned: bool,
    text: Option<&'a str>,
}

/// Structural facts about a chat, from the dialog list.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct ChatFacts {
    title: Option<String>,
    kind: ConversationKind,
    peer_user_id: Option<i64>,
    space_id: Option<i64>,
    parent_chat_id: Option<i64>,
    parent_message_id: Option<i64>,
    /// This chat's own notification setting; absent inherits.
    notification_mode: Option<DialogNotificationMode>,
}

impl From<&DialogRecord> for ChatFacts {
    fn from(dialog: &DialogRecord) -> Self {
        Self {
            title: dialog.title.clone(),
            kind: dialog.kind,
            peer_user_id: dialog.peer_user_id.map(InlineId::get),
            space_id: dialog.space_id.map(InlineId::get),
            parent_chat_id: dialog.parent_chat_id.map(InlineId::get),
            parent_message_id: dialog.parent_message_id.map(InlineId::get),
            notification_mode: dialog.notification_mode,
        }
    }
}

enum Scope {
    Match,
    Reject,
    /// Only chat facts can decide.
    NeedsChat,
}

impl Filter {
    fn from_args(args: &ListenArgs, me: Option<i64>) -> Self {
        Self {
            events: args.events.iter().copied().collect(),
            chat_ids: args.chat_ids.iter().copied().collect(),
            user_ids: args.user_ids.iter().copied().collect(),
            space_ids: args.space_ids.iter().copied().collect(),
            with_threads: args.with_threads,
            sender_ids: args.sender_ids.iter().copied().collect(),
            mentions_me: args.mentions_me,
            addressed_to_me: args.addressed_to_me,
            notifying: args.notifying,
            contains: args
                .contains
                .iter()
                .map(|needle| needle.trim().to_lowercase())
                .filter(|needle| !needle.is_empty())
                .collect(),
            include_own: args.include_own,
            me,
        }
    }

    fn has_scope(&self) -> bool {
        !self.chat_ids.is_empty() || !self.user_ids.is_empty() || !self.space_ids.is_empty()
    }

    /// Cheap checks that need no chat lookup: type, who and what.
    fn matches_without_chat(&self, candidate: &Candidate<'_>) -> bool {
        if !self.events.contains(&candidate.event) {
            return false;
        }
        let own = candidate.outgoing
            || matches!((candidate.actor_id, self.me), (Some(actor), Some(me)) if actor == me);
        let asked_for_self = matches!(
            (candidate.actor_id, self.me),
            (Some(actor), Some(me)) if actor == me && self.sender_ids.contains(&me)
        );
        if own && !self.include_own && !asked_for_self {
            return false;
        }
        if !self.sender_ids.is_empty()
            && !candidate
                .actor_id
                .is_some_and(|actor| self.sender_ids.contains(&actor))
        {
            return false;
        }
        if self.mentions_me && !candidate.mentioned {
            return false;
        }
        // Both judge a message: edits can newly address you, but only a new
        // message notifies, and never your own.
        if self.addressed_to_me
            && !matches!(
                candidate.event,
                ListenEvent::MessageCreated | ListenEvent::MessageUpdated
            )
        {
            return false;
        }
        if (self.addressed_to_me || self.notifying) && own {
            return false;
        }
        if self.notifying && candidate.event != ListenEvent::MessageCreated {
            return false;
        }
        if !self.contains.is_empty() {
            let Some(text) = candidate.text else {
                return false;
            };
            let haystack = text.to_lowercase();
            if !self.contains.iter().any(|needle| haystack.contains(needle)) {
                return false;
            }
        }
        true
    }

    fn scope_without_chat(&self, chat_id: i64) -> Scope {
        if !self.has_scope() || self.chat_ids.contains(&chat_id) {
            return Scope::Match;
        }
        if self.user_ids.is_empty() && self.space_ids.is_empty() && !self.with_threads {
            return Scope::Reject;
        }
        Scope::NeedsChat
    }

    fn scope_with_chat(&self, chat_id: i64, chat: Option<&ChatFacts>) -> bool {
        match self.scope_without_chat(chat_id) {
            Scope::Match => true,
            Scope::Reject => false,
            Scope::NeedsChat => chat.is_some_and(|chat| {
                (self.with_threads
                    && chat
                        .parent_chat_id
                        .is_some_and(|parent| self.chat_ids.contains(&parent)))
                    || (chat.kind == ConversationKind::DirectMessage
                        && chat
                            .peer_user_id
                            .is_some_and(|user| self.user_ids.contains(&user)))
                    || chat
                        .space_id
                        .is_some_and(|space| self.space_ids.contains(&space))
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// Notification policy
//
// Mirrors the server's push decision (server/src/modules/notifications and
// messages.sendMessage) so `--notifying` delivers what would notify you.

/// Effective notification mode for one message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum NotifyMode {
    All,
    /// Mentions, replies to you and DMs.
    Mentions,
    /// Explicit mentions only, DMs included.
    OnlyMentions,
    Off,
}

/// The global mode as the server normalizes it; `None` when unset, which
/// notifies like `All`.
fn global_notify_mode(mode: Option<NotificationMode>, disable_dms: bool) -> Option<NotifyMode> {
    Some(match mode? {
        NotificationMode::All => NotifyMode::All,
        NotificationMode::None => NotifyMode::Off,
        NotificationMode::ImportantOnly => NotifyMode::Mentions,
        NotificationMode::Mentions if disable_dms => NotifyMode::OnlyMentions,
        NotificationMode::Mentions => NotifyMode::Mentions,
        NotificationMode::OnlyMentions => NotifyMode::OnlyMentions,
    })
}

fn global_notify_mode_from_proto(settings: &proto::NotificationSettings) -> Option<NotifyMode> {
    use proto::notification_settings::Mode;
    let mode = match Mode::try_from(settings.mode?).ok()? {
        Mode::All => NotificationMode::All,
        Mode::None => NotificationMode::None,
        Mode::Mentions => NotificationMode::Mentions,
        Mode::ImportantOnly => NotificationMode::ImportantOnly,
        Mode::OnlyMentions => NotificationMode::OnlyMentions,
        Mode::Unspecified => return None,
    };
    global_notify_mode(Some(mode), settings.disable_dm_notifications == Some(true))
}

fn dialog_notify_mode(mode: DialogNotificationMode) -> NotifyMode {
    match mode {
        DialogNotificationMode::All => NotifyMode::All,
        DialogNotificationMode::Mentions => NotifyMode::Mentions,
        DialogNotificationMode::None => NotifyMode::Off,
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct NotifyFacts {
    dm: bool,
    /// Mentioned directly or through a group.
    mentioned: bool,
    /// A reply to your message, or a message in a reply thread on yours.
    reply_to_me: bool,
    nudge: Option<NudgeKind>,
}

fn would_notify(mode: Option<NotifyMode>, facts: NotifyFacts) -> bool {
    let nudge = facts.nudge.is_some();
    match mode {
        Some(NotifyMode::Off) => facts.nudge == Some(NudgeKind::Urgent),
        Some(NotifyMode::OnlyMentions) => facts.mentioned || nudge,
        Some(NotifyMode::Mentions) => facts.mentioned || facts.reply_to_me || facts.dm || nudge,
        Some(NotifyMode::All) | None => true,
    }
}

// ---------------------------------------------------------------------------
// Replay suppression

/// Snapshot repairs re-store recent history; only messages past a chat's
/// watermark (or, in a chat not seen yet, sent after the floor) are new.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Watermarks {
    /// Unix seconds; messages older than this in an unseen chat are history.
    floor: i64,
    chats: HashMap<i64, i64>,
    /// Lowest new message id per chat: the start of what this listener has
    /// seen live. Repairs replay older tombstones as deletions.
    #[serde(default)]
    since: HashMap<i64, i64>,
    #[serde(skip)]
    recent: VecDeque<String>,
    #[serde(skip)]
    recent_set: HashSet<String>,
}

const MAX_TRACKED_CHATS: usize = 20_000;
const MAX_RECENT_IDS: usize = 4_096;
/// Tolerates a server clock slightly behind ours when seeding the floor.
const FLOOR_SLACK_SECONDS: i64 = 5;

impl Watermarks {
    fn starting_now(now: i64) -> Self {
        Self {
            floor: now - FLOOR_SLACK_SECONDS,
            ..Self::default()
        }
    }

    /// Whether a stored message is new, advancing the chat's watermark.
    /// Repairs re-store history oldest first, so an old message must never
    /// pass just because the one before it raised the watermark.
    fn admit_message(&mut self, chat_id: i64, message_id: i64, timestamp: i64) -> bool {
        let fresh = timestamp >= self.floor
            && self
                .chats
                .get(&chat_id)
                .is_none_or(|&seen| message_id > seen);
        let entry = self.chats.entry(chat_id).or_insert(message_id);
        if message_id > *entry {
            *entry = message_id;
        }
        if fresh {
            let since = self.since.entry(chat_id).or_insert(message_id);
            if message_id < *since {
                *since = message_id;
            }
        }
        if self.chats.len() > MAX_TRACKED_CHATS {
            // Rare; drop arbitrary chats rather than grow without bound.
            let excess: Vec<i64> = self
                .chats
                .keys()
                .copied()
                .filter(|id| *id != chat_id)
                .take(self.chats.len() - MAX_TRACKED_CHATS)
                .collect();
            for id in excess {
                self.chats.remove(&id);
                self.since.remove(&id);
            }
        }
        fresh
    }

    /// Whether a deletion concerns a message sent while listening.
    fn admit_deletion(&self, chat_id: i64, message_id: i64) -> bool {
        self.since
            .get(&chat_id)
            .is_some_and(|&since| message_id >= since)
    }

    /// Whether an occurrence id was not delivered recently.
    fn admit_occurrence(&mut self, id: &str) -> bool {
        if self.recent_set.contains(id) {
            return false;
        }
        self.recent_set.insert(id.to_string());
        self.recent.push_back(id.to_string());
        while self.recent.len() > MAX_RECENT_IDS {
            if let Some(old) = self.recent.pop_front() {
                self.recent_set.remove(&old);
            }
        }
        true
    }
}

// ---------------------------------------------------------------------------
// Output

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadyLine<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    events: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
    resumed: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TimeoutLine {
    #[serde(rename = "type")]
    kind: &'static str,
    matched: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct EventLine {
    #[serde(rename = "type")]
    kind: &'static str,
    id: String,
    at: String,
    chat_id: i64,
    message_id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat: Option<ChatOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    from: Option<UserOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<MessageOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    emoji: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ChatOut {
    id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    peer_user_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    space_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_chat_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_message_id: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct UserOut {
    id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_bot: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MessageOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    media: Option<MediaOut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply_to_message_id: Option<i64>,
    mentioned: bool,
    outgoing: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    service: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    edited_at: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MediaOut {
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    file_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mime_type: Option<String>,
}

fn rfc3339(unix_seconds: i64) -> String {
    Utc.timestamp_opt(unix_seconds, 0)
        .single()
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

fn message_text(message: &MessageRecord) -> Option<&str> {
    match &message.content {
        MessageContent::Text { text } => Some(text.as_str()),
        MessageContent::Media { caption, .. } => caption.as_deref(),
        _ => None,
    }
}

fn media_kind(kind: MediaKind) -> &'static str {
    match kind {
        MediaKind::Photo => "photo",
        MediaKind::Video => "video",
        MediaKind::Document => "document",
        MediaKind::Voice => "voice",
        _ => "media",
    }
}

fn message_out(message: &MessageRecord) -> MessageOut {
    let media = match &message.content {
        MessageContent::Media {
            kind,
            file_name,
            mime_type,
            ..
        } => Some(MediaOut {
            kind: media_kind(*kind),
            file_name: file_name.clone(),
            mime_type: mime_type.clone(),
        }),
        _ => None,
    };
    MessageOut {
        text: message_text(message)
            .filter(|text| !text.is_empty())
            .map(str::to_string),
        media,
        reply_to_message_id: message.reply_to_message_id.map(InlineId::get),
        mentioned: message.metadata.mentioned.unwrap_or(false),
        outgoing: message.is_outgoing,
        service: message.metadata.is_service,
        edited_at: message.metadata.edit_timestamp.map(rfc3339),
    }
}

fn chat_out(chat_id: i64, chat: &ChatFacts) -> ChatOut {
    let kind = match chat.kind {
        ConversationKind::DirectMessage => "dm",
        _ if chat.parent_message_id.is_some() => "reply_thread",
        _ if chat.parent_chat_id.is_some() => "subthread",
        ConversationKind::Chat => "chat",
        _ => "unknown",
    };
    ChatOut {
        id: chat_id,
        title: chat.title.clone(),
        kind,
        peer_user_id: chat.peer_user_id,
        space_id: chat.space_id,
        parent_chat_id: chat.parent_chat_id,
        parent_message_id: chat.parent_message_id,
    }
}

fn user_out(user_id: i64, user: Option<&UserRecord>) -> UserOut {
    let name = user.and_then(|user| {
        user.display_name.clone().or_else(|| {
            let joined = [user.first_name.as_deref(), user.last_name.as_deref()]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" ");
            (!joined.is_empty()).then_some(joined)
        })
    });
    UserOut {
        id: user_id,
        name,
        username: user.and_then(|user| user.username.clone()),
        is_bot: user.and_then(|user| user.is_bot),
    }
}

fn human_line(line: &EventLine) -> String {
    let time = chrono::DateTime::parse_from_rfc3339(&line.at)
        .map(|at| at.with_timezone(&chrono::Local).format("%H:%M").to_string())
        .unwrap_or_default();
    let place = line
        .chat
        .as_ref()
        .and_then(|chat| chat.title.clone())
        .map(|title| format!("#{title}"))
        .unwrap_or_else(|| format!("chat {}", line.chat_id));
    let who = line
        .from
        .as_ref()
        .map(|user| {
            user.name
                .clone()
                .or_else(|| user.username.clone())
                .unwrap_or_else(|| format!("user {}", user.id))
        })
        .unwrap_or_else(|| "someone".to_string());
    let body = match line.kind {
        "message.created" | "message.updated" => {
            let text = line
                .message
                .as_ref()
                .and_then(|message| {
                    message.text.clone().or_else(|| {
                        message
                            .media
                            .as_ref()
                            .map(|media| format!("[{}]", media.kind))
                    })
                })
                .unwrap_or_default();
            let edited = if line.kind == "message.updated" {
                " (edited)"
            } else {
                ""
            };
            format!("{who}{edited}: {}", text.replace('\n', " "))
        }
        "message.deleted" => format!("message {} deleted", line.message_id),
        "reaction.added" => format!(
            "{who} reacted {} to {}",
            line.emoji.as_deref().unwrap_or(""),
            line.message_id
        ),
        _ => format!(
            "{who} removed {} from {}",
            line.emoji.as_deref().unwrap_or(""),
            line.message_id
        ),
    };
    format!(
        "{}  {}  {}",
        output::style_dim(&time),
        output::style_dim(&place),
        body
    )
}

/// Writes one line; `false` when the reader went away.
fn emit(text: &str) -> io::Result<bool> {
    let mut stdout = io::stdout().lock();
    match writeln!(stdout, "{text}").and_then(|()| stdout.flush()) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::BrokenPipe => Ok(false),
        Err(error) => Err(error),
    }
}

// ---------------------------------------------------------------------------
// Durable listener files

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

struct NamedListener {
    directory: PathBuf,
    _lock: File,
}

impl NamedListener {
    fn open(
        data_dir: &Path,
        account: &str,
        name: &str,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let directory = data_dir.join("listen").join(account).join(name);
        fs::create_dir_all(&directory)?;
        let lock = File::options()
            .create(true)
            .truncate(false)
            .write(true)
            .open(directory.join("lock"))?;
        match lock.try_lock() {
            Ok(()) => {}
            Err(fs::TryLockError::WouldBlock) => {
                return Err(CliError::invalid_args(format!(
                    "Another `inline listen --name {name}` is already running."
                ))
                .into());
            }
            Err(fs::TryLockError::Error(error)) => return Err(error.into()),
        }
        Ok(Self {
            directory,
            _lock: lock,
        })
    }

    fn store_path(&self) -> PathBuf {
        self.directory.join("client.sqlite")
    }

    fn state_path(&self) -> PathBuf {
        self.directory.join("watermarks.json")
    }

    fn load(&self) -> Option<Watermarks> {
        let bytes = fs::read(self.state_path()).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    fn save(&self, watermarks: &Watermarks) -> io::Result<()> {
        let temporary = self.directory.join("watermarks.json.tmp");
        fs::write(&temporary, serde_json::to_vec(watermarks)?)?;
        fs::rename(temporary, self.state_path())
    }
}

// ---------------------------------------------------------------------------
// Chat and user lookups

/// How long a failed chat or user lookup is left alone before the next event
/// asks again, so a burst of events from one chat makes one failing request,
/// not one per event.
const FAILED_LOOKUP_RETRY: Duration = Duration::from_secs(30);

struct Directory {
    client: InlineClient,
    store: Arc<dyn ClientStore>,
    /// `None` remembers a chat the source could not show, so it is asked once.
    chats: HashMap<i64, Option<ChatFacts>>,
    users: HashMap<i64, Option<UserRecord>>,
    /// When a lookup last failed, for [`FAILED_LOOKUP_RETRY`].
    failed_chats: HashMap<i64, tokio::time::Instant>,
    failed_users: HashMap<i64, tokio::time::Instant>,
    /// Authors of replied-to and thread-anchor messages; `None` when gone.
    senders: HashMap<(i64, i64), Option<i64>>,
    /// Albums already seen, by chat and group id: only the first notifies.
    albums: HashSet<(i64, i64)>,
    album_order: VecDeque<(i64, i64)>,
    /// Global notification mode, for `--notifying`.
    global_mode: Option<NotifyMode>,
    /// Groups you belong to, per space, and when they were read.
    groups: HashMap<i64, (tokio::time::Instant, HashSet<i64>)>,
}

/// How long a space's group membership is trusted before it is read again.
const GROUP_MEMBERSHIP_TTL: Duration = Duration::from_secs(5 * 60);

const MAX_CACHED_SENDERS: usize = 10_000;
const MAX_TRACKED_ALBUMS: usize = 1_024;

fn recently_failed(failures: &HashMap<i64, tokio::time::Instant>, id: i64) -> bool {
    failures
        .get(&id)
        .is_some_and(|at| at.elapsed() < FAILED_LOOKUP_RETRY)
}

impl Directory {
    fn new(client: InlineClient, store: Arc<dyn ClientStore>) -> Self {
        Self {
            client,
            store,
            chats: HashMap::new(),
            users: HashMap::new(),
            failed_chats: HashMap::new(),
            failed_users: HashMap::new(),
            senders: HashMap::new(),
            albums: HashSet::new(),
            album_order: VecDeque::new(),
            global_mode: None,
            groups: HashMap::new(),
        }
    }

    /// Whether you belong to any of these groups of a space, from one
    /// GetUserGroups read per space every few minutes. When it can't be read,
    /// the last known list answers; without one the mention counts as yours,
    /// since a missed mention is worse than an extra one.
    async fn in_any_group(&mut self, space_id: i64, group_ids: &[i64]) -> bool {
        let fresh = self
            .groups
            .get(&space_id)
            .is_some_and(|(read, _)| read.elapsed() < GROUP_MEMBERSHIP_TTL);
        if !fresh {
            let result = self
                .client
                .invoke_rpc(
                    proto::Method::GetUserGroups,
                    proto::rpc_call::Input::GetUserGroups(proto::GetUserGroupsInput { space_id }),
                )
                .await;
            if let Ok(proto::rpc_result::Result::GetUserGroups(result)) = result {
                let mine = result
                    .groups
                    .iter()
                    .filter(|group| group.current_user_is_member)
                    .map(|group| group.id)
                    .collect();
                self.groups
                    .insert(space_id, (tokio::time::Instant::now(), mine));
            }
        }
        self.groups
            .get(&space_id)
            .is_none_or(|(_, mine)| group_ids.iter().any(|group| mine.contains(group)))
    }

    /// Reads the global notification mode from the server.
    async fn load_global_mode(&mut self) -> Result<(), Box<dyn std::error::Error>> {
        let result = self
            .client
            .invoke_rpc(
                proto::Method::GetUserSettings,
                proto::rpc_call::Input::GetUserSettings(proto::GetUserSettingsInput {}),
            )
            .await?;
        let proto::rpc_result::Result::GetUserSettings(result) = result else {
            return Err(io::Error::other("unexpected reply to GetUserSettings").into());
        };
        self.global_mode = result
            .user_settings
            .and_then(|settings| settings.notification_settings)
            .as_ref()
            .and_then(global_notify_mode_from_proto);
        Ok(())
    }

    /// Takes a settings change the client stored from a live update.
    async fn reload_global_mode(&mut self) {
        if let Ok(Some(settings)) = self.store.user_settings().await {
            self.global_mode = global_notify_mode(
                settings.notification_mode,
                settings.disable_dm_notifications == Some(true),
            );
        }
    }

    /// Takes a chat's notification setting the client stored from a live
    /// update.
    async fn refresh_chat_mode(&mut self, chat_id: i64) {
        let Some(Some(facts)) = self.chats.get_mut(&chat_id) else {
            return;
        };
        if let Ok(Some(dialog)) = self.store.dialog(InlineId::new(chat_id)).await {
            facts.notification_mode = dialog.notification_mode;
        }
    }

    /// The nearest explicit setting up the parent chain, else the global one.
    async fn effective_mode(&mut self, chat_id: i64, facts: &ChatFacts) -> Option<NotifyMode> {
        let mut seen = HashSet::from([chat_id]);
        let mut current = facts.clone();
        loop {
            if let Some(mode) = current.notification_mode {
                return Some(dialog_notify_mode(mode));
            }
            let Some(parent) = current.parent_chat_id else {
                break;
            };
            if !seen.insert(parent) {
                break;
            }
            match self.chat(parent).await {
                Some(parent) => current = parent,
                None => break,
            }
        }
        self.global_mode
    }

    /// Who sent a message: the local store, else one GetMessages call.
    /// Failures are not remembered, so the next event asks again.
    async fn sender_of(&mut self, chat_id: i64, message_id: i64) -> Option<i64> {
        if let Some(known) = self.senders.get(&(chat_id, message_id)) {
            return *known;
        }
        let stored = self
            .store
            .message(InlineId::new(chat_id), InlineId::new(message_id))
            .await
            .ok()
            .flatten();
        let sender = match stored {
            Some(message) => Some(message.sender_id.get()),
            None => {
                let result = self
                    .client
                    .invoke_rpc(
                        proto::Method::GetMessages,
                        proto::rpc_call::Input::GetMessages(proto::GetMessagesInput {
                            peer_id: Some(proto::InputPeer {
                                r#type: Some(proto::input_peer::Type::Chat(proto::InputPeerChat {
                                    chat_id,
                                })),
                            }),
                            message_ids: vec![message_id],
                        }),
                    )
                    .await
                    .ok()?;
                let proto::rpc_result::Result::GetMessages(result) = result else {
                    return None;
                };
                result
                    .messages
                    .iter()
                    .find(|message| message.id == message_id)
                    .map(|message| message.from_id)
            }
        };
        if self.senders.len() >= MAX_CACHED_SENDERS {
            self.senders.clear();
        }
        self.senders.insert((chat_id, message_id), sender);
        sender
    }

    async fn sent_by(&mut self, me: i64, chat_id: i64, message_id: Option<i64>) -> bool {
        match message_id {
            Some(message_id) => self.sender_of(chat_id, message_id).await == Some(me),
            None => false,
        }
    }

    /// Whether this is the first message seen from an album.
    fn first_of_album(&mut self, chat_id: i64, grouped_id: i64) -> bool {
        if !self.albums.insert((chat_id, grouped_id)) {
            return false;
        }
        self.album_order.push_back((chat_id, grouped_id));
        while self.album_order.len() > MAX_TRACKED_ALBUMS {
            if let Some(old) = self.album_order.pop_front() {
                self.albums.remove(&old);
            }
        }
        true
    }

    /// Local store first, then one GetChat for that chat only. A listener
    /// starts with an empty store, so this runs once per chat it hears from.
    async fn chat(&mut self, chat_id: i64) -> Option<ChatFacts> {
        if let Some(known) = self.chats.get(&chat_id) {
            return known.clone();
        }
        // A chat first heard of through a live message is stored as a stub
        // without its kind or parent; fetch it rather than judge by the stub.
        let stored = self
            .store
            .dialog(InlineId::new(chat_id))
            .await
            .ok()
            .flatten();
        let dialog = match stored {
            Some(dialog) if dialog.structure_known => Some(dialog),
            stub if recently_failed(&self.failed_chats, chat_id) => {
                return stub.as_ref().map(ChatFacts::from);
            }
            stub => match self.client.fetch_dialog(InlineId::new(chat_id)).await {
                Ok(dialog) => dialog.or(stub),
                Err(_) => {
                    self.failed_chats
                        .insert(chat_id, tokio::time::Instant::now());
                    return stub.as_ref().map(ChatFacts::from);
                }
            },
        };
        self.failed_chats.remove(&chat_id);
        let facts = dialog.as_ref().map(ChatFacts::from);
        self.chats.insert(chat_id, facts.clone());
        facts
    }

    async fn user(&mut self, user_id: i64) -> Option<UserRecord> {
        if let Some(known) = self.users.get(&user_id) {
            return known.clone();
        }
        let stored = self.store.user(InlineId::new(user_id)).await.ok().flatten();
        let user = match stored {
            Some(user) => Some(user),
            None if user_id <= 0 => None,
            None if recently_failed(&self.failed_users, user_id) => return None,
            None => match self
                .client
                .users(UsersRequest {
                    user_ids: vec![InlineId::new(user_id)],
                })
                .await
            {
                Ok(result) => result.users.into_iter().next(),
                Err(_) => {
                    self.failed_users
                        .insert(user_id, tokio::time::Instant::now());
                    return None;
                }
            },
        };
        self.failed_users.remove(&user_id);
        self.users.insert(user_id, user.clone());
        user
    }
}

// ---------------------------------------------------------------------------
// Event translation

/// One account event reduced to what listen can deliver.
enum Occurrence {
    Message {
        event: ListenEvent,
        message: Box<MessageRecord>,
    },
    Deleted {
        chat_id: i64,
        message_id: i64,
    },
    Reaction {
        chat_id: i64,
        message_id: i64,
        user_id: i64,
        emoji: String,
        removed: bool,
    },
}

impl Occurrence {
    fn id(&self) -> String {
        match self {
            Self::Message {
                event: ListenEvent::MessageUpdated,
                message,
            } => format!(
                "msg:{}:{}:edit:{}",
                message.chat_id.get(),
                message.message_id.get(),
                message
                    .metadata
                    .revision
                    .or(message.metadata.edit_timestamp)
                    .unwrap_or_default()
            ),
            Self::Message { message, .. } => {
                format!("msg:{}:{}", message.chat_id.get(), message.message_id.get())
            }
            Self::Deleted {
                chat_id,
                message_id,
            } => format!("del:{chat_id}:{message_id}"),
            Self::Reaction {
                chat_id,
                message_id,
                user_id,
                emoji,
                removed,
            } => format!(
                "react:{chat_id}:{message_id}:{user_id}:{emoji}:{}",
                if *removed { "removed" } else { "added" }
            ),
        }
    }

    fn candidate(&self) -> Candidate<'_> {
        match self {
            Self::Message { event, message } => Candidate {
                event: *event,
                chat_id: message.chat_id.get(),
                actor_id: Some(message.sender_id.get()),
                outgoing: message.is_outgoing,
                mentioned: message.metadata.mentioned.unwrap_or(false),
                text: message_text(message),
            },
            Self::Deleted { chat_id, .. } => Candidate {
                event: ListenEvent::MessageDeleted,
                chat_id: *chat_id,
                actor_id: None,
                outgoing: false,
                mentioned: false,
                text: None,
            },
            Self::Reaction {
                chat_id,
                user_id,
                removed,
                ..
            } => Candidate {
                event: if *removed {
                    ListenEvent::ReactionRemoved
                } else {
                    ListenEvent::ReactionAdded
                },
                chat_id: *chat_id,
                // The backend reports its own optimistic reactions as user 0.
                actor_id: (*user_id > 0).then_some(*user_id),
                outgoing: *user_id == 0,
                mentioned: false,
                text: None,
            },
        }
    }
}

/// Maps a client event to an occurrence, dropping replayed history.
fn occurrence_for(event: &ClientEvent, watermarks: &mut Watermarks) -> Option<Occurrence> {
    match event {
        ClientEvent::MessageStored { message } => {
            if message.transaction.is_some() {
                return None;
            }
            let chat_id = message.chat_id.get();
            let message_id = message.message_id.get();
            let fresh = watermarks.admit_message(chat_id, message_id, message.timestamp);
            if let Some(edited) = message.metadata.edit_timestamp {
                // An edit to an older message, unless repair re-stored it.
                return (edited >= watermarks.floor).then(|| Occurrence::Message {
                    event: ListenEvent::MessageUpdated,
                    message: Box::new(message.clone()),
                });
            }
            fresh.then(|| Occurrence::Message {
                event: ListenEvent::MessageCreated,
                message: Box::new(message.clone()),
            })
        }
        ClientEvent::MessageDeleted {
            chat_id,
            message_id,
        } => watermarks
            .admit_deletion(chat_id.get(), message_id.get())
            .then(|| Occurrence::Deleted {
                chat_id: chat_id.get(),
                message_id: message_id.get(),
            }),
        ClientEvent::ReactionChanged {
            chat_id,
            message_id,
            user_id,
            reaction,
            removed,
        } => Some(Occurrence::Reaction {
            chat_id: chat_id.get(),
            message_id: message_id.get(),
            user_id: user_id.get(),
            emoji: reaction.clone(),
            removed: *removed,
        }),
        _ => None,
    }
}

/// `--addressed-to-me` and `--notifying`. Facts that need a lookup (group
/// membership, reply authors, parent chats) are resolved only when their
/// answer could change the outcome.
async fn addressing_matches(
    filter: &Filter,
    occurrence: &Occurrence,
    chat: Option<&ChatFacts>,
    directory: &mut Directory,
) -> bool {
    if !filter.addressed_to_me && !filter.notifying {
        return true;
    }
    let (Occurrence::Message { message, .. }, Some(me), Some(chat)) = (occurrence, filter.me, chat)
    else {
        return false;
    };
    let mut facts = Addressing::new(me, message, chat);

    if filter.addressed_to_me
        && !facts.dm
        && !facts.mentioned(directory).await
        && !facts.replied_to_me(directory).await
        && !facts.in_thread_on_mine(directory).await
    {
        return false;
    }
    if !filter.notifying {
        return true;
    }

    if message.metadata.silent {
        return false;
    }
    let mode = directory.effective_mode(facts.chat_id, chat).await;
    let notifies = if !would_notify(mode, facts.notify_facts(true)) {
        false
    } else if would_notify(mode, facts.notify_facts(false)) {
        true
    } else {
        facts.mentioned(directory).await;
        if would_notify(mode, facts.notify_facts(false)) {
            true
        } else if !would_notify(mode, facts.notify_facts(true)) {
            false
        } else {
            facts.replied_to_me(directory).await || facts.in_thread_on_mine(directory).await
        }
    };
    notifies
        && message
            .metadata
            .grouped_id
            .is_none_or(|group| directory.first_of_album(facts.chat_id, group))
}

/// What one message says about you, looked up on first use.
struct Addressing<'a> {
    me: i64,
    chat_id: i64,
    chat: &'a ChatFacts,
    dm: bool,
    nudge: Option<NudgeKind>,
    reply_to: Option<i64>,
    group_ids: Vec<i64>,
    mentioned: Option<bool>,
    replied: Option<bool>,
    anchored: Option<bool>,
}

impl<'a> Addressing<'a> {
    fn new(me: i64, message: &MessageRecord, chat: &'a ChatFacts) -> Self {
        let direct = message.metadata.mentioned.unwrap_or(false);
        let group_ids: Vec<i64> = message
            .metadata
            .entities
            .iter()
            .filter_map(|entity| entity.group_id.map(InlineId::get))
            .collect();
        let reply_to = message.reply_to_message_id.map(InlineId::get);
        let anchored =
            (chat.parent_chat_id.is_none() || chat.parent_message_id.is_none()).then_some(false);
        Self {
            me,
            chat_id: message.chat_id.get(),
            chat,
            dm: chat.kind == ConversationKind::DirectMessage,
            nudge: message.metadata.nudge,
            reply_to,
            mentioned: (direct || group_ids.is_empty()).then_some(direct),
            group_ids,
            replied: reply_to.is_none().then_some(false),
            anchored,
        }
    }

    /// Mentioned directly, or through a group you belong to. The live
    /// message flag covers direct mentions only.
    async fn mentioned(&mut self, directory: &mut Directory) -> bool {
        if let Some(mentioned) = self.mentioned {
            return mentioned;
        }
        let mentioned = match self.chat.space_id {
            Some(space_id) => directory.in_any_group(space_id, &self.group_ids).await,
            None => false,
        };
        self.mentioned = Some(mentioned);
        mentioned
    }

    /// A direct reply to one of your messages.
    async fn replied_to_me(&mut self, directory: &mut Directory) -> bool {
        if let Some(replied) = self.replied {
            return replied;
        }
        let replied = directory
            .sent_by(self.me, self.chat_id, self.reply_to)
            .await;
        self.replied = Some(replied);
        replied
    }

    /// In a reply thread on one of your messages.
    async fn in_thread_on_mine(&mut self, directory: &mut Directory) -> bool {
        if let Some(anchored) = self.anchored {
            return anchored;
        }
        let anchored = match (self.chat.parent_chat_id, self.chat.parent_message_id) {
            (Some(parent), Some(anchor)) => directory.sent_by(self.me, parent, Some(anchor)).await,
            _ => false,
        };
        self.anchored = Some(anchored);
        anchored
    }

    /// Notification facts, taking what is not looked up yet as `unknown`.
    fn notify_facts(&self, unknown: bool) -> NotifyFacts {
        let reply = match (self.replied, self.anchored) {
            (Some(true), _) | (_, Some(true)) => true,
            (Some(false), Some(false)) => false,
            _ => unknown,
        };
        NotifyFacts {
            dm: self.dm,
            mentioned: self.mentioned.unwrap_or(unknown),
            reply_to_me: reply,
            nudge: self.nudge,
        }
    }
}

async fn render(
    occurrence: &Occurrence,
    chat: Option<&ChatFacts>,
    directory: &mut Directory,
) -> EventLine {
    let candidate = occurrence.candidate();
    let from = match candidate.actor_id {
        Some(actor) => Some(user_out(actor, directory.user(actor).await.as_ref())),
        None => None,
    };
    let chat_id = candidate.chat_id;
    let chat = chat.map(|facts| chat_out(chat_id, facts));
    match occurrence {
        Occurrence::Message { event, message } => EventLine {
            kind: event.name(),
            id: occurrence.id(),
            at: rfc3339(
                message
                    .metadata
                    .edit_timestamp
                    .filter(|_| *event == ListenEvent::MessageUpdated)
                    .unwrap_or(message.timestamp),
            ),
            chat_id,
            message_id: message.message_id.get(),
            chat,
            from,
            message: Some(message_out(message)),
            emoji: None,
        },
        Occurrence::Deleted { message_id, .. } => EventLine {
            kind: ListenEvent::MessageDeleted.name(),
            id: occurrence.id(),
            at: rfc3339(Utc::now().timestamp()),
            chat_id,
            message_id: *message_id,
            chat,
            from: None,
            message: None,
            emoji: None,
        },
        Occurrence::Reaction {
            message_id, emoji, ..
        } => EventLine {
            kind: candidate.event.name(),
            id: occurrence.id(),
            at: rfc3339(Utc::now().timestamp()),
            chat_id,
            message_id: *message_id,
            chat,
            from,
            message: None,
            emoji: Some(emoji.clone()),
        },
    }
}

// ---------------------------------------------------------------------------
// Command

pub(crate) async fn run(
    args: ListenArgs,
    config: &Config,
    auth_store: &AuthStore,
    local_db: &LocalDb,
    json: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(name) = args.name.as_deref()
        && !valid_name(name)
    {
        return Err(
            CliError::invalid_args("--name takes 1-64 letters, digits, '-' or '_'.").into(),
        );
    }
    if args.with_threads && args.chat_ids.is_empty() {
        return Err(CliError::invalid_args("--with-threads needs --chat-id.").into());
    }
    if args.notifying && !args.events.contains(&ListenEvent::MessageCreated) {
        return Err(CliError::invalid_args(
            "--notifying matches new messages only; include --event message.created.",
        )
        .into());
    }
    if args.addressed_to_me
        && !args.events.iter().any(|event| {
            matches!(
                event,
                ListenEvent::MessageCreated | ListenEvent::MessageUpdated
            )
        })
    {
        return Err(CliError::invalid_args(
            "--addressed-to-me matches messages; include --event message.created or message.updated.",
        )
        .into());
    }
    let limit = if args.once { Some(1) } else { args.count };
    if limit == Some(0) {
        return Err(CliError::invalid_args("--count must be at least 1.").into());
    }
    let timeout = args
        .timeout
        .as_deref()
        .map(|raw| parse_wait_duration("--timeout", raw))
        .transpose()
        .map_err(CliError::invalid_args)?;

    let credential = crate::require_owner_credential(auth_store)?;
    let me = match local_db.load()?.current_user.map(|user| user.id) {
        Some(id) => id,
        None => {
            let me = crate::fetch_authenticated_me(config, auth_store).await?;
            let id = me.id;
            local_db.set_current_user(me)?;
            id
        }
    };
    let filter = Filter::from_args(&args, Some(me));
    let account = format!("user-{me}");

    let named = match args.name.as_deref() {
        Some(name) => Some(NamedListener::open(&config.data_dir, &account, name)?),
        None => None,
    };
    let resumed_state = named.as_ref().and_then(NamedListener::load);
    let resumed = resumed_state.is_some();
    let mut watermarks =
        resumed_state.unwrap_or_else(|| Watermarks::starting_now(Utc::now().timestamp()));

    let store: Arc<dyn ClientStore> = match &named {
        Some(named) => Arc::new(SqliteStore::open(named.store_path())?),
        None => Arc::new(InMemoryStore::new()),
    };
    let backend = SdkBackend::builder()
        .api_base_url(config.api_base_url.clone())
        .realtime_url(config.realtime_url.clone())
        .identity(ClientIdentity::new(
            "inline-cli-listen",
            env!("CARGO_PKG_VERSION"),
        ))
        .enable_realtime_handshake()
        .shared_store(store.clone())
        .build()?;
    let client = InlineClient::builder().backend(backend).build().spawn();
    let mut events = client
        .take_lossless_events()
        .ok_or_else(|| io::Error::other("listen event stream was already claimed"))?;
    let mut request =
        ConnectRequest::new(credential).with_account_namespace(format!("cli-listen-{account}"));
    if !resumed {
        // A listener only wants what happens next: take the server's current
        // position instead of reading (and discarding) the account's history.
        request = request.start_at_current_position();
    }
    if let Err(error) = client.connect(request).await {
        let _ = tokio::time::timeout(Duration::from_secs(3), client.shutdown()).await;
        if let inline_client::ClientRequestError::Backend(backend) = &error
            && backend.category == inline_client::ClientErrorCategory::RateLimited
        {
            // Fresh listeners replay the same catch-up page; the server
            // slows a session that keeps asking for it.
            let retry = backend
                .retry_after_seconds
                .map(|seconds| format!(" Retry in {seconds}s."))
                .unwrap_or_default();
            return Err(CliError {
                code: "rate_limited",
                message: format!("Inline is rate limiting new listeners on this session.{retry}"),
                hint: Some(
                    "To wait repeatedly, reuse one named listener (`--name NAME --once`): it resumes where it stopped instead of starting over."
                        .to_string(),
                ),
                examples: vec!["inline listen --name inbox --once --json".to_string()],
            }
            .into());
        }
        return Err(error.into());
    }
    if let Some(named) = &named {
        named.save(&watermarks)?;
    }

    let mut directory = Directory::new(client.clone(), store);
    if filter.notifying
        && let Err(error) = directory.load_global_mode().await
    {
        let _ = tokio::time::timeout(Duration::from_secs(3), client.shutdown()).await;
        return Err(error);
    }

    let mut event_names: Vec<&'static str> =
        filter.events.iter().map(|event| event.name()).collect();
    event_names.sort_unstable();
    if json {
        let ready = ReadyLine {
            kind: "ready",
            events: event_names,
            user_id: Some(me),
            name: args.name.as_deref(),
            resumed,
        };
        if !emit(&serde_json::to_string(&ready)?)? {
            let _ = tokio::time::timeout(Duration::from_secs(3), client.shutdown()).await;
            return Ok(());
        }
    } else {
        eprintln!(
            "{}",
            output::style_dim(&format!(
                "Listening for {}{}. Press Ctrl-C to stop.",
                event_names.join(", "),
                if resumed { " (resumed)" } else { "" }
            ))
        );
    }

    let deadline = timeout.map(|timeout| tokio::time::Instant::now() + timeout);
    let mut matched: u64 = 0;
    let mut dirty = false;
    let mut last_save = tokio::time::Instant::now();

    let outcome: Result<bool, Box<dyn std::error::Error>> =
        async {
            loop {
                let delivery = tokio::select! {
                    delivery = events.recv_delivery() => delivery,
                    () = sleep_until_or_forever(deadline) => return Ok(false),
                };
                let Some(delivery) = delivery else {
                    return Err(io::Error::other("the Inline connection ended").into());
                };
                match delivery.event() {
                    ClientEvent::StatusChanged {
                        status:
                            ClientStatus::AuthExpired
                            | ClientStatus::LoggedOut
                            | ClientStatus::AuthRequired,
                        ..
                    } => {
                        return Err(CliError::not_authenticated().into());
                    }
                    ClientEvent::StatusChanged {
                        status: ClientStatus::Reconnecting,
                        ..
                    } if !json => eprintln!("{}", output::style_dim("Reconnecting…")),
                    _ => {}
                }

                if filter.notifying {
                    match delivery.event() {
                        ClientEvent::ChatUpserted { chat_id } => {
                            directory.refresh_chat_mode(chat_id.get()).await;
                        }
                        ClientEvent::UserSettingsChanged {} => directory.reload_global_mode().await,
                        _ => {}
                    }
                }

                let occurrence = occurrence_for(delivery.event(), &mut watermarks);
                if matches!(delivery.event(), ClientEvent::MessageStored { .. }) {
                    dirty = true;
                }
                let mut line = None;
                if let Some(occurrence) = occurrence {
                    let candidate = occurrence.candidate();
                    if filter.matches_without_chat(&candidate) {
                        let needs_chat =
                            !matches!(filter.scope_without_chat(candidate.chat_id), Scope::Reject);
                        let chat = if needs_chat {
                            directory.chat(candidate.chat_id).await
                        } else {
                            None
                        };
                        if filter.scope_with_chat(candidate.chat_id, chat.as_ref())
                            && addressing_matches(
                                &filter,
                                &occurrence,
                                chat.as_ref(),
                                &mut directory,
                            )
                            .await
                            && watermarks.admit_occurrence(&occurrence.id())
                        {
                            line = Some(render(&occurrence, chat.as_ref(), &mut directory).await);
                        }
                    }
                }

                if let Some(line) = line {
                    if let Some(named) = &named {
                        named.save(&watermarks)?;
                        dirty = false;
                        last_save = tokio::time::Instant::now();
                    }
                    let text = if json {
                        serde_json::to_string(&line)?
                    } else {
                        human_line(&line)
                    };
                    if !emit(&text)? {
                        return Ok(true);
                    }
                    delivery.ack().await?;
                    matched += 1;
                    if limit.is_some_and(|limit| matched >= limit) {
                        return Ok(true);
                    }
                } else {
                    delivery.ack().await?;
                }

                if dirty
                    && let Some(named) = &named
                    && last_save.elapsed() >= Duration::from_secs(1)
                {
                    named.save(&watermarks)?;
                    dirty = false;
                    last_save = tokio::time::Instant::now();
                }
            }
        }
        .await;

    if let Some(named) = &named {
        let _ = named.save(&watermarks);
    }
    let _ = tokio::time::timeout(Duration::from_secs(3), client.shutdown()).await;

    let finished = outcome?;
    if !finished && matched == 0 {
        if json {
            let _ = emit(&serde_json::to_string(&TimeoutLine {
                kind: "timeout",
                matched,
            })?);
        } else {
            eprintln!(
                "{}",
                output::style_dim("No matching events before the timeout.")
            );
        }
        return Err(ReportedExit(WAIT_TIMEOUT_EXIT_CODE).into());
    }
    Ok(())
}

async fn sleep_until_or_forever(deadline: Option<tokio::time::Instant>) {
    match deadline {
        Some(deadline) => tokio::time::sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_client::MessageMetadata;

    fn message(
        chat_id: i64,
        message_id: i64,
        sender_id: i64,
        timestamp: i64,
        text: &str,
    ) -> MessageRecord {
        MessageRecord {
            chat_id: InlineId::new(chat_id),
            message_id: InlineId::new(message_id),
            sender_id: InlineId::new(sender_id),
            timestamp,
            is_outgoing: false,
            content: MessageContent::Text {
                text: text.to_string(),
            },
            reply_to_message_id: None,
            metadata: MessageMetadata::default(),
            transaction: None,
        }
    }

    fn filter(configure: impl FnOnce(&mut Filter)) -> Filter {
        let mut filter = Filter {
            events: [ListenEvent::MessageCreated].into_iter().collect(),
            me: Some(1),
            ..Filter::default()
        };
        configure(&mut filter);
        filter
    }

    fn created(chat_id: i64, sender_id: i64, text: &str) -> Occurrence {
        Occurrence::Message {
            event: ListenEvent::MessageCreated,
            message: Box::new(message(chat_id, 10, sender_id, 1_000, text)),
        }
    }

    #[test]
    fn skips_own_messages_unless_asked() {
        let own = created(5, 1, "hi");
        assert!(!filter(|_| {}).matches_without_chat(&own.candidate()));
        assert!(filter(|f| f.include_own = true).matches_without_chat(&own.candidate()));
        assert!(
            filter(|f| {
                f.sender_ids.insert(1);
            })
            .matches_without_chat(&own.candidate())
        );
        assert!(filter(|_| {}).matches_without_chat(&created(5, 2, "hi").candidate()));
    }

    #[test]
    fn who_and_what_must_all_match() {
        let f = filter(|f| {
            f.sender_ids.insert(42);
            f.contains = vec!["deploy".to_string()];
        });
        assert!(f.matches_without_chat(&created(5, 42, "Ready to DEPLOY?").candidate()));
        assert!(!f.matches_without_chat(&created(5, 42, "lunch?").candidate()));
        assert!(!f.matches_without_chat(&created(5, 43, "deploy").candidate()));
    }

    #[test]
    fn mentions_require_the_mention_flag() {
        let f = filter(|f| f.mentions_me = true);
        let mut occurrence = created(5, 2, "hey");
        assert!(!f.matches_without_chat(&occurrence.candidate()));
        if let Occurrence::Message { message, .. } = &mut occurrence {
            message.metadata.mentioned = Some(true);
        }
        assert!(f.matches_without_chat(&occurrence.candidate()));
    }

    #[test]
    fn notifying_and_addressed_judge_messages_only() {
        let notifying = filter(|f| {
            f.notifying = true;
            f.include_own = true;
            f.events.insert(ListenEvent::MessageUpdated);
            f.events.insert(ListenEvent::ReactionAdded);
        });
        assert!(notifying.matches_without_chat(&created(5, 2, "hi").candidate()));
        assert!(!notifying.matches_without_chat(&created(5, 1, "mine").candidate()));
        let edited = Occurrence::Message {
            event: ListenEvent::MessageUpdated,
            message: Box::new(message(5, 10, 2, 1_000, "hi")),
        };
        assert!(!notifying.matches_without_chat(&edited.candidate()));
        let reaction = Occurrence::Reaction {
            chat_id: 5,
            message_id: 10,
            user_id: 2,
            emoji: "👍".to_string(),
            removed: false,
        };
        assert!(!notifying.matches_without_chat(&reaction.candidate()));

        let addressed = filter(|f| {
            f.addressed_to_me = true;
            f.events.insert(ListenEvent::MessageUpdated);
            f.events.insert(ListenEvent::ReactionAdded);
        });
        assert!(addressed.matches_without_chat(&edited.candidate()));
        assert!(!addressed.matches_without_chat(&reaction.candidate()));
    }

    #[tokio::test]
    async fn an_answer_in_the_thread_of_your_message_is_addressed_to_you() {
        let mut directory = Directory::new(
            InlineClient::builder().build().spawn(),
            Arc::new(InMemoryStore::new()),
        );
        // Message 40 is mine, message 41 is someone else's.
        directory.senders.insert((5, 40), Some(1));
        directory.senders.insert((5, 41), Some(3));
        let thread_on = |anchor| ChatFacts {
            title: None,
            kind: ConversationKind::Chat,
            peer_user_id: None,
            space_id: None,
            parent_chat_id: Some(5),
            parent_message_id: Some(anchor),
            notification_mode: None,
        };
        let addressed = filter(|f| f.addressed_to_me = true);
        let answer = created(6, 2, "yes, ship it");
        for (anchor, expected) in [(40, true), (41, false)] {
            let chat = thread_on(anchor);
            assert_eq!(
                addressing_matches(&addressed, &answer, Some(&chat), &mut directory).await,
                expected,
                "thread on message {anchor}"
            );
        }
    }

    #[test]
    fn global_mode_normalizes_like_the_server() {
        assert_eq!(global_notify_mode(None, false), None);
        assert_eq!(
            global_notify_mode(Some(NotificationMode::All), true),
            Some(NotifyMode::All)
        );
        assert_eq!(
            global_notify_mode(Some(NotificationMode::Mentions), false),
            Some(NotifyMode::Mentions)
        );
        assert_eq!(
            global_notify_mode(Some(NotificationMode::Mentions), true),
            Some(NotifyMode::OnlyMentions)
        );
        assert_eq!(
            global_notify_mode(Some(NotificationMode::ImportantOnly), true),
            Some(NotifyMode::Mentions)
        );
        assert_eq!(
            global_notify_mode(Some(NotificationMode::None), false),
            Some(NotifyMode::Off)
        );
        let wire = proto::NotificationSettings {
            mode: Some(proto::notification_settings::Mode::Mentions as i32),
            disable_dm_notifications: Some(true),
            ..Default::default()
        };
        assert_eq!(
            global_notify_mode_from_proto(&wire),
            Some(NotifyMode::OnlyMentions)
        );
    }

    #[test]
    fn notification_decision_matches_the_server() {
        let plain = NotifyFacts::default();
        let dm = NotifyFacts { dm: true, ..plain };
        let mention = NotifyFacts {
            mentioned: true,
            ..plain
        };
        let reply = NotifyFacts {
            reply_to_me: true,
            ..plain
        };
        let nudge = NotifyFacts {
            dm: true,
            nudge: Some(NudgeKind::Normal),
            ..plain
        };
        let urgent = NotifyFacts {
            dm: true,
            nudge: Some(NudgeKind::Urgent),
            ..plain
        };

        for facts in [plain, dm, mention, reply, nudge, urgent] {
            assert!(would_notify(None, facts));
            assert!(would_notify(Some(NotifyMode::All), facts));
        }

        let mentions = Some(NotifyMode::Mentions);
        assert!(!would_notify(mentions, plain));
        assert!(would_notify(mentions, dm));
        assert!(would_notify(mentions, mention));
        assert!(would_notify(mentions, reply));
        assert!(would_notify(mentions, nudge));

        let only = Some(NotifyMode::OnlyMentions);
        assert!(!would_notify(only, plain));
        assert!(!would_notify(only, dm));
        assert!(!would_notify(only, reply));
        assert!(would_notify(only, mention));
        assert!(would_notify(only, nudge));

        let off = Some(NotifyMode::Off);
        assert!(!would_notify(off, mention));
        assert!(!would_notify(off, nudge));
        assert!(would_notify(off, urgent));
    }

    #[test]
    fn addressing_starts_from_what_the_message_says() {
        let chat = ChatFacts {
            kind: ConversationKind::Chat,
            space_id: Some(3),
            ..ChatFacts::default()
        };
        let mut plain = message(5, 10, 2, 1_000, "hi");
        let facts = Addressing::new(1, &plain, &chat);
        // Nothing to look up: no mention entities, no reply, not a thread.
        assert_eq!(facts.mentioned, Some(false));
        assert_eq!(facts.replied, Some(false));
        assert_eq!(facts.anchored, Some(false));
        assert!(!facts.notify_facts(true).mentioned);
        assert!(!facts.notify_facts(true).reply_to_me);

        plain.reply_to_message_id = Some(InlineId::new(9));
        plain.metadata.entities = vec![inline_client::MessageEntityRecord {
            kind: "TYPE_GROUP_MENTION".to_string(),
            offset: 0,
            length: 3,
            user_id: None,
            agent_id: None,
            group_id: Some(InlineId::new(4)),
            chat_id: None,
            value: None,
        }];
        let facts = Addressing::new(1, &plain, &chat);
        assert_eq!(facts.mentioned, None);
        assert_eq!(facts.replied, None);
        assert!(facts.notify_facts(true).mentioned);
        assert!(!facts.notify_facts(false).mentioned);

        plain.metadata.mentioned = Some(true);
        let facts = Addressing::new(1, &plain, &chat);
        assert_eq!(facts.mentioned, Some(true));

        let thread = ChatFacts {
            parent_chat_id: Some(5),
            parent_message_id: Some(8),
            ..chat.clone()
        };
        assert_eq!(Addressing::new(1, &plain, &thread).anchored, None);
    }

    #[test]
    fn scopes_are_alternatives() {
        let f = filter(|f| {
            f.chat_ids.insert(5);
            f.user_ids.insert(42);
            f.with_threads = true;
        });
        assert!(f.scope_with_chat(5, None));
        assert!(!f.scope_with_chat(6, None));
        let dm = ChatFacts {
            kind: ConversationKind::DirectMessage,
            peer_user_id: Some(42),
            ..ChatFacts::default()
        };
        assert!(f.scope_with_chat(6, Some(&dm)));
        let thread = ChatFacts {
            kind: ConversationKind::Chat,
            parent_chat_id: Some(5),
            ..ChatFacts::default()
        };
        assert!(f.scope_with_chat(7, Some(&thread)));
        let other = ChatFacts {
            kind: ConversationKind::Chat,
            parent_chat_id: Some(9),
            ..ChatFacts::default()
        };
        assert!(!f.scope_with_chat(8, Some(&other)));

        let only_chats = filter(|f| {
            f.chat_ids.insert(5);
        });
        assert!(matches!(only_chats.scope_without_chat(6), Scope::Reject));
        let space = filter(|f| {
            f.space_ids.insert(3);
        });
        let in_space = ChatFacts {
            space_id: Some(3),
            ..ChatFacts::default()
        };
        assert!(space.scope_with_chat(11, Some(&in_space)));
        assert!(!space.scope_with_chat(11, None));
    }

    #[test]
    fn repaired_history_is_not_new() {
        let mut marks = Watermarks::starting_now(1_000);
        // A snapshot re-stores an old message in an unseen chat.
        let old = ClientEvent::MessageStored {
            message: message(5, 100, 2, 900, "old"),
        };
        assert!(occurrence_for(&old, &mut marks).is_none());
        let new = ClientEvent::MessageStored {
            message: message(5, 101, 2, 1_001, "new"),
        };
        assert!(occurrence_for(&new, &mut marks).is_some());
        // Repeating it, or anything at or below the watermark, is replay.
        assert!(occurrence_for(&new, &mut marks).is_none());
        let backfill = ClientEvent::MessageStored {
            message: message(5, 99, 2, 1_002, "late"),
        };
        assert!(occurrence_for(&backfill, &mut marks).is_none());
    }

    #[test]
    fn ascending_history_in_a_new_chat_stays_history() {
        let mut marks = Watermarks::starting_now(10_000);
        for id in 1..=5 {
            let old = ClientEvent::MessageStored {
                message: message(9, id, 2, 100 + id, "old"),
            };
            assert!(occurrence_for(&old, &mut marks).is_none(), "message {id}");
        }
        let new = ClientEvent::MessageStored {
            message: message(9, 6, 2, 10_001, "new"),
        };
        assert!(occurrence_for(&new, &mut marks).is_some());
    }

    #[test]
    fn only_deletions_of_messages_seen_live_are_delivered() {
        let mut marks = Watermarks::starting_now(1_000);
        let deleted = |id| ClientEvent::MessageDeleted {
            chat_id: InlineId::new(5),
            message_id: InlineId::new(id),
        };
        // A repair's tombstones for a chat with no live activity yet.
        assert!(occurrence_for(&deleted(40), &mut marks).is_none());
        let new = ClientEvent::MessageStored {
            message: message(5, 100, 2, 1_001, "new"),
        };
        assert!(occurrence_for(&new, &mut marks).is_some());
        assert!(occurrence_for(&deleted(40), &mut marks).is_none());
        assert!(occurrence_for(&deleted(100), &mut marks).is_some());
    }

    #[test]
    fn edits_after_the_floor_are_updates() {
        let mut marks = Watermarks::starting_now(1_000);
        let mut edited = message(5, 50, 2, 500, "fixed typo");
        edited.metadata.edit_timestamp = Some(1_010);
        let occurrence = occurrence_for(
            &ClientEvent::MessageStored {
                message: edited.clone(),
            },
            &mut marks,
        )
        .expect("edit");
        assert_eq!(occurrence.candidate().event, ListenEvent::MessageUpdated);
        edited.metadata.edit_timestamp = Some(400);
        assert!(
            occurrence_for(&ClientEvent::MessageStored { message: edited }, &mut marks).is_none()
        );
    }

    #[test]
    fn occurrence_ids_dedupe() {
        let mut marks = Watermarks::default();
        assert!(marks.admit_occurrence("msg:1:2"));
        assert!(!marks.admit_occurrence("msg:1:2"));
        assert!(marks.admit_occurrence("msg:1:3"));
    }

    #[test]
    fn event_lines_are_compact_camel_case() {
        let occurrence = created(5, 42, "hello");
        let facts = ChatFacts {
            title: Some("Design".to_string()),
            kind: ConversationKind::Chat,
            space_id: Some(3),
            ..ChatFacts::default()
        };
        let line = EventLine {
            kind: "message.created",
            id: occurrence.id(),
            at: rfc3339(0),
            chat_id: 5,
            message_id: 10,
            chat: Some(chat_out(5, &facts)),
            from: Some(user_out(42, None)),
            message: match &occurrence {
                Occurrence::Message { message, .. } => Some(message_out(message)),
                _ => None,
            },
            emoji: None,
        };
        let json = serde_json::to_string(&line).unwrap();
        assert_eq!(
            json,
            r#"{"type":"message.created","id":"msg:5:10","at":"1970-01-01T00:00:00Z","chatId":5,"messageId":10,"chat":{"id":5,"title":"Design","kind":"chat","spaceId":3},"from":{"id":42},"message":{"text":"hello","mentioned":false,"outgoing":false}}"#
        );
    }

    #[test]
    fn names_are_path_safe() {
        assert!(valid_name("triage-1_a"));
        assert!(!valid_name("../x"));
        assert!(!valid_name(""));
    }
}

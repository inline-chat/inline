//! Grok Bot wire shapes (only the fields the bridge reads; everything else
//! is ignored so additions on Grok's side don't break parsing).

use serde::Deserialize;
use serde_json::Value;

/// An agent ("Bot") from `listAgents`, or the `agent` of an
/// `agent-upserted` event.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    /// Agent id.
    pub id: String,
    /// Display name.
    #[serde(default)]
    pub name: String,
    /// A group chat of several bots, not a bot.
    #[serde(default)]
    pub is_group: bool,
    /// The owner's own bot (false for a teammate's Team Bot).
    #[serde(default)]
    pub viewer_is_owner: bool,
    /// Working on a turn.
    #[serde(default)]
    pub is_running_turn: bool,
    /// Writing a message.
    #[serde(default)]
    pub is_composing_message: bool,
    /// Newest transcript entry; changes when anything new is written.
    #[serde(default)]
    pub newest_entry_id: Option<String>,
    /// Avatar shape name (`star`, `blob`, …).
    #[serde(default)]
    pub avatar_shape: Option<String>,
    /// Avatar color name (`magenta`, `blue`, …).
    #[serde(default)]
    pub avatar_color: Option<String>,
    /// Uploaded or generated picture, as a data URL.
    #[serde(default)]
    pub avatar_data_url: Option<String>,
    /// Changes when the picture changes.
    #[serde(default)]
    pub avatar_version: Option<Value>,
}

impl Agent {
    /// A bot the bridge mirrors: the owner's own, not a group.
    pub fn is_mirrorable(&self) -> bool {
        self.viewer_is_owner && !self.is_group
    }

    /// Version of the uploaded picture, when the bot has one instead of a
    /// drawn shape; changes when the picture does.
    pub fn picture_version(&self) -> Option<String> {
        let url = self
            .avatar_data_url
            .as_deref()
            .filter(|url| url.starts_with("data:image/"))?;
        Some(match &self.avatar_version {
            Some(Value::String(version)) => version.clone(),
            Some(version) if !version.is_null() => version.to_string(),
            // No version: tell pictures apart by their bytes.
            _ => format!(
                "h{:016x}",
                url.bytes().fold(0xcbf29ce484222325u64, |h, b| {
                    (h ^ b as u64).wrapping_mul(0x100000001b3)
                })
            ),
        })
    }
}

/// One transcript entry from `getAgentTranscriptTail`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    /// `message` (the owner's turn), `send-message` (what the bot sent),
    /// `event`, …
    pub kind: String,
    /// Entry id.
    pub id: String,
    /// Per-agent counter, bumped on every new or changed entry.
    #[serde(default)]
    pub entry_version: u64,
    /// For `message`: `user`, …
    #[serde(default)]
    pub role: Option<String>,
    /// For `message`: the text.
    #[serde(default)]
    pub content: Option<Value>,
    /// For `message`: the nonce the sender chose.
    #[serde(default)]
    pub client_nonce: Option<String>,
    /// For `message`: who wrote it.
    #[serde(default)]
    pub author: Option<Value>,
    /// For `send-message`: `{type, …}`.
    #[serde(default)]
    pub message: Option<Value>,
    /// The entry this one replies to. Grok Bot answers a reply under its
    /// thread's first message.
    #[serde(default, alias = "replyToId")]
    pub reply_to: Option<String>,
    /// The turn: an owner message and the bot's messages answering it share
    /// it. Messages sent while the bot is busy keep their own and join its
    /// work: all it says from then on is in the newest one's.
    #[serde(default)]
    pub request_id: Option<String>,
    /// For a widget: the answer chosen.
    #[serde(default)]
    pub responded_value: Option<String>,
    /// Milliseconds since the epoch.
    #[serde(default)]
    pub timestamp_ms: Option<i64>,
    /// Groups the owner's message with the files sent along with it.
    #[serde(default)]
    pub batch_id: Option<String>,
    /// For `user-attachment`: the file's path on the bot's computer.
    #[serde(default, rename = "file_path")]
    pub file_path: Option<String>,
    /// For `user-attachment`: the file's name.
    #[serde(default, rename = "file_name")]
    pub file_name: Option<String>,
    /// Reactions on this entry.
    #[serde(default)]
    pub reactions: Vec<Reaction>,
}

/// One reaction on an entry.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
pub struct Reaction {
    /// The emoji.
    pub emoji: String,
    /// `me` for the owner; otherwise the bot.
    #[serde(default)]
    pub by: String,
}

impl Reaction {
    /// Added by the owner.
    pub fn is_owner(&self) -> bool {
        self.by == "me"
    }
}

/// A file the bot sent (`send-message` of type `attachment`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SentFile {
    /// Path on the bot's computer, for `readAttachmentChunk`.
    pub path: String,
    /// File name.
    pub name: Option<String>,
}

impl Entry {
    /// `send-message` subtype (`text`, `widget`, `attachment`, …).
    pub fn message_type(&self) -> Option<&str> {
        self.message.as_ref()?.get("type")?.as_str()
    }

    /// The file of an `attachment` message.
    pub fn sent_file(&self) -> Option<SentFile> {
        if self.message_type() != Some("attachment") {
            return None;
        }
        let message = self.message.as_ref()?;
        let url = message.get("url").and_then(Value::as_str)?;
        let path = url.strip_prefix("file://").unwrap_or(url);
        if !path.starts_with('/') {
            return None;
        }
        let name = message
            .get("file_name")
            .or_else(|| message.get("alt"))
            .and_then(Value::as_str)
            .map(str::to_string);
        Some(SentFile {
            path: path.to_string(),
            name,
        })
    }

    /// Widget options as `(label, value)`.
    pub fn widget_options(&self) -> Vec<(String, String)> {
        self.message
            .as_ref()
            .and_then(|m| m.get("widget"))
            .and_then(|w| w.get("options"))
            .and_then(Value::as_array)
            .map(|options| {
                options
                    .iter()
                    .filter_map(|o| {
                        let value = o.get("value").and_then(Value::as_str);
                        let label = o.get("label").and_then(Value::as_str).or(value)?;
                        Some((label.to_string(), value.unwrap_or(label).to_string()))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// Entries from a `getAgentTranscriptTail` result, oldest first. Entries
/// that don't parse are skipped.
pub fn parse_entries(value: &Value) -> Vec<Entry> {
    let mut entries: Vec<Entry> = value
        .get("entries")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| serde_json::from_value::<Entry>(item.clone()).ok())
                .filter(|entry| !entry.id.is_empty())
                .collect()
        })
        .unwrap_or_default();
    entries.sort_by_key(|entry| entry.entry_version);
    entries
}

/// Text of a JSON value that is either a string or rich content.
pub(crate) fn text_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|part| {
                part.as_str()
                    .map(str::to_string)
                    .or_else(|| part.get("text").and_then(Value::as_str).map(str::to_string))
            })
            .collect::<Vec<_>>()
            .join(""),
        Some(other) => other
            .get("text")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_default(),
        None => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_observed_entries_in_version_order() {
        let tail = json!({"entries": [
            {"kind": "send-message", "id": "b", "message": {"type": "text", "content": "pong"}, "timestampMs": 2, "requestId": "r", "entryVersion": 10},
            {"kind": "message", "id": "a", "role": "user", "content": "ping", "isStreaming": false, "timestampMs": 1, "clientNonce": "n1", "requestId": "r", "author": {"kind": "user"}, "entryVersion": 8},
            {"kind": "event", "id": "c", "event": {"type": "automation-changed"}, "timestampMs": 3, "entryVersion": 11},
            {"bogus": true}
        ]});
        let entries = parse_entries(&tail);
        assert_eq!(
            entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            ["a", "b", "c"]
        );
        assert_eq!(entries[0].client_nonce.as_deref(), Some("n1"));
        assert_eq!(entries[1].message_type(), Some("text"));
    }

    #[test]
    fn parses_attachments_reactions_and_widget_options() {
        let tail = json!({"entries": [
            {"kind": "user-attachment", "id": "t5ua0", "file_path": "/home/box/a/x.txt", "file_name": "note.txt", "clientNonce": "n", "batchId": "b", "entryVersion": 20},
            {"kind": "send-message", "id": "t5s1", "message": {"type": "attachment", "url": "file:///home/box/assets/e.txt", "file_name": "echo.txt", "alt": "echo.txt"}, "entryVersion": 23},
            {"kind": "send-message", "id": "t4s0", "message": {"type": "text", "content": "beta"}, "reactions": [{"emoji": "👍", "by": "me"}], "entryVersion": 19},
            {"kind": "send-message", "id": "w", "message": {"type": "widget", "widget": {"prompt": "?", "options": [{"label": "Yes", "value": "y"}, {"value": "n"}]}}, "entryVersion": 24}
        ]});
        let entries = parse_entries(&tail);
        assert_eq!(
            entries[0].reactions,
            [Reaction {
                emoji: "👍".into(),
                by: "me".into()
            }]
        );
        assert!(entries[0].reactions[0].is_owner());
        assert_eq!(entries[1].file_path.as_deref(), Some("/home/box/a/x.txt"));
        assert_eq!(entries[1].batch_id.as_deref(), Some("b"));
        assert_eq!(
            entries[2].sent_file(),
            Some(SentFile {
                path: "/home/box/assets/e.txt".into(),
                name: Some("echo.txt".into())
            })
        );
        assert_eq!(
            entries[3].widget_options(),
            [
                ("Yes".to_string(), "y".to_string()),
                ("n".to_string(), "n".to_string())
            ]
        );
    }

    #[test]
    fn agent_picture_version_tracks_uploaded_pictures() {
        let shape: Agent = serde_json::from_value(json!({
            "id": "x", "name": "Buddy", "avatarShape": "blob", "avatarColor": "blue",
            "viewerIsOwner": true, "isGroup": false
        }))
        .unwrap();
        assert!(shape.is_mirrorable());
        assert_eq!(shape.picture_version(), None);
        let picture: Agent = serde_json::from_value(json!({
            "id": "x", "avatarDataUrl": "data:image/png;base64,AAAA", "avatarVersion": 3
        }))
        .unwrap();
        assert_eq!(picture.picture_version().as_deref(), Some("3"));
        assert!(!picture.is_mirrorable());
    }
}

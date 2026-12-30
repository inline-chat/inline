//! Typed calls on top of a [`Link`]: the subset of the Muse VM API the
//! bridge uses.

use serde_json::{Value, json};

use crate::error::{MuseError, MuseResult};
use crate::link::{Credentials, Link, LinkOptions, LinkStream};

const MAX_EVENT_BYTES: usize = 256 * 1024;

/// A message to post as the owner.
#[derive(Clone, Debug, Default)]
pub struct SendChat {
    /// Text.
    pub text: String,
    /// Side chat id; `None` posts to the main chat.
    pub session_id: Option<String>,
    /// Remote message this replies to (quote reply).
    pub in_reply_to: Option<String>,
    /// Client correlation id. Muse accepts it as `metadata.client_request_id`
    /// but neither keeps it nor tells it back (December 2026).
    pub request_id: Option<String>,
    /// Background Muse reads but keeps out of the chat (a
    /// `context_attachment` item).
    pub context: Option<String>,
    /// A picture for Muse to look at (an `image` item).
    pub image: Option<ChatImage>,
}

/// A picture sent with a message: JPEG, PNG, GIF or WebP, at most
/// [`MAX_IMAGE_BYTES`] (the Gadget SDK's `send_image` contract).
#[derive(Clone, Default)]
pub struct ChatImage {
    /// Encoded picture.
    pub bytes: Vec<u8>,
    /// `image/jpeg`, `image/png`, `image/gif` or `image/webp`.
    pub mime: String,
    /// File name, if known.
    pub name: Option<String>,
}

impl std::fmt::Debug for ChatImage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatImage")
            .field("bytes", &self.bytes.len())
            .field("mime", &self.mime)
            .finish_non_exhaustive()
    }
}

/// Largest picture Muse takes in one message.
pub const MAX_IMAGE_BYTES: usize = 2 * 1024 * 1024;

/// Muse's acknowledgement of a sent message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChatAck {
    /// Id of the owner message Muse stored.
    pub message_id: String,
    /// Chat it landed in (the side chat id, or the main chat's).
    pub session_id: Option<String>,
    /// Whether it is a side chat.
    pub is_thread: bool,
}

/// One event from `/chat/subscribe` (or one history entry).
#[derive(Clone, Debug, PartialEq)]
pub struct ChatEvent {
    /// Event name (`message.user`, `delta.text_append`, `agent.status`, …).
    pub name: String,
    /// Event payload.
    pub payload: Value,
    /// The whole event.
    pub raw: Value,
}

impl ChatEvent {
    fn from_value(raw: Value) -> Option<Self> {
        let name = raw
            .get("event")
            .or_else(|| raw.get("event_name"))
            .and_then(Value::as_str)?
            .to_string();
        let payload = raw.get("payload").cloned().unwrap_or(Value::Null);
        Some(Self { name, payload, raw })
    }

    /// A string field from the payload, falling back to the event itself.
    pub fn str(&self, key: &str) -> Option<&str> {
        self.payload
            .get(key)
            .and_then(Value::as_str)
            .or_else(|| self.raw.get(key).and_then(Value::as_str))
            .filter(|s| !s.is_empty())
    }

    /// The chat this event belongs to (`None` for the main chat).
    pub fn session_id(&self) -> Option<&str> {
        self.str("session_id")
    }

    /// The message this event is about.
    pub fn message_id(&self) -> Option<&str> {
        self.str("message_id")
    }
}

/// A connected Muse client.
#[derive(Clone)]
pub struct MuseClient {
    link: Link,
}

impl MuseClient {
    /// Connects with web-session credentials.
    pub async fn connect(creds: &Credentials, options: &LinkOptions) -> MuseResult<Self> {
        Ok(Self {
            link: Link::connect(creds, options).await?,
        })
    }

    /// The underlying link.
    pub fn link(&self) -> &Link {
        &self.link
    }

    /// `GET /identity`: the Muse's profile.
    pub async fn identity(&self) -> MuseResult<Value> {
        self.link
            .request("GET", "/identity", None)
            .await?
            .json("identity")
    }

    /// `GET /api/session/list`: main chat and side chats.
    pub async fn sessions(&self) -> MuseResult<Vec<Value>> {
        let value = self
            .link
            .request("GET", "/api/session/list?include_peer_sidechats=true", None)
            .await?
            .json("sessions.list")?;
        match value.get("sessions") {
            Some(Value::Array(items)) => Ok(items.clone()),
            _ => Err(MuseError::Shape("sessions.list")),
        }
    }

    /// `GET /chat/history`: newest `limit` events of a chat, oldest first,
    /// optionally before `before_seq`.
    pub async fn history(
        &self,
        session_id: Option<&str>,
        limit: u32,
        before_seq: Option<i64>,
    ) -> MuseResult<(Vec<ChatEvent>, bool)> {
        let mut path = format!("/chat/history?limit={limit}");
        if let Some(session) = session_id {
            path.push_str("&session_id=");
            path.push_str(&url_encode(session));
        }
        if let Some(seq) = before_seq {
            path.push_str(&format!("&before_seq={seq}"));
        }
        let value = self
            .link
            .request("GET", &path, None)
            .await?
            .json("chat.history")?;
        let events = value
            .get("chat_events")
            .and_then(Value::as_array)
            .ok_or(MuseError::Shape("chat.history"))?
            .iter()
            .cloned()
            .filter_map(ChatEvent::from_value)
            .collect();
        let more = value
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        Ok((events, more))
    }

    /// `POST /chat/stream`: posts a message as the owner.
    pub async fn send(&self, message: &SendChat) -> MuseResult<ChatAck> {
        let mut body = chat_body(message);
        if let Some(session) = &message.session_id {
            body["session_id"] = json!(session);
        }
        if let Some(parent) = &message.in_reply_to {
            body["in_reply_to"] = json!(parent);
        }
        if let Some(request_id) = &message.request_id {
            body["metadata"] = json!({ "client_request_id": request_id });
        }
        let value = self
            .link
            .request("POST", "/chat/stream", Some(&body))
            .await?
            .json("chat.stream")?;
        let message_id = value
            .get("message_id")
            .and_then(Value::as_str)
            .ok_or(MuseError::Shape("chat.stream"))?
            .to_string();
        Ok(ChatAck {
            message_id,
            session_id: value
                .get("session_id")
                .and_then(Value::as_str)
                .map(str::to_string),
            is_thread: value
                .get("is_thread")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        })
    }

    /// `POST /reactions/toggle`: toggles the owner's reaction; returns the
    /// owner's reactions on that message afterwards.
    pub async fn toggle_reaction(&self, message_id: &str, emoji: &str) -> MuseResult<Vec<String>> {
        let value = self
            .link
            .request(
                "POST",
                "/reactions/toggle",
                Some(&json!({ "message_id": message_id, "emoji": emoji })),
            )
            .await?
            .json("reactions.toggle")?;
        Ok(value
            .get("reactions")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|r| r.get("emoji").and_then(Value::as_str).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default())
    }

    /// `POST /session/rename`.
    pub async fn rename_session(&self, session_id: &str, title: &str) -> MuseResult<()> {
        self.link
            .request(
                "POST",
                "/session/rename",
                Some(&json!({ "session_id": session_id, "title": title })),
            )
            .await?
            .json("session.rename")
            .map(|_| ())
    }

    /// `GET /fs/thumbnail/{path}` (`thumbnail`, at most 600 KB) or
    /// `GET /fs/raw/{path}`: a file from the Muse's workspace.
    pub async fn file(&self, path: &str, thumbnail: bool) -> MuseResult<Vec<u8>> {
        let safe = !path.is_empty()
            && !path.starts_with('/')
            && !path.contains(['?', '#', '\\'])
            && path
                .split('/')
                .all(|part| !part.is_empty() && part != "." && part != "..");
        if !safe {
            return Err(MuseError::Shape("file path"));
        }
        let encoded: Vec<String> = path.split('/').map(url_path_encode).collect();
        let route = if thumbnail { "thumbnail" } else { "raw" };
        let response = self
            .link
            .request("GET", &format!("/fs/{route}/{}", encoded.join("/")), None)
            .await?;
        if !(200..300).contains(&response.status) {
            return Err(MuseError::Http {
                status: response.status,
                endpoint: "fs.file",
            });
        }
        Ok(response.body)
    }

    /// `POST /chat/subscribe`: live events for a chat (`None`: main chat).
    /// A side chat that does not exist yet answers 404.
    pub async fn subscribe(&self, session_id: Option<&str>) -> MuseResult<EventStream> {
        let body = match session_id {
            Some(session) => json!({ "session_id": session }),
            None => json!({}),
        };
        let stream = self
            .link
            .stream("POST", "/chat/subscribe", Some(&body))
            .await?;
        if !(200..300).contains(&stream.status) {
            return Err(MuseError::Http {
                status: stream.status,
                endpoint: "chat.subscribe",
            });
        }
        Ok(EventStream {
            stream,
            buffer: Vec::new(),
        })
    }
}

/// NDJSON chat events.
pub struct EventStream {
    stream: LinkStream,
    buffer: Vec<u8>,
}

impl EventStream {
    /// Next event; `Ok(None)` when the stream ends.
    pub async fn next(&mut self) -> MuseResult<Option<ChatEvent>> {
        loop {
            if let Some(pos) = self.buffer.iter().position(|b| *b == b'\n') {
                let line: Vec<u8> = self.buffer.drain(..=pos).collect();
                let line = &line[..line.len() - 1];
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let Ok(value) = serde_json::from_slice::<Value>(line) else {
                    log::warn!("muse: dropping malformed chat event ({} bytes)", line.len());
                    continue;
                };
                if value.get("type").and_then(Value::as_str) != Some("event") {
                    continue;
                }
                if let Some(event) = ChatEvent::from_value(value) {
                    return Ok(Some(event));
                }
                continue;
            }
            if self.buffer.len() > MAX_EVENT_BYTES {
                return Err(MuseError::Shape("chat event too large"));
            }
            match self.stream.next().await? {
                Some(bytes) => self.buffer.extend(bytes),
                None => return Ok(None),
            }
        }
    }
}

fn url_path_encode(segment: &str) -> String {
    url::form_urlencoded::byte_serialize(segment.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

fn url_encode(value: &str) -> String {
    url::form_urlencoded::byte_serialize(value.as_bytes()).collect()
}

/// The `/chat/stream` body. `message` and `items` are alternatives; Muse
/// reads only the items of a request that has any, so context and pictures
/// go in items with the text as its own first item.
fn chat_body(message: &SendChat) -> Value {
    if message.context.is_none() && message.image.is_none() {
        return json!({ "message": message.text, "output_modality": "text" });
    }
    let mut items = Vec::new();
    if message.image.is_none() || !message.text.trim().is_empty() {
        items.push(json!({ "type": "text", "text": message.text }));
    }
    if let Some(image) = &message.image {
        use base64::Engine as _;
        let mut item = json!({
            "type": "image",
            "mime_type": image.mime,
            "data_base64": base64::engine::general_purpose::STANDARD.encode(&image.bytes),
        });
        if let Some(name) = image.name.as_deref().filter(|name| !name.trim().is_empty()) {
            item["filename"] = json!(name);
        }
        items.push(item);
    }
    if let Some(context) = &message.context {
        items.push(json!({
            "type": "context_attachment",
            "context_type": "inline_chat",
            "data": { "title": "Inline", "content": context },
        }));
    }
    json!({ "items": items, "output_modality": "text" })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_from_stream_and_history_shapes() {
        let live = ChatEvent::from_value(json!({
            "type": "event", "event": "delta.text_append",
            "payload": {"message_id": "m1", "session_id": "s1", "text": "PO"}
        }))
        .unwrap();
        assert_eq!(live.name, "delta.text_append");
        assert_eq!(live.message_id(), Some("m1"));
        assert_eq!(live.session_id(), Some("s1"));
        let history = ChatEvent::from_value(json!({
            "event_name": "message.assistant", "message_id": "m2", "seq": 5,
            "payload": {"display_text": "PONG", "session_id": ""}
        }))
        .unwrap();
        assert_eq!(history.name, "message.assistant");
        assert_eq!(history.message_id(), Some("m2"));
        assert_eq!(history.session_id(), None);
    }

    #[test]
    fn plain_text_goes_as_message_and_pictures_as_items() {
        let plain = chat_body(&SendChat {
            text: "hi".into(),
            ..Default::default()
        });
        assert_eq!(plain, json!({"message": "hi", "output_modality": "text"}));
        // Text first, then the picture, as the Gadget SDK sends one.
        let picture = chat_body(&SendChat {
            text: "who is it?".into(),
            image: Some(ChatImage {
                bytes: b"GIF89a".to_vec(),
                mime: "image/gif".into(),
                name: Some("porch.gif".into()),
            }),
            context: Some("from Inline".into()),
            ..Default::default()
        });
        let items = picture["items"].as_array().unwrap();
        assert_eq!(items[0], json!({"type": "text", "text": "who is it?"}));
        assert_eq!(
            items[1],
            json!({"type": "image", "mime_type": "image/gif", "data_base64": "R0lGODlh", "filename": "porch.gif"})
        );
        assert_eq!(items[2]["type"], "context_attachment");
        assert!(picture.get("message").is_none());
        // A picture alone has no empty text item.
        let alone = chat_body(&SendChat {
            image: Some(ChatImage {
                bytes: b"GIF89a".to_vec(),
                mime: "image/gif".into(),
                name: None,
            }),
            ..Default::default()
        });
        let items = alone["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["type"], "image");
        assert!(items[0].get("filename").is_none());
    }
}

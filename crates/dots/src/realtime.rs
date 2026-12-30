//! Realtime signals from `ws.chatgpt.com`.
//!
//! The socket only says "something changed" and carries the Dot's typing
//! heartbeat; all content is reconciled over REST. Connecting publishes the
//! account's presence as `background`, the same state the ChatGPT apps use
//! when not in the foreground.

use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use url::Url;

use crate::error::{DotsError, DotsResult};

/// Messaging topic.
pub const TOPIC: &str = "calpico-chatgpt-messaging";
const SUBSCRIBE_TIMEOUT: Duration = Duration::from_secs(30);
const PING_INTERVAL: Duration = Duration::from_secs(30);
const PONG_TIMEOUT: Duration = Duration::from_secs(15);

/// What the socket tells the poller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Signal {
    /// Subscribed; poll now to close any gap.
    Subscribed,
    /// Something in the room changed; poll now.
    Wake,
    /// Fetch this message directly, even outside the recent polling window.
    MessageChanged {
        /// Message that changed.
        message_id: String,
        /// A newly associated task, which may have resumed.
        task_id: Option<String>,
    },
    /// The Dot started or stopped responding.
    Typing(bool),
    /// A member read the room up to a time (RFC 3339).
    ReadReceipt {
        /// Member.
        account_user_id: String,
        /// Read position.
        last_read_at: String,
    },
    /// Room or Dot metadata changed (name, avatar, replacement); rediscover.
    RoomChanged,
    /// The socket dropped; poll on the fallback interval until it is back.
    Disconnected(String),
}

/// Which websocket URLs to accept.
#[derive(Clone, Debug)]
pub struct RealtimePolicy {
    /// Exact host (production: `ws.chatgpt.com`).
    pub host: String,
    /// Allow `ws://` (tests only).
    pub allow_plain: bool,
}

impl Default for RealtimePolicy {
    fn default() -> Self {
        Self {
            host: "ws.chatgpt.com".into(),
            allow_plain: false,
        }
    }
}

impl RealtimePolicy {
    fn check(&self, url: &Url) -> DotsResult<()> {
        let scheme_ok = url.scheme() == "wss" || (self.allow_plain && url.scheme() == "ws");
        if !scheme_ok || url.host_str() != Some(self.host.as_str()) {
            return Err(DotsError::Realtime("unexpected websocket host".into()));
        }
        Ok(())
    }
}

/// The frame sent right after connecting.
pub fn subscribe_frame() -> String {
    json!([
        {"id": 1, "command": {"type": "connect", "presence": {"type": "presence", "state": "background"}}},
        {"id": 2, "command": {"type": "subscribe", "topic_id": TOPIC}}
    ])
    .to_string()
}

/// Interprets one incoming frame (a JSON array of envelopes).
pub fn interpret_frame(text: &str, room_id: &str, dot_member: &str) -> Vec<Signal> {
    let Ok(Value::Array(envelopes)) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let mut signals = Vec::new();
    for envelope in envelopes {
        if envelope.get("id").and_then(Value::as_u64) == Some(2)
            && envelope.pointer("/reply/type").and_then(Value::as_str) == Some("subscribe")
            && envelope.pointer("/reply/topic_id").and_then(Value::as_str) == Some(TOPIC)
        {
            signals.push(Signal::Subscribed);
            continue;
        }
        if envelope.get("type").and_then(Value::as_str) != Some("message")
            || envelope.get("topic_id").and_then(Value::as_str) != Some(TOPIC)
        {
            continue;
        }
        let Some(signal) = envelope.get("payload") else {
            continue;
        };
        let kind = signal.get("type").and_then(Value::as_str).unwrap_or("");
        let payload = signal.get("payload").unwrap_or(&Value::Null);
        // `calpico-room-update` names the room as `room.id`, not `room_id`.
        if kind == "calpico-room-update" {
            if payload.pointer("/room/id").and_then(Value::as_str) == Some(room_id) {
                signals.push(Signal::RoomChanged);
            }
            continue;
        }
        if payload.get("room_id").and_then(Value::as_str) != Some(room_id) {
            continue;
        }
        match kind {
            "calpico-is-responding-heartbeat" => {
                let from_dot = payload.pointer("/source/role").and_then(Value::as_str)
                    == Some("user")
                    && payload
                        .pointer("/source/account_user_id")
                        .and_then(Value::as_str)
                        == Some(dot_member);
                if from_dot {
                    let typing = payload
                        .get("typing")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    signals.push(Signal::Typing(typing));
                }
            }
            "calpico-message-add" => {
                if payload
                    .pointer("/message/account_user_id")
                    .and_then(Value::as_str)
                    == Some(dot_member)
                {
                    signals.push(Signal::Typing(false));
                }
                signals.push(Signal::Wake);
            }
            "calpico-room-read-receipt" => {
                if let (Some(member), Some(at)) = (
                    payload.get("account_user_id").and_then(Value::as_str),
                    payload.get("last_read_at").and_then(Value::as_str),
                ) {
                    signals.push(Signal::ReadReceipt {
                        account_user_id: member.to_owned(),
                        last_read_at: at.to_owned(),
                    });
                }
            }
            "calpico-room-metadata-update" | "calpico-room-leave" => {
                signals.push(Signal::RoomChanged);
                signals.push(Signal::Wake);
            }
            // The owner read the room elsewhere; nothing for Inline to show.
            "calpico-room-read" => {}
            "calpico-message-update" | "calpico-message-task-associated" => {
                if let Some(message_id) = payload
                    .get("message_id")
                    .and_then(Value::as_str)
                    .filter(|id| !id.is_empty())
                {
                    signals.push(Signal::MessageChanged {
                        message_id: message_id.into(),
                        task_id: payload
                            .get("task_id")
                            .and_then(Value::as_str)
                            .filter(|id| !id.is_empty())
                            .map(str::to_owned),
                    });
                } else {
                    signals.push(Signal::Wake);
                }
            }
            _ => signals.push(Signal::Wake),
        }
    }
    signals
}

/// Several signals that waited together, without those a later one replaces:
/// one fetch covers any number of changes.
pub fn merge(waiting: Vec<Signal>) -> Vec<Signal> {
    let mut merged: Vec<Signal> = Vec::with_capacity(waiting.len());
    for mut signal in waiting {
        merged.retain(|earlier| match (earlier, &mut signal) {
            (Signal::Typing(_), Signal::Typing(_))
            | (Signal::Wake, Signal::Wake)
            | (Signal::RoomChanged, Signal::RoomChanged) => false,
            (
                Signal::ReadReceipt {
                    account_user_id: earlier,
                    ..
                },
                Signal::ReadReceipt {
                    account_user_id, ..
                },
            ) => earlier != account_user_id,
            (
                Signal::MessageChanged {
                    message_id: earlier,
                    task_id: known,
                },
                Signal::MessageChanged {
                    message_id,
                    task_id,
                },
            ) if earlier == message_id => {
                if task_id.is_none() {
                    task_id.clone_from(known);
                }
                false
            }
            _ => true,
        });
        merged.push(signal);
    }
    merged
}

/// One socket session: connect, subscribe, forward signals until it drops.
/// The channel never fills up, so a slow reader of `signals` can't keep the
/// socket from being read (its pong would be missed, and a good connection
/// dropped).
pub async fn session(
    url: &Url,
    policy: &RealtimePolicy,
    room_id: &str,
    dot_member: &str,
    signals: &mpsc::UnboundedSender<Signal>,
) -> DotsResult<()> {
    policy.check(url)?;
    crate::ensure_crypto_provider();
    let (mut socket, _) = tokio::time::timeout(
        Duration::from_secs(30),
        tokio_tungstenite::connect_async(url.as_str()),
    )
    .await
    .map_err(|_| DotsError::Realtime("connect timed out".into()))?
    .map_err(|error| DotsError::Realtime(format!("connect failed: {}", short(&error))))?;
    socket
        .send(WsMessage::Text(subscribe_frame().into()))
        .await
        .map_err(|error| DotsError::Realtime(short(&error)))?;

    let deadline = tokio::time::Instant::now() + SUBSCRIBE_TIMEOUT;
    let mut subscribed = false;
    let mut ping =
        tokio::time::interval_at(tokio::time::Instant::now() + PING_INTERVAL, PING_INTERVAL);
    let mut awaiting_pong: Option<tokio::time::Instant> = None;
    loop {
        let pong_deadline = awaiting_pong.map(|sent| sent + PONG_TIMEOUT);
        tokio::select! {
            frame = socket.next() => {
                let frame = match frame {
                    None => return Err(DotsError::Realtime("socket closed".into())),
                    Some(Err(error)) => return Err(DotsError::Realtime(short(&error))),
                    Some(Ok(frame)) => frame,
                };
                match frame {
                    WsMessage::Text(text) => {
                        for signal in interpret_frame(text.as_str(), room_id, dot_member) {
                            if signal == Signal::Subscribed {
                                subscribed = true;
                            }
                            if signals.send(signal).is_err() {
                                return Ok(());
                            }
                        }
                    }
                    WsMessage::Pong(_) => awaiting_pong = None,
                    WsMessage::Close(_) => return Err(DotsError::Realtime("socket closed".into())),
                    _ => {}
                }
            }
            _ = tokio::time::sleep_until(deadline), if !subscribed => {
                return Err(DotsError::Realtime("subscription was not confirmed".into()));
            }
            _ = ping.tick() => {
                if awaiting_pong.is_none() {
                    socket
                        .send(WsMessage::Ping(Vec::new().into()))
                        .await
                        .map_err(|error| DotsError::Realtime(short(&error)))?;
                    awaiting_pong = Some(tokio::time::Instant::now());
                }
            }
            _ = async { tokio::time::sleep_until(pong_deadline.unwrap()).await }, if pong_deadline.is_some() => {
                return Err(DotsError::Realtime("keepalive timed out".into()));
            }
        }
    }
}

fn short(error: &dyn std::fmt::Display) -> String {
    // Websocket errors can echo the URL, which carries a credential.
    let text = error.to_string();
    match text.find("://") {
        Some(_) => "websocket error".into(),
        None => text.chars().take(120).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn envelope(kind: &str, payload: Value) -> String {
        json!([{"id": 9, "type": "message", "topic_id": TOPIC, "payload": {"type": kind, "payload": payload}}])
            .to_string()
    }

    #[test]
    fn subscribe_reply_is_recognized() {
        let frame =
            json!([{"id": 2, "reply": {"type": "subscribe", "topic_id": TOPIC}}]).to_string();
        assert_eq!(interpret_frame(&frame, "r", "d"), vec![Signal::Subscribed]);
    }

    #[test]
    fn heartbeat_from_dot_is_typing() {
        let frame = envelope(
            "calpico-is-responding-heartbeat",
            json!({"room_id": "r", "source": {"role": "user", "account_user_id": "d"}}),
        );
        assert_eq!(
            interpret_frame(&frame, "r", "d"),
            vec![Signal::Typing(true)]
        );
        let stop = envelope(
            "calpico-is-responding-heartbeat",
            json!({"room_id": "r", "typing": false, "source": {"role": "user", "account_user_id": "d"}}),
        );
        assert_eq!(
            interpret_frame(&stop, "r", "d"),
            vec![Signal::Typing(false)]
        );
        let other = envelope(
            "calpico-is-responding-heartbeat",
            json!({"room_id": "r", "source": {"role": "user", "account_user_id": "owner"}}),
        );
        assert!(interpret_frame(&other, "r", "d").is_empty());
    }

    #[test]
    fn dot_message_clears_typing_and_wakes() {
        let frame = envelope(
            "calpico-message-add",
            json!({"room_id": "r", "message": {"account_user_id": "d"}}),
        );
        assert_eq!(
            interpret_frame(&frame, "r", "d"),
            vec![Signal::Typing(false), Signal::Wake]
        );
    }

    #[test]
    fn changed_message_ids_and_task_associations_are_retained() {
        let updated = envelope(
            "calpico-message-update",
            json!({"room_id":"r", "message_id":"older"}),
        );
        assert_eq!(
            interpret_frame(&updated, "r", "d"),
            vec![Signal::MessageChanged {
                message_id: "older".into(),
                task_id: None
            }]
        );
        let task = envelope(
            "calpico-message-task-associated",
            json!({"room_id":"r", "message_id":"older", "task_id":"t1"}),
        );
        assert_eq!(
            interpret_frame(&task, "r", "d"),
            vec![Signal::MessageChanged {
                message_id: "older".into(),
                task_id: Some("t1".into())
            }]
        );
    }

    #[test]
    fn read_receipts_and_room_changes() {
        let frame = envelope(
            "calpico-room-read-receipt",
            json!({"room_id": "r", "account_user_id": "d", "last_read_at": "2026-11-10T09:00:00Z"}),
        );
        assert_eq!(
            interpret_frame(&frame, "r", "d"),
            vec![Signal::ReadReceipt {
                account_user_id: "d".into(),
                last_read_at: "2026-11-10T09:00:00Z".into()
            }]
        );
        let update = envelope(
            "calpico-room-update",
            json!({"room": {"id": "r", "aeon_id": "a"}}),
        );
        assert_eq!(
            interpret_frame(&update, "r", "d"),
            vec![Signal::RoomChanged]
        );
        let associated = envelope(
            "calpico-message-task-associated",
            json!({"room_id": "r", "message_id": "m", "task_id": "t"}),
        );
        assert_eq!(
            interpret_frame(&associated, "r", "d"),
            vec![Signal::MessageChanged {
                message_id: "m".into(),
                task_id: Some("t".into())
            }]
        );
    }

    #[test]
    fn signals_that_waited_together_are_merged() {
        let changed = |id: &str, task: Option<&str>| Signal::MessageChanged {
            message_id: id.into(),
            task_id: task.map(str::to_owned),
        };
        let read = |member: &str, at: &str| Signal::ReadReceipt {
            account_user_id: member.into(),
            last_read_at: at.into(),
        };
        let mut waiting = vec![Signal::Subscribed];
        for _ in 0..60 {
            waiting.extend([Signal::Typing(true), Signal::Wake]);
        }
        waiting.extend([
            changed("a", Some("t")),
            changed("b", None),
            read("dot", "1"),
            changed("a", None),
            read("owner", "1"),
            read("dot", "2"),
            Signal::Typing(false),
            Signal::Disconnected("closed".into()),
            Signal::Subscribed,
        ]);
        assert_eq!(
            merge(waiting),
            vec![
                Signal::Subscribed,
                Signal::Wake,
                changed("b", None),
                changed("a", Some("t")),
                read("owner", "1"),
                read("dot", "2"),
                Signal::Typing(false),
                Signal::Disconnected("closed".into()),
                Signal::Subscribed,
            ]
        );
    }

    #[test]
    fn other_rooms_are_ignored() {
        let frame = envelope("calpico-message-update", json!({"room_id": "elsewhere"}));
        assert!(interpret_frame(&frame, "r", "d").is_empty());
        assert!(interpret_frame("not json", "r", "d").is_empty());
    }

    #[test]
    fn policy_requires_exact_host() {
        let policy = RealtimePolicy::default();
        assert!(
            policy
                .check(&Url::parse("wss://ws.chatgpt.com/x?t=1").unwrap())
                .is_ok()
        );
        assert!(
            policy
                .check(&Url::parse("ws://ws.chatgpt.com/x").unwrap())
                .is_err()
        );
        assert!(
            policy
                .check(&Url::parse("wss://evil.example/x").unwrap())
                .is_err()
        );
    }
}

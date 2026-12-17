//! One WebSocket to `wss://grok.com/ws/bot/`, shared by every bot.
//!
//! This is the protocol the Grok Bot web app speaks: a hello
//! (`{protocol_version, kind: "bot_client"}`) acknowledged with the
//! connection's capabilities, then JSON-RPC 2.0 requests (`bot.roster`,
//! `bot.subscribe`, `bot.command {agentId, name, args}`, …) and pushed
//! `bot.event` notifications (`{agentId, seq, channel, event}`). The server
//! pings; the client answers `pong`.
//!
//! Auth is the grok.com `sso` cookie. The client names itself honestly in
//! its User-Agent and does not imitate a browser.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{Mutex, broadcast, mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::{self, Message, client::IntoClientRequest};

use crate::error::{GrokError, GrokResult, short};
use crate::session::Session;

const URL: &str = "wss://grok.com/ws/bot/";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const HELLO_TIMEOUT: Duration = Duration::from_secs(15);
/// Quiet this long (no message from grok.com), the client pings with
/// JSON-RPC `ping` as the web app does; quiet twice as long, the socket is
/// taken for dead (a network change or sleep can leave it hanging).
const QUIET_PING_MS: u64 = 45_000;
const QUIET_DEAD_MS: u64 = 90_000;
const WATCH_EVERY: Duration = Duration::from_secs(15);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
/// `sendPrompt` can wait for the owner's cloud computer to wake.
pub const SEND_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_MESSAGE: usize = 32 * 1024 * 1024;

/// A pushed event for one agent.
#[derive(Clone, Debug)]
pub struct HubEvent {
    /// Agent (bot) id; empty for account-wide channels such as `agents`.
    pub agent_id: String,
    /// Event channel, for example `hub:turn_finished` or `agent-upserted`.
    pub channel: String,
    /// Channel payload.
    pub event: Value,
}

type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, Value>>>>>;

/// A live connection.
pub struct Hub {
    out: mpsc::UnboundedSender<Message>,
    pending: Pending,
    events: broadcast::Sender<HubEvent>,
    closed: watch::Receiver<bool>,
    close: Arc<watch::Sender<bool>>,
    /// Wall-clock time of the last frame from the server, in ms.
    last_frame: Arc<AtomicU64>,
    next_id: AtomicU64,
    capabilities: Vec<String>,
    subscribed: Mutex<BTreeSet<String>>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for Hub {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
    }
}

impl std::fmt::Debug for Hub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Hub")
            .field("closed", &*self.closed.borrow())
            .finish_non_exhaustive()
    }
}

impl Hub {
    /// Connects and completes the hello.
    pub async fn connect(session: &Session) -> GrokResult<Arc<Hub>> {
        Self::connect_to(URL, session).await
    }

    /// [`Hub::connect`] to another address (tests use a local fake).
    async fn connect_to(url: &str, session: &Session) -> GrokResult<Arc<Hub>> {
        crate::ensure_crypto_provider();
        let mut request = url
            .into_client_request()
            .map_err(|_| GrokError::Connect("bad request".into()))?;
        let headers = request.headers_mut();
        headers.insert(
            "User-Agent",
            tungstenite::http::HeaderValue::from_static(concat!(
                "InlineGrokBotBridge/",
                env!("CARGO_PKG_VERSION")
            )),
        );
        headers.insert(
            "Cookie",
            tungstenite::http::HeaderValue::from_str(&session.cookie_header())
                .map_err(|_| GrokError::NeedsLogin("the saved session is malformed".into()))?,
        );
        let config = tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(Some(MAX_MESSAGE))
            .max_frame_size(Some(MAX_MESSAGE));
        let connect = tokio_tungstenite::connect_async_with_config(request, Some(config), true);
        let (ws, _) = match tokio::time::timeout(CONNECT_TIMEOUT, connect)
            .await
            .map_err(|_| GrokError::Timeout("connect"))?
        {
            Ok(ok) => ok,
            Err(tungstenite::Error::Http(response)) => {
                let header = |name: &str| {
                    response
                        .headers()
                        .get(name)
                        .and_then(|value| value.to_str().ok())
                };
                return Err(refusal(
                    response.status().as_u16(),
                    header("cf-mitigated").is_some(),
                    header("content-type"),
                    response.body().as_deref().unwrap_or_default(),
                ));
            }
            Err(error) => return Err(GrokError::Connect(short(&error.to_string()))),
        };
        let (mut sink, mut stream) = ws.split();

        let (out, mut out_rx) = mpsc::unbounded_channel::<Message>();
        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let (events, _) = broadcast::channel(1024);
        let (closed_tx, closed) = watch::channel(false);
        let close = Arc::new(closed_tx);
        let last_frame = Arc::new(AtomicU64::new(now_ms()));
        let (hello_tx, hello_rx) = oneshot::channel::<Value>();

        let writer = tokio::spawn(async move {
            while let Some(message) = out_rx.recv().await {
                if sink.send(message).await.is_err() {
                    break;
                }
            }
            let _ = sink.close().await;
        });

        let reader = {
            let out = out.clone();
            let pending = pending.clone();
            let events = events.clone();
            let close = close.clone();
            let last_frame = last_frame.clone();
            tokio::spawn(async move {
                let mut hello_tx = Some(hello_tx);
                while let Some(frame) = stream.next().await {
                    // Only grok.com's own messages prove it is there: a
                    // WebSocket pong can come from a proxy in between.
                    if matches!(frame, Ok(Message::Text(_))) {
                        last_frame.store(now_ms(), Ordering::Relaxed);
                    }
                    let text = match frame {
                        Ok(Message::Text(text)) => text,
                        Ok(Message::Close(close)) => {
                            // Says why grok.com ends the socket (code and
                            // its own reason, never message content).
                            match close {
                                Some(close) => {
                                    log::info!(target: "inline::bridge::grokbot", "Grok Bot closed the socket: {} {}", u16::from(close.code), crate::error::short(close.reason.as_str()))
                                }
                                None => {
                                    log::info!(target: "inline::bridge::grokbot", "Grok Bot closed the socket without a reason")
                                }
                            }
                            break;
                        }
                        Err(error) => {
                            log::info!(target: "inline::bridge::grokbot", "Grok Bot socket failed: {}", crate::error::short(&error.to_string()));
                            break;
                        }
                        Ok(_) => continue,
                    };
                    let Ok(message) = serde_json::from_str::<Value>(&text) else {
                        continue;
                    };
                    if let Some(tx) = hello_tx.take() {
                        if message.get("connection_id").is_some() {
                            let _ = tx.send(message);
                            continue;
                        }
                        hello_tx = Some(tx);
                    }
                    dispatch(message, &out, &pending, &events).await;
                }
                let _ = close.send(true);
                // Fail every request still waiting.
                pending.lock().await.clear();
            })
        };

        // A socket can hang without closing; ping when it is quiet and
        // give up on it when even that gets no answer.
        let watchdog = {
            let out = out.clone();
            let close = close.clone();
            let pending = pending.clone();
            let last_frame = last_frame.clone();
            tokio::spawn(async move {
                let mut tick = tokio::time::interval(WATCH_EVERY);
                tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                let mut probes = 0u64;
                loop {
                    tick.tick().await;
                    let quiet = now_ms().saturating_sub(last_frame.load(Ordering::Relaxed));
                    if quiet >= QUIET_DEAD_MS {
                        log::info!(target: "inline::bridge::grokbot", "Grok Bot socket quiet for {}s; reconnecting", quiet / 1000);
                        let _ = close.send(true);
                        // A hung socket may never reach the reader's cleanup;
                        // fail the requests waiting on it now.
                        pending.lock().await.clear();
                        break;
                    }
                    // A JSON-RPC ping, as the web app probes a quiet socket:
                    // its answer (ignored by id) is a text frame.
                    if quiet >= QUIET_PING_MS {
                        probes += 1;
                        let ping = json!({
                            "jsonrpc": "2.0",
                            "id": format!("watchdog-{probes}"),
                            "method": "ping",
                            "params": {},
                        });
                        if out.send(Message::Text(ping.to_string().into())).is_err() {
                            break;
                        }
                    }
                }
            })
        };
        let abort = |tasks: [&tokio::task::JoinHandle<()>; 3]| {
            for task in tasks {
                task.abort();
            }
        };

        let hello = json!({ "protocol_version": "1.0.0", "kind": "bot_client" });
        if out.send(Message::Text(hello.to_string().into())).is_err() {
            abort([&writer, &reader, &watchdog]);
            return Err(GrokError::Closed);
        }
        let ack = match tokio::time::timeout(HELLO_TIMEOUT, hello_rx).await {
            Ok(Ok(ack)) => ack,
            Ok(Err(_)) => {
                abort([&writer, &reader, &watchdog]);
                return Err(GrokError::Closed);
            }
            Err(_) => {
                abort([&writer, &reader, &watchdog]);
                return Err(GrokError::Timeout("hello"));
            }
        };
        let capabilities = ack
            .get("capabilities")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|c| c.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        Ok(Arc::new(Hub {
            out,
            pending,
            events,
            closed,
            close,
            last_frame,
            next_id: AtomicU64::new(1),
            capabilities,
            subscribed: Mutex::new(BTreeSet::new()),
            tasks: vec![writer, reader, watchdog],
        }))
    }

    /// Server capabilities from the hello.
    pub fn capabilities(&self) -> &[String] {
        &self.capabilities
    }

    /// Whether the socket is gone.
    pub fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }

    /// Resolves once the socket is gone.
    pub async fn closed(&self) {
        let mut closed = self.closed.clone();
        let _ = closed.wait_for(|c| *c).await;
    }

    /// Pushed events for every subscribed agent.
    pub fn events(&self) -> broadcast::Receiver<HubEvent> {
        self.events.subscribe()
    }

    /// A JSON-RPC call.
    pub async fn rpc(&self, method: &str, params: Value, timeout: Duration) -> GrokResult<Value> {
        let started = now_ms();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        // The reader clears `pending` after it marks the socket closed, so a
        // request added after that would wait out its whole timeout.
        if self.is_closed() {
            self.pending.lock().await.remove(&id);
            return Err(GrokError::Closed);
        }
        let request = json!({
            "jsonrpc": "2.0",
            "id": id.to_string(),
            "method": method,
            "params": params,
        });
        if self
            .out
            .send(Message::Text(request.to_string().into()))
            .is_err()
        {
            self.pending.lock().await.remove(&id);
            return Err(GrokError::Closed);
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(error))) => Err(rpc_error(method, &error)),
            Ok(Err(_)) => Err(GrokError::Closed),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                // Nothing at all came back while waiting: the socket is
                // dead even if it never closed. The next call reconnects.
                if self.last_frame.load(Ordering::Relaxed) < started {
                    let _ = self.close.send(true);
                    self.pending.lock().await.clear();
                }
                Err(GrokError::Timeout("a request"))
            }
        }
    }

    /// `bot.command {agentId, name, args}`.
    pub async fn command(
        &self,
        agent_id: &str,
        name: &str,
        args: Value,
        timeout: Duration,
    ) -> GrokResult<Value> {
        self.rpc(
            "bot.command",
            json!({ "agentId": agent_id, "name": name, "args": args }),
            timeout,
        )
        .await
        .map_err(|error| match error {
            GrokError::Rpc {
                reason, retryable, ..
            } => GrokError::Rpc {
                method: name.to_string(),
                reason,
                retryable,
            },
            other => other,
        })
    }

    /// Adds agents to this connection's subscription. Every relay shares
    /// the socket, so the full set is sent each time: correct whether the
    /// server adds to or replaces the previous set.
    pub async fn subscribe(&self, agent_ids: &[String]) -> GrokResult<()> {
        let mut subscribed = self.subscribed.lock().await;
        let mut all = subscribed.clone();
        all.extend(agent_ids.iter().cloned());
        if all.len() == subscribed.len() {
            return Ok(());
        }
        let ids: Vec<&String> = all.iter().collect();
        self.rpc("bot.subscribe", json!({ "agentIds": ids }), RPC_TIMEOUT)
            .await?;
        *subscribed = all;
        Ok(())
    }

    /// Every agent the owner can see, with full details (`listAgents`).
    pub async fn list_agents(&self) -> GrokResult<Vec<crate::wire::Agent>> {
        let value = self
            .command("", "listAgents", json!({}), RPC_TIMEOUT)
            .await?;
        serde_json::from_value(value).map_err(|_| GrokError::Shape("listAgents"))
    }

    /// The owner's primary bot.
    pub async fn main_agent_id(&self) -> GrokResult<Option<String>> {
        let value = self
            .command("", "getMainAgent", json!({}), RPC_TIMEOUT)
            .await?;
        Ok(value
            .get("mainAgentId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(str::to_string))
    }

    /// The newest transcript entries of one agent.
    pub async fn transcript_tail(
        &self,
        agent_id: &str,
        limit: u32,
    ) -> GrokResult<Vec<crate::wire::Entry>> {
        let value = self
            .command(
                agent_id,
                "getAgentTranscriptTail",
                json!({ "id": agent_id, "limit": limit }),
                RPC_TIMEOUT,
            )
            .await?;
        Ok(crate::wire::parse_entries(&value))
    }

    /// Sends the owner's message to an agent. `client_nonce` comes back on
    /// the transcript entries, which is how a retried send is recognized.
    /// `attachments` are `(path, name)` from [`Hub::upload_attachment`].
    pub async fn send_prompt(
        &self,
        agent_id: &str,
        prompt: &str,
        client_nonce: &str,
        reply_to: Option<&str>,
        attachments: &[(String, String)],
    ) -> GrokResult<()> {
        let mut args = json!({
            "agentId": agent_id,
            "prompt": prompt,
            "clientNonce": client_nonce,
        });
        if let Some(reply_to) = reply_to {
            args["replyToId"] = json!(reply_to);
        }
        if !attachments.is_empty() {
            args["attachmentPaths"] = json!(attachments.iter().map(|(p, _)| p).collect::<Vec<_>>());
            args["attachmentNames"] = json!(attachments.iter().map(|(_, n)| n).collect::<Vec<_>>());
        }
        let result = self
            .command(agent_id, "sendPrompt", args, SEND_TIMEOUT)
            .await?;
        if result.get("accepted").and_then(Value::as_bool) == Some(false) {
            return Err(GrokError::Rpc {
                method: "sendPrompt".into(),
                reason: "not accepted".into(),
                retryable: false,
            });
        }
        Ok(())
    }
}

impl Hub {
    /// Answers a question card (`widget`) with one of its option values.
    pub async fn respond_to_widget(
        &self,
        agent_id: &str,
        entry_id: &str,
        value: &str,
    ) -> GrokResult<Value> {
        self.command(
            agent_id,
            "respondToWidget",
            json!({ "agentId": agent_id, "entryId": entry_id, "value": value }),
            RPC_TIMEOUT,
        )
        .await
    }

    /// Stops the bot's current run, as the web app's stop button does;
    /// returns whether one was running.
    pub async fn interrupt_run(&self, agent_id: &str) -> GrokResult<bool> {
        let result = self
            .command(
                agent_id,
                "interruptAgentRun",
                json!({ "id": agent_id }),
                RPC_TIMEOUT,
            )
            .await?;
        Ok(had_active_run(&result))
    }

    /// Clears the bot's unread mark in Grok (`setAgentUnread`).
    pub async fn mark_agent_read(&self, agent_id: &str) -> GrokResult<()> {
        self.command(
            agent_id,
            "setAgentUnread",
            json!({ "id": agent_id, "isUnread": false }),
            RPC_TIMEOUT,
        )
        .await
        .map(|_| ())
    }

    /// Toggles the owner's `emoji` reaction on an entry.
    pub async fn toggle_reaction(
        &self,
        agent_id: &str,
        entry_id: &str,
        emoji: &str,
    ) -> GrokResult<()> {
        self.command(
            agent_id,
            "reactToMessage",
            json!({ "agentId": agent_id, "entryId": entry_id, "emoji": emoji }),
            RPC_TIMEOUT,
        )
        .await
        .map(|_| ())
    }

    /// Puts a file on the bot's computer; returns its path for
    /// [`Hub::send_prompt`].
    pub async fn upload_attachment(
        &self,
        agent_id: &str,
        filename: &str,
        bytes: &[u8],
    ) -> GrokResult<String> {
        use base64::Engine;
        let result = self
            .command(
                agent_id,
                "uploadAttachment",
                json!({
                    "agentId": agent_id,
                    "filename": filename,
                    "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
                }),
                SEND_TIMEOUT,
            )
            .await?;
        result
            .get("path")
            .and_then(Value::as_str)
            .filter(|p| !p.is_empty())
            .map(str::to_string)
            .ok_or(GrokError::Shape("uploadAttachment"))
    }

    /// Reads a file from the bot's computer, at most `limit` bytes.
    /// `Ok(None)` when it is larger than `limit`.
    pub async fn read_attachment(
        &self,
        agent_id: &str,
        path: &str,
        limit: usize,
    ) -> GrokResult<Option<(Vec<u8>, Option<String>)>> {
        use base64::Engine;
        const CHUNK: usize = 1024 * 1024;
        let mut bytes = Vec::new();
        let mut mime = None;
        loop {
            let result = self
                .command(
                    agent_id,
                    "readAttachmentChunk",
                    json!({ "path": path, "offset": bytes.len(), "length": CHUNK }),
                    SEND_TIMEOUT,
                )
                .await?;
            let total = result
                .get("totalSize")
                .and_then(Value::as_f64)
                .ok_or(GrokError::Shape("readAttachmentChunk"))? as usize;
            if total > limit {
                return Ok(None);
            }
            if mime.is_none() {
                mime = result
                    .get("mime")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
            let chunk = result
                .get("bytesBase64")
                .and_then(Value::as_str)
                .ok_or(GrokError::Shape("readAttachmentChunk"))?;
            let chunk = base64::engine::general_purpose::STANDARD
                .decode(chunk)
                .map_err(|_| GrokError::Shape("readAttachmentChunk"))?;
            if chunk.is_empty() && bytes.len() < total {
                return Err(GrokError::Shape("readAttachmentChunk"));
            }
            bytes.extend_from_slice(&chunk);
            if bytes.len() >= total {
                bytes.truncate(total);
                return Ok(Some((bytes, mime)));
            }
        }
    }
}

async fn dispatch(
    message: Value,
    out: &mpsc::UnboundedSender<Message>,
    pending: &Pending,
    events: &broadcast::Sender<HubEvent>,
) {
    if message.get("method").and_then(Value::as_str) == Some("ping") {
        let ts = message
            .get("ts_ms")
            .cloned()
            .unwrap_or_else(|| json!(now_ms()));
        let _ = out.send(Message::Text(
            json!({ "method": "pong", "ts_ms": ts }).to_string().into(),
        ));
        return;
    }
    let id = message.get("id").and_then(|id| match id {
        Value::String(s) => s.parse::<u64>().ok(),
        Value::Number(n) => n.as_u64(),
        _ => None,
    });
    if let Some(id) = id {
        if let Some(tx) = pending.lock().await.remove(&id) {
            let outcome = match message.get("error") {
                Some(error) => Err(error.clone()),
                None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = tx.send(outcome);
        }
        return;
    }
    if message.get("method").and_then(Value::as_str) == Some("bot.event") {
        for params in event_params(message.get("params")) {
            // Account-wide channels (`agents`) carry no agent id.
            let agent_id = params.get("agentId").and_then(Value::as_str).unwrap_or("");
            if let Some(channel) = params.get("channel").and_then(Value::as_str) {
                let _ = events.send(HubEvent {
                    agent_id: agent_id.to_string(),
                    channel: channel.to_string(),
                    event: params.get("event").cloned().unwrap_or(Value::Null),
                });
            }
        }
    }
}

/// `bot.event` params are one event or a batch.
fn event_params(params: Option<&Value>) -> Vec<&Value> {
    match params {
        Some(Value::Array(items)) => items.iter().collect(),
        Some(value @ Value::Object(_)) => vec![value],
        _ => Vec::new(),
    }
}

fn rpc_error(method: &str, error: &Value) -> GrokError {
    let data = error.get("data");
    let reason = data
        .and_then(|d| d.get("reason").or_else(|| d.get("code")))
        .and_then(Value::as_str)
        .or_else(|| error.get("message").and_then(Value::as_str))
        .unwrap_or("error");
    let retryable = data
        .and_then(|d| d.get("retryable"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let reason: String = reason
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ' ' | '.'))
        .take(80)
        .collect();
    if matches!(
        reason.as_str(),
        "unauthenticated" | "unauthorized" | "auth_required"
    ) {
        return GrokError::NeedsLogin(reason);
    }
    GrokError::Rpc {
        method: method.to_string(),
        reason,
        retryable,
    }
}

/// What a refused WebSocket upgrade means. grok.com answers a missing or
/// ended session with 401 and a short text like
/// `[WKE=unauthenticated:no-credentials]`. An HTML page (a Cloudflare
/// challenge or block, a captive portal) or Cloudflare's `cf-mitigated`
/// header refuses this network, not the session: signing in again can't
/// fix it.
fn refusal(status: u16, cf_mitigated: bool, content_type: Option<&str>, body: &[u8]) -> GrokError {
    let head = String::from_utf8_lossy(&body[..body.len().min(4096)]);
    let html = content_type.is_some_and(|kind| kind.to_ascii_lowercase().contains("html"))
        || head.trim_start().starts_with('<');
    // A challenge or block page answers with a refusal status, or a captive
    // portal with its own page. Any other page (a 404, a 5xx) is grok.com
    // moving or being down, not this network being refused.
    let refuses = matches!(status, 200..=399 | 401 | 403 | 407 | 429);
    if cf_mitigated || (html && refuses) {
        return GrokError::Blocked(status);
    }
    if matches!(status, 401 | 403) {
        let detail = wke_code(&head)
            .map(|code| format!(", {code}"))
            .unwrap_or_default();
        return GrokError::NeedsLogin(format!(
            "grok.com refused the session (HTTP {status}{detail})"
        ));
    }
    GrokError::Upgrade(status)
}

/// The reason code in a grok.com error text (`[WKE=code:detail]`).
fn wke_code(text: &str) -> Option<String> {
    let start = text.find("[WKE=")? + 5;
    let rest = &text[start..];
    let code: String = rest[..rest.find(']')?]
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':' | '.'))
        .take(80)
        .collect();
    (!code.is_empty()).then_some(code)
}

/// `interruptAgentRun`'s answer, `{hadActiveRun}`; anything else counts as
/// nothing running, as the web app reads it.
fn had_active_run(result: &Value) -> bool {
    result
        .get("hadActiveRun")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

/// One live connection shared by every bot, reconnected on demand.
///
/// The session is re-read from disk on each connect, so signing in again
/// takes effect without restarting the bridge.
pub struct SharedHub {
    session_path: std::path::PathBuf,
    current: Mutex<Option<Arc<Hub>>>,
}

impl SharedHub {
    /// Uses the session saved at `session_path`.
    pub fn new(session_path: std::path::PathBuf) -> Self {
        Self {
            session_path,
            current: Mutex::new(None),
        }
    }

    /// The live connection, connecting when there is none.
    pub async fn get(&self) -> GrokResult<Arc<Hub>> {
        let mut current = self.current.lock().await;
        if let Some(hub) = current.as_ref()
            && !hub.is_closed()
        {
            return Ok(hub.clone());
        }
        *current = None;
        let session = Session::load(&self.session_path)?
            .ok_or_else(|| GrokError::NeedsLogin("not signed in".into()))?;
        let hub = Hub::connect(&session).await?;
        *current = Some(hub.clone());
        Ok(hub)
    }

    /// Drops the connection (for example after an auth failure).
    pub async fn reset(&self) {
        *self.current.lock().await = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_errors_keep_only_a_safe_reason() {
        let error = json!({
            "code": -32013,
            "message": "box_unavailable",
            "data": {"code": "box_unavailable", "retryable": true, "reason": "box_hibernated"}
        });
        match rpc_error("bot.command", &error) {
            GrokError::Rpc {
                reason, retryable, ..
            } => {
                assert_eq!(reason, "box_hibernated");
                assert!(retryable);
            }
            other => panic!("unexpected {other:?}"),
        }
        let auth = json!({"code": 401, "message": "unauthenticated"});
        assert!(rpc_error("bot.roster", &auth).is_auth());
    }

    #[test]
    fn a_refused_upgrade_is_sign_in_only_when_grok_says_so() {
        // What grok.com sends for a missing or ended session (probed 2026-12-11).
        let signed_out = refusal(
            401,
            false,
            Some("text/plain; charset=utf-8"),
            b"No credentials presented. [WKE=unauthenticated:no-credentials]",
        );
        assert!(signed_out.is_auth());
        assert!(
            signed_out
                .to_string()
                .contains("HTTP 401, unauthenticated:no-credentials")
        );
        assert!(refusal(403, false, None, b"").is_auth());
        // A Cloudflare challenge or block, or a captive portal, refuses the
        // network: no "sign in again" for those.
        let challenge = refusal(
            403,
            true,
            Some("text/html"),
            b"<!DOCTYPE html><title>Just a moment...</title>",
        );
        assert!(matches!(challenge, GrokError::Blocked(403)));
        assert!(!challenge.is_auth());
        assert!(challenge.is_retryable());
        assert!(matches!(
            refusal(
                403,
                false,
                None,
                b"  <html><body>Sorry, you have been blocked</body></html>"
            ),
            GrokError::Blocked(403)
        ));
        assert!(matches!(
            refusal(401, false, Some("text/html; charset=UTF-8"), b"login"),
            GrokError::Blocked(401)
        ));
        assert!(matches!(
            refusal(502, false, None, b""),
            GrokError::Upgrade(502)
        ));
        // Cloudflare's outage page is HTML too, but the network isn't blocked.
        let outage = refusal(522, false, Some("text/html"), b"<!DOCTYPE html>");
        assert!(matches!(outage, GrokError::Upgrade(522)));
        assert!(outage.is_retryable());
        assert!(refusal(429, false, None, b"").is_retryable());
        // A moved or retired endpoint's page is not a block.
        assert!(matches!(
            refusal(404, false, Some("text/html"), b"<!DOCTYPE html>"),
            GrokError::Upgrade(404)
        ));
        assert!(matches!(
            refusal(200, false, Some("text/html"), b"<html>wifi login</html>"),
            GrokError::Blocked(200)
        ));
    }

    type ServerSocket = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

    /// A one-connection fake of grok.com's bot socket running `script`.
    async fn fake_grok<F, Fut>(script: F) -> String
    where
        F: FnOnce(ServerSocket) -> Fut + Send + 'static,
        Fut: std::future::Future<Output = ()> + Send,
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws/bot/", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            script(ws).await;
        });
        url
    }

    /// Reads the client's hello and acknowledges it.
    async fn hello(ws: &mut ServerSocket) {
        let first = ws.next().await.unwrap().unwrap();
        assert!(first.to_text().unwrap().contains("bot_client"));
        let ack = json!({"connection_id": "c1", "capabilities": ["agents", "files"]});
        ws.send(Message::Text(ack.to_string().into()))
            .await
            .unwrap();
    }

    async fn next_json(ws: &mut ServerSocket) -> Value {
        loop {
            match ws.next().await.unwrap().unwrap() {
                Message::Text(text) => return serde_json::from_str(&text).unwrap(),
                _ => continue,
            }
        }
    }

    fn session() -> Session {
        Session::new("test-session").unwrap()
    }

    #[tokio::test]
    async fn requests_get_their_answers_and_server_pings_get_pongs() {
        let url = fake_grok(|mut ws| async move {
            hello(&mut ws).await;
            ws.send(Message::Text(
                json!({"method": "ping", "ts_ms": 5}).to_string().into(),
            ))
            .await
            .unwrap();
            // The pong and the request can come in either order.
            let (mut pong, mut request) = (None, None);
            while pong.is_none() || request.is_none() {
                let frame = next_json(&mut ws).await;
                if frame["method"] == "pong" {
                    pong = Some(frame);
                } else {
                    request = Some(frame);
                }
            }
            assert_eq!(pong.unwrap()["ts_ms"], 5);
            let request = request.unwrap();
            assert_eq!(request["method"], "bot.roster");
            let answer = json!({"jsonrpc": "2.0", "id": request["id"], "result": {"agents": []}});
            ws.send(Message::Text(answer.to_string().into()))
                .await
                .unwrap();
            // Hold the socket open until the client is done.
            let _ = ws.next().await;
        })
        .await;
        let hub = Hub::connect_to(&url, &session()).await.unwrap();
        assert_eq!(hub.capabilities(), ["agents", "files"]);
        let result = hub
            .rpc("bot.roster", json!({}), Duration::from_secs(5))
            .await
            .unwrap();
        assert_eq!(result, json!({"agents": []}));
    }

    #[tokio::test]
    async fn a_server_close_fails_waiting_and_later_requests_at_once() {
        let url = fake_grok(|mut ws| async move {
            hello(&mut ws).await;
            let _request = next_json(&mut ws).await;
            // grok.com asks clients to reconnect with 4409 while open.
            let close = tungstenite::protocol::CloseFrame {
                code: 4409.into(),
                reason: "drain".into(),
            };
            let _ = ws.close(Some(close)).await;
        })
        .await;
        let hub = Hub::connect_to(&url, &session()).await.unwrap();
        let waiting = tokio::time::timeout(
            Duration::from_secs(5),
            hub.rpc("bot.roster", json!({}), Duration::from_secs(30)),
        )
        .await
        .expect("the close ends the wait");
        assert!(matches!(waiting, Err(GrokError::Closed)));
        tokio::time::timeout(Duration::from_secs(5), hub.closed())
            .await
            .unwrap();
        let later = tokio::time::timeout(
            Duration::from_secs(1),
            hub.rpc("bot.roster", json!({}), Duration::from_secs(30)),
        )
        .await
        .expect("no wait on a closed socket");
        assert!(matches!(later, Err(GrokError::Closed)));
    }

    /// A plain HTTP server answering the upgrade with `response`.
    async fn refusing_server(response: &'static str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws/bot/", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut tcp, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buf = [0u8; 1024];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = tcp.read(&mut buf).await.unwrap();
                if n == 0 {
                    return;
                }
                request.extend_from_slice(&buf[..n]);
            }
            tcp.write_all(response.as_bytes()).await.unwrap();
            let _ = tcp.shutdown().await;
        });
        url
    }

    #[tokio::test]
    async fn refused_upgrades_tell_sign_in_from_a_blocked_network() {
        let signed_out = refusing_server(
            "HTTP/1.1 401 Unauthorized\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: 62\r\n\r\nNo credentials presented. [WKE=unauthenticated:no-credentials]",
        )
        .await;
        let error = Hub::connect_to(&signed_out, &session()).await.unwrap_err();
        assert!(error.is_auth(), "{error}");
        assert!(error.to_string().contains("unauthenticated:no-credentials"));

        let challenge = refusing_server(
            "HTTP/1.1 403 Forbidden\r\ncf-mitigated: challenge\r\ncontent-type: text/html\r\ncontent-length: 31\r\n\r\n<html>Just a moment...</html>\r\n",
        )
        .await;
        let error = Hub::connect_to(&challenge, &session()).await.unwrap_err();
        assert!(matches!(error, GrokError::Blocked(403)), "{error}");
        assert!(!error.is_auth());
    }

    #[test]
    fn interrupt_answers_read_like_the_web_app() {
        assert!(had_active_run(&json!({"hadActiveRun": true})));
        assert!(!had_active_run(&json!({"hadActiveRun": false})));
        assert!(!had_active_run(&json!({})));
        assert!(!had_active_run(&Value::Null));
    }

    #[test]
    fn wke_codes_are_read_and_kept_safe() {
        assert_eq!(
            wke_code("x [WKE=permission_denied:no-access] y").as_deref(),
            Some("permission_denied:no-access")
        );
        assert_eq!(wke_code("[WKE=a b<script>]").as_deref(), Some("abscript"));
        assert_eq!(wke_code("[WKE=]"), None);
        assert_eq!(wke_code("[WKE=open"), None);
        assert_eq!(wke_code("nothing"), None);
    }

    #[test]
    fn event_params_accept_one_or_many() {
        let one = json!({"agentId": "a", "channel": "c"});
        assert_eq!(event_params(Some(&one)).len(), 1);
        let many = json!([one.clone(), one]);
        assert_eq!(event_params(Some(&many)).len(), 2);
        assert!(event_params(None).is_empty());
    }
}

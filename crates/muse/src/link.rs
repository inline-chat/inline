//! Encrypted link to the owner's Muse VM: WebSocket to the Muse gateway,
//! Noise `XX_25519_AESGCM_SHA256`, then HTTP-like request streams
//! multiplexed by stream id (see [`crate::wire`]).

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::{self, Message, client::IntoClientRequest};

use crate::error::{MuseError, MuseResult};
use crate::wire::{self, Header, Inbound, Service};

/// Boxed future returning a Muse result.
pub type BoxFutureMuse<'a, T> = inline_relay::BoxFuture<'a, MuseResult<T>>;

const NOISE_PARAMS: &str = "Noise_XX_25519_AESGCM_SHA256";
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Largest response kept in memory. Files from the Muse VM can be anything
/// (a video); past this the request is reset instead of buffered.
const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const PING_INTERVAL: Duration = Duration::from_secs(20);
/// With pings every 20s, a healthy link hears from Muse well within this;
/// past it the socket is taken as dead (sleep, network change, dropped NAT)
/// and closed so the connector reconnects instead of waiting on the OS.
const QUIET_DEAD: Duration = Duration::from_secs(90);

/// When the link last heard from Muse, on both clocks: macOS stops the
/// monotonic clock while the machine sleeps, so after a wake only the wall
/// clock shows how long the socket really went quiet.
#[derive(Clone, Copy, Debug)]
struct Heard {
    at: std::time::Instant,
    wall: std::time::SystemTime,
}

impl Heard {
    fn now() -> Self {
        Heard {
            at: std::time::Instant::now(),
            wall: std::time::SystemTime::now(),
        }
    }

    /// How long Muse has been quiet: the longer of the two clocks, so a
    /// sleep counts. A wall clock set backwards counts as no time.
    fn quiet(&self) -> Duration {
        let wall = std::time::SystemTime::now()
            .duration_since(self.wall)
            .unwrap_or_default();
        self.at.elapsed().max(wall)
    }
}
const MAX_NOISE_MESSAGE: usize = 65_535;
/// Bodies up to this size go inside the request head; larger ones follow it
/// in parts, as Muse's own Gadget SDK sends them (`MAX_INLINE_REQUEST_BYTES`).
const MAX_INLINE_BODY: usize = 64 * 1024;
/// Size of each body part after the head (the SDK's `REQUEST_CHUNK_BYTES`).
const BODY_PART: usize = 16 * 1024;
/// Frames buffered per stream before the link gives up on a slow reader.
const STREAM_BUFFER: usize = 1024;
/// The default gateway host.
pub const DEFAULT_HOST: &str = "hatch.metaaivm.com";
/// Domain every Muse VM gateway is served from.
const GATEWAY_DOMAIN: &str = "metaaivm.com";

/// Whether `host` is a Muse VM gateway, the only place the auth token goes.
pub fn is_muse_gateway(host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    host == GATEWAY_DOMAIN
        || host
            .strip_suffix(GATEWAY_DOMAIN)
            .is_some_and(|rest| rest.ends_with('.') && rest.len() > 1)
}

/// Credentials for one VM connection, as the Muse web client uses them.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct Credentials {
    /// VM id.
    #[serde(rename = "vmId")]
    pub vm_id: String,
    /// Edge auth token (`muse-secret-edge-…`).
    #[serde(rename = "token")]
    pub auth_token: String,
    /// Notary token, when the VM needs one.
    #[serde(rename = "noiseNotaryToken", default)]
    pub notary_token: Option<String>,
    /// Client app id (`hatch-web`).
    #[serde(rename = "appId", default = "default_app_id")]
    pub app_id: String,
    /// Client app version.
    #[serde(rename = "appVersion", default)]
    pub app_version: Option<String>,
    /// Gateway host.
    #[serde(default = "default_host")]
    pub host: String,
    /// Unix seconds when these were obtained.
    #[serde(rename = "fetchedAt", default)]
    pub fetched_at: i64,
}

fn default_app_id() -> String {
    "hatch-web".into()
}

fn default_host() -> String {
    DEFAULT_HOST.into()
}

impl fmt::Debug for Credentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Credentials")
            .field("vm_id", &crate::redact_id(&self.vm_id))
            .field("app_id", &self.app_id)
            .field("host", &self.host)
            .field("fetched_at", &self.fetched_at)
            .finish_non_exhaustive()
    }
}

/// Network options.
#[derive(Clone, Debug, Default)]
pub struct LinkOptions {
    /// SOCKS5 proxy (`host:port`) to reach the gateway through, with remote
    /// DNS. Used to give only the bridge a supported egress region.
    pub socks5: Option<String>,
}

/// A buffered response.
#[derive(Debug)]
pub struct Response {
    /// HTTP status.
    pub status: i32,
    /// Body.
    pub body: Vec<u8>,
}

impl Response {
    /// Parses the body as JSON and unwraps the VM's `{ok, result}` envelope.
    pub fn json(&self, endpoint: &'static str) -> MuseResult<Value> {
        if !(200..300).contains(&self.status) {
            return Err(MuseError::Http {
                status: self.status,
                endpoint,
            });
        }
        let value: Value =
            serde_json::from_slice(&self.body).map_err(|_| MuseError::Shape(endpoint))?;
        match value {
            Value::Object(mut map) if map.contains_key("ok") && map.contains_key("result") => {
                if map.get("ok") == Some(&Value::Bool(false)) {
                    return Err(MuseError::Shape(endpoint));
                }
                Ok(map.remove("result").unwrap_or(Value::Null))
            }
            other => Ok(other),
        }
    }
}

/// Body bytes of an open response stream.
pub struct LinkStream {
    /// HTTP status of the response head.
    pub status: i32,
    first: Option<Vec<u8>>,
    rx: mpsc::Receiver<Inbound>,
    ended: bool,
    stream_id: i64,
    link: Link,
}

impl LinkStream {
    /// Next body bytes; `Ok(None)` at the end of the stream.
    pub async fn next(&mut self) -> MuseResult<Option<Vec<u8>>> {
        if let Some(first) = self.first.take()
            && !first.is_empty()
        {
            return Ok(Some(first));
        }
        if self.ended {
            return Ok(None);
        }
        match self.rx.recv().await {
            Some(Inbound::Body { data, end }) => {
                self.ended = end;
                Ok(Some(data))
            }
            Some(Inbound::Response { body, end, .. }) => {
                self.ended = end;
                Ok(Some(body))
            }
            Some(Inbound::Reset { code, .. }) => {
                self.ended = true;
                Err(MuseError::Reset {
                    endpoint: "stream",
                    code,
                })
            }
            None => {
                self.ended = true;
                Err(MuseError::Closed(self.link.close_reason()))
            }
        }
    }
}

impl Drop for LinkStream {
    fn drop(&mut self) {
        self.link.forget(self.stream_id);
        if !self.ended {
            let payload = wire::reset_envelope(
                Service::Daemon,
                self.stream_id,
                wire::RESET_CANCELLED,
                "closed",
            );
            let _ = self.link.inner.out.send(payload);
        }
    }
}

struct Inner {
    out: mpsc::UnboundedSender<Vec<u8>>,
    streams: Mutex<HashMap<i64, mpsc::Sender<Inbound>>>,
    next_id: AtomicI64,
    closed: watch::Receiver<Option<String>>,
    app_id: String,
}

/// A connected link. Cheap to clone.
#[derive(Clone)]
pub struct Link {
    inner: Arc<Inner>,
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

impl Link {
    /// Connects and completes the Noise handshake.
    pub async fn connect(creds: &Credentials, options: &LinkOptions) -> MuseResult<Link> {
        crate::ensure_crypto_provider();
        let url = noise_url(creds)?;
        let mut ws =
            tokio::time::timeout(HANDSHAKE_TIMEOUT, open_socket(&url, &creds.host, options))
                .await
                .map_err(|_| MuseError::Timeout("connect"))??;
        let transport = tokio::time::timeout(HANDSHAKE_TIMEOUT, handshake(&mut ws))
            .await
            .map_err(|_| MuseError::Timeout("handshake"))??;
        Ok(Self::start(ws, transport, creds.app_id.clone()))
    }

    fn start(ws: Ws, transport: snow::TransportState, app_id: String) -> Link {
        let (sink, mut source) = ws.split();
        let noise = Arc::new(Mutex::new(transport));
        let (out_tx, out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let (closed_tx, closed_rx) = watch::channel(None::<String>);
        let inner = Arc::new(Inner {
            out: out_tx,
            streams: Mutex::new(HashMap::new()),
            next_id: AtomicI64::new(1),
            closed: closed_rx,
            app_id,
        });
        let closed_tx = Arc::new(closed_tx);
        let last_heard = Arc::new(Mutex::new(Heard::now()));

        tokio::spawn(writer(
            sink,
            out_rx,
            noise.clone(),
            closed_tx.clone(),
            last_heard.clone(),
        ));

        let reader_inner = Arc::downgrade(&inner);
        let mut reader_closed = closed_tx.subscribe();
        tokio::spawn(async move {
            let mut reassembler = wire::Reassembler::default();
            let mut buf = vec![0u8; MAX_NOISE_MESSAGE];
            let reason = loop {
                let next = tokio::select! {
                    next = source.next() => next,
                    // The writer gave up on the link (no answer, or a failed
                    // send): stop reading a socket that may never return.
                    _ = reader_closed.changed() => {
                        break reader_closed
                            .borrow()
                            .clone()
                            .unwrap_or_else(|| "closed".to_string());
                    }
                };
                if next.as_ref().is_some_and(Result::is_ok) {
                    *last_heard.lock().expect("last heard lock") = Heard::now();
                }
                let message = match next {
                    Some(Ok(message)) => message,
                    Some(Err(error)) => {
                        break format!("socket error: {}", short(&error.to_string()));
                    }
                    None => break "socket closed".to_string(),
                };
                let data = match message {
                    Message::Binary(data) => data,
                    Message::Close(frame) => {
                        break format!(
                            "closed by Muse{}",
                            frame
                                .map(|f| format!(" ({})", u16::from(f.code)))
                                .unwrap_or_default()
                        );
                    }
                    _ => continue,
                };
                let plain = {
                    let mut noise = noise.lock().expect("noise lock");
                    match noise.read_message(&data, &mut buf) {
                        Ok(n) => buf[..n].to_vec(),
                        Err(_) => break "decrypt failed".to_string(),
                    }
                };
                let payload = match reassembler.feed(&plain) {
                    Ok(Some(payload)) => payload,
                    Ok(None) => continue,
                    Err(error) => break error.to_string(),
                };
                let (stream_id, frame) = match wire::decode_response_envelope(&payload) {
                    Ok(Some(decoded)) => decoded,
                    Ok(None) => continue,
                    Err(error) => break error.to_string(),
                };
                let Some(inner) = reader_inner.upgrade() else {
                    break "dropped".to_string();
                };
                let mut streams = inner.streams.lock().expect("streams lock");
                let finished = matches!(
                    frame,
                    Inbound::Reset { .. } | Inbound::Body { end: true, .. }
                ) || matches!(frame, Inbound::Response { end: true, .. });
                let overflow = streams.get(&stream_id).is_some_and(|tx| {
                    matches!(tx.try_send(frame), Err(mpsc::error::TrySendError::Full(_)))
                });
                if overflow {
                    // The reader stopped draining; end its stream instead
                    // of buffering without bound.
                    log::warn!("muse: dropping a stream whose reader fell behind");
                    streams.remove(&stream_id);
                    let _ = inner.out.send(wire::reset_envelope(
                        Service::Daemon,
                        stream_id,
                        wire::RESET_CANCELLED,
                        "reader too slow",
                    ));
                } else if finished {
                    streams.remove(&stream_id);
                }
            };
            log::info!("muse link ended: {reason}");
            if let Some(inner) = reader_inner.upgrade() {
                inner.streams.lock().expect("streams lock").clear();
            }
            let _ = closed_tx.send(Some(reason));
        });

        Link { inner }
    }

    /// Why the link closed, once it has.
    pub fn close_reason(&self) -> Option<String> {
        self.inner.closed.borrow().clone()
    }

    /// Resolves when the link closes.
    pub async fn closed(&self) -> String {
        let mut rx = self.inner.closed.clone();
        loop {
            if let Some(reason) = rx.borrow().clone() {
                return reason;
            }
            if rx.changed().await.is_err() {
                return "dropped".into();
            }
        }
    }

    fn forget(&self, stream_id: i64) {
        self.inner
            .streams
            .lock()
            .expect("streams lock")
            .remove(&stream_id);
    }

    fn headers(&self, json: bool, accept_ndjson: bool) -> Vec<Header> {
        let mut headers = Vec::with_capacity(4);
        if json {
            headers.push(Header::new("Content-Type", "application/json"));
        }
        if accept_ndjson {
            headers.push(Header::new("Accept", "application/x-ndjson"));
        }
        headers.push(Header::new(
            "x-request-id",
            uuid::Uuid::new_v4().to_string(),
        ));
        headers.push(Header::new("x-app-id", self.inner.app_id.clone()));
        headers
    }

    fn open(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        accept_ndjson: bool,
    ) -> MuseResult<(i64, mpsc::Receiver<Inbound>)> {
        if let Some(reason) = self.close_reason() {
            return Err(MuseError::Closed(Some(reason)));
        }
        let body = match body {
            Some(value) => {
                serde_json::to_vec(value).map_err(|_| MuseError::Shape("request body"))?
            }
            None => Vec::new(),
        };
        let stream_id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel(STREAM_BUFFER);
        self.inner
            .streams
            .lock()
            .expect("streams lock")
            .insert(stream_id, tx);
        let headers = self.headers(!body.is_empty(), accept_ndjson);
        if body.len() > wire::MAX_PAYLOAD {
            self.forget(stream_id);
            return Err(MuseError::Shape("request too large"));
        }
        for payload in request_payloads(stream_id, method, path, &headers, &body) {
            if self.inner.out.send(payload).is_err() {
                self.forget(stream_id);
                return Err(MuseError::Closed(self.close_reason()));
            }
        }
        Ok((stream_id, rx))
    }

    /// Sends one request and buffers its whole response.
    pub async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> MuseResult<Response> {
        let (stream_id, mut rx) = self.open(method, path, body, false)?;
        let result = tokio::time::timeout(REQUEST_TIMEOUT, async {
            let mut status = 0;
            let mut out = Vec::new();
            loop {
                match rx.recv().await {
                    Some(Inbound::Response {
                        status: s,
                        body,
                        end,
                    }) => {
                        status = s;
                        if out.len() + body.len() > MAX_RESPONSE_BYTES {
                            return Err(too_large());
                        }
                        out.extend(body);
                        if end {
                            return Ok(Response { status, body: out });
                        }
                    }
                    Some(Inbound::Body { data, end }) => {
                        if out.len() + data.len() > MAX_RESPONSE_BYTES {
                            return Err(too_large());
                        }
                        out.extend(data);
                        if end {
                            return Ok(Response { status, body: out });
                        }
                    }
                    Some(Inbound::Reset { code, .. }) => {
                        return Err(MuseError::Reset {
                            endpoint: "request",
                            code,
                        });
                    }
                    None => return Err(MuseError::Closed(self.close_reason())),
                }
            }
        })
        .await;
        if matches!(result, Ok(Err(MuseError::Http { status: 413, .. }))) {
            // Stop the rest of a body we won't keep.
            let _ = self.inner.out.send(wire::reset_envelope(
                Service::Daemon,
                stream_id,
                wire::RESET_CANCELLED,
                "response too large",
            ));
        }
        self.forget(stream_id);
        match result {
            Ok(result) => result,
            Err(_) => {
                let _ = self.inner.out.send(wire::reset_envelope(
                    Service::Daemon,
                    stream_id,
                    wire::RESET_CANCELLED,
                    "timeout",
                ));
                Err(MuseError::Timeout("request"))
            }
        }
    }

    /// Opens a streaming response (for example `/chat/subscribe`) and waits
    /// for its head.
    pub async fn stream(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> MuseResult<LinkStream> {
        let (stream_id, mut rx) = self.open(method, path, body, true)?;
        let head = tokio::time::timeout(REQUEST_TIMEOUT, rx.recv()).await;
        let (status, first, ended) = match head {
            Ok(Some(Inbound::Response { status, body, end })) => (status, body, end),
            Ok(Some(Inbound::Body { data, end })) => (200, data, end),
            Ok(Some(Inbound::Reset { code, .. })) => {
                self.forget(stream_id);
                return Err(MuseError::Reset {
                    endpoint: "stream",
                    code,
                });
            }
            Ok(None) => return Err(MuseError::Closed(self.close_reason())),
            Err(_) => {
                self.forget(stream_id);
                let _ = self.inner.out.send(wire::reset_envelope(
                    Service::Daemon,
                    stream_id,
                    wire::RESET_CANCELLED,
                    "timeout",
                ));
                return Err(MuseError::Timeout("stream"));
            }
        };
        Ok(LinkStream {
            status,
            first: Some(first),
            rx,
            ended,
            stream_id,
            link: self.clone(),
        })
    }
}

/// The envelopes for one request: the head with its body when the body is
/// small, else an open head followed by the body in parts, the last one
/// ending it.
fn request_payloads(
    stream_id: i64,
    method: &str,
    path: &str,
    headers: &[Header],
    body: &[u8],
) -> Vec<Vec<u8>> {
    if body.len() <= MAX_INLINE_BODY {
        return vec![wire::request_envelope(
            Service::Daemon,
            stream_id,
            method,
            path,
            headers,
            body,
            true,
        )];
    }
    let mut payloads = vec![wire::request_envelope(
        Service::Daemon,
        stream_id,
        method,
        path,
        headers,
        &[],
        false,
    )];
    let parts = body.chunks(BODY_PART);
    let last = parts.len() - 1;
    for (index, part) in parts.enumerate() {
        payloads.push(wire::body_envelope(
            Service::Daemon,
            stream_id,
            part,
            index == last,
        ));
    }
    payloads
}

async fn writer(
    mut sink: futures_util::stream::SplitSink<Ws, Message>,
    mut out_rx: mpsc::UnboundedReceiver<Vec<u8>>,
    noise: Arc<Mutex<snow::TransportState>>,
    closed_tx: Arc<watch::Sender<Option<String>>>,
    last_heard: Arc<Mutex<Heard>>,
) {
    let mut closed = closed_tx.subscribe();
    let mut ping = tokio::time::interval(PING_INTERVAL);
    ping.tick().await;
    let mut buf = vec![0u8; MAX_NOISE_MESSAGE];
    loop {
        tokio::select! {
            payload = out_rx.recv() => {
                let Some(payload) = payload else { break };
                let chunk_id = uuid::Uuid::new_v4().as_u64_pair().0 as i64;
                let Ok(frames) = wire::chunk(&payload, chunk_id) else {
                    // `Link::open` rejects these first; resets and pings are small.
                    log::warn!("muse: dropping an oversized frame ({} bytes)", payload.len());
                    continue;
                };
                for frame in frames {
                    let ciphertext = {
                        let mut noise = noise.lock().expect("noise lock");
                        match noise.write_message(&frame, &mut buf) {
                            Ok(n) => buf[..n].to_vec(),
                            Err(_) => {
                                let _ = closed_tx.send(Some("encrypt failed".into()));
                                return;
                            }
                        }
                    };
                    if sink.send(Message::Binary(ciphertext.into())).await.is_err() {
                        let _ = closed_tx.send(Some("send failed".into()));
                        return;
                    }
                }
            }
            _ = ping.tick() => {
                let quiet = last_heard.lock().expect("last heard lock").quiet();
                if quiet >= QUIET_DEAD {
                    let _ = closed_tx.send(Some(format!(
                        "no answer from Muse for {}s",
                        quiet.as_secs()
                    )));
                    break;
                }
                if sink.send(Message::Ping(Vec::new().into())).await.is_err() {
                    let _ = closed_tx.send(Some("ping failed".into()));
                    return;
                }
            }
            _ = closed.changed() => {
                if closed.borrow().is_some() { break; }
            }
        }
    }
    let _ = sink.close().await;
}

fn too_large() -> MuseError {
    MuseError::Http {
        status: 413,
        endpoint: "response larger than 32 MiB",
    }
}

fn noise_url(creds: &Credentials) -> MuseResult<url::Url> {
    let mut url = url::Url::parse(&format!("wss://{}/v1/noise", creds.host))
        .map_err(|_| MuseError::Connect("bad gateway host".into()))?;
    // The token rides in the query string: never send it anywhere but a
    // Muse gateway, whatever the credentials file or the page said.
    let exact = url.host_str() == Some(creds.host.as_str())
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.path() == "/v1/noise";
    if !exact || !is_muse_gateway(&creds.host) {
        return Err(MuseError::Connect("unexpected Muse gateway host".into()));
    }
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("vm_id", &creds.vm_id);
        q.append_pair("auth_token", &creds.auth_token);
        q.append_pair("app_id", &creds.app_id);
        if let Some(version) = &creds.app_version {
            q.append_pair("app_version", version);
        }
        if let Some(notary) = &creds.notary_token {
            q.append_pair("notary_token", notary);
        }
        q.append_pair("request_id", &uuid::Uuid::new_v4().to_string());
    }
    Ok(url)
}

async fn open_socket(url: &url::Url, host: &str, options: &LinkOptions) -> MuseResult<Ws> {
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|_| MuseError::Connect("bad request".into()))?;
    request.headers_mut().insert(
        "User-Agent",
        tungstenite::http::HeaderValue::from_static(concat!(
            "InlineMuseBridge/",
            env!("CARGO_PKG_VERSION")
        )),
    );
    let tcp = match &options.socks5 {
        Some(proxy) => socks5_connect(proxy, host, 443).await?,
        None => TcpStream::connect((host, 443))
            .await
            .map_err(|e| MuseError::Connect(short(&e.to_string())))?,
    };
    let _ = tcp.set_nodelay(true);
    match tokio_tungstenite::client_async_tls_with_config(request, tcp, None, None).await {
        Ok((ws, _)) => Ok(ws),
        Err(tungstenite::Error::Http(response)) => {
            Err(MuseError::Upgrade(response.status().as_u16()))
        }
        Err(error) => Err(MuseError::Connect(short(&error.to_string()))),
    }
}

async fn handshake(ws: &mut Ws) -> MuseResult<snow::TransportState> {
    let params = NOISE_PARAMS
        .parse()
        .map_err(|_| MuseError::Noise("params".into()))?;
    // XX sends a static key in message 3; a fresh one per connection, as the
    // reference client does (the gateway authenticates the bearer, not it).
    let builder = snow::Builder::new(params);
    let keypair = builder
        .generate_keypair()
        .map_err(|e| MuseError::Noise(e.to_string()))?;
    let mut hs = builder
        .local_private_key(&keypair.private)
        .map_err(|e| MuseError::Noise(e.to_string()))?
        .build_initiator()
        .map_err(|e| MuseError::Noise(e.to_string()))?;
    let mut buf = vec![0u8; MAX_NOISE_MESSAGE];
    let n = hs
        .write_message(&[], &mut buf)
        .map_err(|e| MuseError::Noise(e.to_string()))?;
    ws.send(Message::Binary(buf[..n].to_vec().into()))
        .await
        .map_err(|e| MuseError::Connect(short(&e.to_string())))?;
    let msg2 = loop {
        match ws.next().await {
            Some(Ok(Message::Binary(data))) => break data,
            Some(Ok(Message::Close(_))) | None => {
                return Err(MuseError::Closed(Some("during handshake".into())));
            }
            Some(Ok(_)) => continue,
            Some(Err(e)) => return Err(MuseError::Connect(short(&e.to_string()))),
        }
    };
    let mut payload = vec![0u8; MAX_NOISE_MESSAGE];
    hs.read_message(&msg2, &mut payload)
        .map_err(|e| MuseError::Noise(format!("message 2: {e}")))?;
    let n = hs
        .write_message(&[], &mut buf)
        .map_err(|e| MuseError::Noise(e.to_string()))?;
    ws.send(Message::Binary(buf[..n].to_vec().into()))
        .await
        .map_err(|e| MuseError::Connect(short(&e.to_string())))?;
    hs.into_transport_mode()
        .map_err(|e| MuseError::Noise(e.to_string()))
}

/// Minimal SOCKS5 CONNECT with remote DNS (RFC 1928, no auth).
pub(crate) async fn socks5_connect(proxy: &str, host: &str, port: u16) -> MuseResult<TcpStream> {
    let err = |what: &str| MuseError::Connect(format!("proxy: {what}"));
    let mut s = TcpStream::connect(proxy)
        .await
        .map_err(|_| err("unreachable"))?;
    s.write_all(&[5, 1, 0]).await.map_err(|_| err("write"))?;
    let mut reply = [0u8; 2];
    s.read_exact(&mut reply).await.map_err(|_| err("read"))?;
    if reply != [5, 0] {
        return Err(err("no-auth method refused"));
    }
    let host = host.as_bytes();
    if host.len() > 255 {
        return Err(err("host too long"));
    }
    let mut req = vec![5, 1, 0, 3, host.len() as u8];
    req.extend_from_slice(host);
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await.map_err(|_| err("write"))?;
    let mut head = [0u8; 4];
    s.read_exact(&mut head).await.map_err(|_| err("read"))?;
    if head[1] != 0 {
        return Err(err(&format!("connect refused ({})", head[1])));
    }
    let skip = match head[3] {
        1 => 4,
        4 => 16,
        3 => {
            let mut len = [0u8; 1];
            s.read_exact(&mut len).await.map_err(|_| err("read"))?;
            len[0] as usize
        }
        _ => return Err(err("bad address type")),
    };
    let mut rest = vec![0u8; skip + 2];
    s.read_exact(&mut rest).await.map_err(|_| err("read"))?;
    Ok(s)
}

/// Keeps error text short and free of URLs (which carry tokens).
fn short(text: &str) -> String {
    let cut = text.split("wss://").next().unwrap_or(text);
    cut.chars().take(160).collect()
}

#[allow(dead_code)]
fn _assert_send() {
    fn is_send<T: Send>() {}
    is_send::<Link>();
    is_send::<LinkStream>();
    let _ = oneshot::channel::<()>;
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_large_body_follows_its_head_in_parts() {
        use super::{BODY_PART, MAX_INLINE_BODY, request_payloads};
        use crate::wire::{self, Service};
        // Small: one envelope, body inline, ended.
        let small = request_payloads(3, "POST", "/chat/stream", &[], b"{}");
        assert_eq!(
            small,
            vec![wire::request_envelope(
                Service::Daemon,
                3,
                "POST",
                "/chat/stream",
                &[],
                b"{}",
                true
            )]
        );
        // Large: an open head, then 16 KiB parts, only the last one ending.
        let body = vec![b'x'; MAX_INLINE_BODY + BODY_PART + 7];
        let large = request_payloads(4, "POST", "/chat/stream", &[], &body);
        assert_eq!(large.len(), 1 + 6);
        assert_eq!(
            large[0],
            wire::request_envelope(Service::Daemon, 4, "POST", "/chat/stream", &[], &[], false)
        );
        assert_eq!(
            large[1],
            wire::body_envelope(Service::Daemon, 4, &body[..BODY_PART], false)
        );
        assert_eq!(
            large[6],
            wire::body_envelope(Service::Daemon, 4, &body[5 * BODY_PART..], true)
        );
    }

    #[test]
    fn a_sleep_counts_as_quiet_time() {
        use super::{Heard, QUIET_DEAD};
        use std::time::{Duration, Instant, SystemTime};
        // Heard just now on the monotonic clock, ten minutes ago on the wall
        // clock: what a Mac sees right after waking from a ten-minute sleep.
        let slept = Heard {
            at: Instant::now(),
            wall: SystemTime::now() - Duration::from_secs(600),
        };
        assert!(slept.quiet() >= QUIET_DEAD);
        // A wall clock set backwards doesn't make a live link look dead.
        let set_back = Heard {
            at: Instant::now(),
            wall: SystemTime::now() + Duration::from_secs(600),
        };
        assert!(set_back.quiet() < QUIET_DEAD);
    }

    use super::*;

    #[test]
    fn url_carries_auth_in_query() {
        let creds = Credentials {
            vm_id: "vm-1".into(),
            auth_token: "muse-secret-edge-abc".into(),
            notary_token: Some("n".into()),
            app_id: "hatch-web".into(),
            app_version: Some("2".into()),
            host: DEFAULT_HOST.into(),
            fetched_at: 0,
        };
        let url = noise_url(&creds).unwrap();
        let q: HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(url.path(), "/v1/noise");
        assert_eq!(q["vm_id"], "vm-1");
        assert_eq!(q["auth_token"], "muse-secret-edge-abc");
        assert_eq!(q["app_version"], "2");
        assert_eq!(q["notary_token"], "n");
        assert!(q.contains_key("request_id"));
        assert!(!format!("{creds:?}").contains("secret"));
    }

    #[test]
    fn noise_pattern_completes_with_enabled_features() {
        let params: snow::params::NoiseParams = NOISE_PARAMS.parse().unwrap();
        let initiator_key = snow::Builder::new(params.clone())
            .generate_keypair()
            .unwrap();
        let responder_key = snow::Builder::new(params.clone())
            .generate_keypair()
            .unwrap();
        let mut initiator = snow::Builder::new(params.clone())
            .local_private_key(&initiator_key.private)
            .unwrap()
            .build_initiator()
            .unwrap();
        let mut responder = snow::Builder::new(params)
            .local_private_key(&responder_key.private)
            .unwrap()
            .build_responder()
            .unwrap();
        let (mut a, mut b) = ([0u8; 1024], [0u8; 1024]);
        let n = initiator.write_message(&[], &mut a).unwrap();
        responder.read_message(&a[..n], &mut b).unwrap();
        let n = responder.write_message(&[], &mut a).unwrap();
        initiator.read_message(&a[..n], &mut b).unwrap();
        let n = initiator.write_message(&[], &mut a).unwrap();
        responder.read_message(&a[..n], &mut b).unwrap();
        let mut initiator = initiator.into_transport_mode().unwrap();
        let mut responder = responder.into_transport_mode().unwrap();
        let n = initiator.write_message(b"ping", &mut a).unwrap();
        let m = responder.read_message(&a[..n], &mut b).unwrap();
        assert_eq!(&b[..m], b"ping");
    }

    #[test]
    fn token_only_goes_to_muse_gateways() {
        assert!(is_muse_gateway("hatch.metaaivm.com"));
        assert!(is_muse_gateway("HATCH.metaaivm.com"));
        assert!(!is_muse_gateway("metaaivm.com.evil.test"));
        assert!(!is_muse_gateway("evilmetaaivm.com"));
        assert!(!is_muse_gateway(".metaaivm.com"));
        let mut creds = Credentials {
            vm_id: "vm-1".into(),
            auth_token: "t".into(),
            notary_token: None,
            app_id: "hatch-web".into(),
            app_version: None,
            host: DEFAULT_HOST.into(),
            fetched_at: 0,
        };
        assert!(noise_url(&creds).is_ok());
        for host in [
            "evil.test",
            "evil.test/x.metaaivm.com",
            "user@hatch.metaaivm.com",
            "evil.test#.metaaivm.com",
            "hatch.metaaivm.com:8443",
        ] {
            creds.host = host.into();
            assert!(noise_url(&creds).is_err(), "{host}");
        }
    }

    #[test]
    fn short_strips_urls() {
        assert_eq!(short("failed wss://x?auth_token=s"), "failed ");
    }
}

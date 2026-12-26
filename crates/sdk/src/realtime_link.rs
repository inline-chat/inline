//! One open connection, for a host that makes its own decisions.
//!
//! A [`RealtimeLink`] carries calls and pushed updates over one socket,
//! whichever protocol the socket speaks. It has no policy: it never pings,
//! gives up, retries or reconnects by itself. It reports what it hears and
//! does what [`LinkHandle`] says.
//!
//! Every call handed to [`LinkHandle::send`] comes back once, as
//! [`LinkEvent::Answered`], [`LinkEvent::Refused`] or [`LinkEvent::Released`],
//! unless [`LinkHandle::forget`] took it back. When the link ends it says
//! [`LinkEvent::Closed`], releases what it still had, and falls silent.
//!
//! Reading never waits for writing: a socket that takes no more bytes still
//! delivers answers, and the host still hears that nothing arrives.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use inline_protocol::proto;
use inline_protocol::secure::{
    InlineApplicationObject, decode_inline_application_object, decode_rpc_error_code,
};
use inline_session::{CloseReason, Event, Input, Output, RequestId, Session};
use prost::Message as _;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;

use crate::realtime::MessageIds;
use crate::realtime_v3::{HostClock, close_reason_is_revocation, record_server_time};
use crate::socket::Meter;

/// How long a link that was asked to close may take to send its last
/// acknowledgements.
const FAREWELL: Duration = Duration::from_secs(2);
/// How often a message that takes long to leave shows its progress.
const PROGRESS: Duration = Duration::from_secs(1);
/// WebSocket close code for an authorization the server does not accept.
const UNAUTHORIZED_CLOSE_CODE: u16 = 4401;

/// The server's answer to a call.
pub type LinkAnswer = Result<proto::RpcResult, proto::RpcError>;

/// Something the host must hear about.
#[derive(Debug)]
pub enum LinkEvent {
    /// Valid data arrived, whatever it was: the link is alive.
    Heard,
    /// A large message is still leaving on a slow line: the server cannot have
    /// answered yet, nor seen a ping sent after it.
    Progress,
    /// A ping was answered.
    Pong,
    /// The server has this call; its answer comes later.
    Acked(u64),
    /// The server answered this call.
    Answered(u64, Box<LinkAnswer>),
    /// The server refused this call before running it.
    Refused(u64),
    /// This call ends without an answer: the link closed, or the server lost
    /// the answer.
    Released {
        /// The call.
        call: u64,
        /// Whether any of its bytes may have left, so it may have run.
        transmitted: bool,
    },
    /// The server pushed updates.
    Updates(Vec<proto::Update>),
    /// The server pushed a Grid event.
    Grid(Box<proto::GridEvent>),
    /// The server pushed a bot event.
    Bot(Box<proto::BotEvent>),
    /// The link is over. Only [`LinkEvent::Released`] follows.
    Closed(LinkEnd),
}

impl LinkEvent {
    /// The call this ends.
    fn ends(&self) -> Option<u64> {
        match self {
            Self::Answered(call, _) | Self::Refused(call) | Self::Released { call, .. } => {
                Some(*call)
            }
            _ => None,
        }
    }
}

/// Why a link ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkEnd {
    /// The host asked for it.
    Requested,
    /// The socket failed, or the server spoke nonsense.
    Error,
    /// The server closed with this WebSocket code.
    Server(u16),
    /// The server does not know the temporary key any more. The account is
    /// fine: a new key is all it takes.
    KeyLost,
    /// The temporary key is due for replacement and nothing is in flight.
    KeyAged,
    /// The server confirmed that the account's session was revoked.
    Revoked,
}

enum Command {
    Send(u64, Box<proto::RpcCall>),
    Forget(u64),
    Ping,
    Close,
}

/// Tells a link what to do. Never waits. Once the link is over nothing
/// happens; dropping every handle closes it.
#[derive(Clone, Debug)]
pub struct LinkHandle(mpsc::UnboundedSender<Command>);

impl std::fmt::Debug for Command {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Send(..) => "Send",
            Self::Forget(_) => "Forget",
            Self::Ping => "Ping",
            Self::Close => "Close",
        })
    }
}

impl LinkHandle {
    /// Sends a call under a number of the host's choosing, unique on this
    /// link. Returns whether the link took it; if not, it ended.
    pub fn send(&self, call: u64, request: proto::RpcCall) -> bool {
        self.0.send(Command::Send(call, Box::new(request))).is_ok()
    }

    /// Nobody waits for this call any more: it ends silently.
    pub fn forget(&self, call: u64) {
        let _ = self.0.send(Command::Forget(call));
    }

    /// Pings the server.
    pub fn ping(&self) {
        let _ = self.0.send(Command::Ping);
    }

    /// Closes the link.
    pub fn close(&self) {
        let _ = self.0.send(Command::Close);
    }
}

/// An open connection. See the module docs.
#[derive(Debug)]
pub struct RealtimeLink {
    handle: LinkHandle,
    events: mpsc::UnboundedReceiver<LinkEvent>,
}

impl RealtimeLink {
    /// Takes over an authenticated socket.
    pub(crate) fn start<S>(socket: WebSocketStream<S>, meter: Meter, protocol: Protocol) -> Self
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        let (command_tx, command_rx) = mpsc::unbounded_channel();
        let (event_tx, event_rx) = mpsc::unbounded_channel();
        tokio::spawn(run(socket, meter, protocol, command_rx, event_tx));
        Self {
            handle: LinkHandle(command_tx),
            events: event_rx,
        }
    }

    /// Who to tell what to do.
    pub fn handle(&self) -> LinkHandle {
        self.handle.clone()
    }

    /// The next event, or `None` once the link is over and everything was
    /// said. Dropping the link closes it.
    pub async fn next(&mut self) -> Option<LinkEvent> {
        self.events.recv().await
    }
}

/// The other side of a [`RealtimeLink`] without a socket, for tests of hosts.
#[doc(hidden)]
#[derive(Debug)]
pub struct LinkPeer {
    commands: mpsc::UnboundedReceiver<Command>,
    /// What the link says. Say [`LinkEvent::Closed`], then release open calls,
    /// then drop it.
    pub events: mpsc::UnboundedSender<LinkEvent>,
}

/// What a host asked a [`LinkPeer`] to do.
#[doc(hidden)]
#[derive(Debug)]
pub enum LinkRequest {
    Send(u64, Box<proto::RpcCall>),
    Forget(u64),
    Ping,
    Close,
}

impl LinkPeer {
    /// A link and the test's side of it.
    pub fn pair() -> (RealtimeLink, Self) {
        let (command_tx, commands) = mpsc::unbounded_channel();
        let (event_tx, events) = mpsc::unbounded_channel();
        (
            RealtimeLink {
                handle: LinkHandle(command_tx),
                events,
            },
            Self {
                commands,
                events: event_tx,
            },
        )
    }

    /// The next request, or `None` once the host dropped the link.
    pub async fn next(&mut self) -> Option<LinkRequest> {
        Some(match self.commands.recv().await? {
            Command::Send(call, request) => LinkRequest::Send(call, request),
            Command::Forget(call) => LinkRequest::Forget(call),
            Command::Ping => LinkRequest::Ping,
            Command::Close => LinkRequest::Close,
        })
    }
}

// ---- the task -------------------------------------------------------------

struct Frame {
    index: u64,
    /// Whether it carries a call.
    carries: bool,
    bytes: Vec<u8>,
}

/// Decides once, for each frame, whether its bytes may leave or its calls are
/// released as never sent.
#[derive(Default)]
struct Gate {
    started: u64,
    closed: bool,
}

async fn run<S>(
    socket: WebSocketStream<S>,
    meter: Meter,
    mut protocol: Protocol,
    mut commands: mpsc::UnboundedReceiver<Command>,
    events: mpsc::UnboundedSender<LinkEvent>,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (sink, mut stream) = socket.split();
    let gate = Arc::new(Mutex::new(Gate::default()));
    let (frames, frame_rx) = mpsc::unbounded_channel();
    let mut writer = tokio::spawn(write_frames(
        sink,
        frame_rx,
        gate.clone(),
        meter,
        events.downgrade(),
    ));
    // Every call not ended yet, with the first frame that carried it.
    let mut open = BTreeMap::<u64, Option<u64>>::new();
    let mut last_frame = 0;

    let end = loop {
        while let Some(step) = protocol.poll() {
            match step {
                Step::Frame { bytes, calls } => {
                    last_frame += 1;
                    for call in &calls {
                        if let Some(first) = open.get_mut(call) {
                            first.get_or_insert(last_frame);
                        }
                    }
                    let _ = frames.send(Frame {
                        index: last_frame,
                        carries: !calls.is_empty(),
                        bytes,
                    });
                }
                Step::Event(event) => {
                    if let Some(call) = event.ends() {
                        open.remove(&call);
                    }
                    let _ = events.send(event);
                }
            }
        }
        if let Some(end) = protocol.end() {
            break end;
        }
        if protocol.key_aged() && open.is_empty() {
            break LinkEnd::KeyAged;
        }
        let deadline = protocol.deadline();
        tokio::select! {
            message = stream.next() => match message {
                Some(Ok(WsMessage::Binary(bytes))) => protocol.receive(&bytes),
                Some(Ok(WsMessage::Close(frame))) => {
                    break frame.map_or(LinkEnd::Error, |frame| {
                        protocol.server_closed(frame.code.into(), frame.reason.as_ref())
                    });
                }
                Some(Ok(_)) => {}
                Some(Err(error)) => {
                    log::debug!(target: "inline_sdk::realtime", "realtime link failed: {error}");
                    break LinkEnd::Error;
                }
                None => break LinkEnd::Error,
            },
            command = commands.recv() => match command {
                Some(Command::Send(call, request)) => {
                    open.insert(call, None);
                    protocol.send(call, *request);
                }
                Some(Command::Forget(call)) => {
                    open.remove(&call);
                    protocol.forget(call);
                }
                Some(Command::Ping) => protocol.ping(),
                Some(Command::Close) | None => break LinkEnd::Requested,
            },
            _ = events.closed() => break LinkEnd::Requested,
            _ = &mut writer => break LinkEnd::Error,
            _ = async {
                match deadline {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            } => protocol.timeout(),
        }
    };

    // Calls the host handed over while the link was ending. From here on
    // `LinkHandle::send` says no.
    commands.close();
    while let Ok(command) = commands.try_recv() {
        match command {
            Command::Send(call, _) => {
                open.insert(call, None);
            }
            Command::Forget(call) => {
                open.remove(&call);
            }
            Command::Ping | Command::Close => {}
        }
    }
    let started = {
        let mut gate = gate.lock().unwrap_or_else(PoisonError::into_inner);
        gate.closed = true;
        gate.started
    };
    let _ = events.send(LinkEvent::Closed(end));
    for (call, first) in open {
        let transmitted = first.is_some_and(|first| first <= started);
        let _ = events.send(LinkEvent::Released { call, transmitted });
    }
    drop(events);

    if matches!(end, LinkEnd::Requested | LinkEnd::KeyAged) && !writer.is_finished() {
        // Best effort: the server sends results again that were not
        // acknowledged.
        for bytes in protocol.farewell() {
            last_frame += 1;
            let _ = frames.send(Frame {
                index: last_frame,
                carries: false,
                bytes,
            });
        }
        drop(frames);
        let _ = tokio::time::timeout(FAREWELL, &mut writer).await;
    }
    writer.abort();
}

async fn write_frames<S>(
    mut sink: SplitSink<WebSocketStream<S>, WsMessage>,
    mut frames: mpsc::UnboundedReceiver<Frame>,
    gate: Arc<Mutex<Gate>>,
    meter: Meter,
    events: mpsc::WeakUnboundedSender<LinkEvent>,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let progress = || {
        let gate = gate.lock().unwrap_or_else(PoisonError::into_inner);
        if !gate.closed
            && let Some(events) = events.upgrade()
        {
            let _ = events.send(LinkEvent::Progress);
        }
    };
    while let Some(frame) = frames.recv().await {
        {
            let mut gate = gate.lock().unwrap_or_else(PoisonError::into_inner);
            if gate.closed && frame.carries {
                continue;
            }
            gate.started = frame.index;
        }
        let mut write = sink.send(WsMessage::Binary(frame.bytes.into()));
        let mut written = meter.written();
        let mut is_slow = false;
        let result = loop {
            tokio::select! {
                result = &mut write => break result,
                () = tokio::time::sleep(PROGRESS) => {
                    is_slow = true;
                    let now = meter.written();
                    if now != written {
                        written = now;
                        progress();
                    }
                }
            }
        };
        if let Err(error) = result {
            log::debug!(target: "inline_sdk::realtime", "realtime link write failed: {error}");
            return;
        }
        if is_slow {
            progress();
        }
    }
    let _ = sink.close().await;
}

// ---- the protocols --------------------------------------------------------

/// What a protocol wants done.
enum Step {
    Frame { bytes: Vec<u8>, calls: Vec<u64> },
    Event(LinkEvent),
}

/// What the socket speaks: bytes to events and back, without waiting.
pub(crate) enum Protocol {
    V2(Box<V2>),
    V3(Box<V3>),
}

impl Protocol {
    fn poll(&mut self) -> Option<Step> {
        match self {
            Self::V2(v2) => v2.steps.pop_front(),
            Self::V3(v3) => v3.poll(),
        }
    }

    fn receive(&mut self, bytes: &[u8]) {
        match self {
            Self::V2(v2) => v2.receive(bytes),
            Self::V3(v3) => v3.receive(bytes),
        }
    }

    fn send(&mut self, call: u64, request: proto::RpcCall) {
        match self {
            Self::V2(v2) => v2.send(call, request),
            Self::V3(v3) => v3.send(call, request),
        }
    }

    fn forget(&mut self, call: u64) {
        match self {
            Self::V2(v2) => v2.forget(call),
            Self::V3(v3) => v3.forget(call),
        }
    }

    fn ping(&mut self) {
        match self {
            Self::V2(v2) => v2.ping(),
            Self::V3(v3) => v3.session.ping(v3.clock.now()),
        }
    }

    fn timeout(&mut self) {
        if let Self::V3(v3) = self {
            v3.session.handle_input(Input::Timeout(v3.clock.now()));
        }
    }

    fn deadline(&self) -> Option<tokio::time::Instant> {
        match self {
            Self::V2(_) => None,
            Self::V3(v3) => v3.deadline,
        }
    }

    fn end(&self) -> Option<LinkEnd> {
        match self {
            Self::V2(v2) => v2.end,
            Self::V3(v3) => v3.session.is_closed().then_some(LinkEnd::Error),
        }
    }

    fn server_closed(&self, code: u16, reason: &str) -> LinkEnd {
        match self {
            Self::V3(_) if code == UNAUTHORIZED_CLOSE_CODE => {
                if close_reason_is_revocation(reason) {
                    LinkEnd::Revoked
                } else {
                    LinkEnd::KeyLost
                }
            }
            _ => LinkEnd::Server(code),
        }
    }

    fn key_aged(&self) -> bool {
        matches!(self, Self::V3(v3) if v3.key_aged)
    }

    fn farewell(&mut self) -> Vec<Vec<u8>> {
        match self {
            Self::V2(_) => Vec::new(),
            Self::V3(v3) => v3.farewell(),
        }
    }
}

/// Protobuf messages over a plain WebSocket.
///
/// The server does not acknowledge requests. A ping sent right behind them
/// stands in: its pong says the server has read them.
pub(crate) struct V2 {
    ids: MessageIds,
    /// Whether the host wants to know what the server has read.
    acknowledges: bool,
    calls: HashMap<u64, u64>,
    messages: HashMap<u64, u64>,
    unprobed: Vec<u64>,
    probe: Option<(u64, Vec<u64>)>,
    pings: HashSet<u64>,
    end: Option<LinkEnd>,
    steps: VecDeque<Step>,
}

impl V2 {
    pub(crate) fn new(ids: MessageIds, acknowledges: bool) -> Self {
        Self {
            ids,
            acknowledges,
            calls: HashMap::new(),
            messages: HashMap::new(),
            unprobed: Vec::new(),
            probe: None,
            pings: HashSet::new(),
            end: None,
            steps: VecDeque::new(),
        }
    }

    fn send(&mut self, call: u64, request: proto::RpcCall) {
        let message = self.message(proto::client_message::Body::RpcCall(request), vec![call]);
        self.calls.insert(message, call);
        self.messages.insert(call, message);
        if self.acknowledges {
            self.unprobed.push(call);
            self.probe();
        }
    }

    fn forget(&mut self, call: u64) {
        if let Some(message) = self.messages.remove(&call) {
            self.calls.remove(&message);
        }
    }

    fn ping(&mut self) {
        let nonce = self.ids.next_id();
        self.pings.insert(nonce);
        self.message(
            proto::client_message::Body::Ping(proto::Ping { nonce }),
            Vec::new(),
        );
    }

    fn probe(&mut self) {
        if self.probe.is_some() || self.unprobed.is_empty() {
            return;
        }
        let nonce = self.ids.next_id();
        self.probe = Some((nonce, std::mem::take(&mut self.unprobed)));
        self.message(
            proto::client_message::Body::Ping(proto::Ping { nonce }),
            Vec::new(),
        );
    }

    fn message(&mut self, body: proto::client_message::Body, calls: Vec<u64>) -> u64 {
        let message = self.ids.wrap(body);
        self.steps.push_back(Step::Frame {
            bytes: message.encode_to_vec(),
            calls,
        });
        message.id
    }

    fn event(&mut self, event: LinkEvent) {
        self.steps.push_back(Step::Event(event));
    }

    fn take(&mut self, message: u64) -> Option<u64> {
        let call = self.calls.remove(&message)?;
        self.messages.remove(&call);
        Some(call)
    }

    fn receive(&mut self, bytes: &[u8]) {
        use proto::server_protocol_message::Body;
        let Ok(message) = proto::ServerProtocolMessage::decode(bytes) else {
            self.end = Some(LinkEnd::Error);
            return;
        };
        self.event(LinkEvent::Heard);
        match message.body {
            Some(Body::RpcResult(result)) => {
                if let Some(call) = self.take(result.req_msg_id) {
                    self.event(LinkEvent::Answered(call, Box::new(Ok(result))));
                }
            }
            Some(Body::RpcError(error)) => {
                if let Some(call) = self.take(error.req_msg_id) {
                    self.event(LinkEvent::Answered(call, Box::new(Err(error))));
                }
            }
            Some(Body::Ack(ack)) => {
                if let Some(call) = self.calls.get(&ack.msg_id) {
                    self.event(LinkEvent::Acked(*call));
                }
            }
            Some(Body::Pong(pong)) => self.pong(pong.nonce),
            Some(Body::Message(pushed)) => {
                self.message(
                    proto::client_message::Body::Ack(proto::Ack { msg_id: message.id }),
                    Vec::new(),
                );
                if let Some(event) = pushed_event(pushed) {
                    self.event(event);
                }
            }
            Some(Body::ConnectionError(error)) => {
                use proto::connection_error::Reason;
                self.end = Some(match error.reason() {
                    Reason::InvalidAuth | Reason::SessionRevoked => LinkEnd::Revoked,
                    // Not knowing a token is no proof that it was revoked.
                    _ => LinkEnd::Error,
                });
            }
            Some(Body::ConnectionOpen(_)) | None => {}
        }
    }

    fn pong(&mut self, nonce: u64) {
        if self.pings.remove(&nonce) {
            return self.event(LinkEvent::Pong);
        }
        if let Some((_, calls)) = self.probe.take_if(|(probe, _)| *probe == nonce) {
            for call in calls {
                if self.messages.contains_key(&call) {
                    self.event(LinkEvent::Acked(call));
                }
            }
            self.probe();
        }
    }
}

/// Inline Protocol V3 records.
pub(crate) struct V3 {
    session: Session,
    clock: HostClock,
    calls: HashMap<RequestId, u64>,
    requests: HashMap<u64, RequestId>,
    events: VecDeque<LinkEvent>,
    deadline: Option<tokio::time::Instant>,
    key_aged: bool,
}

impl V3 {
    pub(crate) fn new(
        session: Session,
        clock: HostClock,
        updates: impl IntoIterator<Item = Vec<u8>>,
    ) -> Self {
        let key_aged = session.temporary_key_rotation_due(clock.now());
        let mut v3 = Self {
            session,
            clock,
            calls: HashMap::new(),
            requests: HashMap::new(),
            events: VecDeque::new(),
            deadline: None,
            key_aged,
        };
        for payload in updates {
            v3.pushed(&payload);
        }
        v3
    }

    fn poll(&mut self) -> Option<Step> {
        loop {
            if let Some(event) = self.events.pop_front() {
                return Some(Step::Event(event));
            }
            match self.session.poll_output() {
                Output::Transmit(transmit) => {
                    let calls = transmit
                        .carries
                        .iter()
                        .filter_map(|id| self.calls.get(id).copied())
                        .collect();
                    return Some(Step::Frame {
                        bytes: transmit.bytes,
                        calls,
                    });
                }
                Output::Event(event) => self.handle(event),
                Output::Timeout(deadline) => {
                    self.deadline = deadline.map(|at| self.clock.deadline(at));
                    return None;
                }
            }
        }
    }

    fn receive(&mut self, bytes: &[u8]) {
        self.session
            .handle_input(Input::Frame(self.clock.now(), bytes));
        if !self.session.is_closed() {
            self.events.push_back(LinkEvent::Heard);
            record_server_time(&self.session);
        }
    }

    fn send(&mut self, call: u64, request: proto::RpcCall) {
        let request = proto::RealtimeV3Request {
            body: Some(proto::realtime_v3_request::Body::Rpc(request)),
        };
        match self
            .session
            .invoke(&request.encode_to_vec(), self.clock.now())
        {
            Ok(id) => {
                self.calls.insert(id, call);
                self.requests.insert(call, id);
            }
            // It cannot be encoded: no other attempt will do better.
            Err(_) => self.events.push_back(LinkEvent::Answered(
                call,
                Box::new(Err(carrier_error(400, "the request could not be encoded"))),
            )),
        }
    }

    fn forget(&mut self, call: u64) {
        if let Some(id) = self.requests.remove(&call) {
            self.calls.remove(&id);
            self.session.cancel(id);
        }
    }

    fn take(&mut self, id: RequestId) -> Option<u64> {
        let call = self.calls.remove(&id)?;
        self.requests.remove(&call);
        Some(call)
    }

    fn handle(&mut self, event: Event) {
        match event {
            Event::Acked { id } => {
                if let Some(call) = self.calls.get(&id) {
                    self.events.push_back(LinkEvent::Acked(*call));
                }
            }
            Event::Result { id, body } => {
                let Ok(reply) = decode_reply(&body) else {
                    // An authenticated result that makes no sense: nothing on
                    // this link can be matched to its request any more. The
                    // call is released with the others.
                    return self.session.close(CloseReason::Protocol);
                };
                let Some(call) = self.take(id) else { return };
                self.events.push_back(match reply {
                    Reply::Answer(answer) => LinkEvent::Answered(call, answer),
                    Reply::Refused => LinkEvent::Refused(call),
                    Reply::Lost => LinkEvent::Released {
                        call,
                        transmitted: true,
                    },
                });
            }
            Event::Update(payload) => self.pushed(&payload),
            Event::Pong { .. } => self.events.push_back(LinkEvent::Pong),
            Event::RotationDue => self.key_aged = true,
            // The link ends right after these and releases what is open.
            Event::MalformedResult { .. } | Event::Released { .. } | Event::Closed(_) => {}
            Event::Established(_) => {}
        }
    }

    fn pushed(&mut self, payload: &[u8]) {
        match proto::RealtimeV3Update::decode(payload) {
            Ok(update) => self.events.extend(update.message.and_then(pushed_event)),
            Err(_) => self.session.close(CloseReason::Protocol),
        }
    }

    fn farewell(&mut self) -> Vec<Vec<u8>> {
        self.session.flush_acks(self.clock.now());
        self.session.close(CloseReason::Requested);
        let mut frames = Vec::new();
        loop {
            match self.session.poll_output() {
                Output::Transmit(transmit) => frames.push(transmit.bytes),
                Output::Event(_) => {}
                Output::Timeout(_) => return frames,
            }
        }
    }
}

enum Reply {
    Answer(Box<LinkAnswer>),
    Refused,
    Lost,
}

struct Undecodable;

fn decode_reply(body: &[u8]) -> Result<Reply, Undecodable> {
    use proto::realtime_v3_response::Body;
    match decode_rpc_error_code(body).map_err(|_| Undecodable)? {
        Some(503) => return Ok(Reply::Refused),
        Some(504) => return Ok(Reply::Lost),
        Some(code) => {
            return Ok(Reply::Answer(Box::new(Err(carrier_error(
                code,
                "Inline Protocol carrier error",
            )))));
        }
        None => {}
    }
    let Ok(InlineApplicationObject::Result(payload)) = decode_inline_application_object(body)
    else {
        return Err(Undecodable);
    };
    match proto::RealtimeV3Response::decode(payload.as_slice()).map(|response| response.body) {
        Ok(Some(Body::RpcResult(result))) => Ok(Reply::Answer(Box::new(Ok(result)))),
        Ok(Some(Body::RpcError(error))) => Ok(Reply::Answer(Box::new(Err(error)))),
        _ => Err(Undecodable),
    }
}

fn carrier_error(code: i32, message: &str) -> proto::RpcError {
    proto::RpcError {
        code,
        message: message.to_owned(),
        ..Default::default()
    }
}

fn pushed_event(message: proto::ServerMessage) -> Option<LinkEvent> {
    use proto::server_message::Payload;
    Some(match message.payload? {
        Payload::Update(update) => LinkEvent::Updates(update.updates),
        Payload::Grid(event) => LinkEvent::Grid(Box::new(event)),
        Payload::Bot(event) => LinkEvent::Bot(Box::new(event)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_protocol::secure::{encode_inline_result, encode_rpc_error};
    use inline_session::testing::{FakeServer, Request};
    use inline_session::{Authorization, OsRng, SessionConfig, Start};
    use tokio::io::DuplexStream;
    use tokio_tungstenite::tungstenite::protocol::Role;
    use tokio_tungstenite::tungstenite::protocol::frame::{CloseFrame, coding::CloseCode};

    use crate::socket::Metered;

    type Socket = WebSocketStream<DuplexStream>;

    /// Both ends of a socket that holds `buffer` unread bytes.
    async fn sockets(buffer: usize) -> (Socket, Socket) {
        let (client, server) = tokio::io::duplex(buffer);
        (
            WebSocketStream::from_raw_socket(client, Role::Client, None).await,
            WebSocketStream::from_raw_socket(server, Role::Server, None).await,
        )
    }

    async fn v2(buffer: usize) -> (RealtimeLink, Socket) {
        let (client, server) = sockets(buffer).await;
        let protocol = Protocol::V2(Box::new(V2::new(MessageIds::default(), true)));
        (
            RealtimeLink::start(client, Meter::default(), protocol),
            server,
        )
    }

    #[tokio::test(start_paused = true)]
    async fn a_large_message_shows_that_it_is_still_leaving_and_a_stuck_one_does_not() {
        use tokio::io::AsyncReadExt as _;
        let (client, mut line) = tokio::io::duplex(1_000);
        let client = Metered::new(client);
        let meter = client.meter();
        let client = WebSocketStream::from_raw_socket(client, Role::Client, None).await;
        let protocol = Protocol::V2(Box::new(V2::new(MessageIds::default(), true)));
        let mut link = RealtimeLink::start(client, meter, protocol);
        link.handle().send(
            1,
            proto::RpcCall {
                method: proto::Method::SaveUploadPart as i32,
                input: Some(proto::rpc_call::Input::SaveUploadPart(
                    proto::SaveUploadPartInput {
                        data: vec![0; 20_000],
                        ..Default::default()
                    },
                )),
            },
        );
        let started = tokio::time::Instant::now();
        // A thousand bytes a second get through, ten times, between two looks at
        // the line.
        tokio::time::sleep(Duration::from_millis(500)).await;
        let mut buffer = vec![0; 1_000];
        for _ in 0..10 {
            tokio::time::sleep(Duration::from_secs(1)).await;
            line.read_exact(&mut buffer).await.unwrap();
        }
        let mut seen = 0;
        while let Ok(event) = tokio::time::timeout(Duration::from_secs(30), link.next()).await {
            assert!(matches!(event, Some(LinkEvent::Progress)), "{event:?}");
            seen += 1;
        }
        assert!((9..=11).contains(&seen), "{seen}");
        assert!(started.elapsed() >= Duration::from_secs(40));
        // The rest leaves at once, and that counts too.
        tokio::spawn(async move { while line.read(&mut buffer).await.is_ok_and(|n| n > 0) {} });
        assert!(matches!(link.next().await, Some(LinkEvent::Progress)));
    }

    fn get_me() -> proto::RpcCall {
        proto::RpcCall {
            method: proto::Method::GetMe as i32,
            input: Some(proto::rpc_call::Input::GetMe(proto::GetMeInput {})),
        }
    }

    fn big_call() -> proto::RpcCall {
        proto::RpcCall {
            method: proto::Method::SendMessage as i32,
            input: Some(proto::rpc_call::Input::SendMessage(
                proto::SendMessageInput {
                    message: Some("x".repeat(100_000)),
                    ..Default::default()
                },
            )),
        }
    }

    async fn client_says(server: &mut Socket) -> proto::ClientMessage {
        loop {
            if let WsMessage::Binary(bytes) = server.next().await.unwrap().unwrap() {
                return proto::ClientMessage::decode(&*bytes).unwrap();
            }
        }
    }

    async fn server_says(server: &mut Socket, body: proto::server_protocol_message::Body) {
        let message = proto::ServerProtocolMessage {
            id: 1,
            body: Some(body),
        };
        server
            .send(WsMessage::Binary(message.encode_to_vec().into()))
            .await
            .unwrap();
    }

    fn result_for(message: u64) -> proto::server_protocol_message::Body {
        proto::server_protocol_message::Body::RpcResult(proto::RpcResult {
            req_msg_id: message,
            result: Some(proto::rpc_result::Result::GetMe(Default::default())),
        })
    }

    async fn next_but_heard(link: &mut RealtimeLink) -> Option<LinkEvent> {
        loop {
            match link.next().await {
                Some(LinkEvent::Heard) => {}
                event => return event,
            }
        }
    }

    #[tokio::test]
    async fn a_ping_behind_a_request_says_the_server_has_it() {
        let (mut link, mut server) = v2(1 << 20).await;
        link.handle().send(7, get_me());
        let request = client_says(&mut server).await;
        let Some(proto::client_message::Body::Ping(ping)) = client_says(&mut server).await.body
        else {
            panic!("a ping follows the request");
        };
        let pong = proto::server_protocol_message::Body::Pong(proto::Pong { nonce: ping.nonce });
        server_says(&mut server, pong).await;
        assert!(matches!(
            next_but_heard(&mut link).await,
            Some(LinkEvent::Acked(7))
        ));
        server_says(&mut server, result_for(request.id)).await;
        assert!(matches!(
            next_but_heard(&mut link).await,
            Some(LinkEvent::Answered(7, answer)) if answer.is_ok()
        ));
    }

    #[tokio::test]
    async fn answers_arrive_while_a_write_is_stuck() {
        // The server reads the first request, then nothing.
        let (mut link, mut server) = v2(4_096).await;
        let handle = link.handle();
        handle.send(1, get_me());
        let first = client_says(&mut server).await;
        handle.send(2, big_call());
        handle.send(3, get_me());
        tokio::time::sleep(Duration::from_millis(50)).await;
        server_says(&mut server, result_for(first.id)).await;
        assert!(matches!(
            next_but_heard(&mut link).await,
            Some(LinkEvent::Answered(1, answer)) if answer.is_ok()
        ));

        // The second one's bytes are partly out; the third never started.
        drop(server);
        assert!(matches!(
            next_but_heard(&mut link).await,
            Some(LinkEvent::Closed(_))
        ));
        let mut released = Vec::new();
        while let Some(event) = link.next().await {
            let LinkEvent::Released { call, transmitted } = event else {
                panic!("only releases follow the end: {event:?}");
            };
            released.push((call, transmitted));
        }
        assert_eq!(released, [(2, true), (3, false)]);
    }

    #[tokio::test]
    async fn a_forgotten_call_ends_silently() {
        let (mut link, mut server) = v2(1 << 20).await;
        let handle = link.handle();
        handle.send(1, get_me());
        let request = client_says(&mut server).await;
        handle.forget(1);
        handle.ping();
        // The ping proves that the link has seen the forgetting.
        let nonce = loop {
            if let Some(proto::client_message::Body::Ping(ping)) =
                client_says(&mut server).await.body
            {
                let pong =
                    proto::server_protocol_message::Body::Pong(proto::Pong { nonce: ping.nonce });
                server_says(&mut server, pong).await;
                if let Some(LinkEvent::Pong) = next_or_quiet(&mut link).await {
                    break ping.nonce;
                }
            }
        };
        assert_ne!(nonce, 0);
        server_says(&mut server, result_for(request.id)).await;
        handle.close();
        assert!(matches!(
            next_but_heard(&mut link).await,
            Some(LinkEvent::Closed(LinkEnd::Requested))
        ));
        assert!(link.next().await.is_none());
    }

    /// The next event that is not only a sign of life, if one comes soon.
    async fn next_or_quiet(link: &mut RealtimeLink) -> Option<LinkEvent> {
        tokio::time::timeout(Duration::from_millis(100), next_but_heard(link))
            .await
            .ok()
            .flatten()
    }

    #[tokio::test]
    async fn only_a_revocation_says_the_account_is_gone() {
        use proto::connection_error::Reason;
        for (reason, end) in [
            (Reason::SessionRevoked, LinkEnd::Revoked),
            (Reason::InvalidAuth, LinkEnd::Revoked),
            (Reason::Unauthorized, LinkEnd::Error),
        ] {
            let (mut link, mut server) = v2(1 << 20).await;
            let error = proto::ConnectionError {
                reason: reason as i32,
            };
            server_says(
                &mut server,
                proto::server_protocol_message::Body::ConnectionError(error),
            )
            .await;
            assert!(
                matches!(next_but_heard(&mut link).await, Some(LinkEvent::Closed(is)) if is == end)
            );
        }
    }

    // ---- V3 ----

    fn authorization() -> Authorization {
        let key = [5_u8; 256];
        Authorization {
            key,
            key_id: inline_protocol::secure::auth_key_id(&key).unwrap(),
            server_salt: 0x1111,
            temporary: false,
            expires_at: None,
        }
    }

    async fn v3() -> (RealtimeLink, Socket, FakeServer) {
        let (client, server) = sockets(1 << 20).await;
        let clock = HostClock::new();
        let session = Session::new(
            SessionConfig::default(),
            Start::Resume(Box::new(authorization())),
            clock.now(),
            Box::new(OsRng),
        )
        .unwrap();
        let link = RealtimeLink::start(
            client,
            Meter::default(),
            Protocol::V3(Box::new(V3::new(session, clock, []))),
        );
        (link, server, FakeServer::new(authorization(), None))
    }

    fn unix_ms() -> i64 {
        HostClock::new().now().unix_ms
    }

    async fn request(server: &mut Socket, fake: &mut FakeServer) -> i64 {
        loop {
            if let WsMessage::Binary(bytes) = server.next().await.unwrap().unwrap() {
                for message in fake.receive(&bytes, unix_ms()) {
                    if matches!(message.request, Request::Invoke(_)) {
                        return message.message_id;
                    }
                }
            }
        }
    }

    async fn flush(server: &mut Socket, fake: &mut FakeServer) {
        for frame in fake.take_frames() {
            server.send(WsMessage::Binary(frame.into())).await.unwrap();
        }
    }

    fn application(body: proto::realtime_v3_response::Body) -> Vec<u8> {
        proto::RealtimeV3Response { body: Some(body) }.encode_to_vec()
    }

    #[tokio::test]
    async fn a_v3_call_is_acknowledged_then_answered_refused_or_lost() {
        let (mut link, mut server, mut fake) = v3().await;
        let handle = link.handle();
        for (call, code) in [(1, None), (2, Some(503)), (3, Some(504))] {
            handle.send(call, get_me());
            let message = request(&mut server, &mut fake).await;
            fake.acknowledge(&[message], unix_ms());
            match code {
                None => {
                    let result = proto::RpcResult {
                        req_msg_id: 0,
                        result: Some(proto::rpc_result::Result::GetMe(Default::default())),
                    };
                    let body = proto::realtime_v3_response::Body::RpcResult(result);
                    fake.reply(message, &application(body), unix_ms());
                }
                Some(code) => fake.reply_error(message, code, unix_ms()),
            }
            flush(&mut server, &mut fake).await;
            assert!(
                matches!(next_but_heard(&mut link).await, Some(LinkEvent::Acked(is)) if is == call)
            );
            let end = next_but_heard(&mut link).await;
            assert!(
                matches!(
                    (call, &end),
                    (1, Some(LinkEvent::Answered(1, _)))
                        | (2, Some(LinkEvent::Refused(2)))
                        | (
                            3,
                            Some(LinkEvent::Released {
                                call: 3,
                                transmitted: true
                            })
                        )
                ),
                "{call}: {end:?}"
            );
        }
    }

    #[tokio::test]
    async fn an_undecodable_v3_result_ends_the_link_and_releases_the_call() {
        let (mut link, mut server, mut fake) = v3().await;
        link.handle().send(1, get_me());
        let message = request(&mut server, &mut fake).await;
        let body = proto::realtime_v3_response::Body::AuthBegin(Default::default());
        fake.reply(message, &application(body), unix_ms());
        flush(&mut server, &mut fake).await;
        assert!(matches!(
            next_but_heard(&mut link).await,
            Some(LinkEvent::Closed(LinkEnd::Error))
        ));
        assert!(matches!(
            link.next().await,
            Some(LinkEvent::Released {
                call: 1,
                transmitted: true
            })
        ));
    }

    #[tokio::test]
    async fn a_missing_temporary_key_is_no_revocation() {
        for (reason, end) in [
            ("session_revoked_confirmed", LinkEnd::Revoked),
            ("authorization_unavailable", LinkEnd::KeyLost),
            ("", LinkEnd::KeyLost),
        ] {
            let (mut link, mut server, _) = v3().await;
            server
                .close(Some(CloseFrame {
                    code: CloseCode::from(4401),
                    reason: reason.into(),
                }))
                .await
                .unwrap();
            assert!(
                matches!(next_but_heard(&mut link).await, Some(LinkEvent::Closed(is)) if is == end),
                "{reason}"
            );
        }
    }

    #[test]
    fn an_application_error_belongs_to_its_request() {
        let error = proto::RpcError {
            code: 504,
            retry_after_seconds: 9,
            ..Default::default()
        };
        let body = proto::realtime_v3_response::Body::RpcError(error);
        let encoded = encode_inline_result(&application(body)).unwrap();
        assert!(matches!(
            decode_reply(&encoded),
            Ok(Reply::Answer(answer)) if answer.as_ref().as_ref().is_err_and(|error| {
                error.code == 504 && error.retry_after_seconds == 9
            })
        ));
        let carrier = encode_rpc_error(418, "teapot").unwrap();
        assert!(matches!(
            decode_reply(&carrier),
            Ok(Reply::Answer(answer)) if answer.as_ref().as_ref().is_err_and(|error| error.code == 418)
        ));
        assert!(decode_reply(&[0, 1, 2, 3]).is_err());
    }

    #[test]
    fn message_ids_never_repeat() {
        let mut ids = MessageIds::default();
        let mut last = 0;
        for _ in 0..1_000 {
            let id = ids.next_id();
            assert!(id > last);
            last = id;
        }
    }
}

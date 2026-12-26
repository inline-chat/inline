//! The session state machine.
//!
//! One [`Session`] owns the established key, the session ID, message IDs,
//! sequence numbers, the server clock, acks, the ping, and every request still
//! waiting for its result, plus the carrier (obfuscated2 streams) of the link it
//! is on. It never touches a socket or a clock. The host feeds it [`Input`]s and
//! drains [`Session::poll_output`] until it returns [`Output::Timeout`] after
//! every input and every call that queues work.
//!
//! With [`SessionConfig::resend_window`] set, the session outlives its link:
//! a closed link detaches it, [`Session::attach`] starts a new carrier, and
//! every unanswered request goes out again under its original message ID. The
//! server keeps a replay row per `(key, session, message ID)`, so a write that
//! already ran is answered from that row instead of running twice.

use crate::clock::{MessageIds, SequenceNumbers, ServerClock};
use crate::rng::Rng;
use crate::time::{Instant, Now};
use crate::wire::{
    self, BAD_MSG_NOTIFICATION, BAD_SERVER_SALT, BOOL_TRUE, MSGS_ACK, MSGS_STATE_INFO,
    NEW_SESSION_CREATED, PONG, RPC_RESULT, read_i32, read_i64, read_u32,
};
use inline_protocol::secure::binding::{
    create_temporary_key_binding_proof, encode_bind_temporary_auth_key,
};
use inline_protocol::secure::carrier::{
    ObfuscatedClientHeader, create_obfuscated_client_header, is_valid_obfuscated_header,
};
use inline_protocol::secure::handshake::RsaPublicKey;
use inline_protocol::secure::handshake::client::{
    ClientHandshakeResult, EstablishedAuthorizationKey, InlineHandshakeClient,
};
use inline_protocol::secure::{
    AbridgedFrame, ContainerMessage, Direction, INLINE_REALTIME_LAYER, InlineApplicationObject,
    RecordFields, decode_abridged_frame, decode_inline_application_object, decode_rpc_error_code,
    decrypt_record, encode_abridged_packet_with_quick_ack, encode_inline_invoke,
    encode_message_container, encode_msgs_ack, encrypt_record,
};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::Mutex;
use std::time::Duration;

const TEMPORARY_KEY_LIFETIME: Duration = Duration::from_secs(86_400);
/// Carrier 503/504 answers a durable session absorbs per request before it
/// hands the error to its owner.
const MAX_CARRIER_RETRIES: u32 = 8;

/// Authorization-key material owned by the host and persisted by it.
#[derive(Clone, PartialEq, Eq)]
pub struct Authorization {
    /// Exact 256-byte secret authorization key.
    pub key: [u8; 256],
    /// Telegram-compatible key identifier.
    pub key_id: [u8; 8],
    /// Latest authenticated server salt.
    pub server_salt: i64,
    /// Whether the key is temporary.
    pub temporary: bool,
    /// Authenticated expiry time for temporary keys, in server Unix seconds.
    pub expires_at: Option<i32>,
}

impl std::fmt::Debug for Authorization {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Authorization")
            .field("key", &"<redacted>")
            .field("key_id", &self.key_id)
            .field("server_salt", &self.server_salt)
            .field("temporary", &self.temporary)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

impl From<EstablishedAuthorizationKey> for Authorization {
    fn from(value: EstablishedAuthorizationKey) -> Self {
        Self {
            key: value.key,
            key_id: value.key_id,
            server_salt: value.server_salt,
            temporary: value.temporary,
            expires_at: value.expires_at,
        }
    }
}

/// How a session gets its key.
pub enum Start {
    /// Negotiate a new key with the server.
    Handshake {
        /// Pinned RSA key ring.
        rsa_public_keys: Vec<RsaPublicKey>,
        /// Whether to create a temporary key.
        temporary: bool,
    },
    /// Reuse an established key.
    Resume(Box<Authorization>),
}

/// Liveness pings on an otherwise quiet session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Heartbeat {
    /// Time between pings.
    pub interval: Duration,
    /// How long a ping may wait for its pong before the link is dead.
    pub timeout: Duration,
}

/// Tunables. The defaults match the production client.
#[derive(Clone, Debug)]
pub struct SessionConfig {
    /// Logical data centre sent in the carrier header.
    pub dc: i16,
    /// Application layer declared on every invoke.
    pub layer: i32,
    /// Previously learned server-minus-device time, so message IDs start on
    /// server time before the first authenticated sample.
    pub server_time_offset_ms: Option<i64>,
    /// A quiet session sends pending acks alone after this delay.
    pub ack_flush_delay: Duration,
    /// Or as soon as this many are pending.
    pub ack_flush_pending: usize,
    /// Containers remembered for mapping a rejection back to its request.
    pub max_tracked_containers: usize,
    /// How long before a temporary key expires the session stops admitting
    /// work so the host can rotate it.
    pub temporary_key_rotation_lead: Duration,
    /// Keep the session across links: a closed link detaches it instead of
    /// closing it, and [`Session::attach`] resends every unanswered request
    /// under its original message ID while that ID is younger than this. The
    /// server refuses IDs older than 300 s, so stay under that. `None` closes
    /// the session with its link and releases every request.
    pub resend_window: Option<Duration>,
}

impl Default for SessionConfig {
    fn default() -> Self {
        Self {
            dc: 1,
            layer: INLINE_REALTIME_LAYER,
            server_time_offset_ms: None,
            ack_flush_delay: Duration::from_secs(30),
            ack_flush_pending: 16,
            max_tracked_containers: 128,
            temporary_key_rotation_lead: TEMPORARY_KEY_LIFETIME / 5,
            resend_window: None,
        }
    }
}

impl SessionConfig {
    /// The resend window that leaves a minute of margin under the server's
    /// 300 s message ID limit.
    pub const DURABLE_RESEND_WINDOW: Duration = Duration::from_secs(240);
}

/// Identity of one request for its whole life in this session, stable across
/// the resends a bad-message notification causes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RequestId(u64);

/// Something that happened to the session.
pub enum Input<'a> {
    /// One binary WebSocket message from the server.
    Frame(Now, &'a [u8]),
    /// Time passed; deadlines at or before `now` fire.
    Timeout(Now),
    /// The socket is gone. A durable session detaches and keeps its requests
    /// for [`Session::attach`]; otherwise every pending request is released.
    LinkClosed(Now),
}

/// Bytes for one binary WebSocket message.
#[derive(Debug)]
pub struct Transmit {
    /// Wire bytes, already encrypted.
    pub bytes: Vec<u8>,
    /// Requests carried by this message. Once the host takes it, they count as
    /// possibly executed if the link fails.
    pub carries: Vec<RequestId>,
}

/// What the host must do next.
#[derive(Debug)]
pub enum Output {
    /// Send these bytes as one binary WebSocket message, in order.
    Transmit(Transmit),
    /// Report this to the owner.
    Event(Event),
    /// Nothing more until this deadline (or the next input). Always last.
    Timeout(Option<Instant>),
}

/// Why the session closed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CloseReason {
    /// The host reported the link closed.
    LinkClosed,
    /// The server sent something this session cannot trust.
    Protocol,
    /// A ping went unanswered past its timeout.
    PingTimeout,
    /// The host closed the session.
    Requested,
}

/// Something the owner must hear about.
#[derive(Debug)]
pub enum Event {
    /// A fresh handshake finished; persist the key.
    Established(Box<Authorization>),
    /// The authenticated, inflated `rpc_result` body for a request. For an
    /// invoke it is an `inline.result` or a carrier `rpc_error`.
    Result {
        /// The request.
        id: RequestId,
        /// Result body.
        body: Vec<u8>,
    },
    /// The result for a request could not be inflated. The session closes
    /// right after with [`CloseReason::Protocol`].
    MalformedResult {
        /// The request.
        id: RequestId,
    },
    /// The server has the request; its result comes later.
    Acked {
        /// The request.
        id: RequestId,
    },
    /// An `inline.update` payload pushed by the server.
    Update(Vec<u8>),
    /// The pending ping was answered.
    Pong {
        /// Ping identifier.
        ping_id: i64,
    },
    /// The temporary key reached its rotation boundary. The session still
    /// accepts requests; the owner decides when to stop and rotate.
    RotationDue,
    /// The session closed before this request got its result, or (durable)
    /// its message ID grew too old to resend.
    Released {
        /// The request.
        id: RequestId,
        /// Whether its bytes were handed to the host, so the server may have
        /// executed it.
        transmitted: bool,
    },
    /// The session is closed; every pending request was released before this.
    Closed(CloseReason),
}

/// Why a request was not queued.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SendError {
    /// The handshake has not finished, or the session is closed.
    NotOpen,
    /// The request could not be encoded or encrypted.
    Encode,
    /// The keys cannot be bound (wrong kinds or missing expiry).
    InvalidBinding,
}

/// Why a session could not start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StartError {
    /// No RSA keys to negotiate with.
    EmptyKeyRing,
    /// The handshake could not begin or the carrier header failed.
    Protocol,
    /// [`Session::attach`] needs a detached session.
    NotDetached,
}

enum Phase {
    // The handshake's random callback is `Send` but not `Sync`; the mutex makes
    // the session `Sync` and is only ever reached through `get_mut`.
    Handshaking(Box<Mutex<InlineHandshakeClient>>),
    Open,
    /// Durable and between links: requests wait for [`Session::attach`].
    Detached,
    Closed,
}

enum RequestKind {
    Invoke,
    /// Keeps the permanent key: the proof embeds the message ID, so a
    /// rejected bind is rebuilt rather than resent.
    Bind(Box<Authorization>),
}

/// A bad-message notification this session knows how to recover from.
#[derive(Clone, Copy)]
enum Rejection {
    /// 16 or 17: message ID too low or too high.
    Time(i32),
    /// 48: wrong salt, with the new one.
    Salt(i64),
}

struct Pending {
    kind: RequestKind,
    body: Vec<u8>,
    message_id: i64,
    sequence_number: i32,
    transmitted: bool,
    /// The server said it is still running a duplicate: ask again then.
    resend_at: Option<Instant>,
    /// "Still running" answers so far, for the resend backoff.
    still_running: u32,
}

struct Ping {
    ping_id: i64,
    message_id: i64,
    sequence_number: i32,
    deadline: Instant,
}

/// The owner pings when it wants to and closes a dead link itself.
const OWNER_PINGS: Heartbeat = Heartbeat {
    interval: Duration::from_secs(365 * 24 * 60 * 60),
    timeout: Duration::from_secs(365 * 24 * 60 * 60),
};

struct HeartbeatState {
    config: Heartbeat,
    next_ping_at: Instant,
    ping: Option<Ping>,
}

enum Queued {
    Transmit(Transmit),
    Event(Event),
}

/// A sans-IO Inline Protocol V3 client session. It is `Send + Sync` so hosts
/// can hold it across awaits; every mutation still takes `&mut self`.
pub struct Session {
    config: SessionConfig,
    rng: Box<dyn Rng>,
    phase: Phase,
    carrier: ObfuscatedClientHeader,
    authorization: Authorization,
    session_id: i64,
    message_ids: MessageIds,
    sequence_numbers: SequenceNumbers,
    clock: ServerClock,
    last_now: Now,
    pending: BTreeMap<RequestId, Pending>,
    by_message_id: HashMap<i64, RequestId>,
    next_request: u64,
    acks: Vec<i64>,
    ack_deadline: Option<Instant>,
    containers: HashMap<i64, (i64, i32)>,
    heartbeat: Option<HeartbeatState>,
    rotation_signalled: bool,
    queue: VecDeque<Queued>,
}

impl Session {
    /// Opens a session: queues the carrier header and, for a fresh key, the
    /// first handshake request.
    pub fn new(
        config: SessionConfig,
        start: Start,
        now: Now,
        mut rng: Box<dyn Rng>,
    ) -> Result<Self, StartError> {
        let carrier = new_carrier(rng.as_mut(), config.dc)?;
        let wire_header = carrier.wire_header.to_vec();
        let session_id = rng.next_i64();
        let clock = ServerClock::seeded(now, config.server_time_offset_ms);
        let (phase, authorization, first_request) = match start {
            Start::Resume(authorization) => (Phase::Open, *authorization, None),
            Start::Handshake {
                rsa_public_keys,
                temporary,
            } => {
                if rsa_public_keys.is_empty() {
                    return Err(StartError::EmptyKeyRing);
                }
                let mut handshake_rng = rng.split();
                let mut handshake =
                    InlineHandshakeClient::new(rsa_public_keys, i32::from(config.dc), move |out| {
                        handshake_rng.fill(out);
                        Ok(())
                    });
                let request = handshake
                    .begin(temporary)
                    .map_err(|_| StartError::Protocol)?;
                (
                    Phase::Handshaking(Box::new(Mutex::new(handshake))),
                    placeholder_authorization(),
                    Some(request),
                )
            }
        };
        let mut session = Self {
            config,
            rng,
            phase,
            carrier,
            authorization,
            session_id,
            message_ids: MessageIds::default(),
            sequence_numbers: SequenceNumbers::default(),
            clock,
            last_now: now,
            pending: BTreeMap::new(),
            by_message_id: HashMap::new(),
            next_request: 1,
            acks: Vec::new(),
            ack_deadline: None,
            containers: HashMap::new(),
            heartbeat: None,
            rotation_signalled: false,
            queue: VecDeque::new(),
        };
        session.queue.push_back(Queued::Transmit(Transmit {
            bytes: wire_header,
            carries: Vec::new(),
        }));
        if let Some(request) = first_request {
            session
                .send_handshake(&request, now)
                .map_err(|_| StartError::Protocol)?;
        }
        Ok(session)
    }

    // ---- inputs ---------------------------------------------------------

    /// Feeds one input. Drain [`Session::poll_output`] afterwards.
    pub fn handle_input(&mut self, input: Input<'_>) {
        match input {
            Input::Frame(now, frame) => {
                let now = self.observe(now);
                if !matches!(self.phase, Phase::Closed) {
                    self.receive_frame(frame, now);
                }
                self.run_timers(now);
            }
            Input::Timeout(now) => {
                let now = self.observe(now);
                self.run_timers(now);
            }
            Input::LinkClosed(now) => {
                self.observe(now);
                if self.config.resend_window.is_some() && matches!(self.phase, Phase::Open) {
                    self.detach();
                } else {
                    self.close(CloseReason::LinkClosed);
                }
            }
        }
    }

    /// Returns the next thing to do. Call until it returns
    /// [`Output::Timeout`].
    pub fn poll_output(&mut self) -> Output {
        match self.queue.pop_front() {
            Some(Queued::Transmit(transmit)) => {
                for id in &transmit.carries {
                    if let Some(pending) = self.pending.get_mut(id) {
                        pending.transmitted = true;
                    }
                }
                Output::Transmit(transmit)
            }
            Some(Queued::Event(event)) => Output::Event(event),
            None => Output::Timeout(self.next_deadline()),
        }
    }

    // ---- commands -------------------------------------------------------

    /// Queues an application request (an encoded `RealtimeV3Request`).
    pub fn invoke(&mut self, request: &[u8], now: Now) -> Result<RequestId, SendError> {
        let now = self.observe(now);
        self.admit()?;
        let body =
            encode_inline_invoke(request, self.config.layer).map_err(|_| SendError::Encode)?;
        let message_id = self.next_message_id(now);
        let sequence_number = self.sequence_numbers.next(true);
        self.send_request(RequestKind::Invoke, message_id, sequence_number, body, now)
    }

    /// Binds this session's temporary key to an authenticated permanent key.
    /// The result body is `boolTrue` on success; see [`is_bool_true`].
    pub fn bind_temporary(
        &mut self,
        permanent: &Authorization,
        now: Now,
    ) -> Result<RequestId, SendError> {
        let now = self.observe(now);
        self.admit()?;
        let expires_at = self
            .authorization
            .expires_at
            .ok_or(SendError::InvalidBinding)?;
        if !self.authorization.temporary || permanent.temporary {
            return Err(SendError::InvalidBinding);
        }
        let message_id = self.next_message_id(now);
        let sequence_number = self.sequence_numbers.next(true);
        let body = self.bind_body(permanent, expires_at, message_id)?;
        self.send_request(
            RequestKind::Bind(Box::new(permanent.clone())),
            message_id,
            sequence_number,
            body,
            now,
        )
    }

    fn bind_body(
        &mut self,
        permanent: &Authorization,
        expires_at: i32,
        message_id: i64,
    ) -> Result<Vec<u8>, SendError> {
        let nonce = self.rng.next_i64();
        let mut prefix = [0; 16];
        let mut padding = [0; 8];
        self.rng.fill(&mut prefix);
        self.rng.fill(&mut padding);
        let proof = create_temporary_key_binding_proof(
            &permanent.key,
            &self.authorization.key,
            self.session_id,
            message_id,
            nonce,
            expires_at,
            &prefix,
            &padding,
        )
        .map_err(|_| SendError::Encode)?;
        encode_bind_temporary_auth_key(
            i64::from_le_bytes(permanent.key_id),
            nonce,
            expires_at,
            &proof,
        )
        .map_err(|_| SendError::Encode)
    }

    /// Puts a detached durable session on a new link: queues a new carrier
    /// header, then every unanswered request under its original message ID,
    /// oldest first. Requests whose ID is past the resend window are released
    /// instead. Drain [`Session::poll_output`] afterwards and send what it
    /// returns on the new socket.
    pub fn attach(&mut self, now: Now) -> Result<(), StartError> {
        let now = self.observe(now);
        if !matches!(self.phase, Phase::Detached) {
            return Err(StartError::NotDetached);
        }
        self.carrier = new_carrier(self.rng.as_mut(), self.config.dc)?;
        self.queue.push_back(Queued::Transmit(Transmit {
            bytes: self.carrier.wire_header.to_vec(),
            carries: Vec::new(),
        }));
        self.phase = Phase::Open;
        if let Some(heartbeat) = &mut self.heartbeat {
            heartbeat.ping = None;
            heartbeat.next_ping_at = now.mono.saturating_add(heartbeat.config.interval);
        }
        if !self.acks.is_empty() {
            self.ack_deadline = Some(now.mono.saturating_add(self.config.ack_flush_delay));
        }
        let mut order: Vec<(i64, RequestId)> = self
            .pending
            .iter()
            .map(|(id, pending)| (pending.message_id, *id))
            .collect();
        order.sort_unstable();
        for (_, id) in order {
            self.resend(id, now);
            if matches!(self.phase, Phase::Closed) {
                break;
            }
        }
        Ok(())
    }

    /// Whether a durable session is between links.
    pub fn is_detached(&self) -> bool {
        matches!(self.phase, Phase::Detached)
    }

    fn detach(&mut self) {
        self.phase = Phase::Detached;
        // Bytes the host never took were never sent; requests stay pending and
        // go out again on the next link. Pending acks wait for it too.
        self.queue
            .retain(|queued| matches!(queued, Queued::Event(_)));
        self.containers.clear();
        self.ack_deadline = None;
        if let Some(heartbeat) = &mut self.heartbeat {
            heartbeat.ping = None;
        }
    }

    /// Sends a pending request again under its original message ID, or
    /// releases it when that ID is too old for the server to accept.
    fn resend(&mut self, id: RequestId, now: Now) {
        let Some(pending) = self.pending.get_mut(&id) else {
            return;
        };
        pending.resend_at = None;
        let sent_at_ms = (pending.message_id >> 32).saturating_mul(1_000);
        let age = self.clock.now_ms(now).saturating_sub(sent_at_ms);
        let window = self
            .config
            .resend_window
            .map_or(0, |window| window.as_millis() as i64);
        if age >= window {
            let transmitted = pending.transmitted;
            let message_id = pending.message_id;
            self.pending.remove(&id);
            self.by_message_id.remove(&message_id);
            self.queue
                .push_back(Queued::Event(Event::Released { id, transmitted }));
            return;
        }
        let (message_id, sequence_number, body) = (
            pending.message_id,
            pending.sequence_number,
            pending.body.clone(),
        );
        if self
            .queue_record(message_id, sequence_number, &body, true, vec![id])
            .is_err()
        {
            self.close(CloseReason::Protocol);
        }
    }

    /// Forgets a request: its result, if it ever arrives, is ignored.
    pub fn cancel(&mut self, id: RequestId) {
        if let Some(pending) = self.pending.remove(&id) {
            self.by_message_id.remove(&pending.message_id);
        }
    }

    /// Starts pinging. The first ping goes out one interval from now.
    pub fn start_heartbeat(&mut self, heartbeat: Heartbeat, now: Now) {
        let now = self.observe(now);
        self.heartbeat = Some(HeartbeatState {
            config: heartbeat,
            next_ping_at: now.mono.saturating_add(heartbeat.interval),
            ping: None,
        });
    }

    /// Pings once, for an owner that decides by itself when a link is dead.
    /// [`Event::Pong`] says it was answered.
    pub fn ping(&mut self, now: Now) {
        let now = self.observe(now);
        if !matches!(self.phase, Phase::Open) {
            return;
        }
        if self.heartbeat.is_none() {
            self.heartbeat = Some(HeartbeatState {
                config: OWNER_PINGS,
                next_ping_at: now.mono.saturating_add(OWNER_PINGS.interval),
                ping: None,
            });
        }
        self.send_ping(now);
    }

    /// Sends pending acknowledgements now.
    pub fn flush_acks(&mut self, now: Now) {
        let now = self.observe(now);
        self.send_acks(now);
    }

    /// Closes the session and releases every pending request.
    pub fn close(&mut self, reason: CloseReason) {
        if matches!(self.phase, Phase::Closed) {
            return;
        }
        self.phase = Phase::Closed;
        // Requests whose bytes were never handed to the host are not sent.
        // On a graceful close, request-free records (acks) still go out.
        let graceful = reason == CloseReason::Requested;
        self.queue.retain(|queued| match queued {
            Queued::Transmit(transmit) => graceful && transmit.carries.is_empty(),
            Queued::Event(_) => true,
        });
        let pending = std::mem::take(&mut self.pending);
        self.by_message_id.clear();
        for (id, request) in pending {
            self.queue.push_back(Queued::Event(Event::Released {
                id,
                transmitted: request.transmitted,
            }));
        }
        self.heartbeat = None;
        self.ack_deadline = None;
        self.queue.push_back(Queued::Event(Event::Closed(reason)));
    }

    // ---- queries --------------------------------------------------------

    /// Whether requests can be sent.
    pub fn is_open(&self) -> bool {
        matches!(self.phase, Phase::Open)
    }

    /// Whether the session has closed.
    pub fn is_closed(&self) -> bool {
        matches!(self.phase, Phase::Closed)
    }

    /// The established key, once there is one.
    pub fn authorization(&self) -> Option<&Authorization> {
        (!matches!(self.phase, Phase::Handshaking(_))).then_some(&self.authorization)
    }

    /// The logical session ID.
    pub fn session_id(&self) -> i64 {
        self.session_id
    }

    /// Whether any request is still waiting for its result.
    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// Server time minus device wall time, once an authenticated server
    /// message has been seen.
    pub fn server_time_offset_ms(&self) -> Option<i64> {
        self.clock.offset_ms()
    }

    /// Estimated server time in Unix milliseconds.
    pub fn server_now_ms(&self, now: Now) -> i64 {
        self.clock.now_ms(now)
    }

    /// Whether a temporary key reached its rotation boundary on server time.
    pub fn temporary_key_rotation_due(&self, now: Now) -> bool {
        temporary_key_rotation_due_at(
            self.clock.now_ms(now) / 1_000,
            &self.authorization,
            self.config.temporary_key_rotation_lead,
        )
    }

    // ---- internals: time ------------------------------------------------

    fn observe(&mut self, now: Now) -> Now {
        // A host clock that steps backwards must not move deadlines.
        let now = if now.mono < self.last_now.mono {
            Now::new(self.last_now.mono, now.unix_ms)
        } else {
            now
        };
        self.last_now = now;
        now
    }

    fn next_deadline(&self) -> Option<Instant> {
        if !matches!(self.phase, Phase::Open) {
            return None;
        }
        let mut deadline = self.ack_deadline;
        let mut consider = |candidate: Instant| {
            deadline = Some(deadline.map_or(candidate, |current| current.min(candidate)));
        };
        if let Some(heartbeat) = &self.heartbeat {
            match &heartbeat.ping {
                Some(ping) => consider(ping.deadline),
                None => consider(heartbeat.next_ping_at),
            }
        }
        if let Some(at) = self.rotation_deadline() {
            consider(at);
        }
        for pending in self.pending.values() {
            if let Some(at) = pending.resend_at {
                consider(at);
            }
        }
        deadline
    }

    fn rotation_deadline(&self) -> Option<Instant> {
        if self.rotation_signalled || !self.authorization.temporary {
            return None;
        }
        let now = self.last_now;
        let Some(expires_at) = self.authorization.expires_at else {
            return Some(now.mono);
        };
        let boundary_ms = (i64::from(expires_at)
            - self.config.temporary_key_rotation_lead.as_secs() as i64)
            .saturating_mul(1_000);
        let wait = boundary_ms.saturating_sub(self.clock.now_ms(now)).max(0);
        Some(now.mono.saturating_add(Duration::from_millis(wait as u64)))
    }

    fn run_timers(&mut self, now: Now) {
        if !matches!(self.phase, Phase::Open) {
            return;
        }
        if self
            .ack_deadline
            .is_some_and(|deadline| deadline <= now.mono)
        {
            self.send_acks(now);
        }
        let (ping_expired, ping_due) = match &mut self.heartbeat {
            Some(heartbeat) => {
                let expired = heartbeat
                    .ping
                    .as_ref()
                    .is_some_and(|ping| ping.deadline <= now.mono);
                let due = heartbeat.ping.is_none() && heartbeat.next_ping_at <= now.mono;
                if due {
                    heartbeat.next_ping_at = now.mono.saturating_add(heartbeat.config.interval);
                }
                (expired, due)
            }
            None => (false, false),
        };
        if ping_expired {
            self.close(CloseReason::PingTimeout);
            return;
        }
        if ping_due {
            self.send_ping(now);
        }
        if !self.rotation_signalled && self.temporary_key_rotation_due(now) {
            self.rotation_signalled = true;
            self.queue.push_back(Queued::Event(Event::RotationDue));
        }
        let due: Vec<RequestId> = self
            .pending
            .iter()
            .filter(|(_, pending)| pending.resend_at.is_some_and(|at| at <= now.mono))
            .map(|(id, _)| *id)
            .collect();
        for id in due {
            self.resend(id, now);
        }
    }

    fn admit(&self) -> Result<(), SendError> {
        // A detached durable session takes requests and sends them on attach.
        if matches!(self.phase, Phase::Open | Phase::Detached) {
            Ok(())
        } else {
            Err(SendError::NotOpen)
        }
    }

    fn next_message_id(&mut self, now: Now) -> i64 {
        let millis = self.clock.now_ms(now);
        self.message_ids.next_at(millis, self.rng.as_mut())
    }

    // ---- internals: sending ---------------------------------------------

    /// Handshake IDs use the raw device clock: the server does not judge them
    /// by time, and an older server that does must not see a stale offset.
    fn send_handshake(&mut self, body: &[u8], now: Now) -> Result<(), wire::Malformed> {
        let message_id = self.message_ids.next_at(now.unix_ms, self.rng.as_mut());
        let packet = wire::encode_unencrypted(message_id, body)?;
        self.queue_packet(&packet, false, Vec::new())
            .map_err(|_| wire::Malformed)
    }

    fn send_request(
        &mut self,
        kind: RequestKind,
        message_id: i64,
        sequence_number: i32,
        body: Vec<u8>,
        now: Now,
    ) -> Result<RequestId, SendError> {
        let id = RequestId(self.next_request);
        self.next_request += 1;
        if matches!(self.phase, Phase::Detached) {
            // No carrier to encrypt for yet; attach sends it with the rest.
        } else if matches!(kind, RequestKind::Invoke) && !self.acks.is_empty() {
            self.send_with_acks(id, message_id, sequence_number, &body, now)?;
        } else {
            self.queue_record(message_id, sequence_number, &body, true, vec![id])
                .map_err(|_| SendError::Encode)?;
        }
        self.by_message_id.insert(message_id, id);
        self.pending.insert(
            id,
            Pending {
                kind,
                body,
                message_id,
                sequence_number,
                transmitted: false,
                resend_at: None,
                still_running: 0,
            },
        );
        Ok(id)
    }

    /// An invoke carries pending acks in one container `[request, msgs_ack]`.
    fn send_with_acks(
        &mut self,
        id: RequestId,
        message_id: i64,
        sequence_number: i32,
        body: &[u8],
        now: Now,
    ) -> Result<(), SendError> {
        // Child IDs precede the container's, and the non-content seqno follows
        // the request's, as the server's window requires.
        let acks = self.take_acks();
        let ack_message_id = self.next_message_id(now);
        let non_content = self.sequence_numbers.next(false);
        let container = encode_message_container(&[
            ContainerMessage {
                message_id,
                sequence_number,
                body: body.to_vec(),
            },
            ContainerMessage {
                message_id: ack_message_id,
                sequence_number: non_content,
                body: encode_msgs_ack(&acks),
            },
        ])
        .map_err(|_| SendError::Encode)?;
        let container_id = self.next_message_id(now);
        self.track_container(container_id, message_id, non_content);
        self.queue_record(container_id, non_content, &container, true, vec![id])
            .map_err(|_| SendError::Encode)
    }

    fn track_container(&mut self, container_id: i64, request: i64, sequence_number: i32) {
        if self.containers.len() >= self.config.max_tracked_containers
            && let Some(oldest) = self.containers.keys().min().copied()
        {
            self.containers.remove(&oldest);
        }
        self.containers
            .insert(container_id, (request, sequence_number));
    }

    fn queue_ack(&mut self, message_id: i64, now: Now) {
        if !self.acks.contains(&message_id) {
            self.acks.push(message_id);
        }
        self.ack_deadline
            .get_or_insert_with(|| now.mono.saturating_add(self.config.ack_flush_delay));
        if self.acks.len() >= self.config.ack_flush_pending {
            self.send_acks(now);
        }
    }

    fn take_acks(&mut self) -> Vec<i64> {
        self.ack_deadline = None;
        std::mem::take(&mut self.acks)
    }

    fn send_acks(&mut self, now: Now) {
        if !matches!(self.phase, Phase::Open) {
            return;
        }
        let acks = self.take_acks();
        if acks.is_empty() {
            return;
        }
        let message_id = self.next_message_id(now);
        let sequence_number = self.sequence_numbers.next(false);
        if self
            .queue_record(
                message_id,
                sequence_number,
                &encode_msgs_ack(&acks),
                false,
                Vec::new(),
            )
            .is_err()
        {
            self.close(CloseReason::Protocol);
        }
    }

    fn send_ping(&mut self, now: Now) {
        let ping_id = self.rng.next_i64();
        let message_id = self.next_message_id(now);
        let sequence_number = self.sequence_numbers.next(false);
        if self
            .queue_record(
                message_id,
                sequence_number,
                &wire::encode_ping(ping_id),
                false,
                Vec::new(),
            )
            .is_err()
        {
            self.close(CloseReason::Protocol);
            return;
        }
        if let Some(heartbeat) = &mut self.heartbeat {
            heartbeat.ping = Some(Ping {
                ping_id,
                message_id,
                sequence_number,
                deadline: now.mono.saturating_add(heartbeat.config.timeout),
            });
        }
    }

    fn queue_record(
        &mut self,
        message_id: i64,
        sequence_number: i32,
        body: &[u8],
        quick_ack: bool,
        carries: Vec<RequestId>,
    ) -> Result<(), wire::Malformed> {
        let padding_length = 12 + ((16 - ((32 + body.len() + 12) % 16)) % 16);
        let mut padding = vec![0; padding_length];
        self.rng.fill(&mut padding);
        let record = encrypt_record(
            &self.authorization.key,
            Direction::ClientToServer,
            &RecordFields {
                server_salt: self.authorization.server_salt,
                session_id: self.session_id,
                message_id,
                sequence_number,
                body: body.to_vec(),
            },
            &padding,
        )
        .map_err(|_| wire::Malformed)?;
        self.queue_packet(&record, quick_ack, carries)
    }

    fn queue_packet(
        &mut self,
        packet: &[u8],
        quick_ack: bool,
        carries: Vec<RequestId>,
    ) -> Result<(), wire::Malformed> {
        let frame = encode_abridged_packet_with_quick_ack(packet, quick_ack)
            .map_err(|_| wire::Malformed)?;
        let bytes = self.carrier.outbound.process(&frame);
        self.queue
            .push_back(Queued::Transmit(Transmit { bytes, carries }));
        Ok(())
    }

    // ---- internals: receiving -------------------------------------------

    fn receive_frame(&mut self, frame: &[u8], now: Now) {
        let clear = self.carrier.inbound.process(frame);
        let packet = match decode_abridged_frame(&clear) {
            Ok(AbridgedFrame::Packet { payload, .. }) => payload,
            Ok(AbridgedFrame::QuickAck(_)) => return,
            Err(_) => return self.close(CloseReason::Protocol),
        };
        if matches!(self.phase, Phase::Handshaking(_)) {
            self.receive_handshake(&packet, now);
        } else if self.receive_record(&packet, now).is_err() {
            self.close(CloseReason::Protocol);
        }
    }

    fn receive_handshake(&mut self, packet: &[u8], now: Now) {
        let Phase::Handshaking(handshake) = &mut self.phase else {
            return;
        };
        let handshake = handshake
            .get_mut()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let outcome = wire::decode_unencrypted(packet)
            .ok()
            .and_then(|body| handshake.receive(&body).ok());
        match outcome {
            Some(ClientHandshakeResult::Request(next)) => {
                if self.send_handshake(&next, now).is_err() {
                    self.close(CloseReason::Protocol);
                }
            }
            Some(ClientHandshakeResult::Established {
                authorization,
                server_time,
            }) => {
                self.authorization = authorization.into();
                self.clock.sample(i64::from(server_time) * 1_000, now);
                // Encrypted IDs start fresh: the handshake IDs came from the
                // device clock, and carrying them over would hold every
                // session ID ahead of a fast clock.
                self.message_ids.reset();
                self.phase = Phase::Open;
                self.queue
                    .push_back(Queued::Event(Event::Established(Box::new(
                        self.authorization.clone(),
                    ))));
            }
            None => self.close(CloseReason::Protocol),
        }
    }

    fn receive_record(&mut self, packet: &[u8], now: Now) -> Result<(), wire::Malformed> {
        let mut salts = BTreeSet::new();
        salts.insert(self.authorization.server_salt);
        let fields = decrypt_record(
            packet,
            &self.authorization.key,
            Direction::ServerToClient,
            self.session_id,
            &salts,
            self.clock.now_ms(now) / 1_000,
        )
        .map_err(|_| wire::Malformed)?;
        if fields.message_id & 1 != 1 {
            return Err(wire::Malformed);
        }
        self.clock.sample((fields.message_id >> 32) * 1_000, now);
        // Any authenticated record proves the link is alive. On a slow uplink the ping waits
        // behind every byte already written (four 512 KiB parts are ~17 s at 1 Mbit/s), so its
        // pong can be late while results keep arriving; only silence should close the session.
        if let Some(heartbeat) = &mut self.heartbeat
            && let Some(ping) = &mut heartbeat.ping
        {
            ping.deadline = ping
                .deadline
                .max(now.mono.saturating_add(heartbeat.config.timeout));
        }
        if fields.sequence_number % 2 == 1 {
            self.queue_ack(fields.message_id, now);
        }
        let body = wire::unpack_gzip(fields.body).map_err(|_| wire::Malformed)?;
        let constructor = read_u32(&body, 0)?;
        match constructor {
            NEW_SESSION_CREATED => {
                self.authorization.server_salt = read_i64(&body, 20)?;
            }
            MSGS_ACK => self.receive_acks(&body)?,
            MSGS_STATE_INFO => self.receive_state_info(&body, now)?,
            PONG => self.receive_pong(&body)?,
            BAD_MSG_NOTIFICATION | BAD_SERVER_SALT => {
                self.receive_rejection(constructor, &body, fields.message_id, now)?;
            }
            RPC_RESULT => self.receive_result(&body, now)?,
            _ => {
                if let Ok(InlineApplicationObject::Update(payload)) =
                    decode_inline_application_object(&body)
                {
                    self.queue.push_back(Queued::Event(Event::Update(payload)));
                }
            }
        }
        Ok(())
    }

    fn receive_acks(&mut self, body: &[u8]) -> Result<(), wire::Malformed> {
        for message_id in wire::decode_long_vector(body, 4)? {
            if let Some(&id) = self.by_message_id.get(&message_id) {
                self.queue.push_back(Queued::Event(Event::Acked { id }));
            }
        }
        Ok(())
    }

    /// The server is still running a duplicate of a request (it reached this
    /// link while the original, sent on an earlier one, runs). Its result will
    /// not come here: ask again after a growing delay, under the same ID.
    fn receive_state_info(&mut self, body: &[u8], now: Now) -> Result<(), wire::Malformed> {
        let request_message_id = read_i64(body, 4)?;
        let length = usize::from(*body.get(12).ok_or(wire::Malformed)?);
        let still_running = length >= 1 && body.get(13).is_some_and(|state| state & 0x07 == 0x04);
        if !still_running {
            return Ok(());
        }
        if let Some(pending) = self
            .by_message_id
            .get(&request_message_id)
            .and_then(|id| self.pending.get_mut(id))
        {
            pending.still_running = pending.still_running.saturating_add(1);
            let delay = Duration::from_millis(500 << pending.still_running.min(5));
            pending.resend_at = Some(now.mono.saturating_add(delay.min(Duration::from_secs(8))));
        }
        Ok(())
    }

    fn receive_pong(&mut self, body: &[u8]) -> Result<(), wire::Malformed> {
        if body.len() != 20 {
            return Err(wire::Malformed);
        }
        let request_message_id = read_i64(body, 4)?;
        let ping_id = read_i64(body, 12)?;
        if let Some(heartbeat) = &mut self.heartbeat
            && heartbeat.ping.as_ref().is_some_and(|ping| {
                ping.message_id == request_message_id && ping.ping_id == ping_id
            })
        {
            heartbeat.ping = None;
            self.queue.push_back(Queued::Event(Event::Pong { ping_id }));
        }
        Ok(())
    }

    fn receive_rejection(
        &mut self,
        constructor: u32,
        body: &[u8],
        server_message_id: i64,
        now: Now,
    ) -> Result<(), wire::Malformed> {
        let rejected_message_id = read_i64(body, 4)?;
        let rejected_sequence = read_i32(body, 12)?;
        let code = read_i32(body, 16)?;
        let rejection = match (code, constructor) {
            (48, BAD_SERVER_SALT) => Some(Rejection::Salt(read_i64(body, 20)?)),
            (16 | 17, _) => Some(Rejection::Time(code)),
            _ => None,
        };

        // The ping is resent on its own.
        let ping_rejected = self.heartbeat.as_ref().is_some_and(|heartbeat| {
            heartbeat
                .ping
                .as_ref()
                .is_some_and(|ping| ping.message_id == rejected_message_id)
        });
        if ping_rejected {
            let Some(ping) = self
                .heartbeat
                .as_mut()
                .and_then(|heartbeat| heartbeat.ping.take())
            else {
                return Ok(());
            };
            // A known message rejected for a reason a resend cannot fix means
            // the session's own state is wrong.
            let Some(rejection) = rejection else {
                return Err(wire::Malformed);
            };
            if ping.sequence_number != rejected_sequence {
                return Err(wire::Malformed);
            }
            self.apply_rejection(rejection, server_message_id);
            let message_id = self.next_message_id(now);
            let sequence_number = self.sequence_numbers.next(false);
            self.queue_record(
                message_id,
                sequence_number,
                &wire::encode_ping(ping.ping_id),
                false,
                Vec::new(),
            )?;
            if let Some(heartbeat) = &mut self.heartbeat {
                heartbeat.ping = Some(Ping {
                    message_id,
                    sequence_number,
                    ..ping
                });
            }
            return Ok(());
        }

        // A rejected container maps back to the request it carried.
        let (rejected_message_id, rejected_sequence) =
            match self.containers.remove(&rejected_message_id) {
                Some((request, container_sequence)) if container_sequence == rejected_sequence => {
                    match self
                        .by_message_id
                        .get(&request)
                        .and_then(|id| self.pending.get(id))
                    {
                        Some(pending) => (request, pending.sequence_number),
                        None => (rejected_message_id, rejected_sequence),
                    }
                }
                _ => (rejected_message_id, rejected_sequence),
            };
        // Nobody is waiting on it (an ack, a cancelled or finished request).
        let Some(&id) = self.by_message_id.get(&rejected_message_id) else {
            return Ok(());
        };
        let Some(pending) = self.pending.get(&id) else {
            return Ok(());
        };
        let pending_sequence = pending.sequence_number;
        let (previous_body, bind_permanent) = match &pending.kind {
            RequestKind::Invoke => (pending.body.clone(), None),
            RequestKind::Bind(permanent) => (Vec::new(), Some(permanent.clone())),
        };
        let Some(rejection) = rejection else {
            return Err(wire::Malformed);
        };
        if pending_sequence != rejected_sequence {
            return Err(wire::Malformed);
        }
        self.by_message_id.remove(&rejected_message_id);
        self.apply_rejection(rejection, server_message_id);
        // A fresh sequence number keeps the resend in order with anything
        // accepted since.
        let message_id = self.next_message_id(now);
        let sequence_number = self.sequence_numbers.next(true);
        let body = match bind_permanent {
            None => previous_body,
            Some(permanent) => {
                let expires_at = self.authorization.expires_at.ok_or(wire::Malformed)?;
                self.bind_body(&permanent, expires_at, message_id)
                    .map_err(|_| wire::Malformed)?
            }
        };
        self.queue_record(message_id, sequence_number, &body, true, vec![id])?;
        if let Some(pending) = self.pending.get_mut(&id) {
            pending.message_id = message_id;
            pending.sequence_number = sequence_number;
            pending.body = body;
        }
        self.by_message_id.insert(message_id, id);
        Ok(())
    }

    fn apply_rejection(&mut self, rejection: Rejection, server_message_id: i64) {
        match rejection {
            Rejection::Salt(salt) => self.authorization.server_salt = salt,
            Rejection::Time(code) => self
                .message_ids
                .recover_time_rejection(code, server_message_id),
        }
    }

    fn receive_result(&mut self, body: &[u8], now: Now) -> Result<(), wire::Malformed> {
        let request_message_id = read_i64(body, 4)?;
        let Some(&id) = self.by_message_id.get(&request_message_id) else {
            return Ok(());
        };
        let result = wire::unpack_gzip(body[12..].to_vec());
        if let Ok(result) = &result
            && self.carrier_retry(id, result, now)
        {
            return Ok(());
        }
        self.by_message_id.remove(&request_message_id);
        self.pending.remove(&id);
        self.containers
            .retain(|_, (request, _)| *request != request_message_id);
        match result {
            Ok(result) => {
                self.queue
                    .push_back(Queued::Event(Event::Result { id, body: result }));
                Ok(())
            }
            Err(_) => {
                self.queue
                    .push_back(Queued::Event(Event::MalformedResult { id }));
                Err(wire::Malformed)
            }
        }
    }

    /// A durable session answers two carrier errors itself, so its owner only
    /// ever sees a real outcome:
    ///
    /// - 503, rejected before execution: it never ran, and the server cached
    ///   the 503 under this ID, so send it again under a new one.
    /// - 504, outcome unknown: the server may still finish it and store the
    ///   real result under this ID, so ask again under the same one until the
    ///   resend window runs out (then it is released as possibly run).
    ///
    /// Returns whether the result was absorbed.
    fn carrier_retry(&mut self, id: RequestId, result: &[u8], now: Now) -> bool {
        if self.config.resend_window.is_none() {
            return false;
        }
        let Ok(Some(code)) = decode_rpc_error_code(result) else {
            return false;
        };
        let Some(pending) = self.pending.get(&id) else {
            return false;
        };
        // A bind's proof names its message ID; its owner rebuilds it instead.
        if !matches!(pending.kind, RequestKind::Invoke)
            || pending.still_running >= MAX_CARRIER_RETRIES
        {
            return false;
        }
        let delay = |attempts: u32| {
            Duration::from_millis(500 << attempts.min(4)).min(Duration::from_secs(8))
        };
        match code {
            503 => {
                let old = pending.message_id;
                let message_id = self.next_message_id(now);
                let sequence_number = self.sequence_numbers.next(true);
                self.by_message_id.remove(&old);
                self.by_message_id.insert(message_id, id);
                let pending = self.pending.get_mut(&id).expect("present");
                pending.message_id = message_id;
                pending.sequence_number = sequence_number;
                pending.transmitted = false;
                pending.still_running += 1;
                pending.resend_at = Some(now.mono.saturating_add(delay(pending.still_running)));
                true
            }
            504 => {
                let pending = self.pending.get_mut(&id).expect("present");
                pending.still_running += 1;
                pending.resend_at = Some(now.mono.saturating_add(delay(pending.still_running)));
                true
            }
            _ => false,
        }
    }
}

/// Whether a bind or other boolean result is `boolTrue`.
pub fn is_bool_true(body: &[u8]) -> bool {
    body == BOOL_TRUE.to_le_bytes()
}

fn new_carrier(rng: &mut dyn Rng, dc: i16) -> Result<ObfuscatedClientHeader, StartError> {
    let mut random_header = [0; 64];
    loop {
        rng.fill(&mut random_header);
        if is_valid_obfuscated_header(&random_header) {
            break;
        }
    }
    create_obfuscated_client_header(&random_header, dc).map_err(|_| StartError::Protocol)
}

fn placeholder_authorization() -> Authorization {
    Authorization {
        key: [0; 256],
        key_id: [0; 8],
        server_salt: 0,
        temporary: false,
        expires_at: None,
    }
}

fn temporary_key_rotation_due_at(
    server_now_seconds: i64,
    authorization: &Authorization,
    lead: Duration,
) -> bool {
    if !authorization.temporary {
        return false;
    }
    let Some(expires_at) = authorization.expires_at else {
        return true;
    };
    server_now_seconds >= i64::from(expires_at).saturating_sub(lead.as_secs() as i64)
}

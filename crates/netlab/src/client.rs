//! A client under test: the real `inline-core` connection policy ([`Link`])
//! and sync engine ([`Sync`]) composed with a session/request ledger whose
//! continuity and caller rules are configurable, so today's behaviour and the
//! candidates run the same code paths.
//!
//! Everything here is a pure state machine: [`Client::handle`] takes one input
//! at a virtual time, [`Client::poll`] drains what it wants done.

use crate::sim::{Dice, Ms};
use crate::wire::{Call, Closed, Down, KeyId, LinkId, Reply, Up};
use inline_core::link::{self, Attempt, Link, LinkConfig, Why};
use inline_core::sync::{
    self, BucketKey, OpId, Request, RequestFailure, Response, StoreOp, Sync, SyncConfig,
};
use inline_core::testing::{BucketServer, MemoryStore};
use inline_session::{Instant, SeededRng};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::time::Duration;

/// What happens to a request when its socket goes away.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Continuity {
    /// A new session per socket (today): message IDs die with the socket, so a
    /// transmitted write without app-level dedupe ends "unknown".
    PerLink,
    /// One session across sockets (MTProto): unresolved requests are resent
    /// under their original message ID, and the server's replay row answers
    /// for anything that already ran.
    Durable,
}

/// What a caller sees while there is no connection.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Callers {
    /// Calls fail at once when offline and when the socket drops (today's
    /// direct RPCs: `notConnected`, `stopped`).
    FailFast,
    /// Calls wait for an outcome across reconnects, bounded only by the
    /// caller's own deadline.
    Wait,
}

/// A client configuration.
#[derive(Clone, Debug)]
pub struct ClientConfig {
    /// Name in reports.
    pub name: String,
    /// Connection policy.
    pub link: LinkConfig,
    /// Session continuity.
    pub continuity: Continuity,
    /// Caller rules.
    pub callers: Callers,
    /// A UI read gives up after this.
    pub read_deadline: Duration,
    /// Today's V3 request timeout: a call with no result after this fails.
    pub request_timeout: Option<Duration>,
    /// Resend under the original ID only while it is this young (the server
    /// refuses IDs older than 300 s).
    pub resend_window: Duration,
    /// After a 504 on a write with no app-level dedupe, ask again under the
    /// same ID until the replay row has the real result.
    pub settle_unknown: bool,
    /// The server keys replay rows by a stable identity, so they survive a
    /// new temporary key (a proposed server change).
    pub replay_survives_rekey: bool,
    /// Sync tunables.
    pub sync: SyncConfig,
    /// The transport reports TCP and TLS milestones while connecting.
    pub milestones: bool,
    /// Negative control: tell sync about the first connection only, so it
    /// never catches up after a reconnect.
    pub skip_catch_up: bool,
}

impl ClientConfig {
    /// Whether the transport reports connect milestones to the policy.
    pub fn reports_progress(&self) -> bool {
        self.milestones
    }

    /// Today's Apple client.
    pub fn legacy() -> Self {
        Self {
            name: "legacy".into(),
            link: LinkConfig::legacy(),
            continuity: Continuity::PerLink,
            callers: Callers::FailFast,
            read_deadline: Duration::from_secs(30),
            request_timeout: Some(Duration::from_secs(45)),
            resend_window: Duration::from_secs(240),
            settle_unknown: false,
            replay_survives_rekey: false,
            sync: SyncConfig::default(),
            milestones: false,
            skip_catch_up: false,
        }
    }

    /// The candidate: durable session, waiting callers, progress liveness.
    pub fn next() -> Self {
        Self {
            name: "next".into(),
            link: LinkConfig::telegram_like(),
            continuity: Continuity::Durable,
            callers: Callers::Wait,
            read_deadline: Duration::from_secs(30),
            request_timeout: None,
            resend_window: Duration::from_secs(240),
            settle_unknown: true,
            replay_survives_rekey: false,
            sync: SyncConfig::default(),
            milestones: true,
            skip_catch_up: false,
        }
    }
}

/// User intents.
#[derive(Clone, Copy, Debug)]
pub enum Action {
    /// Send a message (deduped on its random ID; the outbox keeps it).
    Send {
        /// Intent ID.
        id: u64,
        /// Dedupe key.
        random_id: i64,
        /// Target.
        bucket: BucketKey,
    },
    /// A write without app-level dedupe (create a thread).
    Mutate {
        /// Intent ID.
        id: u64,
        /// Oracle identity.
        op: u64,
    },
    /// A read the UI waits for.
    Read {
        /// Intent ID.
        id: u64,
        /// Oracle identity.
        op: u64,
    },
}

/// How an intent ended, as the caller saw it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Outcome {
    /// Done.
    Ok,
    /// The call failed because there was no connection or the socket dropped.
    NotConnected,
    /// The call timed out (a transport timeout, not the caller's deadline).
    TimedOut,
    /// A write may or may not have run.
    Unknown,
    /// The caller's deadline passed.
    Expired,
}

/// Inputs.
#[derive(Clone, Debug)]
pub enum ClientIn {
    /// The socket's transport made progress (TCP connected, TLS done).
    Progress(LinkId),
    /// The socket's transport is up.
    Opened(LinkId),
    /// A record arrived.
    Frame(LinkId, Down),
    /// The socket closed or failed to open.
    Closed(LinkId, Closed),
    /// Network path availability changed.
    Network(bool),
    /// The route changed.
    RouteChanged,
    /// The app came forward or went back.
    Foreground(bool),
    /// The machine woke.
    Wake,
    /// A user intent.
    User(Action),
    /// Time passed.
    Timeout,
}

/// Outputs.
#[derive(Clone, Debug)]
pub enum ClientOut {
    /// Open a socket.
    Open(LinkId),
    /// Close a socket, and why.
    Close(LinkId, &'static str),
    /// Send a record.
    Send(LinkId, Up),
    /// An intent ended.
    Outcome(u64, Outcome),
    /// Updates committed to the store.
    Applied(BucketKey, Vec<i64>),
}

/// Counters.
#[derive(Clone, Debug, Default)]
pub struct ClientStats {
    /// Socket opens.
    pub opens: u64,
    /// Closes the policy decided, by reason.
    pub teardowns: BTreeMap<String, u64>,
    /// Pings sent.
    pub pings: u64,
    /// Records sent.
    pub records: u64,
    /// Requests resent under their original ID after a reconnect.
    pub resent_same_id: u64,
    /// Requests retried under a new ID.
    pub retried_new_id: u64,
    /// Sync request failures reported to the engine.
    pub sync_failures: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Class {
    Read,
    Idempotent,
    Once,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Owner {
    Sync(OpId),
    User(u64),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Queued,
    InFlight,
    Waiting(Ms),
}

#[derive(Clone, Debug)]
struct Req {
    owner: Owner,
    call: Call,
    class: Class,
    deadline: Option<Ms>,
    state: State,
    msg: Option<Msg>,
    transmitted: bool,
    sent_at: Ms,
    acked: bool,
    retries: u32,
}

#[derive(Clone, Copy, Debug)]
struct Msg {
    id: i64,
    session: i64,
    key: KeyId,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Connecting,
    KeyExchange,
    Hello,
    Ready,
}

#[derive(Clone, Copy, Debug)]
struct Socket {
    attempt: Attempt,
    link: LinkId,
    phase: Phase,
}

/// The client.
pub struct Client {
    /// Its configuration.
    pub config: ClientConfig,
    dice: Dice,
    link: Link,
    key: Option<KeyId>,
    session_id: i64,
    last_msg_id: i64,
    socket: Option<Socket>,
    link_base: LinkId,
    next_link: LinkId,
    requests: BTreeMap<u64, Req>,
    next_req: u64,
    by_msg: HashMap<i64, u64>,
    pings: HashMap<u64, Ms>,
    sync: Sync,
    sync_deadline: Option<Ms>,
    link_deadline: Option<Ms>,
    /// Durable client state.
    pub store: MemoryStore,
    awaiting: bool,
    connected_once: bool,
    pending_loss: bool,
    out: VecDeque<ClientOut>,
    now: Ms,
    /// Counters.
    pub stats: ClientStats,
}

fn instant(ms: Ms) -> Instant {
    Instant::from_millis(ms)
}

impl Client {
    /// A signed-in client with a key, offline until the network says
    /// otherwise. `link_base` keeps socket IDs unique across clients.
    pub fn new(config: ClientConfig, seed: u64, key: Option<KeyId>, link_base: LinkId) -> Self {
        let mut dice = Dice::new(seed);
        let link = Link::new(
            config.link.clone(),
            Instant::ZERO,
            Box::new(SeededRng::new(dice.u64())),
        );
        let sync = Sync::new(
            config.sync.clone(),
            Default::default(),
            Instant::ZERO,
            Box::new(SeededRng::new(dice.u64())),
        );
        let session_id = dice.u64() as i64;
        let mut client = Self {
            config,
            dice,
            link,
            key,
            session_id,
            last_msg_id: 0,
            socket: None,
            link_base,
            next_link: 1,
            requests: BTreeMap::new(),
            next_req: 1,
            by_msg: HashMap::new(),
            pings: HashMap::new(),
            sync,
            sync_deadline: None,
            link_deadline: None,
            store: MemoryStore::default(),
            awaiting: false,
            connected_once: false,
            pending_loss: false,
            out: VecDeque::new(),
            now: 0,
            stats: ClientStats::default(),
        };
        client
            .sync
            .handle_input(Instant::ZERO, sync::Input::SeedCurrent);
        client
    }

    /// Takes the next output.
    pub fn poll(&mut self) -> Option<ClientOut> {
        self.out.pop_front()
    }

    /// The next time the client needs [`ClientIn::Timeout`].
    pub fn deadline(&self) -> Option<Ms> {
        let mut deadline = self.link_deadline;
        let mut consider = |at: Option<Ms>| {
            if let Some(at) = at {
                deadline = Some(deadline.map_or(at, |current: Ms| current.min(at)));
            }
        };
        consider(self.sync_deadline);
        for req in self.requests.values() {
            consider(req.deadline);
            if let State::Waiting(at) = req.state
                && self.ready()
            {
                consider(Some(at));
            }
            if req.state == State::InFlight
                && let Some(timeout) = self.config.request_timeout
            {
                consider(Some(req.sent_at + timeout.as_millis() as Ms));
            }
        }
        deadline
    }

    /// Whether sync has nothing outstanding.
    pub fn sync_idle(&self) -> bool {
        !self.sync.is_catching_up()
    }

    /// Requests not yet resolved.
    pub fn pending(&self) -> usize {
        self.requests.len()
    }

    /// Feeds one input; `server` stands in for the store's snapshot adapter.
    pub fn handle(&mut self, now: Ms, input: ClientIn, server: &BucketServer) {
        self.now = self.now.max(now);
        match input {
            ClientIn::Progress(link) => {
                if let Some(socket) = self.socket.filter(|socket| socket.link == link) {
                    self.link_input(link::Input::Progress(socket.attempt));
                }
            }
            ClientIn::Opened(link) => self.transport_opened(link),
            ClientIn::Frame(link, down) => self.frame(link, down, server),
            ClientIn::Closed(link, closed) => self.transport_closed(link, closed, server),
            ClientIn::Network(available) => self.link_input(link::Input::Network(available)),
            ClientIn::RouteChanged => self.link_input(link::Input::RouteChanged),
            ClientIn::Foreground(foreground) => {
                self.link_input(link::Input::Want(foreground));
                if foreground {
                    self.sync_input(sync::Input::Discover, server);
                }
            }
            ClientIn::Wake => self.link_input(link::Input::Wake),
            ClientIn::User(action) => self.user(action),
            ClientIn::Timeout => {
                self.link_input(link::Input::Timeout);
                self.sync_input(sync::Input::Timeout, server);
                self.expire(server);
            }
        }
        self.pump(server);
    }

    fn user(&mut self, action: Action) {
        let (id, call, class, deadline) = match action {
            Action::Send {
                id,
                random_id,
                bucket,
            } => (
                id,
                Call::Send { random_id, bucket },
                Class::Idempotent,
                None,
            ),
            Action::Mutate { id, op } => (id, Call::Mutate { op }, Class::Once, None),
            Action::Read { id, op } => (
                id,
                Call::Read { op },
                Class::Read,
                Some(self.now + self.config.read_deadline.as_millis() as Ms),
            ),
        };
        if self.config.callers == Callers::FailFast && class == Class::Read && !self.ready() {
            self.out
                .push_back(ClientOut::Outcome(id, Outcome::NotConnected));
            return;
        }
        self.enqueue(Owner::User(id), call, class, deadline);
    }

    fn enqueue(&mut self, owner: Owner, call: Call, class: Class, deadline: Option<Ms>) {
        let id = self.next_req;
        self.next_req += 1;
        self.requests.insert(
            id,
            Req {
                owner,
                call,
                class,
                deadline,
                state: State::Queued,
                msg: None,
                transmitted: false,
                sent_at: 0,
                acked: false,
                retries: 0,
            },
        );
    }

    fn ready(&self) -> bool {
        self.socket
            .is_some_and(|socket| socket.phase == Phase::Ready)
    }

    // ---- transport -----------------------------------------------------

    fn transport_opened(&mut self, link: LinkId) {
        let Some(socket) = self.socket.as_mut().filter(|socket| socket.link == link) else {
            return;
        };
        match self.key {
            Some(key) => {
                socket.phase = Phase::Hello;
                let session = self.session_id;
                self.send(link, Up::Hello { key, session });
            }
            None => {
                socket.phase = Phase::KeyExchange;
                self.send(link, Up::KeyExchange { step: 1 });
            }
        }
    }

    fn transport_closed(&mut self, link: LinkId, closed: Closed, server: &BucketServer) {
        let Some(socket) = self.socket.filter(|socket| socket.link == link) else {
            return;
        };
        if closed == Closed::Code(4401) {
            self.key = None;
        }
        let close = match closed {
            Closed::Error => link::Close::Error,
            Closed::Code(code) => link::Close::Server(code),
        };
        self.socket = None;
        self.link_input(link::Input::Closed(socket.attempt, close));
        self.socket_lost(server);
    }

    fn frame(&mut self, link: LinkId, down: Down, server: &BucketServer) {
        let Some(socket) = self.socket.filter(|socket| socket.link == link) else {
            return;
        };
        self.link_input(link::Input::Data(socket.attempt));
        match down {
            Down::KeyExchange { key: None } => {
                self.link_input(link::Input::Progress(socket.attempt));
                self.send(link, Up::KeyExchange { step: 2 });
            }
            Down::KeyExchange { key: Some(key) } => {
                self.key = Some(key);
                if let Some(socket) = self.socket.as_mut() {
                    socket.phase = Phase::Hello;
                }
                let session = self.session_id;
                self.send(link, Up::Hello { key, session });
            }
            Down::NewSession => {
                if let Some(socket) = self.socket.as_mut() {
                    socket.phase = Phase::Ready;
                }
                self.link_input(link::Input::Opened(socket.attempt));
                if !self.config.skip_catch_up || !self.connected_once {
                    self.connected_once = true;
                    self.sync_input(sync::Input::Connected, server);
                }
            }
            Down::Ack { msg_id } => {
                if let Some(req) = self
                    .by_msg
                    .get(&msg_id)
                    .and_then(|id| self.requests.get_mut(id))
                    && !req.acked
                {
                    req.acked = true;
                    let rtt = self.now.saturating_sub(req.sent_at);
                    self.link_input(link::Input::RoundTrip(
                        socket.attempt,
                        Duration::from_millis(rtt),
                    ));
                }
            }
            Down::Pong { id } => {
                if let Some(sent) = self.pings.remove(&id) {
                    let rtt = self.now.saturating_sub(sent);
                    self.link_input(link::Input::RoundTrip(
                        socket.attempt,
                        Duration::from_millis(rtt),
                    ));
                }
            }
            Down::Push(update) => self.sync_input(sync::Input::Live(vec![*update]), server),
            Down::Result { msg_id, reply } => self.result(msg_id, reply, server),
            Down::StillRunning { msg_id } => {
                if let Some(id) = self.by_msg.get(&msg_id).copied()
                    && let Some(req) = self.requests.get_mut(&id)
                {
                    req.retries += 1;
                    let wait = 1_000u64 << req.retries.min(4);
                    req.state = State::Waiting(self.now + wait);
                }
            }
            Down::BadMsg { msg_id, .. } => {
                if let Some(id) = self.by_msg.remove(&msg_id)
                    && let Some(req) = self.requests.get_mut(&id)
                {
                    req.msg = None;
                    req.state = State::Queued;
                }
            }
        }
    }

    fn result(&mut self, msg_id: i64, reply: Reply, server: &BucketServer) {
        let Some(id) = self.by_msg.get(&msg_id).copied() else {
            return;
        };
        let Some(req) = self.requests.get_mut(&id) else {
            return;
        };
        match reply {
            Reply::Error(503) => {
                // Rejected before execution, and cached under this ID: it
                // never ran (a write is only ever sent under one ID), so retry
                // under a new one.
                self.by_msg.remove(&msg_id);
                req.msg = None;
                req.transmitted = false;
                req.retries += 1;
                req.state = State::Waiting(self.now + 1_000 * u64::from(req.retries.min(5)));
            }
            Reply::Error(_) => {
                // 504: the outcome is unknown.
                if req.class != Class::Once {
                    self.by_msg.remove(&msg_id);
                    req.msg = None;
                    req.retries += 1;
                    req.state = State::Waiting(self.now + 1_000);
                } else if self.config.settle_unknown
                    && self.config.continuity == Continuity::Durable
                {
                    // Ask again under the same ID: once the server finishes,
                    // its replay row holds the real result.
                    req.retries += 1;
                    req.state = State::Waiting(self.now + 2_000 * u64::from(req.retries.min(8)));
                } else {
                    self.finish(id, Outcome::Unknown, server);
                }
            }
            reply => {
                let req = self.requests.remove(&id).expect("present");
                self.by_msg.remove(&msg_id);
                match req.owner {
                    Owner::User(action) => {
                        if let Reply::Sent(update) = &reply {
                            self.sync_input(sync::Input::Live(vec![(**update).clone()]), server);
                        }
                        self.out.push_back(ClientOut::Outcome(action, Outcome::Ok));
                    }
                    Owner::Sync(op) => {
                        let response = match reply {
                            Reply::UpdatesState(result) => Ok(Response::UpdatesState(result)),
                            Reply::Updates(result) => Ok(Response::Updates(result)),
                            _ => Err(RequestFailure::Transient),
                        };
                        self.sync_input(sync::Input::Response(op, response), server);
                    }
                }
            }
        }
    }

    fn finish(&mut self, id: u64, outcome: Outcome, server: &BucketServer) {
        let Some(req) = self.requests.remove(&id) else {
            return;
        };
        if let Some(msg) = req.msg {
            self.by_msg.remove(&msg.id);
        }
        match req.owner {
            Owner::User(action) => self.out.push_back(ClientOut::Outcome(action, outcome)),
            Owner::Sync(op) => {
                self.stats.sync_failures += 1;
                self.sync_input(
                    sync::Input::Response(op, Err(RequestFailure::Transient)),
                    server,
                );
            }
        }
    }

    /// The socket is gone: decide each request's fate.
    fn socket_lost(&mut self, server: &BucketServer) {
        self.pings.clear();
        self.awaiting = false;
        // Sync forgets its requests and asks again after `Connected`.
        let sync_reqs: Vec<u64> = self
            .requests
            .iter()
            .filter(|(_, req)| matches!(req.owner, Owner::Sync(_)))
            .map(|(id, _)| *id)
            .collect();
        for id in sync_reqs {
            if let Some(req) = self.requests.remove(&id)
                && let Some(msg) = req.msg
            {
                self.by_msg.remove(&msg.id);
            }
        }
        if !self.config.skip_catch_up {
            self.sync_input(sync::Input::Disconnected, server);
        }
        if self.config.continuity == Continuity::PerLink {
            // A new socket means a new session.
            self.session_id = self.dice.u64() as i64;
        }
        let ids: Vec<u64> = self.requests.keys().copied().collect();
        for id in ids {
            let req = &self.requests[&id];
            if req.state != State::InFlight {
                continue;
            }
            let fail_fast_read =
                self.config.callers == Callers::FailFast && req.class == Class::Read;
            if fail_fast_read {
                self.finish(id, Outcome::NotConnected, server);
            } else if let Some(req) = self.requests.get_mut(&id) {
                req.state = State::Queued;
            }
        }
    }

    // ---- dispatch ------------------------------------------------------

    fn pump(&mut self, server: &BucketServer) {
        for _ in 0..1_000 {
            let mut progressed = self.drain_link();
            if std::mem::take(&mut self.pending_loss) {
                self.socket_lost(server);
                progressed = true;
            }
            progressed |= self.drain_sync(server);
            progressed |= self.dispatch(server);
            progressed |= self.report_awaiting();
            if !progressed {
                return;
            }
        }
        panic!("client pump did not settle");
    }

    fn dispatch(&mut self, server: &BucketServer) -> bool {
        let Some(socket) = self.socket.filter(|socket| socket.phase == Phase::Ready) else {
            return false;
        };
        let key = self.key.expect("a ready socket has a key");
        let mut progressed = false;
        let ids: Vec<u64> = self.requests.keys().copied().collect();
        for id in ids {
            let Some(req) = self.requests.get(&id) else {
                continue;
            };
            let due = match req.state {
                State::Queued => true,
                State::Waiting(at) => at <= self.now,
                State::InFlight => false,
            };
            if !due {
                continue;
            }
            let reusable = req.msg.filter(|msg| {
                self.config.continuity == Continuity::Durable
                    && msg.session == self.session_id
                    && (msg.key == key || self.config.replay_survives_rekey)
                    && self.now.saturating_sub((msg.id >> 22) as Ms)
                        < self.config.resend_window.as_millis() as Ms
            });
            let msg_id = match reusable {
                Some(msg) => {
                    self.stats.resent_same_id += 1;
                    msg.id
                }
                None => {
                    if req.transmitted && req.class == Class::Once {
                        // It may have run and nothing can tell us.
                        self.finish(id, Outcome::Unknown, server);
                        progressed = true;
                        continue;
                    }
                    if req.transmitted {
                        self.stats.retried_new_id += 1;
                    }
                    if let Some(old) = req.msg {
                        self.by_msg.remove(&old.id);
                    }
                    self.next_msg_id()
                }
            };
            let call = {
                let req = self.requests.get_mut(&id).expect("present");
                req.msg = Some(Msg {
                    id: msg_id,
                    session: self.session_id,
                    key,
                });
                req.state = State::InFlight;
                req.transmitted = true;
                req.acked = false;
                req.sent_at = self.now;
                req.call.clone()
            };
            self.by_msg.insert(msg_id, id);
            self.send(socket.link, Up::Rpc { msg_id, call });
            progressed = true;
        }
        progressed
    }

    fn next_msg_id(&mut self) -> i64 {
        let candidate = ((self.now as i64) << 22) | 4;
        self.last_msg_id = candidate.max(self.last_msg_id + 4);
        self.last_msg_id
    }

    fn expire(&mut self, server: &BucketServer) {
        let now = self.now;
        let ids: Vec<(u64, Outcome)> = self
            .requests
            .iter()
            .filter_map(|(id, req)| {
                if req.deadline.is_some_and(|at| at <= now) {
                    return Some((*id, Outcome::Expired));
                }
                let timeout = self.config.request_timeout?;
                (req.state == State::InFlight && req.sent_at + timeout.as_millis() as Ms <= now)
                    .then_some((*id, Outcome::TimedOut))
            })
            .collect();
        for (id, outcome) in ids {
            let outcome = match (outcome, self.requests[&id].class) {
                (Outcome::TimedOut, Class::Once) => Outcome::Unknown,
                (outcome, _) => outcome,
            };
            self.finish(id, outcome, server);
        }
    }

    fn report_awaiting(&mut self) -> bool {
        let Some(socket) = self.socket.filter(|socket| socket.phase == Phase::Ready) else {
            return false;
        };
        let awaiting = !self.pings.is_empty()
            || self
                .requests
                .values()
                .any(|req| req.state == State::InFlight && !req.acked);
        if awaiting != self.awaiting {
            self.awaiting = awaiting;
            self.link.handle_input(
                instant(self.now),
                link::Input::Awaiting(socket.attempt, awaiting),
            );
            self.drain_link();
            return true;
        }
        false
    }

    // ---- the link policy ----------------------------------------------

    fn link_input(&mut self, input: link::Input) {
        self.link.handle_input(instant(self.now), input);
        self.drain_link();
    }

    fn drain_link(&mut self) -> bool {
        let mut progressed = false;
        loop {
            match self.link.poll_output() {
                link::Output::Open(attempt) => {
                    let link = self.link_base + self.next_link;
                    self.next_link += 1;
                    self.socket = Some(Socket {
                        attempt,
                        link,
                        phase: Phase::Connecting,
                    });
                    self.stats.opens += 1;
                    self.out.push_back(ClientOut::Open(link));
                    progressed = true;
                }
                link::Output::Close(attempt, why) => {
                    *self
                        .stats
                        .teardowns
                        .entry(why_name(why).into())
                        .or_default() += 1;
                    if let Some(socket) = self.socket.filter(|socket| socket.attempt == attempt) {
                        self.out
                            .push_back(ClientOut::Close(socket.link, why_name(why)));
                        self.socket = None;
                        self.pending_loss = true;
                    }
                    progressed = true;
                }
                link::Output::Ping(attempt) => {
                    if let Some(socket) = self
                        .socket
                        .filter(|socket| socket.attempt == attempt && socket.phase == Phase::Ready)
                    {
                        let id = self.dice.u64();
                        self.pings.insert(id, self.now);
                        self.stats.pings += 1;
                        self.send(socket.link, Up::Ping { id });
                    }
                }
                link::Output::Status(_) => {}
                link::Output::Timeout(deadline) => {
                    self.link_deadline = deadline.map(Instant::as_millis);
                    return progressed;
                }
            }
        }
    }

    // ---- sync ----------------------------------------------------------

    fn sync_input(&mut self, input: sync::Input, server: &BucketServer) {
        self.sync.handle_input(instant(self.now), input);
        self.drain_sync(server);
    }

    fn drain_sync(&mut self, server: &BucketServer) -> bool {
        let mut progressed = false;
        loop {
            match self.sync.poll_output() {
                sync::Output::Request(op, request) => {
                    let call = match request {
                        Request::GetUpdatesState(input) => Call::UpdatesState(input),
                        Request::GetUpdates(input) => Call::Updates(input),
                    };
                    self.enqueue(Owner::Sync(op), call, Class::Read, None);
                    progressed = true;
                }
                sync::Output::Store(op, write) => {
                    let result = self.store.execute(&write, server);
                    if let (
                        StoreOp::Apply {
                            bucket, updates, ..
                        },
                        sync::StoreResult::Committed { .. },
                    ) = (&write, result)
                    {
                        let seqs = updates
                            .iter()
                            .filter_map(|update| update.seq.map(i64::from))
                            .collect();
                        self.out.push_back(ClientOut::Applied(*bucket, seqs));
                    }
                    self.sync
                        .handle_input(instant(self.now), sync::Input::Stored(op, result));
                    progressed = true;
                }
                sync::Output::Event(_) => {}
                sync::Output::Timeout(deadline) => {
                    self.sync_deadline = deadline.map(Instant::as_millis);
                    return progressed;
                }
            }
        }
    }

    fn send(&mut self, link: LinkId, up: Up) {
        self.stats.records += 1;
        self.out.push_back(ClientOut::Send(link, up));
    }
}

fn why_name(why: Why) -> &'static str {
    match why {
        Why::ConnectTimeout => "connect_timeout",
        Why::Unresponsive => "unresponsive",
        Why::PingTimeout => "ping_timeout",
        Why::RouteChanged => "route_changed",
        Why::NetworkLost => "network_lost",
        Why::NotWanted => "not_wanted",
    }
}

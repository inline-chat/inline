//! A client under test: the real [`Core`] over a model of the wire.
//!
//! [`Core`] is the code that ships. The wire below it stands in for the V3
//! session: keys, message IDs, same-ID resends inside the replay window, and
//! what 503, 504 and "still running" mean. Around it sits a host like a real
//! one: a database that commits one write at a time and takes its time, saved
//! records for queued work, and a process that can be killed at any moment.
//!
//! Everything here is pure: [`Client::handle`] takes one input at a virtual
//! time, [`Client::poll`] drains what it wants done.

use crate::sim::{Dice, Ms};
use crate::wire::{Call, Closed, Down, KeyId, LinkId, Reply, Up};
use inline_core::calls::{self, CallId, Class, Replay};
use inline_core::client::{Answer, CallOptions, Config, Input, Output, Status, WaitEnd, WaitId};
use inline_core::link::{self, Attempt, Close, Why};
use inline_core::outbox::{Item, ItemId, Settlement};
use inline_core::sync::{BucketKey, ChatPeer, OpId, StoreOp, StoreResult};
use inline_core::testing::trace::Traced;
use inline_core::testing::{BucketServer, EPOCH, MemoryStore};
use inline_protocol::proto;
use inline_session::Instant;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::time::Duration;

/// A client configuration.
#[derive(Clone, Debug)]
pub struct ClientConfig {
    /// Name in reports.
    pub name: String,
    /// The core's tunables.
    pub core: Config,
    /// The wire keeps its session, and with it its message IDs, across links
    /// (V3). Without it every closed link releases its calls (V2).
    pub durable: bool,
    /// A UI read gives up after this.
    pub read_deadline: Duration,
    /// Resend under the original ID only while it is this young (the server
    /// refuses IDs older than 300 s).
    pub resend_window: Duration,
    /// Messages of one chat follow each other without waiting for answers, as
    /// a server that runs a chat's requests in order would allow.
    pub ordered: bool,
    /// Longest a database commit takes.
    pub commit_ms: Ms,
    /// Share of commits that fail for a passing reason, in permille.
    pub commit_fails: u64,
    /// Negative control: the core never hears that a link was replaced, so it
    /// never catches up after a reconnect.
    pub skip_catch_up: bool,
    /// Write down every step of the core.
    pub record: bool,
}

impl ClientConfig {
    /// What ships on V3.
    pub fn v3() -> Self {
        Self {
            name: "v3".into(),
            core: Config::default(),
            durable: true,
            read_deadline: Duration::from_secs(30),
            resend_window: Duration::from_secs(240),
            ordered: false,
            commit_ms: 40,
            commit_fails: 5,
            skip_catch_up: false,
            record: false,
        }
    }

    /// What ships on V2: no acks, no session across links.
    pub fn v2() -> Self {
        Self {
            name: "v2".into(),
            durable: false,
            ..Self::v3()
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

impl Action {
    /// Its intent ID.
    pub fn id(&self) -> u64 {
        match self {
            Action::Send { id, .. } | Action::Mutate { id, .. } | Action::Read { id, .. } => *id,
        }
    }
}

/// How an intent ended, as the caller saw it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Outcome {
    /// Done.
    Ok,
    /// The server said no.
    Rejected,
    /// A write may or may not have run.
    Unknown,
    /// The caller's deadline passed.
    Expired,
    /// The process that waited is gone.
    Killed,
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
    /// The process died and started again.
    Killed,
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
    /// Work queued for a user that ended without the server's word.
    pub waits_lost: u64,
}

/// Saved work, as a real host keeps it on disk.
#[derive(Clone, Copy, Debug)]
struct Saved {
    action: Action,
    maybe_sent: bool,
}

/// The client: a host process around a [`Core`] and a [`Wire`].
pub struct Client {
    /// Its configuration.
    pub config: ClientConfig,
    core: Traced,
    /// Finished recordings: one per process life.
    recordings: Vec<String>,
    wire: Wire,
    now: Ms,
    dice: Dice,
    next_seed: u64,
    core_deadline: Option<Ms>,
    status: Status,

    /// Durable client state.
    pub store: MemoryStore,
    /// Database work, one at a time: when the one in front commits.
    writes: VecDeque<(OpId, StoreOp)>,
    commit_at: Option<Ms>,
    /// Durable queued work, by intent.
    saved: BTreeMap<u64, Saved>,

    items: HashMap<ItemId, u64>,
    reads: HashMap<CallId, u64>,
    /// Results being applied, by the wait that ends when they are durable.
    applying: HashMap<WaitId, ItemId>,

    out: VecDeque<ClientOut>,
    /// Counters.
    pub stats: ClientStats,
}

impl Client {
    /// A client that holds `key` already, naming sockets from `link_base`.
    pub fn new(config: ClientConfig, seed: u64, key: Option<KeyId>, link_base: LinkId) -> Self {
        let mut dice = Dice::new(seed);
        // An account that has synced before: the server lists what changed
        // since a checkpoint, and nothing to a client that has none.
        let store = MemoryStore {
            last_sync_date: EPOCH,
            ..MemoryStore::default()
        };
        let core = Traced::new(
            config.core.clone(),
            store.restored(),
            Instant::ZERO,
            dice.u64(),
            config.record,
        );
        let wire = Wire::new(&config, dice.fork(), key, link_base);
        let mut client = Self {
            core,
            recordings: Vec::new(),
            wire,
            now: 0,
            next_seed: dice.u64(),
            dice,
            core_deadline: None,
            status: Status {
                link: link::Status::Idle,
                catching_up: false,
            },
            store,
            writes: VecDeque::new(),
            commit_at: None,
            saved: BTreeMap::new(),
            items: HashMap::new(),
            reads: HashMap::new(),
            applying: HashMap::new(),
            out: VecDeque::new(),
            stats: ClientStats::default(),
            config,
        };
        client.core_in(Input::SignedIn(true));
        client
    }

    /// What happened to each core this client ran, if it records.
    pub fn recordings(&self) -> Vec<String> {
        let mut all = self.recordings.clone();
        all.extend(self.core.finish(&self.config.name));
        all
    }

    /// Takes the next output.
    pub fn poll(&mut self) -> Option<ClientOut> {
        self.out.pop_front()
    }

    /// When the client wants to run again.
    pub fn deadline(&self) -> Option<Ms> {
        [self.core_deadline, self.commit_at, self.wire.deadline()]
            .into_iter()
            .flatten()
            .min()
    }

    /// Whether nothing is being caught up.
    pub fn sync_idle(&self) -> bool {
        !self.status.catching_up && self.writes.is_empty()
    }

    /// Work not finished.
    pub fn pending(&self) -> usize {
        self.core.core().open_work() + self.saved.len()
    }

    /// One line about its state, for a failing run.
    pub fn describe(&self) -> String {
        format!(
            "{:?} wire {} saved {:?} writes {} applying {}",
            self.status,
            self.wire.describe(),
            self.saved.keys().collect::<Vec<_>>(),
            self.writes.len(),
            self.applying.len(),
        )
    }

    /// Feeds one input. `server` stands for the snapshots a repair reads.
    pub fn handle(&mut self, now: Ms, input: ClientIn, server: &BucketServer) {
        self.now = now;
        match input {
            ClientIn::Progress(link) => {
                if let Some(attempt) = self.wire.attempt(link) {
                    self.core_in(Input::Progress(attempt));
                }
            }
            ClientIn::Opened(link) => self.wire_in(|wire| wire.opened(link)),
            ClientIn::Frame(link, down) => self.wire_in(|wire| wire.frame(now, link, down)),
            ClientIn::Closed(link, closed) => self.wire_in(|wire| wire.closed(link, closed)),
            ClientIn::Network(available) => self.core_in(Input::Network(available)),
            ClientIn::RouteChanged => self.core_in(Input::RouteChanged),
            ClientIn::Foreground(front) => self.core_in(Input::Foreground(front)),
            ClientIn::Wake => self.core_in(Input::Wake),
            ClientIn::Killed => self.killed(),
            ClientIn::User(action) => self.user(action),
            ClientIn::Timeout => {
                if self.commit_at.is_some_and(|at| at <= now) {
                    self.commit(server);
                }
                if self.wire.deadline().is_some_and(|at| at <= now) {
                    self.wire_in(|wire| wire.timeout(now));
                }
                if self.core_deadline.is_some_and(|at| at <= now) {
                    self.core_in(Input::Timeout);
                }
            }
        }
    }

    // ---- the host -----------------------------------------------------------

    fn user(&mut self, action: Action) {
        match action {
            Action::Read { id, op } => {
                let options = CallOptions {
                    class: Class::Direct,
                    replay: Replay::Read,
                    timeout: Some(self.config.read_deadline),
                };
                let call = self.core.call(self.instant(), read_request(op), options);
                self.reads.insert(call, id);
                self.drain();
            }
            Action::Send { .. } | Action::Mutate { .. } => {
                let saved = Saved {
                    action,
                    maybe_sent: false,
                };
                self.saved.insert(action.id(), saved);
                self.submit(saved);
            }
        }
    }

    fn submit(&mut self, saved: Saved) {
        let item = match saved.action {
            Action::Send { bucket, .. } => Item {
                lane: Some(format!("{bucket:?}")),
                pipelined: true,
                replay: Replay::Safe,
                maybe_sent: saved.maybe_sent,
                ..Item::default()
            },
            _ => Item {
                maybe_sent: saved.maybe_sent,
                ..Item::default()
            },
        };
        let id = self.core.submit(self.instant(), item);
        self.items.insert(id, saved.action.id());
        self.drain();
    }

    /// The process dies: memory is gone, disk stays, sockets close.
    fn killed(&mut self) {
        if let Some(link) = self.wire.drop_socket() {
            self.out.push_back(ClientOut::Close(link, "killed"));
        }
        for (_, id) in self.reads.drain() {
            self.out.push_back(ClientOut::Outcome(id, Outcome::Killed));
        }
        self.items.clear();
        self.applying.clear();
        self.writes.clear();
        self.commit_at = None;
        self.next_seed = self.next_seed.wrapping_add(1);
        self.recordings.extend(self.core.finish(&self.config.name));
        self.core = Traced::new(
            self.config.core.clone(),
            self.store.restored(),
            self.instant(),
            self.next_seed,
            self.config.record,
        );
        self.wire.restarted();
        for saved in self.saved.values().copied().collect::<Vec<_>>() {
            self.submit(saved);
        }
        self.core_in(Input::SignedIn(true));
    }

    fn commit(&mut self, server: &BucketServer) {
        self.commit_at = None;
        let Some((op, write)) = self.writes.pop_front() else {
            return;
        };
        self.schedule_commit();
        let failed = self.dice.chance(self.config.commit_fails as f64 / 1_000.0);
        let result = if failed {
            StoreResult::Failed { permanent: false }
        } else {
            self.store.execute(&write, server)
        };
        if let (
            StoreOp::Apply {
                bucket, updates, ..
            },
            StoreResult::Committed { .. },
        ) = (&write, result)
        {
            let seqs = updates
                .iter()
                .filter_map(|update| update.seq.map(i64::from))
                .collect();
            self.out.push_back(ClientOut::Applied(*bucket, seqs));
        }
        self.core_in(Input::Stored(op, result));
    }

    fn schedule_commit(&mut self) {
        if self.commit_at.is_none() && !self.writes.is_empty() {
            self.commit_at = Some(self.now + self.dice.range(0, self.config.commit_ms));
        }
    }

    // ---- the core -----------------------------------------------------------

    fn instant(&self) -> Instant {
        Instant::from_millis(self.now)
    }

    fn core_in(&mut self, input: Input) {
        self.core.handle_input(self.instant(), input);
        self.drain();
    }

    fn wire_in(&mut self, act: impl FnOnce(&mut Wire)) {
        act(&mut self.wire);
        self.drain();
    }

    /// Runs the core's outputs and the wire's events until both are dry.
    fn drain(&mut self) {
        for _ in 0..100_000 {
            if let Some(event) = self.wire.events.pop_front() {
                if !(self.config.skip_catch_up && self.wire.sessions > 1)
                    || !matches!(event, Input::Updates(_))
                {
                    self.core.handle_input(self.instant(), event);
                }
                continue;
            }
            match self.core.poll_output() {
                Output::Timeout(deadline) => {
                    self.core_deadline = deadline.map(Instant::as_millis);
                    self.stats.resent_same_id = self.wire.resent;
                    self.out.extend(
                        self.wire
                            .out
                            .drain(..)
                            .map(|(link, up)| ClientOut::Send(link, up)),
                    );
                    return;
                }
                output => self.act(output),
            }
        }
        panic!("the client did not settle: {}", self.describe());
    }

    fn act(&mut self, output: Output) {
        let now = self.now;
        // Records leave in the order they were made.
        self.out.extend(
            self.wire
                .out
                .drain(..)
                .map(|(link, up)| ClientOut::Send(link, up)),
        );
        match output {
            Output::Open(attempt) => {
                let link = self.wire.open(attempt);
                self.stats.opens += 1;
                self.out.push_back(ClientOut::Open(link));
            }
            Output::Close(attempt, why) => {
                let why = why_name(why);
                *self.stats.teardowns.entry(why.into()).or_default() += 1;
                if let Some(link) = self.wire.close(attempt) {
                    self.out.push_back(ClientOut::Close(link, why));
                }
            }
            Output::Ping(attempt) => {
                self.stats.pings += 1;
                self.wire.ping(attempt);
            }
            Output::Send(call, request) => {
                self.stats.records += 1;
                self.wire.send(now, call, &request);
            }
            Output::Forget(call) => self.wire.forget(call),
            Output::Finished(call, outcome) => {
                let id = self.reads.remove(&call).expect("a read");
                let outcome = match outcome {
                    calls::Outcome::Answered(Ok(_)) => Outcome::Ok,
                    calls::Outcome::Expired { .. } => Outcome::Expired,
                    _ => Outcome::Rejected,
                };
                self.out.push_back(ClientOut::Outcome(id, outcome));
            }
            Output::Store(op, write) => {
                self.writes.push_back((op, write));
                self.schedule_commit();
            }
            Output::Prepare(item) => {
                let saved = self
                    .items
                    .get(&item)
                    .and_then(|id| self.saved.get_mut(id))
                    .expect("prepared work is saved");
                saved.maybe_sent = true;
                let request = item_request(saved.action);
                self.core
                    .handle_input(self.instant(), Input::Prepared(item, Some(request)));
            }
            Output::Apply(item, result) => {
                let updates = result_updates(result);
                if updates.is_empty() {
                    self.core.handle_input(self.instant(), Input::Applied(item));
                } else {
                    let wait = self.core.apply(self.instant(), updates, None);
                    self.applying.insert(wait, item);
                }
            }
            Output::Reached(wait, end) => {
                if end != WaitEnd::Reached {
                    self.stats.waits_lost += 1;
                }
                if let Some(item) = self.applying.remove(&wait) {
                    self.core.handle_input(self.instant(), Input::Applied(item));
                }
            }
            Output::Unsent(item) => {
                if let Some(id) = self.items.get(&item)
                    && let Some(saved) = self.saved.get_mut(id)
                {
                    saved.maybe_sent = false;
                }
            }
            Output::Settled(item, settlement) => {
                let id = self.items.remove(&item).expect("a known item");
                self.saved.remove(&id);
                let outcome = match settlement {
                    Settlement::Done => Outcome::Ok,
                    Settlement::Unknown => Outcome::Unknown,
                    Settlement::Rejected(_) => Outcome::Rejected,
                    Settlement::Expired | Settlement::Cancelled | Settlement::Unprepared => {
                        Outcome::Expired
                    }
                };
                self.out.push_back(ClientOut::Outcome(id, outcome));
            }
            Output::Status(status) => self.status = status,
            Output::Problem { .. } => {}
            Output::Timeout(_) => unreachable!("handled by the drain"),
        }
    }
}

// ---- the wire -------------------------------------------------------------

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

#[derive(Clone, Debug)]
struct Request {
    call: Call,
    msg_id: i64,
    key: KeyId,
    /// Its bytes went out at least once.
    sent: bool,
    /// Ask again under the same ID then.
    ask_at: Option<Ms>,
    asked: u32,
}

/// A model of the V3 session (or of V2, without continuity): it maps calls to
/// message IDs and keeps the promises of the wire contract in
/// [`inline_core::client`].
struct Wire {
    durable: bool,
    ordered: bool,
    window: Ms,
    dice: Dice,
    key: Option<KeyId>,
    session: i64,
    last_msg_id: i64,
    socket: Option<Socket>,
    link_base: LinkId,
    links: u64,
    sessions: u64,
    requests: BTreeMap<CallId, Request>,
    by_msg: HashMap<i64, CallId>,
    pings: BTreeSet<u64>,
    /// V2 has no acks. A ping right behind the requests stands in: the server
    /// answers it as soon as it read that far. The calls its pong will ack,
    /// and the calls sent since.
    probed: Option<(u64, Vec<CallId>)>,
    unprobed: Vec<CallId>,
    resent: u64,
    events: VecDeque<Input>,
    out: Vec<(LinkId, Up)>,
}

impl Wire {
    fn new(config: &ClientConfig, mut dice: Dice, key: Option<KeyId>, link_base: LinkId) -> Self {
        Self {
            durable: config.durable,
            ordered: config.ordered,
            window: config.resend_window.as_millis() as Ms,
            key,
            session: dice.u64() as i64,
            dice,
            last_msg_id: 0,
            socket: None,
            link_base,
            links: 0,
            sessions: 0,
            requests: BTreeMap::new(),
            by_msg: HashMap::new(),
            pings: BTreeSet::new(),
            probed: None,
            unprobed: Vec::new(),
            resent: 0,
            events: VecDeque::new(),
            out: Vec::new(),
        }
    }

    fn describe(&self) -> String {
        format!("{:?} requests {:?}", self.socket, self.requests)
    }

    /// A new process keeps the key (it is on disk) and starts a new session.
    fn restarted(&mut self) {
        self.requests.clear();
        self.by_msg.clear();
        self.pings.clear();
        self.probed = None;
        self.unprobed.clear();
        self.events.clear();
        self.out.clear();
        self.session = self.dice.u64() as i64;
    }

    fn drop_socket(&mut self) -> Option<LinkId> {
        self.socket.take().map(|socket| socket.link)
    }

    fn attempt(&self, link: LinkId) -> Option<Attempt> {
        self.socket
            .filter(|socket| socket.link == link)
            .map(|socket| socket.attempt)
    }

    fn open(&mut self, attempt: Attempt) -> LinkId {
        let link = self.link_base + self.links;
        self.links += 1;
        self.socket = Some(Socket {
            attempt,
            link,
            phase: Phase::Connecting,
        });
        link
    }

    fn close(&mut self, attempt: Attempt) -> Option<LinkId> {
        let socket = self.socket.filter(|socket| socket.attempt == attempt)?;
        self.lost();
        Some(socket.link)
    }

    /// The link is gone; a wire without continuity lets go of its calls.
    fn lost(&mut self) {
        self.socket = None;
        self.pings.clear();
        self.probed = None;
        self.unprobed.clear();
        if !self.durable {
            self.session = self.dice.u64() as i64;
            for call in self.requests.keys().copied().collect::<Vec<_>>() {
                self.release(call);
            }
        }
    }

    fn release(&mut self, call: CallId) {
        if let Some(request) = self.requests.remove(&call) {
            self.by_msg.remove(&request.msg_id);
            self.events.push_back(Input::Released {
                call,
                transmitted: request.sent,
            });
        }
    }

    fn forget(&mut self, call: CallId) {
        if let Some(request) = self.requests.remove(&call) {
            self.by_msg.remove(&request.msg_id);
        }
    }

    fn opened(&mut self, link: LinkId) {
        let key = self.key;
        let Some(socket) = self.socket.as_mut().filter(|socket| socket.link == link) else {
            return;
        };
        let up = match key {
            Some(key) => {
                socket.phase = Phase::Hello;
                Up::Hello {
                    key,
                    session: self.session,
                }
            }
            None => {
                socket.phase = Phase::KeyExchange;
                Up::KeyExchange { step: 1 }
            }
        };
        let attempt = socket.attempt;
        self.out.push((link, up));
        self.events.push_back(Input::Progress(attempt));
    }

    fn closed(&mut self, link: LinkId, closed: Closed) {
        let Some(attempt) = self.attempt(link) else {
            return;
        };
        let close = match closed {
            Closed::Error => Close::Error,
            // Every deploy forgets temporary keys.
            Closed::Code(4401) => {
                self.key = None;
                Close::KeyLost
            }
            Closed::Code(code) => Close::Server(code),
        };
        self.lost();
        self.events.push_back(Input::Closed(attempt, close));
    }

    fn frame(&mut self, now: Ms, link: LinkId, down: Down) {
        let Some(socket) = self.socket.filter(|socket| socket.link == link) else {
            return;
        };
        if socket.phase == Phase::Ready {
            self.events.push_back(Input::Heard(socket.attempt));
        }
        match down {
            Down::KeyExchange { key: None } => {
                self.out.push((link, Up::KeyExchange { step: 2 }));
                self.events.push_back(Input::Progress(socket.attempt));
            }
            Down::KeyExchange { key: Some(key) } => {
                self.key = Some(key);
                self.opened(link);
            }
            Down::NewSession => self.ready(now, socket),
            Down::Ack { msg_id } => {
                if let Some(call) = self.by_msg.get(&msg_id)
                    && self.durable
                {
                    self.events.push_back(Input::Acked(*call));
                }
            }
            Down::Result { msg_id, reply } => self.result(now, msg_id, reply),
            Down::StillRunning { msg_id } => self.ask_later(now, msg_id),
            Down::BadMsg { msg_id, .. } => {
                if let Some(call) = self.by_msg.get(&msg_id).copied() {
                    self.release(call);
                }
            }
            Down::Push(update) => self.events.push_back(Input::Updates(vec![*update])),
            Down::Pong { id } if self.probed.as_ref().is_some_and(|(probe, _)| *probe == id) => {
                if let Some((_, calls)) = self.probed.take() {
                    self.events.extend(calls.into_iter().map(Input::Acked));
                }
                self.probe();
            }
            Down::Pong { id } => {
                self.pings.remove(&id);
                if self.pings.is_empty() {
                    self.events.push_back(Input::Pong(socket.attempt));
                }
            }
        }
    }

    fn ready(&mut self, now: Ms, socket: Socket) {
        self.sessions += 1;
        if let Some(current) = &mut self.socket {
            current.phase = Phase::Ready;
        }
        // Whatever cannot go out again under its own ID is let go first.
        let key = self.key;
        let stale: Vec<CallId> = self
            .requests
            .iter()
            .filter(|(_, request)| {
                Some(request.key) != key
                    || now.saturating_sub((request.msg_id >> 22) as Ms) >= self.window
            })
            .map(|(call, _)| *call)
            .collect();
        for call in stale {
            self.release(call);
        }
        self.events.push_back(Input::Ready {
            attempt: socket.attempt,
            ordered: self.ordered,
        });
        self.events.push_back(Input::Heard(socket.attempt));
        for call in self.requests.keys().copied().collect::<Vec<_>>() {
            self.resent += 1;
            self.transmit(call);
        }
    }

    fn send(&mut self, now: Ms, call: CallId, request: &proto::RpcCall) {
        let key = self.key.expect("a ready wire has a key");
        let candidate = ((now as i64) << 22) | 4;
        self.last_msg_id = candidate.max(self.last_msg_id + 4);
        self.by_msg.insert(self.last_msg_id, call);
        self.requests.insert(
            call,
            Request {
                call: model_call(request),
                msg_id: self.last_msg_id,
                key,
                sent: false,
                ask_at: None,
                asked: 0,
            },
        );
        self.transmit(call);
        if !self.durable {
            self.unprobed.push(call);
            self.probe();
        }
    }

    fn probe(&mut self) {
        if self.probed.is_none()
            && !self.unprobed.is_empty()
            && let Some(socket) = self.socket
        {
            let id = self.dice.u64();
            self.probed = Some((id, std::mem::take(&mut self.unprobed)));
            self.out.push((socket.link, Up::Ping { id }));
        }
    }

    fn transmit(&mut self, call: CallId) {
        let Some(socket) = self.socket.filter(|socket| socket.phase == Phase::Ready) else {
            return;
        };
        if let Some(request) = self.requests.get_mut(&call) {
            request.sent = true;
            request.ask_at = None;
            self.out.push((
                socket.link,
                Up::Rpc {
                    msg_id: request.msg_id,
                    call: request.call.clone(),
                },
            ));
        }
    }

    fn ping(&mut self, attempt: Attempt) {
        if let Some(socket) = self.socket.filter(|socket| socket.attempt == attempt) {
            let id = self.dice.u64();
            self.pings.insert(id);
            self.out.push((socket.link, Up::Ping { id }));
        }
    }

    fn result(&mut self, now: Ms, msg_id: i64, reply: Reply) {
        let Some(call) = self.by_msg.get(&msg_id).copied() else {
            return;
        };
        match reply {
            // The replay row gets the real result when the server is done.
            Reply::Error(504) if self.durable => self.ask_later(now, msg_id),
            Reply::Error(503) => {
                self.forget(call);
                self.events.push_back(Input::Refused(call));
            }
            Reply::Error(_) => self.release(call),
            reply => {
                self.forget(call);
                self.events
                    .push_back(Input::Answered(call, model_answer(msg_id, reply)));
            }
        }
    }

    fn ask_later(&mut self, now: Ms, msg_id: i64) {
        let Some(call) = self.by_msg.get(&msg_id).copied() else {
            return;
        };
        let Some(request) = self.requests.get_mut(&call) else {
            return;
        };
        if request.asked >= 8 {
            return self.release(call);
        }
        request.asked += 1;
        request.ask_at = Some(now + (500u64 << request.asked.min(5)));
    }

    fn deadline(&self) -> Option<Ms> {
        self.socket
            .filter(|socket| socket.phase == Phase::Ready)
            .and_then(|_| {
                self.requests
                    .values()
                    .filter_map(|request| request.ask_at)
                    .min()
            })
    }

    fn timeout(&mut self, now: Ms) {
        let due: Vec<CallId> = self
            .requests
            .iter()
            .filter(|(_, request)| request.ask_at.is_some_and(|at| at <= now))
            .map(|(call, _)| *call)
            .collect();
        for call in due {
            self.transmit(call);
        }
    }
}

// ---- the model's requests as real ones ------------------------------------

fn read_request(op: u64) -> proto::RpcCall {
    proto::RpcCall {
        method: proto::Method::GetChat as i32,
        input: Some(proto::rpc_call::Input::GetChat(proto::GetChatInput {
            peer_id: input_peer(BucketKey::Chat(ChatPeer::Chat(op as i64))),
            ..Default::default()
        })),
    }
}

fn item_request(action: Action) -> proto::RpcCall {
    match action {
        Action::Send {
            random_id, bucket, ..
        } => proto::RpcCall {
            method: proto::Method::SendMessage as i32,
            input: Some(proto::rpc_call::Input::SendMessage(
                proto::SendMessageInput {
                    peer_id: input_peer(bucket),
                    random_id: Some(random_id),
                    ..Default::default()
                },
            )),
        },
        Action::Mutate { op, .. } => proto::RpcCall {
            method: proto::Method::CreateSpace as i32,
            input: Some(proto::rpc_call::Input::CreateSpace(
                proto::CreateSpaceInput {
                    name: op.to_string(),
                    ..Default::default()
                },
            )),
        },
        Action::Read { op, .. } => read_request(op),
    }
}

fn input_peer(bucket: BucketKey) -> Option<proto::InputPeer> {
    let BucketKey::Chat(peer) = bucket else {
        return None;
    };
    Some(proto::InputPeer {
        r#type: Some(match peer {
            ChatPeer::User(user_id) => {
                proto::input_peer::Type::User(proto::InputPeerUser { user_id })
            }
            ChatPeer::Chat(chat_id) => {
                proto::input_peer::Type::Chat(proto::InputPeerChat { chat_id })
            }
        }),
    })
}

fn model_call(request: &proto::RpcCall) -> Call {
    use proto::rpc_call::Input as Body;
    match request.input.as_ref().expect("an input") {
        Body::GetUpdatesState(input) => Call::UpdatesState(input.clone()),
        Body::GetUpdates(input) => Call::Updates(input.clone()),
        Body::GetChat(_) => Call::Read { op: 0 },
        Body::CreateSpace(input) => Call::Mutate {
            op: input.name.parse().expect("the op"),
        },
        Body::SendMessage(input) => {
            let peer = input.peer_id.as_ref().and_then(|peer| peer.r#type.as_ref());
            let peer = match peer.expect("a peer") {
                proto::input_peer::Type::User(user) => ChatPeer::User(user.user_id),
                proto::input_peer::Type::Chat(chat) => ChatPeer::Chat(chat.chat_id),
                other => panic!("unexpected peer {other:?}"),
            };
            Call::Send {
                random_id: input.random_id.expect("a random ID"),
                bucket: BucketKey::Chat(peer),
            }
        }
        other => panic!("unexpected request {other:?}"),
    }
}

fn model_answer(msg_id: i64, reply: Reply) -> Answer {
    use proto::rpc_result::Result as Body;
    let body = match reply {
        Reply::UpdatesState(state) => Body::GetUpdatesState(state),
        Reply::Updates(page) => Body::GetUpdates(page),
        Reply::Sent(update) => Body::SendMessage(proto::SendMessageResult {
            updates: vec![*update],
            ..Default::default()
        }),
        Reply::Done => Body::CreateSpace(proto::CreateSpaceResult::default()),
        Reply::Error(code) => {
            return Err(proto::RpcError {
                req_msg_id: msg_id as u64,
                code: i32::from(code),
                ..Default::default()
            });
        }
    };
    Ok(proto::RpcResult {
        req_msg_id: msg_id as u64,
        result: Some(body),
    })
}

fn result_updates(result: proto::RpcResult) -> Vec<proto::Update> {
    match result.result {
        Some(proto::rpc_result::Result::SendMessage(sent)) => sent.updates,
        _ => Vec::new(),
    }
}

fn why_name(why: Why) -> &'static str {
    match why {
        Why::ConnectTimeout => "connect_timeout",
        Why::Unresponsive => "unresponsive",
        Why::RouteChanged => "route_changed",
        Why::NetworkLost => "network_lost",
        Why::NotWanted => "not_wanted",
    }
}

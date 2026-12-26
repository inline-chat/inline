//! The world: a network between one client and the model server, a fault
//! script, a workload, and the oracle that checks the end state.

use crate::client::{Action, Client, ClientConfig, ClientIn, ClientOut, Outcome};
use crate::server::{Job, Server, ServerConfig, ServerOut};
use crate::sim::{Dice, Ms, Queue};
use crate::wire::{Closed, Down, LinkId, Up};
use inline_core::sync::{BucketKey, ChatPeer};
use std::collections::{BTreeMap, HashMap};

/// A fault or condition change.
#[derive(Clone, Copy, Debug)]
pub enum Fault {
    /// The device loses its network and knows it (Wi-Fi off, airplane mode).
    Offline {
        /// How long.
        for_ms: Ms,
    },
    /// Packets vanish but the device thinks it is online (captive portal,
    /// dead upstream). Nothing tells the client.
    DeadNetwork {
        /// How long.
        for_ms: Ms,
    },
    /// The current socket silently dies (NAT rebinding, middlebox timeout).
    Zombie,
    /// The current socket is reset.
    Reset,
    /// The route changes; the old socket survives or turns zombie.
    RouteChange {
        /// Whether the old socket dies silently.
        kills_socket: bool,
    },
    /// Round trips get slow.
    Slow {
        /// How long.
        for_ms: Ms,
        /// Round trip.
        rtt_ms: f64,
    },
    /// A deploy: drain, shut down, start with temporary keys gone.
    Deploy {
        /// Draining before shutdown.
        drain_ms: Ms,
        /// Down before the new server accepts.
        down_ms: Ms,
    },
    /// The server's executions stall (a slow database).
    Stall {
        /// How long.
        for_ms: Ms,
    },
    /// iOS: the app goes to the background and is suspended.
    Background {
        /// How long.
        for_ms: Ms,
    },
    /// The app is killed and started again at once: memory is gone, what it
    /// saved stays.
    Kill,
    /// macOS: the machine sleeps.
    Sleep {
        /// How long.
        for_ms: Ms,
    },
}

/// A scenario: faults and workload over time, then a quiet heal.
#[derive(Clone, Debug)]
pub struct Scenario {
    /// Name of the fault family.
    pub family: &'static str,
    /// Seed.
    pub seed: u64,
    /// Faults by time.
    pub faults: Vec<(Ms, Fault)>,
    /// Active period; faults and workload stop here.
    pub duration_ms: Ms,
    /// Baseline round trip.
    pub rtt_ms: f64,
    /// Mean gap between user sends.
    pub send_every_ms: f64,
    /// Mean gap between non-deduped writes.
    pub mutate_every_ms: f64,
    /// Mean gap between UI reads.
    pub read_every_ms: f64,
    /// Mean gap between other users' writes into the client's chats.
    pub background_every_ms: f64,
}

#[derive(Debug)]
enum Ev {
    Fault(Fault),
    Restore(Restore),
    Up(LinkId, Up),
    Down(LinkId, Down),
    Accept(LinkId),
    Milestone(LinkId),
    Opened(LinkId),
    ClientClosed(LinkId, Closed),
    ServerClosed(LinkId),
    Job(Job),
    Network,
    Resume { wake: bool },
    User(Action),
    Write(BucketKey),
    NextUser,
    NextWrite,
}

#[derive(Clone, Copy, Debug)]
enum Restore {
    Online,
    Live,
    Fast,
    Shutdown,
    Restart,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LinkState {
    Connecting,
    Open,
    Zombie,
    Closed,
}

#[derive(Clone, Copy, Debug)]
struct Wire {
    state: LinkState,
    up_free: Ms,
    down_free: Ms,
    zombie_since: Option<Ms>,
}

/// What one run measured.
#[derive(Clone, Debug, Default)]
pub struct Report {
    /// Outcomes by intent kind.
    pub outcomes: BTreeMap<(&'static str, Outcome), u64>,
    /// Intent latencies to `Ok`, by kind, in ms.
    pub latency: BTreeMap<&'static str, Vec<f64>>,
    /// Push-to-apply latency of other users' writes, in ms.
    pub delivery: Vec<f64>,
    /// Other users' writes never applied.
    pub undelivered: u64,
    /// Whether the store matched the server at the end.
    pub converged: bool,
    /// Why not.
    pub divergence: Option<String>,
    /// Writes executed more than once.
    pub duplicate_executions: u64,
    /// Intents with no outcome at the end.
    pub hung: u64,
    /// Client-decided teardowns of healthy sockets.
    pub false_teardowns: u64,
    /// Zombie socket detection times, in ms.
    pub zombie_detect: Vec<f64>,
    /// Zombie sockets never detected by the client before the transport gave up.
    pub zombie_missed: u64,
    /// Socket opens.
    pub opens: u64,
    /// Key exchanges.
    pub key_exchanges: u64,
    /// Pings sent.
    pub pings: u64,
    /// Records sent.
    pub records: u64,
    /// Teardowns by reason.
    pub teardowns: BTreeMap<String, u64>,
    /// Same-ID resends.
    pub resent_same_id: u64,
    /// Server replay hits.
    pub replay_hits: u64,
    /// Peak socket opens in one second at the server.
    pub peak_opens: u32,
    /// Virtual time simulated.
    pub sim_ms: Ms,
    /// Events processed.
    pub events: u64,
}

/// One run.
pub struct World {
    now: Ms,
    queue: Queue<Ev>,
    dice: Dice,
    server: Server,
    client: Client,
    wires: HashMap<LinkId, Wire>,
    scenario: Scenario,
    online: bool,
    dead: bool,
    rtt_ms: f64,
    suspended: bool,
    next_intent: u64,
    intents: HashMap<u64, (&'static str, Ms)>,
    writes: HashMap<(BucketKey, i64), Ms>,
    client_deadline_seen: Option<Ms>,
    buckets: Vec<BucketKey>,
    report: Report,
    /// Every event, when tracing.
    pub trace: Option<Vec<String>>,
}

/// The transport gives up on a silent socket after this.
const TRANSPORT_DEAD_MS: Ms = 180_000;

impl World {
    /// Sets up a run.
    pub fn new(scenario: Scenario, client: ClientConfig, server: ServerConfig) -> Self {
        let mut dice = Dice::new(scenario.seed);
        let mut server = Server::new(server, dice.fork());
        let buckets = vec![
            BucketKey::User,
            BucketKey::Chat(ChatPeer::Chat(10)),
            BucketKey::Chat(ChatPeer::Chat(11)),
            BucketKey::Chat(ChatPeer::Chat(12)),
            BucketKey::Chat(ChatPeer::User(20)),
            BucketKey::Chat(ChatPeer::User(21)),
        ];
        // The client already holds a key the server knows.
        server.accept(0, 0);
        server.receive(0, 0, Up::KeyExchange { step: 2 });
        server.disconnect(0);
        server.drain_out();
        server.stats = Default::default();
        let client_seed = dice.u64();
        let mut world = Self {
            now: 0,
            queue: Queue::default(),
            dice,
            server,
            client: Client::new(client, client_seed, Some(1), 1_000_000),
            wires: HashMap::new(),
            online: true,
            dead: false,
            rtt_ms: scenario.rtt_ms,
            suspended: false,
            next_intent: 1,
            intents: HashMap::new(),
            writes: HashMap::new(),
            client_deadline_seen: None,
            buckets,
            report: Report::default(),
            trace: None,
            scenario,
        };
        for (at, fault) in world.scenario.faults.clone() {
            world.queue.push(at, Ev::Fault(fault));
        }
        world.queue.push(0, Ev::NextUser);
        world.queue.push(0, Ev::NextWrite);
        while let Some(out) = world.client.poll() {
            world.client_out(out);
        }
        world
    }

    /// Runs with a trace and returns it with the report.
    pub fn run_traced(mut self) -> (Report, Vec<String>, String) {
        self.trace = Some(Vec::new());
        let (report, trace, state) = self.run_inner();
        (report, trace.unwrap_or_default(), state)
    }

    /// Runs the scenario, heals, waits for quiet, and checks the end state.
    pub fn run(mut self) -> Report {
        self.run_inner().0
    }

    /// Runs and returns what happened to each core of the client.
    pub fn run_recorded(mut self) -> (Report, Vec<String>) {
        self.client.config.record = true;
        let report = self.run_inner().0;
        (report, self.client.recordings())
    }

    fn run_inner(&mut self) -> (Report, Option<Vec<String>>, String) {
        let end = self.scenario.duration_ms;
        let limit = end + 900_000;
        let mut events = 0u64;
        let mut spin = (0u64, 0u32);
        loop {
            let next_event = self.queue.peek_time();
            let next_client = if self.suspended {
                None
            } else {
                self.client.deadline()
            };
            let next = match (next_event, next_client) {
                (Some(a), Some(b)) => a.min(b),
                (Some(a), None) => a,
                (None, Some(b)) => b,
                (None, None) => break,
            };
            if next > limit {
                break;
            }
            if next >= end && self.quiet() {
                break;
            }
            self.now = self.now.max(next);
            events += 1;
            if next_client.is_some_and(|at| at <= self.now)
                && next_event.is_none_or(|at| at > self.now)
            {
                spin = if spin.0 == self.now {
                    (spin.0, spin.1 + 1)
                } else {
                    (self.now, 0)
                };
                assert!(
                    spin.1 < 10_000,
                    "client spins at {} ms (seed {})",
                    self.now,
                    self.scenario.seed
                );
                self.client_in(ClientIn::Timeout);
                continue;
            }
            let (_, ev) = self.queue.pop().expect("peeked");
            if let Some(trace) = &mut self.trace {
                trace.push(format!("{:>9} {:?}", self.now, ev));
            }
            self.event(ev);
        }
        self.report.events = events;
        self.report.sim_ms = self.now;
        let state = format!(
            "now {} suspended {} online {} dead {} server up {} intents {:?} client {} sync idle {} cursors {:?} heads {:?}",
            self.now,
            self.suspended,
            self.online,
            self.dead,
            self.server.up,
            self.intents,
            self.client.describe(),
            self.client.sync_idle(),
            self.buckets
                .iter()
                .map(|b| self.client.store.cursor(*b).seq)
                .collect::<Vec<_>>(),
            self.buckets
                .iter()
                .map(|b| self.server.buckets.head(*b))
                .collect::<Vec<_>>(),
        );
        let trace = self.trace.take();
        (self.finish(), trace, state)
    }

    /// Nothing left to happen: faults over, intents ended, sync idle.
    fn quiet(&self) -> bool {
        !self.suspended
            && self.online
            && !self.dead
            && self.intents.is_empty()
            && self.client.sync_idle()
            && self.client.pending() == 0
            && self.server.up
            && self.buckets.iter().all(|bucket| {
                self.client.store.cursor(*bucket).seq == self.server.buckets.head(*bucket)
            })
    }

    fn event(&mut self, ev: Ev) {
        let now = self.now;
        let active = now < self.scenario.duration_ms;
        match ev {
            Ev::Fault(fault) => self.fault(fault),
            Ev::Restore(restore) => match restore {
                Restore::Online => {
                    self.online = true;
                    let detect = self.dice.range(200, 2_000);
                    self.queue.push(now + detect, Ev::Network);
                }
                Restore::Live => self.dead = false,
                Restore::Fast => self.rtt_ms = self.scenario.rtt_ms,
                Restore::Shutdown => {
                    self.server.shutdown();
                    self.apply_server_out();
                }
                Restore::Restart => self.server.restart(),
            },
            // The OS reports the path's state when it tells, not when it changed.
            Ev::Network => {
                let available = self.online;
                self.client_in(ClientIn::Network(available));
            }
            Ev::Up(link, up) => {
                if self.wire_state(link) == LinkState::Open {
                    self.server.receive(now, link, up);
                    self.apply_server_out();
                }
            }
            Ev::Down(link, down) => {
                if self.wire_state(link) == LinkState::Open {
                    if self.suspended {
                        // The kernel holds it until the process runs again.
                        self.queue.push(now + 500, Ev::Down(link, down));
                    } else {
                        self.client_in(ClientIn::Frame(link, down));
                    }
                }
            }
            Ev::Accept(link) => {
                if self.wire_state(link) == LinkState::Connecting {
                    // A draining server has stopped listening.
                    if self.server.up && !self.server.draining && !self.dead && self.online {
                        self.server.accept(now, link);
                    } else {
                        self.set_wire(link, LinkState::Closed);
                        let delay = self.one_way();
                        self.queue
                            .push(now + delay, Ev::ClientClosed(link, Closed::Error));
                    }
                }
            }
            Ev::Milestone(link) => {
                if self.wire_state(link) == LinkState::Connecting {
                    self.client_in(ClientIn::Progress(link));
                }
            }
            Ev::Opened(link) => {
                if self.wire_state(link) == LinkState::Connecting && self.server.holds(link) {
                    self.set_wire(link, LinkState::Open);
                    self.client_in(ClientIn::Opened(link));
                }
            }
            Ev::ClientClosed(link, closed) => {
                if let Some(wire) = self.wires.get_mut(&link)
                    && wire.state == LinkState::Zombie
                {
                    // The transport gave up before the client's own liveness did.
                    if wire.zombie_since.is_some() {
                        self.report.zombie_missed += 1;
                    }
                    wire.state = LinkState::Closed;
                }
                self.client_in(ClientIn::Closed(link, closed));
            }
            Ev::ServerClosed(link) => {
                self.server.disconnect(link);
            }
            Ev::Job(job) => {
                self.server.job(now, job);
                self.apply_server_out();
            }
            Ev::Resume { wake } => {
                self.suspended = false;
                if wake {
                    self.client_in(ClientIn::Wake);
                } else {
                    self.client_in(ClientIn::Foreground(true));
                }
            }
            Ev::User(action) => {
                // Nobody taps a suspended app.
                if !self.suspended {
                    self.user_in(action);
                }
            }
            Ev::Write(bucket) => {
                let update = self.server.background_write(now, bucket);
                self.writes
                    .insert((bucket, i64::from(update.seq.unwrap_or_default())), now);
                self.apply_server_out();
            }
            Ev::NextUser => {
                if active {
                    self.schedule_user();
                }
            }
            Ev::NextWrite => {
                if active {
                    let gap = self.dice.exp(self.scenario.background_every_ms) as Ms;
                    let bucket =
                        self.buckets[self.dice.range(0, self.buckets.len() as u64 - 1) as usize];
                    self.queue.push(now + gap, Ev::Write(bucket));
                    self.queue.push(now + gap, Ev::NextWrite);
                }
            }
        }
    }

    fn schedule_user(&mut self) {
        let s = &self.scenario;
        let total = 1.0 / s.send_every_ms + 1.0 / s.mutate_every_ms + 1.0 / s.read_every_ms;
        let gap = self.dice.exp(1.0 / total) as Ms;
        let pick = self.dice.unit() * total;
        let id = self.next_intent;
        self.next_intent += 1;
        let at = self.now + gap;
        let action = if pick < 1.0 / s.send_every_ms {
            let bucket = self.buckets[self.dice.range(1, self.buckets.len() as u64 - 1) as usize];
            Action::Send {
                id,
                random_id: self.dice.u64() as i64,
                bucket,
            }
        } else if pick < 1.0 / s.send_every_ms + 1.0 / s.mutate_every_ms {
            Action::Mutate { id, op: id }
        } else {
            Action::Read { id, op: id }
        };
        if at < self.scenario.duration_ms {
            self.queue.push(at, Ev::User(action));
            self.queue.push(at, Ev::NextUser);
        }
    }

    fn fault(&mut self, fault: Fault) {
        let now = self.now;
        match fault {
            Fault::Offline { for_ms } => {
                self.online = false;
                let detect = self.dice.range(100, 2_000);
                for link in self.kill_current(true, false) {
                    self.queue
                        .push(now + detect + 10, Ev::ClientClosed(link, Closed::Error));
                }
                self.queue.push(now + detect, Ev::Network);
                self.queue.push(now + for_ms, Ev::Restore(Restore::Online));
            }
            Fault::DeadNetwork { for_ms } => {
                self.dead = true;
                self.kill_current(false, true);
                self.queue.push(now + for_ms, Ev::Restore(Restore::Live));
            }
            Fault::Zombie => {
                self.kill_current(false, true);
            }
            Fault::Reset => {
                if let Some(link) = self.current_wire()
                    && self.wire_state(link) == LinkState::Open
                {
                    self.set_wire(link, LinkState::Closed);
                    let delay = self.one_way();
                    self.queue
                        .push(now + delay, Ev::ClientClosed(link, Closed::Error));
                    self.queue.push(now + delay, Ev::ServerClosed(link));
                }
            }
            Fault::RouteChange { kills_socket } => {
                if kills_socket {
                    self.kill_current(false, false);
                }
                self.client_in(ClientIn::RouteChanged);
            }
            Fault::Slow { for_ms, rtt_ms } => {
                self.rtt_ms = rtt_ms;
                self.queue.push(now + for_ms, Ev::Restore(Restore::Fast));
            }
            Fault::Deploy { drain_ms, down_ms } => {
                self.server.begin_drain();
                self.queue
                    .push(now + drain_ms, Ev::Restore(Restore::Shutdown));
                self.queue
                    .push(now + drain_ms + down_ms, Ev::Restore(Restore::Restart));
            }
            Fault::Stall { for_ms } => self.server.stalls.push((now, now + for_ms)),
            Fault::Kill => {
                if !self.suspended {
                    self.client_in(ClientIn::Killed);
                }
            }
            Fault::Background { for_ms } => {
                if self.suspended {
                    return;
                }
                self.client_in(ClientIn::Foreground(false));
                self.suspended = true;
                self.queue.push(now + for_ms, Ev::Resume { wake: false });
            }
            Fault::Sleep { for_ms } => {
                if self.suspended {
                    return;
                }
                self.suspended = true;
                if for_ms > 30_000 {
                    self.kill_current(false, false);
                }
                self.queue.push(now + for_ms, Ev::Resume { wake: true });
            }
        }
    }

    /// The socket the client is using, if the network still carries it.
    fn current_wire(&self) -> Option<LinkId> {
        self.wires
            .iter()
            .filter(|(_, wire)| matches!(wire.state, LinkState::Open | LinkState::Connecting))
            .map(|(link, _)| *link)
            .max()
    }

    /// Kills the current socket silently; the transport notices much later
    /// unless `os_notices`. `measured` sockets count toward zombie detection.
    fn kill_current(&mut self, os_notices: bool, measured: bool) -> Vec<LinkId> {
        let ids: Vec<LinkId> = self
            .wires
            .iter()
            .filter(|(_, wire)| matches!(wire.state, LinkState::Open | LinkState::Connecting))
            .map(|(link, _)| *link)
            .collect();
        for &link in &ids {
            if let Some(wire) = self.wires.get_mut(&link) {
                wire.state = LinkState::Zombie;
                wire.zombie_since = measured.then_some(self.now);
            }
            if !os_notices {
                self.queue.push(
                    self.now + TRANSPORT_DEAD_MS,
                    Ev::ClientClosed(link, Closed::Error),
                );
            }
            self.queue.push(self.now + 60_000, Ev::ServerClosed(link));
        }
        ids
    }

    fn wire_state(&self, link: LinkId) -> LinkState {
        self.wires
            .get(&link)
            .map_or(LinkState::Closed, |wire| wire.state)
    }

    fn set_wire(&mut self, link: LinkId, state: LinkState) {
        if let Some(wire) = self.wires.get_mut(&link) {
            wire.state = state;
        }
    }

    fn one_way(&mut self) -> Ms {
        let half = self.rtt_ms / 2.0;
        let spread = self.dice.lognormal(1.0, 0.35);
        (half * spread).max(1.0) as Ms
    }

    fn client_in(&mut self, input: ClientIn) {
        self.client.handle(self.now, input, &self.server.buckets);
        while let Some(out) = self.client.poll() {
            self.client_out(out);
        }
        self.client_deadline_seen = self.client.deadline();
    }

    fn client_out(&mut self, out: ClientOut) {
        let now = self.now;
        if let Some(trace) = &mut self.trace {
            trace.push(format!("{:>9}   -> {:?}", now, out));
        }
        match out {
            ClientOut::Open(link) => {
                self.wires.insert(
                    link,
                    Wire {
                        state: LinkState::Connecting,
                        up_free: now,
                        down_free: now,
                        zombie_since: None,
                    },
                );
                if !self.online {
                    self.set_wire(link, LinkState::Closed);
                    self.queue
                        .push(now + 50, Ev::ClientClosed(link, Closed::Error));
                } else if self.dead {
                    if let Some(wire) = self.wires.get_mut(&link) {
                        wire.state = LinkState::Zombie;
                        wire.zombie_since = Some(now);
                    }
                } else {
                    let rtt = self.rtt_ms.max(1.0);
                    // TCP connected after one round trip, TLS after two.
                    self.queue.push(now + rtt as Ms, Ev::Milestone(link));
                    self.queue
                        .push(now + (rtt * 2.0) as Ms - 1, Ev::Milestone(link));
                    self.queue.push(now + (rtt * 2.0) as Ms, Ev::Accept(link));
                    self.queue.push(now + (rtt * 2.5) as Ms, Ev::Opened(link));
                }
            }
            ClientOut::Close(link, why) => {
                let state = self.wire_state(link);
                // A liveness verdict on a socket that still worked.
                if state == LinkState::Open
                    && matches!(why, "ping_timeout" | "unresponsive" | "connect_timeout")
                {
                    self.report.false_teardowns += 1;
                }
                if state == LinkState::Connecting && why == "connect_timeout" {
                    self.report.false_teardowns += 1;
                }
                if state == LinkState::Zombie
                    && let Some(since) = self.wires[&link].zombie_since
                {
                    self.report.zombie_detect.push((now - since) as f64);
                }
                self.set_wire(link, LinkState::Closed);
                let delay = self.one_way();
                if state == LinkState::Open {
                    self.queue.push(now + delay, Ev::ServerClosed(link));
                }
            }
            ClientOut::Send(link, up) => {
                if self.wire_state(link) != LinkState::Open {
                    return;
                }
                let delay = self.one_way();
                let wire = self.wires.get_mut(&link).expect("open");
                let at = (now + delay).max(wire.up_free);
                wire.up_free = at;
                self.queue.push(at, Ev::Up(link, up));
            }
            ClientOut::Outcome(id, outcome) => {
                if let Some((kind, started)) = self.intents.remove(&id) {
                    *self.report.outcomes.entry((kind, outcome)).or_default() += 1;
                    if outcome == Outcome::Ok {
                        self.report
                            .latency
                            .entry(kind)
                            .or_default()
                            .push((now - started) as f64);
                    }
                }
            }
            ClientOut::Applied(bucket, seqs) => {
                for seq in seqs {
                    if let Some(written) = self.writes.remove(&(bucket, seq)) {
                        self.report.delivery.push((now - written) as f64);
                    }
                }
            }
        }
    }

    fn apply_server_out(&mut self) {
        for out in self.server.drain_out() {
            let now = self.now;
            match out {
                ServerOut::Send(link, down) => {
                    if self.wire_state(link) != LinkState::Open {
                        continue;
                    }
                    let delay = self.one_way();
                    let wire = self.wires.get_mut(&link).expect("open");
                    let at = (now + delay).max(wire.down_free);
                    wire.down_free = at;
                    self.queue.push(at, Ev::Down(link, down));
                }
                ServerOut::Close(link, code) => {
                    if self.wire_state(link) == LinkState::Open {
                        self.set_wire(link, LinkState::Closed);
                        let delay = self.one_way();
                        let wire = self.wires[&link];
                        let at = (now + delay).max(wire.down_free);
                        self.queue
                            .push(at, Ev::ClientClosed(link, Closed::Code(code)));
                    }
                }
                ServerOut::Later(at, job) => self.queue.push(at, Ev::Job(job)),
            }
        }
    }

    fn finish(&mut self) -> Report {
        let stats = self.client.stats.clone();
        let report = &mut self.report;
        report.opens = stats.opens;
        report.pings = stats.pings;
        report.records = stats.records;
        report.teardowns = stats.teardowns;
        report.resent_same_id = stats.resent_same_id;
        report.key_exchanges = self.server.stats.key_exchanges;
        report.replay_hits = self.server.stats.replay_hits;
        report.peak_opens = self
            .server
            .stats
            .opens_per_second
            .values()
            .copied()
            .max()
            .unwrap_or(0);
        report.duplicate_executions = self
            .server
            .mutations
            .values()
            .map(|count| u64::from(count.saturating_sub(1)))
            .sum();
        report.hung = self.intents.len() as u64;
        // A write that arrived inside a snapshot or a restart was not timed.
        let store = &self.client.store;
        report.undelivered = self
            .writes
            .keys()
            .filter(|(bucket, seq)| store.cursor(*bucket).seq < *seq)
            .count() as u64;
        report.zombie_missed = self
            .wires
            .values()
            .filter(|wire| wire.state == LinkState::Zombie)
            .count() as u64;
        let store = &self.client.store;
        let mut divergence = None;
        if !store.duplicates.is_empty() {
            divergence = Some(format!("duplicate effects {:?}", store.duplicates));
        } else if !store.violations.is_empty() {
            divergence = Some(format!("violations {:?}", store.violations));
        } else {
            for bucket in &self.buckets {
                let cursor = store.cursor(*bucket).seq;
                let head = self.server.buckets.head(*bucket);
                if cursor != head {
                    divergence = Some(format!("{bucket:?} at {cursor} of {head}"));
                    break;
                }
                let effects = store.effects.get(bucket).cloned().unwrap_or_default();
                if effects != self.server.buckets.expected_effects(*bucket) {
                    divergence = Some(format!("{bucket:?} effects differ"));
                    break;
                }
            }
        }
        report.converged = divergence.is_none();
        report.divergence = divergence;
        std::mem::take(&mut self.report)
    }

    /// Registers an intent before it reaches the client.
    fn track(&mut self, action: &Action) {
        let (id, kind) = match action {
            Action::Send { id, .. } => (*id, "send"),
            Action::Mutate { id, .. } => (*id, "mutate"),
            Action::Read { id, .. } => (*id, "read"),
        };
        self.intents.insert(id, (kind, self.now));
    }
}

impl World {
    /// Hook used by `event` for user intents.
    fn user_in(&mut self, action: Action) {
        self.track(&action);
        self.client_in(ClientIn::User(action));
    }
}

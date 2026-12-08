//! Connection policy: when to open a link, when an open link is dead, and how
//! long to wait before the next attempt.
//!
//! [`Link`] knows nothing about sockets or the wire. The host tells it what
//! happened (the network came back, the link opened, valid data arrived,
//! something now awaits an answer, the server closed with a code) and does
//! what it says: open, close, ping. Every attempt has an [`Attempt`] number,
//! so a late event from a link that was already replaced is ignored.
//!
//! Liveness is the part that matters most. [`Liveness::Ping`] is the classic
//! fixed ping cadence. [`Liveness::Progress`] follows MTProto clients: a link
//! is dead only when something it sent has gone unanswered (no ack, no pong,
//! no data at all) for longer than a timeout, and an idle link sends a ping
//! now and then so that idleness becomes an awaited answer too.

use inline_session::{Instant, Rng};
use std::collections::VecDeque;
use std::time::Duration;

/// Tunables. See [`LinkConfig::telegram_like`] and [`LinkConfig::legacy`].
#[derive(Clone, Debug)]
pub struct LinkConfig {
    /// An attempt must open (transport and session ready) within this, counted
    /// from its last [`Input::Progress`].
    pub connect_timeout: Duration,
    /// How an open link is judged dead.
    pub liveness: Liveness,
    /// Delay before the next attempt after a failure.
    pub backoff: Backoff,
    /// Attempts count from zero again once a link has been open this long.
    /// `None` resets on the first valid data after opening.
    pub stable_after: Option<Duration>,
    /// After a draining or restarting server closes (1001, 1012), wait a
    /// uniform random time up to this before reconnecting, so a fleet of
    /// clients does not land on the next server at once.
    pub drain_spread: Duration,
    /// After an overloaded server closes (1013), wait between these.
    pub overload_wait: (Duration, Duration),
    /// After a wake from sleep, the open link must answer a ping within this.
    pub wake_probe: Duration,
    /// Tear the link down when the device's route changes (Wi-Fi to cellular).
    pub reconnect_on_route_change: bool,
}

impl LinkConfig {
    /// The policy the Apple app ships today: ping every 5 s with a 6 s pong
    /// timeout, power backoff capped at 8 s, attempts reset after 20 s open.
    pub fn legacy() -> Self {
        Self {
            connect_timeout: Duration::from_secs(10),
            liveness: Liveness::Ping {
                interval: Duration::from_secs(5),
                timeout: Duration::from_secs(6),
            },
            backoff: Backoff::Power {
                base: Duration::from_millis(200),
                factor: Duration::from_millis(400),
                exponent: 1.5,
                cap: Duration::from_secs(8),
                jitter: 0.25,
            },
            stable_after: Some(Duration::from_secs(20)),
            drain_spread: Duration::ZERO,
            overload_wait: (Duration::ZERO, Duration::ZERO),
            wake_probe: Duration::from_secs(2),
            reconnect_on_route_change: true,
        }
    }

    /// MTProto-style: dead only when an answer is overdue (12 s; idle links
    /// ping every 15 s), Telegram's backoff steps (jittered, so a fleet that
    /// failed together spreads out), reset on valid data, reconnects spread
    /// over 5 s after a drain. The connect timeout counts from the last
    /// [`Input::Progress`], so feed handshake milestones when the transport
    /// has them. Chosen in `crates/netlab`; see its results.
    pub fn telegram_like() -> Self {
        Self {
            connect_timeout: Duration::from_secs(10),
            liveness: Liveness::Progress {
                timeout: Timeout::Fixed(Duration::from_secs(12)),
                idle_interval: Duration::from_secs(15),
            },
            backoff: Backoff::Steps {
                steps: vec![
                    Duration::from_secs(1),
                    Duration::from_secs(1),
                    Duration::from_secs(1),
                    Duration::from_secs(1),
                    Duration::from_secs(1),
                    Duration::from_secs(4),
                    Duration::from_secs(8),
                ],
                jitter: 0.5,
            },
            stable_after: None,
            drain_spread: Duration::from_secs(5),
            overload_wait: (Duration::from_secs(5), Duration::from_secs(30)),
            wake_probe: Duration::from_secs(2),
            reconnect_on_route_change: true,
        }
    }
}

impl Default for LinkConfig {
    fn default() -> Self {
        Self::telegram_like()
    }
}

/// How an open link is judged dead.
#[derive(Clone, Debug)]
pub enum Liveness {
    /// Ping every `interval`; a ping unanswered after `timeout` kills the link,
    /// whatever else is arriving.
    Ping {
        /// Time between pings.
        interval: Duration,
        /// How long a ping may wait for its pong.
        timeout: Duration,
    },
    /// Kill the link only when something sent has gone unanswered with no
    /// inbound data for `timeout`. An idle link pings every `idle_interval`.
    Progress {
        /// How long an answer may be overdue.
        timeout: Timeout,
        /// Ping a link that has nothing outstanding this often.
        idle_interval: Duration,
    },
}

/// How long an answer may take.
#[derive(Clone, Copy, Debug)]
pub enum Timeout {
    /// Always this long.
    Fixed(Duration),
    /// A multiple of the smoothed round trip, clamped.
    Adaptive {
        /// Never shorter than this.
        min: Duration,
        /// Never longer than this.
        max: Duration,
        /// Round trips to wait (variance included, as TCP's RTO does).
        multiplier: u32,
    },
}

/// Delay before the next attempt.
#[derive(Clone, Debug)]
pub enum Backoff {
    /// Fixed steps, the last one repeating, each scaled by a random factor in
    /// `1 ± jitter` so clients that failed together do not retry together.
    Steps {
        /// Delays by failure count.
        steps: Vec<Duration>,
        /// Relative jitter, both ways.
        jitter: f64,
    },
    /// `base + factor · n^exponent`, capped, with ± `jitter` (a fraction).
    Power {
        /// Constant part.
        base: Duration,
        /// Growing part.
        factor: Duration,
        /// Growth exponent.
        exponent: f64,
        /// Upper bound before jitter.
        cap: Duration,
        /// Relative jitter, both ways.
        jitter: f64,
    },
    /// Uniform in `[0, min(cap, base · 2^n)]`.
    FullJitter {
        /// First ceiling.
        base: Duration,
        /// Largest ceiling.
        cap: Duration,
    },
}

/// One connection attempt. Events carry it so a late event from a replaced
/// link is ignored.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Attempt(pub u64);

/// How a link closed, as the host saw it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Close {
    /// A transport error: reset, refused, unreachable, TLS failure.
    Error,
    /// The server closed with this WebSocket code.
    Server(u16),
}

/// Something that happened.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Input {
    /// Whether the owner wants a connection (signed in, foreground or holding
    /// work). Wanting it again connects at once.
    Want(bool),
    /// Whether the device has a usable network path. Coming back connects at
    /// once and forgets earlier failures.
    Network(bool),
    /// The device's route changed (Wi-Fi to cellular, VPN up).
    RouteChanged,
    /// The device woke from sleep.
    Wake,
    /// The attempt made progress while opening (TCP connected, TLS done, the
    /// upgrade answered, a key-exchange round): the connect timeout counts
    /// from here, so a slow link that is getting somewhere is not abandoned.
    Progress(Attempt),
    /// The attempt's transport and session are ready.
    Opened(Attempt),
    /// The attempt received valid, authenticated data.
    Data(Attempt),
    /// Whether anything sent on the attempt still awaits its answer (an
    /// unacknowledged request or ping).
    Awaiting(Attempt, bool),
    /// A round-trip sample from the attempt: an ack or pong after this long.
    RoundTrip(Attempt, Duration),
    /// The attempt is gone.
    Closed(Attempt, Close),
    /// Time passed.
    Timeout,
}

/// Why the policy closed an attempt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Why {
    /// It did not open in time.
    ConnectTimeout,
    /// An answer is overdue: the link is dead.
    Unresponsive,
    /// A ping went unanswered.
    PingTimeout,
    /// The route changed.
    RouteChanged,
    /// The network went away.
    NetworkLost,
    /// The owner no longer wants a connection.
    NotWanted,
}

/// What the user should see.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    /// Not wanted.
    Idle,
    /// No network path.
    WaitingForNetwork,
    /// Opening, or waiting to retry.
    Connecting,
    /// Open.
    Online,
}

/// What the host must do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Output {
    /// Open a new link for this attempt.
    Open(Attempt),
    /// Close this attempt's link. No [`Input::Closed`] is expected for it.
    Close(Attempt, Why),
    /// Send a ping on this attempt and report it as awaited.
    Ping(Attempt),
    /// The status changed.
    Status(Status),
    /// Nothing more until this deadline or the next input. Always last.
    Timeout(Option<Instant>),
}

#[derive(Clone, Copy, Debug)]
enum Phase {
    /// Not connecting: not wanted, or no network.
    Down,
    /// Waiting until `at` to try again.
    Waiting { at: Instant },
    /// Connecting since `since`.
    Opening { attempt: Attempt, since: Instant },
    /// Open.
    Open(OpenLink),
}

#[derive(Clone, Copy, Debug)]
struct OpenLink {
    attempt: Attempt,
    opened_at: Instant,
    /// Valid data has arrived since opening.
    proven: bool,
    /// Something awaits an answer since this time (moved by any data).
    awaiting_since: Option<Instant>,
    /// Last time anything at all was sent or received, for idle pings.
    last_activity: Instant,
    /// The fixed-cadence ping in flight and when it expires.
    ping_deadline: Option<Instant>,
    next_ping_at: Instant,
    /// A wake probe in flight.
    probe_deadline: Option<Instant>,
}

/// The connection policy. See the module docs.
pub struct Link {
    config: LinkConfig,
    rng: Box<dyn Rng>,
    now: Instant,
    want: bool,
    network: bool,
    phase: Phase,
    next_attempt: u64,
    /// Consecutive failures since the last proven link.
    failures: u32,
    /// Smoothed round trip and its variation, in milliseconds.
    srtt: Option<(f64, f64)>,
    status: Status,
    queue: VecDeque<Output>,
}

impl Link {
    /// A policy that wants nothing yet and assumes a network.
    pub fn new(config: LinkConfig, now: Instant, rng: Box<dyn Rng>) -> Self {
        Self {
            config,
            rng,
            now,
            want: false,
            network: true,
            phase: Phase::Down,
            next_attempt: 1,
            failures: 0,
            srtt: None,
            status: Status::Idle,
            queue: VecDeque::new(),
        }
    }

    /// The open attempt, if any.
    pub fn open_attempt(&self) -> Option<Attempt> {
        match self.phase {
            Phase::Open(open) => Some(open.attempt),
            _ => None,
        }
    }

    /// The current attempt, opening or open.
    pub fn current_attempt(&self) -> Option<Attempt> {
        match self.phase {
            Phase::Open(open) => Some(open.attempt),
            Phase::Opening { attempt, .. } => Some(attempt),
            _ => None,
        }
    }

    /// The status the user should see.
    pub fn status(&self) -> Status {
        self.status
    }

    /// The current answer timeout for [`Liveness::Progress`].
    pub fn answer_timeout(&self) -> Option<Duration> {
        match &self.config.liveness {
            Liveness::Progress { timeout, .. } => Some(self.resolve(*timeout)),
            Liveness::Ping { .. } => None,
        }
    }

    /// Feeds one input at `now`. Drain [`Link::poll_output`] afterwards.
    pub fn handle_input(&mut self, now: Instant, input: Input) {
        self.now = self.now.max(now);
        match input {
            Input::Want(want) => {
                let was = self.want;
                self.want = want;
                if want && !was {
                    self.failures = 0;
                    self.connect_now();
                } else if !want {
                    self.go_down(Why::NotWanted);
                }
            }
            Input::Network(available) => {
                let was = self.network;
                self.network = available;
                if available && !was {
                    self.failures = 0;
                    self.connect_now();
                } else if !available {
                    self.go_down(Why::NetworkLost);
                }
            }
            Input::RouteChanged => {
                if self.config.reconnect_on_route_change {
                    if let Some(attempt) = self.current_attempt() {
                        self.queue
                            .push_back(Output::Close(attempt, Why::RouteChanged));
                        self.phase = Phase::Down;
                    }
                    self.failures = 0;
                    self.connect_now();
                }
            }
            Input::Wake => match &mut self.phase {
                Phase::Open(open) => {
                    open.probe_deadline = Some(self.now.saturating_add(self.config.wake_probe));
                    open.awaiting_since.get_or_insert(self.now);
                    let attempt = open.attempt;
                    self.queue.push_back(Output::Ping(attempt));
                }
                _ => {
                    self.failures = 0;
                    self.connect_now();
                }
            },
            Input::Progress(attempt) => {
                if let Phase::Opening {
                    attempt: current,
                    since,
                } = &mut self.phase
                    && *current == attempt
                {
                    *since = self.now;
                }
            }
            Input::Opened(attempt) => {
                if let Phase::Opening {
                    attempt: current, ..
                } = self.phase
                    && current == attempt
                {
                    let next_ping_at = match &self.config.liveness {
                        Liveness::Ping { interval, .. } => self.now.saturating_add(*interval),
                        Liveness::Progress { idle_interval, .. } => {
                            self.now.saturating_add(*idle_interval)
                        }
                    };
                    self.phase = Phase::Open(OpenLink {
                        attempt,
                        opened_at: self.now,
                        proven: false,
                        awaiting_since: None,
                        last_activity: self.now,
                        ping_deadline: None,
                        next_ping_at,
                        probe_deadline: None,
                    });
                }
            }
            Input::Data(attempt) => {
                let reset_on_data = self.config.stable_after.is_none();
                if let Phase::Open(open) = &mut self.phase
                    && open.attempt == attempt
                {
                    open.proven = true;
                    open.last_activity = self.now;
                    open.probe_deadline = None;
                    // Any authenticated traffic answers the ping.
                    open.ping_deadline = None;
                    if open.awaiting_since.is_some() {
                        open.awaiting_since = Some(self.now);
                    }
                    if reset_on_data {
                        self.failures = 0;
                    }
                }
            }
            Input::Awaiting(attempt, awaiting) => {
                if let Phase::Open(open) = &mut self.phase
                    && open.attempt == attempt
                {
                    if awaiting {
                        open.awaiting_since.get_or_insert(self.now);
                        open.last_activity = self.now;
                    } else if open.probe_deadline.is_none() {
                        open.awaiting_since = None;
                    }
                }
            }
            Input::RoundTrip(attempt, sample) => {
                if self.open_attempt() == Some(attempt) {
                    self.sample_rtt(sample);
                }
            }
            Input::Closed(attempt, close) => {
                if self.current_attempt() == Some(attempt) {
                    self.closed(close);
                }
            }
            Input::Timeout => {}
        }
        self.run_timers();
        self.update_status();
    }

    /// Returns the next thing to do. Call until it returns [`Output::Timeout`].
    pub fn poll_output(&mut self) -> Output {
        self.queue
            .pop_front()
            .unwrap_or_else(|| Output::Timeout(self.next_deadline()))
    }

    fn resolve(&self, timeout: Timeout) -> Duration {
        match timeout {
            Timeout::Fixed(duration) => duration,
            Timeout::Adaptive {
                min,
                max,
                multiplier,
            } => match self.srtt {
                None => max,
                Some((srtt, rttvar)) => {
                    let ms = (srtt + 4.0 * rttvar) * f64::from(multiplier);
                    Duration::from_millis(ms as u64).clamp(min, max)
                }
            },
        }
    }

    fn sample_rtt(&mut self, sample: Duration) {
        let r = sample.as_millis() as f64;
        self.srtt = Some(match self.srtt {
            None => (r, r / 2.0),
            Some((srtt, rttvar)) => {
                let rttvar = 0.75 * rttvar + 0.25 * (srtt - r).abs();
                (0.875 * srtt + 0.125 * r, rttvar)
            }
        });
    }

    fn connect_now(&mut self) {
        if !self.want || !self.network {
            return;
        }
        match self.phase {
            Phase::Open(_) | Phase::Opening { .. } => {}
            Phase::Down | Phase::Waiting { .. } => self.open(),
        }
    }

    fn open(&mut self) {
        let attempt = Attempt(self.next_attempt);
        self.next_attempt += 1;
        self.phase = Phase::Opening {
            attempt,
            since: self.now,
        };
        self.queue.push_back(Output::Open(attempt));
    }

    fn go_down(&mut self, why: Why) {
        if let Some(attempt) = self.current_attempt() {
            self.queue.push_back(Output::Close(attempt, why));
        }
        self.phase = Phase::Down;
    }

    /// The current attempt failed or closed; schedule the next one.
    fn closed(&mut self, close: Close) {
        let open_for = match self.phase {
            Phase::Open(open) => Some((
                self.now.saturating_duration_since(open.opened_at),
                open.proven,
            )),
            _ => None,
        };
        if let (Some(stable), Some((open_for, _))) = (self.config.stable_after, open_for)
            && open_for >= stable
        {
            self.failures = 0;
        }
        self.phase = Phase::Down;
        if !self.want || !self.network {
            return;
        }
        let wait = match close {
            Close::Server(1001 | 1012) if !self.config.drain_spread.is_zero() => {
                self.uniform(Duration::ZERO, self.config.drain_spread)
            }
            Close::Server(1013) if !self.config.overload_wait.1.is_zero() => {
                self.uniform(self.config.overload_wait.0, self.config.overload_wait.1)
            }
            _ => {
                let wait = self.backoff(self.failures);
                self.failures = self.failures.saturating_add(1);
                wait
            }
        };
        self.phase = Phase::Waiting {
            at: self.now.saturating_add(wait),
        };
    }

    fn fail(&mut self, why: Why) {
        if let Some(attempt) = self.current_attempt() {
            self.queue.push_back(Output::Close(attempt, why));
            self.closed(Close::Error);
        }
    }

    fn backoff(&mut self, failures: u32) -> Duration {
        match self.config.backoff.clone() {
            Backoff::Steps { steps, jitter } => {
                let step = steps
                    .get(failures as usize)
                    .or(steps.last())
                    .copied()
                    .unwrap_or_default();
                let spread = (self.unit() * 2.0 - 1.0) * jitter;
                Duration::from_secs_f64((step.as_secs_f64() * (1.0 + spread)).max(0.0))
            }
            Backoff::Power {
                base,
                factor,
                exponent,
                cap,
                jitter,
            } => {
                let raw =
                    base.as_secs_f64() + factor.as_secs_f64() * f64::from(failures).powf(exponent);
                let raw = raw.min(cap.as_secs_f64());
                let spread = (self.unit() * 2.0 - 1.0) * jitter;
                Duration::from_secs_f64((raw * (1.0 + spread)).max(0.0))
            }
            Backoff::FullJitter { base, cap } => {
                let ceiling = base
                    .saturating_mul(1u32.checked_shl(failures.min(20)).unwrap_or(u32::MAX))
                    .min(cap);
                self.uniform(Duration::ZERO, ceiling)
            }
        }
    }

    fn unit(&mut self) -> f64 {
        let mut bytes = [0; 8];
        self.rng.fill(&mut bytes);
        (u64::from_le_bytes(bytes) >> 11) as f64 / (1u64 << 53) as f64
    }

    fn uniform(&mut self, low: Duration, high: Duration) -> Duration {
        let span = high.saturating_sub(low).as_secs_f64();
        low + Duration::from_secs_f64(span * self.unit())
    }

    fn run_timers(&mut self) {
        let now = self.now;
        match self.phase {
            Phase::Waiting { at } if at <= now => {
                if self.want && self.network {
                    self.open();
                } else {
                    self.phase = Phase::Down;
                }
            }
            Phase::Opening { since, .. }
                if now.saturating_duration_since(since) >= self.config.connect_timeout =>
            {
                self.fail(Why::ConnectTimeout);
            }
            Phase::Open(open) => self.check_open(open),
            _ => {}
        }
    }

    fn check_open(&mut self, open: OpenLink) {
        let now = self.now;
        if open.probe_deadline.is_some_and(|at| at <= now) {
            return self.fail(Why::Unresponsive);
        }
        match self.config.liveness.clone() {
            Liveness::Ping { interval, timeout } => {
                if open.ping_deadline.is_some_and(|at| at <= now) {
                    return self.fail(Why::PingTimeout);
                }
                if open.ping_deadline.is_none() && open.next_ping_at <= now {
                    if let Phase::Open(open) = &mut self.phase {
                        open.ping_deadline = Some(now.saturating_add(timeout));
                        open.next_ping_at = now.saturating_add(interval);
                    }
                    self.queue.push_back(Output::Ping(open.attempt));
                }
            }
            Liveness::Progress {
                timeout,
                idle_interval,
            } => {
                let timeout = self.resolve(timeout);
                if let Some(since) = open.awaiting_since {
                    if now.saturating_duration_since(since) >= timeout {
                        self.fail(Why::Unresponsive);
                    }
                } else if now.saturating_duration_since(open.last_activity) >= idle_interval {
                    if let Phase::Open(open) = &mut self.phase {
                        open.awaiting_since = Some(now);
                        open.last_activity = now;
                    }
                    self.queue.push_back(Output::Ping(open.attempt));
                }
            }
        }
    }

    fn next_deadline(&self) -> Option<Instant> {
        match self.phase {
            Phase::Down => None,
            Phase::Waiting { at } => Some(at),
            Phase::Opening { since, .. } => Some(since.saturating_add(self.config.connect_timeout)),
            Phase::Open(open) => {
                let mut deadline = open.probe_deadline;
                let mut consider = |at: Instant| {
                    deadline = Some(deadline.map_or(at, |current| current.min(at)));
                };
                match &self.config.liveness {
                    Liveness::Ping { .. } => match open.ping_deadline {
                        Some(at) => consider(at),
                        None => consider(open.next_ping_at),
                    },
                    Liveness::Progress {
                        timeout,
                        idle_interval,
                    } => match open.awaiting_since {
                        Some(since) => consider(since.saturating_add(self.resolve(*timeout))),
                        None => consider(open.last_activity.saturating_add(*idle_interval)),
                    },
                }
                deadline
            }
        }
    }

    fn update_status(&mut self) {
        let status = if !self.want {
            Status::Idle
        } else if !self.network {
            Status::WaitingForNetwork
        } else if matches!(self.phase, Phase::Open(_)) {
            Status::Online
        } else {
            Status::Connecting
        };
        if status != self.status {
            self.status = status;
            self.queue.push_back(Output::Status(status));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_session::SeededRng;

    fn drain(link: &mut Link) -> (Vec<Output>, Option<Instant>) {
        let mut out = Vec::new();
        loop {
            match link.poll_output() {
                Output::Timeout(at) => return (out, at),
                other => out.push(other),
            }
        }
    }

    fn at(ms: u64) -> Instant {
        Instant::from_millis(ms)
    }

    #[test]
    fn progress_liveness_ignores_a_quiet_idle_link_until_its_ping_goes_unanswered() {
        let mut link = Link::new(
            LinkConfig::telegram_like(),
            at(0),
            Box::new(SeededRng::new(1)),
        );
        link.handle_input(at(0), Input::Want(true));
        let (out, _) = drain(&mut link);
        let Output::Open(attempt) = out[0] else {
            panic!("{out:?}")
        };
        link.handle_input(at(100), Input::Opened(attempt));
        link.handle_input(at(150), Input::Data(attempt));
        let (_, deadline) = drain(&mut link);
        assert_eq!(deadline, Some(at(15_150)));
        link.handle_input(at(15_150), Input::Timeout);
        let (out, deadline) = drain(&mut link);
        assert_eq!(out, vec![Output::Ping(attempt)]);
        assert_eq!(deadline, Some(at(27_150)));
        link.handle_input(at(27_150), Input::Timeout);
        let (out, _) = drain(&mut link);
        assert!(
            matches!(out[0], Output::Close(a, Why::Unresponsive) if a == attempt),
            "{out:?}"
        );
    }

    #[test]
    fn data_moves_the_answer_deadline_and_a_settled_link_stops_waiting() {
        let mut link = Link::new(
            LinkConfig::telegram_like(),
            at(0),
            Box::new(SeededRng::new(1)),
        );
        link.handle_input(at(0), Input::Want(true));
        let attempt = link.current_attempt().unwrap();
        link.handle_input(at(10), Input::Opened(attempt));
        link.handle_input(at(1_000), Input::Awaiting(attempt, true));
        link.handle_input(at(9_000), Input::Data(attempt));
        link.handle_input(at(20_000), Input::Timeout);
        assert_eq!(link.open_attempt(), Some(attempt));
        link.handle_input(at(20_500), Input::Awaiting(attempt, false));
        link.handle_input(at(40_000), Input::Timeout);
        assert_eq!(link.open_attempt(), Some(attempt));
    }

    #[test]
    fn a_drain_close_spreads_the_reconnect_without_counting_a_failure() {
        let mut link = Link::new(
            LinkConfig::telegram_like(),
            at(0),
            Box::new(SeededRng::new(7)),
        );
        link.handle_input(at(0), Input::Want(true));
        let attempt = link.current_attempt().unwrap();
        link.handle_input(at(10), Input::Opened(attempt));
        link.handle_input(at(20), Input::Data(attempt));
        link.handle_input(at(1_000), Input::Closed(attempt, Close::Server(1001)));
        let (_, deadline) = drain(&mut link);
        let wait = deadline.unwrap().as_millis() - 1_000;
        assert!(wait <= 5_000);
        assert_eq!(link.failures, 0);
    }

    #[test]
    fn handshake_progress_keeps_a_slow_connect_alive_and_silence_still_times_out() {
        let mut link = Link::new(
            LinkConfig::telegram_like(),
            at(0),
            Box::new(SeededRng::new(1)),
        );
        link.handle_input(at(0), Input::Want(true));
        let attempt = link.current_attempt().unwrap();
        link.handle_input(at(8_000), Input::Progress(attempt));
        link.handle_input(at(16_000), Input::Progress(attempt));
        link.handle_input(at(25_000), Input::Timeout);
        assert_eq!(link.current_attempt(), Some(attempt));
        link.handle_input(at(26_000), Input::Timeout);
        let (out, _) = drain(&mut link);
        assert!(
            out.contains(&Output::Close(attempt, Why::ConnectTimeout)),
            "{out:?}"
        );
    }

    #[test]
    fn legacy_backoff_grows_and_caps() {
        let mut link = Link::new(LinkConfig::legacy(), at(0), Box::new(SeededRng::new(3)));
        let waits: Vec<_> = (0..12).map(|n| link.backoff(n).as_millis()).collect();
        assert!(waits[0] < 400, "{waits:?}");
        assert!(waits[11] <= 10_000 && waits[11] >= 6_000, "{waits:?}");
    }
}

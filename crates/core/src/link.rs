//! Connection policy: when to open a link, when an open link is dead, and how
//! long to wait before the next attempt.
//!
//! [`Link`] knows nothing about sockets or the wire. Its owner tells it what
//! happened (the network came back, the link is ready, valid data arrived,
//! something now awaits an answer, the server closed with a code) and does
//! what it says: open, close, ping. Every attempt has an [`Attempt`] number,
//! so a late event from a link that was already replaced is ignored.
//!
//! A link is dead only when something it sent has gone unanswered (no ack, no
//! pong, no data at all) for longer than [`LinkConfig::answer_timeout`]. An
//! idle link pings now and then, so idleness becomes an awaited answer too.
//! Whenever a connection is wanted and possible, and none is open, there is a
//! deadline: this machine cannot get stuck.
//!
//! The policy was picked against alternatives (fixed ping cadence, power and
//! full-jitter backoff, adaptive timeouts) in the December 2026 network lab.

use inline_session::{Instant, Rng};
use std::collections::VecDeque;
use std::time::Duration;

/// Tunables.
#[derive(Clone, Debug)]
pub struct LinkConfig {
    /// An attempt must become ready within this, counted from its last
    /// [`Input::Progress`].
    pub connect_timeout: Duration,
    /// How long an answer may be overdue, with nothing arriving, before the
    /// link is dead.
    pub answer_timeout: Duration,
    /// A link with nothing outstanding pings this often.
    pub idle_ping: Duration,
    /// Delay before the next attempt, by consecutive failures; the last one
    /// repeats.
    pub backoff: Vec<Duration>,
    /// Each delay varies by this many thousandths both ways, so clients that
    /// failed together do not retry together.
    pub backoff_jitter: u32,
    /// Failures count from zero again after a link has been good this long.
    pub settled_after: Duration,
    /// After a draining or restarting server closes (1001, 1012), wait a
    /// random time up to this, so a fleet does not land on the next server at
    /// once.
    pub drain_spread: Duration,
    /// After an overloaded server closes (1013), wait between these.
    pub overload_wait: (Duration, Duration),
    /// After a wake from sleep, an open link must answer within this.
    pub wake_probe: Duration,
}

impl Default for LinkConfig {
    fn default() -> Self {
        let secs = Duration::from_secs;
        Self {
            connect_timeout: secs(10),
            answer_timeout: secs(12),
            idle_ping: secs(15),
            backoff: [1, 1, 1, 1, 1, 4, 8].map(secs).to_vec(),
            backoff_jitter: 500,
            settled_after: secs(10),
            drain_spread: secs(5),
            overload_wait: (secs(5), secs(30)),
            wake_probe: secs(2),
        }
    }
}

/// One connection attempt. Events carry it so a late event from a replaced
/// link is ignored.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Attempt(pub u64);

/// How a link closed, as the host saw it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Close {
    /// A transport error: reset, refused, unreachable, TLS failure, or a
    /// protocol error found on this side.
    Error,
    /// The server closed with this WebSocket code.
    Server(u16),
    /// The server no longer knows the temporary key (it restarted, or another
    /// server answered): a new one is negotiated at once.
    KeyLost,
}

/// Something that happened.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Input {
    /// Whether the owner wants a connection. Wanting it again connects at
    /// once.
    Want(bool),
    /// Whether the device has a usable network path. Coming back connects at
    /// once and forgets earlier failures.
    Network(bool),
    /// The device's route changed (Wi-Fi to cellular, VPN up): the old link is
    /// abandoned.
    RouteChanged,
    /// The device woke from sleep.
    Wake,
    /// The attempt is getting somewhere on a slow line: a step of opening was
    /// made (TCP connected, TLS done, a key-exchange round), or a large message
    /// is still leaving. What is waited for counts from here.
    Progress(Attempt),
    /// The attempt can carry requests.
    Ready(Attempt),
    /// The attempt received valid, authenticated data.
    Heard(Attempt),
    /// Whether anything sent on the attempt still awaits its answer (an
    /// unacknowledged request or ping).
    Awaiting(Attempt, bool),
    /// The attempt still carries data, yet something on it never gets its
    /// answer: replace it.
    Stuck(Attempt),
    /// The attempt is gone.
    Closed(Attempt, Close),
    /// Time passed.
    Timeout,
}

/// Why the policy closed an attempt.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Why {
    /// It did not become ready in time.
    ConnectTimeout,
    /// An answer is overdue: the link is dead.
    Unresponsive,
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
    /// Ready.
    Online,
}

/// What the owner must do.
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
    /// Waiting until then to try again.
    Waiting(Instant),
    /// Connecting; the last sign of progress was at `since`.
    Opening { attempt: Attempt, since: Instant },
    /// Ready.
    Open(Open),
}

#[derive(Clone, Copy, Debug)]
struct Open {
    attempt: Attempt,
    since: Instant,
    /// Valid data has arrived.
    proven: bool,
    /// Something awaits an answer since then (moved by any data).
    awaiting_since: Option<Instant>,
    /// Last time anything was sent or received, for idle pings.
    last_activity: Instant,
    /// A wake probe must be answered by then.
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
    /// Consecutive failures since the last good link.
    failures: u32,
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
            status: Status::Idle,
            queue: VecDeque::new(),
        }
    }

    /// The ready attempt, if any.
    pub fn ready_attempt(&self) -> Option<Attempt> {
        match self.phase {
            Phase::Open(open) => Some(open.attempt),
            _ => None,
        }
    }

    /// The current attempt, opening or ready.
    pub fn current_attempt(&self) -> Option<Attempt> {
        match self.phase {
            Phase::Open(open) => Some(open.attempt),
            Phase::Opening { attempt, .. } => Some(attempt),
            Phase::Down | Phase::Waiting(_) => None,
        }
    }

    /// The status the user should see.
    pub fn status(&self) -> Status {
        self.status
    }

    /// Feeds one input at `now`. Drain [`Link::poll_output`] afterwards.
    pub fn handle_input(&mut self, now: Instant, input: Input) {
        self.now = self.now.max(now);
        match input {
            Input::Want(want) => {
                let was = std::mem::replace(&mut self.want, want);
                if want && !was {
                    self.start_over();
                } else if !want {
                    self.go_down(Why::NotWanted);
                }
            }
            Input::Network(available) => {
                let was = std::mem::replace(&mut self.network, available);
                if available && !was {
                    self.start_over();
                } else if !available {
                    self.go_down(Why::NetworkLost);
                }
            }
            // An attempt still opening is kept: route changes come in bursts,
            // and restarting on each could keep any from ever opening.
            Input::RouteChanged => {
                if self.ready_attempt().is_some() {
                    self.go_down(Why::RouteChanged);
                }
                self.start_over();
            }
            Input::Wake => match &mut self.phase {
                Phase::Open(open) => {
                    open.probe_deadline = Some(self.now.saturating_add(self.config.wake_probe));
                    open.awaiting_since.get_or_insert(self.now);
                    self.queue.push_back(Output::Ping(open.attempt));
                }
                _ => self.start_over(),
            },
            Input::Progress(attempt) => match &mut self.phase {
                Phase::Opening {
                    attempt: current,
                    since,
                } if *current == attempt => *since = now,
                Phase::Open(open) if open.attempt == attempt => {
                    if let Some(since) = &mut open.awaiting_since {
                        *since = now;
                    }
                }
                _ => {}
            },
            Input::Ready(attempt) => {
                if let Phase::Opening {
                    attempt: current, ..
                } = self.phase
                    && current == attempt
                {
                    self.phase = Phase::Open(Open {
                        attempt,
                        since: self.now,
                        proven: false,
                        awaiting_since: None,
                        last_activity: self.now,
                        probe_deadline: None,
                    });
                }
            }
            Input::Heard(attempt) => {
                if let Some(open) = self.open_link(attempt) {
                    open.proven = true;
                    open.probe_deadline = None;
                    open.last_activity = now;
                    if open.awaiting_since.is_some() {
                        open.awaiting_since = Some(now);
                    }
                }
            }
            Input::Awaiting(attempt, awaiting) => {
                if let Some(open) = self.open_link(attempt) {
                    if awaiting {
                        open.awaiting_since.get_or_insert(now);
                        open.last_activity = now;
                    } else if open.probe_deadline.is_none() {
                        open.awaiting_since = None;
                    }
                }
            }
            Input::Stuck(attempt) => {
                if self.open_link(attempt).is_some() {
                    self.fail(attempt, Why::Unresponsive);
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

    fn open_link(&mut self, attempt: Attempt) -> Option<&mut Open> {
        match &mut self.phase {
            Phase::Open(open) if open.attempt == attempt => Some(open),
            _ => None,
        }
    }

    /// Circumstances changed: earlier failures say nothing, connect now.
    fn start_over(&mut self) {
        self.failures = 0;
        if self.want && self.network && self.current_attempt().is_none() {
            self.open();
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

    /// Whether the link has been good for a while.
    fn settled(&self) -> bool {
        matches!(self.phase, Phase::Open(open) if open.proven
            && self.now.saturating_duration_since(open.since) >= self.config.settled_after)
    }

    /// The current attempt failed or closed; schedule the next one.
    fn closed(&mut self, close: Close) {
        if self.settled() {
            self.failures = 0;
        }
        self.phase = Phase::Down;
        if !self.want || !self.network {
            return;
        }
        let wait = match close {
            Close::Server(1001 | 1012) => {
                crate::uniform(Duration::ZERO, self.config.drain_spread, self.rng.as_mut())
            }
            Close::Server(1013) => {
                let (low, high) = self.config.overload_wait;
                crate::uniform(low, high, self.rng.as_mut())
            }
            _ => {
                let failures = self.failures as usize;
                self.failures = self.failures.saturating_add(1);
                if close == Close::KeyLost && failures == 0 {
                    Duration::ZERO
                } else {
                    let steps = &self.config.backoff;
                    let step = steps.get(failures).or(steps.last()).copied();
                    crate::jitter(
                        step.unwrap_or_default(),
                        self.config.backoff_jitter,
                        self.rng.as_mut(),
                    )
                }
            }
        };
        self.phase = Phase::Waiting(self.now.saturating_add(wait));
    }

    fn fail(&mut self, attempt: Attempt, why: Why) {
        self.queue.push_back(Output::Close(attempt, why));
        if why == Why::Unresponsive && self.settled() {
            // A good link that went silent was most likely lost on the way,
            // and each client notices at its own time: connect at once.
            self.phase = Phase::Down;
            self.start_over();
            self.failures = 1;
        } else {
            self.closed(Close::Error);
        }
    }

    fn run_timers(&mut self) {
        let now = self.now;
        match &mut self.phase {
            // `Waiting` exists only while a connection is wanted and possible.
            Phase::Waiting(at) if *at <= now => self.open(),
            Phase::Opening { attempt, since }
                if now.saturating_duration_since(*since) >= self.config.connect_timeout =>
            {
                let attempt = *attempt;
                self.fail(attempt, Why::ConnectTimeout);
            }
            Phase::Open(open) => {
                let attempt = open.attempt;
                let overdue = open
                    .awaiting_since
                    .is_some_and(|at| at.saturating_add(self.config.answer_timeout) <= now);
                if overdue || open.probe_deadline.is_some_and(|at| at <= now) {
                    self.fail(attempt, Why::Unresponsive);
                } else if open.awaiting_since.is_none()
                    && open.last_activity.saturating_add(self.config.idle_ping) <= now
                {
                    open.awaiting_since = Some(now);
                    open.last_activity = now;
                    self.queue.push_back(Output::Ping(attempt));
                }
            }
            _ => {}
        }
    }

    fn next_deadline(&self) -> Option<Instant> {
        match self.phase {
            Phase::Down => None,
            Phase::Waiting(at) => Some(at),
            Phase::Opening { since, .. } => Some(since.saturating_add(self.config.connect_timeout)),
            Phase::Open(open) => {
                let regular = match open.awaiting_since {
                    Some(since) => since.saturating_add(self.config.answer_timeout),
                    None => open.last_activity.saturating_add(self.config.idle_ping),
                };
                Some(open.probe_deadline.map_or(regular, |at| at.min(regular)))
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

    fn at(ms: u64) -> Instant {
        Instant::from_millis(ms)
    }

    fn drain(link: &mut Link) -> (Vec<Output>, Option<Instant>) {
        let mut out = Vec::new();
        loop {
            match link.poll_output() {
                Output::Timeout(at) => return (out, at),
                other => out.push(other),
            }
        }
    }

    /// A wanted link with its first attempt opening.
    fn opening(seed: u64) -> (Link, Attempt) {
        let mut link = Link::new(LinkConfig::default(), at(0), Box::new(SeededRng::new(seed)));
        link.handle_input(at(0), Input::Want(true));
        let attempt = link.current_attempt().expect("an attempt");
        drain(&mut link);
        (link, attempt)
    }

    #[test]
    fn an_idle_link_pings_and_dies_only_when_the_ping_goes_unanswered() {
        let (mut link, attempt) = opening(1);
        link.handle_input(at(100), Input::Ready(attempt));
        link.handle_input(at(150), Input::Heard(attempt));
        assert_eq!(drain(&mut link).1, Some(at(15_150)));
        link.handle_input(at(15_150), Input::Timeout);
        assert_eq!(
            drain(&mut link),
            (vec![Output::Ping(attempt)], Some(at(27_150)))
        );
        link.handle_input(at(27_150), Input::Timeout);
        assert_eq!(
            drain(&mut link).0[0],
            Output::Close(attempt, Why::Unresponsive)
        );
    }

    #[test]
    fn data_moves_the_answer_deadline_and_a_settled_link_stops_waiting() {
        let (mut link, attempt) = opening(1);
        link.handle_input(at(10), Input::Ready(attempt));
        link.handle_input(at(1_000), Input::Awaiting(attempt, true));
        link.handle_input(at(9_000), Input::Heard(attempt));
        link.handle_input(at(20_000), Input::Timeout);
        assert_eq!(link.ready_attempt(), Some(attempt));
        link.handle_input(at(20_500), Input::Awaiting(attempt, false));
        link.handle_input(at(40_000), Input::Timeout);
        assert_eq!(link.ready_attempt(), Some(attempt));
    }

    #[test]
    fn a_drain_close_spreads_the_reconnect_without_counting_a_failure() {
        let (mut link, attempt) = opening(7);
        link.handle_input(at(10), Input::Ready(attempt));
        link.handle_input(at(1_000), Input::Closed(attempt, Close::Server(1001)));
        let wait = drain(&mut link).1.expect("a retry").as_millis() - 1_000;
        assert!(wait <= 5_000, "{wait}");
        assert_eq!(link.failures, 0);
    }

    #[test]
    fn handshake_progress_keeps_a_slow_connect_alive_and_silence_still_times_out() {
        let (mut link, attempt) = opening(1);
        link.handle_input(at(8_000), Input::Progress(attempt));
        link.handle_input(at(16_000), Input::Progress(attempt));
        link.handle_input(at(25_000), Input::Timeout);
        assert_eq!(link.current_attempt(), Some(attempt));
        link.handle_input(at(26_000), Input::Timeout);
        assert_eq!(
            drain(&mut link).0[0],
            Output::Close(attempt, Why::ConnectTimeout)
        );
    }

    #[test]
    fn a_message_still_leaving_is_not_overdue_and_one_that_stands_still_is() {
        let (mut link, attempt) = opening(1);
        link.handle_input(at(10), Input::Ready(attempt));
        link.handle_input(at(1_000), Input::Awaiting(attempt, true));
        for second in 2..60 {
            link.handle_input(at(second * 1_000), Input::Progress(attempt));
        }
        assert_eq!(link.ready_attempt(), Some(attempt));
        link.handle_input(at(70_900), Input::Timeout);
        assert_eq!(link.ready_attempt(), Some(attempt));
        link.handle_input(at(71_000), Input::Timeout);
        let out = drain(&mut link).0;
        assert!(out.contains(&Output::Close(attempt, Why::Unresponsive)));
    }

    #[test]
    fn a_server_that_accepts_and_drops_still_backs_off() {
        let (mut link, mut attempt) = opening(3);
        let mut now = 0;
        for _ in 0..6 {
            link.handle_input(at(now), Input::Ready(attempt));
            link.handle_input(at(now), Input::Heard(attempt));
            link.handle_input(at(now + 5), Input::Closed(attempt, Close::Server(1002)));
            now = drain(&mut link).1.expect("a retry").as_millis();
            link.handle_input(at(now), Input::Timeout);
            attempt = link.current_attempt().expect("the next attempt");
            drain(&mut link);
        }
        assert_eq!(link.failures, 6);
        link.handle_input(at(now), Input::Ready(attempt));
        link.handle_input(at(now + 1), Input::Heard(attempt));
        link.handle_input(at(now + 11_000), Input::Closed(attempt, Close::Error));
        assert_eq!(link.failures, 1, "a link that lasted forgives the past");
    }

    #[test]
    fn a_lost_key_reconnects_at_once_but_only_once() {
        let (mut link, attempt) = opening(1);
        link.handle_input(at(100), Input::Closed(attempt, Close::KeyLost));
        let next = link.current_attempt().expect("reconnects in the same turn");
        assert_ne!(next, attempt);
        link.handle_input(at(200), Input::Closed(next, Close::KeyLost));
        assert_eq!(link.current_attempt(), None);
        assert!(drain(&mut link).1.expect("a retry") >= at(700));
    }

    #[test]
    fn a_wake_probe_replaces_a_dead_link_quickly() {
        let (mut link, attempt) = opening(1);
        link.handle_input(at(10), Input::Ready(attempt));
        link.handle_input(at(20), Input::Heard(attempt));
        link.handle_input(at(5_000), Input::Wake);
        assert_eq!(
            drain(&mut link),
            (
                vec![Output::Status(Status::Online), Output::Ping(attempt)],
                Some(at(7_000))
            )
        );
        link.handle_input(at(7_000), Input::Timeout);
        assert_eq!(
            drain(&mut link).0[0],
            Output::Close(attempt, Why::Unresponsive)
        );
    }

    #[test]
    fn a_late_event_from_a_replaced_link_is_ignored() {
        let (mut link, old) = opening(1);
        link.handle_input(at(3), Input::RouteChanged);
        assert_eq!(link.current_attempt(), Some(old), "still opening: kept");
        link.handle_input(at(4), Input::Ready(old));
        link.handle_input(at(5), Input::RouteChanged);
        let new = link.current_attempt().expect("a new attempt");
        assert_ne!(old, new);
        link.handle_input(at(6), Input::Closed(old, Close::Error));
        link.handle_input(at(7), Input::Ready(old));
        assert_eq!(link.current_attempt(), Some(new));
        assert_eq!(link.ready_attempt(), None);
    }
}

//! Every RPC in one ledger: what waits, what is on the wire, and the single
//! outcome each caller gets.
//!
//! A call waits here while there is no session. When there is one, [`Calls`]
//! hands out the next call that fits ([`Calls::next_to_send`]); the owner gives it to
//! the session and reports back what happened. Whatever happens to links in
//! between, each call ends exactly once ([`Calls::poll_finished`]).
//!
//! Rules it keeps:
//! - Losing a link never fails a call by itself. A read, or a write the
//!   application deduplicates, is sent again; a write that may run only once
//!   ends as [`Outcome::Unknown`] when nothing can tell whether it ran.
//! - A call without a deadline waits as long as it takes. With one, its end
//!   says whether its bytes ever left.
//! - Each [`Class`] has its own ceiling, so a queue of sends cannot starve
//!   sync or a screen that is loading. Within a class, calls go in order.

use inline_session::{Instant, Rng};
use std::collections::{BTreeMap, VecDeque};
use std::time::Duration;

/// Identity of one call for its whole life.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CallId(pub u64);

/// What may happen to a call whose bytes left but whose answer is lost.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Replay {
    /// It changes nothing: send it again.
    Read,
    /// The application deduplicates it (a random ID, a set operation): send it
    /// again.
    Safe,
    /// A second time finds nothing left to change (a delete, a reaction): send
    /// it again only when its answer is lost. A server failure ends it.
    IfLost,
    /// It may run only once: never send it again as a new request.
    Once,
}

/// Who is waiting, which decides what goes first and how much of the wire it
/// may hold.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Class {
    /// Somebody is looking at a screen that waits for it.
    Direct,
    /// Update discovery and catch-up.
    Sync,
    /// Queued application work.
    Outbox,
}

/// Highest priority first.
const CLASSES: [Class; 3] = [Class::Direct, Class::Sync, Class::Outbox];

/// Tunables.
#[derive(Clone, Debug)]
pub struct CallsConfig {
    /// Calls on the wire at once. The server allows 64 per connection.
    pub capacity: usize,
    /// Ceiling per class: direct, sync, outbox.
    pub class_capacity: [usize; 3],
    /// Calls that may wait; past this a new one is refused.
    pub max_waiting: usize,
    /// How often a call the server refused before running it is tried again.
    pub max_refusals: u32,
    /// First delay after such a refusal; doubles each time.
    pub refusal_delay: Duration,
    /// Longest such delay.
    pub refusal_delay_max: Duration,
    /// A call that got no answer for this long on a live link is stuck. The
    /// server answers everything within 30 s, if only to say it does not know.
    pub stuck_after: Duration,
}

impl Default for CallsConfig {
    fn default() -> Self {
        Self {
            capacity: 60,
            class_capacity: [48, 8, 32],
            max_waiting: 1_024,
            max_refusals: 4,
            refusal_delay: Duration::from_millis(500),
            refusal_delay_max: Duration::from_secs(8),
            stuck_after: Duration::from_secs(75),
        }
    }
}

/// How a call ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome<A> {
    /// The server answered (with a result or an application error).
    Answered(A),
    /// Its bytes left and no answer can be had: it may have run.
    Unknown,
    /// Its deadline passed.
    Expired {
        /// Whether its bytes ever left.
        sent: bool,
    },
    /// The server refused it before running it: a few times, or once for queued
    /// work, which has its own way of trying again.
    Refused,
    /// Queued work only: its link closed before its bytes left.
    Unsent,
    /// Too many calls are waiting.
    Full,
    /// Its caller gave up.
    Cancelled {
        /// Whether its bytes ever left.
        sent: bool,
    },
}

#[derive(Debug)]
struct Call<R> {
    request: R,
    class: Class,
    replay: Replay,
    deadline: Option<Instant>,
    /// An earlier session handed its bytes to a socket.
    transmitted: bool,
    /// A session has it now. Its bytes may leave at any moment.
    on_wire: bool,
    /// When the current link got it.
    wired_at: Instant,
    refusals: u32,
    /// It was stuck once already.
    stuck: bool,
    /// Not before this, after a refusal.
    not_before: Option<Instant>,
}

impl<R> Call<R> {
    fn may_have_run(&self) -> bool {
        self.transmitted || self.on_wire
    }
}

/// The ledger. `R` is a request, `A` an answer.
#[derive(Debug)]
pub struct Calls<R, A> {
    config: CallsConfig,
    calls: BTreeMap<CallId, Call<R>>,
    waiting: [VecDeque<CallId>; 3],
    on_wire: [usize; 3],
    finished: VecDeque<(CallId, Outcome<A>)>,
    next_id: u64,
}

impl<R, A> Calls<R, A> {
    /// An empty ledger.
    pub fn new(config: CallsConfig) -> Self {
        Self {
            config,
            calls: BTreeMap::new(),
            waiting: Default::default(),
            on_wire: [0; 3],
            finished: VecDeque::new(),
            next_id: 1,
        }
    }

    /// Admits a call. It ends exactly once, through [`Calls::poll_finished`].
    pub fn start(
        &mut self,
        request: R,
        class: Class,
        replay: Replay,
        deadline: Option<Instant>,
    ) -> CallId {
        let id = CallId(self.next_id);
        self.next_id += 1;
        if self.waiting.iter().map(VecDeque::len).sum::<usize>() >= self.config.max_waiting {
            self.finished.push_back((id, Outcome::Full));
            return id;
        }
        self.calls.insert(
            id,
            Call {
                request,
                class,
                replay,
                deadline,
                transmitted: false,
                on_wire: false,
                wired_at: Instant::ZERO,
                refusals: 0,
                stuck: false,
                not_before: None,
            },
        );
        self.waiting[class as usize].push_back(id);
        id
    }

    /// The caller gave up. Returns whether a session has the call and must
    /// forget it; its answer, if one comes, is ignored.
    pub fn cancel(&mut self, id: CallId) -> bool {
        let Some(call) = self.remove(id) else {
            return false;
        };
        let sent = call.may_have_run();
        self.finished.push_back((id, Outcome::Cancelled { sent }));
        call.on_wire
    }

    /// Drops a call without an outcome, for an owner that already moved on.
    /// Returns what [`Calls::cancel`] does.
    pub fn abandon(&mut self, id: CallId) -> bool {
        self.remove(id).is_some_and(|call| call.on_wire)
    }

    /// The next call to put on an open session, marked as being on the wire.
    /// Call until it returns `None`.
    pub fn next_to_send(&mut self, now: Instant) -> Option<(CallId, &R)> {
        if self.on_wire.iter().sum::<usize>() >= self.config.capacity {
            return None;
        }
        let id = CLASSES.into_iter().find_map(|class| {
            let index = class as usize;
            if self.on_wire[index] >= self.config.class_capacity[index] {
                return None;
            }
            let calls = &self.calls;
            let position = self.waiting[index].iter().position(|id| {
                calls
                    .get(id)
                    .is_some_and(|call| call.not_before.is_none_or(|at| at <= now))
            })?;
            self.waiting[index].remove(position)
        })?;
        let call = self.calls.get_mut(&id)?;
        call.on_wire = true;
        call.wired_at = now;
        call.not_before = None;
        self.on_wire[call.class as usize] += 1;
        Some((id, &call.request))
    }

    /// The server answered.
    pub fn answered(&mut self, id: CallId, answer: A) {
        if self.remove(id).is_some() {
            self.finished.push_back((id, Outcome::Answered(answer)));
        }
    }

    /// The server refused the call before running it (busy, draining). It is
    /// safe to send again whatever its class. Queued work goes back to its
    /// queue: what is on record about it has to change first.
    pub fn refused(&mut self, id: CallId, now: Instant, rng: &mut dyn Rng) {
        let Some(call) = self.calls.get_mut(&id) else {
            return;
        };
        call.refusals += 1;
        if call.class == Class::Outbox || call.refusals > self.config.max_refusals {
            // An earlier try may have run.
            let unclear =
                call.class != Class::Outbox && call.transmitted && call.replay != Replay::Read;
            self.remove(id);
            self.finished.push_back((
                id,
                if unclear {
                    Outcome::Unknown
                } else {
                    Outcome::Refused
                },
            ));
            return;
        }
        let doubled = self
            .config
            .refusal_delay
            .saturating_mul(1 << (call.refusals - 1).min(16))
            .min(self.config.refusal_delay_max);
        call.not_before = Some(now.saturating_add(crate::jitter(doubled, 250, rng)));
        self.wait_again(id);
    }

    /// The session let go of the call without an answer: its link closed, or
    /// the request grew too old to resend. `transmitted` says whether this
    /// session handed its bytes to the socket. While the link lives (`linked`)
    /// it means the server lost the answer: one more try, like a call that got
    /// stuck.
    pub fn released(&mut self, id: CallId, transmitted: bool, linked: bool) {
        let Some(call) = self.calls.get_mut(&id) else {
            return;
        };
        call.transmitted |= transmitted;
        if transmitted && (call.replay == Replay::Once || (linked && call.stuck)) {
            self.remove(id);
            self.finished.push_back((id, Outcome::Unknown));
        } else if !call.transmitted && call.class == Class::Outbox {
            self.remove(id);
            self.finished.push_back((id, Outcome::Unsent));
        } else {
            call.stuck |= transmitted && linked;
            self.wait_again(id);
        }
    }

    /// Ends queued work that no session has and whose bytes never left. Without
    /// a link its queue keeps it, not this ledger.
    pub fn take_back(&mut self) {
        let idle: Vec<CallId> = self.waiting[Class::Outbox as usize]
            .iter()
            .filter(|id| self.calls.get(id).is_some_and(|call| !call.transmitted))
            .copied()
            .collect();
        for id in idle {
            self.remove(id);
            self.finished.push_back((id, Outcome::Unsent));
        }
    }

    /// Ends every call whose deadline has passed. Returns the ones a session
    /// has and must forget.
    pub fn expire(&mut self, now: Instant) -> Vec<CallId> {
        let due: Vec<CallId> = self
            .calls
            .iter()
            .filter(|(_, call)| call.deadline.is_some_and(|at| at <= now))
            .map(|(id, _)| *id)
            .collect();
        due.into_iter()
            .filter(|id| {
                let Some(call) = self.remove(*id) else {
                    return false;
                };
                let sent = call.may_have_run();
                self.finished.push_back((*id, Outcome::Expired { sent }));
                call.on_wire
            })
            .collect()
    }

    /// Whoever has the calls now had no chance to answer them yet: a new link
    /// carries them, or time passed without anybody running.
    pub fn restart_clocks(&mut self, now: Instant) {
        for call in self.calls.values_mut().filter(|call| call.on_wire) {
            call.wired_at = now;
        }
    }

    /// Finds calls that got no answer for too long although the link lives. A
    /// first time asks for a new link (`true`), on which they are sent again;
    /// a second time ends them. Also returns the ended ones, for the session to
    /// forget.
    pub fn stuck(&mut self, now: Instant) -> (bool, Vec<CallId>) {
        let limit = self.config.stuck_after;
        let mut replace_link = false;
        let mut ended = Vec::new();
        for (id, call) in &mut self.calls {
            if call.on_wire && call.wired_at.saturating_add(limit) <= now {
                if std::mem::replace(&mut call.stuck, true) {
                    ended.push(*id);
                } else {
                    replace_link = true;
                }
            }
        }
        for id in &ended {
            self.remove(*id);
            self.finished.push_back((*id, Outcome::Unknown));
        }
        (replace_link, ended)
    }

    /// The next ended call, in the order they ended.
    pub fn poll_finished(&mut self) -> Option<(CallId, Outcome<A>)> {
        self.finished.pop_front()
    }

    /// When something here needs attention, given whether calls can be sent.
    /// A retry that is already due waits for a free place, not for time.
    pub fn deadline(&self, online: bool, now: Instant) -> Option<Instant> {
        self.calls
            .values()
            .flat_map(|call| {
                let retry = call
                    .not_before
                    .filter(|at| online && !call.on_wire && *at > now);
                let stuck = (online && call.on_wire)
                    .then(|| call.wired_at.saturating_add(self.config.stuck_after));
                [call.deadline, retry, stuck]
            })
            .flatten()
            .min()
    }

    /// Whether the call is still open.
    pub fn contains(&self, id: CallId) -> bool {
        self.calls.contains_key(&id)
    }

    /// Whether a session has the call.
    pub fn is_on_wire(&self, id: CallId) -> bool {
        self.calls.get(&id).is_some_and(|call| call.on_wire)
    }

    /// The calls a session has, oldest first.
    pub fn on_wire_ids(&self) -> impl Iterator<Item = CallId> + '_ {
        self.calls
            .iter()
            .filter(|(_, call)| call.on_wire)
            .map(|(id, _)| *id)
    }

    /// Calls waiting for a session or for capacity.
    pub fn waiting(&self) -> usize {
        self.waiting.iter().map(VecDeque::len).sum()
    }

    /// Calls on the wire.
    pub fn on_wire(&self) -> usize {
        self.on_wire.iter().sum()
    }

    fn remove(&mut self, id: CallId) -> Option<Call<R>> {
        let call = self.calls.remove(&id)?;
        let index = call.class as usize;
        if call.on_wire {
            self.on_wire[index] -= 1;
        } else {
            self.waiting[index].retain(|waiting| *waiting != id);
        }
        Some(call)
    }

    /// Back into its class's queue, in admission order: a resend does not lose
    /// its place to younger calls.
    fn wait_again(&mut self, id: CallId) {
        let Some(call) = self.calls.get_mut(&id) else {
            return;
        };
        let index = call.class as usize;
        if !std::mem::take(&mut call.on_wire) {
            return;
        }
        self.on_wire[index] -= 1;
        let queue = &mut self.waiting[index];
        let position = queue.partition_point(|waiting| *waiting < id);
        queue.insert(position, id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_session::SeededRng;

    type Ledger = Calls<&'static str, u32>;

    fn at(ms: u64) -> Instant {
        Instant::from_millis(ms)
    }

    fn ledger() -> Ledger {
        Calls::new(CallsConfig::default())
    }

    fn drain(calls: &mut Ledger, now: Instant) -> Vec<&'static str> {
        let mut sent = Vec::new();
        while let Some((_, request)) = calls.next_to_send(now) {
            sent.push(*request);
        }
        sent
    }

    #[test]
    fn a_lost_link_resends_reads_and_reports_a_once_write_as_unknown() {
        let mut calls = ledger();
        let read = calls.start("read", Class::Direct, Replay::Read, None);
        let safe = calls.start("safe", Class::Outbox, Replay::Safe, None);
        let once = calls.start("once", Class::Outbox, Replay::Once, None);
        assert_eq!(drain(&mut calls, at(0)), ["read", "safe", "once"]);
        for id in [read, safe, once] {
            calls.released(id, true, false);
        }
        assert_eq!(calls.poll_finished(), Some((once, Outcome::Unknown)));
        assert_eq!(calls.poll_finished(), None);
        assert_eq!(drain(&mut calls, at(1)), ["read", "safe"]);
        calls.answered(read, 7);
        assert_eq!(calls.poll_finished(), Some((read, Outcome::Answered(7))));
    }

    #[test]
    fn an_answer_lost_on_a_live_link_gets_one_more_try() {
        let mut calls = ledger();
        let read = calls.start("read", Class::Direct, Replay::Read, None);
        drain(&mut calls, at(0));
        calls.released(read, true, true);
        assert_eq!(drain(&mut calls, at(0)), ["read"]);
        calls.released(read, true, true);
        assert_eq!(calls.poll_finished(), Some((read, Outcome::Unknown)));
    }

    #[test]
    fn a_once_write_whose_bytes_never_left_waits_for_the_next_link() {
        let mut calls = ledger();
        let once = calls.start("once", Class::Direct, Replay::Once, None);
        assert!(calls.next_to_send(at(0)).is_some());
        calls.released(once, false, false);
        assert_eq!(calls.poll_finished(), None);
        assert_eq!(drain(&mut calls, at(1)), ["once"]);
    }

    #[test]
    fn a_queue_of_sends_leaves_room_for_a_screen() {
        let mut calls = ledger();
        for _ in 0..100 {
            calls.start("send", Class::Outbox, Replay::Safe, None);
        }
        assert_eq!(drain(&mut calls, at(0)).len(), 32);
        calls.start("open chat", Class::Direct, Replay::Read, None);
        assert_eq!(drain(&mut calls, at(0)), ["open chat"]);
    }

    #[test]
    fn a_resend_keeps_its_place() {
        let mut calls = ledger();
        let first = calls.start("1", Class::Outbox, Replay::Safe, None);
        calls.start("2", Class::Outbox, Replay::Safe, None);
        assert_eq!(calls.next_to_send(at(0)).map(|(id, _)| id), Some(first));
        calls.released(first, true, false);
        assert_eq!(drain(&mut calls, at(0)), ["1", "2"]);
    }

    #[test]
    fn expiry_says_whether_bytes_left() {
        let mut calls = ledger();
        let offline = calls.start("a", Class::Direct, Replay::Once, Some(at(10)));
        assert_eq!(calls.deadline(false, at(0)), Some(at(10)));
        calls.expire(at(10));
        assert_eq!(
            calls.poll_finished(),
            Some((offline, Outcome::Expired { sent: false }))
        );
        let online = calls.start("b", Class::Direct, Replay::Once, Some(at(20)));
        drain(&mut calls, at(11));
        calls.expire(at(20));
        assert_eq!(
            calls.poll_finished(),
            Some((online, Outcome::Expired { sent: true }))
        );
        assert_eq!((calls.waiting(), calls.on_wire()), (0, 0));
    }

    #[test]
    fn a_stuck_call_asks_for_a_new_link_once_then_ends() {
        let mut calls = ledger();
        let id = calls.start("w", Class::Direct, Replay::Safe, None);
        drain(&mut calls, at(0));
        assert_eq!(calls.deadline(true, at(0)), Some(at(75_000)));
        assert_eq!(calls.stuck(at(74_999)), (false, vec![]));
        assert_eq!(calls.stuck(at(75_000)), (true, vec![]));
        calls.restart_clocks(at(76_000));
        assert_eq!(calls.stuck(at(151_000)), (false, vec![id]));
        assert_eq!(calls.poll_finished(), Some((id, Outcome::Unknown)));
    }

    #[test]
    fn a_refused_call_backs_off_then_gives_up() {
        let mut rng = SeededRng::new(1);
        let mut calls = ledger();
        let id = calls.start("w", Class::Direct, Replay::Once, None);
        let mut now = at(0);
        for _ in 0..4 {
            assert!(calls.next_to_send(now).is_some());
            calls.refused(id, now, &mut rng);
            assert!(calls.next_to_send(now).is_none(), "waits out the refusal");
            let retry = calls.deadline(true, now).expect("a retry time");
            assert!(retry > now);
            now = retry;
        }
        assert!(calls.next_to_send(now).is_some());
        calls.refused(id, now, &mut rng);
        assert_eq!(calls.poll_finished(), Some((id, Outcome::Refused)));
    }
}

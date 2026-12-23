//! Queued work: things the application wants done on the server, in order,
//! surviving reconnects and restarts.
//!
//! The host owns what an item *is* (its request, its saved record, what its
//! result does to the database). [`Outbox`] owns when each step happens:
//!
//! ```text
//! submit -> (blocked) -> queued -> Prepare -> on the wire -> Apply -> Settled
//! ```
//!
//! Rules it keeps:
//! - Every item ends in exactly one [`Output::Settled`]. Until then it holds
//!   its lane; after it, never.
//! - Items in one lane go in submission order. A blocked or retrying item
//!   holds back the ones behind it; other lanes go on.
//! - An item is prepared only when it can be sent right away. The host makes
//!   "this may have run" durable before it answers [`Output::Prepare`], so a
//!   crash can never forget that bytes may have left.
//! - An item that may run only once and lost its answer settles as
//!   [`Settlement::Unknown`]; it is never sent as a new request.
//! - An item that did not run (it never left, or the server refused it) is
//!   prepared again before its next try.
//! - Only work that cannot have run can be cancelled. Cancelling any other
//!   changes nothing here: only its answer tells what became of it. The host may
//!   stop waiting for it. A read changes nothing, so one that waits can always
//!   be cancelled.

use crate::calls::{Outcome, Replay};
use inline_session::{Instant, Rng};
use std::collections::{BTreeMap, VecDeque};
use std::time::Duration;

/// Identity of one item. Lower was submitted earlier.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ItemId(pub u64);

/// What the outbox needs to know about an item.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Item {
    /// Items with the same lane go one after another. `None` is unordered.
    pub lane: Option<String>,
    /// The next item of the lane may follow this one onto the wire before its
    /// answer, when both allow it: the server runs one connection's requests
    /// for a lane in arrival order.
    pub pipelined: bool,
    /// What may happen when the answer is lost.
    pub replay: Replay,
    /// It must wait for [`Outbox::unblock`], at most until then.
    pub blocked: Option<Blocked>,
    /// Worth sending only now: it is dropped while offline, when it gets older
    /// than this, and when a newer item with the same key arrives.
    pub ephemeral: Option<Ephemeral>,
    /// Restored from a record that says its bytes may have left before the
    /// last process ended.
    pub maybe_sent: bool,
}

impl Default for Item {
    fn default() -> Self {
        Self {
            lane: None,
            pipelined: false,
            replay: Replay::Once,
            blocked: None,
            ephemeral: None,
            maybe_sent: false,
        }
    }
}

/// An item waiting for something outside the outbox.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Blocked {
    /// Settle as [`Settlement::Expired`] if still blocked then.
    pub until: Option<Instant>,
}

/// An item that is stale soon.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Ephemeral {
    /// A newer unsent item with this key replaces an older one.
    pub key: Option<String>,
    /// Drop it when still unsent then.
    pub expires_at: Instant,
}

/// Tunables.
#[derive(Clone, Debug)]
pub struct OutboxConfig {
    /// Items being prepared or on the wire at once.
    pub capacity: usize,
    /// How often an item that may be sent again is retried after the server
    /// failed to run it (busy, internal error).
    pub max_retries: u32,
    /// First delay of such a retry; doubles each time.
    pub retry_base: Duration,
    /// Longest such delay without a hint from the server.
    pub retry_max: Duration,
}

impl Default for OutboxConfig {
    fn default() -> Self {
        Self {
            capacity: 32,
            max_retries: 5,
            retry_base: Duration::from_secs(1),
            retry_max: Duration::from_secs(30),
        }
    }
}

impl OutboxConfig {
    fn backoff(&self, failures: u32) -> Duration {
        self.retry_base
            .saturating_mul(1 << failures.saturating_sub(1).min(16))
            .min(self.retry_max)
    }
}

/// How the server's answer to an item is to be taken.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    /// A result to apply.
    Accepted,
    /// A definite no: sending it again cannot help.
    Rejected,
    /// The server asked to slow down and did not run it.
    SlowDown {
        /// Its hint, if it gave one.
        retry_after: Option<Duration>,
    },
    /// The server failed while handling it: it may have run.
    Failed,
}

/// How an item ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Settlement<A> {
    /// The server accepted it and the host applied the result.
    Done,
    /// The server said no, for good or too many times.
    Rejected(A),
    /// It may have run and nothing can tell.
    Unknown,
    /// It waited too long (blocked, or ephemeral), or was ephemeral and there
    /// was no connection. Its bytes never left.
    Expired,
    /// It was cancelled before it can have run, or replaced by a newer ephemeral
    /// item. A replaced one can have run in an earlier try.
    Cancelled,
    /// The host could not prepare its request.
    Unprepared,
}

/// What the owner must do next.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Output<A> {
    /// Build this item's request, make "may have run" durable if the item is
    /// saved, and answer with [`Outbox::prepared`].
    Prepare(ItemId),
    /// Apply this item's result and answer with [`Outbox::applied`].
    Apply(ItemId, A),
    /// This item, which is not a read, did not run: the server refused it, or it
    /// never left. It goes again later, after another
    /// [`Prepare`](Output::Prepare). Until then its record should say so: after a
    /// restart, work that may have run cannot be cancelled, and is given up on when
    /// it may run only once.
    Unsent(ItemId),
    /// The item ended. Forget its record.
    Settled(ItemId, Settlement<A>),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum State {
    Blocked,
    Queued,
    Preparing,
    OnWire,
    RetryAt(Instant),
    Applying,
}

/// What a lane has ahead of its next item.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ahead {
    /// Only items on the wire that others may follow.
    OnWire,
    /// Something that must go, or end, first.
    Unsent,
}

#[derive(Debug)]
struct Entry {
    item: Item,
    state: State,
    retries: u32,
    /// How often in a row the server refused to run it.
    refusals: u32,
    /// An earlier try, or an earlier process, may have run it.
    may_have_run: bool,
}

/// The queue. `A` is an answer.
#[derive(Debug)]
pub struct Outbox<A> {
    config: OutboxConfig,
    items: BTreeMap<ItemId, Entry>,
    queue: VecDeque<Output<A>>,
    next_id: u64,
}

impl<A> Outbox<A> {
    /// An empty queue.
    pub fn new(config: OutboxConfig) -> Self {
        Self {
            config,
            items: BTreeMap::new(),
            queue: VecDeque::new(),
            next_id: 1,
        }
    }

    /// Admits an item. The host saves its record first. `online` says whether
    /// requests can be sent now.
    pub fn submit(&mut self, item: Item, online: bool) -> ItemId {
        let id = ItemId(self.next_id);
        self.next_id += 1;
        if item.ephemeral.is_some() && !online {
            self.queue
                .push_back(Output::Settled(id, Settlement::Expired));
            return id;
        }
        if item.maybe_sent && item.replay == Replay::Once {
            self.queue
                .push_back(Output::Settled(id, Settlement::Unknown));
            return id;
        }
        if let Some(Ephemeral { key: Some(key), .. }) = &item.ephemeral {
            let replaced: Vec<ItemId> = self
                .items
                .iter()
                .filter(|(_, entry)| {
                    matches!(
                        entry.state,
                        State::Queued | State::Blocked | State::RetryAt(_)
                    ) && entry
                        .item
                        .ephemeral
                        .as_ref()
                        .is_some_and(|other| other.key.as_ref() == Some(key))
                })
                .map(|(id, _)| *id)
                .collect();
            for id in replaced {
                self.settle(id, Settlement::Cancelled);
            }
        }
        let state = if item.blocked.is_some() {
            State::Blocked
        } else {
            State::Queued
        };
        let may_have_run = item.maybe_sent;
        self.items.insert(
            id,
            Entry {
                item,
                state,
                retries: 0,
                refusals: 0,
                may_have_run,
            },
        );
        id
    }

    /// What the item waited for is there. `lane` moves it to another lane (its
    /// target changed while it waited); it keeps its place in time.
    pub fn unblock(&mut self, id: ItemId, lane: Option<String>) {
        if let Some(entry) = self.items.get_mut(&id)
            && entry.state == State::Blocked
        {
            entry.state = State::Queued;
            if lane.is_some() {
                entry.item.lane = lane;
            }
        }
    }

    /// The answer to a try of this item is lost, so that try may have run,
    /// whatever becomes of the next ones.
    pub fn lost_answer(&mut self, id: ItemId) {
        if let Some(entry) = self.items.get_mut(&id) {
            entry.may_have_run = true;
        }
    }

    /// Cancels work that cannot have run. Returns whether it was cancelled; any
    /// other goes on and settles as usual. `on_wire` says whether a connection has
    /// the item's call: one that waits for the next connection has not left.
    pub fn cancel(&mut self, id: ItemId, on_wire: bool) -> bool {
        let can = self.items.get(&id).is_some_and(|entry| {
            let left = match entry.state {
                State::Blocked | State::Queued | State::Preparing | State::RetryAt(_) => false,
                State::OnWire => on_wire,
                State::Applying => true,
            };
            !left && !entry.may_have_changed()
        });
        if can {
            self.settle(id, Settlement::Cancelled);
        }
        can
    }

    /// The answer to [`Output::Prepare`]. Returns whether the item still wants
    /// its request sent.
    pub fn prepared(&mut self, id: ItemId, ok: bool) -> bool {
        let Some(entry) = self
            .items
            .get_mut(&id)
            .filter(|entry| entry.state == State::Preparing)
        else {
            return false;
        };
        if ok {
            entry.state = State::OnWire;
        } else {
            self.settle(id, Settlement::Unprepared);
        }
        ok
    }

    /// The item's replay class, for the call that carries it.
    pub fn replay(&self, id: ItemId) -> Option<Replay> {
        self.items.get(&id).map(|entry| entry.item.replay)
    }

    /// The item's call ended.
    pub fn finished(
        &mut self,
        id: ItemId,
        outcome: Outcome<A>,
        verdict: impl FnOnce(&A) -> Verdict,
        now: Instant,
        rng: &mut dyn Rng,
    ) {
        let Some(entry) = self.items.get_mut(&id) else {
            return;
        };
        let replay = entry.item.replay;
        let once = replay == Replay::Once;
        match outcome {
            Outcome::Answered(answer) => match verdict(&answer) {
                Verdict::Accepted => {
                    entry.state = State::Applying;
                    self.queue.push_back(Output::Apply(id, answer));
                }
                Verdict::Rejected => self.settle(id, Settlement::Rejected(answer)),
                Verdict::Failed if once || replay == Replay::IfLost => {
                    self.settle(id, Settlement::Rejected(answer));
                }
                Verdict::Failed => {
                    entry.may_have_run = true;
                    self.retry(id, None, Settlement::Rejected(answer), now, rng);
                }
                Verdict::SlowDown { retry_after } => {
                    self.retry(id, retry_after, Settlement::Rejected(answer), now, rng);
                    self.unsent(id);
                }
            },
            Outcome::Unknown if once => self.settle(id, Settlement::Unknown),
            Outcome::Unknown => {
                entry.may_have_run = true;
                self.retry(id, None, Settlement::Unknown, now, rng);
            }
            // It never ran, so it may go again however often that takes.
            Outcome::Refused | Outcome::Full => {
                entry.refusals += 1;
                let delay = crate::jitter(self.config.backoff(entry.refusals), 200, rng);
                entry.state = State::RetryAt(now.saturating_add(delay));
                self.unsent(id);
            }
            Outcome::Unsent => {
                entry.state = State::Queued;
                self.unsent(id);
            }
            Outcome::Expired { sent } | Outcome::Cancelled { sent } => {
                let settlement = if sent && once {
                    Settlement::Unknown
                } else {
                    Settlement::Expired
                };
                self.settle(id, settlement);
            }
        }
    }

    /// The answer to [`Output::Apply`].
    pub fn applied(&mut self, id: ItemId) {
        if self
            .items
            .get(&id)
            .is_some_and(|entry| entry.state == State::Applying)
        {
            self.settle(id, Settlement::Done);
        }
    }

    /// The connection is gone: ephemeral items are stale now. Returns the ones
    /// whose calls must be dropped.
    pub fn offline(&mut self) -> Vec<ItemId> {
        let stale: Vec<(ItemId, State)> = self
            .items
            .iter()
            .filter(|(_, entry)| entry.item.ephemeral.is_some() && entry.state != State::Applying)
            .map(|(id, entry)| (*id, entry.state))
            .collect();
        for (id, _) in &stale {
            self.settle(*id, Settlement::Expired);
        }
        stale
            .into_iter()
            .filter(|(_, state)| *state == State::OnWire)
            .map(|(id, _)| id)
            .collect()
    }

    /// Expires what waited too long, then starts whatever may go. `ordered`
    /// says whether this connection runs a lane's requests in arrival order.
    pub fn pump(&mut self, now: Instant, online: bool, ordered: bool) {
        let expired: Vec<ItemId> = self
            .items
            .iter()
            .filter(|(_, entry)| entry.expiry().is_some_and(|at| at <= now))
            .map(|(id, _)| *id)
            .collect();
        for id in expired {
            self.settle(id, Settlement::Expired);
        }
        if !online {
            return;
        }
        let mut free = self.config.capacity.saturating_sub(
            self.items
                .values()
                .filter(|entry| matches!(entry.state, State::Preparing | State::OnWire))
                .count(),
        );
        // Oldest first, remembering what each lane has ahead of the next item.
        let mut lanes: BTreeMap<&str, Ahead> = BTreeMap::new();
        for (id, entry) in &mut self.items {
            let follows = ordered && entry.item.pipelined;
            let lane = entry.item.lane.as_deref();
            let ahead = lane.and_then(|lane| lanes.get(lane).copied());
            let may_go = match ahead {
                None => true,
                Some(Ahead::OnWire) => follows,
                Some(Ahead::Unsent) => false,
            };
            let due = match entry.state {
                State::Queued => true,
                State::RetryAt(at) => at <= now,
                _ => false,
            };
            if due && may_go && free > 0 {
                entry.state = State::Preparing;
                free -= 1;
                self.queue.push_back(Output::Prepare(*id));
            }
            if let Some(lane) = lane {
                let on_wire =
                    may_go && follows && matches!(entry.state, State::OnWire | State::Applying);
                let next = if on_wire {
                    Ahead::OnWire
                } else {
                    Ahead::Unsent
                };
                lanes.insert(lane, next);
            }
        }
    }

    /// The next thing to do.
    pub fn poll_output(&mut self) -> Option<Output<A>> {
        self.queue.pop_front()
    }

    /// When something here needs attention, given whether requests can be sent.
    /// A retry that is already due waits for a free place, not for time.
    pub fn deadline(&self, online: bool, now: Instant) -> Option<Instant> {
        self.items
            .values()
            .flat_map(|entry| {
                let retry = match entry.state {
                    State::RetryAt(at) if online && at > now => Some(at),
                    _ => None,
                };
                [entry.expiry(), retry]
            })
            .flatten()
            .min()
    }

    /// Whether the item is still open.
    pub fn contains(&self, id: ItemId) -> bool {
        self.items.contains_key(&id)
    }

    /// Open items.
    pub fn len(&self) -> usize {
        self.items.len()
    }

    /// Whether nothing is open.
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    fn retry(
        &mut self,
        id: ItemId,
        hint: Option<Duration>,
        give_up: Settlement<A>,
        now: Instant,
        rng: &mut dyn Rng,
    ) {
        let Some(entry) = self.items.get_mut(&id) else {
            return;
        };
        entry.retries += 1;
        if entry.retries > self.config.max_retries {
            return self.settle(id, give_up);
        }
        let backoff = self.config.backoff(entry.retries);
        let delay = hint.unwrap_or_else(|| crate::jitter(backoff, 200, rng));
        entry.state = State::RetryAt(now.saturating_add(delay));
    }

    fn unsent(&mut self, id: ItemId) {
        let says_so = |entry: &Entry| !entry.may_have_run && entry.item.replay != Replay::Read;
        if self.items.get(&id).is_some_and(says_so) {
            self.queue.push_back(Output::Unsent(id));
        }
    }

    fn settle(&mut self, id: ItemId, settlement: Settlement<A>) {
        if self.items.remove(&id).is_some() {
            self.queue.push_back(Output::Settled(id, settlement));
        }
    }
}

impl Entry {
    /// Whether an earlier try may have changed something.
    fn may_have_changed(&self) -> bool {
        self.may_have_run && self.item.replay != Replay::Read
    }

    /// When this unsent entry goes stale.
    fn expiry(&self) -> Option<Instant> {
        let waits = matches!(
            self.state,
            State::Blocked | State::Queued | State::RetryAt(_)
        );
        let blocked = self
            .item
            .blocked
            .filter(|_| self.state == State::Blocked)
            .and_then(|blocked| blocked.until);
        let ephemeral = self.item.ephemeral.as_ref().map(|e| e.expires_at);
        waits
            .then(|| [blocked, ephemeral].into_iter().flatten().min())
            .flatten()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calls::Outcome;
    use inline_session::SeededRng;

    type Queue = Outbox<&'static str>;

    fn at(ms: u64) -> Instant {
        Instant::from_millis(ms)
    }

    fn queue() -> Queue {
        Outbox::new(OutboxConfig::default())
    }

    fn send(lane: &str) -> Item {
        Item {
            lane: Some(lane.into()),
            replay: Replay::Safe,
            ..Item::default()
        }
    }

    /// Prepares everything that may go now and returns it.
    fn start(outbox: &mut Queue, now: Instant) -> Vec<ItemId> {
        let mut started = Vec::new();
        loop {
            outbox.pump(now, true, true);
            let Some(Output::Prepare(id)) = outbox.poll_output() else {
                return started;
            };
            assert!(outbox.prepared(id, true));
            started.push(id);
        }
    }

    fn finish(outbox: &mut Queue, id: ItemId, outcome: Outcome<&'static str>, verdict: Verdict) {
        outbox.finished(id, outcome, |_| verdict, at(0), &mut SeededRng::new(1));
    }

    fn succeed(outbox: &mut Queue, id: ItemId) {
        finish(outbox, id, Outcome::Answered("ok"), Verdict::Accepted);
        assert_eq!(outbox.poll_output(), Some(Output::Apply(id, "ok")));
        outbox.applied(id);
        assert_eq!(
            outbox.poll_output(),
            Some(Output::Settled(id, Settlement::Done))
        );
    }

    #[test]
    fn a_lane_goes_one_at_a_time_and_other_lanes_do_not_wait() {
        let mut outbox = queue();
        let a1 = outbox.submit(send("a"), true);
        let a2 = outbox.submit(send("a"), true);
        let b1 = outbox.submit(send("b"), true);
        assert_eq!(start(&mut outbox, at(0)), [a1, b1]);
        succeed(&mut outbox, a1);
        assert_eq!(start(&mut outbox, at(0)), [a2]);
    }

    #[test]
    fn pipelined_items_follow_each_other_but_not_an_unsent_or_plain_one() {
        let mut outbox = queue();
        let piped = Item {
            pipelined: true,
            ..send("a")
        };
        let first = outbox.submit(piped.clone(), true);
        let second = outbox.submit(piped.clone(), true);
        let edit = outbox.submit(send("a"), true);
        let third = outbox.submit(piped, true);
        assert_eq!(start(&mut outbox, at(0)), [first, second]);
        succeed(&mut outbox, second);
        assert_eq!(start(&mut outbox, at(0)), [], "the edit waits for both");
        succeed(&mut outbox, first);
        assert_eq!(start(&mut outbox, at(0)), [edit]);
        succeed(&mut outbox, edit);
        assert_eq!(start(&mut outbox, at(0)), [third]);
    }

    #[test]
    fn a_blocked_item_holds_its_lane_until_unblocked_or_expired() {
        let mut outbox = queue();
        let blocked = outbox.submit(
            Item {
                blocked: Some(Blocked {
                    until: Some(at(30_000)),
                }),
                ..send("a")
            },
            true,
        );
        let next = outbox.submit(send("a"), true);
        assert_eq!(start(&mut outbox, at(0)), []);
        assert_eq!(outbox.deadline(false, at(0)), Some(at(30_000)));
        outbox.unblock(blocked, None);
        assert_eq!(outbox.deadline(true, at(0)), None);
        assert_eq!(start(&mut outbox, at(0)), [blocked]);
        succeed(&mut outbox, blocked);
        assert_eq!(start(&mut outbox, at(0)), [next]);
    }

    #[test]
    fn a_failed_preparation_settles_and_frees_the_lane() {
        let mut outbox = queue();
        let bad = outbox.submit(send("a"), true);
        let next = outbox.submit(send("a"), true);
        outbox.pump(at(0), true, true);
        assert_eq!(outbox.poll_output(), Some(Output::Prepare(bad)));
        assert!(!outbox.prepared(bad, false));
        assert_eq!(
            outbox.poll_output(),
            Some(Output::Settled(bad, Settlement::Unprepared))
        );
        assert_eq!(start(&mut outbox, at(0)), [next]);
    }

    #[test]
    fn a_retry_keeps_the_lane_and_honours_the_servers_hint() {
        let mut outbox = queue();
        let first = outbox.submit(send("a"), true);
        outbox.submit(send("a"), true);
        assert_eq!(start(&mut outbox, at(0)), [first]);
        let hint = Verdict::SlowDown {
            retry_after: Some(Duration::from_secs(40)),
        };
        finish(&mut outbox, first, Outcome::Answered("busy"), hint);
        assert_eq!(outbox.deadline(true, at(0)), Some(at(40_000)));
        assert_eq!(start(&mut outbox, at(39_999)), []);
        assert_eq!(start(&mut outbox, at(40_000)), [first]);
    }

    #[test]
    fn only_work_that_may_repeat_is_retried_after_a_server_failure() {
        let mut outbox = queue();
        let once = outbox.submit(Item::default(), true);
        let safe = outbox.submit(send("a"), true);
        start(&mut outbox, at(0));
        finish(&mut outbox, once, Outcome::Answered("500"), Verdict::Failed);
        assert_eq!(
            outbox.poll_output(),
            Some(Output::Settled(once, Settlement::Rejected("500")))
        );
        finish(&mut outbox, safe, Outcome::Answered("500"), Verdict::Failed);
        assert_eq!(outbox.poll_output(), None);
        assert!(outbox.contains(safe));
    }

    #[test]
    fn work_that_goes_again_if_lost_does_not_hold_its_lane_after_a_server_failure() {
        let mut outbox = queue();
        let react = outbox.submit(
            Item {
                replay: Replay::IfLost,
                ..send("a")
            },
            true,
        );
        let next = outbox.submit(send("a"), true);
        assert_eq!(start(&mut outbox, at(0)), [react]);
        finish(&mut outbox, react, Outcome::Unknown, Verdict::Accepted);
        assert_eq!(
            start(&mut outbox, at(60_000)),
            [react],
            "its answer was lost"
        );
        finish(
            &mut outbox,
            react,
            Outcome::Answered("500"),
            Verdict::Failed,
        );
        assert_eq!(
            outbox.poll_output(),
            Some(Output::Settled(react, Settlement::Rejected("500")))
        );
        assert_eq!(start(&mut outbox, at(60_000)), [next]);
    }

    #[test]
    fn restored_work_that_may_have_run_is_never_sent_again_unless_it_may_repeat() {
        let mut outbox = queue();
        let once = outbox.submit(
            Item {
                maybe_sent: true,
                ..Item::default()
            },
            false,
        );
        let safe = outbox.submit(
            Item {
                maybe_sent: true,
                ..send("a")
            },
            false,
        );
        assert_eq!(
            outbox.poll_output(),
            Some(Output::Settled(once, Settlement::Unknown))
        );
        assert_eq!(start(&mut outbox, at(0)), [safe]);
    }

    #[test]
    fn work_that_may_have_run_cannot_be_cancelled_until_it_is_known() {
        let mut outbox = queue();
        let restored = outbox.submit(
            Item {
                maybe_sent: true,
                ..send("a")
            },
            false,
        );
        assert!(!outbox.cancel(restored, false));
        let lost = outbox.submit(send("b"), true);
        let failed = outbox.submit(send("c"), true);
        start(&mut outbox, at(0));
        finish(&mut outbox, lost, Outcome::Unknown, Verdict::Failed);
        finish(
            &mut outbox,
            failed,
            Outcome::Answered("500"),
            Verdict::Failed,
        );
        assert!(!outbox.cancel(lost, false));
        assert!(!outbox.cancel(failed, false));
        // A later try that did not run says nothing about the earlier one.
        assert_eq!(start(&mut outbox, at(60_000)), [lost, failed]);
        finish(&mut outbox, lost, Outcome::Refused, Verdict::Failed);
        assert!(!outbox.cancel(lost, false));
        succeed(&mut outbox, failed);
        assert!(!outbox.contains(failed));
    }

    #[test]
    fn work_that_did_not_run_can_be_cancelled_after_a_try() {
        let mut outbox = queue();
        let refused = outbox.submit(send("a"), true);
        let unsent = outbox.submit(send("b"), true);
        let busy = outbox.submit(send("c"), true);
        let read = outbox.submit(
            Item {
                replay: Replay::Read,
                ..send("d")
            },
            true,
        );
        start(&mut outbox, at(0));
        finish(&mut outbox, refused, Outcome::Refused, Verdict::Failed);
        finish(&mut outbox, unsent, Outcome::Unsent, Verdict::Failed);
        let slow = Verdict::SlowDown { retry_after: None };
        finish(&mut outbox, busy, Outcome::Answered("busy"), slow);
        // Whether a read ran makes no difference.
        finish(&mut outbox, read, Outcome::Unknown, Verdict::Failed);
        for item in [refused, unsent, busy, read] {
            assert!(outbox.cancel(item, false));
        }
        assert!(outbox.is_empty());
    }

    #[test]
    fn work_that_never_ran_says_so_and_is_prepared_again() {
        let mut outbox = queue();
        let edit = outbox.submit(Item::default(), true);
        let message = outbox.submit(send("a"), true);
        let read = outbox.submit(
            Item {
                replay: Replay::Read,
                ..send("b")
            },
            true,
        );
        let all = [edit, message, read];
        assert_eq!(start(&mut outbox, at(0)), all);
        for item in all {
            finish(&mut outbox, item, Outcome::Unsent, Verdict::Failed);
        }
        // Whether a read ran makes no difference.
        assert_eq!(outbox.poll_output(), Some(Output::Unsent(edit)));
        assert_eq!(outbox.poll_output(), Some(Output::Unsent(message)));
        assert_eq!(outbox.poll_output(), None);
        assert_eq!(start(&mut outbox, at(0)), all);
        // However often the server refuses it.
        let mut now = 0;
        for _ in 0..20 {
            finish(&mut outbox, edit, Outcome::Refused, Verdict::Failed);
            assert_eq!(outbox.poll_output(), Some(Output::Unsent(edit)));
            now += 40_000;
            assert_eq!(start(&mut outbox, at(now)), [edit]);
        }
        let busy = Verdict::SlowDown { retry_after: None };
        finish(&mut outbox, edit, Outcome::Answered("busy"), busy);
        assert_eq!(outbox.poll_output(), Some(Output::Unsent(edit)));
        // An earlier try may have run: what became of a later one says nothing.
        outbox.lost_answer(message);
        finish(&mut outbox, message, Outcome::Refused, Verdict::Failed);
        assert_eq!(outbox.poll_output(), None);
    }

    #[test]
    fn cancelling_does_not_work_once_it_is_on_its_way() {
        let mut outbox = queue();
        let waiting = outbox.submit(send("a"), false);
        assert!(outbox.cancel(waiting, false));
        assert_eq!(
            outbox.poll_output(),
            Some(Output::Settled(waiting, Settlement::Cancelled))
        );
        let sent = outbox.submit(send("a"), true);
        start(&mut outbox, at(0));
        assert!(!outbox.cancel(sent, true));
        assert!(outbox.contains(sent));
    }

    #[test]
    fn ephemeral_items_are_replaced_expire_and_never_outlive_the_connection() {
        let mut outbox = queue();
        let typing = |expires| Item {
            ephemeral: Some(Ephemeral {
                key: Some("typing".into()),
                expires_at: at(expires),
            }),
            ..Item::default()
        };
        let refused = outbox.submit(typing(5_000), false);
        assert_eq!(
            outbox.poll_output(),
            Some(Output::Settled(refused, Settlement::Expired))
        );
        let old = outbox.submit(typing(5_000), true);
        let new = outbox.submit(typing(6_000), true);
        assert_eq!(
            outbox.poll_output(),
            Some(Output::Settled(old, Settlement::Cancelled))
        );
        assert_eq!(start(&mut outbox, at(0)), [new]);
        assert_eq!(outbox.offline(), [new]);
        assert_eq!(
            outbox.poll_output(),
            Some(Output::Settled(new, Settlement::Expired))
        );
        assert!(outbox.is_empty());
    }
}

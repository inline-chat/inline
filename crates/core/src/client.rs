//! The whole client as one state machine.
//!
//! [`Core`] composes the connection policy ([`Link`]), the call ledger
//! ([`Calls`]), queued work ([`Outbox`]) and update sync ([`Sync`]) behind one
//! input function and one output queue. It is pure: no sockets, clocks, tasks
//! or database. A host drives it:
//!
//! 1. Give it one input ([`Core::handle_input`], or a method such as
//!    [`Core::call`]).
//! 2. Drain [`Core::poll_output`] until it returns [`Output::Timeout`], doing
//!    what each output says. Never await inside the drain.
//! 3. Wait for the next event, or for that deadline and [`Input::Timeout`].
//!
//! It speaks in calls and updates, not bytes. Between it and the socket sits a
//! *wire*: a durable `inline_session::Session` for V3, or a thin adapter for
//! V2. The wire's contract:
//! - every call from [`Output::Send`] comes back once, as [`Input::Answered`],
//!   [`Input::Refused`] or [`Input::Released`], unless [`Output::Forget`] took
//!   it back;
//! - a wire that keeps calls across links sends them again by itself; one that
//!   cannot releases them when its link closes.
//!
//! One value serves one signed-in account for one run. Signing out or
//! switching accounts drops it and makes a new one, so nothing late can reach
//! the wrong account.

use crate::calls::{CallId, Calls, CallsConfig, Class, Outcome, Replay};
use crate::link::{self, Attempt, Close, Link, LinkConfig, Why};
use crate::outbox::{self, Item, ItemId, Outbox, OutboxConfig, Settlement, Verdict};
use crate::sync::{
    self, BucketKey, Cursor, OpId, Request, RequestFailure, Response, Restored, StoreOp,
    StoreResult, Sync, SyncConfig,
};
use inline_protocol::proto;
use inline_session::{Instant, Rng};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::time::Duration;

/// Tunables of every part.
#[derive(Clone, Debug, Default)]
pub struct Config {
    /// Connection policy.
    pub link: LinkConfig,
    /// The call ledger.
    pub calls: CallsConfig,
    /// Queued work.
    pub outbox: OutboxConfig,
    /// Update sync.
    pub sync: SyncConfig,
    /// When a connection is kept without anybody looking.
    pub presence: PresenceConfig,
}

/// When a connection is kept without anybody looking.
#[derive(Clone, Debug)]
pub struct PresenceConfig {
    /// Stay connected this long after going to the background.
    pub background_grace: Duration,
}

impl Default for PresenceConfig {
    fn default() -> Self {
        Self {
            background_grace: Duration::from_secs(20),
        }
    }
}

/// The server's answer to a call.
pub type Answer = Result<proto::RpcResult, proto::RpcError>;

/// Something that happened.
#[derive(Debug)]
#[expect(
    clippy::large_enum_variant,
    reason = "built and consumed once, never stored"
)]
pub enum Input {
    // ---- the app and the device ----
    /// Whether there is an account to connect with.
    SignedIn(bool),
    /// Whether the app is in front.
    Foreground(bool),
    /// Something started (`true`) or stopped (`false`) needing the connection
    /// in the background: a call, an upload, a send. Counted.
    Hold(bool),
    /// Whether the device has a usable network path.
    Network(bool),
    /// The device's route changed.
    RouteChanged,
    /// The device woke from sleep.
    Wake,

    // ---- the wire ----
    /// The attempt got closer to being ready.
    Progress(Attempt),
    /// The attempt can carry calls. `ordered` says whether the server runs one
    /// lane's calls in the order they arrive on it.
    Ready {
        /// The attempt.
        attempt: Attempt,
        /// See above.
        ordered: bool,
    },
    /// Valid, authenticated data arrived, whatever it was.
    Heard(Attempt),
    /// The latest ping was answered.
    Pong(Attempt),
    /// The attempt is gone.
    Closed(Attempt, Close),
    /// The server has the call.
    Acked(CallId),
    /// The server answered the call.
    Answered(CallId, Answer),
    /// The server refused the call before running it.
    Refused(CallId),
    /// The wire let go of the call without an answer: its link closed (say
    /// `Closed` first), or the server lost the answer.
    Released {
        /// The call.
        call: CallId,
        /// Whether its bytes were handed to a socket.
        transmitted: bool,
    },
    /// The server pushed these updates.
    Updates(Vec<proto::Update>),

    // ---- the host's answers ----
    /// The answer to [`Output::Store`].
    Stored(OpId, StoreResult),
    /// The answer to [`Output::Prepare`]: the request, or `None` when it cannot
    /// be built any more.
    Prepared(ItemId, Option<proto::RpcCall>),
    /// The answer to [`Output::Apply`].
    Applied(ItemId),

    /// Time passed.
    Timeout,
}

/// What the host must do next.
#[derive(Debug)]
pub enum Output {
    // ---- the wire ----
    /// Open a new link for this attempt.
    Open(Attempt),
    /// Close this attempt's link.
    Close(Attempt, Why),
    /// Ping on this attempt.
    Ping(Attempt),
    /// Send this call.
    Send(CallId, proto::RpcCall),
    /// Nobody waits for this call any more: do not send it again, ignore its
    /// answer.
    Forget(CallId),

    // ---- the application ----
    /// A call made with [`Core::call`] ended.
    Finished(CallId, Outcome<Answer>),
    /// Commit this write and answer with [`Input::Stored`].
    Store(OpId, StoreOp),
    /// Build this item's request, make "may have run" durable if the item is
    /// saved, and answer with [`Input::Prepared`].
    Prepare(ItemId),
    /// Apply this item's result and answer with [`Input::Applied`].
    Apply(ItemId, proto::RpcResult),
    /// This item, which is not a read, did not run. It goes again later, after
    /// another [`Output::Prepare`]. Take "may have run" back from its record:
    /// after a restart, work that may have run cannot be cancelled, and is given
    /// up on when it may run only once.
    Unsent(ItemId),
    /// The item ended. Forget its record.
    Settled(ItemId, Settlement<Answer>),
    /// A wait ended.
    Reached(WaitId, WaitEnd),
    /// The connection or sync state changed.
    Status(Status),
    /// Sync hit a problem it recovers from.
    Problem {
        /// The bucket, or `None` for discovery.
        bucket: Option<BucketKey>,
        /// What happened.
        problem: sync::Problem,
    },

    /// Nothing more until this deadline or the next input. Always last.
    Timeout(Option<Instant>),
}

/// The state worth showing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Status {
    /// The connection.
    pub link: link::Status,
    /// Whether missed updates are still being fetched.
    pub catching_up: bool,
}

/// How a call is to be treated.
#[derive(Clone, Copy, Debug)]
pub struct CallOptions {
    /// Who waits for it.
    pub class: Class,
    /// What may happen when its answer is lost.
    pub replay: Replay,
    /// Give up after this long, connected or not. `None` waits.
    pub timeout: Option<Duration>,
}

/// Identity of one wait for updates to become durable.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct WaitId(pub u64);

/// How a wait ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WaitEnd {
    /// Everything waited for is durable.
    Reached,
    /// It took too long.
    Expired,
    /// It will not come: the account lost access, or the store refused.
    Lost,
}

#[derive(Clone, Copy, Debug)]
enum Owner {
    Host,
    Sync(OpId),
    Outbox(ItemId),
}

#[derive(Debug)]
struct Wait {
    needs: BTreeMap<BucketKey, i64>,
    /// The write of the unsequenced updates.
    direct: Option<OpId>,
    deadline: Option<Instant>,
}

#[derive(Clone, Copy, Debug)]
struct Ready {
    attempt: Attempt,
    ordered: bool,
}

/// Rounds of internal hand-offs one input may cause. Real inputs take a few;
/// reaching it means two parts disagree forever, which is a bug.
const MAX_ROUNDS: usize = 1_000;
/// A ready link has an event at least this often: idle links ping, and pings
/// are answered or the link is replaced. A longer silence means the process or
/// the machine was asleep.
const ASLEEP_AFTER: Duration = Duration::from_secs(30);
/// Longest a sync request may take before sync asks again.
const SYNC_TIMEOUT: Duration = Duration::from_secs(30);

/// The client state machine. See the module docs.
pub struct Core {
    presence: PresenceConfig,
    rng: Box<dyn Rng>,
    now: Instant,

    signed_in: bool,
    foreground: bool,
    holds: u32,
    grace_until: Option<Instant>,
    wanted: bool,

    link: Link,
    ready: Option<Ready>,
    /// Calls on the current link the server has not acknowledged.
    unacked: BTreeSet<CallId>,
    ping_unanswered: bool,
    awaiting: bool,

    calls: Calls<proto::RpcCall, Answer>,
    owners: HashMap<CallId, Owner>,
    outbox: Outbox<Answer>,
    item_calls: HashMap<ItemId, CallId>,
    sync: Sync,

    waits: BTreeMap<WaitId, Wait>,
    next_wait: u64,

    status: Status,
    queue: VecDeque<Output>,
    link_deadline: Option<Instant>,
    sync_deadline: Option<Instant>,
}

impl Core {
    /// A core for one account, signed out and in front, with a network, until
    /// told otherwise. Nothing happens before [`Input::SignedIn`].
    pub fn new(config: Config, restored: Restored, now: Instant, mut rng: Box<dyn Rng>) -> Self {
        let link = Link::new(config.link, now, rng.split());
        let sync = Sync::new(config.sync, restored, now, rng.split());
        Self {
            presence: config.presence,
            rng,
            now,
            signed_in: false,
            foreground: true,
            holds: 0,
            grace_until: None,
            wanted: false,
            link,
            ready: None,
            unacked: BTreeSet::new(),
            ping_unanswered: false,
            awaiting: false,
            calls: Calls::new(config.calls),
            owners: HashMap::new(),
            outbox: Outbox::new(config.outbox),
            item_calls: HashMap::new(),
            sync,
            waits: BTreeMap::new(),
            next_wait: 1,
            status: Status {
                link: link::Status::Idle,
                catching_up: false,
            },
            queue: VecDeque::new(),
            link_deadline: None,
            sync_deadline: None,
        }
    }

    // ---- inputs -----------------------------------------------------------

    /// Feeds one input at `now`. Drain [`Core::poll_output`] afterwards.
    pub fn handle_input(&mut self, now: Instant, input: Input) {
        self.advance(now);
        match input {
            Input::SignedIn(signed_in) => self.signed_in = signed_in,
            Input::Foreground(foreground) => self.foreground(foreground),
            Input::Hold(true) => self.holds += 1,
            Input::Hold(false) => self.holds = self.holds.saturating_sub(1),
            Input::Network(available) => self.link(link::Input::Network(available)),
            Input::RouteChanged => self.link(link::Input::RouteChanged),
            Input::Wake => self.link(link::Input::Wake),
            Input::Progress(attempt) => self.link(link::Input::Progress(attempt)),
            Input::Ready { attempt, ordered } => self.ready(attempt, ordered),
            Input::Heard(attempt) => self.link(link::Input::Heard(attempt)),
            Input::Pong(attempt) => {
                if self.is_ready(attempt) {
                    self.ping_unanswered = false;
                }
            }
            Input::Closed(attempt, close) => {
                self.link(link::Input::Closed(attempt, close));
                if self.is_ready(attempt) {
                    self.link_lost();
                }
            }
            Input::Acked(call) => {
                self.unacked.remove(&call);
            }
            Input::Answered(call, answer) => {
                self.unacked.remove(&call);
                self.calls.answered(call, answer);
            }
            Input::Refused(call) => {
                self.unacked.remove(&call);
                self.calls.refused(call, self.now, self.rng.as_mut());
            }
            Input::Released { call, transmitted } => {
                self.unacked.remove(&call);
                if transmitted && let Some(Owner::Outbox(item)) = self.owners.get(&call) {
                    self.outbox.lost_answer(*item);
                }
                self.calls.released(call, transmitted, self.ready.is_some());
            }
            Input::Updates(updates) => self.sync(sync::Input::Live(updates)),
            Input::Stored(op, result) => self.stored(op, result),
            Input::Prepared(item, request) => self.prepared(item, request),
            Input::Applied(item) => self.outbox.applied(item),
            Input::Timeout => {
                self.link(link::Input::Timeout);
                self.sync(sync::Input::Timeout);
            }
        }
        self.settle();
    }

    /// Starts a call. It ends once, as [`Output::Finished`].
    pub fn call(&mut self, now: Instant, request: proto::RpcCall, options: CallOptions) -> CallId {
        self.advance(now);
        let id = self.start(Owner::Host, request, options);
        self.settle();
        id
    }

    /// Gives up on a call. It ends as [`Outcome::Cancelled`] unless it already
    /// ended.
    pub fn cancel_call(&mut self, now: Instant, call: CallId) {
        self.advance(now);
        if self.calls.cancel(call) {
            self.forget(call);
        }
        self.settle();
    }

    /// Queues work. It ends once, as [`Output::Settled`].
    pub fn submit(&mut self, now: Instant, item: Item) -> ItemId {
        self.advance(now);
        let id = self.outbox.submit(item, self.ready.is_some());
        self.settle();
        id
    }

    /// What the item waited for is there; see [`Outbox::unblock`].
    pub fn unblock(&mut self, now: Instant, item: ItemId, lane: Option<String>) {
        self.advance(now);
        self.outbox.unblock(item, lane);
        self.settle();
    }

    /// Cancels an item that cannot have run. Returns whether it was cancelled; any
    /// other goes on, and settles as usual. See [`Outbox::cancel`].
    pub fn cancel_item(&mut self, now: Instant, item: ItemId) -> bool {
        self.advance(now);
        let call = self.item_calls.get(&item).copied();
        let on_wire = call.is_some_and(|call| self.calls.is_on_wire(call));
        let cancelled = self.outbox.cancel(item, on_wire);
        if cancelled && let Some(call) = call {
            self.item_calls.remove(&item);
            self.abandon(call);
        }
        self.settle();
        cancelled
    }

    /// Looks for missed updates now.
    pub fn discover(&mut self, now: Instant) {
        self.advance(now);
        self.sync(sync::Input::Discover);
        self.settle();
    }

    /// Starts the user bucket at the server's current position instead of
    /// replaying it; see [`sync::Input::SeedCurrent`].
    pub fn seed_current(&mut self, now: Instant) {
        self.advance(now);
        self.sync(sync::Input::SeedCurrent);
        self.settle();
    }

    /// The account lost access to this bucket.
    pub fn retire(&mut self, now: Instant, bucket: BucketKey) {
        self.advance(now);
        self.sync(sync::Input::Retire(bucket));
        self.settle();
    }

    /// Something other than sync moved this bucket's durable cursor; see
    /// [`sync::Input::Moved`].
    pub fn moved(&mut self, now: Instant, bucket: BucketKey, cursor: Cursor) {
        self.advance(now);
        self.sync(sync::Input::Moved { bucket, cursor });
        self.settle();
    }

    /// This chat is a DM with this user.
    pub fn direct_chat(&mut self, now: Instant, chat_id: i64, user_id: i64) {
        self.advance(now);
        self.sync(sync::Input::DirectChat { chat_id, user_id });
        self.settle();
    }

    /// Applies updates that came with a call's result. The wait ends when they
    /// are durable: applied, or covered by the catch-up they caused.
    pub fn apply(
        &mut self,
        now: Instant,
        updates: Vec<proto::Update>,
        timeout: Option<Duration>,
    ) -> WaitId {
        self.advance(now);
        let mut needs = BTreeMap::new();
        for (bucket, seq) in updates.iter().filter_map(sync::sequence_of) {
            let need: &mut i64 = needs.entry(bucket).or_default();
            *need = seq.max(*need);
        }
        let direct = self.sync_live(updates);
        let id = self.wait(needs, direct, timeout);
        self.settle();
        id
    }

    /// Waits until the bucket has caught up through `seq`, fetching if needed.
    /// A history page read at `seq` may be shown only then, or it could bring
    /// back what a later update removed.
    pub fn reach(
        &mut self,
        now: Instant,
        bucket: BucketKey,
        seq: i64,
        timeout: Option<Duration>,
    ) -> WaitId {
        self.advance(now);
        if self.sync.cursor(bucket).seq < seq {
            self.sync(sync::Input::CatchUp {
                bucket,
                through: seq,
            });
        }
        let id = self.wait(BTreeMap::from([(bucket, seq)]), None, timeout);
        self.settle();
        id
    }

    // ---- outputs ----------------------------------------------------------

    /// Returns the next thing to do. Call until it returns
    /// [`Output::Timeout`].
    pub fn poll_output(&mut self) -> Output {
        self.queue
            .pop_front()
            .unwrap_or_else(|| Output::Timeout(self.next_deadline()))
    }

    /// The connection and sync state.
    pub fn status(&self) -> Status {
        self.status
    }

    /// A bucket's committed cursor.
    pub fn cursor(&self, bucket: BucketKey) -> Cursor {
        self.sync.cursor(bucket)
    }

    /// The committed discovery checkpoint, in Unix seconds.
    pub fn last_sync_date(&self) -> i64 {
        self.sync.last_sync_date()
    }

    /// Calls and items not yet ended.
    pub fn open_work(&self) -> usize {
        self.calls.waiting() + self.calls.on_wire() + self.outbox.len()
    }

    // ---- presence and the link --------------------------------------------

    /// Time first, then the input: an app that was frozen past its grace comes
    /// back to a link that was given up, not to one it must find out is dead.
    fn advance(&mut self, now: Instant) {
        let slept = now.saturating_duration_since(self.now) >= ASLEEP_AFTER;
        self.now = self.now.max(now);
        if slept {
            // Time asleep says nothing about how long the server took.
            self.calls.restart_clocks(self.now);
        }
        self.update_presence();
        self.drain_link();
    }

    fn foreground(&mut self, foreground: bool) {
        let was = std::mem::replace(&mut self.foreground, foreground);
        self.grace_until = match (was, foreground) {
            (true, false) => Some(self.now.saturating_add(self.presence.background_grace)),
            (false, false) => self.grace_until,
            (_, true) => None,
        };
    }

    fn update_presence(&mut self) {
        if self.grace_until.is_some_and(|at| at <= self.now) {
            self.grace_until = None;
        }
        let wanted =
            self.signed_in && (self.foreground || self.holds > 0 || self.grace_until.is_some());
        if wanted != self.wanted {
            self.wanted = wanted;
            self.link(link::Input::Want(wanted));
        }
    }

    fn link(&mut self, input: link::Input) {
        self.link.handle_input(self.now, input);
    }

    fn is_ready(&self, attempt: Attempt) -> bool {
        self.ready.is_some_and(|ready| ready.attempt == attempt)
    }

    fn ready(&mut self, attempt: Attempt, ordered: bool) {
        if self.link.current_attempt() != Some(attempt) || self.is_ready(attempt) {
            return;
        }
        self.link(link::Input::Ready(attempt));
        self.ready = Some(Ready { attempt, ordered });
        // The wire sends the calls it kept again on this link.
        self.calls.restart_clocks(self.now);
        self.unacked = self.calls.on_wire_ids().collect();
        self.sync(sync::Input::Connected);
    }

    fn link_lost(&mut self) {
        self.ready = None;
        self.unacked.clear();
        self.ping_unanswered = false;
        self.awaiting = false;
        // Sync asks afresh once connected; its old requests help nobody.
        let stale: Vec<CallId> = self
            .owners
            .iter()
            .filter(|(_, owner)| matches!(owner, Owner::Sync(_)))
            .map(|(call, _)| *call)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        for call in stale {
            self.abandon(call);
        }
        self.sync(sync::Input::Disconnected);
        for item in self.outbox.offline() {
            if let Some(call) = self.item_calls.remove(&item) {
                self.abandon(call);
            }
        }
        self.calls.take_back();
    }

    fn abandon(&mut self, call: CallId) {
        self.owners.remove(&call);
        if self.calls.abandon(call) {
            self.forget(call);
        }
    }

    fn forget(&mut self, call: CallId) {
        self.unacked.remove(&call);
        self.queue.push_back(Output::Forget(call));
    }

    // ---- calls ------------------------------------------------------------

    fn start(&mut self, owner: Owner, request: proto::RpcCall, options: CallOptions) -> CallId {
        let deadline = options.timeout.map(|after| self.now.saturating_add(after));
        let id = self
            .calls
            .start(request, options.class, options.replay, deadline);
        self.owners.insert(id, owner);
        id
    }

    fn finished(&mut self, call: CallId, outcome: Outcome<Answer>) {
        match self.owners.remove(&call) {
            None => {}
            Some(Owner::Host) => self.queue.push_back(Output::Finished(call, outcome)),
            Some(Owner::Sync(op)) => self.sync(sync::Input::Response(op, sync_response(outcome))),
            Some(Owner::Outbox(item)) => {
                self.item_calls.remove(&item);
                self.outbox
                    .finished(item, outcome, verdict, self.now, self.rng.as_mut());
            }
        }
    }

    // ---- queued work ------------------------------------------------------

    fn prepared(&mut self, item: ItemId, request: Option<proto::RpcCall>) {
        let Some(replay) = self.outbox.replay(item) else {
            return;
        };
        if !self.outbox.prepared(item, request.is_some()) {
            return;
        }
        if let Some(request) = request {
            let options = CallOptions {
                class: Class::Outbox,
                replay,
                timeout: None,
            };
            let call = self.start(Owner::Outbox(item), request, options);
            self.item_calls.insert(item, call);
            // The link was lost while the item was prepared.
            if self.ready.is_none() {
                self.calls.take_back();
            }
        }
    }

    // ---- sync -------------------------------------------------------------

    fn sync(&mut self, input: sync::Input) {
        self.sync.handle_input(self.now, input);
    }

    /// Feeds live updates and returns the write of the unsequenced ones.
    fn sync_live(&mut self, updates: Vec<proto::Update>) -> Option<OpId> {
        self.drain_sync();
        self.sync(sync::Input::Live(updates));
        let before = self.queue.len();
        self.drain_sync();
        self.queue
            .iter()
            .skip(before)
            .find_map(|output| match output {
                Output::Store(op, StoreOp::ApplyDirect { .. }) => Some(*op),
                _ => None,
            })
    }

    fn stored(&mut self, op: OpId, result: StoreResult) {
        let lost = matches!(result, StoreResult::Failed { .. });
        self.sync(sync::Input::Stored(op, result));
        let waiting: Vec<WaitId> = self
            .waits
            .iter()
            .filter(|(_, wait)| wait.direct == Some(op))
            .map(|(id, _)| *id)
            .collect();
        for id in waiting {
            if lost {
                self.end_wait(id, WaitEnd::Lost);
            } else if let Some(wait) = self.waits.get_mut(&id) {
                wait.direct = None;
            }
        }
    }

    fn drain_sync(&mut self) -> bool {
        let mut progressed = false;
        loop {
            match self.sync.poll_output() {
                sync::Output::Request(op, request) => {
                    let options = CallOptions {
                        class: Class::Sync,
                        replay: Replay::Read,
                        timeout: Some(SYNC_TIMEOUT),
                    };
                    self.start(Owner::Sync(op), sync_request(request), options);
                }
                sync::Output::Store(op, write) => self.queue.push_back(Output::Store(op, write)),
                sync::Output::Event(sync::Event::Status { .. }) => {}
                sync::Output::Event(sync::Event::Problem { bucket, problem }) => {
                    if problem == sync::Problem::Retired
                        && let Some(bucket) = bucket
                    {
                        self.bucket_lost(bucket);
                    }
                    self.queue.push_back(Output::Problem { bucket, problem });
                }
                sync::Output::Timeout(deadline) => {
                    self.sync_deadline = deadline;
                    return progressed;
                }
            }
            progressed = true;
        }
    }

    // ---- waits ------------------------------------------------------------

    fn wait(
        &mut self,
        needs: BTreeMap<BucketKey, i64>,
        direct: Option<OpId>,
        timeout: Option<Duration>,
    ) -> WaitId {
        let id = WaitId(self.next_wait);
        self.next_wait += 1;
        self.waits.insert(
            id,
            Wait {
                needs,
                direct,
                deadline: timeout.map(|after| self.now.saturating_add(after)),
            },
        );
        id
    }

    fn end_wait(&mut self, id: WaitId, end: WaitEnd) {
        if self.waits.remove(&id).is_some() {
            self.queue.push_back(Output::Reached(id, end));
        }
    }

    fn bucket_lost(&mut self, bucket: BucketKey) {
        let lost: Vec<WaitId> = self
            .waits
            .iter()
            .filter(|(_, wait)| {
                wait.needs
                    .keys()
                    .any(|need| self.sync.canonical(*need) == bucket)
            })
            .map(|(id, _)| *id)
            .collect();
        for id in lost {
            self.end_wait(id, WaitEnd::Lost);
        }
    }

    fn check_waits(&mut self) {
        let mut ended = Vec::new();
        for (id, wait) in &mut self.waits {
            let sync = &self.sync;
            wait.needs
                .retain(|bucket, seq| sync.cursor(*bucket).seq < *seq);
            if wait.needs.is_empty() && wait.direct.is_none() {
                ended.push((*id, WaitEnd::Reached));
            } else if wait.deadline.is_some_and(|at| at <= self.now) {
                ended.push((*id, WaitEnd::Expired));
            }
        }
        for (id, end) in ended {
            self.end_wait(id, end);
        }
    }

    // ---- the pump ---------------------------------------------------------

    /// Hands work between the parts until none of them has any left.
    fn settle(&mut self) {
        self.update_presence();
        for call in self.calls.expire(self.now) {
            self.forget(call);
        }
        // Without a link nothing can be stuck on it: a call that the wire keeps
        // for the next one starts its time there.
        if let Some(ready) = self.ready {
            let (replace_link, ended) = self.calls.stuck(self.now);
            for call in ended {
                self.forget(call);
            }
            if replace_link {
                self.link(link::Input::Stuck(ready.attempt));
            }
        }
        for _ in 0..MAX_ROUNDS {
            let mut progressed = self.drain_link();
            progressed |= self.drain_sync();
            progressed |= self.drain_finished();
            progressed |= self.drain_outbox();
            progressed |= self.dispatch();
            progressed |= self.report_awaiting();
            if !progressed {
                self.check_waits();
                self.update_status();
                return;
            }
        }
        debug_assert!(false, "the core did not settle");
    }

    fn drain_link(&mut self) -> bool {
        let mut progressed = false;
        loop {
            match self.link.poll_output() {
                link::Output::Open(attempt) => self.queue.push_back(Output::Open(attempt)),
                link::Output::Close(attempt, why) => {
                    self.queue.push_back(Output::Close(attempt, why));
                    if self.is_ready(attempt) {
                        self.link_lost();
                    }
                }
                link::Output::Ping(attempt) => {
                    self.ping_unanswered = true;
                    self.queue.push_back(Output::Ping(attempt));
                }
                link::Output::Status(_) => {}
                link::Output::Timeout(deadline) => {
                    self.link_deadline = deadline;
                    return progressed;
                }
            }
            progressed = true;
        }
    }

    fn drain_finished(&mut self) -> bool {
        let mut progressed = false;
        while let Some((call, outcome)) = self.calls.poll_finished() {
            self.finished(call, outcome);
            progressed = true;
        }
        progressed
    }

    fn drain_outbox(&mut self) -> bool {
        let ordered = self.ready.is_some_and(|ready| ready.ordered);
        self.outbox.pump(self.now, self.ready.is_some(), ordered);
        let mut progressed = false;
        while let Some(output) = self.outbox.poll_output() {
            self.queue.push_back(match output {
                outbox::Output::Prepare(item) => Output::Prepare(item),
                outbox::Output::Apply(item, Ok(result)) => Output::Apply(item, result),
                // `verdict` accepts only results.
                outbox::Output::Apply(item, Err(error)) => {
                    Output::Settled(item, Settlement::Rejected(Err(error)))
                }
                outbox::Output::Unsent(item) => Output::Unsent(item),
                outbox::Output::Settled(item, settlement) => Output::Settled(item, settlement),
            });
            progressed = true;
        }
        progressed
    }

    fn dispatch(&mut self) -> bool {
        if self.ready.is_none() {
            return false;
        }
        let mut progressed = false;
        while let Some((call, request)) = self.calls.next_to_send(self.now) {
            self.queue.push_back(Output::Send(call, request.clone()));
            self.unacked.insert(call);
            progressed = true;
        }
        progressed
    }

    fn report_awaiting(&mut self) -> bool {
        let Some(ready) = self.ready else {
            return false;
        };
        let awaiting = self.ping_unanswered || !self.unacked.is_empty();
        if awaiting == self.awaiting {
            return false;
        }
        self.awaiting = awaiting;
        self.link(link::Input::Awaiting(ready.attempt, awaiting));
        true
    }

    fn update_status(&mut self) {
        let status = Status {
            link: self.link.status(),
            catching_up: self.sync.is_catching_up(),
        };
        if status != self.status {
            self.status = status;
            self.queue.push_back(Output::Status(status));
        }
    }

    fn next_deadline(&self) -> Option<Instant> {
        let online = self.ready.is_some();
        [
            self.grace_until,
            self.link_deadline,
            self.sync_deadline,
            self.calls.deadline(online, self.now),
            self.outbox.deadline(online, self.now),
            self.waits.values().filter_map(|wait| wait.deadline).min(),
        ]
        .into_iter()
        .flatten()
        .min()
        .map(|at| at.max(self.now))
    }
}

fn sync_request(request: Request) -> proto::RpcCall {
    use proto::rpc_call::Input;
    let (method, input) = match request {
        Request::GetUpdatesState(input) => (
            proto::Method::GetUpdatesState,
            Input::GetUpdatesState(input),
        ),
        Request::GetUpdates(input) => (proto::Method::GetUpdates, Input::GetUpdates(input)),
    };
    proto::RpcCall {
        method: method as i32,
        input: Some(input),
    }
}

fn sync_response(outcome: Outcome<Answer>) -> Result<Response, RequestFailure> {
    use proto::rpc_result::Result as Body;
    match outcome {
        Outcome::Answered(Ok(result)) => match result.result {
            Some(Body::GetUpdatesState(state)) => Ok(Response::UpdatesState(state)),
            Some(Body::GetUpdates(page)) => Ok(Response::Updates(page)),
            _ => Err(RequestFailure::Transient),
        },
        Outcome::Answered(Err(error)) => Err(sync_failure(&error)),
        _ => Err(RequestFailure::Transient),
    }
}

fn sync_failure(error: &proto::RpcError) -> RequestFailure {
    use proto::rpc_error::Code;
    let retry_after = retry_after(error);
    match error.error_code() {
        Code::PeerIdInvalid | Code::ChatIdInvalid | Code::SpaceIdInvalid => {
            RequestFailure::Rejected
        }
        Code::RateLimit => RequestFailure::RateLimited { retry_after },
        _ if error.code == 429 || retry_after.is_some() => {
            RequestFailure::RateLimited { retry_after }
        }
        _ => RequestFailure::Transient,
    }
}

fn retry_after(error: &proto::RpcError) -> Option<Duration> {
    (error.retry_after_seconds > 0)
        .then(|| Duration::from_secs(u64::from(error.retry_after_seconds)))
}

/// What a queued item's answer means. The numeric code tells server trouble
/// apart: several kinds share `INTERNAL_ERROR`.
fn verdict(answer: &Answer) -> Verdict {
    use proto::rpc_error::Code;
    let Err(error) = answer else {
        return Verdict::Accepted;
    };
    match error.error_code() {
        Code::RateLimit => Verdict::SlowDown {
            retry_after: retry_after(error),
        },
        _ if error.code == 429 => Verdict::SlowDown {
            retry_after: retry_after(error),
        },
        Code::InternalError => Verdict::Failed,
        _ if error.code >= 500 || error.code == 408 => Verdict::Failed,
        _ => Verdict::Rejected,
    }
}

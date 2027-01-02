//! Update sync as one synchronous owner.
//!
//! [`Sync`] decides which buckets to fetch, when a page or a run of live
//! updates may be applied, when a bucket must be rebuilt from a snapshot, and
//! when the discovery checkpoint may move. It never sends a request or writes a
//! row itself: it emits [`Request`]s and [`StoreOp`]s and waits for their
//! answers. Drain [`Sync::poll_output`] after every input.
//!
//! Rules it keeps:
//! - A bucket's cursor moves only when the store reports the write committed
//!   ([`StoreResult::Committed`]). Every write names the cursor it expects, so
//!   a stale writer is refused inside the store's transaction.
//! - Every sequence in a page is accounted for exactly once, as an update or a
//!   classified skip.
//! - Live updates are an optimisation: contiguous runs apply at once, a gap
//!   waits a brief grace period for late arrivals, then fetches.
//! - Fetch capacity is shared (user bucket first, then round robin); ordering
//!   only comes from each bucket's own sequence.
//! - A failure keeps the bucket's demand and retries with jittered backoff. A
//!   bucket that keeps failing retries ever more slowly and no longer counts as
//!   catching up: one bad bucket never leaves the app "updating".
//! - A DM has one bucket, named by the other user. Updates that name it by its
//!   chat are matched through the pairs the host and the traffic supply.

mod keys;
mod page;

pub use keys::{BucketKey, ChatPeer, bucket_of, sequence_of};
pub use page::Malformed;

use inline_protocol::proto;
use inline_session::{Instant, Rng};
use keys::{Aliases, Routing, route};
use page::{Page, contradicts, max_date, same_effect, stored_without_secrets};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::time::Duration;

/// Tunables. The defaults match production.
#[derive(Clone, Debug)]
pub struct SyncConfig {
    /// Whether to follow the account's updates at all. A short-lived process
    /// that only makes calls does not.
    pub enabled: bool,
    /// Updates per `getUpdates` page.
    pub page_limit: i32,
    /// Bucket fetches and repairs in flight at once.
    pub max_concurrent_fetches: usize,
    /// Subtracted from the discovery checkpoint so updates dated just before
    /// it are rediscovered.
    pub checkpoint_safety_gap_seconds: i64,
    /// How long a gap in live updates waits for late arrivals before fetching.
    pub gap_grace: Duration,
    /// Live updates buffered per bucket before the buffer is dropped in favour
    /// of a fetch.
    pub live_buffer_limit: usize,
    /// Retries when a final page is still behind a hinted target.
    pub behind_target_retries: u32,
    /// Delay between those retries.
    pub behind_target_delay: Duration,
    /// First retry delay after a failure; doubles up to `retry_max`.
    pub retry_base: Duration,
    /// Longest retry delay for ordinary failures.
    pub retry_max: Duration,
    /// Failures in a row after which a bucket (or discovery) stops counting as
    /// catching up and retries more slowly.
    pub stalled_after: u32,
    /// Longest retry delay once stalled. Somebody who waits for the bucket
    /// shortens it.
    pub stalled_retry_max: Duration,
    /// Retry delay when the server says to slow down without a hint.
    pub rate_limited_delay: Duration,
    /// How an account without a checkpoint starts.
    pub bootstrap: Bootstrap,
}

/// How an account without a checkpoint starts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Bootstrap {
    /// Replay the user bucket from its cursor.
    Replay,
    /// Build the account from a snapshot (a [`StoreOp::Repair`] of the user
    /// bucket), then continue from the position captured before it.
    Snapshot,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            page_limit: 100,
            max_concurrent_fetches: 4,
            checkpoint_safety_gap_seconds: 15,
            gap_grace: Duration::from_millis(300),
            live_buffer_limit: 1_024,
            behind_target_retries: 3,
            behind_target_delay: Duration::from_millis(250),
            retry_base: Duration::from_secs(1),
            retry_max: Duration::from_secs(5),
            stalled_after: 5,
            stalled_retry_max: Duration::from_secs(30),
            rate_limited_delay: Duration::from_secs(60),
            bootstrap: Bootstrap::Replay,
        }
    }
}

/// A bucket's durable position.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Cursor {
    /// Last applied sequence.
    pub seq: i64,
    /// Newest update date seen through it, in Unix seconds.
    pub date: i64,
}

/// Durable sync state loaded at start.
#[derive(Clone, Debug, Default)]
pub struct Restored {
    /// Discovery checkpoint in Unix seconds; zero when never discovered.
    pub last_sync_date: i64,
    /// Every bucket's cursor. A bucket not listed starts at zero.
    pub cursors: Vec<(BucketKey, Cursor)>,
    /// Known DMs, as (chat, other user).
    pub direct_chats: Vec<(i64, i64)>,
}

/// Identity of one request or store operation. Answers carry it back, and
/// every operation needs exactly one answer. Each [`Sync`] tags its IDs with a
/// random instance, so an answer meant for an engine that was replaced (an
/// account switch, a restart) is ignored rather than taken for a new one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OpId {
    pub(crate) instance: u32,
    pub(crate) serial: u64,
}

/// Something that happened.
#[derive(Debug)]
pub enum Input {
    /// The session is open: discovery runs and fetches may go out.
    Connected,
    /// The session closed: requests in flight are gone and nothing is sent
    /// until [`Input::Connected`].
    Disconnected,
    /// Updates pushed by the server, in arrival order.
    Live(Vec<proto::Update>),
    /// Look for missed updates now (for example, when the app comes forward).
    Discover,
    /// First run without history: start the user bucket at the server's
    /// current position instead of replaying it. Send it before the first
    /// [`Input::Connected`]; that connection then seeds instead of discovering.
    SeedCurrent,
    /// The account lost access to this bucket (left a chat or space): stop
    /// catching it up.
    Retire(BucketKey),
    /// Catch this bucket up through `through`, as a hint would (for example,
    /// after the host dropped a write it could not replay).
    CatchUp {
        /// The bucket.
        bucket: BucketKey,
        /// The sequence to reach.
        through: i64,
    },
    /// Something other than sync moved this bucket's durable cursor: a loaded
    /// snapshot advanced it, or the bucket was deleted and starts over.
    Moved {
        /// The bucket.
        bucket: BucketKey,
        /// What the store holds now.
        cursor: Cursor,
    },
    /// This chat is a DM with this user.
    DirectChat {
        /// The chat.
        chat_id: i64,
        /// The other user.
        user_id: i64,
    },
    /// The answer to a [`Request`].
    Response(OpId, Result<Response, RequestFailure>),
    /// The answer to a [`StoreOp`].
    Stored(OpId, StoreResult),
    /// Time passed.
    Timeout,
}

/// An RPC for the session to send.
#[derive(Clone, Debug, PartialEq)]
pub enum Request {
    /// `getUpdatesState`.
    GetUpdatesState(proto::GetUpdatesStateInput),
    /// `getUpdates`.
    GetUpdates(proto::GetUpdatesInput),
}

/// A successful RPC result.
#[derive(Clone, Debug, PartialEq)]
pub enum Response {
    /// `getUpdatesState`.
    UpdatesState(proto::GetUpdatesStateResult),
    /// `getUpdates`.
    Updates(proto::GetUpdatesResult),
}

/// Why a request produced no result.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequestFailure {
    /// Timed out, link lost, or a server error worth retrying.
    Transient,
    /// The server asked to slow down.
    RateLimited {
        /// The server's hint, if it gave one.
        retry_after: Option<Duration>,
    },
    /// The server refused for good (no access to the bucket). The bucket is
    /// retired; a later hint brings it back.
    Rejected,
}

/// A write for the store to commit in one transaction, checking any expected
/// cursor inside it.
#[derive(Clone, Debug, PartialEq)]
pub enum StoreOp {
    /// Apply updates in sequence order and move the bucket's cursor from
    /// `expected` to `through`, with the events they produce, atomically.
    Apply {
        /// The bucket.
        bucket: BucketKey,
        /// Whether these arrived live or were fetched while catching up.
        origin: Origin,
        /// The cursor the bucket must still have.
        expected: Cursor,
        /// The cursor after these updates.
        through: Cursor,
        /// Sequenced updates, ascending.
        updates: Vec<proto::Update>,
        /// Entities the page referenced.
        sidecars: Option<proto::UpdateSidecars>,
    },
    /// Apply unsequenced updates. No cursor moves.
    ApplyDirect {
        /// Updates in arrival order.
        updates: Vec<proto::Update>,
    },
    /// Rebuild the bucket from an authoritative snapshot covering at least
    /// `target`, and move the cursor there. The store's repair adapter fetches
    /// the snapshot; its failures come back as [`StoreResult::Failed`].
    Repair {
        /// The bucket.
        bucket: BucketKey,
        /// The cursor the bucket must still have.
        expected: Cursor,
        /// The position the snapshot must cover.
        target: Cursor,
        /// Why.
        reason: RepairReason,
    },
    /// Move a cursor without applying history (first-run seeding).
    Seed {
        /// The bucket.
        bucket: BucketKey,
        /// The cursor the bucket must still have.
        expected: Cursor,
        /// The new cursor.
        cursor: Cursor,
    },
    /// Persist the discovery checkpoint.
    SaveCheckpoint {
        /// Unix seconds.
        date: i64,
    },
}

/// Why a bucket is rebuilt from a snapshot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RepairReason {
    /// Too far behind to replay.
    TooLong,
    /// The server skipped a change that only a snapshot shows.
    Skipped,
    /// The store said a change can never be applied.
    Refused,
    /// A new account ([`Bootstrap::Snapshot`]).
    Bootstrap,
    /// The server's date went back: its history before our checkpoint cannot
    /// be trusted to list what we missed.
    ServerRewound,
}

/// Where applied updates came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    /// Pushed by the server as they happened.
    Live,
    /// Fetched while catching up on history.
    Fetched,
}

/// The store's answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoreResult {
    /// Committed; no cursor involved.
    Done,
    /// Committed; the bucket is now at `cursor`.
    Committed {
        /// The committed cursor.
        cursor: Cursor,
        /// For a repair whose snapshot was taken after its cursor: fetch
        /// onwards from the cursor once.
        probe: bool,
    },
    /// Not written: the bucket's cursor was not the expected one.
    Conflict {
        /// What the bucket actually holds.
        current: Cursor,
    },
    /// Not written (rolled back). For [`StoreOp::ApplyDirect`], a failure that
    /// is not permanent makes sync look for what the updates were about.
    Failed {
        /// The same write will never succeed (bad content, missing access).
        permanent: bool,
    },
}

/// What the owner must do next.
#[derive(Debug)]
pub enum Output {
    /// Send this RPC and answer with [`Input::Response`].
    Request(OpId, Request),
    /// Commit this write and answer with [`Input::Stored`].
    Store(OpId, StoreOp),
    /// Report this.
    Event(Event),
    /// Nothing more until this deadline or the next input. Always last.
    Timeout(Option<Instant>),
}

/// Something worth reporting.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// Sync started or stopped catching up. While `catching_up`, a bucket has
    /// unmet demand or discovery has not settled, and it is getting somewhere.
    Status {
        /// Whether there is work outstanding.
        catching_up: bool,
    },
    /// A bucket or discovery hit a problem; it keeps its demand and retries.
    Problem {
        /// The bucket, or `None` for discovery.
        bucket: Option<BucketKey>,
        /// What happened.
        problem: Problem,
    },
}

/// Problems sync recovers from by retrying.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Problem {
    /// A request failed.
    RequestFailed,
    /// The server sent something inconsistent.
    Malformed(Malformed),
    /// The final page stayed behind a hinted target.
    BehindTarget,
    /// A write failed.
    StoreFailed {
        /// Whether the store said it will never succeed.
        permanent: bool,
    },
    /// A live update contradicted another at the same sequence, or the page.
    LiveConflict,
    /// The bucket was retired: access lost or its repair cannot succeed.
    Retired,
}

// ---- internal state ---------------------------------------------------------

#[derive(Debug, Default)]
struct Bucket {
    cursor: Cursor,
    /// Live updates past the cursor, by sequence.
    buffer: BTreeMap<i64, proto::Update>,
    /// Highest hinted sequence.
    target: i64,
    /// Latest-demand counters: demand is met once `served` reaches `wanted`.
    latest_wanted: u64,
    latest_served: u64,
    /// An authoritative fetch in progress.
    pass: Option<Pass>,
    /// A repair the bucket needs before anything else.
    repair: Option<Repair>,
    work: Work,
    /// When a gap in the buffer was first seen.
    gap_since: Option<Instant>,
    /// Network work waits until then after a failure.
    retry_at: Option<Instant>,
    /// The server asked for that wait: nothing shortens it.
    limited: bool,
    /// Somebody waits for this bucket: it goes before the others.
    urgent: bool,
    /// Writes of live data wait until then after a store failure.
    write_retry_at: Option<Instant>,
    /// Temporary store failures in a row. Kept apart from `failures`, which
    /// counts fetches: a commit ends the one and says nothing about the other.
    write_failures: u32,
    failures: u32,
}

#[derive(Clone, Copy, Debug)]
struct Repair {
    target: Cursor,
    reason: RepairReason,
}

#[derive(Clone, Copy, Debug)]
struct Pass {
    /// Stop once the cursor reaches this; `None` runs until a final page.
    end: Option<i64>,
    /// Latest demand this pass satisfies when it ends.
    serving: u64,
    behind_attempts: u32,
}

#[derive(Debug, Default)]
enum Work {
    #[default]
    Idle,
    Fetching(OpId),
    Applying {
        op: OpId,
        /// The cursor the write moves to.
        through: Cursor,
        /// `Some(final_page)` when the write is a page of the current pass.
        page: Option<bool>,
        /// The page after it, asked for while this one commits.
        next: Option<Box<Next>>,
    },
    Repairing(OpId),
}

/// A page requested ahead of the commit it follows.
#[derive(Debug)]
struct Next {
    op: OpId,
    /// Its answer, once here.
    answer: Option<Result<proto::GetUpdatesResult, RequestFailure>>,
}

impl Bucket {
    /// Whether it may start something. Until the account's first snapshot is
    /// here, that is only what somebody waits for, the snapshot included.
    fn may_start(&self, key: BucketKey, bootstrapping: bool) -> bool {
        let waited_for = self.repair.is_some() || self.urgent && key != BucketKey::User;
        matches!(self.work, Work::Idle) && (!bootstrapping || waited_for)
    }

    fn wants_fetch(&self) -> bool {
        self.target > self.cursor.seq || self.latest_wanted > self.latest_served
    }

    fn has_gap(&self) -> bool {
        self.buffer
            .first_key_value()
            .is_some_and(|(seq, _)| *seq > self.cursor.seq + 1)
    }

    fn contiguous_run(&self) -> bool {
        self.buffer.contains_key(&(self.cursor.seq + 1))
    }

    fn busy(&self) -> bool {
        !matches!(self.work, Work::Idle)
            || self.pass.is_some()
            || self.repair.is_some()
            || self.wants_fetch()
            || !self.buffer.is_empty()
    }

    fn uses_capacity(&self) -> bool {
        match &self.work {
            Work::Fetching(_) | Work::Repairing(_) => true,
            Work::Applying { next, .. } => next.as_ref().is_some_and(|next| next.answer.is_none()),
            Work::Idle => false,
        }
    }
}

#[derive(Debug)]
enum Owner {
    Bucket(BucketKey),
    Discovery,
    Seed,
    Direct,
    Checkpoint { date: i64 },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Target {
    Through(i64),
    Latest(u64),
}

#[derive(Debug, Default)]
enum DiscoveryPhase {
    #[default]
    Idle,
    /// `getUpdatesState` is in flight; hints arriving now belong to the round.
    Requested,
    /// Waiting for every target, then the checkpoint.
    Waiting {
        candidate: i64,
    },
    Saving {
        candidate: i64,
    },
}

#[derive(Debug, Default)]
struct Discovery {
    phase: DiscoveryPhase,
    targets: BTreeMap<BucketKey, Target>,
    hinted: bool,
    /// Another round was asked for while this one ran.
    again: bool,
    retry_at: Option<Instant>,
    /// The server asked for that wait: nothing shortens it.
    limited: bool,
    failures: u32,
    /// How often, since the last round that got everything, the server promised
    /// an update and did not show it.
    broken_promises: u32,
    /// The server's date is behind our checkpoint: this round may move it back,
    /// once the account is rebuilt.
    rewound: bool,
}

impl Discovery {
    fn phase_tag(&self) -> u8 {
        match self.phase {
            DiscoveryPhase::Idle => 0,
            DiscoveryPhase::Requested => 1,
            DiscoveryPhase::Waiting { .. } => 2,
            DiscoveryPhase::Saving { .. } => 3,
        }
    }

    fn open(&self) -> bool {
        matches!(
            self.phase,
            DiscoveryPhase::Requested | DiscoveryPhase::Waiting { .. }
        )
    }
}

/// The sync state machine. See the module docs.
pub struct Sync {
    config: SyncConfig,
    rng: Box<dyn Rng>,
    now: Instant,
    online: bool,
    last_sync_date: i64,
    aliases: Aliases,
    buckets: BTreeMap<BucketKey, Bucket>,
    /// The buckets with anything going on. Everything that runs per input
    /// looks only at these: an account may have thousands of quiet ones.
    active: BTreeSet<BucketKey>,
    /// A new account's snapshot is not in yet; no bucket has a place to start
    /// from.
    bootstrapping: bool,
    discovery: Discovery,
    /// Seed on the next connection instead of discovering.
    seed_pending: bool,
    seeding: bool,
    owners: HashMap<OpId, Owner>,
    instance: u32,
    next_op: u64,
    /// Where the next round-robin scan starts.
    rotation: Option<BucketKey>,
    direct: Vec<proto::Update>,
    catching_up: bool,
    queue: VecDeque<Output>,
}

impl Sync {
    /// Starts from durable state. Nothing is sent until [`Input::Connected`].
    pub fn new(
        config: SyncConfig,
        restored: Restored,
        now: Instant,
        mut rng: Box<dyn Rng>,
    ) -> Self {
        let mut instance = [0; 4];
        rng.fill(&mut instance);
        let buckets = restored
            .cursors
            .into_iter()
            .map(|(key, cursor)| {
                (
                    key,
                    Bucket {
                        cursor,
                        ..Bucket::default()
                    },
                )
            })
            .collect();
        Self {
            bootstrapping: restored.last_sync_date == 0 && config.bootstrap == Bootstrap::Snapshot,
            config,
            rng,
            now,
            online: false,
            last_sync_date: restored.last_sync_date,
            aliases: Aliases::new(restored.direct_chats),
            buckets,
            active: BTreeSet::new(),
            discovery: Discovery::default(),
            seed_pending: false,
            seeding: false,
            owners: HashMap::new(),
            instance: u32::from_le_bytes(instance),
            next_op: 1,
            rotation: None,
            direct: Vec::new(),
            catching_up: false,
            queue: VecDeque::new(),
        }
    }

    /// Feeds one input at `now`. Drain [`Sync::poll_output`] afterwards.
    pub fn handle_input(&mut self, now: Instant, input: Input) {
        self.now = self.now.max(now);
        if !self.config.enabled {
            return;
        }
        match input {
            Input::Connected => {
                self.online = true;
                // A new connection gets a fresh round: one still waiting on a
                // bucket that keeps failing must not hold discovery back.
                // The owner's reconnect already was its backoff.
                if !self.discovery.limited {
                    self.discovery.retry_at = None;
                }
                self.discovery.failures = 0;
                self.discovery.broken_promises = 0;
                for key in &self.active {
                    if let Some(bucket) = self.buckets.get_mut(key)
                        && !bucket.limited
                    {
                        bucket.retry_at = None;
                        bucket.failures = 0;
                        bucket.write_failures = 0;
                    }
                }
                if self.discovery.open() {
                    self.close_round();
                }
                if self.seed_pending {
                    self.seed();
                } else {
                    self.discover();
                }
            }
            Input::Disconnected => self.disconnected(),
            Input::Live(updates) => self.live(updates),
            Input::Discover => self.discover(),
            Input::SeedCurrent => {
                self.seed_pending = true;
                if self.online {
                    self.seed();
                }
            }
            Input::Retire(bucket) => self.retire(bucket),
            Input::CatchUp { bucket, through } => {
                let bucket = self.aliases.canonical(bucket);
                self.hint(bucket, Some(through));
                let stalled_after = self.config.stalled_after;
                let bucket = self.touch(bucket);
                bucket.urgent = true;
                // Somebody waits now, and trouble that lasted may be over.
                if bucket.failures >= stalled_after && !bucket.limited {
                    bucket.retry_at = None;
                }
            }
            Input::Moved { bucket, cursor } => self.moved(bucket, cursor),
            Input::DirectChat { chat_id, user_id } => self.pair(chat_id, user_id),
            Input::Response(op, result) => self.response(op, result),
            Input::Stored(op, result) => self.stored(op, result),
            Input::Timeout => {}
        }
        self.pump();
        self.report_status();
    }

    /// Returns the next thing to do. Call until it returns
    /// [`Output::Timeout`].
    pub fn poll_output(&mut self) -> Output {
        self.queue
            .pop_front()
            .unwrap_or_else(|| Output::Timeout(self.next_deadline()))
    }

    /// The bucket's one name: a DM can also be named by its chat.
    pub fn canonical(&self, bucket: BucketKey) -> BucketKey {
        self.aliases.canonical(bucket)
    }

    /// A bucket's committed cursor.
    pub fn cursor(&self, bucket: BucketKey) -> Cursor {
        self.buckets
            .get(&self.aliases.canonical(bucket))
            .map(|bucket| bucket.cursor)
            .unwrap_or_default()
    }

    /// The committed discovery checkpoint.
    pub fn last_sync_date(&self) -> i64 {
        self.last_sync_date
    }

    /// Whether any bucket has unmet demand or discovery has not settled.
    pub fn is_catching_up(&self) -> bool {
        self.catching_up
    }

    // ---- inputs -----------------------------------------------------------

    /// The bucket, looked at from now on until it is quiet again.
    fn touch(&mut self, key: BucketKey) -> &mut Bucket {
        self.active.insert(key);
        self.buckets.entry(key).or_default()
    }

    /// Learns that a DM's two names are one bucket. If the chat's own name had
    /// one, whatever it was after is wanted from the real one.
    fn pair(&mut self, chat_id: i64, user_id: i64) {
        if !self.aliases.insert(chat_id, user_id) {
            return;
        }
        let raw = BucketKey::Chat(ChatPeer::Chat(chat_id));
        self.active.remove(&raw);
        let Some(old) = self.buckets.remove(&raw) else {
            return;
        };
        let held = self.discovery.targets.remove(&raw).is_some();
        if old.busy() || held {
            self.hint(BucketKey::Chat(ChatPeer::User(user_id)), None);
        }
    }

    fn moved(&mut self, key: BucketKey, cursor: Cursor) {
        let key = self.aliases.canonical(key);
        let bucket = self.touch(key);
        match bucket.work {
            // The write in flight finds out by itself and reports a conflict.
            Work::Applying { .. } | Work::Repairing(_) => return,
            // A page for the old position is of no use.
            Work::Fetching(op) => {
                bucket.work = Work::Idle;
                self.owners.remove(&op);
            }
            Work::Idle => {}
        }
        let bucket = self.touch(key);
        bucket.cursor = cursor;
        bucket.buffer.retain(|seq, _| *seq > cursor.seq);
        bucket.gap_since = None;
        if bucket
            .pass
            .is_some_and(|pass| pass.end.is_some_and(|end| cursor.seq >= end))
        {
            bucket.pass = None;
        }
        if bucket
            .repair
            .is_some_and(|repair| cursor.seq >= repair.target.seq)
        {
            bucket.repair = None;
        }
    }

    fn disconnected(&mut self) {
        self.online = false;
        // Requests are reads: whatever was in flight is asked again later.
        // Repairs and writes are store work and keep running.
        let mut released = Vec::new();
        for key in &self.active {
            let Some(bucket) = self.buckets.get_mut(key) else {
                continue;
            };
            match &mut bucket.work {
                Work::Fetching(op) => {
                    released.push(*op);
                    bucket.work = Work::Idle;
                }
                Work::Applying { next, .. } => {
                    if let Some(dropped) = next.take_if(|next| next.answer.is_none()) {
                        released.push(dropped.op);
                    }
                }
                Work::Repairing(_) | Work::Idle => {}
            }
        }
        self.owners.retain(|op, owner| {
            !released.contains(op) && !matches!(owner, Owner::Discovery | Owner::Seed)
        });
        if matches!(self.discovery.phase, DiscoveryPhase::Requested) {
            self.discovery.phase = DiscoveryPhase::Idle;
            self.discovery.again = true;
        }
        if self.seeding {
            self.seeding = false;
            self.seed_pending = true;
        }
    }

    fn live(&mut self, updates: Vec<proto::Update>) {
        for update in updates {
            if let Some((chat_id, user_id)) = keys::direct_chat(&update) {
                self.pair(chat_id, user_id);
            }
            let known = |chat_id| {
                self.buckets
                    .contains_key(&BucketKey::Chat(ChatPeer::Chat(chat_id)))
            };
            match route(&update, &self.aliases, known) {
                Routing::Hint { bucket, target } => self.hint(bucket, target),
                Routing::Sequenced { bucket, seq } => self.buffer(bucket, seq, update),
                Routing::Direct => self.direct.push(update),
                // Its bucket is unknown to this build; discovery finds it.
                Routing::Unknown => self.discover(),
                Routing::Ignore => {}
            }
        }
    }

    fn hint(&mut self, key: BucketKey, target: Option<i64>) {
        let bucket = self.touch(key);
        let observed = match target {
            Some(seq) => {
                bucket.target = bucket.target.max(seq);
                Target::Through(seq)
            }
            None => {
                bucket.latest_wanted += 1;
                Target::Latest(bucket.latest_wanted)
            }
        };
        if self.discovery.open() {
            self.discovery.hinted = true;
            // A latest demand needs a full pass, which covers any sequence.
            let merged = match (self.discovery.targets.get(&key).copied(), observed) {
                (Some(Target::Latest(a)), Target::Latest(b)) => Target::Latest(a.max(b)),
                (Some(Target::Latest(a)), Target::Through(_)) => Target::Latest(a),
                (Some(Target::Through(a)), Target::Through(b)) => Target::Through(a.max(b)),
                (_, observed) => observed,
            };
            self.discovery.targets.insert(key, merged);
        }
    }

    fn buffer(&mut self, key: BucketKey, seq: i64, update: proto::Update) {
        let now = self.now;
        let limit = self.config.live_buffer_limit;
        let bucket = self.touch(key);
        if seq <= bucket.cursor.seq {
            return;
        }
        if let Some(existing) = bucket.buffer.get(&seq) {
            if same_effect(existing, &update) {
                return;
            }
            // Two different effects claim one sequence: trust neither copy.
            bucket.buffer.clear();
            bucket.target = bucket.target.max(seq);
            self.queue.push_back(Output::Event(Event::Problem {
                bucket: Some(key),
                problem: Problem::LiveConflict,
            }));
            return;
        }
        bucket.buffer.insert(seq, update);
        if bucket.buffer.len() > limit {
            // The buffer is an optimisation; the demand is not.
            let last = bucket.buffer.last_key_value().map_or(seq, |(seq, _)| *seq);
            bucket.buffer.clear();
            bucket.target = bucket.target.max(last);
        }
        if bucket.has_gap() {
            bucket.gap_since.get_or_insert(now);
        } else {
            bucket.gap_since = None;
        }
    }

    fn discover(&mut self) {
        // The user bucket is always caught up as part of discovery. A new
        // account's is built from the position discovery returns.
        if !self.bootstrapping {
            self.touch(BucketKey::User).latest_wanted += 1;
        }
        match self.discovery.phase {
            DiscoveryPhase::Idle => {
                self.discovery.targets.clear();
                self.await_user();
                self.discovery.hinted = false;
                self.discovery.again = false;
                self.discovery.rewound = false;
                self.request_discovery();
            }
            _ => self.discovery.again = true,
        }
    }

    /// The open round waits for the user bucket's newest state.
    fn await_user(&mut self) {
        let wanted = self.touch(BucketKey::User).latest_wanted;
        self.discovery
            .targets
            .insert(BucketKey::User, Target::Latest(wanted));
    }

    fn request_discovery(&mut self) {
        if !self.online || self.discovery.retry_at.is_some_and(|at| at > self.now) {
            self.discovery.again = true;
            return;
        }
        self.discovery.retry_at = None;
        let date = (self.last_sync_date > 0).then_some(self.last_sync_date);
        let op = self.op(Owner::Discovery);
        self.discovery.phase = DiscoveryPhase::Requested;
        self.queue.push_back(Output::Request(
            op,
            Request::GetUpdatesState(proto::GetUpdatesStateInput { date }),
        ));
    }

    fn seed(&mut self) {
        if !self.online || self.seeding {
            return;
        }
        self.seed_pending = false;
        self.seeding = true;
        let op = self.op(Owner::Seed);
        self.queue.push_back(Output::Request(
            op,
            Request::GetUpdatesState(proto::GetUpdatesStateInput { date: None }),
        ));
    }

    fn response(&mut self, op: OpId, result: Result<Response, RequestFailure>) {
        let Some(owner) = self.owners.remove(&op) else {
            return;
        };
        match (owner, result) {
            (Owner::Bucket(key), Ok(Response::Updates(page))) => {
                if let Some(answer) = self.next_answer(key, op) {
                    *answer = Some(Ok(page));
                } else {
                    self.page(key, op, page);
                }
            }
            (Owner::Bucket(key), Err(failure)) => {
                if let Some(answer) = self.next_answer(key, op) {
                    *answer = Some(Err(failure));
                    return;
                }
                if let Some(bucket) = self.buckets.get_mut(&key)
                    && matches!(bucket.work, Work::Fetching(current) if current == op)
                {
                    bucket.work = Work::Idle;
                }
                if failure == RequestFailure::Rejected {
                    self.retire(key);
                } else {
                    self.bucket_failed(key, Problem::RequestFailed, failure);
                }
            }
            (Owner::Discovery, Ok(Response::UpdatesState(state))) => {
                self.discovery.failures = 0;
                self.discovery.limited = false;
                let position = Cursor {
                    seq: i64::from(state.seq.unwrap_or_default()),
                    date: state.date,
                };
                if self.bootstrapping {
                    self.repair_account(position, RepairReason::Bootstrap);
                    self.discovery.phase = DiscoveryPhase::Waiting {
                        candidate: state.date,
                    };
                } else if state.date < self.last_sync_date {
                    // What the server lists as changed cannot be trusted.
                    self.discovery.rewound = true;
                    self.repair_account(position, RepairReason::ServerRewound);
                    self.discovery.phase = DiscoveryPhase::Waiting {
                        candidate: state.date,
                    };
                // The server pushes every hint before it answers, so the round
                // has seen them all. Without one, nothing qualifies the
                // checkpoint and the round closes.
                } else if state.updates_found != Some(false) && !self.discovery.hinted {
                    self.discovery.phase = DiscoveryPhase::Idle;
                } else {
                    self.discovery.phase = DiscoveryPhase::Waiting {
                        candidate: state.date,
                    };
                }
            }
            (Owner::Discovery, Err(failure)) => {
                self.discovery.phase = DiscoveryPhase::Idle;
                self.discovery.again = true;
                self.discovery.failures += 1;
                self.discovery.limited = matches!(failure, RequestFailure::RateLimited { .. });
                let delay = self.retry_delay(self.discovery.failures, failure);
                self.discovery.retry_at = Some(self.now.saturating_add(delay));
                self.queue.push_back(Output::Event(Event::Problem {
                    bucket: None,
                    problem: Problem::RequestFailed,
                }));
            }
            (Owner::Seed, Ok(Response::UpdatesState(state))) => {
                self.seeding = false;
                match state.seq.filter(|seq| *seq >= 0) {
                    Some(seq) => {
                        let user = self.touch(BucketKey::User);
                        let seq = i64::from(seq);
                        if seq > user.cursor.seq
                            && matches!(user.work, Work::Idle)
                            && user.pass.is_none()
                        {
                            let expected = user.cursor;
                            let cursor = Cursor {
                                seq,
                                date: expected.date.max(state.date),
                            };
                            let op = self.op(Owner::Bucket(BucketKey::User));
                            if let Some(user) = self.buckets.get_mut(&BucketKey::User) {
                                user.work = Work::Applying {
                                    op,
                                    through: cursor,
                                    page: None,
                                    next: None,
                                };
                            }
                            self.queue.push_back(Output::Store(
                                op,
                                StoreOp::Seed {
                                    bucket: BucketKey::User,
                                    expected,
                                    cursor,
                                },
                            ));
                        }
                        self.save_checkpoint(state.date);
                        // Catch up from the seeded position; the user fetch
                        // waits for the seed to commit.
                        self.discover();
                    }
                    // No position to start from: catch up the normal way.
                    None => self.discover(),
                }
            }
            (Owner::Seed, Err(_)) => {
                self.seeding = false;
                self.discover();
            }
            // A response of the wrong kind is a broken host; drop it and let
            // the owner retry.
            (Owner::Bucket(key), Ok(_)) => {
                if let Some(bucket) = self.buckets.get_mut(&key) {
                    bucket.work = Work::Idle;
                }
                self.bucket_failed(
                    key,
                    Problem::Malformed(Malformed("unexpected response kind")),
                    RequestFailure::Transient,
                );
            }
            (Owner::Discovery, Ok(_)) => {
                self.discovery.phase = DiscoveryPhase::Idle;
                self.discovery.again = true;
            }
            (Owner::Seed, Ok(_)) => {
                self.seeding = false;
                self.discover();
            }
            (Owner::Direct | Owner::Checkpoint { .. }, _) => {}
        }
    }

    /// Rebuilds the account from a snapshot taken at or after `target`.
    fn repair_account(&mut self, target: Cursor, reason: RepairReason) {
        let user = self.touch(BucketKey::User);
        let target = Cursor {
            seq: target.seq.max(user.cursor.seq),
            date: target.date.max(user.cursor.date),
        };
        user.repair = Some(Repair { target, reason });
        // Whatever happened while the snapshot was taken is fetched after it.
        user.latest_wanted += 1;
        self.await_user();
    }

    /// Where the answer of a page requested ahead goes, if `op` is one.
    fn next_answer(
        &mut self,
        key: BucketKey,
        op: OpId,
    ) -> Option<&mut Option<Result<proto::GetUpdatesResult, RequestFailure>>> {
        match &mut self.buckets.get_mut(&key)?.work {
            Work::Applying {
                next: Some(next), ..
            } if next.op == op => Some(&mut next.answer),
            _ => None,
        }
    }

    fn page(&mut self, key: BucketKey, op: OpId, response: proto::GetUpdatesResult) {
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return;
        };
        if !matches!(bucket.work, Work::Fetching(current) if current == op) {
            return;
        }
        bucket.work = Work::Idle;
        let start = bucket.cursor;
        let page = match page::validate(start.seq, response) {
            Ok(page) => page,
            Err(malformed) => {
                return self.bucket_failed(
                    key,
                    Problem::Malformed(malformed),
                    RequestFailure::Transient,
                );
            }
        };
        match page {
            Page::Repair {
                through,
                date,
                reason,
            } => {
                bucket.repair = Some(Repair {
                    target: Cursor {
                        seq: through,
                        date: start.date.max(date),
                    },
                    reason,
                });
            }
            Page::Apply {
                through,
                date,
                mut updates,
                skipped,
                sidecars,
                final_page,
            } => {
                // The page is the authority: live copies it covers are dropped,
                // and one that contradicts it is reported. Only a live copy
                // that says more than the server stored takes its place.
                let covered = (through > start.seq)
                    .then(|| bucket.buffer.range(start.seq + 1..=through))
                    .into_iter()
                    .flatten();
                let mut conflict = false;
                for (seq, live) in covered {
                    conflict |= skipped.contains(seq);
                    if let Some(fetched) = updates.get_mut(seq) {
                        if contradicts(fetched, live) {
                            conflict = true;
                        } else if stored_without_secrets(live) {
                            fetched.clone_from(live);
                        }
                    }
                }
                bucket.buffer.retain(|seq, _| *seq > through);
                if conflict {
                    self.queue.push_back(Output::Event(Event::Problem {
                        bucket: Some(key),
                        problem: Problem::LiveConflict,
                    }));
                }
                if through == start.seq {
                    return self.page_done(key, final_page, false);
                }
                let through = Cursor {
                    seq: through,
                    date: start.date.max(date).max(max_date(updates.values())),
                };
                let updates: Vec<_> = std::mem::take(&mut updates).into_values().collect();
                let op = self.op(Owner::Bucket(key));
                if let Some(bucket) = self.buckets.get_mut(&key) {
                    bucket.work = Work::Applying {
                        op,
                        through,
                        page: Some(final_page),
                        next: None,
                    };
                }
                self.queue.push_back(Output::Store(
                    op,
                    StoreOp::Apply {
                        bucket: key,
                        origin: Origin::Fetched,
                        expected: start,
                        through,
                        updates,
                        sidecars,
                    },
                ));
                if !final_page {
                    self.ask_ahead(key, through.seq);
                }
            }
        }
    }

    /// Asks for the page after the one being committed, when the pass goes on
    /// past it: on a long catch-up the network, not the disk, sets the pace.
    fn ask_ahead(&mut self, key: BucketKey, start: i64) {
        let end = self.buckets.get(&key).and_then(|bucket| bucket.pass);
        let end = end.and_then(|pass| pass.end);
        if !self.online
            || end.is_some_and(|end| end <= start)
            || self.in_flight() >= self.config.max_concurrent_fetches.max(1)
        {
            return;
        }
        let ahead = self.request_page(key, start, end);
        if let Some(Work::Applying { next, .. }) =
            self.buckets.get_mut(&key).map(|bucket| &mut bucket.work)
        {
            *next = Some(Box::new(Next {
                op: ahead,
                answer: None,
            }));
        }
    }

    fn request_page(&mut self, key: BucketKey, start: i64, end: Option<i64>) -> OpId {
        let op = self.op(Owner::Bucket(key));
        self.queue.push_back(Output::Request(
            op,
            Request::GetUpdates(proto::GetUpdatesInput {
                bucket: Some(key.to_proto()),
                start_seq: start,
                total_limit: 10_000,
                seq_end: end.unwrap_or_default(),
                limit: self.config.page_limit,
            }),
        ));
        op
    }

    /// After a page (or an empty response) of the current pass.
    fn page_done(&mut self, key: BucketKey, final_page: bool, progressed: bool) {
        let behind_delay = self.config.behind_target_delay;
        let behind_retries = self.config.behind_target_retries;
        let bootstrapping = self.bootstrapping;
        let now = self.now;
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return;
        };
        let Some(mut pass) = bucket.pass else {
            return;
        };
        let reached = pass.end.is_some_and(|end| bucket.cursor.seq >= end);
        if reached {
            return self.finish_pass(key);
        }
        if final_page {
            if pass.end.is_some() {
                // The server says it has nothing more, yet a hint promised more:
                // its write may not be visible yet.
                if progressed {
                    pass.behind_attempts = 0;
                }
                pass.behind_attempts += 1;
                if pass.behind_attempts <= behind_retries {
                    bucket.pass = Some(pass);
                    bucket.retry_at = Some(now.saturating_add(behind_delay));
                    return;
                }
                bucket.pass = None;
                bucket.buffer.clear();
                bucket.gap_since = None;
                // Before the first snapshot, the server lists nothing as
                // changed, so whoever waits is served by asking on.
                if !(bootstrapping && bucket.urgent) {
                    // Give up on this hint and the live copies past it;
                    // another look brings them back.
                    if let Some(end) = pass.end
                        && bucket.target <= end
                    {
                        bucket.target = bucket.cursor.seq;
                    }
                    self.look_again_for(key);
                }
                return self.bucket_failed(key, Problem::BehindTarget, RequestFailure::Transient);
            }
            return self.finish_pass(key);
        }
        if !progressed {
            bucket.pass = None;
            return self.bucket_failed(
                key,
                Problem::Malformed(Malformed("non-final page made no progress")),
                RequestFailure::Transient,
            );
        }
        bucket.pass = Some(pass);
    }

    fn finish_pass(&mut self, key: BucketKey) {
        if let Some(bucket) = self.buckets.get_mut(&key) {
            if let Some(pass) = bucket.pass.take() {
                bucket.latest_served = bucket.latest_served.max(pass.serving);
            }
            bucket.failures = 0;
            bucket.retry_at = None;
            bucket.limited = false;
            // Someone may have asked for more than this pass was for.
            bucket.urgent = bucket.urgent && bucket.wants_fetch();
        }
    }

    fn stored(&mut self, op: OpId, result: StoreResult) {
        let Some(owner) = self.owners.remove(&op) else {
            return;
        };
        match owner {
            Owner::Bucket(key) => self.bucket_stored(key, op, result),
            // Only a discovery round moves the checkpoint: an unsequenced
            // update's date says nothing about buckets whose live updates were
            // lost.
            Owner::Direct => {
                if let StoreResult::Failed { permanent } = result {
                    self.queue.push_back(Output::Event(Event::Problem {
                        bucket: None,
                        problem: Problem::StoreFailed { permanent },
                    }));
                    if !permanent {
                        self.discover();
                    }
                }
            }
            Owner::Checkpoint { date } => match result {
                StoreResult::Failed { .. } => {
                    // Keep the round; it saves again after a delay.
                    if let DiscoveryPhase::Saving { candidate } = self.discovery.phase {
                        self.discovery.phase = DiscoveryPhase::Waiting { candidate };
                        self.discovery.failures += 1;
                        let delay =
                            self.retry_delay(self.discovery.failures, RequestFailure::Transient);
                        self.discovery.retry_at = Some(self.now.saturating_add(delay));
                    }
                }
                _ => {
                    self.last_sync_date = date;
                    if matches!(self.discovery.phase, DiscoveryPhase::Saving { .. }) {
                        self.discovery.phase = DiscoveryPhase::Idle;
                        self.discovery.targets.clear();
                        self.discovery.failures = 0;
                    }
                }
            },
            Owner::Discovery | Owner::Seed => {}
        }
    }

    fn bucket_stored(&mut self, key: BucketKey, op: OpId, result: StoreResult) {
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return;
        };
        let (page, repairing, through, next) = match &mut bucket.work {
            Work::Applying {
                op: current,
                page,
                through,
                next,
            } if *current == op => (*page, false, Some(*through), next.take()),
            Work::Repairing(current) if *current == op => (None, true, None, None),
            _ => return,
        };
        bucket.work = Work::Idle;
        // The page asked for ahead follows only the commit it was asked for.
        let next = next.filter(|next| {
            let follows = matches!(
                (result, through),
                (StoreResult::Committed { cursor, .. }, Some(through)) if cursor.seq == through.seq
            );
            if !follows {
                self.owners.remove(&next.op);
            }
            follows
        });
        match result {
            StoreResult::Committed { cursor, probe } => {
                bucket.cursor = cursor;
                bucket.buffer.retain(|seq, _| *seq > cursor.seq);
                bucket.gap_since = bucket.has_gap().then_some(self.now);
                bucket.write_failures = 0;
                bucket.write_retry_at = None;
                // Live data that could be stored says nothing about fetches
                // that fail: those keep their wait.
                if repairing || page.is_some() {
                    bucket.failures = 0;
                    bucket.retry_at = None;
                    bucket.limited = false;
                }
                if repairing {
                    bucket.repair = None;
                    if key == BucketKey::User {
                        self.bootstrapping = false;
                    }
                    if probe {
                        // The snapshot was taken after its cursor: whatever
                        // happened in between is fetched once.
                        let serving = bucket
                            .pass
                            .map_or(bucket.latest_wanted, |pass| pass.serving);
                        bucket.pass = Some(Pass {
                            end: None,
                            serving,
                            behind_attempts: 0,
                        });
                    } else if bucket
                        .pass
                        .is_some_and(|pass| pass.end.is_some_and(|end| cursor.seq >= end))
                    {
                        self.finish_pass(key);
                    }
                    // Otherwise the pass goes on from the repaired cursor; a
                    // latest pass ends at the next final page.
                } else if let Some(final_page) = page {
                    self.page_done(key, final_page, true);
                    if let Some(next) = next {
                        self.go_on(key, *next);
                    }
                }
            }
            // A cursor write that reports no cursor breaks the contract:
            // treat it as not written.
            StoreResult::Done => self.store_failed(key),
            StoreResult::Conflict { current } => {
                // Someone else moved the cursor: start over from it.
                bucket.cursor = current;
                bucket.buffer.retain(|seq, _| *seq > current.seq);
                if self.bootstrapping
                    && key == BucketKey::User
                    && let Some(repair) = &mut bucket.repair
                {
                    // Another writer's cursor does not mean that the whole
                    // account is here: its snapshot is still needed.
                    repair.target.seq = repair.target.seq.max(current.seq);
                    repair.target.date = repair.target.date.max(current.date);
                    return self.store_failed(key);
                }
                if repairing && key == BucketKey::User {
                    self.discovery.rewound = false;
                }
                bucket.pass = None;
                bucket.repair = None;
                bucket.latest_wanted += 1;
            }
            StoreResult::Failed { permanent } => {
                if permanent && repairing && !(self.bootstrapping && key == BucketKey::User) {
                    // No snapshot can be imported: stop until a hint returns.
                    if key == BucketKey::User {
                        self.discovery.rewound = false;
                    }
                    return self.retire(key);
                }
                if !permanent || repairing {
                    return self.store_failed(key);
                }
                let Some(through) = through else {
                    return;
                };
                if page.is_none() {
                    // It may refer to something that is not here. A page
                    // brings what its updates refer to.
                    bucket.buffer.retain(|seq, _| *seq > through.seq);
                    bucket.target = bucket.target.max(through.seq);
                    return;
                }
                // This content can never apply: rebuild the bucket through it
                // from a snapshot instead.
                bucket.repair = Some(Repair {
                    target: through,
                    reason: RepairReason::Refused,
                });
                bucket.buffer.retain(|seq, _| *seq > through.seq);
                self.bucket_failed(
                    key,
                    Problem::StoreFailed { permanent: true },
                    RequestFailure::Transient,
                );
            }
        }
    }

    /// Takes up the page that was asked for ahead, now that it is its turn.
    fn go_on(&mut self, key: BucketKey, next: Next) {
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return;
        };
        if bucket.pass.is_none() {
            self.owners.remove(&next.op);
            return;
        }
        bucket.work = Work::Fetching(next.op);
        match next.answer {
            None => {}
            Some(Ok(page)) => self.page(key, next.op, page),
            // Asking again costs less than a backoff: it may have been lost
            // to the commit it waited for.
            Some(Err(RequestFailure::Transient)) => bucket.work = Work::Idle,
            Some(Err(failure)) => {
                self.owners.insert(next.op, Owner::Bucket(key));
                self.response(next.op, Err(failure));
            }
        }
    }

    /// Stops catching a bucket up: its demand, live copies and round target
    /// go. A later hint or discovery starts it again.
    fn retire(&mut self, key: BucketKey) {
        let key = self.aliases.canonical(key);
        if let Some(bucket) = self.buckets.get_mut(&key) {
            // An answer on its way was allowed by access that is gone.
            if let Work::Fetching(op) = bucket.work {
                bucket.work = Work::Idle;
                self.owners.remove(&op);
            }
            bucket.pass = None;
            bucket.repair = None;
            bucket.buffer.clear();
            bucket.target = bucket.cursor.seq;
            bucket.latest_served = bucket.latest_wanted;
            bucket.gap_since = None;
            bucket.retry_at = None;
            bucket.limited = false;
            bucket.urgent = false;
            bucket.write_retry_at = None;
            bucket.write_failures = 0;
            bucket.failures = 0;
        }
        // Without access the bucket's changes are not ours to wait for.
        self.discovery.targets.remove(&key);
        self.queue.push_back(Output::Event(Event::Problem {
            bucket: Some(key),
            problem: Problem::Retired,
        }));
    }

    /// The server promised an update of this bucket and does not show it. A round
    /// that waits for it must not wait forever: it closes without a checkpoint.
    /// Another look follows soon. After a few of those the next connection or
    /// hint decides; the old checkpoint still finds it.
    fn look_again_for(&mut self, key: BucketKey) {
        if self.discovery.open() && self.discovery.targets.contains_key(&key) {
            self.close_round();
        }
        // One look serves every bucket, and counts once.
        let is_first = !self.discovery.again;
        if is_first {
            self.discovery.broken_promises += 1;
        }
        let broken = self.discovery.broken_promises.max(1);
        if broken >= self.config.stalled_after {
            return;
        }
        self.discovery.again = true;
        // A round that waits for other buckets ends first.
        if matches!(self.discovery.phase, DiscoveryPhase::Idle)
            && !self.discovery.limited
            && (is_first || self.discovery.retry_at.is_none())
        {
            let delay = self.retry_delay(broken, RequestFailure::Transient);
            self.discovery.retry_at = Some(self.now.saturating_add(delay));
        }
    }

    /// Ends the open round without a checkpoint. A late answer to its request
    /// is ignored.
    fn close_round(&mut self) {
        self.discovery.phase = DiscoveryPhase::Idle;
        self.discovery.targets.clear();
        self.owners
            .retain(|_, owner| !matches!(owner, Owner::Discovery));
    }

    fn bucket_failed(&mut self, key: BucketKey, problem: Problem, failure: RequestFailure) {
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return;
        };
        bucket.failures += 1;
        bucket.limited = matches!(failure, RequestFailure::RateLimited { .. });
        let failures = bucket.failures;
        let delay = self.retry_delay(failures, failure);
        if let Some(bucket) = self.buckets.get_mut(&key) {
            bucket.retry_at = Some(self.now.saturating_add(delay));
        }
        self.queue.push_back(Output::Event(Event::Problem {
            bucket: Some(key),
            problem,
        }));
    }

    /// The store could not write for now. Everything of the bucket waits that
    /// out, and what already waits for longer keeps its time.
    fn store_failed(&mut self, key: BucketKey) {
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return;
        };
        bucket.write_failures += 1;
        let failures = bucket.write_failures;
        let delay = self.retry_delay(failures, RequestFailure::Transient);
        let at = self.now.saturating_add(delay);
        if let Some(bucket) = self.buckets.get_mut(&key) {
            bucket.write_retry_at = Some(at);
            bucket.retry_at = Some(bucket.retry_at.map_or(at, |fetch| fetch.max(at)));
        }
        self.queue.push_back(Output::Event(Event::Problem {
            bucket: Some(key),
            problem: Problem::StoreFailed { permanent: false },
        }));
    }

    fn retry_delay(&mut self, failures: u32, failure: RequestFailure) -> Duration {
        let base = match failure {
            RequestFailure::RateLimited {
                retry_after: Some(after),
            } => return after,
            RequestFailure::RateLimited { retry_after: None } => self.config.rate_limited_delay,
            RequestFailure::Transient | RequestFailure::Rejected => {
                let doubled = self
                    .config
                    .retry_base
                    .saturating_mul(1 << failures.saturating_sub(1).min(16));
                doubled.min(if failures < self.config.stalled_after {
                    self.config.retry_max
                } else {
                    self.config.stalled_retry_max
                })
            }
        };
        // ±20% so many clients do not retry in step.
        crate::jitter(base, 200, self.rng.as_mut())
    }

    fn save_checkpoint(&mut self, date: i64) {
        let date = date.saturating_sub(self.config.checkpoint_safety_gap_seconds);
        if date <= self.last_sync_date {
            return;
        }
        let op = self.op(Owner::Checkpoint { date });
        self.queue
            .push_back(Output::Store(op, StoreOp::SaveCheckpoint { date }));
    }

    fn op(&mut self, owner: Owner) -> OpId {
        let op = OpId {
            instance: self.instance,
            serial: self.next_op,
        };
        self.next_op += 1;
        self.owners.insert(op, owner);
        op
    }

    // ---- scheduling -------------------------------------------------------

    fn pump(&mut self) {
        if !self.direct.is_empty() {
            let updates = std::mem::take(&mut self.direct);
            let op = self.op(Owner::Direct);
            self.queue
                .push_back(Output::Store(op, StoreOp::ApplyDirect { updates }));
        }
        // One round can unblock another (a settled round lets a requested
        // one start, which adds user demand): repeat until nothing changes.
        for _ in 0..4 {
            let before = (
                self.queue.len(),
                self.discovery.phase_tag(),
                self.discovery.again,
            );
            self.pump_once();
            if (
                self.queue.len(),
                self.discovery.phase_tag(),
                self.discovery.again,
            ) == before
            {
                break;
            }
        }
    }

    fn pump_once(&mut self) {
        if self.discovery.again
            && matches!(self.discovery.phase, DiscoveryPhase::Idle)
            && self.discovery.retry_at.is_none_or(|at| at <= self.now)
        {
            self.discovery.retry_at = None;
            self.discover();
        }

        // The user bucket goes first, then those somebody waits for; the rest
        // share capacity in turn.
        let mut order: Vec<BucketKey> = self.active.iter().copied().collect();
        if let Some(start) = self.rotation
            && let Some(index) = order.iter().position(|key| *key > start)
        {
            order.rotate_left(index);
        }
        order.sort_by_key(|key| match key {
            BucketKey::User => 0,
            key if self.buckets.get(key).is_some_and(|bucket| bucket.urgent) => 1,
            _ => 2,
        });
        let mut free = self
            .config
            .max_concurrent_fetches
            .max(1)
            .saturating_sub(self.in_flight());
        for key in order {
            if self.step(key, free > 0) {
                free = free.saturating_sub(1);
                if key != BucketKey::User {
                    self.rotation = Some(key);
                }
            }
        }

        self.settle_discovery();
        let buckets = &self.buckets;
        self.active
            .retain(|key| buckets.get(key).is_some_and(Bucket::busy));
    }

    /// Issues the bucket's next piece of work, if any. Returns whether it
    /// issued something that used capacity.
    fn step(&mut self, key: BucketKey, capacity_free: bool) -> bool {
        let now = self.now;
        let grace = self.config.gap_grace;
        let online = self.online;
        let bootstrapping = self.bootstrapping;
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return false;
        };
        if !bucket.may_start(key, bootstrapping) {
            return false;
        }

        // A gap left behind by finished work starts its grace period now.
        if bucket.pass.is_none() && bucket.has_gap() && bucket.gap_since.is_none() {
            bucket.gap_since = Some(now);
        }

        // Contiguous live data applies at once, even while a failed fetch
        // waits to retry: it needs no network. It does wait out a failed write.
        if bucket.repair.is_none()
            && bucket.write_retry_at.is_none_or(|at| at <= now)
            && bucket.contiguous_run()
        {
            bucket.write_retry_at = None;
            let expected = bucket.cursor;
            let mut updates = Vec::new();
            let mut next = expected.seq + 1;
            while let Some(update) = bucket.buffer.get(&next) {
                updates.push(update.clone());
                next += 1;
            }
            let through = Cursor {
                seq: next - 1,
                date: expected.date.max(max_date(&updates)),
            };
            let op = self.op(Owner::Bucket(key));
            if let Some(bucket) = self.buckets.get_mut(&key) {
                bucket.work = Work::Applying {
                    op,
                    through,
                    page: None,
                    next: None,
                };
            }
            self.queue.push_back(Output::Store(
                op,
                StoreOp::Apply {
                    bucket: key,
                    origin: Origin::Live,
                    expected,
                    through,
                    updates,
                    sidecars: None,
                },
            ));
            return false;
        }

        if bucket.retry_at.is_some_and(|at| at > now) {
            return false;
        }
        bucket.retry_at = None;
        bucket.limited = false;

        if let Some(Repair { target, reason }) = bucket.repair {
            // The repair adapter fetches its snapshot over the network.
            if !online || !capacity_free {
                return false;
            }
            let expected = bucket.cursor;
            let op = self.op(Owner::Bucket(key));
            if let Some(bucket) = self.buckets.get_mut(&key) {
                bucket.work = Work::Repairing(op);
            }
            self.queue.push_back(Output::Store(
                op,
                StoreOp::Repair {
                    bucket: key,
                    expected,
                    target,
                    reason,
                },
            ));
            return true;
        }

        if bucket.pass.is_none() {
            let gap_due = bucket.has_gap()
                && bucket
                    .gap_since
                    .is_some_and(|since| since.saturating_add(grace) <= now);
            if bucket.wants_fetch() {
                let latest = bucket.latest_wanted > bucket.latest_served;
                let buffered = bucket.buffer.last_key_value().map(|(seq, _)| *seq);
                bucket.pass = Some(Pass {
                    end: (!latest).then(|| bucket.target.max(buffered.unwrap_or(0))),
                    serving: bucket.latest_wanted,
                    behind_attempts: 0,
                });
            } else if gap_due {
                bucket.pass = Some(Pass {
                    end: bucket.buffer.last_key_value().map(|(seq, _)| *seq),
                    serving: bucket.latest_served,
                    behind_attempts: 0,
                });
            } else {
                return false;
            }
        }

        if !online || !capacity_free {
            return false;
        }
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return false;
        };
        let start = bucket.cursor.seq;
        let end = bucket
            .pass
            .and_then(|pass| pass.end)
            .filter(|end| *end > start);
        bucket.gap_since = None;
        let op = self.request_page(key, start, end);
        if let Some(bucket) = self.buckets.get_mut(&key) {
            bucket.work = Work::Fetching(op);
        }
        true
    }

    /// Fetches and repairs in flight, at most
    /// [`SyncConfig::max_concurrent_fetches`].
    pub fn in_flight(&self) -> usize {
        self.active
            .iter()
            .filter_map(|key| self.buckets.get(key))
            .filter(|bucket| bucket.uses_capacity())
            .count()
    }

    fn settle_discovery(&mut self) {
        let DiscoveryPhase::Waiting { candidate } = self.discovery.phase else {
            return;
        };
        if self.discovery.retry_at.is_some_and(|at| at > self.now) {
            return;
        }
        self.discovery.retry_at = None;
        let satisfied = self.discovery.targets.iter().all(|(key, target)| {
            let bucket = self.buckets.get(key);
            match target {
                Target::Through(seq) => bucket.is_some_and(|bucket| bucket.cursor.seq >= *seq),
                Target::Latest(wanted) => {
                    bucket.is_some_and(|bucket| bucket.latest_served >= *wanted)
                }
            }
        });
        if !satisfied {
            return;
        }
        self.discovery.retry_at = None;
        self.discovery.broken_promises = 0;
        let date = candidate.saturating_sub(self.config.checkpoint_safety_gap_seconds);
        if date <= self.last_sync_date && !self.discovery.rewound {
            self.discovery.phase = DiscoveryPhase::Idle;
            self.discovery.targets.clear();
            return;
        }
        self.discovery.phase = DiscoveryPhase::Saving { candidate };
        let op = self.op(Owner::Checkpoint { date });
        self.queue
            .push_back(Output::Store(op, StoreOp::SaveCheckpoint { date }));
    }

    fn next_deadline(&self) -> Option<Instant> {
        let mut deadline: Option<Instant> = None;
        let mut consider = |at: Instant| {
            deadline = Some(deadline.map_or(at, |current| current.min(at)));
        };
        // Each deadline matches a condition `step` acts on when it passes.
        for key in &self.active {
            let Some(bucket) = self.buckets.get(key) else {
                continue;
            };
            if !bucket.may_start(*key, self.bootstrapping) {
                continue;
            }
            if let Some(at) = bucket.write_retry_at
                && bucket.repair.is_none()
                && bucket.contiguous_run()
            {
                consider(at);
            }
            if let Some(at) = bucket.retry_at
                && (bucket.pass.is_some() || bucket.repair.is_some() || bucket.wants_fetch())
            {
                consider(at);
            } else if bucket.pass.is_none()
                && bucket.repair.is_none()
                && !bucket.wants_fetch()
                && let Some(since) = bucket.gap_since
                && bucket.has_gap()
            {
                // `step` waits out a failure's backoff before a gap can fetch; a deadline before
                // it would fire again at once until the backoff ends.
                let after_grace = since.saturating_add(self.config.gap_grace);
                consider(
                    bucket
                        .retry_at
                        .map_or(after_grace, |at| at.max(after_grace)),
                );
            }
        }
        if self.discovery.again
            && let Some(at) = self.discovery.retry_at
        {
            consider(at);
        }
        if matches!(self.discovery.phase, DiscoveryPhase::Waiting { .. })
            && let Some(at) = self.discovery.retry_at
        {
            consider(at);
        }
        deadline.map(|at| at.max(self.now))
    }

    fn report_status(&mut self) {
        let stalled = self.config.stalled_after;
        // A waiting round shows through the buckets it waits for.
        let discovering = match self.discovery.phase {
            DiscoveryPhase::Requested | DiscoveryPhase::Saving { .. } => true,
            DiscoveryPhase::Waiting { .. } => self.discovery.retry_at.is_some(),
            DiscoveryPhase::Idle => self.discovery.again,
        };
        let catching_up = (discovering && self.discovery.failures < stalled)
            || self
                .active
                .iter()
                .filter_map(|key| self.buckets.get(key))
                .any(|bucket| {
                    bucket.busy() && bucket.failures.max(bucket.write_failures) < stalled
                });
        if catching_up != self.catching_up {
            self.catching_up = catching_up;
            self.queue
                .push_back(Output::Event(Event::Status { catching_up }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bucket_with_no_demand_is_idle() {
        let bucket = Bucket::default();
        assert!(!bucket.busy());
        assert!(!bucket.wants_fetch());
    }
}

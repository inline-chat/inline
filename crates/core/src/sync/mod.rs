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
//! - A failure keeps the bucket's demand and retries with jittered backoff.

mod keys;
mod page;

pub use keys::{BucketKey, ChatPeer, bucket_of};
pub use page::Malformed;

use inline_protocol::proto;
use inline_session::{Instant, Rng};
use keys::{Routing, route};
use page::{Page, max_date, same_effect, stored_without_secrets};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::time::Duration;

/// Tunables. The defaults match production.
#[derive(Clone, Debug)]
pub struct SyncConfig {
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
    /// Retry delay when the server says to slow down without a hint.
    pub rate_limited_delay: Duration,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            page_limit: 100,
            max_concurrent_fetches: 4,
            checkpoint_safety_gap_seconds: 15,
            gap_grace: Duration::from_millis(300),
            live_buffer_limit: 1_024,
            behind_target_retries: 3,
            behind_target_delay: Duration::from_millis(250),
            retry_base: Duration::from_secs(1),
            retry_max: Duration::from_secs(5),
            rate_limited_delay: Duration::from_secs(60),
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
}

/// Identity of one request or store operation. Answers carry it back, and
/// every operation needs exactly one answer. Each [`Sync`] tags its IDs with a
/// random instance, so an answer meant for an engine that was replaced (an
/// account switch, a restart) is ignored rather than taken for a new one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct OpId {
    instance: u32,
    serial: u64,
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
    /// Not written (rolled back).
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
    /// unmet demand or discovery has not settled.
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
    repair: Option<Cursor>,
    work: Work,
    /// When a gap in the buffer was first seen.
    gap_since: Option<Instant>,
    /// Network work waits until then after a failure.
    retry_at: Option<Instant>,
    /// Writes of live data wait until then after a store failure.
    write_retry_at: Option<Instant>,
    failures: u32,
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
    },
    Repairing(OpId),
}

impl Bucket {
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
        matches!(self.work, Work::Fetching(_) | Work::Repairing(_))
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
    failures: u32,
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
    buckets: BTreeMap<BucketKey, Bucket>,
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
            config,
            rng,
            now,
            online: false,
            last_sync_date: restored.last_sync_date,
            buckets,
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
        match input {
            Input::Connected => {
                self.online = true;
                // A new connection gets a fresh round: one still waiting on a
                // bucket that keeps failing must not hold discovery back.
                // The owner's reconnect already was its backoff.
                self.discovery.retry_at = None;
                if self.discovery.open() {
                    self.discovery.phase = DiscoveryPhase::Idle;
                    self.discovery.targets.clear();
                    // A late answer to the old round's request is ignored.
                    self.owners
                        .retain(|_, owner| !matches!(owner, Owner::Discovery));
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
            Input::CatchUp { bucket, through } => self.hint(bucket, Some(through)),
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

    /// A bucket's committed cursor.
    pub fn cursor(&self, bucket: BucketKey) -> Cursor {
        self.buckets
            .get(&bucket)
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

    fn disconnected(&mut self) {
        self.online = false;
        // Requests are reads: whatever was in flight is asked again later.
        // Repairs and writes are store work and keep running.
        let mut released = Vec::new();
        for bucket in self.buckets.values_mut() {
            if let Work::Fetching(op) = bucket.work {
                released.push(op);
                bucket.work = Work::Idle;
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
            match route(&update) {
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
        let bucket = self.buckets.entry(key).or_default();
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
        let bucket = self.buckets.entry(key).or_default();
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
        // The user bucket is always caught up as part of discovery.
        let user = self.buckets.entry(BucketKey::User).or_default();
        user.latest_wanted += 1;
        let user_target = Target::Latest(user.latest_wanted);
        match self.discovery.phase {
            DiscoveryPhase::Idle => {
                self.discovery.targets.clear();
                self.discovery.targets.insert(BucketKey::User, user_target);
                self.discovery.hinted = false;
                self.discovery.again = false;
                self.request_discovery();
            }
            _ => self.discovery.again = true,
        }
    }

    fn request_discovery(&mut self) {
        if !self.online || self.discovery.retry_at.is_some_and(|at| at > self.now) {
            self.discovery.again = true;
            return;
        }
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
            (Owner::Bucket(key), Ok(Response::Updates(page))) => self.page(key, op, page),
            (Owner::Bucket(key), Err(failure)) => {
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
                // The server pushes every hint before it answers, so the round
                // has seen them all. Without one, nothing qualifies the
                // checkpoint and the round closes.
                if state.updates_found != Some(false) && !self.discovery.hinted {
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
                        let user = self.buckets.entry(BucketKey::User).or_default();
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
            Page::TooLong { head, date }
            | Page::Repair {
                through: head,
                date,
            } => {
                bucket.repair = Some(Cursor {
                    seq: head,
                    date: start.date.max(date),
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
                        if !same_effect(fetched, live) {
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
            }
        }
    }

    /// After a page (or an empty response) of the current pass.
    fn page_done(&mut self, key: BucketKey, final_page: bool, progressed: bool) {
        let behind_delay = self.config.behind_target_delay;
        let behind_retries = self.config.behind_target_retries;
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
                // Give up on this hint and the live copies past it; a later
                // hint or discovery brings them back.
                if let Some(end) = pass.end
                    && bucket.target <= end
                {
                    bucket.target = bucket.cursor.seq;
                }
                bucket.buffer.clear();
                bucket.gap_since = None;
                self.abandon_round_for(key);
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
                    self.last_sync_date = self.last_sync_date.max(date);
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
        let (page, repairing, through) = match bucket.work {
            Work::Applying {
                op: current,
                page,
                through,
            } if current == op => (page, false, Some(through)),
            Work::Repairing(current) if current == op => (None, true, None),
            _ => return,
        };
        bucket.work = Work::Idle;
        match result {
            StoreResult::Committed { cursor, probe } => {
                bucket.cursor = cursor;
                bucket.buffer.retain(|seq, _| *seq > cursor.seq);
                bucket.gap_since = bucket.has_gap().then_some(self.now);
                bucket.failures = 0;
                bucket.retry_at = None;
                bucket.write_retry_at = None;
                if repairing {
                    bucket.repair = None;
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
                }
            }
            // A cursor write that reports no cursor breaks the contract:
            // treat it as not written.
            StoreResult::Done => {
                self.bucket_failed(
                    key,
                    Problem::StoreFailed { permanent: false },
                    RequestFailure::Transient,
                );
            }
            StoreResult::Conflict { current } => {
                // Someone else moved the cursor: start over from it.
                bucket.cursor = current;
                bucket.buffer.retain(|seq, _| *seq > current.seq);
                bucket.pass = None;
                bucket.repair = None;
                bucket.latest_wanted += 1;
            }
            StoreResult::Failed { permanent } => {
                if permanent && repairing {
                    // No snapshot can be imported: stop until a hint returns.
                    return self.retire(key);
                }
                if permanent && let Some(through) = through {
                    // This content can never apply: rebuild the bucket through
                    // it from a snapshot instead.
                    bucket.repair = Some(through);
                    bucket.buffer.retain(|seq, _| *seq > through.seq);
                }
                self.bucket_failed(
                    key,
                    Problem::StoreFailed { permanent },
                    RequestFailure::Transient,
                );
                if !permanent && let Some(bucket) = self.buckets.get_mut(&key) {
                    // Live data waits out the store's trouble too.
                    bucket.write_retry_at = bucket.retry_at;
                }
            }
        }
    }

    /// Stops catching a bucket up: its demand, live copies and round target
    /// go. A later hint or discovery starts it again.
    fn retire(&mut self, key: BucketKey) {
        if let Some(bucket) = self.buckets.get_mut(&key) {
            bucket.pass = None;
            bucket.repair = None;
            bucket.buffer.clear();
            bucket.target = bucket.cursor.seq;
            bucket.latest_served = bucket.latest_wanted;
            bucket.gap_since = None;
            bucket.retry_at = None;
            bucket.write_retry_at = None;
            bucket.failures = 0;
        }
        // Without access the bucket's changes are not ours to wait for.
        self.discovery.targets.remove(&key);
        self.queue.push_back(Output::Event(Event::Problem {
            bucket: Some(key),
            problem: Problem::Retired,
        }));
    }

    /// A round whose target cannot be met must not wait forever: it closes
    /// without a checkpoint and runs again later.
    fn abandon_round_for(&mut self, key: BucketKey) {
        if self.discovery.open() && self.discovery.targets.contains_key(&key) {
            self.discovery.phase = DiscoveryPhase::Idle;
            self.discovery.targets.clear();
            self.discovery.again = true;
            self.discovery.failures += 1;
            let delay = self.retry_delay(self.discovery.failures, RequestFailure::Transient);
            self.discovery.retry_at = Some(self.now.saturating_add(delay));
        }
    }

    fn bucket_failed(&mut self, key: BucketKey, problem: Problem, failure: RequestFailure) {
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return;
        };
        bucket.failures += 1;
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
                doubled.min(self.config.retry_max)
            }
        };
        // ±20% so many clients do not retry in step.
        let mut bytes = [0; 4];
        self.rng.fill(&mut bytes);
        let unit = f64::from(u32::from_le_bytes(bytes)) / f64::from(u32::MAX);
        base.mul_f64(0.8 + 0.4 * unit)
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

        // The user bucket goes first; the rest share capacity in turn.
        let mut order: Vec<BucketKey> = self.buckets.keys().copied().collect();
        if let Some(start) = self.rotation
            && let Some(index) = order.iter().position(|key| *key > start)
        {
            order.rotate_left(index);
        }
        if let Some(index) = order.iter().position(|key| *key == BucketKey::User) {
            let user = order.remove(index);
            order.insert(0, user);
        }
        for key in order {
            if self.step(key) && key != BucketKey::User {
                self.rotation = Some(key);
            }
        }

        self.settle_discovery();
    }

    /// Issues the bucket's next piece of work, if any. Returns whether it
    /// issued something that used capacity.
    fn step(&mut self, key: BucketKey) -> bool {
        let now = self.now;
        let grace = self.config.gap_grace;
        let page_limit = self.config.page_limit;
        let capacity_free = self.in_flight() < self.config.max_concurrent_fetches.max(1);
        let online = self.online;
        let Some(bucket) = self.buckets.get_mut(&key) else {
            return false;
        };
        if !matches!(bucket.work, Work::Idle) {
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

        if let Some(target) = bucket.repair {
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
        let op = self.op(Owner::Bucket(key));
        if let Some(bucket) = self.buckets.get_mut(&key) {
            bucket.work = Work::Fetching(op);
        }
        self.queue.push_back(Output::Request(
            op,
            Request::GetUpdates(proto::GetUpdatesInput {
                bucket: Some(key.to_proto()),
                start_seq: start,
                total_limit: 10_000,
                seq_end: end.unwrap_or_default(),
                limit: page_limit,
            }),
        ));
        true
    }

    fn in_flight(&self) -> usize {
        self.buckets
            .values()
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
        let date = candidate.saturating_sub(self.config.checkpoint_safety_gap_seconds);
        if date <= self.last_sync_date {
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
        for bucket in self.buckets.values() {
            if !matches!(bucket.work, Work::Idle) {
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
        let catching_up = !matches!(self.discovery.phase, DiscoveryPhase::Idle)
            || self.discovery.again
            || self.buckets.values().any(Bucket::busy);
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

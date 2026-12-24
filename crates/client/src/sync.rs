//! Inline update sync for the stateful client.
//!
//! The decisions live in [`inline_core::sync::Sync`], a pure state machine.
//! This module is its async driver: it answers the engine's requests through
//! the realtime session, commits its writes through the client store and the
//! update reducer, and returns the events those writes produce.
//!
//! Every write the engine asks for is committed with its cursor fence checked
//! first: a bucket write names the cursor the bucket must still have. The
//! reducer runs under a write-ahead journal so a crash between applying
//! updates and moving the cursor replays the batch on the next start.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};

use futures_util::future::BoxFuture;
use inline_core::sync::{
    self as core, BucketKey, ChatPeer, Cursor, Input, OpId, Output, Request, RequestFailure,
    Response, Restored, StoreOp, StoreResult,
};
use inline_sdk::proto;
use inline_session::{Instant, OsRng};
use prost::Message as _;
use tokio::sync::{Mutex, Notify};
use tokio::task::JoinSet;

use crate::{
    BackendError, BackendResult, ClientErrorCategory, ClientEvent, ClientEventDelivery,
    ClientStore, InlineId, PendingSyncBatch, StoreError, SyncBucketKey, SyncBucketPeer,
    SyncBucketState, SyncState,
};

/// Runtime policy for Inline update discovery and bucket catch-up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SyncConfig {
    /// Safety window subtracted from the discovery checkpoint.
    pub last_sync_safety_gap_seconds: i64,
    /// Maximum number of bucket fetches and repairs in flight.
    pub max_concurrent_bucket_fetches: usize,
    /// Legacy compatibility field; discovery uses the durable cursor directly.
    pub initial_lookback_seconds: i64,
    /// Legacy compatibility field; discovery no longer reseeds by age.
    pub stale_state_max_age_seconds: i64,
    /// Legacy compatibility field; the server bounds catch-up slices.
    pub max_total_updates: i32,
    /// Maximum updates requested in one response page.
    pub page_limit: i32,
    /// Legacy compatibility field; cold buckets use the same server policy.
    pub cold_start_total_limit: i32,
    /// Retries when a final page is still behind a realtime hint.
    pub inconsistent_empty_retry_attempts: u32,
    /// Delay between those retries.
    pub inconsistent_empty_retry_delay_ms: u64,
    /// How long a gap in live updates waits for late arrivals before the
    /// bucket is fetched.
    pub live_gap_grace_ms: u64,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            last_sync_safety_gap_seconds: 15,
            max_concurrent_bucket_fetches: 4,
            initial_lookback_seconds: 0,
            stale_state_max_age_seconds: i64::MAX,
            max_total_updates: 10_000,
            page_limit: 100,
            cold_start_total_limit: 10_000,
            inconsistent_empty_retry_attempts: 3,
            inconsistent_empty_retry_delay_ms: 250,
            live_gap_grace_ms: 300,
        }
    }
}

impl SyncConfig {
    fn engine(&self) -> core::SyncConfig {
        core::SyncConfig {
            page_limit: self.page_limit.max(1),
            max_concurrent_fetches: self.max_concurrent_bucket_fetches.max(1),
            checkpoint_safety_gap_seconds: self.last_sync_safety_gap_seconds,
            gap_grace: Duration::from_millis(self.live_gap_grace_ms),
            behind_target_retries: self.inconsistent_empty_retry_attempts,
            behind_target_delay: Duration::from_millis(self.inconsistent_empty_retry_delay_ms),
            ..core::SyncConfig::default()
        }
    }
}

/// Rolls back an open sync step if its future is dropped before it commits.
struct AbandonOnDrop(Option<Arc<dyn ClientStore>>);

impl AbandonOnDrop {
    fn disarm(mut self) {
        self.0 = None;
    }
}

impl Drop for AbandonOnDrop {
    fn drop(&mut self) {
        if let Some(store) = self.0.take() {
            store.abandon_sync_batch();
        }
    }
}

pub(crate) trait SyncHost: Clone + Send + Sync + 'static {
    /// Pins the source account while committing local snapshots/cursors.
    /// Hosts without account switching need no lease.
    fn local_write_lease(&self) -> BoxFuture<'static, BackendResult<Box<dyn Send>>> {
        Box::pin(async { Ok(Box::new(()) as Box<dyn Send>) })
    }

    /// Calls `getUpdatesState` and returns, with its result, the live updates
    /// the server pushed before answering (its discovery hints).
    fn get_updates_state(
        &self,
        date: Option<i64>,
    ) -> BoxFuture<'static, BackendResult<(proto::GetUpdatesStateResult, Vec<proto::Update>)>>;

    fn get_updates(
        &self,
        input: proto::GetUpdatesInput,
    ) -> BoxFuture<'static, BackendResult<proto::GetUpdatesResult>>;

    fn apply_sync_batch(
        &self,
        updates: Vec<proto::Update>,
        sidecars: Option<proto::UpdateSidecars>,
    ) -> BoxFuture<'static, BackendResult<Vec<ClientEvent>>>;

    /// Rebuilds authoritative current state for a bucket before a cold cursor
    /// can be advanced past history that is no longer available.
    fn repair_bucket(
        &self,
        key: SyncBucketKey,
        target_seq: i64,
    ) -> BoxFuture<'static, BackendResult<SyncBucketRepair>>;
}

#[derive(Debug)]
pub(crate) struct SyncBucketRepair {
    pub(crate) events: Vec<ClientEvent>,
    /// A separately captured cursor that precedes the replacement snapshot.
    /// When present, the engine commits it and probes once from that point.
    pub(crate) checkpoint: Option<SyncBucketState>,
}

/// The engine and what it needs between calls.
struct Engine {
    sync: core::Sync,
    origin: tokio::time::Instant,
    connected: bool,
    /// The account epoch it was built for.
    epoch: u64,
    /// When each sync problem was last logged as a warning, so an outage
    /// that repeats the same problems every few seconds warns once a minute.
    warned: HashMap<String, tokio::time::Instant>,
}

impl Engine {
    fn now(&self) -> Instant {
        Instant::from_millis(self.origin.elapsed().as_millis() as u64)
    }

    fn input(&mut self, input: Input) {
        let now = self.now();
        self.sync.handle_input(now, input);
    }
}

type RequestOutcome = (
    OpId,
    Result<Response, RequestFailure>,
    Vec<proto::Update>,
    Option<BackendError>,
);

/// Async driver for the sync engine. One operation runs at a time.
pub(crate) struct SyncManager {
    store: Arc<dyn ClientStore>,
    config: SyncConfig,
    engine: Mutex<Option<Engine>>,
    /// Bumped by [`Self::clear_account_state`]. A run for an older epoch
    /// stops at its next step; clearing never waits for it, so an account
    /// switch or logout holding the account write lock cannot deadlock with a
    /// run waiting for a write lease.
    epoch: AtomicU64,
    /// The engine's next deadline, readable without waiting for a run.
    deadline: std::sync::Mutex<Option<tokio::time::Instant>>,
    /// Woken whenever the deadline changes, so a parked event loop re-reads it.
    deadline_changed: Notify,
    catching_up: AtomicBool,
    /// Sequenced updates the host already applied from a mutation's result
    /// (its own sent message). The engine still sees them, so the cursor
    /// moves without waiting for a gap fetch, but the store does not apply
    /// them again, so they are never announced twice.
    applied_echoes: std::sync::Mutex<HashSet<(BucketKey, i64)>>,
}

/// More marks than any burst of sends needs; past it the oldest are dropped,
/// which at worst re-announces a message.
const APPLIED_ECHO_LIMIT: usize = 4_096;

impl std::fmt::Debug for SyncManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SyncManager")
            .field("config", &self.config)
            .finish_non_exhaustive()
    }
}

impl SyncManager {
    pub(crate) fn new(store: Arc<dyn ClientStore>, config: SyncConfig) -> Self {
        Self {
            store,
            config,
            engine: Mutex::new(None),
            epoch: AtomicU64::new(0),
            deadline: std::sync::Mutex::new(None),
            deadline_changed: Notify::new(),
            catching_up: AtomicBool::new(false),
            applied_echoes: std::sync::Mutex::new(HashSet::new()),
        }
    }

    /// Marks the sequenced updates in a mutation result the host has already
    /// applied and returns them, to be fed to the engine as live updates.
    pub(crate) fn note_applied_updates(&self, updates: &[proto::Update]) -> Vec<proto::Update> {
        let mut echoes = self.applied_echoes.lock().expect("applied echoes lock");
        if echoes.len() >= APPLIED_ECHO_LIMIT {
            echoes.clear();
        }
        updates
            .iter()
            .filter_map(|update| {
                let seq = i64::from(update.seq.unwrap_or_default());
                let bucket = core::bucket_of(update)?;
                (seq > 0).then(|| {
                    echoes.insert((bucket, seq));
                    update.clone()
                })
            })
            .collect()
    }

    /// Forgets the engine; the next call rebuilds it from the store. Never
    /// waits for a running sync: that run stops at its next step.
    pub(crate) async fn clear_account_state(&self) {
        self.epoch.fetch_add(1, Ordering::AcqRel);
        self.set_deadline(None);
        self.catching_up.store(false, Ordering::Release);
        self.applied_echoes
            .lock()
            .expect("applied echoes lock")
            .clear();
        if let Ok(mut slot) = self.engine.try_lock() {
            *slot = None;
        }
    }

    /// Whether the last run left buckets behind (failed requests waiting to
    /// retry, discovery not settled).
    pub(crate) fn is_catching_up(&self) -> bool {
        self.catching_up.load(Ordering::Acquire)
    }

    /// Resolves when the deadline changes.
    pub(crate) async fn deadline_changed(&self) {
        self.deadline_changed.notified().await;
    }

    /// When the engine next needs [`Self::on_timeout`].
    pub(crate) fn deadline(&self) -> Option<tokio::time::Instant> {
        *self.deadline.lock().expect("sync deadline poisoned")
    }

    /// Looks for missed updates after a (re)connection: a fresh discovery
    /// round, with whatever the old link had in flight asked again.
    pub(crate) async fn discover<H: SyncHost>(
        &self,
        host: &H,
    ) -> BackendResult<Vec<ClientEventDelivery>> {
        self.operate(host, |engine| {
            if engine.connected {
                vec![Input::Disconnected, Input::Connected]
            } else {
                engine.connected = true;
                vec![Input::Connected]
            }
        })
        .await
    }

    /// Starts the user bucket at the server's current position instead of
    /// replaying its history, then catches up from there.
    pub(crate) async fn seed_current<H: SyncHost>(
        &self,
        host: &H,
    ) -> BackendResult<Vec<ClientEventDelivery>> {
        self.operate(host, |engine| {
            if engine.connected {
                // Seeding only means something before the first catch-up.
                vec![Input::Discover]
            } else {
                engine.connected = true;
                vec![Input::SeedCurrent, Input::Connected]
            }
        })
        .await
    }

    /// Hands pushed updates to the engine.
    pub(crate) async fn process_realtime<H: SyncHost>(
        &self,
        host: &H,
        updates: Vec<proto::Update>,
    ) -> BackendResult<Vec<ClientEventDelivery>> {
        self.operate(host, |engine| {
            let mut inputs = Vec::new();
            if !engine.connected {
                engine.connected = true;
                inputs.push(Input::Connected);
            }
            inputs.push(Input::Live(updates));
            inputs
        })
        .await
    }

    /// Runs whatever the engine's deadline was waiting for.
    pub(crate) async fn on_timeout<H: SyncHost>(
        &self,
        host: &H,
    ) -> BackendResult<Vec<ClientEventDelivery>> {
        self.operate(host, |_| vec![Input::Timeout]).await
    }

    async fn operate<H: SyncHost>(
        &self,
        host: &H,
        inputs: impl FnOnce(&mut Engine) -> Vec<Input>,
    ) -> BackendResult<Vec<ClientEventDelivery>> {
        let mut slot = self.engine.lock().await;
        let epoch = self.epoch.load(Ordering::Acquire);
        if slot.as_ref().is_some_and(|engine| engine.epoch != epoch) {
            *slot = None;
        }
        let mut deliveries = Vec::new();
        if slot.is_none() {
            let (recovered, discarded) = self.recover_pending_batches(host).await?;
            deliveries.extend(recovered);
            let mut engine = self.build_engine(epoch).await?;
            // A journal that could not be replayed is fetched again.
            for (key, through) in discarded {
                engine.input(Input::CatchUp {
                    bucket: bucket_key(key),
                    through,
                });
            }
            *slot = Some(engine);
        }
        // Out of its slot while it runs. A run that is dropped or fails can
        // leave a store step unanswered, and that chat would then wait for it
        // forever: the next call rebuilds the engine from the store instead.
        let Some(mut engine) = slot.take() else {
            unreachable!("engine was just built");
        };
        for input in inputs(&mut engine) {
            engine.input(input);
        }
        let outcome = self.run(host, &mut engine, &mut deliveries).await;
        self.catching_up
            .store(engine.sync.is_catching_up(), Ordering::Release);
        if outcome.is_ok() {
            *slot = Some(engine);
        }
        match outcome {
            Ok(false) => Ok(deliveries),
            // Discovery could not reach the server: report it like a broken
            // link so the owner reconnects with its own backoff. The engine
            // keeps its state and retries too.
            Ok(true) => Err(BackendError::new(
                ClientErrorCategory::Network,
                "update discovery failed",
            )),
            Err(error) => {
                self.set_deadline(None);
                self.catching_up.store(false, Ordering::Release);
                Err(error)
            }
        }
    }

    fn check_epoch(&self, engine: &Engine) -> BackendResult<()> {
        if engine.epoch == self.epoch.load(Ordering::Acquire) {
            Ok(())
        } else {
            Err(BackendError::new(
                ClientErrorCategory::AuthRequired,
                "account changed during sync",
            ))
        }
    }

    async fn build_engine(&self, epoch: u64) -> BackendResult<Engine> {
        let state = self.store.sync_state().await.map_err(store_error)?;
        let cursors = self
            .store
            .sync_bucket_states()
            .await
            .map_err(store_error)?
            .into_iter()
            .map(|(key, state)| (bucket_key(key), cursor(state)))
            .collect();
        Ok(Engine {
            sync: core::Sync::new(
                self.config.engine(),
                Restored {
                    last_sync_date: state.last_sync_date,
                    cursors,
                },
                Instant::ZERO,
                Box::new(OsRng),
            ),
            origin: tokio::time::Instant::now(),
            connected: false,
            epoch,
            warned: HashMap::new(),
        })
    }

    /// Drains the engine, answering requests concurrently and committing
    /// writes in order, until nothing is in flight. Returns whether a
    /// discovery request failed.
    async fn run<H: SyncHost>(
        &self,
        host: &H,
        engine: &mut Engine,
        deliveries: &mut Vec<ClientEventDelivery>,
    ) -> BackendResult<bool> {
        // Tasks, not futures polled here: a request reads the session from the
        // store, whose write gate is fair. One left unpolled in the gate's
        // queue while this loop waits for the same gate would block both.
        let mut in_flight = JoinSet::<RequestOutcome>::new();
        let mut discovery_failed = false;
        loop {
            loop {
                self.check_epoch(engine)?;
                match engine.sync.poll_output() {
                    Output::Request(op, request) => {
                        in_flight.spawn(execute_request(host.clone(), op, request));
                    }
                    Output::Store(op, write) => {
                        let result = self.execute_store(host, write, deliveries).await?;
                        self.check_epoch(engine)?;
                        engine.input(Input::Stored(op, result));
                    }
                    Output::Event(event) => {
                        if matches!(
                            event,
                            core::Event::Problem {
                                bucket: None,
                                problem: core::Problem::RequestFailed,
                            }
                        ) {
                            discovery_failed = true;
                        }
                        log_event(&event, &mut engine.warned);
                    }
                    Output::Timeout(deadline) => {
                        self.set_deadline(
                            deadline
                                .map(|at| engine.origin + Duration::from_millis(at.as_millis())),
                        );
                        break;
                    }
                }
            }
            let Some(finished) = in_flight.join_next().await else {
                return Ok(discovery_failed);
            };
            let (op, result, preceding, fatal) = finished.map_err(|error| {
                BackendError::new(
                    ClientErrorCategory::Internal,
                    format!("sync request task failed: {error}"),
                )
            })?;
            if let Some(error) = fatal {
                return Err(error);
            }
            self.check_epoch(engine)?;
            // The server pushes its hints before it answers a state request.
            if !preceding.is_empty() {
                engine.input(Input::Live(preceding));
            }
            engine.input(Input::Response(op, result));
        }
    }

    async fn execute_store<H: SyncHost>(
        &self,
        host: &H,
        write: StoreOp,
        deliveries: &mut Vec<ClientEventDelivery>,
    ) -> BackendResult<StoreResult> {
        match write {
            StoreOp::Apply {
                bucket,
                expected,
                through,
                updates,
                sidecars,
                ..
            } => {
                let key = sync_bucket_key(bucket);
                let _write = host.local_write_lease().await?;
                if let Some(conflict) = self.check_cursor(key, expected).await? {
                    return Ok(conflict);
                }
                if validate_journal_updates(&updates).is_err() {
                    return Ok(StoreResult::Failed { permanent: true });
                }
                let (echoes, updates): (Vec<_>, Vec<_>) = {
                    let marked = self.applied_echoes.lock().expect("applied echoes lock");
                    updates.into_iter().partition(|update| {
                        let seq = i64::from(update.seq.unwrap_or_default());
                        core::bucket_of(update) == Some(bucket) && marked.contains(&(bucket, seq))
                    })
                };
                let payload =
                    encode_pending_payload(&redact_form_text(&updates), sidecars.as_ref())?;
                let committed = sync_state(through);
                self.store
                    .save_pending_sync_batch(PendingSyncBatch {
                        key,
                        committed_state: committed,
                        payload,
                    })
                    .await
                    .map_err(store_error)?;
                // The step's writes, cursor and events commit together; if this
                // future is dropped before the commit, the step rolls back.
                let open_step = AbandonOnDrop(Some(self.store.clone()));
                let applied = crate::store::IN_SYNC_BATCH
                    .scope((), host.apply_sync_batch(updates, sidecars))
                    .await;
                match applied {
                    Ok(events) => {
                        let committed = self
                            .store
                            .commit_pending_sync_batch_with_events(key, committed, events)
                            .await;
                        open_step.disarm();
                        deliveries.extend(committed.map_err(store_error)?);
                        let mut marked = self.applied_echoes.lock().expect("applied echoes lock");
                        for echo in &echoes {
                            marked.remove(&(bucket, i64::from(echo.seq.unwrap_or_default())));
                        }
                        Ok(StoreResult::Committed {
                            cursor: through,
                            probe: false,
                        })
                    }
                    Err(error) => {
                        open_step.disarm();
                        // The engine refetches from the unchanged cursor.
                        self.store
                            .discard_pending_sync_batch(key)
                            .await
                            .map_err(store_error)?;
                        write_failure(error)
                    }
                }
            }
            StoreOp::ApplyDirect { updates } => {
                let _write = host.local_write_lease().await?;
                match host.apply_sync_batch(updates, None).await {
                    Ok(events) => {
                        deliveries.extend(
                            self.store
                                .append_client_events(events)
                                .await
                                .map_err(store_error)?,
                        );
                        Ok(StoreResult::Done)
                    }
                    Err(error) => write_failure(error),
                }
            }
            StoreOp::Repair {
                bucket,
                expected,
                target,
            } => {
                let key = sync_bucket_key(bucket);
                if let Some(conflict) = self.check_cursor(key, expected).await? {
                    return Ok(conflict);
                }
                let repair = match host.repair_bucket(key, target.seq).await {
                    Ok(repair) => repair,
                    Err(error) => return write_failure(error),
                };
                let _write = host.local_write_lease().await?;
                let probe = repair.checkpoint.is_some();
                let state = repair.checkpoint.unwrap_or(sync_state(target));
                if state.seq < target.seq {
                    log::warn!("bucket repair checkpoint did not cover its target");
                    return Ok(StoreResult::Failed { permanent: false });
                }
                deliveries.extend(
                    self.store
                        .commit_pending_sync_batch_with_events(key, state, repair.events)
                        .await
                        .map_err(store_error)?,
                );
                Ok(StoreResult::Committed {
                    cursor: cursor(state),
                    probe,
                })
            }
            StoreOp::Seed {
                bucket,
                expected,
                cursor: seeded,
            } => {
                let key = sync_bucket_key(bucket);
                let _write = host.local_write_lease().await?;
                if let Some(conflict) = self.check_cursor(key, expected).await? {
                    return Ok(conflict);
                }
                self.store
                    .save_sync_bucket_state(key, sync_state(seeded))
                    .await
                    .map_err(store_error)?;
                Ok(StoreResult::Committed {
                    cursor: seeded,
                    probe: false,
                })
            }
            StoreOp::SaveCheckpoint { date } => {
                let _write = host.local_write_lease().await?;
                let current = self.store.sync_state().await.map_err(store_error)?;
                if date > current.last_sync_date {
                    self.store
                        .save_sync_state(SyncState {
                            last_sync_date: date,
                        })
                        .await
                        .map_err(store_error)?;
                }
                Ok(StoreResult::Done)
            }
        }
    }

    /// The fence: a bucket write applies only over the cursor it expects.
    async fn check_cursor(
        &self,
        key: SyncBucketKey,
        expected: Cursor,
    ) -> BackendResult<Option<StoreResult>> {
        let current = self
            .store
            .sync_bucket_state(key)
            .await
            .map_err(store_error)?;
        Ok(
            (current.seq != expected.seq).then_some(StoreResult::Conflict {
                current: cursor(current),
            }),
        )
    }

    /// Replays write-ahead batches a crash left behind, before the engine
    /// loads its cursors.
    async fn recover_pending_batches<H: SyncHost>(
        &self,
        host: &H,
    ) -> BackendResult<(Vec<ClientEventDelivery>, Vec<(SyncBucketKey, i64)>)> {
        let batches = self
            .store
            .pending_sync_batches()
            .await
            .map_err(store_error)?;
        let mut deliveries = Vec::new();
        let mut discarded = Vec::new();
        for batch in batches {
            let _write = host.local_write_lease().await?;
            let decoded = decode_pending_payload(&batch.payload).and_then(|(updates, sidecars)| {
                validate_journal_updates(&updates)?;
                Ok((updates, sidecars))
            });
            let applied = match decoded {
                Ok((updates, sidecars)) => host.apply_sync_batch(updates, sidecars).await,
                Err(error) => Err(error),
            };
            match applied {
                Ok(events) => deliveries.extend(
                    self.store
                        .commit_pending_sync_batch_with_events(
                            batch.key,
                            batch.committed_state,
                            events,
                        )
                        .await
                        .map_err(store_error)?,
                ),
                // The cursor did not move: the engine fetches the batch again.
                Err(error) if is_permanent(&error) => {
                    log::warn!("discarding an Inline sync journal that cannot be replayed");
                    self.store
                        .discard_pending_sync_batch(batch.key)
                        .await
                        .map_err(store_error)?;
                    discarded.push((batch.key, batch.committed_state.seq));
                }
                Err(error) => return Err(error),
            }
        }
        Ok((deliveries, discarded))
    }

    fn set_deadline(&self, deadline: Option<tokio::time::Instant>) {
        let mut current = self.deadline.lock().expect("sync deadline poisoned");
        if *current != deadline {
            *current = deadline;
            self.deadline_changed.notify_one();
        }
    }
}

async fn execute_request<H: SyncHost>(host: H, op: OpId, request: Request) -> RequestOutcome {
    match request {
        Request::GetUpdatesState(input) => match host.get_updates_state(input.date).await {
            Ok((state, preceding)) => (op, Ok(Response::UpdatesState(state)), preceding, None),
            Err(error) => request_failure(op, error),
        },
        Request::GetUpdates(input) => match host.get_updates(input).await {
            Ok(page) => (op, Ok(Response::Updates(page)), Vec::new(), None),
            Err(error) => request_failure(op, error),
        },
    }
}

fn request_failure(op: OpId, error: BackendError) -> RequestOutcome {
    use ClientErrorCategory as C;
    let failure = match error.category {
        // The account itself is gone: stop and let the owner react.
        C::AuthRequired | C::AuthExpired | C::ReloginRequired => {
            return (op, Err(RequestFailure::Transient), Vec::new(), Some(error));
        }
        C::RateLimited => RequestFailure::RateLimited {
            retry_after: error.retry_after_seconds.map(Duration::from_secs),
        },
        C::NotFound | C::PermissionDenied => RequestFailure::Rejected,
        _ => RequestFailure::Transient,
    };
    log::debug!("Inline sync request failed: {}", error.message);
    (op, Err(failure), Vec::new(), None)
}

/// Store and reducer errors: an account change aborts the run, content the
/// reducer can never apply is permanent, anything else is retried.
fn write_failure(error: BackendError) -> BackendResult<StoreResult> {
    use ClientErrorCategory as C;
    match error.category {
        C::AuthRequired | C::AuthExpired | C::ReloginRequired => Err(error),
        _ => {
            log::warn!("Inline sync write failed: {}", error.message);
            Ok(StoreResult::Failed {
                permanent: is_permanent(&error)
                    || matches!(error.category, C::NotFound | C::PermissionDenied),
            })
        }
    }
}

fn is_permanent(error: &BackendError) -> bool {
    matches!(
        error.category,
        ClientErrorCategory::ProtocolMismatch | ClientErrorCategory::Unsupported
    )
}

/// A problem that repeats within this long is logged at debug level.
const PROBLEM_WARN_EVERY: Duration = Duration::from_secs(60);

fn log_event(event: &core::Event, warned: &mut HashMap<String, tokio::time::Instant>) {
    match event {
        core::Event::Problem { bucket, problem } => {
            let text = format!("Inline sync problem bucket={bucket:?}: {problem:?}");
            let now = tokio::time::Instant::now();
            if warned
                .get(&text)
                .is_some_and(|at| now.duration_since(*at) < PROBLEM_WARN_EVERY)
            {
                log::debug!("{text}");
            } else {
                log::warn!("{text}");
                if warned.len() >= 32 {
                    warned.clear();
                }
                warned.insert(text, now);
            }
        }
        core::Event::Status { catching_up } => {
            log::debug!("Inline sync catching_up={catching_up}");
        }
    }
}

fn store_error(error: StoreError) -> BackendError {
    BackendError::new(error.category, error.message)
}

fn cursor(state: SyncBucketState) -> Cursor {
    Cursor {
        seq: state.seq,
        date: state.date,
    }
}

fn sync_state(cursor: Cursor) -> SyncBucketState {
    SyncBucketState {
        seq: cursor.seq,
        date: cursor.date,
    }
}

fn bucket_key(key: SyncBucketKey) -> BucketKey {
    match key {
        SyncBucketKey::User => BucketKey::User,
        SyncBucketKey::Space { space_id } => BucketKey::Space(space_id.get()),
        SyncBucketKey::Chat {
            peer: SyncBucketPeer::User { user_id },
        } => BucketKey::Chat(ChatPeer::User(user_id.get())),
        SyncBucketKey::Chat {
            peer: SyncBucketPeer::Chat { chat_id },
        } => BucketKey::Chat(ChatPeer::Chat(chat_id.get())),
    }
}

fn sync_bucket_key(key: BucketKey) -> SyncBucketKey {
    match key {
        BucketKey::User => SyncBucketKey::User,
        BucketKey::Space(space_id) => SyncBucketKey::Space {
            space_id: InlineId::new(space_id),
        },
        BucketKey::Chat(ChatPeer::User(user_id)) => SyncBucketKey::Chat {
            peer: SyncBucketPeer::User {
                user_id: InlineId::new(user_id),
            },
        },
        BucketKey::Chat(ChatPeer::Chat(chat_id)) => SyncBucketKey::Chat {
            peer: SyncBucketPeer::Chat {
                chat_id: InlineId::new(chat_id),
            },
        },
    }
}

fn update_seq(update: &proto::Update) -> i64 {
    i64::from(update.seq.unwrap_or_default())
}

/// The crash-replay copy of a batch never stores form text: a text answer may
/// be a secret, and the live submission is the only copy that carries it. A
/// replay delivers the field as redacted, so the bot asks again.
fn redact_form_text(updates: &[proto::Update]) -> std::borrow::Cow<'_, [proto::Update]> {
    use proto::message_form_value::Value;
    let has_text = |update: &proto::Update| {
        matches!(
            &update.update,
            Some(proto::update::Update::MessageActionInvoked(invoked))
                if invoked.form.as_ref().is_some_and(|form| form
                    .values
                    .iter()
                    .any(|value| matches!(value.value, Some(Value::Text(_)))))
        )
    };
    if !updates.iter().any(has_text) {
        return std::borrow::Cow::Borrowed(updates);
    }
    std::borrow::Cow::Owned(
        updates
            .iter()
            .cloned()
            .map(|mut update| {
                if let Some(proto::update::Update::MessageActionInvoked(invoked)) =
                    &mut update.update
                    && let Some(form) = &mut invoked.form
                {
                    for value in &mut form.values {
                        if matches!(value.value, Some(Value::Text(_))) {
                            value.value = None;
                            value.redacted = true;
                        }
                    }
                }
                update
            })
            .collect(),
    )
}

fn validate_journal_updates(updates: &[proto::Update]) -> BackendResult<()> {
    for update in updates {
        if update_seq(update) <= 0 {
            return Err(BackendError::new(
                ClientErrorCategory::ProtocolMismatch,
                "lossless sync journal contained an unsequenced update",
            ));
        }
        match update.update.as_ref() {
            Some(proto::update::Update::ChatHasNewUpdates(_))
            | Some(proto::update::Update::SpaceHasNewUpdates(_))
            | Some(proto::update::Update::UserHasNewUpdates(_)) => {
                return Err(BackendError::new(
                    ClientErrorCategory::ProtocolMismatch,
                    "lossless sync journal contained a realtime hint",
                ));
            }
            Some(_) => {}
            None => {
                return Err(BackendError::new(
                    ClientErrorCategory::ProtocolMismatch,
                    "lossless sync journal contained an unknown or missing update payload",
                ));
            }
        }
    }
    Ok(())
}
const PENDING_SYNC_PAYLOAD_MAGIC: &[u8; 4] = b"ISB1";
const MAX_PENDING_SYNC_ITEMS: usize = 100_000;
const MAX_PENDING_SYNC_ITEM_BYTES: usize = 64 * 1024 * 1024;

fn encode_pending_payload(
    updates: &[proto::Update],
    sidecars: Option<&proto::UpdateSidecars>,
) -> BackendResult<Vec<u8>> {
    if updates.len() > MAX_PENDING_SYNC_ITEMS {
        return Err(BackendError::new(
            ClientErrorCategory::Internal,
            "sync batch is too large to journal",
        ));
    }
    let mut payload = Vec::new();
    payload.extend_from_slice(PENDING_SYNC_PAYLOAD_MAGIC);
    append_u32(&mut payload, updates.len())?;
    for update in updates {
        let encoded = update.encode_to_vec();
        append_bytes(&mut payload, &encoded)?;
    }
    match sidecars {
        Some(sidecars) => {
            payload.push(1);
            append_bytes(&mut payload, &sidecars.encode_to_vec())?;
        }
        None => payload.push(0),
    }
    Ok(payload)
}

fn decode_pending_payload(
    payload: &[u8],
) -> BackendResult<(Vec<proto::Update>, Option<proto::UpdateSidecars>)> {
    if !payload.starts_with(PENDING_SYNC_PAYLOAD_MAGIC) {
        return Err(invalid_pending_payload("unsupported journal version"));
    }
    let mut offset = PENDING_SYNC_PAYLOAD_MAGIC.len();
    let count = read_u32(payload, &mut offset)?;
    if count > MAX_PENDING_SYNC_ITEMS {
        return Err(invalid_pending_payload("update count exceeds safety limit"));
    }
    let mut updates = Vec::with_capacity(count);
    for _ in 0..count {
        let bytes = read_bytes(payload, &mut offset)?;
        updates.push(
            proto::Update::decode(bytes)
                .map_err(|_| invalid_pending_payload("update protobuf is invalid"))?,
        );
    }
    let sidecars = match payload.get(offset).copied() {
        Some(0) => {
            offset += 1;
            None
        }
        Some(1) => {
            offset += 1;
            let bytes = read_bytes(payload, &mut offset)?;
            Some(
                proto::UpdateSidecars::decode(bytes)
                    .map_err(|_| invalid_pending_payload("sidecars protobuf is invalid"))?,
            )
        }
        _ => return Err(invalid_pending_payload("sidecars flag is invalid")),
    };
    if offset != payload.len() {
        return Err(invalid_pending_payload("journal has trailing bytes"));
    }
    Ok((updates, sidecars))
}

fn append_u32(payload: &mut Vec<u8>, value: usize) -> BackendResult<()> {
    let value = u32::try_from(value).map_err(|_| {
        BackendError::new(
            ClientErrorCategory::Internal,
            "sync journal length exceeds u32",
        )
    })?;
    payload.extend_from_slice(&value.to_le_bytes());
    Ok(())
}

fn append_bytes(payload: &mut Vec<u8>, bytes: &[u8]) -> BackendResult<()> {
    if bytes.len() > MAX_PENDING_SYNC_ITEM_BYTES {
        return Err(BackendError::new(
            ClientErrorCategory::Internal,
            "sync journal item exceeds safety limit",
        ));
    }
    append_u32(payload, bytes.len())?;
    payload.extend_from_slice(bytes);
    Ok(())
}

fn read_u32(payload: &[u8], offset: &mut usize) -> BackendResult<usize> {
    let end = offset.saturating_add(4);
    let bytes = payload
        .get(*offset..end)
        .ok_or_else(|| invalid_pending_payload("journal is truncated"))?;
    *offset = end;
    Ok(u32::from_le_bytes(
        bytes
            .try_into()
            .map_err(|_| invalid_pending_payload("length is invalid"))?,
    ) as usize)
}

fn read_bytes<'a>(payload: &'a [u8], offset: &mut usize) -> BackendResult<&'a [u8]> {
    let length = read_u32(payload, offset)?;
    if length > MAX_PENDING_SYNC_ITEM_BYTES {
        return Err(invalid_pending_payload("journal item exceeds safety limit"));
    }
    let end = offset.saturating_add(length);
    let bytes = payload
        .get(*offset..end)
        .ok_or_else(|| invalid_pending_payload("journal item is truncated"))?;
    *offset = end;
    Ok(bytes)
}

fn invalid_pending_payload(message: &'static str) -> BackendError {
    BackendError::new(
        ClientErrorCategory::ProtocolMismatch,
        format!("invalid pending sync journal: {message}"),
    )
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    };

    use inline_core::testing::{BucketServer, EPOCH, hint_for};

    use super::*;
    use crate::InMemoryStore;

    const CHAT: BucketKey = BucketKey::Chat(ChatPeer::Chat(10));
    const OTHER_CHAT: BucketKey = BucketKey::Chat(ChatPeer::Chat(11));

    /// A host whose network is the in-process bucket server and whose reducer
    /// records what it applied.
    #[derive(Clone)]
    struct FakeHost {
        server: Arc<std::sync::Mutex<BucketServer>>,
        applied: Arc<std::sync::Mutex<Vec<i64>>>,
        repairs: Arc<std::sync::Mutex<Vec<(SyncBucketKey, i64)>>>,
        fail_apply: Arc<AtomicBool>,
        fail_apply_permanently: Arc<AtomicBool>,
        revoked: Arc<AtomicBool>,
        fail_state: Arc<AtomicBool>,
        fetches: Arc<AtomicUsize>,
        /// Cleared from inside a fetch, as a logout or a revoked token would.
        clear_during_fetch: Arc<std::sync::Mutex<Option<Arc<SyncManager>>>>,
    }

    impl FakeHost {
        fn new() -> Self {
            Self {
                server: Arc::new(std::sync::Mutex::new(BucketServer::default())),
                applied: Arc::default(),
                repairs: Arc::default(),
                fail_apply: Arc::default(),
                fail_apply_permanently: Arc::default(),
                revoked: Arc::default(),
                fail_state: Arc::default(),
                fetches: Arc::default(),
                clear_during_fetch: Arc::default(),
            }
        }

        fn write(&self, bucket: BucketKey) -> proto::Update {
            self.server.lock().unwrap().write(bucket, EPOCH)
        }

        fn head(&self, bucket: BucketKey) -> i64 {
            self.server.lock().unwrap().head(bucket)
        }

        fn auth_check(&self) -> BackendResult<()> {
            if self.revoked.load(Ordering::SeqCst) {
                return Err(BackendError::new(
                    ClientErrorCategory::AuthExpired,
                    "revoked",
                ));
            }
            Ok(())
        }
    }

    impl SyncHost for FakeHost {
        fn get_updates_state(
            &self,
            date: Option<i64>,
        ) -> BoxFuture<'static, BackendResult<(proto::GetUpdatesStateResult, Vec<proto::Update>)>>
        {
            let host = self.clone();
            Box::pin(async move {
                host.auth_check()?;
                if host.fail_state.load(Ordering::SeqCst) {
                    return Err(BackendError::new(ClientErrorCategory::Network, "offline"));
                }
                let (hints, state) = host
                    .server
                    .lock()
                    .unwrap()
                    .updates_state(&proto::GetUpdatesStateInput { date }, EPOCH + 100);
                Ok((state, hints))
            })
        }

        fn get_updates(
            &self,
            input: proto::GetUpdatesInput,
        ) -> BoxFuture<'static, BackendResult<proto::GetUpdatesResult>> {
            let host = self.clone();
            Box::pin(async move {
                host.auth_check()?;
                host.fetches.fetch_add(1, Ordering::SeqCst);
                let clear = host.clear_during_fetch.lock().unwrap().take();
                if let Some(manager) = clear {
                    manager.clear_account_state().await;
                }
                Ok(host.server.lock().unwrap().updates(&input))
            })
        }

        fn apply_sync_batch(
            &self,
            updates: Vec<proto::Update>,
            _sidecars: Option<proto::UpdateSidecars>,
        ) -> BoxFuture<'static, BackendResult<Vec<ClientEvent>>> {
            let host = self.clone();
            Box::pin(async move {
                if host.fail_apply_permanently.load(Ordering::SeqCst) {
                    return Err(BackendError::new(
                        ClientErrorCategory::ProtocolMismatch,
                        "bad content",
                    ));
                }
                if host.fail_apply.load(Ordering::SeqCst) {
                    return Err(BackendError::new(ClientErrorCategory::Internal, "busy"));
                }
                host.applied
                    .lock()
                    .unwrap()
                    .extend(updates.iter().map(update_seq));
                Ok(Vec::new())
            })
        }

        fn repair_bucket(
            &self,
            key: SyncBucketKey,
            target_seq: i64,
        ) -> BoxFuture<'static, BackendResult<SyncBucketRepair>> {
            let host = self.clone();
            Box::pin(async move {
                host.repairs.lock().unwrap().push((key, target_seq));
                Ok(SyncBucketRepair {
                    events: Vec::new(),
                    checkpoint: None,
                })
            })
        }
    }

    fn manager(store: &Arc<InMemoryStore>) -> SyncManager {
        SyncManager::new(store.clone(), SyncConfig::default())
    }

    async fn cursor_of(store: &InMemoryStore, bucket: BucketKey) -> i64 {
        store
            .sync_bucket_state(sync_bucket_key(bucket))
            .await
            .unwrap()
            .seq
    }

    /// A host whose fetches read the session from the store, as the real one
    /// does before and after each call. The first fetch finds another task's
    /// write holding the store's gate; the second one queues on that gate.
    #[derive(Clone)]
    struct GatedHost {
        inner: FakeHost,
        store: Arc<crate::SqliteStore>,
        calls: Arc<AtomicUsize>,
        /// Told when a fetch is about to queue on the gate.
        waiting: Arc<Notify>,
    }

    impl GatedHost {
        /// Two chats behind, so two fetches run at once.
        async fn new() -> (Self, SyncManager) {
            let store = Arc::new(crate::SqliteStore::open_in_memory().unwrap());
            store
                .save_sync_state(SyncState {
                    last_sync_date: EPOCH - 10,
                })
                .await
                .unwrap();
            let inner = FakeHost::new();
            inner.write(CHAT);
            inner.write(OTHER_CHAT);
            let sync = SyncManager::new(store.clone(), SyncConfig::default());
            let host = Self {
                inner,
                store,
                calls: Arc::default(),
                waiting: Arc::default(),
            };
            (host, sync)
        }
    }

    impl SyncHost for GatedHost {
        fn get_updates_state(
            &self,
            date: Option<i64>,
        ) -> BoxFuture<'static, BackendResult<(proto::GetUpdatesStateResult, Vec<proto::Update>)>>
        {
            self.inner.get_updates_state(date)
        }

        fn get_updates(
            &self,
            input: proto::GetUpdatesInput,
        ) -> BoxFuture<'static, BackendResult<proto::GetUpdatesResult>> {
            let host = self.clone();
            Box::pin(async move {
                if host.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                    host.store
                        .save_pending_sync_batch(PendingSyncBatch {
                            key: SyncBucketKey::User,
                            committed_state: SyncBucketState::default(),
                            payload: Vec::new(),
                        })
                        .await
                        .unwrap();
                    let store = host.store.clone();
                    tokio::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                        store.abandon_sync_batch();
                    });
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                } else {
                    host.waiting.notify_one();
                    host.store.load_session().await.unwrap();
                }
                host.inner.get_updates(input).await
            })
        }

        fn apply_sync_batch(
            &self,
            updates: Vec<proto::Update>,
            sidecars: Option<proto::UpdateSidecars>,
        ) -> BoxFuture<'static, BackendResult<Vec<ClientEvent>>> {
            self.inner.apply_sync_batch(updates, sidecars)
        }

        fn repair_bucket(
            &self,
            key: SyncBucketKey,
            target_seq: i64,
        ) -> BoxFuture<'static, BackendResult<SyncBucketRepair>> {
            self.inner.repair_bucket(key, target_seq)
        }
    }

    #[tokio::test]
    async fn a_fetch_waiting_for_the_store_does_not_block_the_page_before_it() {
        let (host, sync) = GatedHost::new().await;
        let done =
            tokio::time::timeout(std::time::Duration::from_secs(5), sync.discover(&host)).await;
        let reads =
            tokio::time::timeout(std::time::Duration::from_secs(1), host.store.load_session())
                .await;
        assert!(done.is_ok(), "catch-up hung");
        assert!(reads.is_ok(), "the store stayed locked");
        done.unwrap().unwrap();
    }

    /// A caller that gives up on a catch-up ends its fetches with it, also one
    /// queued on the gate: the next catch-up gets the store and loses nothing.
    #[tokio::test]
    async fn a_catch_up_dropped_while_a_fetch_waits_for_the_store_is_made_up_once() {
        let (host, sync) = GatedHost::new().await;
        tokio::select! {
            _ = sync.discover(&host) => panic!("no fetch waited for the store"),
            () = host.waiting.notified() => {}
        }
        assert!(host.inner.applied.lock().unwrap().is_empty());
        tokio::time::timeout(std::time::Duration::from_secs(5), sync.discover(&host))
            .await
            .expect("the next catch-up hung")
            .unwrap();
        assert_eq!(*host.inner.applied.lock().unwrap(), vec![1, 1]);
        for chat in [CHAT, OTHER_CHAT] {
            let state = host.store.sync_bucket_state(sync_bucket_key(chat)).await;
            assert_eq!(state.unwrap().seq, 1);
        }
        assert!(host.store.pending_sync_batches().await.unwrap().is_empty());
        // Nothing is left to fetch.
        sync.discover(&host).await.unwrap();
        assert_eq!(*host.inner.applied.lock().unwrap(), vec![1, 1]);
    }

    #[tokio::test]
    async fn discovery_catches_up_hinted_buckets_and_saves_the_checkpoint() {
        let store = Arc::new(InMemoryStore::default());
        store
            .save_sync_state(SyncState {
                last_sync_date: EPOCH - 10,
            })
            .await
            .unwrap();
        let host = FakeHost::new();
        for _ in 0..3 {
            host.write(CHAT);
        }
        host.write(BucketKey::User);
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 3);
        assert_eq!(cursor_of(&store, BucketKey::User).await, 1);
        assert_eq!(
            store.sync_state().await.unwrap().last_sync_date,
            EPOCH + 100 - 15
        );
        assert_eq!(*host.applied.lock().unwrap(), vec![1, 1, 2, 3]);
    }

    #[tokio::test]
    async fn contiguous_live_updates_apply_without_a_fetch() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        let fetches = host.fetches.load(Ordering::SeqCst);
        let first = host.write(CHAT);
        let second = host.write(CHAT);
        sync.process_realtime(&host, vec![first, second])
            .await
            .unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 2);
        assert_eq!(host.fetches.load(Ordering::SeqCst), fetches);
    }

    #[tokio::test]
    async fn an_applied_send_result_moves_the_cursor_without_applying_again() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        let fetches = host.fetches.load(Ordering::SeqCst);
        // Our own send: the result carries seq 1, which the host stored.
        let own = host.write(CHAT);
        let echoes = sync.note_applied_updates(std::slice::from_ref(&own));
        assert_eq!(echoes.len(), 1);
        sync.process_realtime(&host, echoes).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 1);
        assert!(host.applied.lock().unwrap().is_empty(), "not applied twice");
        // The next push is contiguous: no gap grace, no fetch.
        let reply = host.write(CHAT);
        sync.process_realtime(&host, vec![reply]).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 2);
        assert_eq!(*host.applied.lock().unwrap(), vec![2]);
        assert_eq!(host.fetches.load(Ordering::SeqCst), fetches);
        assert!(sync.applied_echoes.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_fetched_page_skips_a_send_result_the_host_applied() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        host.write(CHAT);
        // Our send lands at seq 2 while seq 1 is still unseen: a gap.
        let own = host.write(CHAT);
        let echoes = sync.note_applied_updates(&[own]);
        sync.process_realtime(&host, echoes).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 0);
        let deadline = sync.deadline().expect("the gap has a deadline");
        tokio::time::sleep_until(deadline).await;
        sync.on_timeout(&host).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 2);
        assert_eq!(*host.applied.lock().unwrap(), vec![1], "seq 2 was ours");
    }

    #[tokio::test]
    async fn unsequenced_send_results_are_not_marked() {
        let store = Arc::new(InMemoryStore::default());
        let sync = manager(&store);
        let mut update = FakeHost::new().write(CHAT);
        update.seq = None;
        assert!(sync.note_applied_updates(&[update]).is_empty());
        assert!(sync.applied_echoes.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_gap_waits_for_its_grace_period_then_fetches() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        host.write(CHAT);
        let second = host.write(CHAT);
        sync.process_realtime(&host, vec![second]).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 0);
        let deadline = sync.deadline().expect("the gap has a deadline");
        tokio::time::sleep_until(deadline).await;
        sync.on_timeout(&host).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 2);
    }

    #[tokio::test]
    async fn a_hint_fetches_and_history_past_the_limit_is_repaired() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        host.server.lock().unwrap().replay_limit = 2;
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        for _ in 0..5 {
            host.write(CHAT);
        }
        sync.process_realtime(&host, vec![hint_for(CHAT, 5)])
            .await
            .unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 5);
        assert_eq!(
            *host.repairs.lock().unwrap(),
            vec![(sync_bucket_key(CHAT), 5)]
        );
    }

    #[tokio::test]
    async fn a_permanent_apply_failure_rebuilds_the_bucket() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        host.fail_apply_permanently.store(true, Ordering::SeqCst);
        let update = host.write(CHAT);
        sync.process_realtime(&host, vec![update]).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 0);
        host.fail_apply_permanently.store(false, Ordering::SeqCst);
        // The repair waits out a short backoff (1 s ± 20%).
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        sync.on_timeout(&host).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 1);
        assert_eq!(host.repairs.lock().unwrap().len(), 1);
        assert!(store.pending_sync_batches().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_crash_between_journal_and_cursor_replays_on_start() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let update = host.write(CHAT);
        store
            .save_pending_sync_batch(PendingSyncBatch {
                key: sync_bucket_key(CHAT),
                committed_state: SyncBucketState { seq: 1, date: 1 },
                payload: encode_pending_payload(&[update], None).unwrap(),
            })
            .await
            .unwrap();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 1);
        assert!(store.pending_sync_batches().await.unwrap().is_empty());
        assert_eq!(*host.applied.lock().unwrap(), vec![1]);
    }

    /// A button press as the server pushes it: numbered in the bot's bucket.
    fn press(host: &FakeHost) -> proto::Update {
        let mut update = host.write(BucketKey::User);
        update.update = Some(proto::update::Update::MessageActionInvoked(
            proto::UpdateMessageActionInvoked {
                interaction_id: i64::from(update.seq.unwrap()),
                chat_id: 7,
                message_id: 3,
                actor_user_id: 1600,
                action_id: "open".to_owned(),
                ..Default::default()
            },
        ));
        update
    }

    #[tokio::test]
    async fn a_button_press_runs_once_across_a_restart() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        let press = press(&host);
        sync.process_realtime(&host, vec![press]).await.unwrap();
        assert_eq!(*host.applied.lock().unwrap(), vec![1]);
        manager(&store).discover(&host).await.unwrap();
        assert_eq!(*host.applied.lock().unwrap(), vec![1]);
        assert_eq!(cursor_of(&store, BucketKey::User).await, 1);
    }

    #[tokio::test]
    async fn a_button_press_does_not_run_again_with_the_next_update() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        let press = press(&host);
        sync.process_realtime(&host, vec![press]).await.unwrap();
        host.write(BucketKey::User);
        sync.process_realtime(&host, vec![hint_for(BucketKey::User, 2)])
            .await
            .unwrap();
        assert_eq!(*host.applied.lock().unwrap(), vec![1, 2]);
    }

    #[tokio::test]
    async fn seeding_skips_user_history() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        for _ in 0..20 {
            host.write(BucketKey::User);
        }
        let sync = manager(&store);
        sync.seed_current(&host).await.unwrap();
        assert_eq!(cursor_of(&store, BucketKey::User).await, 20);
        assert!(host.applied.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_cursor_moved_elsewhere_is_respected() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        let first = host.write(CHAT);
        // Something else committed seq 1 under this engine.
        store
            .save_sync_bucket_state(sync_bucket_key(CHAT), SyncBucketState { seq: 1, date: 1 })
            .await
            .unwrap();
        host.write(CHAT);
        sync.process_realtime(&host, vec![first, hint_for(CHAT, 2)])
            .await
            .unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 2);
        assert_eq!(*host.applied.lock().unwrap(), vec![2]);
    }

    #[tokio::test]
    async fn an_account_failure_aborts_and_the_engine_restarts_from_the_store() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        host.write(CHAT);
        host.revoked.store(true, Ordering::SeqCst);
        let error = sync
            .process_realtime(&host, vec![hint_for(CHAT, 1)])
            .await
            .unwrap_err();
        assert_eq!(error.category, ClientErrorCategory::AuthExpired);
        host.revoked.store(false, Ordering::SeqCst);
        // A fresh engine from the store catches up on the next look.
        sync.discover(&host).await.unwrap();
        sync.process_realtime(&host, vec![hint_for(CHAT, 1)])
            .await
            .unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 1);
    }

    #[tokio::test]
    async fn a_new_engine_starts_from_every_stored_cursor() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        for _ in 0..3 {
            host.write(CHAT);
        }
        store
            .save_sync_bucket_state(sync_bucket_key(CHAT), SyncBucketState { seq: 2, date: 1 })
            .await
            .unwrap();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        let fourth = host.write(CHAT);
        let third_and_fourth = vec![inline_core::testing::update_for(CHAT, 3, EPOCH), fourth];
        let fetches = host.fetches.load(Ordering::SeqCst);
        sync.process_realtime(&host, third_and_fourth)
            .await
            .unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 4);
        assert_eq!(host.fetches.load(Ordering::SeqCst), fetches, "no refetch");
        assert_eq!(host.head(CHAT), 4);
    }

    #[tokio::test]
    async fn clearing_the_account_during_a_run_does_not_wait_for_it() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = Arc::new(manager(&store));
        sync.discover(&host).await.unwrap();
        host.write(CHAT);
        *host.clear_during_fetch.lock().unwrap() = Some(sync.clone());
        let outcome = tokio::time::timeout(
            Duration::from_secs(5),
            sync.process_realtime(&host, vec![hint_for(CHAT, 1)]),
        )
        .await
        .expect("no deadlock");
        assert_eq!(
            outcome.unwrap_err().category,
            ClientErrorCategory::AuthRequired
        );
        assert_eq!(
            cursor_of(&store, CHAT).await,
            0,
            "the stale run wrote nothing"
        );
        // The next account's engine starts fresh.
        sync.discover(&host).await.unwrap();
        sync.process_realtime(&host, vec![hint_for(CHAT, 1)])
            .await
            .unwrap();
        assert_eq!(cursor_of(&store, CHAT).await, 1);
    }

    #[tokio::test]
    async fn a_failed_discovery_is_reported_and_retried_on_reconnect() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = manager(&store);
        host.fail_state.store(true, Ordering::SeqCst);
        let error = sync.discover(&host).await.unwrap_err();
        assert_eq!(error.category, ClientErrorCategory::Network);
        assert!(sync.is_catching_up());
        host.fail_state.store(false, Ordering::SeqCst);
        host.write(BucketKey::User);
        sync.discover(&host).await.unwrap();
        assert!(!sync.is_catching_up());
        assert_eq!(cursor_of(&store, BucketKey::User).await, 1);
    }

    #[tokio::test]
    async fn a_journal_that_cannot_be_replayed_is_fetched_again() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        host.write(CHAT);
        host.write(CHAT);
        store
            .save_pending_sync_batch(PendingSyncBatch {
                key: sync_bucket_key(CHAT),
                committed_state: SyncBucketState { seq: 2, date: 1 },
                payload: b"not a journal".to_vec(),
            })
            .await
            .unwrap();
        let sync = manager(&store);
        sync.discover(&host).await.unwrap();
        assert!(store.pending_sync_batches().await.unwrap().is_empty());
        assert_eq!(cursor_of(&store, CHAT).await, 2);
    }

    #[tokio::test]
    async fn a_new_deadline_wakes_whoever_waits_for_it() {
        let store = Arc::new(InMemoryStore::default());
        let host = FakeHost::new();
        let sync = Arc::new(manager(&store));
        sync.discover(&host).await.unwrap();
        let waiter = {
            let sync = sync.clone();
            tokio::spawn(async move { sync.deadline_changed().await })
        };
        tokio::task::yield_now().await;
        host.write(CHAT);
        let second = host.write(CHAT);
        sync.process_realtime(&host, vec![second]).await.unwrap();
        tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("woken")
            .unwrap();
    }

    #[test]
    fn form_text_is_redacted_from_the_journal() {
        use proto::message_form_value::Value;
        let update = proto::Update {
            seq: Some(1),
            date: Some(1),
            update: Some(proto::update::Update::MessageActionInvoked(
                proto::UpdateMessageActionInvoked {
                    form: Some(proto::MessageFormSubmission {
                        values: vec![proto::MessageFormValue {
                            value: Some(Value::Text("secret".into())),
                            ..Default::default()
                        }],
                    }),
                    ..Default::default()
                },
            )),
        };
        let redacted = redact_form_text(std::slice::from_ref(&update));
        let Some(proto::update::Update::MessageActionInvoked(invoked)) = &redacted[0].update else {
            panic!("kind changed");
        };
        let value = &invoked.form.as_ref().unwrap().values[0];
        assert!(value.value.is_none() && value.redacted);
        let payload = encode_pending_payload(&redacted, None).unwrap();
        let (decoded, sidecars) = decode_pending_payload(&payload).unwrap();
        assert_eq!(decoded.len(), 1);
        assert!(sidecars.is_none());
    }
}

//! Inline update sync for the stateful client: the store side.
//!
//! The decisions live in [`inline_core::sync::Sync`], a pure state machine,
//! which the account driver ([`crate::account`]) runs. This module commits the
//! writes it asks for, through the client store and the update reducer.
//!
//! Every write is committed with its cursor fence checked first: a bucket
//! write names the cursor the bucket must still have. The reducer runs under a
//! write-ahead journal so a crash between applying updates and moving the
//! cursor replays the batch on the next start.

use std::{
    collections::BTreeMap,
    sync::{
        Arc, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use futures_util::future::BoxFuture;
use inline_core::sync::{
    self as core, BucketKey, ChatPeer, Cursor, Origin, Restored, StoreOp, StoreResult,
};
use inline_sdk::proto;
use prost::Message as _;
use tokio::sync::{Mutex, OwnedMutexGuard};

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
    pub(crate) fn engine(&self) -> core::SyncConfig {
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

/// Held while a write changes what sync owns, so writes land one at a time.
pub(crate) type SyncWrites = Arc<Mutex<()>>;

/// The reducer and the reads a write may need first.
pub(crate) trait SyncHost: Clone + Send + Sync + 'static {
    /// Pins the source account while committing local snapshots/cursors.
    /// Hosts without account switching need no lease.
    fn local_write_lease(&self) -> BoxFuture<'static, BackendResult<Box<dyn Send>>> {
        Box::pin(async { Ok(Box::new(()) as Box<dyn Send>) })
    }

    /// Applies updates to the store and returns the events they cause. Must
    /// not touch the network: a store transaction may be open around it.
    fn apply_sync_batch(
        &self,
        updates: Vec<proto::Update>,
        sidecars: Option<proto::UpdateSidecars>,
    ) -> BoxFuture<'static, BackendResult<Vec<ClientEvent>>>;

    /// The people these updates name a direct message with that the store does
    /// not know.
    fn unknown_direct_chats(
        &self,
        updates: &[proto::Update],
    ) -> BoxFuture<'static, BackendResult<Vec<InlineId>>>;

    /// Fetches and stores the direct message with this person, if there is one.
    fn fetch_direct_chat(&self, user_id: InlineId) -> BoxFuture<'static, BackendResult<()>>;

    /// Every direct message the store knows, as (chat, person).
    fn direct_chats(&self) -> BoxFuture<'static, BackendResult<Vec<(i64, i64)>>>;

    /// Rebuilds authoritative current state for a bucket before a cold cursor
    /// can be advanced past history that is no longer available. Takes
    /// `writes`, when given, after fetching and before changing anything, and
    /// returns it held.
    fn repair_bucket(
        &self,
        key: SyncBucketKey,
        target_seq: i64,
        writes: Option<SyncWrites>,
    ) -> BoxFuture<'static, BackendResult<SyncBucketRepair>>;

    /// These events are to be delivered. Those with an ID are in the store.
    fn events_committed(&self, deliveries: Vec<ClientEventDelivery>);
}

#[derive(Debug)]
pub(crate) struct SyncBucketRepair {
    pub(crate) events: Vec<ClientEvent>,
    /// A separately captured cursor that precedes the replacement snapshot.
    /// When present, the engine commits it and probes once from that point.
    pub(crate) checkpoint: Option<SyncBucketState>,
    /// Kept until the cursor is committed too.
    pub(crate) held: Option<OwnedMutexGuard<()>>,
}

// ---- claims ---------------------------------------------------------------

/// Where the events of a caller's own updates go: `None` once it has left.
#[derive(Debug)]
struct Sink(std::sync::Mutex<Option<Vec<ClientEvent>>>);

type Events = Arc<Sink>;

impl Default for Sink {
    fn default() -> Self {
        Self(std::sync::Mutex::new(Some(Vec::new())))
    }
}

impl Sink {
    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Vec<ClientEvent>>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Hands events to the caller, or back if it has left.
    fn give(&self, events: Vec<ClientEvent>) -> Vec<ClientEvent> {
        match &mut *self.lock() {
            Some(kept) => {
                kept.extend(events);
                Vec::new()
            }
            None => events,
        }
    }

    /// The caller leaves with what is here.
    fn close(&self) -> Vec<ClientEvent> {
        self.lock().take().unwrap_or_default()
    }
}

/// How an update that came with a change's own result is treated when sync
/// gets to it.
#[derive(Clone, Debug)]
enum Claim {
    /// The caller stored and announced it: only the cursor moves.
    Applied,
    /// It is applied in its place, and its events go to the caller.
    Announced(Events),
}

/// Updates that came with a change's own result. They pass through sync like
/// any other, so nothing is applied out of order or fetched again, but their
/// events are never announced twice.
#[derive(Debug, Default)]
pub(crate) struct Claims(std::sync::Mutex<BTreeMap<(BucketKey, i64), Claim>>);

/// More than any burst of changes needs. Past it a claim is refused, which at
/// worst announces a change twice.
const CLAIM_LIMIT: usize = 4_096;

impl Claims {
    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<(BucketKey, i64), Claim>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn insert(&self, updates: &[proto::Update], claim: &Claim) -> Vec<(BucketKey, i64)> {
        let mut claims = self.lock();
        updates
            .iter()
            .filter_map(core::sequence_of)
            .filter(|key| {
                let taken = claims.len() < CLAIM_LIMIT;
                if taken {
                    claims.insert(*key, claim.clone());
                }
                taken
            })
            .collect()
    }

    /// Claims updates the caller has stored and announced, and returns those
    /// sync needs to see.
    pub(crate) fn applied(&self, updates: Vec<proto::Update>) -> Vec<proto::Update> {
        self.insert(&updates, &Claim::Applied);
        updates
            .into_iter()
            .filter(|update| core::sequence_of(update).is_some())
            .collect()
    }

    /// Claims the events of these updates for the caller.
    pub(crate) fn announce(self: &Arc<Self>, updates: &[proto::Update]) -> EventClaim {
        let events = Events::default();
        EventClaim {
            keys: self.insert(updates, &Claim::Announced(events.clone())),
            events,
            claims: self.clone(),
        }
    }

    fn get(&self, update: &proto::Update) -> Option<Claim> {
        self.lock().get(&core::sequence_of(update)?).cloned()
    }

    /// Forgets the claims a cursor went past.
    fn passed(&self, bucket: BucketKey, seq: i64) {
        let mut claims = self.lock();
        let passed: Vec<_> = claims
            .range((bucket, i64::MIN)..=(bucket, seq))
            .map(|(key, _)| *key)
            .collect();
        for key in passed {
            claims.remove(&key);
        }
    }
}

/// A caller waiting for the events of its own updates. Updates sync gets to
/// after this is gone are announced to everybody instead.
#[derive(Debug)]
pub(crate) struct EventClaim {
    keys: Vec<(BucketKey, i64)>,
    events: Events,
    claims: Arc<Claims>,
}

impl EventClaim {
    /// The events so far. Those of an update being stored right now are
    /// announced to everybody.
    pub(crate) fn events(self) -> Vec<ClientEvent> {
        self.forget();
        self.events.close()
    }

    fn forget(&self) {
        let mut claims = self.claims.lock();
        for key in &self.keys {
            claims.remove(key);
        }
    }
}

impl Drop for EventClaim {
    fn drop(&mut self) {
        self.forget();
        self.events.close();
    }
}

// ---- the store ------------------------------------------------------------

/// Where the account left off.
#[derive(Debug)]
pub(crate) struct RestoredAccount {
    pub(crate) state: Restored,
    /// Buckets whose journal could not be replayed, and how far they reached.
    pub(crate) fetch_again: Vec<(BucketKey, i64)>,
}

/// Commits what the sync engine decides.
pub(crate) struct SyncStore<H> {
    store: Arc<dyn ClientStore>,
    host: H,
    claims: Arc<Claims>,
    writes: SyncWrites,
    /// What catching up brings is not announced: the account is taking in its
    /// first state. What arrives live meanwhile is new, and is.
    quiet: AtomicBool,
    heard: Heard,
}

/// What arrived live while the account was quiet, with the message it brought.
/// A fetched page or a repair may be what stores it in the end.
#[derive(Debug, Default)]
struct Heard(std::sync::Mutex<HeardUpdates>);

/// The chat and message that each update, by bucket and sequence, brought.
type HeardUpdates = BTreeMap<(BucketKey, i64), Option<(i64, i64)>>;

impl Heard {
    fn lock(&self) -> std::sync::MutexGuard<'_, HeardUpdates> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn insert(&self, update: &proto::Update) {
        let mut heard = self.lock();
        if heard.len() < CLAIM_LIMIT
            && let Some(key) = core::sequence_of(update)
        {
            let message = match &update.update {
                Some(proto::update::Update::NewMessage(new)) => new.message.as_ref(),
                Some(proto::update::Update::EditMessage(edit)) => edit.message.as_ref(),
                _ => None,
            };
            heard.insert(key, message.map(|message| (message.chat_id, message.id)));
        }
    }

    fn contains(&self, update: &proto::Update) -> bool {
        core::sequence_of(update).is_some_and(|key| self.lock().contains_key(&key))
    }

    /// The messages that a repair of `bucket` through `seq` brought instead.
    fn messages(&self, bucket: BucketKey, seq: i64) -> Vec<(i64, i64)> {
        self.lock()
            .range((bucket, i64::MIN)..=(bucket, seq))
            .filter_map(|(_, message)| *message)
            .collect()
    }
}

/// Who learns of what an update did.
enum Audience {
    Everybody,
    Nobody,
    /// Whoever made the change.
    Caller(Events),
}

impl Audience {
    /// Whether two updates in a row can be applied as one.
    fn joins(&self, next: &Self) -> bool {
        matches!(
            (self, next),
            (Self::Everybody, Self::Everybody) | (Self::Nobody, Self::Nobody)
        )
    }
}

impl<H: SyncHost> SyncStore<H> {
    pub(crate) fn new(
        store: Arc<dyn ClientStore>,
        host: H,
        claims: Arc<Claims>,
        quiet: bool,
    ) -> Self {
        Self {
            store,
            host,
            claims,
            writes: SyncWrites::default(),
            quiet: AtomicBool::new(quiet),
            heard: Heard::default(),
        }
    }

    pub(crate) fn host(&self) -> &H {
        &self.host
    }

    pub(crate) fn announce_from_now_on(&self) {
        if self.quiet.swap(false, Ordering::AcqRel) {
            self.heard.lock().clear();
        }
    }

    /// The server pushed these just now, so they are news even on a quiet
    /// start.
    pub(crate) fn heard(&self, updates: &[proto::Update]) {
        if self.quiet.load(Ordering::Acquire) {
            for update in updates {
                self.heard.insert(update);
            }
        }
    }

    /// Replays write-ahead batches a crash left behind, then loads the
    /// cursors.
    pub(crate) async fn restore(&self) -> BackendResult<RestoredAccount> {
        let fetch_again = self.recover_pending_batches().await?;
        let _lease = self.host.local_write_lease().await?;
        let state = self.store.sync_state().await.map_err(store_error)?;
        let cursors = self
            .store
            .sync_bucket_states()
            .await
            .map_err(store_error)?
            .into_iter()
            .map(|(key, state)| (bucket_key(key), cursor(state)))
            .collect();
        Ok(RestoredAccount {
            state: Restored {
                last_sync_date: state.last_sync_date,
                cursors,
                direct_chats: self.host.direct_chats().await?,
            },
            fetch_again,
        })
    }

    async fn recover_pending_batches(&self) -> BackendResult<Vec<(BucketKey, i64)>> {
        let batches = self
            .store
            .pending_sync_batches()
            .await
            .map_err(store_error)?;
        let mut discarded = Vec::new();
        for batch in batches {
            let _lease = self.host.local_write_lease().await?;
            let decoded = decode_pending_payload(&batch.payload).and_then(|(updates, sidecars)| {
                validate_journal_updates(&updates)?;
                Ok((updates, sidecars))
            });
            let applied = match decoded {
                Ok((updates, sidecars)) => self.host.apply_sync_batch(updates, sidecars).await,
                Err(error) => Err(error),
            };
            match applied {
                Ok(events) => {
                    let events = self.unless_quiet(events);
                    self.commit(batch.key, batch.committed_state, events)
                        .await?;
                }
                // The cursor did not move: the engine fetches the batch again.
                Err(error) if is_permanent(&error) => {
                    log::warn!("discarding an Inline sync journal that cannot be replayed");
                    self.store
                        .discard_pending_sync_batch(batch.key)
                        .await
                        .map_err(store_error)?;
                    discarded.push((bucket_key(batch.key), batch.committed_state.seq));
                }
                Err(error) => return Err(error),
            }
        }
        Ok(discarded)
    }

    /// Whether this write has to fetch something first, so it must not hold up
    /// the others. Rebuilding the account does hold them up: it overwrites
    /// every chat, which would undo updates applied after its snapshot was
    /// taken.
    pub(crate) async fn needs_network(&self, write: &StoreOp) -> bool {
        match write {
            StoreOp::Repair { bucket, .. } => *bucket != BucketKey::User,
            StoreOp::Apply { updates, .. } | StoreOp::ApplyDirect { updates } => {
                let unknown = self.host.unknown_direct_chats(updates).await;
                unknown.is_ok_and(|unknown| !unknown.is_empty())
            }
            StoreOp::Seed { .. } | StoreOp::SaveCheckpoint { .. } => false,
        }
    }

    /// Commits one write.
    pub(crate) async fn execute(&self, write: StoreOp) -> StoreResult {
        match self.try_execute(write).await {
            Ok(result) => result,
            Err(error) => write_failure(&error),
        }
    }

    async fn try_execute(&self, write: StoreOp) -> BackendResult<StoreResult> {
        match write {
            StoreOp::Apply {
                bucket,
                origin,
                expected,
                through,
                updates,
                sidecars,
            } => {
                self.learn_direct_chats(&updates).await?;
                self.apply(bucket, origin, expected, through, updates, sidecars)
                    .await
            }
            StoreOp::ApplyDirect { updates } => {
                self.learn_direct_chats(&updates).await?;
                let _write = self.writes.lock().await;
                let _lease = self.host.local_write_lease().await?;
                let events = self.host.apply_sync_batch(updates, None).await?;
                self.append(events).await?;
                Ok(StoreResult::Done)
            }
            StoreOp::Repair {
                bucket,
                expected,
                target,
                ..
            } => self.repair(bucket, expected, target).await,
            StoreOp::Seed {
                bucket,
                expected,
                cursor: seeded,
            } => {
                let key = sync_bucket_key(bucket);
                let _write = self.writes.lock().await;
                let _lease = self.host.local_write_lease().await?;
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
                let _write = self.writes.lock().await;
                let _lease = self.host.local_write_lease().await?;
                let current = self.store.sync_state().await.map_err(store_error)?;
                // Lower, too: the server's clock can go back, and sync says when.
                if date != current.last_sync_date {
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

    /// An update can name a direct message this store has not seen: a store
    /// that started at the current position, say. The update proves it exists,
    /// so read that one chat instead of failing the batch into a rebuild.
    async fn learn_direct_chats(&self, updates: &[proto::Update]) -> BackendResult<()> {
        for user_id in self.host.unknown_direct_chats(updates).await? {
            self.host.fetch_direct_chat(user_id).await?;
        }
        Ok(())
    }

    async fn apply(
        &self,
        bucket: BucketKey,
        origin: Origin,
        expected: Cursor,
        through: Cursor,
        updates: Vec<proto::Update>,
        sidecars: Option<proto::UpdateSidecars>,
    ) -> BackendResult<StoreResult> {
        let key = sync_bucket_key(bucket);
        let _write = self.writes.lock().await;
        let _lease = self.host.local_write_lease().await?;
        if let Some(conflict) = self.check_cursor(key, expected).await? {
            return Ok(conflict);
        }
        if validate_journal_updates(&updates).is_err() {
            return Ok(StoreResult::Failed { permanent: true });
        }
        let is_quiet = origin == Origin::Fetched && self.quiet.load(Ordering::Acquire);
        let updates: Vec<_> = updates
            .into_iter()
            .filter_map(|update| {
                let audience = match self.claims.get(&update) {
                    Some(Claim::Applied) => return None,
                    Some(Claim::Announced(events)) => Audience::Caller(events),
                    None if is_quiet && !self.heard.contains(&update) => Audience::Nobody,
                    None => Audience::Everybody,
                };
                Some((audience, update))
            })
            .collect();
        let journal: Vec<_> = updates.iter().map(|(_, update)| update.clone()).collect();
        let payload = encode_pending_payload(&redact_form_text(&journal), sidecars.as_ref())?;
        drop(journal);
        self.store
            .save_pending_sync_batch(PendingSyncBatch {
                key,
                committed_state: sync_state(through),
                payload,
            })
            .await
            .map_err(store_error)?;
        // The step's writes, cursor and events commit together; if this
        // future is dropped before the commit, the step rolls back.
        let open_step = AbandonOnDrop(Some(self.store.clone()));
        let applied = crate::store::IN_SYNC_BATCH
            .scope((), self.reduce(updates, sidecars, is_quiet))
            .await;
        match applied {
            Ok((events, claimed)) => {
                let committed = self.commit(key, sync_state(through), events).await;
                open_step.disarm();
                committed?;
                self.passed(bucket, through.seq);
                let left = claimed
                    .into_iter()
                    .flat_map(|(sink, events)| sink.give(events))
                    .collect();
                if let Err(error) = self.append(left).await {
                    // The updates are stored; there is nothing to do again.
                    log::warn!("events of a stored change were lost: {}", error.message);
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
                Err(error)
            }
        }
    }

    /// Applies updates in order. Returns the events for everybody, and those
    /// claimed by whoever made the change.
    async fn reduce(
        &self,
        updates: Vec<(Audience, proto::Update)>,
        sidecars: Option<proto::UpdateSidecars>,
        is_quiet: bool,
    ) -> BackendResult<(Vec<ClientEvent>, Vec<(Events, Vec<ClientEvent>)>)> {
        let mut events = Vec::new();
        let mut claimed = Vec::new();
        if sidecars.is_some() {
            let caused = self.host.apply_sync_batch(Vec::new(), sidecars).await?;
            if !is_quiet {
                events.extend(caused);
            }
        }
        let mut updates = updates.into_iter().peekable();
        while let Some((audience, update)) = updates.next() {
            let mut batch = vec![update];
            while let Some((_, next)) = updates.next_if(|(next, _)| audience.joins(next)) {
                batch.push(next);
            }
            let caused = self.host.apply_sync_batch(batch, None).await?;
            match audience {
                Audience::Everybody => events.extend(caused),
                Audience::Nobody => {}
                Audience::Caller(sink) => claimed.push((sink, caused)),
            }
        }
        Ok((events, claimed))
    }

    /// A cursor went past `seq`: nothing before it comes again.
    fn passed(&self, bucket: BucketKey, seq: i64) {
        self.claims.passed(bucket, seq);
        self.heard
            .lock()
            .retain(|(key, at), _| *key != bucket || *at > seq);
    }

    async fn repair(
        &self,
        bucket: BucketKey,
        expected: Cursor,
        target: Cursor,
    ) -> BackendResult<StoreResult> {
        let key = sync_bucket_key(bucket);
        if let Some(conflict) = self.check_cursor(key, expected).await? {
            return Ok(conflict);
        }
        // Rebuilding the account holds up everything; see `needs_network`.
        let (barrier, writes) = if bucket == BucketKey::User {
            (Some(self.writes.lock().await), None)
        } else {
            (None, Some(self.writes.clone()))
        };
        let repair = self.host.repair_bucket(key, target.seq, writes).await?;
        let _lease = self.host.local_write_lease().await?;
        let probe = repair.checkpoint.is_some();
        let state = repair.checkpoint.unwrap_or(sync_state(target));
        if state.seq < target.seq {
            log::warn!("bucket repair checkpoint did not cover its target");
            return Ok(StoreResult::Failed { permanent: false });
        }
        let mut events = repair.events;
        if self.quiet.load(Ordering::Acquire) {
            let news = self.heard.messages(bucket, state.seq);
            events.retain(|event| {
                matches!(event, ClientEvent::MessageStored { message }
                    if news.contains(&(message.chat_id.get(), message.message_id.get())))
            });
        }
        self.commit(key, state, events).await?;
        self.passed(bucket, state.seq);
        drop((repair.held, barrier));
        Ok(StoreResult::Committed {
            cursor: cursor(state),
            probe,
        })
    }

    /// Commits a bucket's cursor with the events of getting there.
    async fn commit(
        &self,
        key: SyncBucketKey,
        state: SyncBucketState,
        events: Vec<ClientEvent>,
    ) -> BackendResult<()> {
        let deliveries = self
            .store
            .commit_pending_sync_batch_with_events(key, state, events)
            .await
            .map_err(store_error)?;
        if !deliveries.is_empty() {
            self.host.events_committed(deliveries);
        }
        Ok(())
    }

    async fn append(&self, events: Vec<ClientEvent>) -> BackendResult<()> {
        if events.is_empty() {
            return Ok(());
        }
        let deliveries = self
            .store
            .append_client_events(events)
            .await
            .map_err(store_error)?;
        self.host.events_committed(deliveries);
        Ok(())
    }

    fn unless_quiet(&self, events: Vec<ClientEvent>) -> Vec<ClientEvent> {
        if self.quiet.load(Ordering::Acquire) {
            Vec::new()
        } else {
            events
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
}

/// Content the reducer can never apply is permanent; anything else is retried.
fn write_failure(error: &BackendError) -> StoreResult {
    use ClientErrorCategory as C;
    log::warn!("Inline sync write failed: {}", error.message);
    StoreResult::Failed {
        permanent: is_permanent(error)
            || matches!(error.category, C::NotFound | C::PermissionDenied),
    }
}

fn is_permanent(error: &BackendError) -> bool {
    matches!(
        error.category,
        ClientErrorCategory::ProtocolMismatch | ClientErrorCategory::Unsupported
    )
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

pub(crate) fn sync_bucket_key(key: BucketKey) -> SyncBucketKey {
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

pub(crate) fn encode_pending_payload(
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
    use super::*;

    #[test]
    fn events_stored_after_their_caller_left_go_to_everybody() {
        let claims = Arc::new(Claims::default());
        let update = proto::Update {
            seq: Some(1),
            update: Some(proto::update::Update::NewMessage(proto::UpdateNewMessage {
                message: Some(proto::Message {
                    peer_id: Some(proto::Peer {
                        r#type: Some(proto::peer::Type::Chat(proto::PeerChat { chat_id: 7 })),
                    }),
                    ..Default::default()
                }),
            })),
            ..Default::default()
        };
        let event = || ClientEvent::MessageDeleted {
            chat_id: InlineId::new(7),
            message_id: InlineId::new(1),
        };
        let claim = claims.announce(std::slice::from_ref(&update));
        // Sync is storing the update when its caller stops waiting.
        let Some(Claim::Announced(sink)) = claims.get(&update) else {
            panic!("claimed");
        };
        assert!(sink.give(vec![event()]).is_empty());
        assert_eq!(claim.events(), [event()]);
        assert_eq!(sink.give(vec![event()]), [event()]);
        assert!(claims.get(&update).is_none());
        drop(claims.announce(std::slice::from_ref(&update)));
        assert!(claims.get(&update).is_none());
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

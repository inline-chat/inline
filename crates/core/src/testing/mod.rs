//! In-process bucket server, in-memory store, and a deterministic driver.
//!
//! [`BucketServer`] keeps a journal per bucket and answers `getUpdatesState`
//! and `getUpdates` like the real server: pages by limit, reports TOO_LONG past
//! its replay limit, classifies skipped sequences, and pushes hints before it
//! answers a state request. [`MemoryStore`] executes [`StoreOp`]s with their
//! cursor fences and records every effect it applies, so a test can compare
//! the final state with a fold of the server's journal. [`Harness`] wires them
//! to a [`Sync`] with virtual time; a test decides which answer arrives next.

pub mod trace;

use crate::sync::{
    BucketKey, ChatPeer, Cursor, Event, Input, OpId, Output, Request, RequestFailure, Response,
    Restored, StoreOp, StoreResult, Sync, SyncConfig,
};
use inline_protocol::proto;
use inline_session::{Instant, SeededRng};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

/// Server time at virtual zero, in Unix seconds.
pub const EPOCH: i64 = 1_800_000_000;

/// One sequence in a bucket's journal.
#[derive(Clone, Debug)]
pub enum Entry {
    /// An update the client applies.
    Update(Box<proto::Update>),
    /// A sequence with no effect for this bucket.
    Irrelevant,
    /// An effect only a snapshot reproduces.
    SnapshotOnly,
}

#[derive(Clone, Debug, Default)]
struct ServerBucket {
    journal: Vec<(Entry, i64)>,
    /// Entries at the tail not yet visible to reads (a replica lagging, a
    /// cached counter ahead of the rows).
    hidden: usize,
}

impl ServerBucket {
    /// The latest sequence, including hidden writes.
    fn head(&self) -> i64 {
        self.journal.len() as i64
    }

    /// The latest sequence reads can see.
    fn visible(&self) -> i64 {
        (self.journal.len() - self.hidden) as i64
    }

    fn date(&self) -> i64 {
        self.journal[..self.visible() as usize]
            .last()
            .map_or(0, |(_, date)| *date)
    }
}

/// The server side of sync.
#[derive(Clone, Debug)]
pub struct BucketServer {
    buckets: BTreeMap<BucketKey, ServerBucket>,
    /// Updates further behind than this are answered with TOO_LONG.
    pub replay_limit: i64,
}

impl Default for BucketServer {
    fn default() -> Self {
        Self {
            buckets: BTreeMap::new(),
            replay_limit: 10_000,
        }
    }
}

impl BucketServer {
    /// Appends an update to `bucket` and returns it as the server would push it.
    pub fn write(&mut self, bucket: BucketKey, date: i64) -> proto::Update {
        let journal = self.buckets.entry(bucket).or_default();
        let seq = journal.head() + 1;
        let update = update_for(bucket, seq, date);
        journal
            .journal
            .push((Entry::Update(Box::new(update.clone())), date));
        update
    }

    /// Appends an update that reads cannot see until [`Self::publish`].
    pub fn write_hidden(&mut self, bucket: BucketKey, date: i64) -> proto::Update {
        let update = self.write(bucket, date);
        self.buckets.entry(bucket).or_default().hidden += 1;
        update
    }

    /// Makes every hidden write visible.
    pub fn publish(&mut self) {
        for journal in self.buckets.values_mut() {
            journal.hidden = 0;
        }
    }

    /// The entry at `seq` (1-based), if written.
    pub fn entry(&self, bucket: BucketKey, seq: i64) -> Option<&Entry> {
        let index = usize::try_from(seq - 1).ok()?;
        self.buckets
            .get(&bucket)?
            .journal
            .get(index)
            .map(|(entry, _)| entry)
    }

    /// The date of the entry at `seq` (1-based), if written.
    pub fn entry_date(&self, bucket: BucketKey, seq: i64) -> Option<i64> {
        let index = usize::try_from(seq - 1).ok()?;
        self.buckets
            .get(&bucket)?
            .journal
            .get(index)
            .map(|(_, date)| *date)
    }

    /// The latest sequence reads can see.
    pub fn visible_head(&self, bucket: BucketKey) -> i64 {
        self.buckets.get(&bucket).map_or(0, ServerBucket::visible)
    }

    /// Appends a sequence that the bucket skips.
    pub fn skip(&mut self, bucket: BucketKey, entry: Entry, date: i64) {
        self.buckets
            .entry(bucket)
            .or_default()
            .journal
            .push((entry, date));
    }

    /// A bucket's latest sequence.
    pub fn head(&self, bucket: BucketKey) -> i64 {
        self.buckets.get(&bucket).map_or(0, ServerBucket::head)
    }

    /// Every bucket the server has written to.
    pub fn buckets(&self) -> Vec<BucketKey> {
        self.buckets.keys().copied().collect()
    }

    /// The effects a client must end up with: every applied or
    /// snapshot-only sequence.
    pub fn expected_effects(&self, bucket: BucketKey) -> BTreeSet<i64> {
        self.buckets
            .get(&bucket)
            .map(|journal| {
                journal.journal[..journal.visible() as usize]
                    .iter()
                    .enumerate()
                    .filter(|(_, (entry, _))| !matches!(entry, Entry::Irrelevant))
                    .map(|(index, _)| index as i64 + 1)
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Answers `getUpdatesState`: the hints it pushes first, then the result.
    pub fn updates_state(
        &self,
        input: &proto::GetUpdatesStateInput,
        now_date: i64,
    ) -> (Vec<proto::Update>, proto::GetUpdatesStateResult) {
        let user_seq = self.visible_head(BucketKey::User) as i32;
        let Some(since) = input.date else {
            return (
                Vec::new(),
                proto::GetUpdatesStateResult {
                    date: now_date,
                    updates_found: Some(false),
                    seq: Some(user_seq),
                },
            );
        };
        let hints: Vec<_> = self
            .buckets
            .iter()
            .filter(|(key, journal)| {
                **key != BucketKey::User && journal.visible() > 0 && journal.date() >= since
            })
            .map(|(key, journal)| hint_for(*key, journal.visible()))
            .collect();
        let found = !hints.is_empty();
        (
            hints,
            proto::GetUpdatesStateResult {
                date: now_date,
                updates_found: Some(found),
                seq: Some(user_seq),
            },
        )
    }

    /// Answers `getUpdates`.
    pub fn updates(&self, input: &proto::GetUpdatesInput) -> proto::GetUpdatesResult {
        use proto::get_updates_result::ResultType;
        let bucket = key_from_proto(input.bucket.as_ref().expect("bucket"));
        let empty = ServerBucket::default();
        let journal = self.buckets.get(&bucket).unwrap_or(&empty);
        let head = journal.visible();
        let start = input.start_seq;
        if head - start > self.replay_limit {
            return proto::GetUpdatesResult {
                seq: head,
                date: journal.date(),
                r#final: Some(true),
                result_type: ResultType::TooLong as i32,
                ..Default::default()
            };
        }
        let mut end = head.min(start + i64::from(input.limit.max(1)));
        if input.seq_end > 0 {
            end = end.min(input.seq_end.max(start));
        }
        let mut result = proto::GetUpdatesResult {
            seq: end,
            // The date of the page's last record, like the real server.
            date: if end > start {
                journal.journal[(end - 1) as usize].1
            } else {
                journal.date()
            },
            r#final: Some(end >= head),
            ..Default::default()
        };
        for seq in start + 1..=end {
            let (entry, _) = &journal.journal[(seq - 1) as usize];
            match entry {
                Entry::Update(update) => result.updates.push((**update).clone()),
                Entry::Irrelevant => result.skipped_sequences.push(skip(seq, false)),
                Entry::SnapshotOnly => result.skipped_sequences.push(skip(seq, true)),
            }
        }
        // EMPTY whenever the page carries no updates, even if skips moved it.
        result.result_type = if result.updates.is_empty() {
            ResultType::Empty
        } else {
            ResultType::Slice
        } as i32;
        result
    }
}

fn skip(seq: i64, snapshot: bool) -> proto::SyncSkippedSequence {
    use proto::sync_skipped_sequence::Reason;
    proto::SyncSkippedSequence {
        seq,
        reason: if snapshot {
            Reason::SnapshotRepairRequired
        } else {
            Reason::IrrelevantToBucket
        } as i32,
    }
}

fn peer(bucket: BucketKey) -> Option<proto::Peer> {
    let BucketKey::Chat(peer) = bucket else {
        return None;
    };
    Some(proto::Peer {
        r#type: Some(match peer {
            ChatPeer::User(user_id) => proto::peer::Type::User(proto::PeerUser { user_id }),
            ChatPeer::Chat(chat_id) => proto::peer::Type::Chat(proto::PeerChat { chat_id }),
        }),
    })
}

/// A distinct update for `seq` that routes to `bucket`.
pub fn update_for(bucket: BucketKey, seq: i64, date: i64) -> proto::Update {
    use proto::update::Update;
    let update = match bucket {
        BucketKey::User => Update::UpdateUserSettings(proto::UpdateUserSettings { settings: None }),
        BucketKey::Space(space_id) => Update::SpaceSettings(proto::UpdateSpaceSettings {
            space_id,
            settings: None,
        }),
        BucketKey::Chat(chat) => Update::NewMessage(proto::UpdateNewMessage {
            message: Some(proto::Message {
                id: seq,
                chat_id: match chat {
                    ChatPeer::Chat(chat_id) => chat_id,
                    ChatPeer::User(user_id) => -user_id,
                },
                from_id: 1,
                peer_id: peer(bucket),
                ..Default::default()
            }),
        }),
    };
    proto::Update {
        seq: Some(seq as i32),
        date: Some(date),
        update: Some(update),
    }
}

/// The hint the server pushes for a bucket at `head`.
pub fn hint_for(bucket: BucketKey, head: i64) -> proto::Update {
    use proto::update::Update;
    let update = match bucket {
        BucketKey::User => Update::UserHasNewUpdates(proto::UpdateUserHasNewUpdates {
            update_seq: head as i32,
        }),
        BucketKey::Space(space_id) => Update::SpaceHasNewUpdates(proto::UpdateSpaceHasNewUpdates {
            space_id,
            update_seq: head as i32,
        }),
        BucketKey::Chat(chat) => Update::ChatHasNewUpdates(proto::UpdateChatHasNewUpdates {
            chat_id: match chat {
                ChatPeer::Chat(chat_id) => chat_id,
                ChatPeer::User(_) => 0,
            },
            peer_id: peer(bucket),
            update_seq: head as i32,
        }),
    };
    proto::Update {
        seq: None,
        date: None,
        update: Some(update),
    }
}

fn key_from_proto(bucket: &proto::UpdateBucket) -> BucketKey {
    use proto::update_bucket::Type;
    match bucket.r#type.as_ref().expect("bucket type") {
        Type::User(_) => BucketKey::User,
        Type::Space(space) => BucketKey::Space(space.space_id),
        Type::Chat(chat) => {
            match chat
                .peer_id
                .as_ref()
                .and_then(|peer| peer.r#type.as_ref())
                .expect("chat peer")
            {
                proto::input_peer::Type::User(user) => {
                    BucketKey::Chat(ChatPeer::User(user.user_id))
                }
                proto::input_peer::Type::Chat(chat) => {
                    BucketKey::Chat(ChatPeer::Chat(chat.chat_id))
                }
                _ => panic!("unsupported chat peer"),
            }
        }
    }
}

/// How [`MemoryStore`] commits a repair, like different real adapters.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum RepairMode {
    /// The snapshot is the server's current state; the cursor is its head.
    #[default]
    AtHead,
    /// The snapshot is the server's current state; the cursor is the target,
    /// and the store must re-apply what lies past it idempotently.
    AtTarget,
    /// Like `AtTarget`, and the store asks for one probe fetch.
    Probe,
}

/// Durable client state with the store contract's fences.
#[derive(Clone, Debug, Default)]
pub struct MemoryStore {
    /// How repairs commit.
    pub repair_mode: RepairMode,
    /// Per bucket, the head of the last imported snapshot: applying a sequence
    /// at or below it again is idempotent, not a duplicate.
    pub snapshot_floor: BTreeMap<BucketKey, i64>,
    /// Committed cursors.
    pub cursors: BTreeMap<BucketKey, Cursor>,
    /// Applied effects per bucket, by sequence.
    pub effects: BTreeMap<BucketKey, BTreeSet<i64>>,
    /// Committed discovery checkpoint.
    pub last_sync_date: i64,
    /// Unsequenced updates applied.
    pub direct: usize,
    /// Effects applied twice: must stay empty.
    pub duplicates: Vec<(BucketKey, i64)>,
    /// Pages whose updates did not match their cursor move: must stay empty.
    pub violations: Vec<String>,
}

impl MemoryStore {
    /// What a restart loads.
    pub fn restored(&self) -> Restored {
        Restored {
            last_sync_date: self.last_sync_date,
            cursors: self
                .cursors
                .iter()
                .map(|(key, cursor)| (*key, *cursor))
                .collect(),
            direct_chats: Vec::new(),
        }
    }

    /// Commits `op` in one step, checking its fence, against `server` for
    /// repairs.
    pub fn execute(&mut self, op: &StoreOp, server: &BucketServer) -> StoreResult {
        match op {
            StoreOp::Apply {
                bucket,
                expected,
                through,
                updates,
                ..
            } => {
                let current = self.cursor(*bucket);
                if current != *expected {
                    return StoreResult::Conflict { current };
                }
                let floor = self.snapshot_floor.get(bucket).copied().unwrap_or(0);
                let effects = self.effects.entry(*bucket).or_default();
                for update in updates {
                    let seq = i64::from(update.seq.unwrap_or_default());
                    if seq <= expected.seq || seq > through.seq {
                        self.violations
                            .push(format!("{bucket:?}: seq {seq} outside its apply"));
                    }
                    // The applied update must be the journal's, up to the date
                    // a live copy may carry differently.
                    let journal = match server.entry(*bucket, seq) {
                        Some(Entry::Update(journal)) => Some(without_date(journal)),
                        _ => None,
                    };
                    if journal.as_ref() != Some(&without_date(update)) {
                        self.violations
                            .push(format!("{bucket:?}: seq {seq} is not the journal's update"));
                    }
                    if !effects.insert(seq) && seq > floor {
                        self.duplicates.push((*bucket, seq));
                    }
                }
                self.cursors.insert(*bucket, *through);
                StoreResult::Committed {
                    cursor: *through,
                    probe: false,
                }
            }
            StoreOp::Repair {
                bucket,
                expected,
                target,
                ..
            } => {
                let current = self.cursor(*bucket);
                if current != *expected {
                    return StoreResult::Conflict { current };
                }
                let head = server.visible_head(*bucket);
                if head < target.seq {
                    return StoreResult::Failed { permanent: false };
                }
                self.effects
                    .insert(*bucket, server.expected_effects(*bucket));
                self.snapshot_floor.insert(*bucket, head);
                let (cursor, probe) = match self.repair_mode {
                    RepairMode::AtHead => (head, false),
                    RepairMode::AtTarget => (target.seq, false),
                    RepairMode::Probe => (target.seq, true),
                };
                let cursor = Cursor {
                    seq: cursor,
                    date: target.date,
                };
                self.cursors.insert(*bucket, cursor);
                StoreResult::Committed { cursor, probe }
            }
            StoreOp::Seed {
                bucket,
                expected,
                cursor,
            } => {
                let current = self.cursor(*bucket);
                if current != *expected {
                    return StoreResult::Conflict { current };
                }
                // Seeding starts without history: the effects before it are
                // what the server had, by definition.
                self.effects.insert(
                    *bucket,
                    server
                        .expected_effects(*bucket)
                        .into_iter()
                        .filter(|seq| *seq <= cursor.seq)
                        .collect(),
                );
                self.cursors.insert(*bucket, *cursor);
                StoreResult::Committed {
                    cursor: *cursor,
                    probe: false,
                }
            }
            StoreOp::ApplyDirect { updates } => {
                self.direct += updates.len();
                StoreResult::Done
            }
            StoreOp::SaveCheckpoint { date } => {
                self.last_sync_date = *date;
                StoreResult::Done
            }
        }
    }

    /// A bucket's committed cursor.
    pub fn cursor(&self, bucket: BucketKey) -> Cursor {
        self.cursors.get(&bucket).copied().unwrap_or_default()
    }
}

fn without_date(update: &proto::Update) -> proto::Update {
    proto::Update {
        date: None,
        ..update.clone()
    }
}

/// A [`Sync`] wired to a server and a store with virtual time.
pub struct Harness {
    /// The engine under test.
    pub sync: Sync,
    /// The server.
    pub server: BucketServer,
    /// The client's durable state.
    pub store: MemoryStore,
    /// Virtual time.
    pub now: Instant,
    /// Requests sent and not yet answered.
    pub requests: Vec<(OpId, Request)>,
    /// Writes issued and not yet committed.
    pub writes: Vec<(OpId, StoreOp)>,
    /// Every event, in order.
    pub events: Vec<Event>,
    /// The engine's latest deadline.
    pub deadline: Option<Instant>,
    /// Whether the session is up.
    pub online: bool,
    config: SyncConfig,
    seed: u64,
}

impl Harness {
    /// A fresh client and server.
    pub fn new(config: SyncConfig, seed: u64) -> Self {
        let sync = Sync::new(
            config.clone(),
            Restored::default(),
            Instant::ZERO,
            Box::new(SeededRng::new(seed)),
        );
        let mut harness = Self {
            sync,
            server: BucketServer::default(),
            store: MemoryStore::default(),
            now: Instant::ZERO,
            requests: Vec::new(),
            writes: Vec::new(),
            events: Vec::new(),
            deadline: None,
            online: false,
            config,
            seed,
        };
        harness.drain();
        harness
    }

    /// Server time now, in Unix seconds.
    pub fn date(&self) -> i64 {
        EPOCH + (self.now.as_millis() / 1_000) as i64
    }

    /// Feeds one input and drains the engine.
    pub fn input(&mut self, input: Input) {
        if matches!(input, Input::Connected) {
            self.online = true;
        }
        if matches!(input, Input::Disconnected) {
            self.online = false;
            self.requests.clear();
        }
        self.sync.handle_input(self.now, input);
        self.drain();
    }

    fn drain(&mut self) {
        for _ in 0..10_000 {
            match self.sync.poll_output() {
                Output::Request(op, request) => {
                    assert!(self.online, "request sent while offline: {request:?}");
                    self.requests.push((op, request));
                }
                Output::Store(op, write) => self.writes.push((op, write)),
                Output::Event(event) => self.events.push(event),
                Output::Timeout(deadline) => {
                    if let Some(at) = deadline {
                        assert!(at >= self.now, "deadline in the past");
                    }
                    self.deadline = deadline;
                    return;
                }
            }
        }
        panic!("the engine never stopped producing output");
    }

    /// Answers the request at `index` from the server.
    pub fn answer(&mut self, index: usize) {
        let (op, request) = self.requests.remove(index);
        match request {
            Request::GetUpdatesState(input) => {
                let (hints, result) = self.server.updates_state(&input, self.date());
                // The server pushes its hints before the answer.
                if !hints.is_empty() {
                    self.input(Input::Live(hints));
                }
                self.input(Input::Response(op, Ok(Response::UpdatesState(result))));
            }
            Request::GetUpdates(input) => {
                let result = self.server.updates(&input);
                self.input(Input::Response(op, Ok(Response::Updates(result))));
            }
        }
    }

    /// Fails the request at `index`.
    pub fn fail(&mut self, index: usize, failure: RequestFailure) {
        let (op, _) = self.requests.remove(index);
        self.input(Input::Response(op, Err(failure)));
    }

    /// Commits the write at `index`.
    pub fn commit(&mut self, index: usize) {
        let (op, write) = self.writes.remove(index);
        let result = self.store.execute(&write, &self.server);
        self.input(Input::Stored(op, result));
    }

    /// Rolls back the write at `index`.
    pub fn fail_write(&mut self, index: usize, permanent: bool) {
        let (op, _) = self.writes.remove(index);
        self.input(Input::Stored(op, StoreResult::Failed { permanent }));
    }

    /// Moves virtual time forward and fires the engine's deadline if due.
    pub fn advance(&mut self, by: Duration) {
        self.now = self.now.saturating_add(by);
        self.input(Input::Timeout);
    }

    /// Writes an update on the server and optionally pushes it live.
    pub fn server_write(&mut self, bucket: BucketKey, push: bool) -> proto::Update {
        let update = self.server.write(bucket, self.date());
        if push && self.online {
            self.input(Input::Live(vec![update.clone()]));
        }
        update
    }

    /// Simulates a crash: unanswered requests and uncommitted writes are lost,
    /// and a new engine starts from the store.
    pub fn restart(&mut self) {
        self.seed = self.seed.wrapping_add(1);
        self.requests.clear();
        self.writes.clear();
        self.online = false;
        self.sync = Sync::new(
            self.config.clone(),
            self.store.restored(),
            self.now,
            Box::new(SeededRng::new(self.seed)),
        );
        self.drain();
    }

    /// Answers and commits everything in order, firing deadlines, until the
    /// engine is idle. Panics if it never settles.
    pub fn settle(&mut self) {
        for _ in 0..100_000 {
            if !self.writes.is_empty() {
                self.commit(0);
            } else if !self.requests.is_empty() {
                self.answer(0);
            } else if let Some(at) = self.deadline {
                let by = at.saturating_duration_since(self.now);
                self.advance(by.max(Duration::from_millis(1)));
            } else {
                return;
            }
        }
        panic!("sync did not settle");
    }

    /// The checkpoint never passes a change the client still lacks: after a
    /// restart, discovery from it must find every bucket that is behind.
    pub fn assert_checkpoint_safe(&self) {
        for bucket in self.server.buckets() {
            // Discovery always catches the user bucket up in full.
            if bucket == BucketKey::User {
                continue;
            }
            let cursor = self.store.cursor(bucket).seq;
            if cursor >= self.server.visible_head(bucket) {
                continue;
            }
            let newest = self
                .server
                .entry_date(bucket, self.server.visible_head(bucket))
                .unwrap_or_default();
            assert!(
                newest >= self.store.last_sync_date,
                "{bucket:?} is behind (cursor {cursor}) and its newest change at {newest} \
                 predates the checkpoint {}",
                self.store.last_sync_date
            );
        }
    }

    /// Checks the store against the server's journal for every bucket.
    pub fn assert_converged(&self) {
        assert!(
            self.store.duplicates.is_empty(),
            "duplicates: {:?}",
            self.store.duplicates
        );
        assert!(
            self.store.violations.is_empty(),
            "violations: {:?}",
            self.store.violations
        );
        for bucket in self.server.buckets() {
            assert_eq!(
                self.store.cursor(bucket).seq,
                self.server.head(bucket),
                "{bucket:?}: cursor behind the server"
            );
            assert_eq!(
                self.store.effects.get(&bucket).cloned().unwrap_or_default(),
                self.server.expected_effects(bucket),
                "{bucket:?}: effects differ from the journal"
            );
            assert_eq!(self.sync.cursor(bucket), self.store.cursor(bucket));
        }
        assert!(!self.sync.is_catching_up(), "still catching up");
    }
}

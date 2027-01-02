//! Runs of random inputs, sensible and not: every kind of update, broken pages,
//! odd store answers, links that come and go. Each must end every piece of work
//! exactly once, never ask to be woken in a loop, and finish once the world
//! behaves again.
//!
//! The committed ones are conformance scripts too, `random-*.json`: they reach
//! what the readable scripts do not. `TRACES=dir SEEDS=1000 cargo test -p
//! inline-core --test random` records more for checking another implementation.

#![allow(missing_docs)]

use inline_core::calls::{CallId, Class, Replay};
use inline_core::client::{CallOptions, Config, Input, Output};
use inline_core::link::{Attempt, Close};
use inline_core::outbox::{Blocked, Ephemeral, Item, ItemId, Settlement};
use inline_core::sync::{
    Bootstrap, BucketKey, ChatPeer, Cursor, OpId, Restored, StoreOp, StoreResult,
};
use inline_core::testing::EPOCH;
use inline_core::testing::trace::{Step, Traced, commit, replay};
use inline_protocol::proto;
use inline_session::{Instant, Rng, SeededRng};
use prost::Message;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Committed runs, and the steps of each.
const COMMITTED: u64 = 10;
const STEPS: u32 = 250;

struct World {
    core: Traced,
    rng: SeededRng,
    now: u64,
    deadline: Option<u64>,
    /// Woken without anything changing, at one instant.
    spins: u32,
    attempt: Option<Attempt>,
    sent: Vec<(CallId, proto::RpcCall)>,
    writes: Vec<(OpId, StoreOp)>,
    prepares: Vec<ItemId>,
    applies: Vec<ItemId>,
    calls: BTreeSet<u64>,
    items: BTreeSet<u64>,
    /// Items that change something and that no newer one replaces.
    changes: BTreeSet<u64>,
    /// Those that may have run in an earlier try.
    may_have_changed: BTreeSet<u64>,
    waits: BTreeSet<u64>,
}

impl World {
    fn new(seed: u64) -> Self {
        let mut rng = SeededRng::new(seed ^ 0x5eed);
        let mut config = Config::default();
        config.sync.page_limit = [100, 5][pick(&mut rng, 2) as usize];
        let fresh = pick(&mut rng, 4) == 0;
        if fresh {
            config.sync.bootstrap = Bootstrap::Snapshot;
        }
        let mut restored = Restored {
            last_sync_date: if fresh { 0 } else { EPOCH },
            ..Restored::default()
        };
        for _ in 0..pick(&mut rng, 6) {
            let key = bucket(&mut rng);
            let seq = i64::from(pick(&mut rng, 10));
            if restored.cursors.iter().all(|(other, _)| *other != key) {
                restored.cursors.push((key, Cursor { seq, date: EPOCH }));
            }
        }
        if pick(&mut rng, 2) == 0 {
            restored.direct_chats.push((3, 3));
        }
        Self {
            core: Traced::new(config, restored, Instant::ZERO, seed, true),
            rng,
            now: 0,
            deadline: None,
            spins: 0,
            attempt: None,
            sent: Vec::new(),
            writes: Vec::new(),
            prepares: Vec::new(),
            applies: Vec::new(),
            calls: BTreeSet::new(),
            items: BTreeSet::new(),
            changes: BTreeSet::new(),
            may_have_changed: BTreeSet::new(),
            waits: BTreeSet::new(),
        }
    }

    fn pick(&mut self, below: u32) -> u32 {
        pick(&mut self.rng, below)
    }

    fn step(&mut self, step: Step) -> u64 {
        let made = match &step {
            Step::Call(..) => 1,
            Step::Submit(_) => 2,
            Step::Apply(..) | Step::Reach(..) => 3,
            _ => 0,
        };
        let id = self
            .core
            .step(Instant::from_millis(self.now), step)
            .unwrap_or_default();
        match made {
            1 => self.calls.insert(id),
            2 => self.items.insert(id),
            3 => self.waits.insert(id),
            _ => false,
        };
        loop {
            match self.core.poll_output() {
                Output::Timeout(at) => {
                    self.deadline = at.map(Instant::as_millis);
                    assert!(self.deadline.is_none_or(|at| at >= self.now));
                    return id;
                }
                Output::Open(attempt) => self.attempt = Some(attempt),
                Output::Close(attempt, _) => {
                    if self.attempt == Some(attempt) {
                        self.attempt = None;
                    }
                }
                Output::Send(call, request) => self.sent.push((call, request)),
                Output::Forget(call) => self.sent.retain(|(id, _)| *id != call),
                Output::Store(op, write) => self.writes.push((op, write)),
                Output::Prepare(item) => self.prepares.push(item),
                Output::Apply(item, _) => self.applies.push(item),
                // It is prepared again, or it was cancelled meanwhile.
                Output::Unsent(item) => {
                    assert!(!self.prepares.contains(&item));
                    assert!(!self.may_have_changed.contains(&item.0));
                }
                Output::Finished(call, _) => assert!(self.calls.remove(&call.0)),
                Output::Settled(item, settlement) => {
                    assert!(self.items.remove(&item.0));
                    // Only the server can tell what became of it.
                    assert!(
                        settlement != Settlement::Cancelled
                            || !self.may_have_changed.contains(&item.0)
                    );
                    self.prepares.retain(|id| *id != item);
                }
                Output::Reached(wait, _) => assert!(self.waits.remove(&wait.0)),
                Output::Ping(_) | Output::Status(_) | Output::Problem { .. } => {}
            }
        }
    }

    fn input(&mut self, input: Input) {
        self.step(Step::Input(input));
    }

    /// The request of an item. One that changes something says whose it is.
    fn request(&self, item: ItemId) -> proto::RpcCall {
        if !self.changes.contains(&item.0) {
            return call();
        }
        proto::RpcCall {
            method: proto::Method::SendMessage as i32,
            input: Some(proto::rpc_call::Input::SendMessage(
                proto::SendMessageInput {
                    random_id: Some(item.0 as i64),
                    ..Default::default()
                },
            )),
        }
    }

    /// The answer to this request is lost, or says that the server failed.
    fn unclear(&mut self, request: &proto::RpcCall) {
        if let Some(proto::rpc_call::Input::SendMessage(input)) = &request.input {
            self.may_have_changed.insert(input.random_id() as u64);
        }
    }

    /// Lets time pass until the next deadline, or `millis`.
    fn wait(&mut self, millis: u64) {
        let until = self.now + millis;
        match self.deadline.filter(|at| *at <= until) {
            Some(at) => {
                self.spins = if at == self.now { self.spins + 1 } else { 0 };
                assert!(self.spins < 20, "woken in a loop at {at}");
                self.now = at;
                self.input(Input::Timeout);
            }
            None => self.now = until,
        }
    }

    /// The wire lets go of everything when its link is gone.
    fn drop_link(&mut self, close: Close) {
        let Some(attempt) = self.attempt.take() else {
            return;
        };
        self.input(Input::Closed(attempt, close));
        for (call, request) in std::mem::take(&mut self.sent) {
            let transmitted = self.pick(3) > 0;
            if transmitted {
                self.unclear(&request);
            }
            self.input(Input::Released { call, transmitted });
        }
    }

    fn random_step(&mut self) {
        match self.pick(40) {
            0 => {
                let (what, value) = (self.pick(6), self.pick(4) > 0);
                self.input(match what {
                    0 => Input::SignedIn(value),
                    1 => Input::Foreground(value),
                    2 => Input::Hold(value),
                    3 => Input::Network(value),
                    4 => Input::RouteChanged,
                    _ => Input::Wake,
                });
            }
            1 => {
                let close = match self.pick(6) {
                    0 => Close::KeyLost,
                    1 => Close::Server(1001),
                    2 => Close::Server(1013),
                    3 => Close::Server(4402),
                    _ => Close::Error,
                };
                self.drop_link(close);
            }
            2..5 => {
                if let Some(attempt) = self.attempt {
                    let ordered = self.pick(2) == 0;
                    let input = match self.pick(4) {
                        0 => Input::Progress(attempt),
                        1 => Input::Heard(attempt),
                        2 => Input::Pong(attempt),
                        _ => Input::Ready { attempt, ordered },
                    };
                    self.input(input);
                }
            }
            5 => {
                let class = [Class::Direct, Class::Sync, Class::Outbox][self.pick(3) as usize];
                let replay = self.replay();
                let timeout = (self.pick(2) == 0).then(|| Duration::from_secs(5));
                self.step(Step::Call(
                    call(),
                    CallOptions {
                        class,
                        replay,
                        timeout,
                    },
                ));
            }
            6..9 => {
                let item = Item {
                    lane: (self.pick(4) > 0).then(|| format!("lane-{}", self.pick(3))),
                    pipelined: self.pick(2) == 0,
                    replay: self.replay(),
                    blocked: (self.pick(6) == 0).then(|| Blocked {
                        until: (self.pick(2) == 0).then(|| Instant::from_millis(self.now + 9_000)),
                    }),
                    ephemeral: (self.pick(6) == 0).then(|| Ephemeral {
                        key: (self.pick(2) == 0).then(|| "typing".into()),
                        expires_at: Instant::from_millis(self.now + 5_000),
                    }),
                    maybe_sent: self.pick(8) == 0,
                };
                let changes = item.replay != Replay::Read && item.ephemeral.is_none();
                let maybe_sent = item.maybe_sent;
                let id = self.step(Step::Submit(item));
                if changes {
                    self.changes.insert(id);
                }
                if changes && maybe_sent {
                    self.may_have_changed.insert(id);
                }
            }
            9 => {
                let id = u64::from(self.pick(20)) + 1;
                let lane = (self.pick(2) == 0).then(|| "lane-9".into());
                let step = match self.pick(3) {
                    0 => Step::CancelCall(CallId(id)),
                    1 => Step::CancelItem(ItemId(id)),
                    _ => Step::Unblock(ItemId(id), lane),
                };
                self.step(step);
            }
            10 => {
                let key = bucket(&mut self.rng);
                let seq = i64::from(self.pick(30));
                let timeout = (self.pick(2) == 0).then(|| Duration::from_secs(20));
                let user = i64::from(self.pick(6)) + 1;
                let updates = self.updates();
                let step = match self.pick(7) {
                    0 => Step::Discover,
                    1 => Step::SeedCurrent,
                    2 => Step::Retire(key),
                    3 => Step::Moved(key, Cursor { seq, date: EPOCH }),
                    4 => Step::DirectChat(user, user),
                    5 => Step::Apply(updates, timeout),
                    _ => Step::Reach(key, seq, timeout),
                };
                self.step(step);
            }
            11..16 => {
                let updates = self.updates();
                self.input(Input::Updates(updates));
            }
            16..24 => self.random_answer(),
            24..30 => self.random_write(),
            30..33 => {
                if let Some(item) = self.prepares.pop() {
                    let request = (self.pick(8) > 0).then(|| self.request(item));
                    self.input(Input::Prepared(item, request));
                } else if let Some(item) = self.applies.pop() {
                    self.input(Input::Applied(item));
                }
            }
            33 => self.wait(40_000),
            34 | 35 => self.wait(2_000),
            _ => self.wait(150),
        }
    }

    fn replay(&mut self) -> Replay {
        [Replay::Read, Replay::Safe, Replay::IfLost, Replay::Once][self.pick(4) as usize]
    }

    fn updates(&mut self) -> Vec<proto::Update> {
        (0..=self.pick(3))
            .map(|_| {
                let seq = self.pick(25);
                update(&mut self.rng, if seq < 6 { 0 } else { seq as i32 - 5 })
            })
            .collect()
    }

    fn random_answer(&mut self) {
        if self.sent.is_empty() {
            return;
        }
        let index = self.pick(self.sent.len() as u32) as usize;
        let (call, request) = self.sent.remove(index);
        let input = match self.pick(12) {
            0 => {
                self.sent.push((call, request));
                Input::Acked(call)
            }
            1 => Input::Refused(call),
            2 => {
                let transmitted = self.pick(2) == 0;
                if transmitted {
                    self.unclear(&request);
                }
                Input::Released { call, transmitted }
            }
            3 | 4 => {
                use proto::rpc_error::Code;
                let (kind, code, retry_after_seconds) = [
                    (Code::RateLimit, 429, 3),
                    (Code::RateLimit, 429, 0),
                    (Code::InternalError, 500, 0),
                    (Code::InternalError, 408, 2),
                    (Code::PeerIdInvalid, 400, 0),
                    (Code::BadRequest, 400, 0),
                ][self.pick(6) as usize];
                if kind == Code::InternalError {
                    self.unclear(&request);
                }
                Input::Answered(
                    call,
                    Err(proto::RpcError {
                        error_code: kind as i32,
                        code,
                        retry_after_seconds,
                        ..Default::default()
                    }),
                )
            }
            _ => Input::Answered(call, Ok(self.result(&request))),
        };
        self.input(input);
    }

    fn result(&mut self, request: &proto::RpcCall) -> proto::RpcResult {
        use proto::rpc_call::Input as Body;
        use proto::rpc_result::Result as Reply;
        let date = EPOCH + self.now as i64 / 1_000;
        let reply = match &request.input {
            Some(Body::GetUpdatesState(_)) => {
                Reply::GetUpdatesState(proto::GetUpdatesStateResult {
                    date: if self.pick(12) == 0 {
                        EPOCH - 500
                    } else {
                        date
                    },
                    updates_found: [None, Some(true), Some(false)][self.pick(3) as usize],
                    seq: (self.pick(4) > 0).then(|| self.pick(12) as _),
                })
            }
            Some(Body::GetUpdates(input)) => Reply::GetUpdates(self.page(input.start_seq, date)),
            _ => Reply::GetMe(proto::GetMeResult::default()),
        };
        proto::RpcResult {
            result: Some(reply),
            ..Default::default()
        }
    }

    /// A page from `start`, now and then broken.
    fn page(&mut self, start: i64, date: i64) -> proto::GetUpdatesResult {
        use proto::get_updates_result::ResultType;
        use proto::sync_skipped_sequence::Reason;
        let mut page = proto::GetUpdatesResult {
            seq: start + i64::from(self.pick(5)),
            date,
            r#final: Some(self.pick(3) > 0),
            result_type: ResultType::Slice as i32,
            ..Default::default()
        };
        for seq in start + 1..=page.seq {
            match self.pick(12) {
                0 | 1 => page.skipped_sequences.push(proto::SyncSkippedSequence {
                    seq,
                    reason: Reason::IrrelevantToBucket as i32,
                }),
                2 => page.skipped_sequences.push(proto::SyncSkippedSequence {
                    seq,
                    reason: if self.pick(2) == 0 {
                        99
                    } else {
                        Reason::SnapshotRepairRequired as i32
                    },
                }),
                _ => page.updates.push(update(&mut self.rng, seq as i32)),
            }
        }
        if page.updates.is_empty() {
            page.result_type = ResultType::Empty as i32;
        }
        match self.pick(24) {
            0 => page.result_type = ResultType::TooLong as i32,
            1 => page.result_type = 0,
            2 => page.seq -= 1,
            3 => page.seq += 1,
            4 => page.updates.reverse(),
            5 => page.updates.extend(page.updates.first().cloned()),
            6 => {
                page.sidecars = Some(proto::UpdateSidecars {
                    users: vec![proto::User::default()],
                    ..Default::default()
                });
            }
            7 => page.sidecars = Some(proto::UpdateSidecars::default()),
            _ => {}
        }
        page
    }

    fn random_write(&mut self) {
        if self.writes.is_empty() {
            return;
        }
        let index = self.pick(self.writes.len() as u32) as usize;
        let (op, write) = self.writes.remove(index);
        let result = match self.pick(14) {
            0 => StoreResult::Failed { permanent: false },
            1 => StoreResult::Failed { permanent: true },
            2 => StoreResult::Conflict {
                current: Cursor {
                    seq: i64::from(self.pick(12)),
                    date: EPOCH,
                },
            },
            3 => StoreResult::Done,
            _ => written(&write, self.pick(2) == 0),
        };
        self.input(Input::Stored(op, result));
    }

    /// The world behaves from here on: everything ends.
    fn heal(&mut self) {
        for input in [
            Input::SignedIn(true),
            Input::Network(true),
            Input::Foreground(true),
        ] {
            self.input(input);
        }
        for id in self.items.clone() {
            // Blocked work may wait forever, as it was told to.
            self.step(Step::Unblock(ItemId(id), None));
        }
        let until = self.now + 3_600_000;
        while self.now < until {
            if let Some(attempt) = self.attempt {
                self.input(Input::Ready {
                    attempt,
                    ordered: false,
                });
                self.input(Input::Heard(attempt));
                self.input(Input::Pong(attempt));
            }
            while let Some((call, request)) = self.sent.pop() {
                let date = EPOCH + self.now as i64 / 1_000;
                let mut result = self.result(&request);
                if let Some(proto::rpc_call::Input::GetUpdates(input)) = &request.input {
                    result.result = Some(proto::rpc_result::Result::GetUpdates(
                        proto::GetUpdatesResult {
                            seq: input.start_seq,
                            date,
                            r#final: Some(true),
                            result_type: proto::get_updates_result::ResultType::Empty as i32,
                            ..Default::default()
                        },
                    ));
                }
                self.input(Input::Answered(call, Ok(result)));
            }
            while let Some((op, write)) = self.writes.pop() {
                self.input(Input::Stored(op, written(&write, false)));
            }
            while let Some(item) = self.prepares.pop() {
                self.input(Input::Prepared(item, Some(self.request(item))));
            }
            while let Some(item) = self.applies.pop() {
                self.input(Input::Applied(item));
            }
            if self.calls.is_empty() && self.items.is_empty() {
                return;
            }
            self.wait(1_000);
        }
        panic!(
            "never ended: calls {:?}, items {:?}",
            self.calls, self.items
        );
    }
}

fn pick(rng: &mut SeededRng, below: u32) -> u32 {
    let rng: &mut dyn Rng = rng;
    rng.next_u32() % below
}

fn call() -> proto::RpcCall {
    proto::RpcCall {
        method: proto::Method::GetMe as i32,
        input: Some(proto::rpc_call::Input::GetMe(proto::GetMeInput::default())),
    }
}

fn written(write: &StoreOp, probe: bool) -> StoreResult {
    match write {
        StoreOp::Apply { through, .. } => StoreResult::Committed {
            cursor: *through,
            probe: false,
        },
        StoreOp::Repair { target, .. } => StoreResult::Committed {
            cursor: *target,
            probe,
        },
        StoreOp::Seed { cursor, .. } => StoreResult::Committed {
            cursor: *cursor,
            probe: false,
        },
        StoreOp::ApplyDirect { .. } | StoreOp::SaveCheckpoint { .. } => StoreResult::Done,
    }
}

fn bucket(rng: &mut SeededRng) -> BucketKey {
    let id = i64::from(pick(rng, 4)) + 1;
    match pick(rng, 5) {
        0 => BucketKey::User,
        1 => BucketKey::Space(id),
        2 => BucketKey::Chat(ChatPeer::User(id)),
        _ => BucketKey::Chat(ChatPeer::Chat(id)),
    }
}

/// An update of a random kind, one this build does not know included, with
/// random content: its bytes are made up and read back.
fn update(rng: &mut SeededRng, seq: i32) -> proto::Update {
    fn field(out: &mut Vec<u8>, number: u32, bytes: Option<&[u8]>, value: u32) {
        prost::encoding::encode_varint(
            u64::from(number << 3 | if bytes.is_some() { 2 } else { 0 }),
            out,
        );
        prost::encoding::encode_varint(bytes.map_or(value.into(), |bytes| bytes.len() as u64), out);
        out.extend(bytes.unwrap_or_default());
    }
    /// A message of a few small numbers and smaller messages.
    fn body(rng: &mut SeededRng, depth: u32) -> Vec<u8> {
        let mut out = Vec::new();
        for number in 1..=4 {
            match pick(rng, 5) {
                0 | 1 => field(&mut out, number, None, pick(rng, 6) + 1),
                2 | 3 if depth > 0 => field(&mut out, number, Some(&body(rng, depth - 1)), 0),
                _ => {}
            }
        }
        out
    }
    loop {
        // Messages are what most traffic is.
        let kind = if pick(rng, 3) == 0 {
            4
        } else {
            4 + pick(rng, 58)
        };
        let mut bytes = Vec::new();
        field(&mut bytes, kind, Some(&body(rng, 3)), 0);
        if let Ok(mut update) = proto::Update::decode(&bytes[..]) {
            update.seq = (seq > 0).then_some(seq);
            update.date = (pick(rng, 2) == 0).then(|| EPOCH + i64::from(pick(rng, 100)));
            return update;
        }
    }
}

fn run(seed: u64) -> String {
    let mut world = World::new(seed);
    world.input(Input::SignedIn(true));
    for _ in 0..STEPS {
        world.random_step();
    }
    world.heal();
    let script = world
        .core
        .finish(&format!("random-{seed}"))
        .expect("recorded");
    replay(&script).expect("a script replays");
    script
}

#[test]
fn random_runs_end_all_their_work() {
    let directory = std::env::var_os("TRACES").map(PathBuf::from);
    let seeds = std::env::var("SEEDS").map_or(400, |seeds| seeds.parse().expect("a number"));
    for seed in COMMITTED..COMMITTED + seeds {
        let script = run(seed);
        if let Some(directory) = &directory {
            std::fs::write(directory.join(format!("random-{seed}.json")), script)
                .expect("a written script");
        }
    }
}

#[test]
fn committed_random_runs_are_current() {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../conformance/realtime");
    for seed in 0..COMMITTED {
        commit(&directory.join(format!("random-{seed}.json")), &run(seed));
    }
}

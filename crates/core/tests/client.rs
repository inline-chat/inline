//! The composed core, one behavior a test. Every test is also a conformance
//! script: what it did and what came out is `conformance/realtime/<name>.json`,
//! which other implementations replay. After a deliberate change, rewrite them
//! with `UPDATE_TRACES=1 cargo test -p inline-core`.

#![allow(missing_docs)]

use inline_core::calls::{CallId, Class, Outcome, Replay};
use inline_core::client::{CallOptions, Config, Input, Output, WaitEnd};
use inline_core::link::{self, Attempt, Close, Why};
use inline_core::outbox::{Blocked, Ephemeral, Item, ItemId, Settlement};
use inline_core::sync::{
    Bootstrap, BucketKey, ChatPeer, Cursor, Problem, RepairReason, Restored, StoreOp, StoreResult,
};
use inline_core::testing::trace::{Step, Traced, commit, replay};
use inline_core::testing::{EPOCH, hint_for, update_for};
use inline_protocol::proto;
use inline_session::Instant;
use std::path::{Path, PathBuf};
use std::time::Duration;

const CHAT: BucketKey = BucketKey::Chat(ChatPeer::Chat(5));

fn directory() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../conformance/realtime")
}

struct Script {
    core: Traced,
    now: u64,
    out: Vec<Output>,
    deadline: Option<u64>,
}

impl Script {
    fn new(seed: u64) -> Self {
        Self::with(Config::default(), restored(), seed)
    }

    fn with(config: Config, restored: Restored, seed: u64) -> Self {
        Self {
            core: Traced::new(config, restored, Instant::ZERO, seed, true),
            now: 0,
            out: Vec::new(),
            deadline: None,
        }
    }

    /// Signed in, connected, and with nothing left to catch up on.
    fn online(seed: u64) -> Self {
        let mut script = Self::new(seed);
        script.input(Input::SignedIn(true));
        script.connect(1, false);
        script.input(Input::Heard(Attempt(1)));
        script.quiet();
        script
    }

    fn step(&mut self, step: Step) -> u64 {
        let id = self.core.step(Instant::from_millis(self.now), step);
        loop {
            match self.core.poll_output() {
                Output::Timeout(at) => {
                    self.deadline = at.map(Instant::as_millis);
                    return id.unwrap_or_default();
                }
                output => self.out.push(output),
            }
        }
    }

    fn input(&mut self, input: Input) {
        self.step(Step::Input(input));
    }

    /// Lets time pass, waking the core whenever it asked.
    fn wait(&mut self, millis: u64) {
        let until = self.now + millis;
        while let Some(at) = self.deadline.filter(|at| *at <= until) {
            self.now = at.max(self.now);
            self.input(Input::Timeout);
        }
        self.now = until;
    }

    fn connect(&mut self, attempt: u64, ordered: bool) {
        self.input(Input::Ready {
            attempt: Attempt(attempt),
            ordered,
        });
    }

    /// Answers sync until it has nothing left to ask, with nothing new.
    fn quiet(&mut self) {
        while let Some((call, request)) = self.sent_sync() {
            let reply = self.nothing_new(request);
            self.answer(call, reply);
            self.commit_all();
        }
    }

    /// The server's answer to sync when nothing happened.
    fn nothing_new(&self, request: proto::RpcCall) -> proto::rpc_result::Result {
        use proto::rpc_call::Input as Body;
        use proto::rpc_result::Result as Reply;
        let date = EPOCH + self.now as i64 / 1_000;
        match request.input {
            Some(Body::GetUpdatesState(_)) => {
                Reply::GetUpdatesState(proto::GetUpdatesStateResult {
                    date,
                    updates_found: Some(false),
                    seq: Some(0),
                })
            }
            Some(Body::GetUpdates(input)) => Reply::GetUpdates(proto::GetUpdatesResult {
                seq: input.start_seq,
                date,
                r#final: Some(true),
                result_type: proto::get_updates_result::ResultType::Empty as i32,
                ..Default::default()
            }),
            other => panic!("not a sync request: {other:?}"),
        }
    }

    fn sent_sync(&mut self) -> Option<(CallId, proto::RpcCall)> {
        let index = self.out.iter().position(|output| {
            matches!(output, Output::Send(_, request)
                if request.method == proto::Method::GetUpdates as i32
                    || request.method == proto::Method::GetUpdatesState as i32)
        })?;
        match self.out.remove(index) {
            Output::Send(call, request) => Some((call, request)),
            _ => None,
        }
    }

    fn answer(&mut self, call: CallId, result: proto::rpc_result::Result) {
        self.input(Input::Answered(
            call,
            Ok(proto::RpcResult {
                req_msg_id: 0,
                result: Some(result),
            }),
        ));
    }

    /// Commits every write that waits.
    fn commit_all(&mut self) {
        while let Some(index) = self
            .out
            .iter()
            .position(|output| matches!(output, Output::Store(..)))
        {
            let Output::Store(op, write) = self.out.remove(index) else {
                unreachable!()
            };
            let result = match write {
                StoreOp::Apply { through, .. } => StoreResult::Committed {
                    cursor: through,
                    probe: false,
                },
                StoreOp::Repair { target, .. } => StoreResult::Committed {
                    cursor: target,
                    probe: true,
                },
                StoreOp::Seed { cursor, .. } => StoreResult::Committed {
                    cursor,
                    probe: false,
                },
                StoreOp::ApplyDirect { .. } | StoreOp::SaveCheckpoint { .. } => StoreResult::Done,
            };
            self.input(Input::Stored(op, result));
        }
    }

    fn take(&mut self) -> Vec<Output> {
        std::mem::take(&mut self.out)
    }

    fn sends(&mut self) -> Vec<CallId> {
        self.take()
            .into_iter()
            .filter_map(|output| match output {
                Output::Send(call, _) => Some(call),
                _ => None,
            })
            .collect()
    }

    fn submit(&mut self, item: Item) -> ItemId {
        ItemId(self.step(Step::Submit(item)))
    }

    /// Prepares every item that is due and returns the calls that left.
    fn prepare(&mut self) -> Vec<CallId> {
        let mut sent = Vec::new();
        loop {
            let mut due = Vec::new();
            self.out.retain(|output| match output {
                Output::Prepare(item) => {
                    due.push(*item);
                    false
                }
                Output::Send(call, _) => {
                    sent.push(*call);
                    false
                }
                _ => true,
            });
            if due.is_empty() {
                return sent;
            }
            for item in due {
                self.input(Input::Prepared(item, Some(send_message(item.0))));
            }
        }
    }

    fn status(&self) -> link::Status {
        self.core.core().status().link
    }

    /// Writes the script down, or checks that it still says the same.
    fn finish(self, name: &str) {
        let script = self.core.finish(name).expect("recorded");
        replay(&script).expect("a script replays");
        commit(&directory().join(format!("{name}.json")), &script);
    }
}

fn restored() -> Restored {
    Restored {
        last_sync_date: EPOCH - 60,
        ..Restored::default()
    }
}

fn send_message(random_id: u64) -> proto::RpcCall {
    proto::RpcCall {
        method: proto::Method::SendMessage as i32,
        input: Some(proto::rpc_call::Input::SendMessage(
            proto::SendMessageInput {
                random_id: Some(random_id as i64),
                message: Some("hi".into()),
                ..Default::default()
            },
        )),
    }
}

fn get_me() -> proto::RpcCall {
    proto::RpcCall {
        method: proto::Method::GetMe as i32,
        input: Some(proto::rpc_call::Input::GetMe(Default::default())),
    }
}

fn me() -> proto::rpc_result::Result {
    proto::rpc_result::Result::GetMe(Default::default())
}

fn sent() -> proto::rpc_result::Result {
    proto::rpc_result::Result::SendMessage(Default::default())
}

fn error(code: i32, kind: proto::rpc_error::Code, retry_after: u32) -> proto::RpcError {
    proto::RpcError {
        error_code: kind as i32,
        code,
        message: String::new(),
        retry_after_seconds: retry_after as _,
        ..Default::default()
    }
}

fn read(timeout: Option<u64>) -> CallOptions {
    CallOptions {
        class: Class::Direct,
        replay: Replay::Read,
        timeout: timeout.map(Duration::from_millis),
    }
}

fn in_lane(lane: &str) -> Item {
    Item {
        lane: Some(lane.into()),
        replay: Replay::Safe,
        ..Item::default()
    }
}

#[test]
fn every_committed_script_replays() {
    let mut count = 0;
    for entry in std::fs::read_dir(directory()).expect("the scripts") {
        let path = entry.expect("a file").path();
        if path
            .extension()
            .is_some_and(|extension| extension == "json")
        {
            let script = std::fs::read_to_string(&path).expect("a script");
            replay(&script).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
            count += 1;
        }
    }
    assert!(count > 20, "only {count} scripts");
}

#[test]
fn a_call_made_offline_leaves_once_connected() {
    let mut s = Script::new(1);
    let call = CallId(s.step(Step::Call(get_me(), read(None))));
    assert!(s.take().is_empty(), "nobody is signed in");
    s.input(Input::SignedIn(true));
    assert!(matches!(
        s.take()[..],
        [Output::Open(Attempt(1)), Output::Status(_)]
    ));
    s.input(Input::Progress(Attempt(1)));
    s.connect(1, false);
    assert_eq!(s.sends()[0], call, "what somebody waits for goes first");
    s.input(Input::Acked(call));
    s.answer(call, me());
    assert!(s.take().iter().any(
        |output| matches!(output, Output::Finished(done, Outcome::Answered(Ok(_))) if *done == call)
    ));
    s.finish("call-made-offline");
}

#[test]
fn a_call_ends_at_its_deadline_whether_or_not_it_left() {
    let mut s = Script::online(2);
    s.take();
    let sent = CallId(s.step(Step::Call(get_me(), read(Some(5_000)))));
    s.wait(5_000);
    let out = s.take();
    assert!(
        out.iter()
            .any(|o| matches!(o, Output::Forget(call) if *call == sent))
    );
    assert!(out.iter().any(
        |o| matches!(o, Output::Finished(call, Outcome::Expired { sent: true }) if *call == sent)
    ));
    // A late answer is nobody's.
    s.answer(sent, me());
    assert!(!s.take().iter().any(|o| matches!(o, Output::Finished(..))));
    s.input(Input::Network(false));
    let waiting = CallId(s.step(Step::Call(get_me(), read(Some(1_000)))));
    s.wait(1_000);
    assert!(s.take().iter().any(
        |o| matches!(o, Output::Finished(call, Outcome::Expired { sent: false }) if *call == waiting)
    ));
    s.finish("call-deadlines");
}

#[test]
fn a_cancelled_call_is_forgotten() {
    let mut s = Script::online(3);
    s.take();
    let call = s.step(Step::Call(get_me(), read(None)));
    s.step(Step::CancelCall(CallId(call)));
    let out = s.take();
    assert!(out.iter().any(|o| matches!(o, Output::Forget(_))));
    assert!(
        out.iter()
            .any(|o| matches!(o, Output::Finished(_, Outcome::Cancelled { sent: true })))
    );
    s.finish("call-cancelled");
}

#[test]
fn a_silent_link_with_an_answer_due_is_replaced() {
    let mut s = Script::online(4);
    s.take();
    let call = CallId(s.step(Step::Call(get_me(), read(None))));
    s.wait(11_999);
    assert_eq!(s.status(), link::Status::Online);
    s.wait(1);
    let out = s.take();
    assert!(
        out.iter()
            .any(|o| matches!(o, Output::Close(Attempt(1), Why::Unresponsive)))
    );
    assert!(out.iter().any(|o| matches!(o, Output::Open(Attempt(2)))));
    // This wire cannot carry calls over; the read is asked again.
    s.input(Input::Released {
        call,
        transmitted: true,
    });
    s.connect(2, false);
    assert!(s.sends().contains(&call));
    s.finish("silent-link");
}

#[test]
fn an_idle_link_pings_and_a_pong_keeps_it() {
    let mut s = Script::online(5);
    s.take();
    s.wait(15_000);
    assert!(matches!(s.take()[..], [Output::Ping(Attempt(1))]));
    s.input(Input::Pong(Attempt(1)));
    s.input(Input::Heard(Attempt(1)));
    s.wait(14_999);
    assert!(s.take().is_empty());
    s.wait(1);
    assert!(matches!(s.take()[..], [Output::Ping(Attempt(1))]));
    s.wait(12_000);
    assert!(
        s.take()
            .iter()
            .any(|o| matches!(o, Output::Close(Attempt(1), Why::Unresponsive)))
    );
    s.finish("idle-ping");
}

#[test]
fn a_large_message_may_take_as_long_as_the_line_needs() {
    let mut s = Script::online(5);
    s.take();
    let call = CallId(s.step(Step::Call(get_me(), read(None))));
    // Its bytes leave slowly: neither its answer nor a pong can be here yet.
    for _ in 0..40 {
        s.wait(1_000);
        s.input(Input::Progress(Attempt(1)));
    }
    assert_eq!(s.status(), link::Status::Online);
    s.take();
    s.input(Input::Acked(call));
    assert!(matches!(s.take()[..], [Output::Ping(Attempt(1))]));
    s.wait(5_000);
    s.input(Input::Progress(Attempt(1)));
    s.wait(11_999);
    assert_eq!(s.status(), link::Status::Online);
    // Nothing leaves any more, and nothing comes.
    s.wait(1);
    assert!(
        s.take()
            .iter()
            .any(|o| matches!(o, Output::Close(Attempt(1), Why::Unresponsive)))
    );
    s.finish("slow-line");
}

#[test]
fn the_background_keeps_the_link_for_its_grace_and_for_held_work() {
    let mut s = Script::online(6);
    s.take();
    s.input(Input::Foreground(false));
    s.input(Input::Foreground(true));
    assert!(s.take().is_empty(), "a glance away changes nothing");
    s.input(Input::Foreground(false));
    s.input(Input::Hold(true));
    s.wait(25_000);
    s.input(Input::Heard(Attempt(1)));
    assert_eq!(s.status(), link::Status::Online, "something needs it");
    s.input(Input::Hold(false));
    assert!(
        s.take()
            .iter()
            .any(|o| matches!(o, Output::Close(Attempt(1), Why::NotWanted)))
    );
    s.input(Input::Foreground(true));
    assert!(
        s.take()
            .iter()
            .any(|o| matches!(o, Output::Open(Attempt(2))))
    );
    s.finish("background-grace");
}

#[test]
fn an_app_frozen_past_its_grace_comes_back_to_a_fresh_link() {
    let mut s = Script::online(7);
    s.take();
    s.input(Input::Foreground(false));
    s.now += 600_000;
    s.input(Input::Foreground(true));
    let out = s.take();
    assert!(
        out.iter()
            .any(|o| matches!(o, Output::Close(Attempt(1), Why::NotWanted)))
    );
    assert!(out.iter().any(|o| matches!(o, Output::Open(Attempt(2)))));
    s.finish("frozen-app");
}

#[test]
fn a_woken_machine_checks_its_link_quickly() {
    let mut s = Script::online(8);
    s.take();
    s.now += 3_600_000;
    s.input(Input::Wake);
    assert!(
        s.take()
            .iter()
            .any(|o| matches!(o, Output::Ping(Attempt(1))))
    );
    s.wait(2_000);
    let out = s.take();
    assert!(
        out.iter()
            .any(|o| matches!(o, Output::Close(Attempt(1), Why::Unresponsive)))
    );
    assert!(out.iter().any(|o| matches!(o, Output::Open(Attempt(2)))));
    s.finish("wake-from-sleep");
}

#[test]
fn network_changes_move_the_link() {
    let mut s = Script::online(9);
    s.take();
    s.input(Input::RouteChanged);
    let out = s.take();
    assert!(
        out.iter()
            .any(|o| matches!(o, Output::Close(Attempt(1), Why::RouteChanged)))
    );
    s.input(Input::RouteChanged);
    assert!(s.take().is_empty(), "the new attempt already uses it");
    s.input(Input::Network(false));
    assert_eq!(s.status(), link::Status::WaitingForNetwork);
    s.wait(300_000);
    assert!(!s.take().iter().any(|o| matches!(o, Output::Open(_))));
    s.input(Input::Network(true));
    assert!(s.take().iter().any(|o| matches!(o, Output::Open(_))));
    s.finish("network-changes");
}

#[test]
fn how_a_server_closes_decides_when_to_come_back() {
    let mut s = Script::online(10);
    let mut attempt = 1;
    for close in [
        Close::KeyLost,
        Close::Error,
        Close::Error,
        Close::Error,
        Close::Server(1001),
        Close::Server(1012),
        Close::Server(1013),
        Close::Server(4402),
    ] {
        s.take();
        s.input(Input::Closed(Attempt(attempt), close));
        while !s.out.iter().any(|o| matches!(o, Output::Open(_))) {
            let at = s.deadline.expect("it comes back");
            s.wait(at - s.now);
        }
        attempt += 1;
        s.input(Input::Progress(Attempt(attempt)));
        if close == Close::Server(1013) {
            s.connect(attempt, false);
            s.wait(10_000);
        }
    }
    s.wait(120_000);
    s.finish("server-closes");
}

#[test]
fn a_refused_call_is_sent_again_later() {
    let mut s = Script::online(11);
    s.take();
    let call = CallId(s.step(Step::Call(get_me(), read(None))));
    for _ in 0..5 {
        assert_eq!(s.sends(), [call]);
        s.input(Input::Refused(call));
        s.input(Input::Heard(Attempt(1)));
        s.wait(9_000);
        s.input(Input::Heard(Attempt(1)));
    }
    assert!(
        s.take()
            .iter()
            .any(|o| matches!(o, Output::Finished(_, Outcome::Refused)))
    );
    s.finish("call-refused");
}

#[test]
fn a_change_that_may_have_run_is_not_called_refused() {
    let mut s = Script::online(25);
    s.take();
    let mut call = |replay| {
        CallId(s.step(Step::Call(
            get_me(),
            CallOptions {
                replay,
                ..read(None)
            },
        )))
    };
    let (change, page) = (call(Replay::IfLost), call(Replay::Read));
    assert_eq!(s.sends(), [change, page]);
    s.input(Input::Closed(Attempt(1), Close::Error));
    for call in [change, page] {
        s.input(Input::Released {
            call,
            transmitted: true,
        });
    }
    s.wait(3_000);
    s.connect(2, false);
    s.quiet();
    for _ in 0..5 {
        for call in s.sends() {
            s.input(Input::Refused(call));
        }
        s.input(Input::Heard(Attempt(2)));
        s.wait(9_000);
        s.input(Input::Heard(Attempt(2)));
    }
    let ended = |call: CallId, end: fn(&Outcome<_>) -> bool| {
        let is_it =
            |o: &Output| matches!(o, Output::Finished(id, outcome) if *id == call && end(outcome));
        s.out.iter().any(is_it)
    };
    assert!(ended(change, |end| matches!(end, Outcome::Unknown)));
    assert!(ended(page, |end| matches!(end, Outcome::Refused)));
    s.finish("lost-then-refused");
}

#[test]
fn a_call_the_server_never_answers_does_not_hang() {
    let mut s = Script::online(12);
    s.take();
    let call = CallId(s.step(Step::Call(get_me(), read(None))));
    s.input(Input::Acked(call));
    // The link is fine: pings are answered.
    let mut attempt = 1;
    let mut ended = false;
    for _ in 0..40 {
        s.wait(5_000);
        for output in s.take() {
            match output {
                Output::Ping(at) => s.input(Input::Pong(at)),
                Output::Open(at) => {
                    attempt = at.0;
                    s.connect(attempt, false);
                    s.input(Input::Acked(call));
                }
                Output::Finished(done, outcome) => {
                    assert_eq!(done, call);
                    assert_eq!(outcome, Outcome::Unknown);
                    ended = true;
                }
                _ => {}
            }
        }
        s.input(Input::Heard(Attempt(attempt)));
        s.quiet();
    }
    assert!(attempt > 1, "another link was tried");
    assert!(ended);
    s.finish("call-never-answered");
}

#[test]
fn a_lane_goes_in_order_and_others_do_not_wait() {
    let mut s = Script::online(13);
    s.take();
    let first = s.submit(in_lane("a"));
    let second = s.submit(in_lane("a"));
    let other = s.submit(in_lane("b"));
    let sent_now = s.prepare();
    assert_eq!(sent_now.len(), 2, "one per lane");
    s.answer(sent_now[0], sent());
    let out = s.take();
    assert!(matches!(out[..], [Output::Apply(item, _)] if item == first));
    s.input(Input::Applied(first));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(item, Settlement::Done) if *item == first))
    );
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Prepare(item) if *item == second))
    );
    s.prepare();
    s.input(Input::Answered(
        sent_now[1],
        Err(error(400, proto::rpc_error::Code::BadRequest, 0)),
    ));
    assert!(s.out.iter().any(
        |o| matches!(o, Output::Settled(item, Settlement::Rejected(Err(_))) if *item == other)
    ));
    s.finish("lanes");
}

#[test]
fn an_ordered_server_gets_a_lane_without_waiting() {
    let mut s = Script::new(14);
    s.input(Input::SignedIn(true));
    s.connect(1, true);
    s.quiet();
    s.take();
    let mut item = in_lane("a");
    item.pipelined = true;
    for _ in 0..3 {
        s.submit(item.clone());
    }
    let calls = s.prepare();
    assert_eq!(calls.len(), 3);
    // Answers may come in any order; results are applied in theirs.
    s.answer(calls[2], sent());
    s.answer(calls[0], sent());
    s.answer(calls[1], sent());
    while let Some(item) = s.out.iter().find_map(|o| match o {
        Output::Apply(item, _) => Some(*item),
        _ => None,
    }) {
        s.out.retain(|o| !matches!(o, Output::Apply(..)));
        s.input(Input::Applied(item));
    }
    s.finish("pipelined-lane");
}

#[test]
fn lost_answers_repeat_safe_work_and_end_the_rest() {
    let mut s = Script::online(15);
    s.take();
    let safe = s.submit(in_lane("a"));
    let once = s.submit(Item::default());
    let calls = s.prepare();
    s.input(Input::Closed(Attempt(1), Close::Error));
    for call in &calls {
        s.input(Input::Released {
            call: *call,
            transmitted: true,
        });
    }
    s.wait(3_000);
    s.connect(2, false);
    s.quiet();
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(item, Settlement::Unknown) if *item == once))
    );
    assert!(
        !s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(item, _) if *item == safe))
    );
    assert_eq!(s.prepare(), [calls[0]], "the same call again");
    s.finish("lost-answers");
}

#[test]
fn a_server_that_keeps_losing_answers_is_not_asked_forever() {
    let mut s = Script::online(26);
    s.take();
    let asked = CallId(s.step(Step::Call(get_me(), read(None))));
    for _ in 0..2 {
        s.input(Input::Released {
            call: asked,
            transmitted: true,
        });
    }
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Finished(call, Outcome::Unknown) if *call == asked))
    );
    s.finish("answers-lost-on-a-live-link");
}

#[test]
fn work_that_may_have_left_before_a_crash_is_not_repeated_blindly() {
    let mut s = Script::new(16);
    let mut safe = in_lane("a");
    safe.maybe_sent = true;
    let once = Item {
        maybe_sent: true,
        ..Item::default()
    };
    let safe = s.submit(safe);
    let once = s.submit(once);
    s.input(Input::SignedIn(true));
    s.connect(1, false);
    s.quiet();
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(item, Settlement::Unknown) if *item == once))
    );
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Prepare(item) if *item == safe))
    );
    s.finish("restored-work");
}

#[test]
fn work_that_repeats_only_when_lost_ends_with_a_server_failure() {
    let mut s = Script::online(24);
    s.take();
    let lost = Item {
        replay: Replay::IfLost,
        maybe_sent: true,
        ..in_lane("a")
    };
    let lost = s.submit(lost);
    let next = s.submit(in_lane("a"));
    let calls = s.prepare();
    assert_eq!(calls.len(), 1, "one at a time in a lane");
    s.input(Input::Closed(Attempt(1), Close::Error));
    s.input(Input::Released {
        call: calls[0],
        transmitted: true,
    });
    s.wait(3_000);
    s.connect(2, false);
    s.quiet();
    assert_eq!(s.prepare(), [calls[0]], "its answer was lost");
    s.input(Input::Answered(
        calls[0],
        Err(error(500, proto::rpc_error::Code::InternalError, 0)),
    ));
    assert_eq!(s.prepare().len(), 1, "the next one does not wait");
    assert!(s.out.iter().any(
        |o| matches!(o, Output::Settled(item, Settlement::Rejected(Err(_))) if *item == lost)
    ));
    assert!(
        !s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(item, _) if *item == next))
    );
    s.finish("repeated-if-lost");
}

#[test]
fn a_busy_server_is_given_time() {
    let mut s = Script::online(17);
    s.take();
    let item = s.submit(in_lane("a"));
    let calls = s.prepare();
    s.input(Input::Answered(
        calls[0],
        Err(error(429, proto::rpc_error::Code::RateLimit, 7)),
    ));
    s.wait(6_999);
    assert!(s.prepare().is_empty());
    s.wait(1);
    let mut calls = s.prepare();
    let mut tries = 0;
    while let Some(call) = calls.pop() {
        s.input(Input::Answered(
            call,
            Err(error(500, proto::rpc_error::Code::InternalError, 0)),
        ));
        s.input(Input::Heard(Attempt(1)));
        for _ in 0..8 {
            s.wait(5_000);
            for output in s.take() {
                match output {
                    Output::Ping(at) => s.input(Input::Pong(at)),
                    other => s.out.push(other),
                }
            }
            s.input(Input::Heard(Attempt(1)));
            calls.extend(s.prepare());
            if s.out.iter().any(|o| matches!(o, Output::Settled(..))) {
                break;
            }
        }
        tries += 1;
        assert!(tries < 20, "it gives up");
    }
    assert!(s.out.iter().any(
        |o| matches!(o, Output::Settled(done, Settlement::Rejected(Err(_))) if *done == item)
    ));
    s.finish("busy-server");
}

#[test]
fn blocked_work_waits_for_what_it_needs() {
    let mut s = Script::online(18);
    s.take();
    let mut item = in_lane("new-chat");
    item.blocked = Some(Blocked {
        until: Some(Instant::from_millis(10_000)),
    });
    let freed = s.submit(item.clone());
    let stuck = s.submit(Item {
        lane: Some("other".into()),
        ..item.clone()
    });
    assert!(s.prepare().is_empty());
    s.step(Step::Unblock(freed, Some("chat-7".into())));
    assert_eq!(s.prepare().len(), 1);
    s.wait(10_000);
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(done, Settlement::Expired) if *done == stuck))
    );
    s.finish("blocked-work");
}

#[test]
fn work_that_never_ran_can_be_cancelled_and_work_that_may_have_cannot() {
    let mut s = Script::online(19);
    s.take();
    let first = s.submit(in_lane("a"));
    let second = s.submit(in_lane("a"));
    let read = s.submit(Item {
        replay: Replay::Read,
        ..Item::default()
    });
    let calls = s.prepare();
    assert_eq!(s.step(Step::CancelItem(first)), 0);
    assert_eq!(s.step(Step::CancelItem(second)), 1);
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(done, Settlement::Cancelled) if *done == second))
    );
    // The host could not build this one.
    let third = s.submit(in_lane("b"));
    s.input(Input::Prepared(third, None));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(done, Settlement::Unprepared) if *done == third))
    );
    // The connection goes, and with it both answers. The first one may have run,
    // and only the answer to another try tells what became of it. The read
    // changed nothing.
    s.input(Input::Closed(Attempt(1), Close::Error));
    for call in &calls {
        s.input(Input::Released {
            call: *call,
            transmitted: true,
        });
    }
    s.take();
    assert_eq!(s.step(Step::CancelItem(first)), 0);
    assert_eq!(s.step(Step::CancelItem(read)), 1);
    s.wait(3_000);
    s.connect(2, false);
    s.quiet();
    assert_eq!(s.prepare(), [calls[0]]);
    // Nor do later tries that did not run.
    let busy = Err(error(429, proto::rpc_error::Code::RateLimit, 1));
    s.input(Input::Answered(calls[0], busy));
    assert_eq!(s.step(Step::CancelItem(first)), 0);
    s.wait(1_000);
    let again = s.prepare();
    s.input(Input::Refused(again[0]));
    assert_eq!(s.step(Step::CancelItem(first)), 0);
    assert!(!s.out.iter().any(|o| matches!(o, Output::Unsent(_))));
    s.wait(1_500);
    let again = s.prepare();
    s.answer(again[0], sent());
    s.input(Input::Applied(first));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(done, Settlement::Done) if *done == first))
    );
    s.finish("cancelled-work");
}

#[test]
fn work_that_never_ran_is_prepared_again() {
    let mut s = Script::online(27);
    s.take();
    let unsent = |s: &mut Script, item| {
        let told: Vec<ItemId> = s
            .take()
            .into_iter()
            .filter_map(|output| match output {
                Output::Unsent(item) => Some(item),
                _ => None,
            })
            .collect();
        assert_eq!(told, [item]);
    };
    let edit = s.submit(Item::default());
    let calls = s.prepare();
    // The connection was gone before its bytes left.
    s.input(Input::Closed(Attempt(1), Close::Error));
    s.input(Input::Released {
        call: calls[0],
        transmitted: false,
    });
    unsent(&mut s, edit);
    s.wait(3_000);
    s.connect(2, false);
    s.quiet();
    // A server that is busy for a while refuses it more often than a call is
    // tried again.
    for _ in 0..8 {
        let calls = s.prepare();
        assert_eq!(calls.len(), 1, "prepared, so recorded, before each try");
        s.input(Input::Refused(calls[0]));
        unsent(&mut s, edit);
        while !s.out.iter().any(|o| matches!(o, Output::Prepare(_))) {
            s.wait(5_000);
            s.input(Input::Heard(Attempt(2)));
        }
    }
    let calls = s.prepare();
    s.answer(calls[0], me());
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Apply(item, _) if *item == edit))
    );
    s.finish("unsent-work");
}

#[test]
fn work_that_no_connection_took_is_known_not_to_have_run() {
    let mut s = Script::online(38);
    for _ in 0..48 {
        s.step(Step::Call(get_me(), read(None)));
    }
    s.take();
    let edits: Vec<ItemId> = (0..14).map(|_| s.submit(Item::default())).collect();
    // 60 calls fit a connection: twelve edits left, one waits for its turn, and
    // one is being prepared.
    for edit in &edits[..13] {
        s.input(Input::Prepared(*edit, Some(send_message(edit.0))));
    }
    assert_eq!(s.sends().len(), 12);
    let unsent = |s: &mut Script| -> Vec<ItemId> {
        let told = |output| match output {
            Output::Unsent(item) => Some(item),
            _ => None,
        };
        s.take().into_iter().filter_map(told).collect()
    };
    s.input(Input::Closed(Attempt(1), Close::Error));
    assert_eq!(unsent(&mut s), [edits[12]]);
    s.input(Input::Prepared(edits[13], Some(send_message(edits[13].0))));
    assert_eq!(unsent(&mut s), [edits[13]]);
    s.finish("work-no-connection-took");
}

#[test]
fn a_first_snapshot_does_not_hold_up_a_chat_that_somebody_opens() {
    let mut config = Config::default();
    config.sync.bootstrap = Bootstrap::Snapshot;
    let mut s = Script::with(config, Restored::default(), 39);
    s.input(Input::SignedIn(true));
    s.connect(1, false);
    let (call, _) = s.sent_sync().expect("the position");
    s.answer(
        call,
        proto::rpc_result::Result::GetUpdatesState(proto::GetUpdatesStateResult {
            date: EPOCH,
            updates_found: Some(false),
            seq: Some(12),
        }),
    );
    s.store();
    s.input(Input::Updates(vec![hint_for(CHAT, 5)]));
    assert!(s.sent_sync().is_none(), "the snapshot has it");
    for seq in [5, 9] {
        s.step(Step::Reach(CHAT, seq, None));
    }
    // The server shows the update only at the seventh try.
    for tries in 0.. {
        assert!(tries < 20, "it asks on");
        let Some((call, request)) = s.sent_sync() else {
            s.wait(1_000);
            continue;
        };
        let Some(proto::rpc_call::Input::GetUpdates(input)) = &request.input else {
            panic!("{request:?}");
        };
        let reply = if tries < 7 {
            s.nothing_new(request)
        } else {
            proto::rpc_result::Result::GetUpdates(proto::GetUpdatesResult {
                updates: (input.start_seq + 1..=input.seq_end)
                    .map(|seq| update_for(CHAT, seq, EPOCH))
                    .collect(),
                seq: input.seq_end,
                date: EPOCH,
                r#final: Some(true),
                result_type: proto::get_updates_result::ResultType::Slice as i32,
                ..Default::default()
            })
        };
        s.answer(call, reply);
        s.commit_all();
        if s.core.core().cursor(CHAT).seq == 9 {
            break;
        }
    }
    s.finish("first-snapshot-with-an-open-chat");
}

#[test]
fn work_worth_sending_only_now_is_dropped_when_it_cannot() {
    let mut s = Script::online(20);
    s.take();
    let typing = |at: u64| Item {
        ephemeral: Some(Ephemeral {
            key: Some("typing".into()),
            expires_at: Instant::from_millis(at + 5_000),
        }),
        ..Item::default()
    };
    let sent = s.submit(typing(0));
    assert_eq!(s.prepare().len(), 1);
    s.input(Input::Network(false));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(item, _) if *item == sent))
    );
    let offline = s.submit(typing(0));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(item, Settlement::Expired) if *item == offline))
    );
    s.finish("ephemeral-work");
}

#[test]
fn a_result_is_done_when_its_updates_are_durable() {
    let mut s = Script::online(21);
    s.take();
    let update = update_for(CHAT, 1, EPOCH);
    let wait = s.step(Step::Apply(vec![update], Some(Duration::from_secs(20))));
    assert!(!s.out.iter().any(|o| matches!(o, Output::Reached(..))));
    s.commit_all();
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Reached(done, WaitEnd::Reached) if done.0 == wait))
    );
    // An update without a sequence has only its write to wait for.
    let direct = proto::Update {
        seq: None,
        date: None,
        update: Some(proto::update::Update::UpdateUserStatus(Default::default())),
    };
    let wait = s.step(Step::Apply(vec![direct.clone()], None));
    let (op, _) = s.store();
    s.input(Input::Stored(op, StoreResult::Done));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Reached(done, WaitEnd::Reached) if done.0 == wait))
    );
    // One that could not be written is looked for instead.
    s.take();
    s.step(Step::Apply(vec![direct], None));
    let (op, _) = s.store();
    s.input(Input::Stored(op, StoreResult::Failed { permanent: false }));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Reached(_, WaitEnd::Lost)))
    );
    assert!(s.sent_sync().is_some());
    s.finish("result-updates");
}

impl Script {
    fn store(&mut self) -> (inline_core::sync::OpId, StoreOp) {
        let index = self
            .out
            .iter()
            .position(|output| matches!(output, Output::Store(..)))
            .expect("a write");
        match self.out.remove(index) {
            Output::Store(op, write) => (op, write),
            _ => unreachable!(),
        }
    }
}

#[test]
fn waiting_for_a_chat_to_catch_up_ends_one_way_or_another() {
    let mut s = Script::online(22);
    s.take();
    let expires = s.step(Step::Reach(CHAT, 3, Some(Duration::from_secs(2))));
    let (call, _) = s.sent_sync().expect("it fetches");
    s.input(Input::Heard(Attempt(1)));
    s.wait(2_000);
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Reached(done, WaitEnd::Expired) if done.0 == expires))
    );
    let lost = s.step(Step::Reach(CHAT, 3, None));
    s.input(Input::Answered(
        call,
        Err(error(400, proto::rpc_error::Code::PeerIdInvalid, 0)),
    ));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Reached(done, WaitEnd::Lost) if done.0 == lost))
    );
    let already = s.step(Step::Reach(CHAT, 0, None));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Reached(done, WaitEnd::Reached) if done.0 == already))
    );
    s.step(Step::Retire(CHAT));
    s.finish("waiting-for-a-chat");
}

#[test]
fn a_new_account_loads_a_snapshot_then_follows() {
    let mut config = Config::default();
    config.sync.bootstrap = Bootstrap::Snapshot;
    let mut s = Script::with(config, Restored::default(), 23);
    s.input(Input::SignedIn(true));
    s.connect(1, false);
    // Something happens before the snapshot is in: it waits.
    s.input(Input::Updates(vec![update_for(CHAT, 40, EPOCH)]));
    let (call, _) = s.sent_sync().expect("the position");
    assert!(s.sent_sync().is_none(), "and nothing else");
    s.answer(
        call,
        proto::rpc_result::Result::GetUpdatesState(proto::GetUpdatesStateResult {
            date: EPOCH,
            updates_found: Some(false),
            seq: Some(12),
        }),
    );
    let (op, write) = s.store();
    assert!(matches!(
        write,
        StoreOp::Repair { bucket: BucketKey::User, reason: RepairReason::Bootstrap, target, .. }
            if target.seq == 12
    ));
    // The snapshot brought the chat along.
    s.step(Step::DirectChat(77, 7));
    s.step(Step::Moved(
        CHAT,
        Cursor {
            seq: 39,
            date: EPOCH,
        },
    ));
    s.input(Input::Stored(
        op,
        StoreResult::Committed {
            cursor: Cursor {
                seq: 12,
                date: EPOCH,
            },
            probe: true,
        },
    ));
    s.commit_all();
    s.quiet();
    assert_eq!(s.core.core().cursor(CHAT).seq, 40);
    assert_eq!(s.core.core().last_sync_date(), EPOCH - 15);
    assert!(!s.core.core().status().catching_up);
    s.finish("new-account");
}

#[test]
fn a_new_sign_in_can_start_at_the_present() {
    let mut s = Script::with(Config::default(), Restored::default(), 24);
    s.step(Step::SeedCurrent);
    s.input(Input::SignedIn(true));
    s.connect(1, false);
    let (call, _) = s.sent_sync().expect("the position");
    s.answer(
        call,
        proto::rpc_result::Result::GetUpdatesState(proto::GetUpdatesStateResult {
            date: EPOCH,
            updates_found: Some(false),
            seq: Some(900),
        }),
    );
    s.commit_all();
    s.quiet();
    assert_eq!(s.core.core().cursor(BucketKey::User).seq, 900);
    s.step(Step::Discover);
    s.quiet();
    s.finish("start-at-the-present");
}

#[test]
fn a_process_that_only_makes_calls_does_not_sync() {
    let mut config = Config::default();
    config.sync.enabled = false;
    let mut s = Script::with(config, Restored::default(), 26);
    s.input(Input::SignedIn(true));
    s.connect(1, false);
    s.input(Input::Heard(Attempt(1)));
    s.input(Input::Updates(vec![update_for(CHAT, 1, 1)]));
    assert!(s.sent_sync().is_none());
    s.take();
    let call = CallId(s.step(Step::Call(get_me(), read(None))));
    assert_eq!(s.sends(), [call]);
    s.finish("calls-without-sync");
}

#[test]
fn live_updates_do_not_shorten_the_wait_the_server_asked_for() {
    let mut s = Script::online(27);
    s.take();
    // Something may be missing: ask, and be told to wait.
    s.step(Step::Reach(CHAT, 3, None));
    let (call, _) = s.sent_sync().expect("a fetch");
    s.input(Input::Answered(
        call,
        Err(error(429, proto::rpc_error::Code::RateLimit, 20)),
    ));
    s.input(Input::Updates(vec![update_for(CHAT, 1, EPOCH)]));
    s.commit_all();
    assert_eq!(s.core.core().cursor(CHAT).seq, 1);
    assert!(s.sent_sync().is_none());
    s.wait(10_000);
    s.input(Input::Heard(Attempt(1)));
    s.wait(9_999);
    s.input(Input::Heard(Attempt(1)));
    assert!(s.sent_sync().is_none());
    s.wait(1);
    assert!(s.sent_sync().is_some());
    s.finish("wait-asked-for");
}

#[test]
fn a_live_update_that_refers_to_something_missing_is_fetched_with_it() {
    let mut s = Script::online(28);
    s.take();
    s.input(Input::Updates(vec![update_for(CHAT, 1, EPOCH)]));
    let (op, write) = s.store();
    assert!(matches!(write, StoreOp::Apply { .. }));
    s.input(Input::Stored(op, StoreResult::Failed { permanent: true }));
    let page = || {
        proto::rpc_result::Result::GetUpdates(proto::GetUpdatesResult {
            seq: 1,
            date: EPOCH,
            r#final: Some(true),
            result_type: proto::get_updates_result::ResultType::Slice as i32,
            updates: vec![update_for(CHAT, 1, EPOCH)],
            sidecars: Some(proto::UpdateSidecars {
                users: vec![proto::User {
                    id: 9,
                    ..Default::default()
                }],
                ..Default::default()
            }),
            ..Default::default()
        })
    };
    let (call, _) = s.sent_sync().expect("a page, at once");
    s.answer(call, page());
    // Not even so: only now is the chat rebuilt.
    let (op, write) = s.store();
    assert!(matches!(
        write,
        StoreOp::Apply {
            sidecars: Some(_),
            ..
        }
    ));
    s.input(Input::Stored(op, StoreResult::Failed { permanent: true }));
    s.input(Input::Heard(Attempt(1)));
    s.wait(2_000);
    let (op, write) = s.store();
    assert!(matches!(write, StoreOp::Repair { target, .. } if target.seq == 1));
    s.input(Input::Stored(
        op,
        StoreResult::Committed {
            cursor: Cursor {
                seq: 1,
                date: EPOCH,
            },
            probe: false,
        },
    ));
    s.quiet();
    assert!(!s.core.core().status().catching_up);
    s.finish("missing-reference");
}

#[test]
fn work_worth_sending_only_now_is_dropped_while_the_server_is_busy() {
    let mut s = Script::online(29);
    s.take();
    let focus = |at: u64| Item {
        ephemeral: Some(Ephemeral {
            key: Some("focus".into()),
            expires_at: Instant::from_millis(at),
        }),
        ..Item::default()
    };
    let busy = |s: &mut Script, call| {
        s.input(Input::Answered(
            call,
            Err(error(429, proto::rpc_error::Code::RateLimit, 40)),
        ));
    };
    let old = s.submit(focus(30_000));
    let call = s.prepare()[0];
    busy(&mut s, call);
    let new = s.submit(focus(31_000));
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(item, Settlement::Cancelled) if *item == old))
    );
    let call = s.prepare()[0];
    busy(&mut s, call);
    for _ in 0..4 {
        s.wait(8_000);
        s.input(Input::Heard(Attempt(1)));
    }
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Settled(item, Settlement::Expired) if *item == new))
    );
    s.finish("busy-server-short-lived-work");
}

#[test]
fn a_missed_page_is_fetched_and_live_updates_continue_after_it() {
    let mut s = Script::online(25);
    s.take();
    s.input(Input::Updates(vec![hint_for(CHAT, 3)]));
    s.input(Input::Updates(vec![update_for(CHAT, 4, EPOCH)]));
    let (call, _) = s.sent_sync().expect("a fetch");
    s.answer(
        call,
        proto::rpc_result::Result::GetUpdates(proto::GetUpdatesResult {
            seq: 3,
            date: EPOCH,
            r#final: Some(true),
            result_type: proto::get_updates_result::ResultType::Slice as i32,
            updates: (1..=3).map(|seq| update_for(CHAT, seq, EPOCH)).collect(),
            ..Default::default()
        }),
    );
    s.commit_all();
    assert_eq!(s.core.core().cursor(CHAT).seq, 4);
    s.finish("missed-page");
}

#[test]
fn an_edit_the_page_leaves_out_does_not_contradict_it() {
    use proto::update::Update;
    let mut s = Script::online(40);
    s.take();
    let edit = |seq: i64, id: i64| {
        let mut update = update_for(CHAT, seq, EPOCH);
        let Some(Update::NewMessage(new)) = update.update.take() else {
            unreachable!()
        };
        let message = new.message.map(|message| proto::Message { id, ..message });
        update.update = Some(Update::EditMessage(proto::UpdateEditMessage { message }));
        update
    };
    let left_out = |seq: i64| proto::Update {
        update: Some(Update::ChatSkipPts(proto::UpdateChatSkipPts { chat_id: 5 })),
        ..update_for(CHAT, seq, EPOCH)
    };
    let conflict = |s: &Script| {
        s.out.iter().any(|o| {
            matches!(
                o,
                Output::Problem {
                    problem: Problem::LiveConflict,
                    ..
                }
            )
        })
    };
    let page = |updates: Vec<proto::Update>| {
        proto::rpc_result::Result::GetUpdates(proto::GetUpdatesResult {
            seq: updates.last().and_then(|update| update.seq).unwrap().into(),
            date: EPOCH,
            r#final: Some(true),
            result_type: proto::get_updates_result::ResultType::Slice as i32,
            updates,
            ..Default::default()
        })
    };
    // The first change is missed. Of two edits the server sends the last.
    s.input(Input::Updates(vec![edit(2, 7), edit(3, 7)]));
    s.wait(300);
    let (call, _) = s.sent_sync().expect("a fetch");
    s.answer(
        call,
        page(vec![update_for(CHAT, 1, EPOCH), left_out(2), edit(3, 7)]),
    );
    assert!(!conflict(&s));
    s.commit_all();
    assert_eq!(s.core.core().cursor(CHAT).seq, 3);
    // An edit of another message is still a contradiction.
    s.input(Input::Updates(vec![edit(5, 7)]));
    s.wait(300);
    let (call, _) = s.sent_sync().expect("a fetch");
    s.answer(call, page(vec![left_out(4), edit(5, 8)]));
    assert!(conflict(&s));
    s.commit_all();
    assert_eq!(s.core.core().cursor(CHAT).seq, 5);
    s.finish("edit-left-out");
}

#[test]
fn a_button_press_runs_in_order_with_what_only_its_live_copy_says() {
    use proto::update::Update;
    const ME: BucketKey = BucketKey::User;
    let mut s = Script::online(41);
    s.take();
    let press = |seq: i64, secret: Option<&str>| proto::Update {
        update: Some(Update::MessageActionInvoked(
            proto::UpdateMessageActionInvoked {
                interaction_id: seq,
                form: Some(proto::MessageFormSubmission {
                    values: vec![proto::MessageFormValue {
                        redacted: secret.is_none(),
                        value: secret
                            .map(|text| proto::message_form_value::Value::Text(text.to_owned())),
                        ..Default::default()
                    }],
                }),
                ..Default::default()
            },
        )),
        ..update_for(ME, seq, EPOCH)
    };
    let written = |s: &mut Script| match s.store() {
        (
            op,
            StoreOp::Apply {
                updates, through, ..
            },
        ) => {
            s.input(Input::Stored(
                op,
                StoreResult::Committed {
                    cursor: through,
                    probe: false,
                },
            ));
            updates
        }
        (_, other) => panic!("{other:?}"),
    };
    // In turn, it is applied as it came and moves the account's position.
    s.input(Input::Updates(vec![press(1, Some("a"))]));
    assert_eq!(written(&mut s), [press(1, Some("a"))]);
    assert_eq!(s.core.core().cursor(ME).seq, 1);
    // Across a gap, the server's own copy has no secrets.
    s.input(Input::Updates(vec![press(3, Some("b"))]));
    s.wait(300);
    let (call, _) = s.sent_sync().expect("a fetch");
    s.answer(
        call,
        proto::rpc_result::Result::GetUpdates(proto::GetUpdatesResult {
            seq: 4,
            date: EPOCH,
            r#final: Some(true),
            result_type: proto::get_updates_result::ResultType::Slice as i32,
            updates: vec![update_for(ME, 2, EPOCH), press(3, None), press(4, None)],
            ..Default::default()
        }),
    );
    assert!(!s.out.iter().any(|o| matches!(o, Output::Problem { .. })));
    assert_eq!(
        written(&mut s),
        [
            update_for(ME, 2, EPOCH),
            press(3, Some("b")),
            press(4, None)
        ]
    );
    assert_eq!(s.core.core().cursor(ME).seq, 4);
    s.finish("button-press");
}

#[test]
fn a_store_that_works_again_starts_its_retries_over() {
    let mut s = Script::online(33);
    s.take();
    let mut delays = Vec::new();
    for seq in 1..=8 {
        s.input(Input::Updates(vec![update_for(CHAT, seq, EPOCH)]));
        let (op, _) = s.store();
        let failed_at = s.now;
        s.input(Input::Stored(op, StoreResult::Failed { permanent: false }));
        while !s.out.iter().any(|o| matches!(o, Output::Store(..))) {
            s.input(Input::Heard(Attempt(1)));
            s.wait(100);
        }
        delays.push(s.now - failed_at);
        s.commit_all();
        assert_eq!(s.core.core().cursor(CHAT).seq, seq);
        s.take();
    }
    // Each was a first failure: none waits longer for those before it.
    assert!(delays.iter().all(|delay| *delay <= 1_300), "{delays:?}");
    s.finish("store-retries-start-over");
}

impl Script {
    /// Goes to the next deadline and checks that it was worth waking for:
    /// whatever is due now must be done, not asked about again.
    fn wake(&mut self) {
        self.now = self.deadline.expect("a deadline").max(self.now);
        self.input(Input::Timeout);
        assert!(
            self.deadline.is_none_or(|at| at > self.now),
            "asked to be woken at once, at {}",
            self.now
        );
    }
}

#[test]
fn a_retry_without_a_free_place_waits_for_one() {
    let mut s = Script::online(34);
    s.take();
    let call = |s: &mut Script| CallId(s.step(Step::Call(get_me(), read(None))));
    let first = call(&mut s);
    let others: Vec<_> = (0..48).map(|_| call(&mut s)).collect();
    assert_eq!(s.sends().len(), 48, "all places are taken");
    s.input(Input::Refused(first));
    assert_eq!(s.sends(), [others[47]], "its place goes to the next");
    s.wake();
    s.input(Input::Heard(Attempt(1)));
    assert!(s.sends().is_empty());
    s.answer(others[0], me());
    assert_eq!(s.sends(), [first], "a free place is used at once");
    s.finish("retry-without-a-place");
}

#[test]
fn queued_work_that_is_due_again_waits_for_a_free_place() {
    let mut s = Script::online(35);
    s.take();
    let items: Vec<_> = (0..33)
        .map(|index| s.submit(in_lane(&format!("chat {index}"))))
        .collect();
    let calls = s.prepare();
    assert_eq!(calls.len(), 32, "all places are taken");
    s.input(Input::Answered(
        calls[0],
        Err(error(500, proto::rpc_error::Code::InternalError, 0)),
    ));
    let last = s.prepare();
    assert_eq!(last.len(), 1, "its place goes to the next");
    s.wake();
    s.input(Input::Heard(Attempt(1)));
    assert!(s.prepare().is_empty());
    s.answer(calls[1], sent());
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Prepare(item) if *item == items[0])),
        "a free place is used at once"
    );
    s.finish("queued-retry-without-a-place");
}

#[test]
fn asking_again_forgets_the_time_it_waited_for() {
    let mut s = Script::online(36);
    s.take();
    s.step(Step::Discover);
    let (call, _) = s.sent_sync().expect("the position");
    s.input(Input::Answered(
        call,
        Err(error(500, proto::rpc_error::Code::InternalError, 0)),
    ));
    // The machine is late: what comes first after the wait is not the timeout.
    s.now += 5_000;
    s.input(Input::Heard(Attempt(1)));
    s.step(Step::Discover);
    s.step(Step::Discover);
    assert!(s.sent_sync().is_some());
    assert!(s.deadline.is_none_or(|at| at > s.now));
    s.finish("discover-late");
}

#[test]
fn a_new_account_is_loaded_even_if_its_cursor_moves_meanwhile() {
    let mut config = Config::default();
    config.sync.bootstrap = Bootstrap::Snapshot;
    let mut s = Script::with(config, Restored::default(), 37);
    s.input(Input::SignedIn(true));
    s.connect(1, false);
    let (call, _) = s.sent_sync().expect("the position");
    s.answer(
        call,
        proto::rpc_result::Result::GetUpdatesState(proto::GetUpdatesStateResult {
            date: EPOCH,
            updates_found: Some(false),
            seq: Some(12),
        }),
    );
    let at = |seq| Cursor { seq, date: EPOCH };
    for (result, expected, target) in [
        (StoreResult::Conflict { current: at(3) }, 3, 12),
        (StoreResult::Conflict { current: at(15) }, 15, 15),
        (StoreResult::Failed { permanent: true }, 15, 15),
    ] {
        let (op, _) = s.store();
        s.input(Input::Stored(op, result));
        assert!(!s.out.iter().any(|o| matches!(o, Output::Store(..))));
        while !s.out.iter().any(|o| matches!(o, Output::Store(..))) {
            s.input(Input::Heard(Attempt(1)));
            s.wait(100);
        }
        assert!(matches!(
            s.out.iter().find(|o| matches!(o, Output::Store(..))),
            Some(Output::Store(_, StoreOp::Repair {
                bucket: BucketKey::User, reason: RepairReason::Bootstrap, expected: from, target: to,
            })) if from.seq == expected && to.seq == target
        ));
    }
    s.commit_all();
    s.quiet();
    assert_eq!(s.core.core().cursor(BucketKey::User).seq, 15);
    assert!(s.core.core().last_sync_date() > 0);
    s.finish("new-account-conflict");
}

#[test]
fn an_account_that_could_not_be_rebuilt_is_rebuilt_on_the_next_connection() {
    const AHEAD: i64 = EPOCH + 10_000;
    let start = Restored {
        last_sync_date: AHEAD,
        ..Restored::default()
    };
    let mut s = Script::with(Config::default(), start, 40);
    s.input(Input::SignedIn(true));
    let refusals = [
        StoreResult::Failed { permanent: true },
        StoreResult::Conflict {
            current: Cursor {
                seq: 4,
                date: EPOCH,
            },
        },
    ];
    for (attempt, result) in (1..).zip(refusals) {
        s.connect(attempt, false);
        let (call, _) = s.sent_sync().expect("the position");
        s.answer(
            call,
            proto::rpc_result::Result::GetUpdatesState(proto::GetUpdatesStateResult {
                date: EPOCH,
                updates_found: Some(false),
                seq: Some(3),
            }),
        );
        // The page it asked for at first comes before the rebuild.
        let (call, request) = s.sent_sync().expect("a page");
        let page = s.nothing_new(request);
        s.answer(call, page);
        let (op, write) = s.store();
        assert!(matches!(
            write,
            StoreOp::Repair {
                reason: RepairReason::ServerRewound,
                ..
            }
        ));
        s.input(Input::Stored(op, result));
        s.quiet();
        s.wait(5_000);
        s.quiet();
        // A lower date would say that it was rebuilt.
        assert_eq!(s.core.core().last_sync_date(), AHEAD);
        s.take();
        s.input(Input::Closed(Attempt(attempt), Close::Error));
        s.wait(2_000);
        let next = Attempt(attempt + 1);
        assert!(
            s.take()
                .iter()
                .any(|o| matches!(o, Output::Open(to) if *to == next))
        );
    }
    s.connect(3, false);
    s.quiet();
    assert!(s.core.core().last_sync_date() < AHEAD);
    s.finish("rewind-refused");
}

#[test]
fn a_call_kept_for_the_next_link_is_not_stuck_while_there_is_none() {
    let mut s = Script::online(38);
    s.take();
    let options = CallOptions {
        class: Class::Direct,
        replay: Replay::Once,
        timeout: None,
    };
    let call = CallId(s.step(Step::Call(send_message(1), options)));
    assert_eq!(s.sends(), [call]);
    // The wire keeps its calls for the next link, so it releases nothing. For
    // two minutes no attempt gets through.
    s.input(Input::Closed(Attempt(1), Close::Error));
    let mut attempt = 1;
    while s.now < 120_000 {
        s.wait(1_000);
        while let Some(index) = s.out.iter().position(|o| matches!(o, Output::Open(_))) {
            attempt += 1;
            s.out.remove(index);
            s.input(Input::Closed(Attempt(attempt), Close::Error));
        }
    }
    assert!(attempt > 10);
    assert!(!s.out.iter().any(|o| matches!(o, Output::Finished(..))));
    s.wait(10_000);
    attempt += 1;
    s.connect(attempt, false);
    s.input(Input::Heard(Attempt(attempt)));
    s.answer(call, sent());
    assert!(
        s.out
            .iter()
            .any(|o| matches!(o, Output::Finished(done, Outcome::Answered(_)) if *done == call))
    );
    s.finish("kept-call-offline");
}

#[test]
fn a_wait_for_two_chats_forgets_the_one_it_reached() {
    const OTHER: BucketKey = BucketKey::Chat(ChatPeer::Chat(6));
    let mut s = Script::online(39);
    s.take();
    let wait = s.step(Step::Apply(
        vec![update_for(CHAT, 1, EPOCH), update_for(OTHER, 2, EPOCH)],
        None,
    ));
    s.commit_all();
    assert_eq!(s.core.core().cursor(CHAT).seq, 1);
    let ended = |s: &Script| {
        s.out.iter().find_map(|o| match o {
            Output::Reached(done, end) if done.0 == wait => Some(*end),
            _ => None,
        })
    };
    s.step(Step::Retire(CHAT));
    assert_eq!(ended(&s), None, "the other chat is still on its way");
    s.input(Input::Updates(vec![update_for(OTHER, 1, EPOCH)]));
    s.commit_all();
    assert_eq!(ended(&s), Some(WaitEnd::Reached));
    s.finish("wait-for-two-chats");
}

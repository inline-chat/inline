//! Recorded runs of a [`Core`], as JSON any implementation can replay.
//!
//! A trace is a configuration, a seed, and a list of steps. Each step is one
//! thing done to the core and exactly the outputs polled before the next step.
//! An implementation conforms when replaying the steps gives the same outputs.
//! The format is described in `conformance/realtime/README.md`.

use crate::calls::{CallId, Class, Outcome, Replay};
use crate::client::{Answer, CallOptions, Config, Core, Input, Output, Status, WaitEnd, WaitId};
use crate::link::{self, Attempt, Close, Why};
use crate::outbox::{Blocked, Ephemeral, Item, ItemId, Settlement};
use crate::sync::{
    Bootstrap, BucketKey, ChatPeer, Cursor, OpId, Origin, Problem, RepairReason, Restored, StoreOp,
    StoreResult,
};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use inline_protocol::proto;
use inline_session::{Instant, SeededRng};
use prost::Message;
use serde_json::{Value, json};
use std::time::Duration;

/// One thing done to a core.
#[derive(Debug)]
#[expect(clippy::large_enum_variant, reason = "built and consumed once")]
pub enum Step {
    /// [`Core::handle_input`].
    Input(Input),
    /// [`Core::call`].
    Call(proto::RpcCall, CallOptions),
    /// [`Core::cancel_call`].
    CancelCall(CallId),
    /// [`Core::submit`].
    Submit(Item),
    /// [`Core::unblock`].
    Unblock(ItemId, Option<String>),
    /// [`Core::cancel_item`].
    CancelItem(ItemId),
    /// [`Core::discover`].
    Discover,
    /// [`Core::seed_current`].
    SeedCurrent,
    /// [`Core::retire`].
    Retire(BucketKey),
    /// [`Core::moved`].
    Moved(BucketKey, Cursor),
    /// [`Core::direct_chat`].
    DirectChat(i64, i64),
    /// [`Core::apply`].
    Apply(Vec<proto::Update>, Option<Duration>),
    /// [`Core::reach`].
    Reach(BucketKey, i64, Option<Duration>),
}

/// Does `step` and returns the identity it made, if any.
fn perform(core: &mut Core, now: Instant, step: Step) -> Option<u64> {
    match step {
        Step::Input(input) => core.handle_input(now, input),
        Step::Call(request, options) => return Some(core.call(now, request, options).0),
        Step::CancelCall(call) => core.cancel_call(now, call),
        Step::Submit(item) => return Some(core.submit(now, item).0),
        Step::Unblock(item, lane) => core.unblock(now, item, lane),
        Step::CancelItem(item) => return Some(u64::from(core.cancel_item(now, item))),
        Step::Discover => core.discover(now),
        Step::SeedCurrent => core.seed_current(now),
        Step::Retire(bucket) => core.retire(now, bucket),
        Step::Moved(bucket, cursor) => core.moved(now, bucket, cursor),
        Step::DirectChat(chat_id, user_id) => core.direct_chat(now, chat_id, user_id),
        Step::Apply(updates, timeout) => return Some(core.apply(now, updates, timeout).0),
        Step::Reach(bucket, seq, timeout) => {
            return Some(core.reach(now, bucket, seq, timeout).0);
        }
    }
    None
}

/// The settings a trace may vary; everything else is the default.
fn encode_config(config: &Config) -> Value {
    let mut out = serde_json::Map::new();
    let default = Config::default();
    if !config.sync.enabled {
        out.insert("syncs".into(), json!(false));
    }
    if config.sync.bootstrap != default.sync.bootstrap {
        out.insert("bootstrap".into(), json!("Snapshot"));
    }
    if config.sync.page_limit != default.sync.page_limit {
        out.insert("pageLimit".into(), json!(config.sync.page_limit));
    }
    Value::Object(out)
}

fn decode_config(value: &Value) -> Config {
    let mut config = Config::default();
    if value["syncs"] == false {
        config.sync.enabled = false;
    }
    if value["bootstrap"] == "Snapshot" {
        config.sync.bootstrap = Bootstrap::Snapshot;
    }
    if let Some(limit) = value["pageLimit"].as_i64() {
        config.sync.page_limit = limit as i32;
    }
    config
}

/// A core that writes down what happens to it.
pub struct Traced {
    core: Core,
    head: Value,
    steps: Option<Vec<Value>>,
}

impl Traced {
    /// A new core with a seeded generator, recorded if `record`.
    pub fn new(config: Config, restored: Restored, now: Instant, seed: u64, record: bool) -> Self {
        let head = json!({
            "config": encode_config(&config),
            "seed": seed,
            "start": now.as_millis(),
            "restored": {
                "lastSyncDate": restored.last_sync_date,
                "cursors": restored.cursors.iter()
                    .map(|(key, cursor)| json!([bucket(*key), cursor.seq, cursor.date]))
                    .collect::<Vec<_>>(),
                "directChats": restored.direct_chats.iter()
                    .map(|(chat, user)| json!([chat, user]))
                    .collect::<Vec<_>>(),
            },
        });
        Self {
            core: Core::new(config, restored, now, Box::new(SeededRng::new(seed))),
            head,
            steps: record.then(Vec::new),
        }
    }

    /// Does one step.
    pub fn step(&mut self, now: Instant, step: Step) -> Option<u64> {
        let written = self.steps.as_ref().map(|_| encode_step(&step));
        let id = perform(&mut self.core, now, step);
        if let (Some(steps), Some(written)) = (&mut self.steps, written) {
            let mut line = json!({"at": now.as_millis(), "do": written, "out": []});
            if let Some(id) = id {
                line["id"] = json!(id);
            }
            steps.push(line);
        }
        id
    }

    /// Takes the next output.
    pub fn poll_output(&mut self) -> Output {
        let output = self.core.poll_output();
        if let Some(line) = self.steps.as_mut().and_then(|steps| steps.last_mut())
            && let Some(out) = line["out"].as_array_mut()
        {
            out.push(encode_output(&output));
        }
        output
    }

    /// Feeds one input.
    pub fn handle_input(&mut self, now: Instant, input: Input) {
        self.step(now, Step::Input(input));
    }

    /// [`Core::call`].
    pub fn call(&mut self, now: Instant, request: proto::RpcCall, options: CallOptions) -> CallId {
        CallId(self.made(now, Step::Call(request, options)))
    }

    /// [`Core::submit`].
    pub fn submit(&mut self, now: Instant, item: Item) -> ItemId {
        ItemId(self.made(now, Step::Submit(item)))
    }

    /// [`Core::apply`].
    pub fn apply(
        &mut self,
        now: Instant,
        updates: Vec<proto::Update>,
        timeout: Option<Duration>,
    ) -> WaitId {
        WaitId(self.made(now, Step::Apply(updates, timeout)))
    }

    /// [`Core::reach`].
    pub fn reach(
        &mut self,
        now: Instant,
        bucket: BucketKey,
        seq: i64,
        timeout: Option<Duration>,
    ) -> WaitId {
        WaitId(self.made(now, Step::Reach(bucket, seq, timeout)))
    }

    fn made(&mut self, now: Instant, step: Step) -> u64 {
        self.step(now, step).expect("this step makes something")
    }

    /// The core, to look at.
    pub fn core(&self) -> &Core {
        &self.core
    }

    /// Everything recorded, one step a line.
    pub fn finish(&self, name: &str) -> Option<String> {
        let steps = self.steps.as_ref()?;
        let mut out = format!("{{\n\"name\": {},\n", json!(name));
        for key in ["config", "seed", "start", "restored"] {
            out += &format!("\"{key}\": {},\n", self.head[key]);
        }
        out += "\"steps\": [\n";
        let lines: Vec<String> = steps.iter().map(Value::to_string).collect();
        out += &lines.join(",\n");
        out += "\n]\n}\n";
        Some(out)
    }
}

/// Replays a trace. `Err` says where this core first differs.
pub fn replay(trace: &str) -> Result<usize, String> {
    let trace: Value = serde_json::from_str(trace).map_err(|error| error.to_string())?;
    let restored = &trace["restored"];
    let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let mut core = Core::new(
        decode_config(&trace["config"]),
        Restored {
            last_sync_date: restored["lastSyncDate"].as_i64().unwrap_or_default(),
            cursors: list(&restored["cursors"])
                .iter()
                .map(|entry| (decode_bucket(&entry[0]), cursor(&entry[1], &entry[2])))
                .collect(),
            direct_chats: list(&restored["directChats"])
                .iter()
                .map(|entry| (int(&entry[0]), int(&entry[1])))
                .collect(),
        },
        at(&trace["start"]),
        Box::new(SeededRng::new(trace["seed"].as_u64().expect("seed"))),
    );
    let steps = list(&trace["steps"]);
    for (index, step) in steps.iter().enumerate() {
        let id = perform(&mut core, at(&step["at"]), decode_step(&step["do"]));
        if id != step["id"].as_u64() {
            return Err(format!("step {index}: made {id:?}, not {}", step["id"]));
        }
        for (position, expected) in list(&step["out"]).iter().enumerate() {
            let actual = encode_output(&core.poll_output());
            if actual != *expected {
                return Err(format!(
                    "step {index} {}, output {position}:\n  expected {expected}\n  got      {actual}",
                    step["do"]
                ));
            }
        }
    }
    Ok(steps.len())
}

// ---- encoding -------------------------------------------------------------

fn wire(message: &impl Message) -> Value {
    json!(STANDARD.encode(message.encode_to_vec()))
}

fn unwire<M: Message + Default>(value: &Value) -> M {
    let bytes = STANDARD
        .decode(value.as_str().expect("base64"))
        .expect("base64");
    M::decode(bytes.as_slice()).expect("a message")
}

fn updates(updates: &[proto::Update]) -> Value {
    updates.iter().map(wire).collect()
}

fn bucket(key: BucketKey) -> Value {
    json!(match key {
        BucketKey::User => "user".to_owned(),
        BucketKey::Space(id) => format!("space:{id}"),
        BucketKey::Chat(ChatPeer::Chat(id)) => format!("chat:{id}"),
        BucketKey::Chat(ChatPeer::User(id)) => format!("dm:{id}"),
    })
}

fn decode_bucket(value: &Value) -> BucketKey {
    let text = value.as_str().expect("a bucket");
    let Some((kind, id)) = text.split_once(':') else {
        return BucketKey::User;
    };
    let id = id.parse().expect("a bucket id");
    match kind {
        "space" => BucketKey::Space(id),
        "chat" => BucketKey::Chat(ChatPeer::Chat(id)),
        "dm" => BucketKey::Chat(ChatPeer::User(id)),
        _ => panic!("unknown bucket {text}"),
    }
}

fn int(value: &Value) -> i64 {
    value.as_i64().expect("a number")
}

fn uint(value: &Value) -> u64 {
    value.as_u64().expect("a number")
}

fn at(value: &Value) -> Instant {
    Instant::from_millis(uint(value))
}

fn millis(duration: Option<Duration>) -> Value {
    json!(duration.map(|duration| duration.as_millis() as u64))
}

fn duration(value: &Value) -> Option<Duration> {
    value.as_u64().map(Duration::from_millis)
}

fn cursor(seq: &Value, date: &Value) -> Cursor {
    Cursor {
        seq: int(seq),
        date: int(date),
    }
}

fn op_id(op: OpId) -> Value {
    json!(format!("{:08x}:{}", op.instance, op.serial))
}

fn decode_op(value: &Value) -> OpId {
    let (instance, serial) = value
        .as_str()
        .and_then(|text| text.split_once(':'))
        .expect("an operation");
    OpId {
        instance: u32::from_str_radix(instance, 16).expect("an instance"),
        serial: serial.parse().expect("a serial"),
    }
}

fn answer(answer: &Answer) -> Value {
    match answer {
        Ok(result) => json!(["Ok", wire(result)]),
        Err(error) => json!(["Error", wire(error)]),
    }
}

fn decode_answer(value: &Value) -> Answer {
    if value[0] == "Ok" {
        Ok(unwire(&value[1]))
    } else {
        Err(unwire(&value[1]))
    }
}

fn store_result(result: &StoreResult) -> Value {
    match result {
        StoreResult::Done => json!(["Done"]),
        StoreResult::Committed { cursor, probe } => {
            json!(["Committed", cursor.seq, cursor.date, probe])
        }
        StoreResult::Conflict { current } => json!(["Conflict", current.seq, current.date]),
        StoreResult::Failed { permanent } => json!(["Failed", permanent]),
    }
}

fn decode_store_result(value: &Value) -> StoreResult {
    match value[0].as_str() {
        Some("Done") => StoreResult::Done,
        Some("Committed") => StoreResult::Committed {
            cursor: cursor(&value[1], &value[2]),
            probe: value[3] == true,
        },
        Some("Conflict") => StoreResult::Conflict {
            current: cursor(&value[1], &value[2]),
        },
        Some("Failed") => StoreResult::Failed {
            permanent: value[1] == true,
        },
        _ => panic!("unknown store result {value}"),
    }
}

fn replay_name(replay: Replay) -> &'static str {
    match replay {
        Replay::Read => "Read",
        Replay::Safe => "Safe",
        Replay::Once => "Once",
    }
}

fn decode_replay(value: &Value) -> Replay {
    match value.as_str() {
        Some("Read") => Replay::Read,
        Some("Safe") => Replay::Safe,
        Some("Once") => Replay::Once,
        _ => panic!("unknown replay {value}"),
    }
}

fn encode_step(step: &Step) -> Value {
    match step {
        Step::Input(input) => encode_input(input),
        Step::Call(request, options) => json!([
            "Call",
            wire(request),
            match options.class {
                Class::Direct => "Direct",
                Class::Sync => "Sync",
                Class::Outbox => "Outbox",
            },
            replay_name(options.replay),
            millis(options.timeout)
        ]),
        Step::CancelCall(call) => json!(["CancelCall", call.0]),
        Step::Submit(item) => {
            let mut out = json!({"replay": replay_name(item.replay)});
            if let Some(lane) = &item.lane {
                out["lane"] = json!(lane);
            }
            if item.pipelined {
                out["pipelined"] = json!(true);
            }
            if item.maybe_sent {
                out["maybeSent"] = json!(true);
            }
            if let Some(blocked) = &item.blocked {
                out["blocked"] = json!({"until": blocked.until.map(Instant::as_millis)});
            }
            if let Some(ephemeral) = &item.ephemeral {
                out["ephemeral"] = json!({
                    "key": ephemeral.key,
                    "expiresAt": ephemeral.expires_at.as_millis(),
                });
            }
            json!(["Submit", out])
        }
        Step::Unblock(item, lane) => json!(["Unblock", item.0, lane]),
        Step::CancelItem(item) => json!(["CancelItem", item.0]),
        Step::Discover => json!(["Discover"]),
        Step::SeedCurrent => json!(["SeedCurrent"]),
        Step::Retire(key) => json!(["Retire", bucket(*key)]),
        Step::Moved(key, cursor) => json!(["Moved", bucket(*key), cursor.seq, cursor.date]),
        Step::DirectChat(chat, user) => json!(["DirectChat", chat, user]),
        Step::Apply(list, timeout) => json!(["Apply", updates(list), millis(*timeout)]),
        Step::Reach(key, seq, timeout) => {
            json!(["Reach", bucket(*key), seq, millis(*timeout)])
        }
    }
}

fn encode_input(input: &Input) -> Value {
    match input {
        Input::SignedIn(value) => json!(["SignedIn", value]),
        Input::Foreground(value) => json!(["Foreground", value]),
        Input::Hold(value) => json!(["Hold", value]),
        Input::Network(value) => json!(["Network", value]),
        Input::RouteChanged => json!(["RouteChanged"]),
        Input::Wake => json!(["Wake"]),
        Input::Progress(attempt) => json!(["Progress", attempt.0]),
        Input::Ready { attempt, ordered } => json!(["Ready", attempt.0, ordered]),
        Input::Heard(attempt) => json!(["Heard", attempt.0]),
        Input::Pong(attempt) => json!(["Pong", attempt.0]),
        Input::Closed(attempt, close) => json!([
            "Closed",
            attempt.0,
            match close {
                Close::Error => json!("Error"),
                Close::Server(code) => json!(code),
                Close::KeyLost => json!("KeyLost"),
            }
        ]),
        Input::Acked(call) => json!(["Acked", call.0]),
        Input::Answered(call, value) => json!(["Answered", call.0, answer(value)]),
        Input::Refused(call) => json!(["Refused", call.0]),
        Input::Released { call, transmitted } => json!(["Released", call.0, transmitted]),
        Input::Updates(list) => json!(["Updates", updates(list)]),
        Input::Stored(op, result) => json!(["Stored", op_id(*op), store_result(result)]),
        Input::Prepared(item, request) => {
            json!(["Prepared", item.0, request.as_ref().map(wire)])
        }
        Input::Applied(item) => json!(["Applied", item.0]),
        Input::Timeout => json!(["Timeout"]),
    }
}

fn decode_step(value: &Value) -> Step {
    let list = |value: &Value| {
        value
            .as_array()
            .expect("a list")
            .iter()
            .map(unwire)
            .collect::<Vec<_>>()
    };
    let flag = value[1] == true;
    let (one, two, three) = (&value[1], &value[2], &value[3]);
    let input = match value[0].as_str().expect("a step") {
        "Call" => {
            return Step::Call(
                unwire(one),
                CallOptions {
                    class: match two.as_str() {
                        Some("Direct") => Class::Direct,
                        Some("Sync") => Class::Sync,
                        Some("Outbox") => Class::Outbox,
                        _ => panic!("unknown class {two}"),
                    },
                    replay: decode_replay(three),
                    timeout: duration(&value[4]),
                },
            );
        }
        "CancelCall" => return Step::CancelCall(CallId(uint(one))),
        "Submit" => {
            return Step::Submit(Item {
                lane: one["lane"].as_str().map(str::to_owned),
                pipelined: one["pipelined"] == true,
                replay: decode_replay(&one["replay"]),
                blocked: one.get("blocked").map(|blocked| Blocked {
                    until: blocked["until"].as_u64().map(Instant::from_millis),
                }),
                ephemeral: one.get("ephemeral").map(|ephemeral| Ephemeral {
                    key: ephemeral["key"].as_str().map(str::to_owned),
                    expires_at: at(&ephemeral["expiresAt"]),
                }),
                maybe_sent: one["maybeSent"] == true,
            });
        }
        "Unblock" => {
            return Step::Unblock(ItemId(uint(one)), two.as_str().map(str::to_owned));
        }
        "CancelItem" => return Step::CancelItem(ItemId(uint(one))),
        "Discover" => return Step::Discover,
        "SeedCurrent" => return Step::SeedCurrent,
        "Retire" => return Step::Retire(decode_bucket(one)),
        "Moved" => return Step::Moved(decode_bucket(one), cursor(two, three)),
        "DirectChat" => return Step::DirectChat(int(one), int(two)),
        "Apply" => return Step::Apply(list(one), duration(two)),
        "Reach" => return Step::Reach(decode_bucket(one), int(two), duration(three)),
        "SignedIn" => Input::SignedIn(flag),
        "Foreground" => Input::Foreground(flag),
        "Hold" => Input::Hold(flag),
        "Network" => Input::Network(flag),
        "RouteChanged" => Input::RouteChanged,
        "Wake" => Input::Wake,
        "Progress" => Input::Progress(Attempt(uint(one))),
        "Ready" => Input::Ready {
            attempt: Attempt(uint(one)),
            ordered: *two == true,
        },
        "Heard" => Input::Heard(Attempt(uint(one))),
        "Pong" => Input::Pong(Attempt(uint(one))),
        "Closed" => Input::Closed(
            Attempt(uint(one)),
            match two.as_str() {
                Some("Error") => Close::Error,
                Some(_) => Close::KeyLost,
                None => Close::Server(uint(two) as u16),
            },
        ),
        "Acked" => Input::Acked(CallId(uint(one))),
        "Answered" => Input::Answered(CallId(uint(one)), decode_answer(two)),
        "Refused" => Input::Refused(CallId(uint(one))),
        "Released" => Input::Released {
            call: CallId(uint(one)),
            transmitted: *two == true,
        },
        "Updates" => Input::Updates(list(one)),
        "Stored" => Input::Stored(decode_op(one), decode_store_result(two)),
        "Prepared" => Input::Prepared(ItemId(uint(one)), (!two.is_null()).then(|| unwire(two))),
        "Applied" => Input::Applied(ItemId(uint(one))),
        "Timeout" => Input::Timeout,
        other => panic!("unknown step {other}"),
    };
    Step::Input(input)
}

fn encode_output(output: &Output) -> Value {
    match output {
        Output::Open(attempt) => json!(["Open", attempt.0]),
        Output::Close(attempt, why) => json!(["Close", attempt.0, why_name(*why)]),
        Output::Ping(attempt) => json!(["Ping", attempt.0]),
        Output::Send(call, request) => json!(["Send", call.0, wire(request)]),
        Output::Forget(call) => json!(["Forget", call.0]),
        Output::Finished(call, outcome) => json!([
            "Finished",
            call.0,
            match outcome {
                Outcome::Answered(value) => json!(["Answered", answer(value)]),
                Outcome::Unknown => json!(["Unknown"]),
                Outcome::Expired { sent } => json!(["Expired", sent]),
                Outcome::Refused => json!(["Refused"]),
                Outcome::Full => json!(["Full"]),
                Outcome::Cancelled { sent } => json!(["Cancelled", sent]),
            }
        ]),
        Output::Store(op, write) => json!(["Store", op_id(*op), encode_write(write)]),
        Output::Prepare(item) => json!(["Prepare", item.0]),
        Output::Apply(item, result) => json!(["Apply", item.0, wire(result)]),
        Output::Settled(item, settlement) => json!([
            "Settled",
            item.0,
            match settlement {
                Settlement::Done => json!(["Done"]),
                Settlement::Rejected(value) => json!(["Rejected", answer(value)]),
                Settlement::Unknown => json!(["Unknown"]),
                Settlement::Expired => json!(["Expired"]),
                Settlement::Cancelled => json!(["Cancelled"]),
                Settlement::Unprepared => json!(["Unprepared"]),
            }
        ]),
        Output::Reached(WaitId(wait), end) => json!([
            "Reached",
            wait,
            match end {
                WaitEnd::Reached => "Reached",
                WaitEnd::Expired => "Expired",
                WaitEnd::Lost => "Lost",
            }
        ]),
        Output::Status(Status { link, catching_up }) => json!([
            "Status",
            match link {
                link::Status::Idle => "Idle",
                link::Status::WaitingForNetwork => "WaitingForNetwork",
                link::Status::Connecting => "Connecting",
                link::Status::Online => "Online",
            },
            catching_up
        ]),
        Output::Problem {
            bucket: key,
            problem,
        } => json!([
            "Problem",
            key.map(bucket),
            match problem {
                Problem::RequestFailed => "RequestFailed",
                Problem::Malformed(_) => "Malformed",
                Problem::BehindTarget => "BehindTarget",
                Problem::StoreFailed { permanent: true } => "StoreRefused",
                Problem::StoreFailed { permanent: false } => "StoreFailed",
                Problem::LiveConflict => "LiveConflict",
                Problem::Retired => "Retired",
            }
        ]),
        Output::Timeout(deadline) => json!(["Timeout", deadline.map(Instant::as_millis)]),
    }
}

fn encode_write(write: &StoreOp) -> Value {
    match write {
        StoreOp::Apply {
            bucket: key,
            origin,
            expected,
            through,
            updates: list,
            sidecars,
        } => json!([
            "Apply",
            bucket(*key),
            match origin {
                Origin::Live => "Live",
                Origin::Fetched => "Fetched",
            },
            [expected.seq, expected.date],
            [through.seq, through.date],
            updates(list),
            sidecars.as_ref().map(wire),
        ]),
        StoreOp::ApplyDirect { updates: list } => json!(["ApplyDirect", updates(list)]),
        StoreOp::Repair {
            bucket: key,
            expected,
            target,
            reason,
        } => json!([
            "Repair",
            bucket(*key),
            [expected.seq, expected.date],
            [target.seq, target.date],
            match reason {
                RepairReason::TooLong => "TooLong",
                RepairReason::Skipped => "Skipped",
                RepairReason::Refused => "Refused",
                RepairReason::Bootstrap => "Bootstrap",
                RepairReason::ServerRewound => "ServerRewound",
            },
        ]),
        StoreOp::Seed {
            bucket: key,
            expected,
            cursor,
        } => json!([
            "Seed",
            bucket(*key),
            [expected.seq, expected.date],
            [cursor.seq, cursor.date],
        ]),
        StoreOp::SaveCheckpoint { date } => json!(["SaveCheckpoint", date]),
    }
}

fn why_name(why: Why) -> &'static str {
    match why {
        Why::ConnectTimeout => "ConnectTimeout",
        Why::Unresponsive => "Unresponsive",
        Why::RouteChanged => "RouteChanged",
        Why::NetworkLost => "NetworkLost",
        Why::NotWanted => "NotWanted",
    }
}

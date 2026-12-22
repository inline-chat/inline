//! Recorded runs of a [`Core`], as JSON any implementation can replay.
//!
//! A trace is a configuration, a seed, and a list of steps. Each step is one
//! thing done to the core and exactly the outputs polled before the next step.
//! An implementation conforms when replaying the steps gives the same outputs.
//! The format is described in `conformance/realtime/README.md`.

use crate::calls::{CallId, Class, Replay};
use crate::client::{CallOptions, Config, Core, Input, Output, WaitId};
pub use crate::json::Step;
use crate::json::{JsonCore, answer, bucket, encode_output, op_id, perform, updates, wire};
use crate::link::Close;
use crate::outbox::{Item, ItemId};
use crate::sync::{BucketKey, Restored, StoreResult};
use inline_protocol::proto;
use inline_session::{Instant, SeededRng};
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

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

/// Writes a trace down when `UPDATE_TRACES` is set, else checks that the file
/// says the same. The order of an object's keys does not count: it depends on
/// which crates are built together.
pub fn commit(path: &Path, trace: &str) {
    if std::env::var_os("UPDATE_TRACES").is_some() {
        std::fs::write(path, trace).expect("a written script");
        return;
    }
    let parse = |text: &str| serde_json::from_str::<Value>(text).ok();
    let committed = std::fs::read_to_string(path).unwrap_or_default();
    assert!(
        parse(&committed) == parse(trace),
        "{} is out of date: run UPDATE_TRACES=1 cargo test -p inline-core",
        path.display()
    );
}

/// Replays a trace. `Err` says where this core first differs.
pub fn replay(trace: &str) -> Result<usize, String> {
    let trace: Value = serde_json::from_str(trace).map_err(|error| error.to_string())?;
    let mut core = JsonCore::open(&trace)?;
    let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let steps = list(&trace["steps"]);
    for (index, step) in steps.iter().enumerate() {
        let id = core.perform(step)?;
        if id != step["id"].as_u64() {
            return Err(format!("step {index}: made {id:?}, not {}", step["id"]));
        }
        for (position, expected) in list(&step["out"]).iter().enumerate() {
            let actual = core.poll_output();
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

/// The settings a host may vary; everything else is the default.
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

fn millis(duration: Option<Duration>) -> Value {
    json!(duration.map(|duration| duration.as_millis() as u64))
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

fn replay_name(replay: Replay) -> &'static str {
    match replay {
        Replay::Read => "Read",
        Replay::Safe => "Safe",
        Replay::IfLost => "IfLost",
        Replay::Once => "Once",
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

//! The core as JSON in and JSON out, for hosts in any language.
//!
//! A host opens a [`JsonCore`] with what it has stored, then gives it one step
//! at a time and carries out what comes back. Protocol messages travel as their
//! usual protobuf bytes in base64. The recorded runs in `conformance/realtime`
//! use the same steps and outputs; the README there describes them.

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

/// A [`Core`] that speaks JSON.
pub struct JsonCore(Core);

impl JsonCore {
    /// A core for one account and one run.
    ///
    /// `start` is `{"config": {...}, "seed": 7, "start": 0, "restored": {...}}`:
    /// the settings that differ from the defaults, a random 64-bit number (as
    /// text where numbers are not that big), the time now, and what the
    /// account's store holds.
    pub fn open(start: &Value) -> Result<Self, String> {
        let restored = object(&start["restored"])?;
        Ok(Self(Core::new(
            decode_config(&start["config"])?,
            Restored {
                last_sync_date: maybe(&restored["lastSyncDate"], int)?.unwrap_or_default(),
                cursors: maybe(&restored["cursors"], |cursors| {
                    list(cursors, |entry| {
                        Ok((decode_bucket(&entry[0])?, cursor(&entry[1], &entry[2])?))
                    })
                })?
                .unwrap_or_default(),
                direct_chats: maybe(&restored["directChats"], |chats| {
                    list(chats, |entry| Ok((int(&entry[0])?, int(&entry[1])?)))
                })?
                .unwrap_or_default(),
            },
            at(&start["start"])?,
            Box::new(SeededRng::new(seed(&start["seed"])?)),
        )))
    }

    /// Does one step, `{"at": 1200, "do": ["Heard", 1]}`, and returns what the
    /// host must do, `{"out": [...]}`, in order. The last output is always the
    /// next deadline. A step that makes something also gives its `id`.
    ///
    /// `"take": n` takes exactly the next `n` outputs and leaves the rest for the
    /// next step: none, say, when another step follows at once.
    ///
    /// Nothing happened if this fails.
    pub fn step(&mut self, line: &Value) -> Result<Value, String> {
        let take = maybe(&line["take"], uint)?;
        let made = self.perform(line)?;
        let mut out = Vec::new();
        while take.is_none_or(|take| (out.len() as u64) < take) {
            let output = self.poll_output();
            let is_last = output[0] == "Timeout";
            out.push(output);
            if is_last && take.is_none() {
                break;
            }
        }
        let mut answer = json!({ "out": out });
        if let Some(id) = made {
            answer["id"] = json!(id);
        }
        Ok(answer)
    }

    pub(crate) fn perform(&mut self, line: &Value) -> Result<Option<u64>, String> {
        let (now, step) = (at(&line["at"])?, decode_step(&line["do"])?);
        Ok(perform(&mut self.0, now, step))
    }

    pub(crate) fn poll_output(&mut self) -> Value {
        encode_output(&self.0.poll_output())
    }
}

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
pub(crate) fn perform(core: &mut Core, now: Instant, step: Step) -> Option<u64> {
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

fn decode_config(value: &Value) -> Decoded<Config> {
    let value = object(value)?;
    let mut config = Config::default();
    if let Some(syncs) = maybe(&value["syncs"], flag)? {
        config.sync.enabled = syncs;
    }
    if let Some(bootstrap) = maybe(&value["bootstrap"], |value| match value.as_str() {
        Some("Snapshot") => Ok(Bootstrap::Snapshot),
        Some("Replay") => Ok(Bootstrap::Replay),
        _ => Err(wrong("a way to start", value)),
    })? {
        config.sync.bootstrap = bootstrap;
    }
    if let Some(limit) = maybe(&value["pageLimit"], int)? {
        config.sync.page_limit =
            i32::try_from(limit).map_err(|_| wrong("a page's size", &value["pageLimit"]))?;
    }
    Ok(config)
}

// ---- values ---------------------------------------------------------------

type Decoded<T> = Result<T, String>;

fn wrong(expected: &str, value: &Value) -> String {
    let mut value = value.to_string();
    if value.len() > 200 {
        value = format!("{}...", value.chars().take(200).collect::<String>());
    }
    format!("expected {expected}, not {value}")
}

pub(crate) fn wire(message: &impl Message) -> Value {
    json!(STANDARD.encode(message.encode_to_vec()))
}

fn unwire<M: Message + Default>(value: &Value) -> Decoded<M> {
    value
        .as_str()
        .and_then(|text| STANDARD.decode(text).ok())
        .and_then(|bytes| M::decode(bytes.as_slice()).ok())
        .ok_or_else(|| wrong("a message in base64", value))
}

fn unwire_list<M: Message + Default>(value: &Value) -> Decoded<Vec<M>> {
    list(value, unwire)
}

fn list<T>(value: &Value, decode: impl Fn(&Value) -> Decoded<T>) -> Decoded<Vec<T>> {
    value
        .as_array()
        .ok_or_else(|| wrong("a list", value))?
        .iter()
        .map(decode)
        .collect()
}

/// A value that may be left out. One that is there must make sense: read as
/// missing, a wrong time would mean "never".
fn maybe<T>(value: &Value, decode: impl FnOnce(&Value) -> Decoded<T>) -> Decoded<Option<T>> {
    if value.is_null() {
        return Ok(None);
    }
    decode(value).map(Some)
}

fn object(value: &Value) -> Decoded<&Value> {
    if value.is_null() || value.is_object() {
        Ok(value)
    } else {
        Err(wrong("an object", value))
    }
}

fn text(value: &Value) -> Decoded<String> {
    value
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| wrong("a text", value))
}

fn flag(value: &Value) -> Decoded<bool> {
    value.as_bool().ok_or_else(|| wrong("true or false", value))
}

pub(crate) fn updates(updates: &[proto::Update]) -> Value {
    updates.iter().map(wire).collect()
}

pub(crate) fn bucket(key: BucketKey) -> Value {
    json!(match key {
        BucketKey::User => "user".to_owned(),
        BucketKey::Space(id) => format!("space:{id}"),
        BucketKey::Chat(ChatPeer::Chat(id)) => format!("chat:{id}"),
        BucketKey::Chat(ChatPeer::User(id)) => format!("dm:{id}"),
    })
}

fn decode_bucket(value: &Value) -> Decoded<BucketKey> {
    let bad = || wrong("a bucket", value);
    let text = value.as_str().ok_or_else(bad)?;
    if text == "user" {
        return Ok(BucketKey::User);
    }
    let (kind, id) = text.split_once(':').ok_or_else(bad)?;
    let id = id.parse().map_err(|_| bad())?;
    match kind {
        "space" => Ok(BucketKey::Space(id)),
        "chat" => Ok(BucketKey::Chat(ChatPeer::Chat(id))),
        "dm" => Ok(BucketKey::Chat(ChatPeer::User(id))),
        _ => Err(bad()),
    }
}

fn int(value: &Value) -> Decoded<i64> {
    value.as_i64().ok_or_else(|| wrong("a number", value))
}

fn uint(value: &Value) -> Decoded<u64> {
    value.as_u64().ok_or_else(|| wrong("a number", value))
}

fn seed(value: &Value) -> Decoded<u64> {
    let text = value.as_str().and_then(|text| text.parse().ok());
    text.or(value.as_u64())
        .ok_or_else(|| wrong("a seed", value))
}

fn at(value: &Value) -> Decoded<Instant> {
    uint(value).map(Instant::from_millis)
}

fn duration(value: &Value) -> Decoded<Option<Duration>> {
    Ok(maybe(value, uint)?.map(Duration::from_millis))
}

fn cursor(seq: &Value, date: &Value) -> Decoded<Cursor> {
    Ok(Cursor {
        seq: int(seq)?,
        date: int(date)?,
    })
}

pub(crate) fn op_id(op: OpId) -> Value {
    json!(format!("{:08x}:{}", op.instance, op.serial))
}

fn decode_op(value: &Value) -> Decoded<OpId> {
    value
        .as_str()
        .and_then(|text| text.split_once(':'))
        .and_then(|(instance, serial)| {
            Some(OpId {
                instance: u32::from_str_radix(instance, 16).ok()?,
                serial: serial.parse().ok()?,
            })
        })
        .ok_or_else(|| wrong("an operation", value))
}

pub(crate) fn answer(answer: &Answer) -> Value {
    match answer {
        Ok(result) => json!(["Ok", wire(result)]),
        Err(error) => json!(["Error", wire(error)]),
    }
}

fn decode_answer(value: &Value) -> Decoded<Answer> {
    match value[0].as_str() {
        Some("Ok") => Ok(Ok(unwire(&value[1])?)),
        Some("Error") => Ok(Err(unwire(&value[1])?)),
        _ => Err(wrong("an answer", value)),
    }
}

fn decode_store_result(value: &Value) -> Decoded<StoreResult> {
    Ok(match value[0].as_str() {
        Some("Done") => StoreResult::Done,
        Some("Committed") => StoreResult::Committed {
            cursor: cursor(&value[1], &value[2])?,
            probe: flag(&value[3])?,
        },
        Some("Conflict") => StoreResult::Conflict {
            current: cursor(&value[1], &value[2])?,
        },
        Some("Failed") => StoreResult::Failed {
            permanent: flag(&value[1])?,
        },
        _ => return Err(wrong("a store's answer", value)),
    })
}

fn decode_replay(value: &Value) -> Decoded<Replay> {
    match value.as_str() {
        Some("Read") => Ok(Replay::Read),
        Some("Safe") => Ok(Replay::Safe),
        Some("IfLost") => Ok(Replay::IfLost),
        Some("Once") => Ok(Replay::Once),
        _ => Err(wrong("a replay rule", value)),
    }
}

pub(crate) fn decode_step(value: &Value) -> Decoded<Step> {
    let (one, two, three) = (&value[1], &value[2], &value[3]);
    let input = match value[0].as_str().ok_or_else(|| wrong("a step", value))? {
        "Call" => {
            return Ok(Step::Call(
                unwire(one)?,
                CallOptions {
                    class: match two.as_str() {
                        Some("Direct") => Class::Direct,
                        Some("Sync") => Class::Sync,
                        Some("Outbox") => Class::Outbox,
                        _ => return Err(wrong("a class", two)),
                    },
                    replay: decode_replay(three)?,
                    timeout: duration(&value[4])?,
                },
            ));
        }
        "CancelCall" => return Ok(Step::CancelCall(CallId(uint(one)?))),
        "Submit" => {
            return Ok(Step::Submit(Item {
                lane: maybe(&one["lane"], text)?,
                pipelined: maybe(&one["pipelined"], flag)?.unwrap_or_default(),
                replay: decode_replay(&one["replay"])?,
                blocked: maybe(&one["blocked"], |blocked| {
                    Ok(Blocked {
                        until: maybe(&object(blocked)?["until"], at)?,
                    })
                })?,
                ephemeral: maybe(&one["ephemeral"], |ephemeral| {
                    Ok(Ephemeral {
                        key: maybe(&ephemeral["key"], text)?,
                        expires_at: at(&ephemeral["expiresAt"])?,
                    })
                })?,
                maybe_sent: maybe(&one["maybeSent"], flag)?.unwrap_or_default(),
            }));
        }
        "Unblock" => {
            return Ok(Step::Unblock(ItemId(uint(one)?), maybe(two, text)?));
        }
        "CancelItem" => return Ok(Step::CancelItem(ItemId(uint(one)?))),
        "Discover" => return Ok(Step::Discover),
        "SeedCurrent" => return Ok(Step::SeedCurrent),
        "Retire" => return Ok(Step::Retire(decode_bucket(one)?)),
        "Moved" => return Ok(Step::Moved(decode_bucket(one)?, cursor(two, three)?)),
        "DirectChat" => return Ok(Step::DirectChat(int(one)?, int(two)?)),
        "Apply" => return Ok(Step::Apply(unwire_list(one)?, duration(two)?)),
        "Reach" => {
            return Ok(Step::Reach(
                decode_bucket(one)?,
                int(two)?,
                duration(three)?,
            ));
        }
        "SignedIn" => Input::SignedIn(flag(one)?),
        "Foreground" => Input::Foreground(flag(one)?),
        "Hold" => Input::Hold(flag(one)?),
        "Network" => Input::Network(flag(one)?),
        "RouteChanged" => Input::RouteChanged,
        "Wake" => Input::Wake,
        "Progress" => Input::Progress(Attempt(uint(one)?)),
        "Ready" => Input::Ready {
            attempt: Attempt(uint(one)?),
            ordered: flag(two)?,
        },
        "Heard" => Input::Heard(Attempt(uint(one)?)),
        "Pong" => Input::Pong(Attempt(uint(one)?)),
        "Closed" => Input::Closed(
            Attempt(uint(one)?),
            match two.as_str() {
                Some("Error") => Close::Error,
                Some("KeyLost") => Close::KeyLost,
                _ => Close::Server(
                    u16::try_from(uint(two)?).map_err(|_| wrong("a close code", two))?,
                ),
            },
        ),
        "Acked" => Input::Acked(CallId(uint(one)?)),
        "Answered" => Input::Answered(CallId(uint(one)?), decode_answer(two)?),
        "Refused" => Input::Refused(CallId(uint(one)?)),
        "Released" => Input::Released {
            call: CallId(uint(one)?),
            transmitted: flag(two)?,
        },
        "Updates" => Input::Updates(unwire_list(one)?),
        "Stored" => Input::Stored(decode_op(one)?, decode_store_result(two)?),
        "Prepared" => Input::Prepared(ItemId(uint(one)?), maybe(two, unwire)?),
        "Applied" => Input::Applied(ItemId(uint(one)?)),
        "Timeout" => Input::Timeout,
        _ => return Err(wrong("a step", value)),
    };
    Ok(Step::Input(input))
}

pub(crate) fn encode_output(output: &Output) -> Value {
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
                Outcome::Unsent => json!(["Unsent"]),
                Outcome::Full => json!(["Full"]),
                Outcome::Cancelled { sent } => json!(["Cancelled", sent]),
            }
        ]),
        Output::Store(op, write) => json!(["Store", op_id(*op), encode_write(write)]),
        Output::Prepare(item) => json!(["Prepare", item.0]),
        Output::Unsent(item) => json!(["Unsent", item.0]),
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

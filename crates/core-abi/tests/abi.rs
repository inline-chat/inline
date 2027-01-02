//! The functions as another language calls them.

use inline_core_abi::*;
use serde_json::{Value, json};
use std::path::Path;

struct Host(*mut InlineCore);

impl Host {
    fn open(start: &Value) -> Self {
        let bytes = start.to_string();
        // SAFETY: the bytes live through the call.
        Self(unsafe { inline_core_open(bytes.as_ptr(), bytes.len()) })
    }

    fn step(&mut self, step: &str) -> Value {
        // SAFETY: the core is open and only used here.
        unsafe { inline_core_step(self.0, step.as_ptr(), step.len()) };
        self.output()
    }

    fn output(&self) -> Value {
        // SAFETY: the core is open, and nothing changes it while this reads.
        let bytes = unsafe {
            std::slice::from_raw_parts(inline_core_output(self.0), inline_core_output_len(self.0))
        };
        serde_json::from_slice(bytes).unwrap()
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        // SAFETY: opened above, closed once.
        unsafe { inline_core_close(self.0) };
    }
}

fn start() -> Value {
    json!({"config": {}, "seed": 1, "start": 0, "restored": {}})
}

#[test]
fn every_script_gives_the_same_outputs() {
    let scripts = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../conformance/realtime");
    let mut count = 0;
    for entry in std::fs::read_dir(scripts).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_none_or(|extension| extension != "json") {
            continue;
        }
        let script: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let mut host = Host::open(&script);
        for (index, step) in script["steps"].as_array().unwrap().iter().enumerate() {
            let expected = step["out"].as_array().unwrap();
            let line = json!({"at": step["at"], "do": step["do"], "take": expected.len()});
            let answer = host.step(&line.to_string());
            assert_eq!(
                answer["out"],
                step["out"],
                "{} step {index}",
                path.display()
            );
            assert_eq!(answer["id"], step["id"], "{} step {index}", path.display());
        }
        count += 1;
    }
    assert!(count > 70, "only {count} scripts");
}

#[test]
fn a_step_that_makes_no_sense_changes_nothing() {
    let mut host = Host::open(&start());
    assert_eq!(host.output(), json!({}));
    for step in [
        "",
        "{",
        "[]",
        r#"{"at": 0}"#,
        r#"{"at": -1, "do": ["Wake"]}"#,
        r#"{"at": 0, "do": ["Dance"]}"#,
        r#"{"at": 0, "do": ["Answered", 1, ["Ok", "not a message"]]}"#,
        r#"{"at": 0, "do": ["Moved", "room:4", 1, 2]}"#,
        r#"{"at": 0, "do": ["Closed", 1, 70000]}"#,
        // Read as missing, these would mean "never", "nothing" or "no".
        r#"{"at": 0.5, "do": ["Wake"]}"#,
        r#"{"at": 0, "do": ["Wake"], "take": -1}"#,
        r#"{"at": 0, "do": ["SignedIn"]}"#,
        r#"{"at": 0, "do": ["Ready", 1, "yes"]}"#,
        r#"{"at": 0, "do": ["Call", "", "Direct", "Read", 2500.5]}"#,
        r#"{"at": 0, "do": ["Reach", "chat:5", 3, "20"]}"#,
        r#"{"at": 0, "do": ["Submit", {"replay": "Safe", "lane": 5}]}"#,
        r#"{"at": 0, "do": ["Submit", {"replay": "Safe", "maybeSent": 1}]}"#,
        r#"{"at": 0, "do": ["Submit", {"replay": "Safe", "blocked": true}]}"#,
        r#"{"at": 0, "do": ["Submit", {"replay": "Safe", "blocked": {"until": 1500.5}}]}"#,
        r#"{"at": 0, "do": ["Stored", "0:1", ["Failed"]]}"#,
    ] {
        let answer = host.step(step);
        assert!(answer["error"].is_string(), "{step}: {answer}");
        assert!(answer["broken"].is_null(), "{step}: {answer}");
    }
    let answer = host.step(r#"{"at": 0, "do": ["SignedIn", true]}"#);
    assert_eq!(answer["out"][0], json!(["Open", 1]));
}

#[test]
fn outputs_can_wait_for_the_next_step() {
    let mut host = Host::open(&start());
    let held = host.step(r#"{"at": 0, "do": ["SignedIn", true], "take": 0}"#);
    assert_eq!(held, json!({"out": []}));
    let answer = host.step(r#"{"at": 0, "do": ["Foreground", true]}"#);
    assert_eq!(answer["out"][0], json!(["Open", 1]));
}

#[test]
fn a_seed_may_be_text() {
    for seed in [json!(u64::MAX), json!(u64::MAX.to_string())] {
        let host = Host::open(&json!({"seed": seed, "start": 0}));
        assert_eq!(host.output(), json!({}));
    }
}

#[test]
fn a_core_that_did_not_open_says_so() {
    let mut host = Host::open(&json!({"seed": "seven"}));
    assert_eq!(host.output()["broken"], true);
    assert_eq!(host.step(r#"{"at": 0, "do": ["Wake"]}"#)["broken"], true);
}

#[test]
fn a_start_that_makes_no_sense_does_not_open() {
    for (key, value) in [
        ("restored", json!([])),
        ("restored", json!({"lastSyncDate": "1700000000"})),
        ("restored", json!({"lastSyncDate": 1_700_000_000.5})),
        ("restored", json!({"cursors": {"chat:5": 3}})),
        ("restored", json!({"directChats": 5})),
        ("config", json!("Snapshot")),
        ("config", json!({"bootstrap": "snapshot"})),
        ("config", json!({"syncs": "no"})),
        ("config", json!({"pageLimit": 1_u64 << 40})),
    ] {
        let mut start = start();
        start[key] = value;
        let host = Host::open(&start);
        assert_eq!(host.output()["broken"], true, "{start}");
    }
    let nothing = json!({"seed": 1, "start": 0, "config": null, "restored": {"cursors": null}});
    assert_eq!(Host::open(&nothing).output(), json!({}));
}

#[test]
fn memory_for_hosts_without_their_own() {
    for len in [0, 1, 4_096] {
        let bytes = inline_core_alloc(len);
        assert!(!bytes.is_null());
        // SAFETY: from the line above, and unused.
        unsafe { inline_core_dealloc(bytes, len) };
    }
    assert_eq!(inline_core_abi_version(), ABI_VERSION);
}

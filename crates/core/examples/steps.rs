//! How long a step of the core takes, over every script in `conformance/realtime`:
//! `cargo run --release -p inline-core --features json --example steps`.

use inline_core::json::JsonCore;
use serde_json::{Value, json};
use std::time::Instant;

fn main() {
    let directory = concat!(env!("CARGO_MANIFEST_DIR"), "/../../conformance/realtime");
    let mut scripts: Vec<Value> = std::fs::read_dir(directory)
        .expect("the scripts")
        .map(|entry| entry.expect("a file").path())
        .filter(|path| path.extension().is_some_and(|kind| kind == "json"))
        .map(|path| serde_json::from_slice(&std::fs::read(path).expect("a script")).expect("JSON"))
        .collect();
    for step in scripts
        .iter_mut()
        .flat_map(|script| script["steps"].as_array_mut().expect("steps"))
    {
        step["take"] = json!(step["out"].as_array().map(Vec::len));
    }
    let (mut count, start) = (0, Instant::now());
    for _ in 0..20 {
        for script in &scripts {
            let mut core = JsonCore::open(script).expect("a core");
            for step in script["steps"].as_array().expect("steps") {
                core.step(step).expect("a step");
                count += 1;
            }
        }
    }
    println!(
        "rust: {:.1} µs a step",
        start.elapsed().as_secs_f64() * 1e6 / f64::from(count)
    );
}

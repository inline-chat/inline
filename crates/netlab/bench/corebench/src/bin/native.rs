//! The same work with no host in between, for comparison.

use corebench::{Client, ClientEvent, Server, authorization, decode_updates, make_updates, round_trip};
use std::hint::black_box;
use std::time::Instant;

fn per<F: FnMut()>(name: &str, rounds: u32, mut body: F) {
    for _ in 0..rounds.min(2_000) {
        body();
    }
    let started = Instant::now();
    for _ in 0..rounds {
        body();
    }
    println!("{name:44} {:>9.2} µs", started.elapsed().as_secs_f64() * 1e6 / f64::from(rounds));
}

fn main() {
    if let Some(dir) = std::env::args().nth(1) {
        for (name, count, text) in [("1", 1, 80), ("50", 50, 80), ("100", 100, 400)] {
            std::fs::write(format!("{dir}/updates-{name}.bin"), make_updates(count, text)).unwrap();
        }
        return;
    }
    let key = authorization().key;
    let request = vec![3_u8; 200];
    let result = vec![4_u8; 400];
    per("record round trip (200 B up, 400 B down)", 50_000, || {
        black_box(round_trip(&key, &request, &result));
    });
    for (count, text) in [(1, 80), (50, 80), (100, 400)] {
        let bytes = make_updates(count, text);
        per(&format!("prost decode {count} updates ({} B)", bytes.len()), 20_000, || {
            black_box(decode_updates(bytes.clone()));
        });
    }
    let client = Client::new();
    let server = Server::new(client.session_id());
    server.receive(client.invoke(vec![1; 8]));
    per("session RPC (client + fake server, in Rust)", 20_000, || {
        let ids = server.receive(client.invoke(request.clone()));
        for frame in server.reply(ids[0], result.clone()) {
            for event in client.frame(frame) {
                black_box(matches!(event, ClientEvent::Result { .. }));
            }
        }
    });
}

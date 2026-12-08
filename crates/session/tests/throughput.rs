//! Per-request cost of the record layer: both sides encrypt, decrypt and parse
//! one invoke and its result. Run with
//! `cargo test --release -p inline-session --features testing --test throughput -- --ignored --nocapture`.

use inline_protocol::secure::auth_key_id;
use inline_session::testing::{Pair, Request};
use inline_session::{Authorization, Instant, Now, SeededRng, Session, SessionConfig, Start};

#[test]
#[ignore = "measurement"]
fn round_trips_per_second() {
    let mut key = [0_u8; 256];
    inline_session::Rng::fill(&mut SeededRng::new(9), &mut key);
    let authorization = Authorization {
        key,
        key_id: auth_key_id(&key).unwrap(),
        server_salt: 1,
        temporary: false,
        expires_at: None,
    };
    let now = Now::new(Instant::from_millis(1), 1_800_000_000_000);
    let session = Session::new(
        SessionConfig::default(),
        Start::Resume(Box::new(authorization)),
        now,
        Box::new(SeededRng::new(9)),
    )
    .unwrap();
    let mut pair = Pair::new(session, now);
    let payload = vec![3_u8; 200];
    let result = vec![4_u8; 400];
    let rounds = 20_000;
    let started = std::time::Instant::now();
    for _ in 0..rounds {
        pair.client.invoke(&payload, pair.now).unwrap();
        let received = pair.drive();
        let message_id = received
            .iter()
            .find(|message| matches!(message.request, Request::Invoke(_)))
            .unwrap()
            .message_id;
        pair.server.reply(message_id, &result, pair.now.unix_ms);
        pair.drive();
        pair.events.clear();
        pair.received.clear();
        pair.sent.clear();
    }
    let per = started.elapsed() / rounds;
    println!("round trip (client + fake server, 200 B request, 400 B result): {per:?}");
}

#[test]
#[ignore = "measurement"]
fn record_layer_pieces() {
    use inline_protocol::secure::aes_ige_encrypt;
    let key = [5_u8; 32];
    let iv = [6_u8; 32];
    let block = vec![1_u8; 512];
    let rounds = 50_000u32;
    let started = std::time::Instant::now();
    for _ in 0..rounds {
        std::hint::black_box(aes_ige_encrypt(&block, &key, &iv).unwrap());
    }
    println!("aes-ige 512 B: {:?}", started.elapsed() / rounds);
}

//! A durable session across links: requests outlive the socket and go out
//! again under their original message IDs, so the server's replay row answers
//! for a write that already ran.

use inline_protocol::secure::auth_key_id;
use inline_session::testing::{FakeServer, Pair, Request};
use inline_session::{
    Authorization, Event, Input, Instant, Now, SeededRng, Session, SessionConfig, Start,
};
use std::time::Duration;

const START_UNIX_MS: i64 = 1_800_000_000_000;

fn start() -> Now {
    Now::new(Instant::from_millis(1_000), START_UNIX_MS)
}

fn authorization(seed: u64) -> Authorization {
    let mut key = [0_u8; 256];
    inline_session::Rng::fill(&mut SeededRng::new(seed), &mut key);
    Authorization {
        key,
        key_id: auth_key_id(&key).unwrap(),
        server_salt: 0x2222,
        temporary: false,
        expires_at: None,
    }
}

fn durable_pair(seed: u64) -> Pair {
    let config = SessionConfig {
        resend_window: Some(SessionConfig::DURABLE_RESEND_WINDOW),
        ..SessionConfig::default()
    };
    let session = Session::new(
        config,
        Start::Resume(Box::new(authorization(seed))),
        start(),
        Box::new(SeededRng::new(seed)),
    )
    .unwrap();
    Pair::new(session, start())
}

/// Closes the link and puts the session on a new one with a fresh server peer
/// (the real server builds a new session object per socket).
fn reconnect(pair: &mut Pair) {
    pair.client.handle_input(Input::LinkClosed(pair.now));
    assert!(pair.client.is_detached());
    pair.client.attach(pair.now).unwrap();
    let authorization = pair.client.authorization().unwrap().clone();
    pair.server = FakeServer::new(authorization, Some(pair.client.session_id()));
}

fn invokes(received: &[inline_session::testing::Received]) -> Vec<(i64, Vec<u8>)> {
    received
        .iter()
        .filter_map(|message| match &message.request {
            Request::Invoke(payload) => Some((message.message_id, payload.clone())),
            _ => None,
        })
        .collect()
}

fn released(events: &[Event]) -> usize {
    events
        .iter()
        .filter(|event| matches!(event, Event::Released { .. }))
        .count()
}

fn results(events: &[Event]) -> Vec<inline_session::RequestId> {
    events
        .iter()
        .filter_map(|event| match event {
            Event::Result { id, .. } => Some(*id),
            _ => None,
        })
        .collect()
}

#[test]
fn unanswered_requests_go_out_again_under_their_original_ids_on_the_next_link() {
    let mut pair = durable_pair(1);
    let session_id = pair.client.session_id();
    let sent = pair.client.invoke(b"create--", pair.now).unwrap();
    let first = invokes(&pair.drive());
    assert_eq!(first.len(), 1);

    reconnect(&mut pair);
    // A request made between links waits for the next one.
    pair.now = pair.now.advanced(Duration::from_secs(3));
    let later = pair.client.invoke(b"later---", pair.now).unwrap();
    let second = invokes(&pair.drive());
    assert_eq!(pair.client.session_id(), session_id);
    assert_eq!(second.len(), 2, "{second:?}");
    assert_eq!(second[0], first[0], "same message ID and body");
    assert_eq!(second[1].1, b"later---");

    pair.server
        .reply(second[0].0, b"done----", pair.now.unix_ms);
    pair.server
        .reply(second[1].0, b"done----", pair.now.unix_ms);
    pair.drive();
    assert_eq!(results(&pair.events), vec![sent, later]);
    assert_eq!(released(&pair.events), 0);
    assert!(!pair.client.has_pending());
}

#[test]
fn a_duplicate_still_running_is_asked_again_later_under_the_same_id() {
    let mut pair = durable_pair(2);
    let id = pair.client.invoke(b"create--", pair.now).unwrap();
    let first = invokes(&pair.drive());
    reconnect(&mut pair);
    let resent = invokes(&pair.drive());
    assert_eq!(resent, first);

    pair.server.still_running(resent[0].0, pair.now.unix_ms);
    pair.drive();
    assert!(pair.deadline.is_some());
    let asked = invokes(&pair.advance(Duration::from_secs(2)));
    assert_eq!(asked, first, "asked again under the same ID");

    pair.server.reply(asked[0].0, b"done----", pair.now.unix_ms);
    pair.drive();
    assert_eq!(results(&pair.events), vec![id]);
}

#[test]
fn a_request_past_the_resend_window_is_released_as_possibly_run() {
    let mut pair = durable_pair(3);
    let id = pair.client.invoke(b"create--", pair.now).unwrap();
    pair.drive();
    pair.client.handle_input(Input::LinkClosed(pair.now));
    pair.now = pair.now.advanced(Duration::from_secs(250));
    pair.client.attach(pair.now).unwrap();
    let authorization = pair.client.authorization().unwrap().clone();
    pair.server = FakeServer::new(authorization, Some(pair.client.session_id()));
    assert!(invokes(&pair.drive()).is_empty(), "too old to resend");
    assert!(pair.events.iter().any(|event| matches!(
        event,
        Event::Released { id: released, transmitted: true } if *released == id
    )));
    assert!(!pair.client.has_pending());
}

#[test]
fn attaching_an_open_session_is_refused() {
    let mut pair = durable_pair(4);
    assert_eq!(
        pair.client.attach(pair.now),
        Err(inline_session::StartError::NotDetached)
    );
}

#[test]
fn a_503_goes_out_again_under_a_new_id_and_a_504_under_the_same_one() {
    let mut pair = durable_pair(5);
    let rejected = pair.client.invoke(b"rejected", pair.now).unwrap();
    let unknown = pair.client.invoke(b"unknown-", pair.now).unwrap();
    let sent = invokes(&pair.drive());
    assert_eq!(sent.len(), 2);
    pair.server.reply_error(sent[0].0, 503, pair.now.unix_ms);
    pair.server.reply_error(sent[1].0, 504, pair.now.unix_ms);
    pair.drive();
    assert!(results(&pair.events).is_empty(), "absorbed, not delivered");

    let again = invokes(&pair.advance(Duration::from_secs(2)));
    assert_eq!(again.len(), 2, "{again:?}");
    let fresh = again.iter().find(|(_, body)| body == b"rejected").unwrap();
    let same = again.iter().find(|(_, body)| body == b"unknown-").unwrap();
    assert_ne!(fresh.0, sent[0].0, "never ran: new ID");
    assert_eq!(same.0, sent[1].0, "may have run: same ID");

    pair.server.reply(fresh.0, b"ok------", pair.now.unix_ms);
    pair.server.reply(same.0, b"ok------", pair.now.unix_ms);
    pair.drive();
    let mut done = results(&pair.events);
    done.sort();
    assert_eq!(done, vec![rejected, unknown]);
    assert!(!pair.client.has_pending());
}

#[test]
fn a_session_without_a_resend_window_hands_carrier_errors_to_its_owner() {
    let mut pair = Pair::new(
        Session::new(
            SessionConfig::default(),
            Start::Resume(Box::new(authorization(6))),
            start(),
            Box::new(SeededRng::new(6)),
        )
        .unwrap(),
        start(),
    );
    let id = pair.client.invoke(b"rejected", pair.now).unwrap();
    let sent = invokes(&pair.drive());
    pair.server.reply_error(sent[0].0, 503, pair.now.unix_ms);
    pair.drive();
    assert_eq!(results(&pair.events), vec![id]);
}

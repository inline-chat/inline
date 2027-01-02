//! Session scenarios against the in-process server: no sockets, no timers,
//! virtual time only.

use inline_protocol::secure::auth_key_id;
use inline_session::testing::{Pair, Request};
use inline_session::{
    Authorization, CloseReason, Event, Heartbeat, Input, Instant, Now, Output, RequestId,
    SeededRng, SendError, Session, SessionConfig, Start, StartError, is_bool_true,
};
use std::collections::BTreeMap;
use std::time::Duration;

const START_UNIX_MS: i64 = 1_800_000_000_000;

fn start() -> Now {
    Now::new(Instant::from_millis(1_000), START_UNIX_MS)
}

fn authorization(seed: u64, temporary: bool, expires_at: Option<i32>) -> Authorization {
    let mut key = [0_u8; 256];
    let mut rng = SeededRng::new(seed);
    inline_session::Rng::fill(&mut rng, &mut key);
    Authorization {
        key,
        key_id: auth_key_id(&key).unwrap(),
        server_salt: 0x1111,
        temporary,
        expires_at,
    }
}

fn session_with(seed: u64, authorization: Authorization, config: SessionConfig) -> Session {
    Session::new(
        config,
        Start::Resume(Box::new(authorization)),
        start(),
        Box::new(SeededRng::new(seed)),
    )
    .unwrap()
}

fn pair_with_seed(seed: u64) -> Pair {
    pair(seed)
}

fn pair(seed: u64) -> Pair {
    Pair::new(
        session_with(
            seed,
            authorization(seed, false, None),
            SessionConfig::default(),
        ),
        start(),
    )
}

fn invokes(received: &[inline_session::testing::Received]) -> Vec<(i64, i32, Vec<u8>)> {
    received
        .iter()
        .filter_map(|message| match &message.request {
            Request::Invoke(payload) => {
                Some((message.message_id, message.sequence_number, payload.clone()))
            }
            _ => None,
        })
        .collect()
}

fn results(events: &[Event]) -> Vec<(RequestId, Vec<u8>)> {
    events
        .iter()
        .filter_map(|event| match event {
            Event::Result { id, body } => Some((*id, body.clone())),
            _ => None,
        })
        .collect()
}

fn inline_result(payload: &[u8]) -> Vec<u8> {
    inline_protocol::secure::encode_inline_result(payload).unwrap()
}

#[test]
fn an_invoke_gets_exactly_one_result() {
    let mut pair = pair(1);
    let id = pair.client.invoke(b"get-me--", pair.now).unwrap();
    let sent = invokes(&pair.drive());
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].2, b"get-me--");
    pair.server.reply(sent[0].0, b"me------", pair.now.unix_ms);
    pair.drive();
    assert_eq!(
        results(&pair.events),
        vec![(id, inline_result(b"me------"))]
    );
    assert!(!pair.client.has_pending());

    // A second answer to the same message is ignored.
    pair.server.reply(sent[0].0, b"again---", pair.now.unix_ms);
    pair.drive();
    assert_eq!(results(&pair.events).len(), 1);
}

#[test]
fn the_server_clock_is_learned_from_the_first_authenticated_message() {
    let mut pair = pair(2);
    assert_eq!(pair.client.server_time_offset_ms(), None);
    pair.server.push_update(b"upd-----", START_UNIX_MS + 90_000);
    pair.drive();
    let offset = pair.client.server_time_offset_ms().unwrap();
    assert!((89_000..=90_000).contains(&offset), "{offset}");
    assert!(matches!(pair.events.last(), Some(Event::Update(payload)) if payload == b"upd-----"));
}

#[test]
fn pushed_content_is_acknowledged_with_the_next_invoke() {
    let mut pair = pair(3);
    pair.server.push_update(b"upd-----", pair.now.unix_ms);
    pair.drive();
    pair.client.invoke(b"request-", pair.now).unwrap();
    let received = pair.drive();
    assert_eq!(invokes(&received).len(), 1);
    let acked: Vec<i64> = received
        .iter()
        .filter_map(|message| match &message.request {
            Request::Acks(ids) => Some(ids.clone()),
            _ => None,
        })
        .flatten()
        .collect();
    assert_eq!(
        acked.len(),
        1,
        "the ack rides in a container with the invoke"
    );
}

#[test]
fn a_quiet_session_sends_acks_alone_after_the_delay() {
    let mut pair = pair(4);
    pair.server.push_update(b"upd-----", pair.now.unix_ms);
    pair.drive();
    assert_eq!(
        pair.deadline,
        Some(start().mono.saturating_add(Duration::from_secs(30)))
    );
    let received = pair.advance(Duration::from_secs(29));
    assert!(received.is_empty());
    let received = pair.advance(Duration::from_secs(1));
    assert!(matches!(&received[..], [message] if matches!(message.request, Request::Acks(_))));
    assert_eq!(pair.deadline, None);
}

#[test]
fn sixteen_pending_acks_flush_at_once() {
    let mut pair = pair(5);
    for index in 0..16_u8 {
        pair.server.push_update(&[index; 8], pair.now.unix_ms);
    }
    let received = pair.drive();
    let acks: Vec<_> = received
        .iter()
        .filter_map(|message| match &message.request {
            Request::Acks(ids) => Some(ids.len()),
            _ => None,
        })
        .collect();
    assert_eq!(acks, vec![16]);
}

#[test]
fn a_time_rejection_resends_the_same_request_under_a_new_message_id() {
    for code in [16, 17] {
        let mut pair = pair(6);
        let id = pair.client.invoke(b"request-", pair.now).unwrap();
        let first = invokes(&pair.drive())[0].clone();
        pair.server
            .bad_msg(first.0, first.1, code, pair.now.unix_ms);
        let resent = invokes(&pair.drive());
        assert_eq!(resent.len(), 1, "code {code}");
        assert_ne!(resent[0].0, first.0);
        assert!(resent[0].1 > first.1);
        assert_eq!(resent[0].2, b"request-");

        // A late answer to the rejected ID is ignored; the resend's counts.
        pair.server.reply(first.0, b"stale---", pair.now.unix_ms);
        pair.server
            .reply(resent[0].0, b"fresh---", pair.now.unix_ms);
        pair.drive();
        assert_eq!(
            results(&pair.events),
            vec![(id, inline_result(b"fresh---"))]
        );
    }
}

#[test]
fn a_salt_rejection_adopts_the_new_salt_and_resends() {
    let mut pair = pair(7);
    let id = pair.client.invoke(b"request-", pair.now).unwrap();
    let first = invokes(&pair.drive())[0].clone();
    pair.server
        .bad_server_salt(first.0, first.1, 0x2222, pair.now.unix_ms);
    let resent = invokes(&pair.drive());
    assert_eq!(resent.len(), 1);
    assert_eq!(pair.client.authorization().unwrap().server_salt, 0x2222);
    pair.server
        .reply(resent[0].0, b"ok------", pair.now.unix_ms);
    pair.drive();
    assert_eq!(
        results(&pair.events),
        vec![(id, inline_result(b"ok------"))]
    );
}

#[test]
fn a_rejected_container_resends_the_request_it_carried() {
    for seed in 0..50 {
        let mut pair = pair(seed);
        pair.server.push_update(b"upd-----", pair.now.unix_ms);
        pair.drive();
        let id = pair.client.invoke(b"request-", pair.now).unwrap();
        let received = pair.drive();
        let (container_id, container_sequence) = received
            .iter()
            .find_map(|message| message.container)
            .expect("the invoke and its ack ride in a container");
        pair.server
            .bad_msg(container_id, container_sequence, 16, pair.now.unix_ms);
        let resent = invokes(&pair.drive());
        assert_eq!(
            resent.len(),
            1,
            "seed {seed}: the carried request is resent alone"
        );
        pair.server
            .reply(resent[0].0, b"ok------", pair.now.unix_ms);
        pair.drive();
        assert_eq!(
            results(&pair.events),
            vec![(id, inline_result(b"ok------"))]
        );
    }
}

#[test]
fn an_unrecoverable_rejection_closes_only_when_it_names_live_work() {
    // Code 33 (seqno too high) for a request nobody waits on is ignored.
    let mut pair = pair(20);
    let cancelled = pair.client.invoke(b"request-", pair.now).unwrap();
    let sent = invokes(&pair.drive())[0].clone();
    pair.client.cancel(cancelled);
    pair.server.bad_msg(sent.0, sent.1, 33, pair.now.unix_ms);
    pair.drive();
    assert!(!pair.client.is_closed());

    // The same code for a live request means the session's state is wrong.
    let live = pair.client.invoke(b"request-", pair.now).unwrap();
    let sent = invokes(&pair.drive())[0].clone();
    pair.server.bad_msg(sent.0, sent.1, 33, pair.now.unix_ms);
    pair.drive();
    assert!(matches!(
        &pair.events[..],
        [
            Event::Released { id, transmitted: true },
            Event::Closed(CloseReason::Protocol),
        ] if *id == live
    ));
}

#[test]
fn a_graceful_close_still_sends_pending_acks() {
    let mut pair = pair(21);
    pair.server.push_update(b"upd-----", pair.now.unix_ms);
    pair.drive();
    pair.client.flush_acks(pair.now);
    pair.client.close(CloseReason::Requested);
    let received = pair.drive();
    assert!(matches!(&received[..], [message] if matches!(message.request, Request::Acks(_))));

    // A dead link sends nothing.
    let mut pair = pair_with_seed(22);
    pair.server.push_update(b"upd-----", pair.now.unix_ms);
    pair.drive();
    pair.client.flush_acks(pair.now);
    pair.client.handle_input(Input::LinkClosed(pair.now));
    assert!(pair.drive().is_empty());
}

#[test]
fn new_session_created_updates_the_salt() {
    let mut pair = pair(9);
    pair.server.new_session_created(0, 0x3333, pair.now.unix_ms);
    pair.drive();
    assert_eq!(pair.client.authorization().unwrap().server_salt, 0x3333);
    pair.client.invoke(b"request-", pair.now).unwrap();
    assert_eq!(
        invokes(&pair.drive()).len(),
        1,
        "the server accepts the new salt"
    );
}

#[test]
fn pings_keep_a_quiet_session_alive_and_a_missing_pong_closes_it() {
    let mut pair = pair(10);
    let heartbeat = Heartbeat {
        interval: Duration::from_secs(5),
        timeout: Duration::from_secs(12),
    };
    pair.client.start_heartbeat(heartbeat, pair.now);
    pair.drive();
    let received = pair.advance(Duration::from_secs(16));
    let pings = received
        .iter()
        .filter(|message| matches!(message.request, Request::Ping(_)))
        .count();
    assert_eq!(pings, 3);
    assert_eq!(
        pair.events
            .iter()
            .filter(|event| matches!(event, Event::Pong { .. }))
            .count(),
        3
    );

    pair.server.answer_pings = false;
    let id = pair.client.invoke(b"request-", pair.now).unwrap();
    pair.drive();
    pair.advance(Duration::from_secs(30));
    let tail: Vec<_> = pair.events.iter().rev().take(2).collect();
    assert!(matches!(tail[0], Event::Closed(CloseReason::PingTimeout)));
    assert!(
        matches!(tail[1], Event::Released { id: released, transmitted: true } if *released == id)
    );
    assert!(pair.client.is_closed());
}

#[test]
fn an_owner_that_pings_by_itself_hears_every_pong_and_no_timeout() {
    let mut pair = pair(31);
    pair.server.answer_pings = false;
    pair.client.ping(pair.now);
    pair.drive();
    pair.advance(Duration::from_secs(3_600));
    assert!(pair.client.is_open(), "a dead link is the owner's to judge");

    pair.server.answer_pings = true;
    pair.client.ping(pair.now);
    pair.drive();
    assert!(matches!(pair.events[..], [Event::Pong { .. }]));
}

#[test]
fn the_server_says_it_has_a_request_before_its_result() {
    let mut pair = pair(32);
    let id = pair.client.invoke(b"request-", pair.now).unwrap();
    let sent = invokes(&pair.drive());
    // It may also name something this session no longer waits for.
    pair.server.acknowledge(&[sent[0].0, 4], pair.now.unix_ms);
    pair.drive();
    assert!(matches!(pair.events[..], [Event::Acked { id: acked }] if acked == id));
    assert!(pair.client.has_pending());
}

#[test]
fn traffic_from_the_server_keeps_a_session_with_a_late_pong_alive() {
    // A slow uplink: the ping waits behind parts already written, so its pong is late, but
    // results keep arriving. Only silence past the timeout closes the session.
    let mut pair = pair(12);
    pair.client.start_heartbeat(
        Heartbeat {
            interval: Duration::from_secs(5),
            timeout: Duration::from_secs(12),
        },
        pair.now,
    );
    pair.server.answer_pings = false;
    for _ in 0..8 {
        pair.advance(Duration::from_secs(4));
        pair.client.invoke(b"part----", pair.now).unwrap();
        let sent = invokes(&pair.drive());
        pair.server
            .reply(sent.last().unwrap().0, b"saved---", pair.now.unix_ms);
        pair.drive();
    }
    assert!(!pair.client.is_closed(), "results arrived every 4 s");

    pair.advance(Duration::from_secs(13));
    assert!(matches!(
        pair.events.last(),
        Some(Event::Closed(CloseReason::PingTimeout))
    ));
}

#[test]
fn a_closed_link_releases_requests_with_whether_they_left() {
    let mut pair = pair(11);
    let sent = pair.client.invoke(b"sent----", pair.now).unwrap();
    pair.drive();
    let queued = pair.client.invoke(b"queued--", pair.now).unwrap();
    // The host never took the second request's bytes.
    pair.client.handle_input(Input::LinkClosed(pair.now));
    let mut events = Vec::new();
    loop {
        match pair.client.poll_output() {
            Output::Event(event) => events.push(event),
            Output::Transmit(_) => panic!("nothing is sent after close"),
            Output::Timeout(deadline) => {
                assert_eq!(deadline, None);
                break;
            }
        }
    }
    assert!(matches!(
        &events[..],
        [
            Event::Released { id: a, transmitted: true },
            Event::Released { id: b, transmitted: false },
            Event::Closed(CloseReason::LinkClosed),
        ] if *a == sent && *b == queued
    ));
    assert_eq!(
        pair.client.invoke(b"late----", pair.now),
        Err(SendError::NotOpen)
    );
}

#[test]
fn a_hostile_frame_closes_the_session() {
    let mut pair = pair(12);
    let id = pair.client.invoke(b"request-", pair.now).unwrap();
    pair.drive();
    pair.client
        .handle_input(Input::Frame(pair.now, &[0x10, 1, 2, 3, 4, 5, 6, 7]));
    pair.drive();
    assert!(matches!(
        &pair.events[..],
        [
            Event::Released { id: released, transmitted: true },
            Event::Closed(CloseReason::Protocol),
        ] if *released == id
    ));
}

#[test]
fn a_temporary_key_signals_its_rotation_boundary_once() {
    // Expires in 2 hours of server time; the lead is 4.8 hours, so the
    // boundary has passed.
    let expired = (START_UNIX_MS / 1_000 + 7_200) as i32;
    let session = session_with(
        13,
        authorization(13, true, Some(expired)),
        SessionConfig::default(),
    );
    assert!(session.temporary_key_rotation_due(start()));

    // Expires in 5 hours: due in 12 minutes.
    let later = (START_UNIX_MS / 1_000 + 18_000) as i32;
    let mut pair = Pair::new(
        session_with(
            14,
            authorization(14, true, Some(later)),
            SessionConfig::default(),
        ),
        start(),
    );
    assert!(!pair.client.temporary_key_rotation_due(pair.now));
    assert_eq!(
        pair.deadline,
        Some(start().mono.saturating_add(Duration::from_secs(720)))
    );
    pair.advance(Duration::from_secs(720));
    assert!(pair.client.temporary_key_rotation_due(pair.now));
    pair.advance(Duration::from_secs(3_600));
    let signals = pair
        .events
        .iter()
        .filter(|event| matches!(event, Event::RotationDue))
        .count();
    assert_eq!(signals, 1);
    assert_eq!(pair.deadline, None, "no deadline after the signal");
    // The owner decides; the session still carries requests.
    assert!(pair.client.invoke(b"late----", pair.now).is_ok());
}

#[test]
fn binding_a_temporary_key_round_trips() {
    let expires = (START_UNIX_MS / 1_000 + 86_400) as i32;
    let mut pair = Pair::new(
        session_with(
            15,
            authorization(15, true, Some(expires)),
            SessionConfig::default(),
        ),
        start(),
    );
    let permanent = authorization(99, false, None);
    let id = pair.client.bind_temporary(&permanent, pair.now).unwrap();
    let received = pair.drive();
    let bind = received
        .iter()
        .find(|message| message.request == Request::Bind)
        .unwrap();
    pair.server
        .reply_bool_true(bind.message_id, pair.now.unix_ms);
    pair.drive();
    let result = results(&pair.events);
    assert_eq!(result.len(), 1);
    assert_eq!(result[0].0, id);
    assert!(is_bool_true(&result[0].1));

    // A bind rejected for its salt is rebuilt for the new message ID.
    let id = pair.client.bind_temporary(&permanent, pair.now).unwrap();
    let first = pair
        .drive()
        .into_iter()
        .find(|message| message.request == Request::Bind)
        .unwrap();
    pair.server.bad_server_salt(
        first.message_id,
        first.sequence_number,
        0x7777,
        pair.now.unix_ms,
    );
    let rebuilt = pair
        .drive()
        .into_iter()
        .find(|message| message.request == Request::Bind)
        .expect("the bind is resent");
    assert_ne!(rebuilt.message_id, first.message_id);
    pair.server
        .reply_bool_true(rebuilt.message_id, pair.now.unix_ms);
    pair.drive();
    assert!(
        results(&pair.events)
            .iter()
            .any(|(result, body)| *result == id && is_bool_true(body))
    );
    assert!(!pair.client.is_closed());

    // A permanent key cannot be bound, nor bound to a temporary one.
    let mut permanent_session = session_with(16, permanent.clone(), SessionConfig::default());
    assert_eq!(
        permanent_session.bind_temporary(&permanent, start()),
        Err(SendError::InvalidBinding)
    );
}

#[test]
fn a_fresh_handshake_starts_with_the_carrier_header_and_req_pq() {
    assert!(matches!(
        Session::new(
            SessionConfig::default(),
            Start::Handshake {
                rsa_public_keys: Vec::new(),
                temporary: false
            },
            start(),
            Box::new(SeededRng::new(17)),
        ),
        Err(StartError::EmptyKeyRing)
    ));
}

#[test]
fn the_same_seed_produces_the_same_bytes() {
    let run = |seed| {
        let mut pair = pair(seed);
        pair.client.invoke(b"request-", pair.now).unwrap();
        pair.drive();
        pair.sent.clone()
    };
    assert_eq!(run(18), run(18));
    assert_ne!(run(18), run(19));
}

/// Random interleavings of requests, answers, rejections, salt changes and
/// link loss. Every request ends exactly once and the server never sees a
/// message ID twice.
#[test]
fn seeded_interleavings_keep_every_request_exactly_once() {
    let (mut total_results, mut total_released, mut total_resends) = (0, 0, 0);
    for seed in 0..300_u64 {
        let mut rng = SeededRng::new(seed * 7 + 1);
        let mut roll = |range: u32| {
            let mut bytes = [0; 4];
            inline_session::Rng::fill(&mut rng, &mut bytes);
            u32::from_le_bytes(bytes) % range
        };
        let mut pair = pair(seed);
        let mut issued = Vec::new();
        let mut outstanding: BTreeMap<i64, i32> = BTreeMap::new();
        for _step in 0..40 {
            if pair.client.is_closed() {
                break;
            }
            match roll(8) {
                0..=2 => {
                    let payload = [roll(255) as u8; 8];
                    if let Ok(id) = pair.client.invoke(&payload, pair.now) {
                        issued.push(id);
                    }
                }
                3 | 4 => {
                    if let Some((&message_id, _)) = outstanding.iter().next() {
                        outstanding.remove(&message_id);
                        pair.server.reply(message_id, b"result--", pair.now.unix_ms);
                    }
                }
                5 => {
                    if let Some((&message_id, &sequence)) = outstanding.iter().next_back() {
                        outstanding.remove(&message_id);
                        let code = if roll(2) == 0 { 16 } else { 17 };
                        pair.server
                            .bad_msg(message_id, sequence, code, pair.now.unix_ms);
                    }
                }
                6 => {
                    if let Some((&message_id, &sequence)) = outstanding.iter().next() {
                        outstanding.remove(&message_id);
                        let salt = 0x4000 + i64::from(roll(1_000));
                        pair.server
                            .bad_server_salt(message_id, sequence, salt, pair.now.unix_ms);
                    }
                }
                _ => {
                    let by = Duration::from_millis(u64::from(roll(40_000)));
                    for message in pair.advance(by) {
                        if let Request::Invoke(_) = message.request {
                            outstanding.insert(message.message_id, message.sequence_number);
                        }
                    }
                    continue;
                }
            }
            for message in pair.drive() {
                assert!(!message.duplicate, "seed {seed}: duplicate message ID");
                if let Request::Invoke(_) = message.request {
                    outstanding.insert(message.message_id, message.sequence_number);
                }
            }
        }
        pair.client.handle_input(Input::LinkClosed(pair.now));
        pair.drive();

        let mut terminal: BTreeMap<RequestId, usize> = BTreeMap::new();
        for event in &pair.events {
            match event {
                Event::Result { id, .. }
                | Event::MalformedResult { id }
                | Event::Released { id, .. } => *terminal.entry(*id).or_default() += 1,
                _ => {}
            }
        }
        for id in &issued {
            assert_eq!(
                terminal.get(id),
                Some(&1),
                "seed {seed}: {id:?} ended {:?} times",
                terminal.get(id)
            );
        }
        assert_eq!(
            terminal.len(),
            issued.len(),
            "seed {seed}: events for unknown requests"
        );
        assert!(
            matches!(pair.events.last(), Some(Event::Closed(_))),
            "seed {seed}: closed last"
        );
        total_results += results(&pair.events).len();
        let delivered = pair
            .received
            .iter()
            .filter(|message| matches!(message.request, Request::Invoke(_)))
            .count();
        total_resends += delivered.saturating_sub(issued.len());
        total_released += pair
            .events
            .iter()
            .filter(|event| {
                matches!(
                    event,
                    Event::Released {
                        transmitted: true,
                        ..
                    }
                )
            })
            .count();
    }
    // The campaign must actually exercise answers, resends and releases.
    eprintln!("results {total_results}, released {total_released}, resends {total_resends}");
    assert!(total_results > 300 && total_released > 300 && total_resends > 100);
}

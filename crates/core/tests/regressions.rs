//! One test per bug the independent review found in the first sync engine.
//! Each reproduces the original scenario and asserts the fixed behaviour.

use inline_core::sync::{
    BucketKey, ChatPeer, Event, Input, Problem, Request, RequestFailure, Response, StoreOp,
    StoreResult, SyncConfig,
};
use inline_core::testing::{Entry, Harness, RepairMode, hint_for, update_for};
use inline_protocol::proto;
use std::time::Duration;

const CHAT: BucketKey = BucketKey::Chat(ChatPeer::Chat(10));
const SPACE: BucketKey = BucketKey::Space(1);

fn problems(h: &Harness) -> Vec<Problem> {
    h.events
        .iter()
        .filter_map(|e| match e {
            Event::Problem { problem, .. } => Some(*problem),
            _ => None,
        })
        .collect()
}

fn state_requests(h: &Harness) -> usize {
    h.requests
        .iter()
        .filter(|(_, r)| matches!(r, Request::GetUpdatesState(_)))
        .count()
}

/// Steps one answer at a time, like `settle`, calling `before` on each write.
fn run(h: &mut Harness, mut before: impl FnMut(&mut Harness) -> bool) {
    for _ in 0..10_000 {
        if !h.writes.is_empty() {
            if !before(h) {
                h.commit(0);
            }
        } else if !h.requests.is_empty() {
            h.answer(0);
        } else if let Some(at) = h.deadline {
            let by = at.saturating_duration_since(h.now);
            h.advance(by.max(Duration::from_millis(1)));
        } else {
            return;
        }
    }
    panic!("did not settle");
}

#[test]
fn seeding_before_connecting_applies_no_user_history() {
    let mut h = Harness::new(SyncConfig::default(), 14);
    for _ in 0..50 {
        h.server_write(BucketKey::User, false);
    }
    h.input(Input::SeedCurrent);
    h.input(Input::Connected);
    let mut history = 0;
    run(&mut h, |h| {
        if let StoreOp::Apply {
            bucket: BucketKey::User,
            updates,
            ..
        } = &h.writes[0].1
        {
            history += updates.len();
        }
        false
    });
    assert_eq!(history, 0);
    assert_eq!(h.store.cursor(BucketKey::User).seq, 50);
    // New user updates after the seed still arrive.
    h.server_write(BucketKey::User, true);
    h.settle();
    assert_eq!(h.store.cursor(BucketKey::User).seq, 51);
}

#[test]
fn a_hint_that_never_becomes_visible_does_not_wedge_discovery() {
    let mut h = Harness::new(SyncConfig::default(), 7);
    h.store.last_sync_date = h.date();
    h.restart();
    h.advance(Duration::from_secs(100));
    h.server_write(CHAT, false);
    h.input(Input::Connected);
    let idx = h
        .requests
        .iter()
        .position(|(_, r)| matches!(r, Request::GetUpdatesState(_)))
        .unwrap();
    let (op, _) = h.requests.remove(idx);
    // The hint is ahead of what reads can see.
    h.input(Input::Live(vec![hint_for(CHAT, 3)]));
    let date = h.date();
    h.input(Input::Response(
        op,
        Ok(Response::UpdatesState(proto::GetUpdatesStateResult {
            date,
            updates_found: Some(true),
            seq: Some(0),
        })),
    ));
    h.settle();
    assert!(problems(&h).contains(&Problem::BehindTarget));
    assert!(
        !h.sync.is_catching_up(),
        "the round gave up instead of waiting forever"
    );
    // Later the server catches up, and the next look finds it.
    h.server_write(CHAT, false);
    h.server_write(CHAT, false);
    h.advance(Duration::from_secs(60));
    h.input(Input::Discover);
    assert_eq!(state_requests(&h), 1);
    h.settle();
    h.assert_converged();
}

#[test]
fn a_failed_checkpoint_save_then_a_new_target_does_not_spin() {
    let mut h = Harness::new(SyncConfig::default(), 41);
    h.input(Input::Connected);
    h.settle();
    h.advance(Duration::from_secs(60));
    h.input(Input::Discover);
    loop {
        if let Some(i) = h
            .writes
            .iter()
            .position(|(_, w)| matches!(w, StoreOp::SaveCheckpoint { .. }))
        {
            h.fail_write(i, false);
            break;
        }
        if !h.writes.is_empty() {
            h.commit(0);
        } else {
            h.answer(0);
        }
    }
    h.server_write(CHAT, false);
    h.input(Input::Live(vec![hint_for(CHAT, 1)]));
    h.advance(Duration::from_secs(10));
    for _ in 0..20 {
        assert_ne!(h.deadline, Some(h.now), "zero-time deadline");
        h.input(Input::Timeout);
    }
    h.settle();
    h.assert_converged();
}

#[test]
fn a_repair_waiting_for_capacity_with_a_due_gap_does_not_spin() {
    let config = SyncConfig {
        max_concurrent_fetches: 1,
        ..SyncConfig::default()
    };
    let mut h = Harness::new(config, 6);
    h.input(Input::Connected);
    h.settle();
    h.server_write(CHAT, true);
    h.fail_write(0, true);
    h.server_write(SPACE, false);
    h.input(Input::Live(vec![hint_for(SPACE, 1)]));
    h.advance(Duration::from_secs(2));
    h.server_write(CHAT, false);
    h.server_write(CHAT, true);
    h.advance(Duration::from_millis(300));
    for _ in 0..20 {
        assert_ne!(h.deadline, Some(h.now), "zero-time deadline");
        h.input(Input::Timeout);
    }
    h.settle();
    h.assert_converged();
}

#[test]
fn a_failed_live_write_waits_before_trying_again() {
    let mut h = Harness::new(SyncConfig::default(), 31);
    h.input(Input::Connected);
    h.settle();
    h.server_write(CHAT, true);
    h.fail_write(0, false);
    assert!(h.writes.is_empty(), "no immediate re-issue");
    let delay = h.deadline.unwrap().saturating_duration_since(h.now);
    assert!(delay >= Duration::from_millis(800), "{delay:?}");
    h.settle();
    h.assert_converged();
}

#[test]
fn a_live_copy_that_contradicts_the_page_yields_to_it() {
    let mut h = Harness::new(SyncConfig::default(), 3);
    h.input(Input::Connected);
    h.settle();
    h.server_write(SPACE, false);
    let mut wrong = h.server_write(SPACE, false);
    wrong.update = Some(proto::update::Update::SpaceSettings(
        proto::UpdateSpaceSettings {
            space_id: 1,
            settings: Some(Default::default()),
        },
    ));
    h.input(Input::Live(vec![wrong]));
    h.settle();
    assert!(problems(&h).contains(&Problem::LiveConflict));
    assert!(
        !problems(&h)
            .iter()
            .any(|p| matches!(p, Problem::Malformed(_)))
    );
    h.assert_converged();
}

#[test]
fn a_press_that_arrives_across_a_gap_keeps_its_secret_answers() {
    let press = |text: Option<&str>| proto::Update {
        seq: Some(2),
        update: Some(proto::update::Update::MessageActionInvoked(
            proto::UpdateMessageActionInvoked {
                interaction_id: 2,
                form: Some(proto::MessageFormSubmission {
                    values: vec![proto::MessageFormValue {
                        redacted: text.is_none(),
                        value: text
                            .map(|text| proto::message_form_value::Value::Text(text.to_owned())),
                        ..Default::default()
                    }],
                }),
                ..Default::default()
            },
        )),
        ..Default::default()
    };
    let mut h = Harness::new(SyncConfig::default(), 3);
    h.input(Input::Connected);
    h.settle();
    h.server_write(BucketKey::User, false);
    let stored = Entry::Update(Box::new(press(None)));
    h.server.skip(BucketKey::User, stored, h.date());
    h.input(Input::Live(vec![press(Some("key"))]));
    let mut applied = Vec::new();
    run(&mut h, |h| {
        if let StoreOp::Apply { updates, .. } = &h.writes[0].1 {
            applied.extend(updates.clone());
        }
        false
    });
    assert_eq!(applied.len(), 2);
    assert_eq!(applied[1], press(Some("key")));
    assert!(!problems(&h).contains(&Problem::LiveConflict));
    assert_eq!(h.store.cursor(BucketKey::User).seq, 2);
}

#[test]
fn a_repair_inside_a_latest_pass_keeps_catching_up() {
    let config = SyncConfig {
        page_limit: 2,
        ..SyncConfig::default()
    };
    let mut h = Harness::new(config, 4);
    h.store.repair_mode = RepairMode::AtTarget;
    h.input(Input::Connected);
    h.settle();
    for _ in 0..6 {
        h.server_write(BucketKey::User, false);
    }
    h.input(Input::Discover);
    let mut failed = false;
    run(&mut h, |h| {
        if !failed
            && matches!(
                h.writes[0].1,
                StoreOp::Apply {
                    bucket: BucketKey::User,
                    ..
                }
            )
        {
            failed = true;
            h.fail_write(0, true);
            return true;
        }
        false
    });
    h.assert_converged();
}

#[test]
fn a_gap_whose_fill_never_becomes_visible_recovers_later() {
    let mut h = Harness::new(SyncConfig::default(), 5);
    h.input(Input::Connected);
    h.settle();
    h.server_write(CHAT, false);
    // Live seq 3 arrives before seq 2 is visible to reads.
    let early = update_for(CHAT, 3, h.date());
    h.input(Input::Live(vec![early]));
    h.settle();
    assert!(problems(&h).contains(&Problem::BehindTarget));
    assert!(!h.sync.is_catching_up());
    h.server_write(CHAT, false);
    h.server_write(CHAT, false);
    // The next look finds the bucket.
    h.input(Input::Discover);
    h.settle();
    h.assert_converged();
}

#[test]
fn a_gap_whose_fill_takes_seconds_to_become_visible_needs_nobody_to_ask() {
    let mut h = Harness::new(SyncConfig::default(), 5);
    h.input(Input::Connected);
    h.settle();
    h.server_write(CHAT, false);
    let early = update_for(CHAT, 3, h.date());
    h.input(Input::Live(vec![early]));
    while !problems(&h).contains(&Problem::BehindTarget) {
        if !h.writes.is_empty() {
            h.commit(0);
        } else if !h.requests.is_empty() {
            h.answer(0);
        } else {
            let at = h.deadline.expect("it keeps looking");
            h.advance(at.saturating_duration_since(h.now));
        }
    }
    h.server_write(CHAT, false);
    h.server_write(CHAT, false);
    h.settle();
    h.assert_converged();
}

#[test]
fn a_promise_the_server_never_keeps_is_not_asked_about_forever() {
    let mut h = Harness::new(SyncConfig::default(), 7);
    h.store.last_sync_date = h.date();
    h.restart();
    h.advance(Duration::from_secs(100));
    h.server_write(CHAT, false);
    h.input(Input::Connected);
    let mut rounds = 0;
    let end = h.now.saturating_add(Duration::from_secs(3_600));
    while h.now < end {
        if !h.writes.is_empty() {
            h.commit(0);
        } else if let Some(at) = h
            .requests
            .iter()
            .position(|(_, r)| matches!(r, Request::GetUpdatesState(_)))
        {
            // Every round hints at an update that no page has.
            rounds += 1;
            let (op, _) = h.requests.remove(at);
            h.input(Input::Live(vec![hint_for(CHAT, 3)]));
            let state = proto::GetUpdatesStateResult {
                date: h.date(),
                updates_found: Some(true),
                seq: Some(0),
            };
            h.input(Input::Response(op, Ok(Response::UpdatesState(state))));
        } else if !h.requests.is_empty() {
            h.answer(0);
        } else {
            let Some(at) = h.deadline else { break };
            h.advance(at.saturating_duration_since(h.now));
        }
    }
    assert!((2..=5).contains(&rounds), "{rounds} rounds");
    assert!(!h.sync.is_catching_up());
}

#[test]
fn an_empty_page_that_skipped_sequences_is_not_final() {
    let config = SyncConfig {
        page_limit: 2,
        ..SyncConfig::default()
    };
    let mut h = Harness::new(config, 8);
    h.input(Input::Connected);
    h.settle();
    let date = h.date();
    h.server.skip(BucketKey::User, Entry::Irrelevant, date);
    h.server.skip(BucketKey::User, Entry::Irrelevant, date);
    for _ in 0..3 {
        h.server_write(BucketKey::User, false);
    }
    h.input(Input::Discover);
    h.settle();
    h.assert_converged();
}

#[test]
fn an_unsequenced_update_does_not_move_the_checkpoint() {
    let mut h = Harness::new(SyncConfig::default(), 9);
    h.store.last_sync_date = h.date();
    h.restart();
    h.input(Input::Connected);
    h.settle();
    let before = h.store.last_sync_date;
    h.advance(Duration::from_secs(10));
    // A chat update is lost; an unsequenced update dated later arrives.
    h.server_write(CHAT, false);
    let status = proto::Update {
        seq: None,
        date: Some(h.date() + 60),
        update: Some(proto::update::Update::UpdateUserStatus(Default::default())),
    };
    h.input(Input::Live(vec![status]));
    while !h.writes.is_empty() {
        h.commit(0);
    }
    assert_eq!(h.store.last_sync_date, before);
    h.restart();
    h.input(Input::Connected);
    h.settle();
    h.assert_converged();
}

#[test]
fn a_requested_look_runs_after_a_round_that_saved_nothing() {
    let mut h = Harness::new(SyncConfig::default(), 21);
    h.input(Input::Connected);
    h.settle();
    h.server_write(CHAT, false);
    h.input(Input::Discover);
    h.input(Input::Discover);
    h.settle();
    assert!(!h.sync.is_catching_up());
    assert!(h.requests.is_empty() && h.deadline.is_none());
}

#[test]
fn a_rejected_bucket_is_retired_and_does_not_hold_discovery() {
    // The chat fetch is refused for good.
    let mut h = Harness::new(SyncConfig::default(), 22);
    h.store.last_sync_date = h.date();
    h.restart();
    h.advance(Duration::from_secs(100));
    h.server_write(CHAT, false);
    h.input(Input::Connected);
    for _ in 0..100 {
        if let Some(i) = h.requests.iter().position(|(_, r)| {
            matches!(r, Request::GetUpdates(i)
                if i.bucket.as_ref().unwrap().r#type == CHAT.to_proto().r#type)
        }) {
            h.fail(i, RequestFailure::Rejected);
        } else if !h.writes.is_empty() {
            h.commit(0);
        } else if !h.requests.is_empty() {
            h.answer(0);
        } else {
            break;
        }
    }
    assert!(problems(&h).contains(&Problem::Retired));
    assert!(!h.sync.is_catching_up());
    assert!(
        h.store.last_sync_date > h.date() - 100,
        "the checkpoint moved without the chat"
    );
}

#[test]
fn repairs_wait_for_the_network() {
    let mut h = Harness::new(SyncConfig::default(), 23);
    h.input(Input::Connected);
    h.settle();
    h.server_write(CHAT, true);
    h.input(Input::Disconnected);
    h.fail_write(0, true);
    h.advance(Duration::from_secs(30));
    assert!(
        !h.writes
            .iter()
            .any(|(_, w)| matches!(w, StoreOp::Repair { .. })),
        "no repair offline"
    );
    h.input(Input::Connected);
    h.settle();
    h.assert_converged();
}

#[test]
fn a_write_reported_done_without_a_cursor_is_not_taken_as_committed() {
    let mut h = Harness::new(SyncConfig::default(), 24);
    h.input(Input::Connected);
    h.settle();
    h.server_write(CHAT, true);
    let (op, _) = h.writes.remove(0);
    h.input(Input::Stored(op, StoreResult::Done));
    assert_eq!(h.sync.cursor(CHAT).seq, 0);
    h.settle();
    h.assert_converged();
}

#[test]
fn an_answer_for_a_replaced_engine_is_ignored() {
    let mut h = Harness::new(SyncConfig::default(), 25);
    h.input(Input::Connected);
    h.server_write(CHAT, false);
    h.input(Input::Live(vec![hint_for(CHAT, 1)]));
    let stale: Vec<_> = h.requests.iter().map(|(op, _)| *op).collect();
    h.restart();
    h.input(Input::Connected);
    for op in stale {
        h.input(Input::Response(op, Err(RequestFailure::Transient)));
    }
    assert!(problems(&h).is_empty());
    h.input(Input::Live(vec![hint_for(CHAT, 1)]));
    h.settle();
    h.assert_converged();
}

#[test]
fn a_reconnect_restarts_a_round_stuck_on_a_failing_bucket() {
    let mut h = Harness::new(SyncConfig::default(), 26);
    h.store.last_sync_date = h.date();
    h.restart();
    h.advance(Duration::from_secs(100));
    h.server_write(CHAT, false);
    h.input(Input::Connected);
    // Discovery hints the chat; its fetch keeps failing.
    for _ in 0..10 {
        if let Some(i) = h
            .requests
            .iter()
            .position(|(_, r)| matches!(r, Request::GetUpdates(_)))
        {
            h.fail(i, RequestFailure::Transient);
        } else if !h.writes.is_empty() {
            h.commit(0);
        } else if !h.requests.is_empty() {
            h.answer(0);
        } else if let Some(at) = h.deadline {
            let by = at.saturating_duration_since(h.now);
            h.advance(by.max(Duration::from_millis(1)));
        }
    }
    // Meanwhile another bucket changes; a reconnect must look again at once.
    h.server_write(SPACE, false);
    h.input(Input::Disconnected);
    h.input(Input::Connected);
    assert_eq!(state_requests(&h), 1, "a fresh round on reconnect");
    h.settle();
    h.assert_converged();
}

#[test]
fn an_explicit_catch_up_fetches_the_bucket() {
    let mut h = Harness::new(SyncConfig::default(), 27);
    h.input(Input::Connected);
    h.settle();
    h.server_write(CHAT, false);
    h.server_write(CHAT, false);
    h.input(Input::CatchUp {
        bucket: CHAT,
        through: 2,
    });
    h.settle();
    h.assert_converged();
}

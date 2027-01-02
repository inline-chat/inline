//! Sync scenarios against the in-process bucket server and store. No sockets,
//! no database, no timers: structs in, structs out, virtual time.

use inline_core::sync::{
    Bootstrap, BucketKey, ChatPeer, Cursor, Event, Input, Problem, RepairReason, Request,
    RequestFailure, Response, StoreOp, StoreResult, SyncConfig,
};
use inline_core::testing::{EPOCH, Entry, Harness, hint_for};
use inline_protocol::proto;
use inline_session::{Rng, SeededRng};
use std::time::Duration;

const CHAT: BucketKey = BucketKey::Chat(ChatPeer::Chat(10));
const DM: BucketKey = BucketKey::Chat(ChatPeer::User(20));
const SPACE: BucketKey = BucketKey::Space(1);

fn connected(config: SyncConfig, seed: u64) -> Harness {
    let mut harness = Harness::new(config, seed);
    harness.input(Input::Connected);
    harness.settle();
    harness
}

fn fetches(harness: &Harness) -> Vec<(BucketKey, i64)> {
    harness
        .requests
        .iter()
        .filter_map(|(_, request)| match request {
            Request::GetUpdates(input) => {
                let bucket = input.bucket.as_ref().unwrap();
                let key = match bucket.r#type.as_ref().unwrap() {
                    inline_protocol::proto::update_bucket::Type::User(_) => BucketKey::User,
                    inline_protocol::proto::update_bucket::Type::Space(space) => {
                        BucketKey::Space(space.space_id)
                    }
                    inline_protocol::proto::update_bucket::Type::Chat(_) => CHAT,
                };
                Some((key, input.start_seq))
            }
            _ => None,
        })
        .collect()
}

fn problems(harness: &Harness) -> Vec<Problem> {
    harness
        .events
        .iter()
        .filter_map(|event| match event {
            Event::Problem { problem, .. } => Some(*problem),
            _ => None,
        })
        .collect()
}

#[test]
fn contiguous_live_updates_apply_without_a_fetch() {
    let mut harness = connected(SyncConfig::default(), 1);
    for _ in 0..3 {
        harness.server_write(CHAT, true);
    }
    // Seq 1 is contiguous from zero: no request, three writes in order.
    assert!(harness.requests.is_empty());
    harness.settle();
    assert_eq!(harness.store.cursor(CHAT).seq, 3);
    harness.assert_converged();
}

#[test]
fn a_gap_waits_for_late_live_updates_before_fetching() {
    let mut harness = connected(SyncConfig::default(), 2);
    let first = harness.server_write(CHAT, false);
    harness.server_write(CHAT, true);
    harness.advance(Duration::from_millis(200));
    assert!(fetches(&harness).is_empty(), "inside the grace period");
    harness.input(Input::Live(vec![first]));
    harness.settle();
    assert!(fetches(&harness).is_empty());
    harness.assert_converged();
}

#[test]
fn an_unfilled_gap_fetches_after_the_grace_period() {
    let mut harness = connected(SyncConfig::default(), 3);
    harness.server_write(CHAT, false);
    harness.server_write(CHAT, true);
    harness.advance(Duration::from_millis(299));
    assert!(fetches(&harness).is_empty());
    harness.advance(Duration::from_millis(1));
    assert_eq!(fetches(&harness), vec![(CHAT, 0)]);
    harness.settle();
    harness.assert_converged();
}

#[test]
fn a_hint_fetches_through_its_target_in_pages() {
    let config = SyncConfig {
        page_limit: 2,
        ..SyncConfig::default()
    };
    let mut harness = connected(config, 4);
    for _ in 0..5 {
        harness.server_write(SPACE, false);
    }
    harness.input(Input::Live(vec![hint_for(SPACE, 5)]));
    let mut pages = 0;
    while !harness.requests.is_empty() || !harness.writes.is_empty() {
        if !harness.requests.is_empty() {
            pages += 1;
            harness.answer(0);
        } else {
            harness.commit(0);
        }
    }
    assert_eq!(pages, 3);
    harness.settle();
    harness.assert_converged();
}

#[test]
fn history_past_the_replay_limit_is_rebuilt_from_a_snapshot() {
    let mut harness = connected(SyncConfig::default(), 5);
    harness.server.replay_limit = 3;
    for _ in 0..10 {
        harness.server_write(CHAT, false);
    }
    harness.input(Input::Live(vec![hint_for(CHAT, 10)]));
    harness.settle();
    assert!(harness.store.effects[&CHAT].contains(&1));
    harness.assert_converged();
}

#[test]
fn classified_skips_advance_or_repair() {
    let mut harness = connected(SyncConfig::default(), 6);
    let date = harness.date();
    harness.server_write(CHAT, false);
    harness.server.skip(CHAT, Entry::Irrelevant, date);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 3)]));
    harness.settle();
    harness.assert_converged();
    assert_eq!(harness.store.effects[&CHAT].len(), 2);

    // A snapshot-only effect can only arrive through a repair.
    harness.server.skip(CHAT, Entry::SnapshotOnly, date);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 5)]));
    harness.settle();
    harness.assert_converged();
    assert!(harness.store.effects[&CHAT].contains(&4));
}

/// A newer server can store a kind of update this build has no name for. It is
/// passed over, live or fetched, and what follows it still arrives.
#[test]
fn an_update_this_build_cannot_read_is_passed_over() {
    let mut harness = connected(SyncConfig::default(), 7);
    let date = harness.date();
    harness.server_write(CHAT, false);
    let unreadable = inline_protocol::proto::Update {
        seq: Some(2),
        date: Some(date),
        update: None,
    };
    let entry = Entry::Update(Box::new(unreadable.clone()));
    harness.server.skip(CHAT, entry, date);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![unreadable, hint_for(CHAT, 3)]));
    harness.settle();
    assert_eq!(harness.store.cursor(CHAT).seq, 3);
    assert_eq!(harness.store.effects[&CHAT], [1, 3].into());
    assert!(harness.store.violations.is_empty());
    assert!(problems(&harness).is_empty());
}

#[test]
fn discovery_saves_its_checkpoint_only_after_every_hinted_bucket_catches_up() {
    let mut harness = Harness::new(SyncConfig::default(), 7);
    harness.store.last_sync_date = harness.date();
    harness.restart();
    harness.advance(Duration::from_secs(100));
    for bucket in [CHAT, DM, SPACE] {
        harness.server_write(bucket, false);
        harness.server_write(bucket, false);
    }
    harness.input(Input::Connected);
    // Answer discovery; the hinted fetches are now outstanding.
    let state = harness
        .requests
        .iter()
        .position(|(_, request)| matches!(request, Request::GetUpdatesState(_)))
        .unwrap();
    harness.answer(state);
    assert!(
        !harness
            .writes
            .iter()
            .any(|(_, write)| matches!(write, StoreOp::SaveCheckpoint { .. })),
        "no checkpoint before the buckets catch up"
    );
    harness.settle();
    harness.assert_converged();
    assert_eq!(harness.store.last_sync_date, harness.date() - 15);
}

#[test]
fn discovery_without_hints_moves_no_checkpoint() {
    let mut harness = Harness::new(SyncConfig::default(), 8);
    harness.store.last_sync_date = harness.date();
    harness.restart();
    harness.advance(Duration::from_secs(100));
    // The server only finds a user-bucket change: it pushes no hint but says
    // updates were found. Nothing qualifies the checkpoint.
    harness.server_write(BucketKey::User, false);
    harness.input(Input::Connected);
    let (op, _) = harness.requests.remove(0);
    harness.input(Input::Response(
        op,
        Ok(inline_core::sync::Response::UpdatesState(
            inline_protocol::proto::GetUpdatesStateResult {
                date: harness.date(),
                updates_found: Some(true),
                seq: Some(1),
            },
        )),
    ));
    harness.settle();
    assert_eq!(harness.store.last_sync_date, harness.date() - 100);
    harness.assert_converged();
}

#[test]
fn a_cursor_conflict_reloads_and_refetches() {
    let mut harness = connected(SyncConfig::default(), 9);
    harness.server_write(CHAT, true);
    // Another writer moved the cursor before this write committed.
    harness
        .store
        .cursors
        .insert(CHAT, Cursor { seq: 1, date: 0 });
    harness.store.effects.entry(CHAT).or_default().insert(1);
    harness.server_write(CHAT, false);
    harness.commit(0);
    harness.input(Input::Live(vec![hint_for(CHAT, 2)]));
    harness.settle();
    harness.assert_converged();
}

#[test]
fn a_failed_fetch_backs_off_but_contiguous_live_data_does_not_wait() {
    let mut harness = connected(SyncConfig::default(), 10);
    harness.server_write(CHAT, false);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 2)]));
    harness.fail(0, RequestFailure::Transient);
    assert_eq!(problems(&harness), vec![Problem::RequestFailed]);
    let retry = harness.deadline.unwrap();
    let delay = retry.saturating_duration_since(harness.now);
    assert!((800..=1_200).contains(&delay.as_millis()), "{delay:?}");
    assert!(harness.requests.is_empty());

    harness.settle();
    harness.assert_converged();
}

#[test]
fn a_write_that_can_never_apply_rebuilds_the_bucket() {
    let mut harness = connected(SyncConfig::default(), 11);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 1)]));
    harness.answer(0);
    harness.fail_write(0, true);
    assert_eq!(
        problems(&harness),
        vec![Problem::StoreFailed { permanent: true }]
    );
    harness.settle();
    assert!(harness.store.effects[&CHAT].contains(&1));
    harness.assert_converged();
}

#[test]
fn a_final_page_behind_its_hint_retries_then_reports() {
    let mut harness = connected(SyncConfig::default(), 12);
    harness.server_write(CHAT, false);
    // The hint promises a write the server has not made visible.
    harness.input(Input::Live(vec![hint_for(CHAT, 3)]));
    for _ in 0..20 {
        if harness.requests.is_empty() && harness.writes.is_empty() {
            let at = harness.deadline.unwrap();
            harness.advance(at.saturating_duration_since(harness.now));
        } else if !harness.writes.is_empty() {
            harness.commit(0);
        } else {
            harness.answer(0);
        }
        if problems(&harness).contains(&Problem::BehindTarget) {
            break;
        }
    }
    assert!(problems(&harness).contains(&Problem::BehindTarget));
    harness.settle();
    assert_eq!(harness.store.cursor(CHAT).seq, 1);
}

#[test]
fn a_gap_during_a_failure_backoff_waits_for_the_backoff_instead_of_spinning() {
    let mut harness = connected(SyncConfig::default(), 12);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 3)]));
    for _ in 0..20 {
        if harness.requests.is_empty() && harness.writes.is_empty() {
            let at = harness.deadline.unwrap();
            harness.advance(at.saturating_duration_since(harness.now));
        } else if !harness.writes.is_empty() {
            harness.commit(0);
        } else {
            harness.answer(0);
        }
        if problems(&harness).contains(&Problem::BehindTarget) {
            break;
        }
    }
    assert!(problems(&harness).contains(&Problem::BehindTarget));
    // The bucket now backs off. A live update past a gap arrives meanwhile.
    let date = harness.date();
    harness.input(Input::Live(vec![inline_core::testing::update_for(
        CHAT, 9, date,
    )]));
    let grace = SyncConfig::default().gap_grace;
    harness.advance(grace + Duration::from_millis(1));
    // Until the backoff ends nothing can run, so the next deadline must not be "now".
    for _ in 0..100 {
        if !harness.requests.is_empty() || !harness.writes.is_empty() {
            break;
        }
        let Some(at) = harness.deadline else { break };
        assert!(
            at > harness.now,
            "deadline due immediately while the bucket backs off"
        );
        harness.advance(at.saturating_duration_since(harness.now));
    }
}

#[test]
fn nothing_is_sent_offline_and_work_resumes_on_reconnect() {
    let mut harness = connected(SyncConfig::default(), 13);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 1)]));
    assert_eq!(fetches(&harness).len(), 1);
    harness.input(Input::Disconnected);
    harness.advance(Duration::from_secs(10));
    assert!(harness.requests.is_empty());
    harness.input(Input::Connected);
    harness.settle();
    harness.assert_converged();
}

#[test]
fn seeding_starts_the_user_bucket_at_the_server_position() {
    let mut harness = Harness::new(SyncConfig::default(), 14);
    for _ in 0..50 {
        harness.server_write(BucketKey::User, false);
    }
    harness.online = true;
    harness.sync.handle_input(harness.now, Input::Connected);
    harness.input(Input::SeedCurrent);
    harness.settle();
    assert_eq!(harness.store.cursor(BucketKey::User).seq, 50);
    harness.assert_converged();
}

#[test]
fn fetch_capacity_is_shared_with_the_user_bucket_first() {
    let mut harness = connected(SyncConfig::default(), 15);
    let mut hints = Vec::new();
    for chat in 0..8 {
        let bucket = BucketKey::Chat(ChatPeer::Chat(100 + chat));
        harness.server_write(bucket, false);
        hints.push(hint_for(bucket, 1));
    }
    harness.server_write(BucketKey::User, false);
    hints.push(hint_for(BucketKey::User, 1));
    harness.input(Input::Live(hints));
    let in_flight = fetches(&harness);
    assert_eq!(in_flight.len(), 4);
    assert_eq!(in_flight[0].0, BucketKey::User);
    harness.settle();
    harness.assert_converged();
}

#[test]
fn status_reports_catching_up_and_idle() {
    let mut harness = connected(SyncConfig::default(), 16);
    harness.events.clear();
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 1)]));
    harness.settle();
    let statuses: Vec<bool> = harness
        .events
        .iter()
        .filter_map(|event| match event {
            Event::Status { catching_up } => Some(*catching_up),
            _ => None,
        })
        .collect();
    assert_eq!(statuses, vec![true, false]);
}

#[test]
fn a_stale_answer_after_reconnect_is_ignored() {
    let mut harness = connected(SyncConfig::default(), 17);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 1)]));
    let stale = harness.requests[0].0;
    harness.input(Input::Disconnected);
    harness.input(Input::Connected);
    // The old request's answer arrives anyway.
    harness.input(Input::Response(stale, Err(RequestFailure::Transient)));
    assert!(problems(&harness).is_empty());
    harness.settle();
    harness.assert_converged();
}

/// Random schedules of server writes (some invisible to reads for a while),
/// live delivery (lost, held back, duplicated, contradicting the page),
/// hints, skips, pruning, unsequenced updates, request failures and rate
/// limits, write failures, link loss, crashes, seeding and time, with repairs
/// committed three different ways. Checked at every step: the engine never
/// believes more than the store committed, fetch capacity holds, every apply
/// is the journal's update, and the checkpoint never passes a change the
/// client lacks. At the end the engine must go idle on its own, and after one
/// reconnect every bucket matches the journal.
#[test]
fn seeded_schedules_converge_to_the_server_journal() {
    use inline_core::testing::RepairMode;
    let buckets = [
        BucketKey::User,
        CHAT,
        DM,
        SPACE,
        BucketKey::Chat(ChatPeer::Chat(11)),
    ];
    let mut totals = [0_usize; 8];
    for seed in 0..400_u64 {
        let mut rng = SeededRng::new(seed.wrapping_mul(0x9e37) + 3);
        let mut roll = |range: u32| {
            let mut bytes = [0; 4];
            rng.fill(&mut bytes);
            u32::from_le_bytes(bytes) % range
        };
        let config = SyncConfig {
            page_limit: 1 + roll(4) as i32,
            max_concurrent_fetches: 1 + roll(3) as usize,
            live_buffer_limit: 2 + roll(8) as usize,
            ..SyncConfig::default()
        };
        let capacity = config.max_concurrent_fetches;
        let mut harness = Harness::new(config, seed);
        harness.store.repair_mode = match roll(3) {
            0 => RepairMode::AtHead,
            1 => RepairMode::AtTarget,
            _ => RepairMode::Probe,
        };
        harness.server.replay_limit = 3 + i64::from(roll(10));
        // A first run may seed: history before it is not replayed.
        if roll(4) == 0 {
            for _ in 0..roll(20) {
                harness.server_write(BucketKey::User, false);
            }
            harness.input(Input::SeedCurrent);
            totals[6] += 1;
        }
        harness.input(Input::Connected);
        harness.settle();
        let mut held: Vec<inline_protocol::proto::Update> = Vec::new();

        for _ in 0..60 {
            let bucket = buckets[roll(buckets.len() as u32) as usize];
            match roll(18) {
                0..=3 => {
                    let update = if roll(5) == 0 {
                        harness.server.write_hidden(bucket, harness.date())
                    } else {
                        harness.server_write(bucket, false)
                    };
                    match roll(5) {
                        0 => {} // lost
                        1 => held.push(update),
                        2 if harness.online => {
                            // A live copy that disagrees with the journal.
                            totals[7] += 1;
                            let mut wrong = update;
                            wrong.date = wrong.date.map(|date| date + 1);
                            harness.input(Input::Live(vec![wrong]));
                        }
                        _ if harness.online => {
                            let copies = 1 + roll(2) as usize;
                            harness.input(Input::Live(vec![update; copies]));
                        }
                        _ => {}
                    }
                }
                4 => {
                    if harness.online && !held.is_empty() {
                        let index = roll(held.len() as u32) as usize;
                        let update = held.remove(index);
                        harness.input(Input::Live(vec![update]));
                    }
                }
                5 => {
                    if harness.online {
                        // Hints may run ahead of what reads can see.
                        let head = harness.server.head(bucket);
                        if head > 0 {
                            harness.input(Input::Live(vec![hint_for(bucket, head)]));
                        }
                    }
                }
                6 => {
                    let date = harness.date();
                    let entry = if roll(3) == 0 {
                        Entry::SnapshotOnly
                    } else {
                        Entry::Irrelevant
                    };
                    harness.server.skip(bucket, entry, date);
                }
                7 | 8 => {
                    if !harness.requests.is_empty() {
                        let index = roll(harness.requests.len() as u32) as usize;
                        match roll(8) {
                            0 => {
                                totals[0] += 1;
                                harness.fail(index, RequestFailure::Transient);
                            }
                            1 => {
                                totals[5] += 1;
                                let retry_after =
                                    Some(Duration::from_millis(u64::from(roll(2_000))));
                                harness.fail(index, RequestFailure::RateLimited { retry_after });
                            }
                            _ => harness.answer(index),
                        }
                    }
                }
                9 | 10 => {
                    if !harness.writes.is_empty() {
                        let index = roll(harness.writes.len() as u32) as usize;
                        match roll(12) {
                            0 => {
                                totals[1] += 1;
                                harness.fail_write(index, false);
                            }
                            1 if !matches!(harness.writes[index].1, StoreOp::Repair { .. }) => {
                                totals[2] += 1;
                                harness.fail_write(index, true);
                            }
                            _ => harness.commit(index),
                        }
                    }
                }
                11 => {
                    let by = Duration::from_millis(u64::from(roll(3_000)));
                    harness.advance(by);
                }
                12 => {
                    if harness.online {
                        harness.input(Input::Disconnected);
                    } else {
                        harness.input(Input::Connected);
                    }
                }
                13 => {
                    if roll(4) == 0 {
                        totals[3] += 1;
                        harness.restart();
                        harness.input(Input::Connected);
                    }
                }
                14 => {
                    if harness.online {
                        harness.input(Input::Discover);
                    }
                }
                15 => harness.server.publish(),
                // An unsequenced update dated in the future.
                16 if harness.online => {
                    let date = harness.date() + i64::from(roll(120));
                    harness.input(Input::Live(vec![inline_protocol::proto::Update {
                        seq: None,
                        date: Some(date),
                        update: Some(inline_protocol::proto::update::Update::UpdateUserStatus(
                            Default::default(),
                        )),
                    }]));
                }
                _ => {}
            }
            assert!(
                harness.sync.in_flight() <= capacity,
                "seed {seed}: capacity"
            );
            for bucket in buckets {
                assert!(
                    harness.sync.cursor(bucket).seq <= harness.store.cursor(bucket).seq,
                    "seed {seed}: cursor ahead of the store for {bucket:?}"
                );
            }
            harness.assert_checkpoint_safe();
            assert!(
                harness.store.violations.is_empty(),
                "seed {seed}: {:?}",
                harness.store.violations
            );
        }

        // Heal: everything becomes visible and the link comes back. The
        // engine must go idle by itself (no wedged round, no lost wake-up).
        harness.server.publish();
        if !harness.online {
            harness.input(Input::Connected);
        }
        harness.settle();
        assert!(!harness.sync.is_catching_up(), "seed {seed}: wedged");
        harness.assert_checkpoint_safe();
        // A reconnect's discovery must find every bucket that fell behind.
        harness.input(Input::Disconnected);
        harness.input(Input::Connected);
        harness.settle();
        harness.assert_converged();
        totals[4] += harness
            .events
            .iter()
            .filter(|event| matches!(event, Event::Problem { .. }))
            .count();
    }
    eprintln!(
        "request failures {}, transient write failures {}, permanent {}, restarts {}, problems {}, rate limits {}, seeds {}, contradicting live copies {}",
        totals[0], totals[1], totals[2], totals[3], totals[4], totals[5], totals[6], totals[7]
    );
    assert!(
        totals.iter().all(|total| *total > 20),
        "the campaign must exercise every fault"
    );
}

#[test]
fn store_results_for_unknown_operations_are_ignored() {
    let mut harness = connected(SyncConfig::default(), 18);
    harness.input(Input::Stored(
        unsafe_op_id(999),
        StoreResult::Committed {
            cursor: Cursor { seq: 5, date: 0 },
            probe: false,
        },
    ));
    assert_eq!(harness.sync.cursor(CHAT).seq, 0);
}

/// Answers can only be matched by the operation IDs the engine issued; any
/// other ID is a stale or foreign answer. This makes one from an issued ID
/// that has since been answered.
fn unsafe_op_id(_: u64) -> inline_core::sync::OpId {
    let mut harness = Harness::new(SyncConfig::default(), 99);
    harness.input(Input::Connected);
    harness.requests.remove(0).0
}

#[test]
fn a_long_catch_up_asks_for_the_next_page_while_one_commits() {
    let config = SyncConfig {
        page_limit: 2,
        ..SyncConfig::default()
    };
    let mut harness = connected(config, 20);
    for _ in 0..6 {
        harness.server_write(CHAT, false);
    }
    harness.input(Input::Live(vec![hint_for(CHAT, 6)]));
    assert_eq!(fetches(&harness), [(CHAT, 0)]);
    harness.answer(0);
    assert_eq!(harness.writes.len(), 1, "the first page commits");
    assert_eq!(fetches(&harness), [(CHAT, 2)], "the second is on its way");
    harness.answer(0);
    assert_eq!(harness.writes.len(), 1, "it waits for the first");
    harness.commit(0);
    assert_eq!(harness.writes.len(), 1, "its turn");
    assert_eq!(fetches(&harness), [(CHAT, 4)]);
    harness.settle();
    harness.assert_converged();
}

#[test]
fn a_page_asked_for_ahead_dies_with_the_commit_it_followed() {
    let config = SyncConfig {
        page_limit: 2,
        ..SyncConfig::default()
    };
    let mut harness = connected(config, 21);
    for _ in 0..6 {
        harness.server_write(CHAT, false);
    }
    harness.input(Input::Live(vec![hint_for(CHAT, 6)]));
    harness.answer(0);
    harness.answer(0);
    harness.fail_write(0, false);
    assert!(harness.writes.is_empty(), "nothing builds on a lost commit");
    harness.settle();
    harness.assert_converged();
}

#[test]
fn a_bucket_that_keeps_failing_stops_showing_as_updating() {
    let mut harness = connected(SyncConfig::default(), 22);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 1)]));
    let mut waited = Duration::ZERO;
    for _ in 0..12 {
        if !harness.requests.is_empty() {
            harness.fail(0, RequestFailure::Transient);
        }
        let at = harness.deadline.expect("it keeps trying");
        waited = at.saturating_duration_since(harness.now);
        harness.advance(waited);
    }
    assert!(!harness.sync.is_catching_up(), "one chat is not the app");
    let seconds = waited.as_secs();
    assert!(
        (24..=36).contains(&seconds),
        "and it slows down: {seconds} s"
    );
    // Somebody who opens the chat does not wait that long.
    harness.fail(0, RequestFailure::Transient);
    assert!(harness.requests.is_empty());
    harness.input(Input::CatchUp {
        bucket: CHAT,
        through: 1,
    });
    assert!(fetches(&harness).iter().any(|(bucket, _)| *bucket == CHAT));
    harness.fail(0, RequestFailure::Transient);
    // A new connection is a new chance.
    harness.input(Input::Disconnected);
    harness.input(Input::Connected);
    assert!(harness.sync.is_catching_up());
    harness.settle();
    harness.assert_converged();
}

#[test]
fn a_wait_the_server_asked_for_survives_hints_and_reconnects() {
    let mut harness = connected(SyncConfig::default(), 23);
    harness.server_write(CHAT, false);
    harness.input(Input::Live(vec![hint_for(CHAT, 1)]));
    harness.fail(
        0,
        RequestFailure::RateLimited {
            retry_after: Some(Duration::from_secs(120)),
        },
    );
    harness.input(Input::Live(vec![hint_for(CHAT, 1)]));
    harness.input(Input::Disconnected);
    harness.input(Input::Connected);
    assert!(!fetches(&harness).iter().any(|(bucket, _)| *bucket == CHAT));
    harness.advance(Duration::from_secs(120));
    assert!(fetches(&harness).iter().any(|(bucket, _)| *bucket == CHAT));
}

#[test]
fn a_new_account_starts_from_a_snapshot_when_asked_to() {
    let config = SyncConfig {
        bootstrap: Bootstrap::Snapshot,
        ..SyncConfig::default()
    };
    let mut harness = Harness::new(config, 24);
    for _ in 0..50 {
        harness.server_write(BucketKey::User, false);
    }
    harness.input(Input::Connected);
    harness.answer(0);
    let [(_, StoreOp::Repair { target, reason, .. })] = harness.writes.as_slice() else {
        panic!("expected a repair, got {:?}", harness.writes);
    };
    assert_eq!((target.seq, *reason), (50, RepairReason::Bootstrap));
    assert_eq!(harness.store.last_sync_date, 0, "no checkpoint before it");
    harness.settle();
    harness.assert_converged();
    assert!(harness.store.last_sync_date > 0);
    // The next start is an ordinary one.
    harness.restart();
    harness.input(Input::Connected);
    harness.answer(0);
    assert!(harness.writes.is_empty());
}

#[test]
fn a_first_snapshot_gets_the_chats_it_waits_for_and_no_others() {
    let config = SyncConfig {
        bootstrap: Bootstrap::Snapshot,
        ..SyncConfig::default()
    };
    let mut harness = Harness::new(config, 24);
    harness.server_write(BucketKey::User, false);
    harness.server_write(CHAT, false);
    harness.input(Input::Connected);
    harness.answer(0);
    assert!(matches!(
        harness.writes.as_slice(),
        [(_, StoreOp::Repair { .. })]
    ));
    let other = BucketKey::Chat(ChatPeer::Chat(77));
    harness.input(Input::Live(vec![hint_for(CHAT, 1), hint_for(other, 1)]));
    assert!(harness.requests.is_empty(), "the snapshot has it");
    harness.input(Input::CatchUp {
        bucket: CHAT,
        through: 1,
    });
    let asked: Vec<BucketKey> = fetches(&harness).iter().map(|(key, _)| *key).collect();
    assert_eq!(asked, [CHAT]);
}

/// Lets everything but the account's snapshot happen, until `done`.
fn without_the_snapshot(harness: &mut Harness, done: impl Fn(&Harness) -> bool) {
    for _ in 0..200 {
        if done(harness) {
            return;
        }
        let write = harness
            .writes
            .iter()
            .position(|(_, write)| !matches!(write, StoreOp::Repair { .. }));
        if let Some(index) = write {
            harness.commit(index);
        } else if !harness.requests.is_empty() {
            harness.answer(0);
        } else if let Some(at) = harness.deadline {
            harness.advance(at.saturating_duration_since(harness.now));
        } else {
            break;
        }
    }
    panic!("it stopped at {:?}", harness.store.cursor(CHAT));
}

fn starting(seed: u64) -> Harness {
    let config = SyncConfig {
        bootstrap: Bootstrap::Snapshot,
        ..SyncConfig::default()
    };
    let mut harness = Harness::new(config, seed);
    harness.input(Input::Connected);
    harness.answer(0);
    harness
}

#[test]
fn a_first_snapshot_serves_whoever_asks_for_more_meanwhile() {
    let mut harness = starting(26);
    for _ in 0..9 {
        harness.server_write(CHAT, false);
    }
    for through in [5, 9] {
        harness.input(Input::CatchUp {
            bucket: CHAT,
            through,
        });
    }
    without_the_snapshot(&mut harness, |h| h.store.cursor(CHAT).seq == 9);
}

#[test]
fn a_first_snapshot_gets_a_chat_whose_update_takes_long_to_show() {
    let mut harness = starting(27);
    let date = harness.date();
    harness.server.write_hidden(CHAT, date);
    harness.input(Input::CatchUp {
        bucket: CHAT,
        through: 1,
    });
    without_the_snapshot(&mut harness, |h| {
        let behind = |event: &Event| {
            matches!(
                event,
                Event::Problem {
                    problem: Problem::BehindTarget,
                    ..
                }
            )
        };
        h.events.iter().any(behind)
    });
    harness.server.publish();
    without_the_snapshot(&mut harness, |h| h.store.cursor(CHAT).seq == 1);
}

#[test]
fn chats_that_are_behind_together_are_looked_for_as_often_as_one() {
    let looks = |chats: i64| {
        let mut harness = connected(SyncConfig::default(), 28);
        let date = harness.date();
        let hints: Vec<_> = (0..chats)
            .map(|chat| {
                let bucket = BucketKey::Chat(ChatPeer::Chat(100 + chat));
                harness.server.write_hidden(bucket, date);
                hint_for(bucket, 1)
            })
            .collect();
        let mut looks = 0;
        harness.input(Input::Live(hints.clone()));
        for _ in 0..5_000 {
            if !harness.writes.is_empty() {
                harness.commit(0);
            } else if let Some((_, request)) = harness.requests.first() {
                // The server lists them each time, and has nothing to show.
                if matches!(request, Request::GetUpdatesState(_)) {
                    looks += 1;
                    harness.input(Input::Live(hints.clone()));
                }
                harness.answer(0);
            } else if let Some(at) = harness.deadline {
                harness.advance(at.saturating_duration_since(harness.now));
            } else {
                return looks;
            }
        }
        panic!("it never stops looking");
    };
    assert_eq!(looks(1), looks(6));
}

#[test]
fn a_round_that_was_given_up_does_not_come_back_with_its_answer() {
    let mut harness = connected(SyncConfig::default(), 29);
    let before = harness.store.last_sync_date;
    harness.advance(Duration::from_secs(100));
    harness.input(Input::Discover);
    // The answer takes long. Meanwhile a chat's update does not show.
    let date = harness.date();
    harness.server.write_hidden(CHAT, date);
    harness.input(Input::Live(vec![hint_for(CHAT, 1)]));
    let behind = |event: &Event| {
        matches!(
            event,
            Event::Problem {
                problem: Problem::BehindTarget,
                ..
            }
        )
    };
    while !harness.events.iter().any(behind) {
        let fetch = harness
            .requests
            .iter()
            .position(|(_, request)| matches!(request, Request::GetUpdates(_)));
        match (fetch, harness.deadline) {
            (Some(index), _) => harness.answer(index),
            (None, Some(at)) => harness.advance(at.saturating_duration_since(harness.now)),
            (None, None) => panic!("it stopped"),
        }
    }
    let [(op, Request::GetUpdatesState(_))] = harness.requests.as_slice() else {
        panic!("expected the first look alone, got {:?}", harness.requests);
    };
    let late = proto::GetUpdatesStateResult {
        date: harness.date(),
        updates_found: Some(true),
        seq: Some(0),
    };
    harness.input(Input::Response(*op, Ok(Response::UpdatesState(late))));
    harness.requests.clear();
    harness.advance(Duration::from_secs(5));
    assert!(harness.writes.is_empty(), "{:?}", harness.writes);
    assert_eq!(harness.store.last_sync_date, before);
}

#[test]
fn a_server_whose_date_went_back_gets_the_account_rebuilt() {
    let mut harness = connected(SyncConfig::default(), 25);
    harness.store.last_sync_date = EPOCH + 10_000;
    harness.restart();
    harness.input(Input::Connected);
    while !harness.requests.is_empty() {
        harness.answer(0);
    }
    assert!(matches!(
        harness.writes.as_slice(),
        [(
            _,
            StoreOp::Repair {
                bucket: BucketKey::User,
                reason: RepairReason::ServerRewound,
                ..
            }
        )]
    ));
    harness.settle();
    assert!(harness.store.last_sync_date < EPOCH + 1_000);
    assert!(!harness.sync.is_catching_up());
}

#[test]
fn a_dm_named_by_its_chat_lands_in_the_bucket_named_by_the_user() {
    let reaction = |seq: i32| inline_protocol::proto::Update {
        seq: Some(seq),
        date: Some(EPOCH),
        update: Some(inline_protocol::proto::update::Update::DeleteReaction(
            inline_protocol::proto::UpdateDeleteReaction {
                chat_id: 77,
                ..Default::default()
            },
        )),
    };
    let user = BucketKey::Chat(ChatPeer::User(7));
    let mut harness = connected(SyncConfig::default(), 26);
    // Unknown: nothing is fetched under a name that may be wrong.
    harness.input(Input::Live(vec![reaction(1)]));
    assert!(harness.writes.is_empty());
    assert!(
        harness
            .requests
            .iter()
            .any(|(_, request)| matches!(request, Request::GetUpdatesState(_)))
    );
    assert!(
        fetches(&harness)
            .iter()
            .all(|(bucket, _)| *bucket == BucketKey::User)
    );
    harness.settle();
    // Known: it applies live.
    harness.input(Input::DirectChat {
        chat_id: 77,
        user_id: 7,
    });
    harness.input(Input::Live(vec![reaction(1)]));
    assert!(matches!(
        harness.writes.as_slice(),
        [(_, StoreOp::Apply { bucket, .. })] if *bucket == user
    ));
}

#[test]
fn a_cursor_moved_by_a_loaded_snapshot_is_taken_over() {
    let mut harness = connected(SyncConfig::default(), 27);
    for _ in 0..5 {
        harness.server_write(CHAT, false);
    }
    harness.input(Input::Live(vec![hint_for(CHAT, 5)]));
    assert_eq!(fetches(&harness), [(CHAT, 0)]);
    let cursor = Cursor { seq: 5, date: 0 };
    harness.store.cursors.insert(CHAT, cursor);
    harness.input(Input::Moved {
        bucket: CHAT,
        cursor,
    });
    assert_eq!(harness.sync.cursor(CHAT).seq, 5);
    assert!(!harness.sync.is_catching_up(), "nothing left to fetch");
    // Deleted and wanted again: it starts over instead of trusting the past.
    harness.store.cursors.remove(&CHAT);
    harness.input(Input::Moved {
        bucket: CHAT,
        cursor: Cursor::default(),
    });
    harness.input(Input::Live(vec![hint_for(CHAT, 5)]));
    assert!(fetches(&harness).contains(&(CHAT, 0)));
}

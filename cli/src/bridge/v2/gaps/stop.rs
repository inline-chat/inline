//! Stop ends what runs now; the next message that waits runs.

use super::*;

const NEXT: &str = "Stopped. The next message is running now.";

/// The agent stopped, and says so.
async fn stopped(harness: &FakeHarness, times: usize) {
    until(|| harness.session.stops.lock().unwrap().len() == times).await;
    finish(harness, inline_agent_bridge::TurnOutcome::Interrupted);
}

#[tokio::test]
async fn stop_runs_the_next_message_and_stop_again_ends_it() {
    let (backend, posted, harness, ledger, _stop, _cleanup) = turn_running(false).await;
    backend.push_event_batch(vec![typed(9, 801, "and the tests")]);
    until(|| state_of(&ledger, 801) == Some(InputState::Pending)).await;
    backend.push_event_batch(vec![command(802, "/stop")]);
    stopped(&harness, 1).await;
    until(|| texts(&harness).len() == 2).await;
    until(|| posted.lock().unwrap().containing(NEXT) == 1).await;
    turn_started(&harness, &input_id(2, 9, 801, "direct"));
    backend.push_event_batch(vec![command(803, "/stop")]);
    stopped(&harness, 2).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(texts(&harness).len(), 2);
    assert_eq!(posted.lock().unwrap().containing(NEXT), 1);
}

/// A file that still loads runs next too, after a turn that Stop ended. With
/// no turn to end, it is what Stop drops, as before.
#[tokio::test]
async fn a_file_that_still_loads_runs_after_a_stopped_turn() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, true, false, backend);
    runtime.agent.names.remember(1, "Owner".into()).await;
    owner_writes(&mut runtime, 800, "start").await;
    until(|| live(&harness)).await;
    until(|| runtime.turn_runs(9)).await;
    let (address, release) = stalled_file_server(&mut cleanup).await;
    let file = hand_over_input(&mut runtime, 801, Some(address)).await;
    let ClientEvent::MessageStored { message } = command(802, "/stop") else {
        unreachable!()
    };
    runtime.on_message(&message).await.unwrap();
    let said = "Stopped. The message that is still loading runs next.";
    until(|| posted.lock().unwrap().containing(said) == 1).await;
    stopped(&harness, 1).await;
    assert_eq!(state(&runtime, &file), Some(InputState::Received));
    release.send(()).unwrap();
    until(|| texts(&harness).len() == 2).await;
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Its end is still on its way to Inline: the turn itself is over.
#[tokio::test]
async fn a_turn_that_ended_is_nothing_to_stop() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    owner_writes(&mut runtime, 800, "start").await;
    until(|| live(&harness)).await;
    until(|| runtime.turn_runs(9)).await;
    turn_started(&harness, &input_id(2, 9, 800, "direct"));
    harness.session.hub.emit(runs("command-1", "bun test"));
    until(|| posted.lock().unwrap().containing("Working") == 1).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    backend.handle_rpc(|_, _| Box::pin(std::future::pending()));
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| !runtime.turn_runs(9)).await;
    assert_eq!(*runtime.works[&9].phase.borrow(), WorkPhase::Running);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

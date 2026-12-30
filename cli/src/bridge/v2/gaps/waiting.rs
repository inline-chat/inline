//! An edit or a delete of a message that still waits applies.

use super::*;
use inline_agent_bridge::TurnOutcome::{Completed, Interrupted};

/// One the bridge holds because the agent takes nothing during a turn (Amp,
/// Antigravity, Grok).
#[tokio::test]
async fn an_edited_waiting_message_runs_as_it_reads_now() {
    let (backend, _posted, harness, ledger, _stop, _cleanup) = turn_running(false).await;
    backend.push_event_batch(vec![typed(9, 801, "use production"), typed(9, 802, "last")]);
    until(|| state_of(&ledger, 802) == Some(InputState::Pending)).await;
    backend.push_event_batch(vec![edited(801, "use staging"), typed(9, 803, "after it")]);
    until(|| state_of(&ledger, 803) == Some(InputState::Pending)).await;
    for expected in [
        vec!["start", "use staging"],
        vec!["start", "use staging", "last"],
    ] {
        finish(&harness, Completed);
        until(|| texts(&harness).len() == expected.len()).await;
        assert_eq!(texts(&harness), expected);
    }
    // One that runs is as the agent read it.
    backend.push_event_batch(vec![edited(802, "too late"), typed(9, 804, "end")]);
    until(|| state_of(&ledger, 804) == Some(InputState::Pending)).await;
    assert_eq!(texts(&harness), ["start", "use staging", "last"]);
}

/// `/queue` waits here with every agent, also one with a queue of its own. It
/// keeps its place, and an ordinary message still joins the running turn.
#[tokio::test]
async fn an_edited_queued_message_runs_as_it_reads_now() {
    let (backend, posted, harness, ledger, _stop, _cleanup) = turn_running(true).await;
    backend.push_event_batch(vec![
        queued(801, "use production", 1),
        queued(802, "then this", 1),
    ]);
    until(|| state_of(&ledger, 802) == Some(InputState::Pending)).await;
    backend.push_event_batch(vec![
        queued(801, "use staging", 2),
        typed(9, 803, "joins the turn"),
    ]);
    until(|| texts(&harness).len() == 2).await;
    assert_eq!(texts(&harness), ["start", "joins the turn"]);
    assert!(matches!(
        received(&harness)[1].delivery,
        Delivery::Steer { .. }
    ));
    assert_eq!(state_of(&ledger, 801), Some(InputState::Pending));
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 3).await;
    // The second one waits for that turn, not in the agent's queue.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(texts(&harness)[2..], ["use staging"]);
    assert_eq!(received(&harness)[2].delivery, Delivery::Turn);
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 4).await;
    assert_eq!(texts(&harness)[3], "then this");
    assert_eq!(posted.lock().unwrap().containing("Queued: "), 0);
}

/// Taking `/queue` out sends the message into the running turn.
#[tokio::test]
async fn an_edit_that_drops_the_queue_command_joins_the_turn() {
    let (backend, _posted, harness, ledger, _stop, _cleanup) = turn_running(true).await;
    backend.push_event_batch(vec![queued(801, "now please", 1)]);
    until(|| state_of(&ledger, 801) == Some(InputState::Pending)).await;
    backend.push_event_batch(vec![edited(801, "now please")]);
    until(|| texts(&harness).len() == 2).await;
    assert!(matches!(
        received(&harness)[1].delivery,
        Delivery::Steer { .. }
    ));
}

#[tokio::test]
async fn a_deleted_waiting_message_does_not_run() {
    for steers in [false, true] {
        let (backend, _posted, harness, ledger, _stop, _cleanup) = turn_running(steers).await;
        backend.push_event_batch(vec![
            queued(801, "drop the old table", 1),
            queued(802, "last", 1),
        ]);
        until(|| state_of(&ledger, 802) == Some(InputState::Pending)).await;
        backend.push_event_batch(vec![deleted(801)]);
        until(|| state_of(&ledger, 801) == Some(InputState::Discarded)).await;
        // An update of it that was on its way brings nothing back.
        backend.push_event_batch(vec![queued(801, "drop the old table", 2), deleted(700)]);
        finish(&harness, Completed);
        until(|| texts(&harness).len() == 2).await;
        assert_eq!(texts(&harness), ["start", "last"], "steers={steers}");
        assert_eq!(state_of(&ledger, 700), None);
        // One that runs is not taken back.
        backend.push_event_batch(vec![deleted(802), queued(803, "end", 1)]);
        until(|| state_of(&ledger, 803) == Some(InputState::Pending)).await;
        assert_ne!(state_of(&ledger, 802), Some(InputState::Discarded));
    }
}

/// Deleted while it was being handed to a turn that takes nothing.
#[tokio::test]
async fn a_message_deleted_as_a_turn_refuses_it_does_not_run() {
    let backend = inline_client::InMemoryBackend::new();
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend.clone());
    let agent = runtime.agent.clone();
    let _stop = run_loop(runtime, &mut cleanup).await;
    backend.push_event_batch(vec![typed(9, 800, "start")]);
    until(|| live(&harness)).await;
    turn_started(&harness, &input_id(2, 9, 800, "direct"));
    harness.session.takes_nothing.store(true, Ordering::SeqCst);
    agent.take_back(
        inline_agent_bridge::harness::InputId::new(input_id(2, 9, 801, "direct")).unwrap(),
    );
    backend.push_event_batch(vec![typed(9, 801, "drop the old table")]);
    until(|| state_of(&agent.ledger, 801) == Some(InputState::Discarded)).await;
    harness.session.takes_nothing.store(false, Ordering::SeqCst);
    finish(&harness, Completed);
    backend.push_event_batch(vec![typed(9, 802, "last")]);
    until(|| texts(&harness).len() == 2).await;
    assert_eq!(texts(&harness), ["start", "last"]);
}

/// Stop ends the turn; what waits runs next, one turn each, with every agent.
#[tokio::test]
async fn queued_messages_run_one_by_one_after_a_stop() {
    for steers in [false, true] {
        let (backend, _posted, harness, ledger, _stop, _cleanup) = turn_running(steers).await;
        backend.push_event_batch(vec![queued(801, "one", 1), queued(802, "two", 1)]);
        until(|| state_of(&ledger, 802) == Some(InputState::Pending)).await;
        finish(&harness, Interrupted);
        until(|| texts(&harness).len() == 2).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(texts(&harness), ["start", "one"], "steers={steers}");
        finish(&harness, Interrupted);
        until(|| texts(&harness).len() == 3).await;
        assert_eq!(texts(&harness)[2], "two");
    }
}

/// Codex takes nothing in while it shortens its history, and would keep what
/// is in its own queue there after a Stop.
#[tokio::test]
async fn what_a_turn_cannot_take_waits_here_and_runs_after_a_stop() {
    let (backend, posted, harness, ledger, _stop, _cleanup) = turn_running(true).await;
    harness.session.takes_nothing.store(true, Ordering::SeqCst);
    backend.push_event_batch(vec![typed(9, 801, "and the tests")]);
    until(|| state_of(&ledger, 801) == Some(InputState::Pending)).await;
    assert_eq!(texts(&harness).len(), 1);
    // Its sender sees that it waits.
    until(|| posted.lock().unwrap().containing("Queued: ") == 1).await;
    backend.push_event_batch(vec![command(802, "/stop")]);
    until(|| harness.session.stops.lock().unwrap().len() == 1).await;
    finish(&harness, Interrupted);
    until(|| texts(&harness) == ["start", "and the tests"]).await;
}

/// A waiting message edited into a command is that command, once.
#[tokio::test]
async fn a_waiting_message_edited_into_a_command_does_not_also_run() {
    let (backend, posted, harness, ledger, _stop, _cleanup) = turn_running(false).await;
    backend.push_event_batch(vec![typed(9, 801, "status?")]);
    until(|| state_of(&ledger, 801) == Some(InputState::Pending)).await;
    backend.push_event_batch(vec![edited(801, "/status"), edited(801, "/status")]);
    until(|| state_of(&ledger, 801) == Some(InputState::Discarded)).await;
    backend.push_event_batch(vec![typed(9, 802, "last")]);
    until(|| state_of(&ledger, 802) == Some(InputState::Pending)).await;
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 2).await;
    assert_eq!(texts(&harness), ["start", "last"]);
    let answers = posted.lock().unwrap().containing("Folder");
    assert!(answers <= 1, "answered {answers} times");
}

/// The input's files still download: the edit is kept until they are there.
#[tokio::test]
async fn an_edit_or_delete_during_a_download_applies() {
    let (runtime, harness, mut cleanup) = session_fixture(false, true, true);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (kept, command) = input(&runtime, 810);
    let (gone, dropped) = input(&runtime, 811);
    let revised = |text: &str| work::Revised {
        text: text.to_owned(),
        delivery: Delivery::Turn,
        native_command: false,
    };
    let id = |id: &str| InputId::new(id).unwrap();
    for (id, text) in [(id(&kept), "first edit"), (id(&kept), "second edit")] {
        runtime.agent.revise(id.clone(), revised(text));
        tx.send(Command::Revised(id)).await.unwrap();
    }
    assert!(runtime.agent.ledger.withdraw(&gone).unwrap());
    tx.send(Command::Withdraw(id(&gone))).await.unwrap();
    tx.send(dropped).await.unwrap();
    tx.send(command).await.unwrap();
    until(|| texts(&harness).len() == 1).await;
    assert_eq!(texts(&harness), ["second edit"]);
    assert_eq!(state(&runtime, &gone), Some(InputState::Discarded));
}

/// The chat waits for Inline's answer about its work when the delete comes.
#[tokio::test]
async fn a_message_deleted_while_its_chat_waits_does_not_run() {
    let (back, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    backend.push_event_batch(vec![
        typed(9, 501, "first"),
        typed(9, 502, "second"),
        typed(9, 503, "third"),
        deleted(502),
        typed(10, 504, "elsewhere"),
    ]);
    until(|| texts(&harness) == ["elsewhere"]).await;
    back.store(true, Ordering::SeqCst);
    until(|| texts(&harness).len() == 3).await;
    assert_eq!(texts(&harness), ["elsewhere", "first", "third"]);
}

/// The agent takes its time to start: until it has the message, the message
/// can change.
#[tokio::test]
async fn an_edit_or_delete_while_the_session_opens_applies() {
    for (change, runs) in [
        (edited(801, "use staging"), vec!["use staging", "last"]),
        (deleted(801), vec!["last"]),
        (edited(801, "/status"), vec!["last"]),
    ] {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (runtime, harness, mut cleanup) =
            session_fixture_on(false, false, true, backend.clone());
        runtime.agent.names.remember(1, "Owner".into()).await;
        let agent = runtime.agent.clone();
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        *harness.opens_slowly.lock().unwrap() = Some(gate.clone());
        let _stop = run_loop(runtime, &mut cleanup).await;
        backend.push_event_batch(vec![typed(9, 801, "use production")]);
        until(|| harness.opened.lock().unwrap().len() == 1).await;
        // It comes twice, as a message does whose reply thread changed.
        backend.push_event_batch(vec![change.clone(), change, typed(9, 802, "last")]);
        until(|| state_of(&agent.ledger, 802).is_some()).await;
        assert!(texts(&harness).is_empty());
        gate.add_permits(1);
        until(|| texts(&harness).len() == runs.len()).await;
        assert_eq!(texts(&harness), runs);
        let answers = posted.lock().unwrap().containing("Folder");
        assert!(answers <= 1, "answered {answers} times");
        assert!(agent.revised.lock().unwrap().is_empty());
    }
}

/// Claude says that a turn runs a moment after it took the message.
#[tokio::test]
async fn a_queued_message_waits_for_a_turn_that_has_just_started() {
    let (backend, _posted, harness, ledger, _stop, _cleanup) = turn_running(true).await;
    backend.push_event_batch(vec![queued(801, "one", 1), queued(802, "two", 1)]);
    until(|| state_of(&ledger, 802) == Some(InputState::Pending)).await;
    harness.session.starts_later.store(true, Ordering::SeqCst);
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 2).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(texts(&harness), ["start", "one"]);
    *harness.session.live.lock().unwrap() = Some(TurnId::new("turn-1").unwrap());
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 3).await;
    assert_eq!(texts(&harness)[2], "two");
}

/// The chat waits for Inline's answer about its work when the edit comes.
#[tokio::test]
async fn a_message_edited_while_its_chat_waits_runs_as_it_reads_now() {
    let (back, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    backend.push_event_batch(vec![
        typed(9, 501, "use production"),
        typed(9, 502, "then this"),
        edited(501, "use staging"),
        typed(10, 504, "elsewhere"),
    ]);
    until(|| texts(&harness) == ["elsewhere"]).await;
    back.store(true, Ordering::SeqCst);
    until(|| texts(&harness).len() == 3).await;
    assert_eq!(texts(&harness), ["elsewhere", "use staging", "then this"]);
}

/// The agent took it into its turn and gives it back unread at a Stop: it runs
/// next as it reads by then, or not at all once it was deleted.
#[tokio::test]
async fn one_the_agent_gives_back_unread_runs_as_it_reads_now() {
    for (change, runs) in [
        (edited(801, "use staging"), vec!["use staging"]),
        (deleted(801), vec![]),
    ] {
        let (backend, _posted, harness, ledger, _stop, _cleanup) = turn_running(true).await;
        turn_started(&harness, &input_id(2, 9, 800, "direct"));
        backend.push_event_batch(vec![typed(9, 801, "use production")]);
        until(|| texts(&harness).len() == 2).await;
        until(|| state_of(&ledger, 801) == Some(InputState::Sent)).await;
        let unread = received(&harness)[1].id.clone();
        *harness.session.unread.lock().unwrap() = vec![unread];
        backend.push_event_batch(vec![change, typed(9, 802, "/stop")]);
        until(|| harness.session.stops.lock().unwrap().len() == 1).await;
        let expected = 2 + runs.len();
        until(|| texts(&harness).len() == expected).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(texts(&harness)[2..], runs);
        if runs.is_empty() {
            assert_eq!(state_of(&ledger, 801), Some(InputState::Discarded));
        }
    }
}

//! A message that waits says so until the agent has it.

use super::*;
use inline_agent_bridge::TurnOutcome::Completed;

const LINE: &str = "Runs after this turn.";

fn lines(posted: &Mutex<Posted>) -> usize {
    posted.lock().unwrap().containing(LINE)
}

#[tokio::test]
async fn a_waiting_message_says_so_until_the_agent_has_it() {
    let (backend, posted, harness, ledger, _stop, _cleanup) = turn_running(false).await;
    backend.push_event_batch(vec![typed(9, 801, "and the tests")]);
    until(|| lines(&posted) == 1).await;
    assert_eq!(state_of(&ledger, 801), Some(InputState::Pending));
    backend.push_event_batch(vec![typed(9, 802, "then push")]);
    until(|| lines(&posted) == 2).await;
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 2).await;
    // The second one still waits for that turn.
    until(|| lines(&posted) == 1).await;
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 3).await;
    until(|| lines(&posted) == 0).await;
    assert_eq!(ledger.waiting_lines(9).unwrap(), Default::default());
}

/// A message the agent takes at once needs no line, and `/queue` does.
#[tokio::test]
async fn only_a_message_that_waits_has_a_line() {
    let (backend, posted, harness, _ledger, _stop, _cleanup) = turn_running(true).await;
    backend.push_event_batch(vec![typed(9, 801, "joins the turn")]);
    until(|| texts(&harness).len() == 2).await;
    backend.push_event_batch(vec![queued(802, "after it", 1)]);
    until(|| lines(&posted) == 1).await;
    backend.push_event_batch(vec![deleted(802)]);
    until(|| lines(&posted) == 0).await;
}

/// A bridge that is killed as the agent takes the message leaves its line,
/// and the next one takes it away.
#[tokio::test]
async fn a_restart_leaves_no_line_behind() {
    let (backend, posted, harness, ledger, stop, mut cleanup) = turn_running(false).await;
    backend.push_event_batch(vec![typed(9, 801, "and the tests")]);
    until(|| lines(&posted) == 1).await;
    until(|| ledger.waiting_lines(9).unwrap() != Default::default()).await;
    drop(stop);
    for task in cleanup.tasks.drain(..) {
        task.abort();
    }
    ledger
        .set(&input_id(2, 9, 801, "direct"), InputState::Consumed)
        .unwrap();
    *harness.session.live.lock().unwrap() = None;
    let backend = inline_client::InMemoryBackend::new();
    record_posts_in(&backend, posted.clone());
    let runtime = runtime_on(&mut cleanup, harness.clone(), backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    let _stop = run_loop(runtime, &mut cleanup).await;
    backend.push_event_batch(vec![typed(9, 802, "go on")]);
    until(|| lines(&posted) == 0).await;
}

/// Inline not taking the line holds nothing up.
#[tokio::test]
async fn a_line_that_cannot_be_posted_is_let_go() {
    let (backend, posted, harness, _ledger, _stop, _cleanup) = turn_running(false).await;
    posted.lock().unwrap().offline = true;
    backend.push_event_batch(vec![typed(9, 801, "and the tests")]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 2).await;
    posted.lock().unwrap().offline = false;
    assert_eq!(lines(&posted), 0);
}

/// Inline had the line and the answer to it was lost: the same post again
/// finds it, so it can go.
#[tokio::test(start_paused = true)]
async fn a_line_whose_answer_was_lost_goes_too() {
    let (backend, posted, harness, ledger, _stop, _cleanup) = turn_running(false).await;
    posted.lock().unwrap().answers_lost = true;
    backend.push_event_batch(vec![typed(9, 801, "and the tests")]);
    until(|| lines(&posted) == 1).await;
    until(|| state_of(&ledger, 801) == Some(InputState::Pending)).await;
    posted.lock().unwrap().answers_lost = false;
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 2).await;
    tokio::time::sleep(Duration::from_secs(40)).await;
    assert_eq!(lines(&posted), 0);
    assert_eq!(ledger.waiting_lines(9).unwrap(), Default::default());
}

fn line_of(posted: &Mutex<Posted>, message: i64) -> Option<i64> {
    let posted = posted.lock().unwrap();
    let mut lines = posted.messages.iter().filter(|(_, it)| *it == LINE);
    lines.find_map(|(line, _)| (posted.replies.get(line) == Some(&message)).then_some(*line))
}

/// "Send now" puts the one message into the running turn. The other keeps
/// waiting, and an edit that still says `/queue` changes the words only.
#[tokio::test]
async fn send_now_lets_the_agent_read_one_message_in_the_turn() {
    let (backend, posted, harness, _ledger, _stop, _cleanup) = turn_running(true).await;
    backend.push_event_batch(vec![queued(801, "first", 1), queued(802, "second", 1)]);
    until(|| lines(&posted) == 2).await;
    let line = line_of(&posted, 802).unwrap();
    assert_eq!(posted.lock().unwrap().buttons[&line][0].0, "Send now");
    let press = pressed(&posted, line, 1);
    backend.push_event_batch(vec![press.clone()]);
    until(|| texts(&harness).len() == 2).await;
    assert!(texts(&harness)[1].contains("second"));
    until(|| line_of(&posted, 802).is_none()).await;
    assert!(line_of(&posted, 801).is_some());
    // Pressed twice, it is sent once.
    backend.push_event_batch(vec![press]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(texts(&harness).len(), 2);
    finish(&harness, Completed);
    until(|| texts(&harness).len() == 3).await;
    assert!(texts(&harness)[2].contains("first"));
}

/// Only who may write into the running turn may do that.
#[tokio::test]
async fn send_now_is_not_for_everyone() {
    let (backend, posted, harness, _ledger, _stop, _cleanup) = turn_running(true).await;
    backend.push_event_batch(vec![queued(801, "after it", 1)]);
    until(|| lines(&posted) == 1).await;
    let line = line_of(&posted, 801).unwrap();
    backend.push_event_batch(vec![pressed(&posted, line, 77)]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!((texts(&harness).len(), lines(&posted)), (1, 1));
}

/// An agent that reads nothing while it works has no such button, and neither
/// has a command: it is a turn of its own.
#[tokio::test]
async fn send_now_is_offered_only_where_it_works() {
    for (steers, words) in [(false, "after it"), (true, "/compact")] {
        let (backend, posted, _harness, _ledger, _stop, _cleanup) = turn_running(steers).await;
        backend.push_event_batch(vec![queued(801, words, 1)]);
        until(|| lines(&posted) == 1).await;
        let line = line_of(&posted, 801).unwrap();
        let buttons = posted.lock().unwrap().buttons.get(&line).cloned();
        assert!(buttons.unwrap_or_default().is_empty(), "{words}");
    }
}

/// The Skilled Agent someone picked is looked up for a message that waits too.
#[tokio::test]
async fn a_message_that_waits_is_for_the_skilled_agent_it_names() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend.clone());
    let store = inline_client::SqliteStore::open_in_memory().unwrap();
    // Nowhere to look it up, which is said once per message.
    let nowhere = BotAgentResolver::new(String::new(), String::new());
    let mut runtime = runtime.with_agent_profiles(nowhere, store);
    connect(&runtime).await;
    runtime.agent.names.remember(1, "Owner".into()).await;
    let ClientEvent::MessageStored { mut message } = queued(801, "@Reviewer look", 1) else {
        unreachable!()
    };
    let mut mention = message.metadata.entities[0].clone();
    mention.kind = "TYPE_MENTION".into();
    (mention.offset, mention.length) = (7, 9);
    mention.user_id = Some(InlineId::new(2));
    mention.agent_id = Some(InlineId::new(77));
    message.metadata.entities.push(mention);
    runtime.on_message(&message).await.unwrap();
    until(|| texts(&harness).len() == 1).await;
    until(|| {
        posted
            .lock()
            .unwrap()
            .containing("Skilled Agent is unavailable")
            == 1
    })
    .await;
    cleanup
        .tasks
        .extend(runtime.works.drain().map(|(_, work)| work.task));
}

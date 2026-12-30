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

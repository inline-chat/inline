//! `/stop` also ends a timer the agent set itself.

use super::*;

#[tokio::test]
async fn stop_ends_a_timer_and_names_the_jobs_that_stay() {
    for (wakeups, says) in [
        (vec!["scheduled wakeup"], "Stopped. The timer is off."),
        (
            vec!["scheduled wakeup", "Every hour at :07"],
            "Stopped. The timer is off. Still scheduled: Every hour at :07. Ask Fault to delete it.",
        ),
        (
            vec!["Every hour at :07"],
            "Nothing is running. Still scheduled: Every hour at :07. Ask Fault to delete it.",
        ),
        (vec![], "Nothing is running."),
    ] {
        let (backend, posted, harness, _ledger, _stop, _cleanup) = turn_running(true).await;
        *harness.session.wakeups.lock().unwrap() =
            wakeups.iter().map(|it| (*it).to_owned()).collect();
        finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
        until(|| !live(&harness)).await;
        backend.push_event_batch(vec![typed(9, 840, "/stop")]);
        // One lock at a time: two in one line would wait for each other.
        let said = || {
            let posted = posted.lock().unwrap();
            posted
                .messages
                .values()
                .any(|text| text.contains("Stopped.") || text.contains("Nothing is running."))
        };
        until(said).await;
        let posted = posted.lock().unwrap();
        assert_eq!(posted.containing(says), 1, "{:?}", posted.messages);
    }
}

/// With a turn running, Stop ends both and needs no words.
#[tokio::test]
async fn stopping_a_turn_ends_its_timer_too() {
    let (backend, posted, harness, ledger, _stop, _cleanup) = turn_running(true).await;
    harness
        .session
        .wakeups
        .lock()
        .unwrap()
        .push("scheduled wakeup".into());
    let shown = posted.lock().unwrap().messages.len();
    backend.push_event_batch(vec![typed(9, 841, "/stop")]);
    until(|| harness.session.stops.lock().unwrap().len() == 1).await;
    assert!(harness.session.wakeups.lock().unwrap().is_empty());
    drop(ledger);
    assert_eq!(posted.lock().unwrap().messages.len(), shown);
}

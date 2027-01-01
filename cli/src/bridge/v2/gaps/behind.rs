//! What Claude goes on with beside its turn: its sub-agents, and a timer it
//! set itself.

use super::*;
use inline_agent_bridge::harness::{ChildId, ChildKind, ChildRef};

fn child(id: &str, kind: ChildKind) -> ChildRef {
    ChildRef {
        id: ChildId::new(id).unwrap(),
        kind,
    }
}

/// Claude leaves its sub-agents to a second Stop; here one is enough. What it
/// left running on purpose stays.
#[tokio::test]
async fn one_stop_also_ends_the_sub_agents() {
    let (backend, _posted, harness, _ledger, _stop, _cleanup) = turn_running(true).await;
    *harness.session.children.lock().unwrap() = vec![
        child("server", ChildKind::BackgroundTask),
        child("helper", ChildKind::Subagent),
    ];
    backend.push_event_batch(vec![command(802, "/stop")]);
    until(|| harness.session.stops.lock().unwrap().len() == 2).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let stops = harness.session.stops.lock().unwrap().clone();
    assert_eq!(stops, ["interrupt", "helper"]);
}

/// `/clear` would end it without a word.
#[tokio::test]
async fn clear_waits_for_a_sub_agent() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    runtime.ensure_work(9, None).await.unwrap();
    let (_, command) = input(&runtime, 10);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    *harness.session.children.lock().unwrap() = vec![child("helper", ChildKind::Subagent)];
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| *runtime.works[&9].phase.borrow() == WorkPhase::Idle).await;
    let said = ask(&runtime, SessionOp::Clear).await;
    assert_eq!(said, "Fault is working. Stop it first, then /clear.");
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn what_it_still_works_on_holds_an_update() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    *harness.session.wakeups.lock().unwrap() = vec!["scheduled wakeup".to_owned()];
    work::recovery_tests::what_goes_on_holds_an_update(runtime.agent.clone()).await;
}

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

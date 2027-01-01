//! `/undo` works while the agent is idle, however long that was, and says
//! what came back.

use super::*;
use inline_agent_bridge::harness::RewindPoint;

const DONE: &str = "The files are as they were before your last message. What commands or sub-agents changed stays.";
const NOTHING: &str = "There is nothing to undo.";
const WORKING: &str = "Fault is working. Stop it first, then /undo.";
const NOT_OPEN: &str = "Nothing is open in this thread yet. Send a message first.";

async fn undo(runtime: &mut Runtime) -> String {
    runtime.command(9, 1, Grants::OWNER, "undo", "", &[]).await
}

fn rewinds(harness: &FakeHarness) -> usize {
    let ops = harness.session.ops.lock().unwrap();
    ops.iter().filter(|op| **op == OpKind::RewindFiles).count()
}

/// A turn on message `message`, from start to end.
async fn turn(runtime: &Runtime, harness: &FakeHarness, message: i64) -> RewindPoint {
    let (id, command) = input(runtime, message);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| live(harness)).await;
    turn_started(harness, &id);
    let point = RewindPoint::Input {
        input: InputId::new(id).unwrap(),
    };
    until(|| runtime.agent.ledger.undo_point(9).unwrap().as_ref() == Some(&point)).await;
    finish(harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| *runtime.works[&9].phase.borrow() == WorkPhase::Idle).await;
    point
}

#[tokio::test]
async fn undo_works_after_the_session_was_let_go_and_after_a_restart() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    assert_eq!(undo(&mut runtime).await, NOT_OPEN);
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(undo(&mut runtime).await, NOTHING);
    turn(&runtime, &harness, 10).await;
    assert_eq!(undo(&mut runtime).await, DONE);
    // Once: the files may have changed since.
    assert_eq!(undo(&mut runtime).await, NOTHING);

    turn(&runtime, &harness, 11).await;
    let_go(&runtime, &harness).await;
    assert_eq!(undo(&mut runtime).await, DONE);

    // A restarted bridge knows no work here until someone writes.
    let point = turn(&runtime, &harness, 12).await;
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    assert_eq!(undo(&mut runtime).await, DONE);
    assert_eq!(rewinds(&harness), 3);
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 3);

    // Work that moved to another thread is undone there: here nothing opens.
    runtime.agent.ledger.save_undo_point(9, &point).unwrap();
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    runtime.moved.insert(9, 11);
    assert_eq!(undo(&mut runtime).await, NOT_OPEN);
    assert_eq!(runtime.moved.get(&9), Some(&11));
    runtime.moved.clear();

    // What `/clear` left behind is no longer this thread's to undo.
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(ask(&runtime, SessionOp::Clear).await, work::CLEARED);
    assert_eq!(undo(&mut runtime).await, NOTHING);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// A command of the agent's own, like `/compact`, changes no files.
#[tokio::test]
async fn undo_reaches_past_the_agents_own_commands() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    runtime.ensure_work(9, None).await.unwrap();
    let point = turn(&runtime, &harness, 10).await;
    *harness.session.live.lock().unwrap() = Some(TurnId::new("compact").unwrap());
    turn_started(&harness, "a-command-of-its-own");
    until(|| *runtime.works[&9].phase.borrow() == WorkPhase::Running).await;
    assert_eq!(undo(&mut runtime).await, WORKING);
    assert_eq!(runtime.agent.ledger.undo_point(9).unwrap(), Some(point));
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// A message that waited for the session starts first, and its files are not
/// changed under it.
#[tokio::test]
async fn undo_does_not_change_files_under_a_turn_it_started() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    runtime.ensure_work(9, None).await.unwrap();
    turn(&runtime, &harness, 10).await;
    let_go(&runtime, &harness).await;
    harness.elsewhere.store(true, Ordering::SeqCst);
    let (id, command) = input(&runtime, 11);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| state(&runtime, &id) == Some(InputState::Pending)).await;
    harness.elsewhere.store(false, Ordering::SeqCst);
    assert_eq!(undo(&mut runtime).await, WORKING);
    assert!(live(&harness));
    assert_eq!(rewinds(&harness), 0);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// OpenCode looks up the message itself, also after a restart, and each undo
/// goes one further back.
#[tokio::test]
async fn opencode_undoes_the_last_message_and_says_its_answer_went_too() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    runtime.config.vocabulary = Vocabulary::OpenCode;
    Arc::get_mut(&mut runtime.agent).unwrap().vocabulary = Vocabulary::OpenCode;
    runtime.ensure_work(9, None).await.unwrap();
    let (_, command) = input(&runtime, 10);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    assert_eq!(undo(&mut runtime).await, WORKING);
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| *runtime.works[&9].phase.borrow() == WorkPhase::Idle).await;
    let undone = "Undid the last message and its answer. No files had changed.";
    assert_eq!(undo(&mut runtime).await, undone);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    assert_eq!(undo(&mut runtime).await, undone);
    assert_eq!(rewinds(&harness), 2);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    // Nothing was ever said here.
    runtime.known_sessions.insert(9, false);
    assert_eq!(undo(&mut runtime).await, NOT_OPEN);
}

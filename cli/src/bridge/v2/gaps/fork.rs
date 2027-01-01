//! `/fork` goes on in a copy of the conversation, made at the first message
//! there.

use super::*;

/// The command on its own, sent in the DM.
fn sent(text: &str) -> MessageRecord {
    let ClientEvent::MessageStored { mut message } = command(901, text) else {
        unreachable!()
    };
    let name = text.split_whitespace().next().unwrap();
    message.metadata.entities[0].length = name.len() as i64;
    message
}

/// A copy that can't be made isn't replaced by an agent that knows nothing:
/// it says so, and the next message tries again.
#[tokio::test]
async fn a_copy_that_fails_says_so_and_is_tried_again() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    connect(&runtime).await;
    runtime.agent.names.remember(1, "Owner".into()).await;
    harness.no_copies.store(true, Ordering::SeqCst);
    let asked = sent("/fork why two queues?");
    runtime.on_message(&asked).await.unwrap();
    let said = "the answer was too long";
    until(|| posted.lock().unwrap().containing(said) == 1).await;
    assert!(texts(&harness).is_empty());
    harness.no_copies.store(false, Ordering::SeqCst);
    let (_, command) = input(&runtime, 902);
    let tx = runtime.works.values().next().unwrap().tx.clone();
    tx.send(command).await.unwrap();
    until(|| !texts(&harness).is_empty()).await;
    assert_eq!(texts(&harness)[0], "why two queues?");
    assert_eq!(opened_modes(&harness), ["fork fault-session"; 2]);
    let works = runtime.works.drain();
    cleanup.tasks.extend(works.map(|(_, work)| work.task));
}

/// With its conversation gone no copy can be made: it says so, and starts
/// without it rather than failing every time.
#[tokio::test]
async fn a_copy_that_can_never_be_made_starts_without_it() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    connect(&runtime).await;
    runtime.agent.names.remember(1, "Owner".into()).await;
    harness.missing.lock().unwrap().push("fault-session".into());
    let asked = sent("/fork why two queues?");
    runtime.on_message(&asked).await.unwrap();
    until(|| !texts(&harness).is_empty()).await;
    assert_eq!(opened_modes(&harness), ["fork fault-session", "start"]);
    let said = "can't look back at that conversation";
    assert_eq!(posted.lock().unwrap().containing(said), 1);
    let works = runtime.works.drain();
    cleanup.tasks.extend(works.map(|(_, work)| work.task));
}

/// `/fork` alone copies at the first message, also when the bridge restarted
/// in between.
#[tokio::test]
async fn a_copy_nobody_wrote_to_yet_outlives_a_restart() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    connect(&runtime).await;
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.on_message(&sent("/fork")).await.unwrap();
    let (chat, work) = runtime.works.drain().next().unwrap();
    work.task.abort();
    drop(runtime);
    assert!(opened_modes(&harness).is_empty());
    let mut runtime = runtime_on(&mut cleanup, harness.clone(), backend);
    runtime.agent.names.remember(1, "Owner".into()).await;
    // Inline knows of no session there yet.
    runtime.looked_up.insert(chat, Ok(Default::default()));
    runtime.ensure_work(chat, None).await.unwrap();
    let (_, command) = input(&runtime, 902);
    runtime.works[&chat].tx.send(command).await.unwrap();
    until(|| texts(&harness).len() == 1).await;
    assert_eq!(opened_modes(&harness), ["fork fault-session"]);
    assert_eq!(runtime.agent.ledger.copy_of(chat).unwrap(), None);
    let works = runtime.works.drain();
    cleanup.tasks.extend(works.map(|(_, work)| work.task));
}

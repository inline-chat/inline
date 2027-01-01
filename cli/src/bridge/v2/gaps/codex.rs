//! What Codex tells in its own order, or not at all.

use super::*;

/// Codex names the message only after its turn started: whoever wrote it
/// still gets the next one suggested.
#[tokio::test]
async fn codex_suggests_the_next_message_to_whoever_wrote_the_last() {
    let (_backend, posted, harness, _ledger, _stop, _cleanup) = turn_running(true).await;
    turn_started_as_codex(&harness, &input_id(2, 9, 800, "direct"));
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| !live(&harness)).await;
    let text = "Now run the tests".to_owned();
    let next = Event::PromptSuggestion { turn: None, text };
    harness.session.hub.emit(next);
    let suggested = [(1, "Now run the tests".to_owned())];
    until(|| posted.lock().unwrap().suggested == suggested).await;
}

/// Codex doesn't show its model the instructions of a copy: the guide goes
/// with the first message, and only with that one.
#[tokio::test]
async fn codex_hears_the_guide_with_the_first_message_of_a_copy() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    Arc::get_mut(&mut runtime.agent).unwrap().vocabulary = Vocabulary::Codex;
    connect(&runtime).await;
    runtime.agent.names.remember(1, "Owner".into()).await;
    let ClientEvent::MessageStored { mut message } = command(901, "/fork why two queues?") else {
        unreachable!()
    };
    message.metadata.entities[0].length = "/fork".len() as i64;
    runtime.on_message(&message).await.unwrap();
    until(|| texts(&harness).len() == 1).await;
    let agent = runtime.agent.clone();
    until(|| agent.ledger.knows_guide("fault-session")).await;
    let told = |at: usize| {
        let context = received(&harness)[at].content.context.clone();
        context.map_or(0, |it| it.instructions.matches("Who is speaking:").count())
    };
    assert_eq!(told(0), 1);
    let (_, command) = input(&runtime, 902);
    let tx = runtime.works.values().next().unwrap().tx.clone();
    tx.send(command).await.unwrap();
    until(|| texts(&harness).len() == 2).await;
    assert_eq!(told(1), 0);
    let works = runtime.works.drain();
    cleanup.tasks.extend(works.map(|(_, work)| work.task));
}

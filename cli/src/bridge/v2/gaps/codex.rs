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

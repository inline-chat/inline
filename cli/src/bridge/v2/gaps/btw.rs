//! `/btw`: a side question in a thread of its own; `/new`, `/fork` and `/btw`
//! bring the photo sent with them.

use super::*;

/// The command as the caption of a photo, or on its own, sent in the DM.
fn sent(text: &str, with_photo: bool) -> MessageRecord {
    let ClientEvent::MessageStored { mut message } = command(901, text) else {
        unreachable!()
    };
    let name = text.split_whitespace().next().unwrap();
    message.metadata.entities[0].length = name.len() as i64;
    if with_photo {
        message.content = photo(901, Some(text), None, None).content;
    }
    message
}

#[test]
fn the_thread_is_named_after_the_question() {
    assert_eq!(question_title("Why two queues?\nI mean"), "Why two queues?");
    let long = "Why does the upload client keep one queue for photos and another one for files?";
    assert_eq!(
        question_title(long),
        "Why does the upload client keep one queue for photos and…"
    );
}

#[tokio::test]
async fn a_side_question_knows_the_conversation_and_that_it_is_only_a_question() {
    use inline_agent_bridge::group::ASIDE;
    for (text, aside) in [("/btw why two queues?", true), ("/fork Carry on", false)] {
        let backend = inline_client::InMemoryBackend::new();
        let (mut runtime, harness, mut cleanup) =
            session_fixture_on(false, true, true, backend.clone());
        connect(&runtime).await;
        runtime.agent.names.remember(1, "Owner".into()).await;
        runtime.on_message(&sent(text, false)).await.unwrap();
        until(|| texts(&harness).len() == 1).await;
        assert_eq!(opened_modes(&harness), ["fork fault-session"]);
        let said = harness.opened.lock().unwrap()[0].instructions.clone();
        assert_eq!(said.unwrap().contains(ASIDE), aside, "{text}");
        let question = text.split_once(' ').unwrap().1;
        assert_eq!(texts(&harness), [question]);
        cleanup
            .tasks
            .extend(runtime.works.drain().map(|(_, work)| work.task));
    }
}

/// As in Codex: a fork goes on in Persistent mode, a side question doesn't.
#[tokio::test]
async fn a_side_question_is_no_persistent_work() {
    for (text, level) in [("/btw why?", None), ("/fork Carry on", Some("persistent"))] {
        let backend = inline_client::InMemoryBackend::new();
        let (mut runtime, harness, mut cleanup) =
            session_fixture_on(false, true, true, backend.clone());
        connect(&runtime).await;
        runtime.agent.names.remember(1, "Owner".into()).await;
        let settings = runtime.thread_settings.entry(9).or_default();
        settings.effort = Some("persistent".to_owned());
        runtime.on_message(&sent(text, false)).await.unwrap();
        until(|| texts(&harness).len() == 1).await;
        let new = runtime.thread_settings.iter().find(|(chat, _)| **chat != 9);
        assert_eq!(new.unwrap().1.effort.as_deref(), level, "{text}");
        cleanup
            .tasks
            .extend(runtime.works.drain().map(|(_, work)| work.task));
    }
}

#[tokio::test]
async fn a_photo_comes_along_to_the_new_thread() {
    for text in ["/btw is this the right one?", "/fork Use this", "/new"] {
        let backend = inline_client::InMemoryBackend::new();
        let (mut runtime, harness, mut cleanup) =
            session_fixture_on(false, true, true, backend.clone());
        connect(&runtime).await;
        runtime.agent.names.remember(1, "Owner".into()).await;
        runtime.on_message(&sent(text, true)).await.unwrap();
        until(|| texts(&harness).len() == 1).await;
        // It can't be downloaded here, and the agent hears so: it was sent.
        let received = received(&harness);
        let heard = format!("{:?}", received[0].content);
        assert!(heard.contains("photo"), "{text}: {heard}");
        assert!(!heard.contains(text), "{text}: {heard}");
        cleanup
            .tasks
            .extend(runtime.works.drain().map(|(_, work)| work.task));
    }
}

#[tokio::test]
async fn without_a_question_nothing_starts() {
    let (backend, posted, harness, _ledger, _stop, _cleanup) = turn_running(true).await;
    backend.push_event_batch(vec![command(901, "/btw")]);
    let asks = "Write your question after /btw.";
    let said = || {
        posted
            .lock()
            .unwrap()
            .messages
            .values()
            .any(|text| text == asks)
    };
    until(said).await;
    assert_eq!(harness.opened.lock().unwrap().len(), 1);
}

/// The command is with the first photo only.
#[tokio::test]
async fn the_rest_of_an_album_comes_along_too() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    connect(&runtime).await;
    runtime.agent.names.remember(1, "Owner".into()).await;
    let mut first = sent("/btw which of these?", true);
    first.metadata.grouped_id = Some(77);
    runtime.on_message(&first).await.unwrap();
    let rest = photo(902, None, None, Some(77));
    runtime.on_message(&rest).await.unwrap();
    until(|| texts(&harness).len() == 2).await;
    // One thread was opened, and nothing ran in the DM.
    assert_eq!(opened_modes(&harness), ["fork fault-session"]);
    assert!(!runtime.works.contains_key(&9));
    cleanup
        .tasks
        .extend(runtime.works.drain().map(|(_, work)| work.task));
}

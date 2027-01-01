//! A photo or file in the reply to a question is part of the answer.

use super::*;
use inline_agent_bridge::harness::InteractionResponse;

/// A turn that runs, and the card of its open question.
async fn asked(prompts: &[&str]) -> (Runtime, Arc<FakeHarness>, Arc<Mutex<Posted>>, i64, Cleanup) {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, cleanup) = session_fixture_on(false, true, true, backend);
    runtime.agent.names.remember(1, "Owner".into()).await;
    owner_writes(&mut runtime, 810, "start").await;
    until(|| live(&harness)).await;
    harness.session.hub.emit(question("question-1", prompts));
    until(|| posted.lock().unwrap().has_buttons()).await;
    let (card, _) = posted.lock().unwrap().card();
    (runtime, harness, posted, card, cleanup)
}

fn answers(harness: &FakeHarness) -> Vec<String> {
    let responses = harness.session.responses.lock().unwrap();
    let Some(InteractionResponse::Answers { answers }) = responses.last() else {
        return Vec::new();
    };
    answers
        .iter()
        .flat_map(|answer| answer.values.clone())
        .collect()
}

/// Sends `text` with a file the bridge has as `path`, in reply to `card`.
async fn reply_with(runtime: &Runtime, message: i64, card: i64, text: &str, path: &str) {
    let (_, mut command) = input(runtime, message);
    let Command::Input {
        input, reply_to, ..
    } = &mut command
    else {
        unreachable!()
    };
    *reply_to = Some(card);
    input.content.text = text.to_owned();
    input.content.attachments = vec![inline_agent_bridge::InputAttachment {
        kind: inline_agent_bridge::InputAttachmentKind::Image,
        uri: "https://inline.test/photo.jpg".into(),
        local_uri: Some(path.to_owned()),
        mime_type: Some("image/jpeg".into()),
        file_name: Some("photo.jpg".into()),
        size_bytes: Some(2048),
        width: None,
        height: None,
        duration_ms: None,
    }];
    runtime.works[&9].tx.send(command).await.unwrap();
}

#[tokio::test]
async fn a_photo_in_an_answer_reaches_the_agent() {
    for (text, sent, shown) in [
        (
            "this one",
            "this one\nAttached photo: /tmp/a photo.jpg",
            "this one (photo)",
        ),
        (
            "Review the attached image.",
            "Review the attached image.\nAttached photo: /tmp/a photo.jpg",
            "Which header?: photo",
        ),
        // What the bridge says for a voice message without a transcript.
        (
            "Review the attached voice message (0:12). Inline hasn't transcribed it yet; if a transcript arrives, it follows as a separate message.",
            "Review the attached voice message (0:12). Inline hasn't transcribed it yet; if a transcript arrives, it follows as a separate message.\nAttached photo: /tmp/a photo.jpg",
            "Which header?: photo",
        ),
    ] {
        let (mut runtime, harness, posted, card, mut cleanup) =
            asked(&["Which header?", "And which screen?"]).await;
        reply_with(&runtime, 811, card, text, "file:///tmp/a%20photo.jpg").await;
        until(|| posted.lock().unwrap().messages[&card].contains("2/2")).await;
        let asks = posted.lock().unwrap().messages[&card].clone();
        assert!(asks.contains(shown), "{asks}");
        assert!(!asks.contains("/tmp"), "{asks}");
        let (id, mut words) = input(&runtime, 812);
        if let Command::Input {
            input, reply_to, ..
        } = &mut words
        {
            *reply_to = Some(card);
            input.content.text = "the chat".into();
        }
        runtime.works[&9].tx.send(words).await.unwrap();
        until(|| answers(&harness).len() == 2).await;
        assert_eq!(answers(&harness), [sent, "the chat"]);
        until(|| state(&runtime, &id) == Some(InputState::Consumed)).await;
        assert_eq!(received(&harness).len(), 1, "nothing went as a message");
        cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    }
}

/// The question stays open when its photo can't be had.
#[tokio::test]
async fn a_photo_that_cannot_be_downloaded_answers_nothing() {
    let (mut runtime, harness, posted, card, mut cleanup) = asked(&["Which header?"]).await;
    let reply = photo(811, Some("this one"), Some(card), None);
    runtime.on_message(&reply).await.unwrap();
    until(|| posted.lock().unwrap().containing("Couldn't download") == 1).await;
    assert!(harness.session.responses.lock().unwrap().is_empty());
    assert!(posted.lock().unwrap().has_buttons());
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// The other photos of an album don't answer the next question.
#[tokio::test]
async fn an_album_is_one_answer() {
    let (mut runtime, harness, posted, card, mut cleanup) =
        asked(&["Which header?", "And which screen?"]).await;
    for message in [811, 812] {
        let photo = photo(message, None, Some(card), Some(5));
        runtime.on_message(&photo).await.unwrap();
    }
    // The first one can't be downloaded here; the second went as a message.
    until(|| received(&harness).len() == 2).await;
    assert_eq!(received(&harness)[1].content.attachments.len(), 1);
    assert_eq!(posted.lock().unwrap().containing("Couldn't download"), 1);
    assert!(posted.lock().unwrap().messages[&card].contains("1/2"));
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

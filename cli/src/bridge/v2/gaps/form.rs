//! A form whose answers did not get through can be sent again.

use super::*;
use inline_client::{FormFieldValue, FormValue};

/// The ID of the form in a message. Apps keep a sent form closed by it.
fn form_id(posted: &Posted, message: i64) -> Option<String> {
    let content = posted.blocks[&message].as_ref()?;
    content.blocks.iter().find_map(|block| match &block.kind {
        Some(proto::block::Kind::Form(form)) => Some(form.form_id.clone()),
        _ => None,
    })
}

#[tokio::test]
async fn a_refused_form_comes_back_open() {
    use inline_agent_bridge::harness::{FieldInput, InteractionKind, InteractionResponse};
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    owner_writes(&mut runtime, 820, "start").await;
    until(|| live(&harness)).await;
    let mut asks = question("question-1", &["Which environment?"]);
    if let Event::Interaction(interaction) = &mut asks
        && let InteractionKind::Question { form } = &mut interaction.kind
    {
        form.fields[0].input = FieldInput::Text {
            multiline: false,
            default: None,
        };
    }
    harness.session.hub.emit(asks);
    until(|| posted.lock().unwrap().has_buttons()).await;
    let (card, _) = posted.lock().unwrap().card();
    assert_eq!(form_id(&posted.lock().unwrap(), card).unwrap(), "q");

    let submit = |form_id: &str, text: Option<&str>| ClientEvent::MessageFormSubmitted {
        interaction_id: InlineId::new(1),
        chat_id: InlineId::new(9),
        message_id: InlineId::new(card),
        actor_user_id: InlineId::new(1),
        form_id: form_id.into(),
        values: vec![FormValue {
            field_id: "f0".into(),
            value: text.map(|text| FormFieldValue::Text(text.into())),
        }],
    };
    // Sent while the bridge was away: Inline keeps no copy of what it said.
    for (sent, next) in [("q", "q:1"), ("q:1", "q:2")] {
        runtime.handle(&submit(sent, None)).await.unwrap();
        until(|| form_id(&posted.lock().unwrap(), card).unwrap() == next).await;
        let card = posted.lock().unwrap().messages[&card].clone();
        assert!(card.contains("Some answers were not received."), "{card}");
        assert!(card.contains("Which environment?"), "{card}");
        assert!(posted.lock().unwrap().has_buttons(), "Cancel stays");
    }
    runtime
        .handle(&submit("q:2", Some("staging")))
        .await
        .unwrap();
    until(|| harness.session.responses.lock().unwrap().len() == 1).await;
    let InteractionResponse::Answers { answers } =
        harness.session.responses.lock().unwrap()[0].clone()
    else {
        panic!("not an answer")
    };
    assert_eq!(answers[0].values, ["staging"]);
    assert_eq!(form_id(&posted.lock().unwrap(), card).unwrap(), "q:2");
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

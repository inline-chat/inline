//! With two cards open, the thread waits until both are answered.

use super::*;

#[tokio::test]
async fn it_waits_until_the_last_card_is_answered() {
    use inline_agent_bridge::harness::{ClosedBy, DecisionId, InteractionId, UserId};
    use proto::AgentRunState::{Waiting, Working};
    for (answered, left) in [("click-two", "click-one"), ("click-one", "click-two")] {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
        runtime.agent.names.remember(1, "Owner".into()).await;
        let tx = spawn_work(&runtime, &mut cleanup);
        let (id, command) = input(&runtime, 820);
        tx.send(command).await.unwrap();
        until(|| live(&harness)).await;
        turn_started(&harness, &id);
        let card_of = |text: &str| -> Option<i64> {
            let posted = posted.lock().unwrap();
            let mut open = posted.messages.iter().filter(|(id, message)| {
                message.contains(text) && posted.buttons.get(id).is_some_and(|it| !it.is_empty())
            });
            open.next().map(|(id, _)| *id)
        };
        let last = || posted.lock().unwrap().states.last().cloned();
        let attention = || last()?.attention?.message_id;
        for click in ["click-one", "click-two"] {
            let id = InteractionId::new(click).unwrap();
            harness.session.open.lock().unwrap().push(id);
            asked_click(&harness, click, false);
            until(|| card_of(click).is_some() && attention() == card_of(click)).await;
        }
        for (click, state, points_at) in [(answered, Waiting, card_of(left)), (left, Working, None)]
        {
            let (reply, toast) = oneshot::channel();
            let command = Command::Action {
                message_id: card_of(click).unwrap(),
                actor: 1,
                data: work::ActionData::Decision {
                    i: click.to_owned(),
                    d: "allow".to_owned(),
                },
                reply,
            };
            tx.send(command).await.unwrap();
            assert_eq!(toast.await.unwrap(), None);
            let open = &harness.session.open;
            open.lock().unwrap().retain(|id| id.as_str() != click);
            harness.session.hub.emit(Event::InteractionClosed {
                id: InteractionId::new(click).unwrap(),
                by: ClosedBy::Inline {
                    user: UserId(1),
                    decision: Some(DecisionId::new("allow").unwrap()),
                },
            });
            until(|| card_of(click).is_none()).await;
            until(|| last().unwrap().run_state() == state && attention() == points_at).await;
        }
    }
}

/// A question the agent asked without waiting for its answer holds nothing
/// up, and a sub-agent's request does also after the turn that started it.
#[tokio::test]
async fn only_a_card_that_holds_something_up_is_waited_for() {
    use inline_agent_bridge::harness::{InteractionId, InteractionKind};
    use proto::AgentRunState::{Idle, Waiting, Working};
    for (asynchronous, after_the_turn, next_turn) in
        [(true, Idle, Working), (false, Waiting, Waiting)]
    {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
        runtime.agent.names.remember(1, "Owner".into()).await;
        let tx = spawn_work(&runtime, &mut cleanup);
        let (id, command) = input(&runtime, 821);
        tx.send(command).await.unwrap();
        until(|| live(&harness)).await;
        turn_started(&harness, &id);
        let mut asks = question("question-1", &["Which header?"]);
        if let Event::Interaction(interaction) = &mut asks
            && let InteractionKind::Question { form } = &mut interaction.kind
        {
            form.asynchronous = asynchronous;
        }
        let open = InteractionId::new("question-1").unwrap();
        harness.session.open.lock().unwrap().push(open);
        harness.session.hub.emit(asks);
        until(|| posted.lock().unwrap().has_buttons()).await;
        let last = || {
            posted
                .lock()
                .unwrap()
                .states
                .last()
                .map(|it| it.run_state())
        };
        finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
        until(|| last() == Some(after_the_turn)).await;
        let (id, command) = input(&runtime, 822);
        tx.send(command).await.unwrap();
        until(|| live(&harness)).await;
        turn_started(&harness, &id);
        until(|| state(&runtime, &id) == Some(InputState::Consumed)).await;
        until(|| last() == Some(next_turn)).await;
    }
}

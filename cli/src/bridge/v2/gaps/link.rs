//! A page an MCP server asks to open has a button that opens it.

use super::*;
use inline_agent_bridge::harness::{
    ApprovalSubject, DecisionId, Interaction, InteractionId, InteractionKind, link_decisions,
};

fn asks(id: &str, url: &str) -> Event {
    Event::Interaction(Interaction {
        id: InteractionId::new(id).unwrap(),
        turn: None,
        item: None,
        parent: None,
        kind: InteractionKind::Approval {
            subject: ApprovalSubject::Link {
                title: "Confirm the payout".into(),
                url: url.into(),
                server: Some("stripe".into()),
            },
            decisions: link_decisions(),
        },
        native: Value::Null,
    })
}

#[tokio::test]
async fn a_link_request_has_a_button_that_opens_it() {
    let decide = ["Continue", "Continue without it", "Cancel"];
    let page = "https://dashboard.stripe.com/confirm/9f2";
    let long = format!("https://a.test/{}", "x".repeat(2048));
    for (url, opens) in [
        (page, true),
        // Inline takes no address with a space in it.
        (
            "https://dashboard.stripe.com/confirm?scope=read write",
            true,
        ),
        // Not an ordinary web page: the address stays as text.
        ("http://localhost:8123/callback", false),
        ("https://inline.chat@evil.test/", false),
        ("vscode://open?x=1", false),
        (&long, false),
    ] {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (mut runtime, harness, mut cleanup) =
            session_fixture_on(false, true, true, backend.clone());
        runtime.agent.names.remember(1, "Owner".into()).await;
        owner_writes(&mut runtime, 830, "start").await;
        until(|| live(&harness)).await;
        harness.session.hub.emit(asks("link-1", url));
        until(|| posted.lock().unwrap().has_buttons()).await;
        let (card, labels) = posted.lock().unwrap().card();
        let text = posted.lock().unwrap().messages[&card].clone();
        assert!(text.contains("Asked by the stripe MCP server"), "{text}");
        if opens {
            assert_eq!(labels[0], "Open dashboard.stripe.com");
            assert_eq!(labels[1..], decide);
            let button = posted.lock().unwrap().buttons[&card][0].1.clone();
            assert_eq!(button, url.replace(' ', "%20").as_bytes());
            assert!(
                text.contains("Open the link, then press Continue."),
                "{text}"
            );
        } else {
            assert_eq!(labels, decide);
            assert!(text.contains(&url[..17]), "{text}");
        }
        // It closes with the words of the button that was pressed.
        let accept = posted.lock().unwrap().buttons[&card][usize::from(opens)]
            .1
            .clone();
        let accept = serde_json::from_slice(&accept).unwrap();
        let (reply, answer) = oneshot::channel();
        let command = Command::Action {
            message_id: card,
            actor: 1,
            data: accept,
            reply,
        };
        runtime.works[&9].tx.send(command).await.unwrap();
        assert_eq!(answer.await.unwrap(), None);
        assert_eq!(
            harness.session.answers.lock().unwrap().as_slice(),
            [("link-1".to_owned(), "accept".to_owned())]
        );
        // Closed, it has no button, so it says where that went.
        harness.session.hub.emit(Event::InteractionClosed {
            id: InteractionId::new("link-1").unwrap(),
            by: inline_agent_bridge::harness::ClosedBy::Inline {
                user: UserId(1),
                decision: Some(DecisionId::new("accept").unwrap()),
            },
        });
        until(|| !posted.lock().unwrap().has_buttons()).await;
        let text = posted.lock().unwrap().messages[&card].clone();
        assert!(text.contains(&url[..17]), "{text}");
        assert!(!text.contains("press Continue"), "{text}");
        cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    }
}

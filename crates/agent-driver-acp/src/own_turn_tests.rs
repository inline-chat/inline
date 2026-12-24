//! Turns the agent starts itself, and what a turn posts, through the harness.
//! In the crate so the pauses that end such a turn are the short test ones.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agent_client_protocol::{Agent, ConnectionTo, schema::v1 as acp};
use futures_util::StreamExt;
use inline_agent_bridge::harness::*;
use inline_agent_bridge::{ProviderId, TurnOutcome};
use tokio::sync::Notify;

use crate::{AcpDriver, AcpHarness};

type Client = ConnectionTo<agent_client_protocol::Client>;

struct Fixture {
    session: Arc<dyn Session>,
    events: EventStream,
    /// Lets the agent go on once the test has seen its prompt answered.
    go: Arc<Notify>,
    /// What the agent was told: answers, stops, session metadata.
    told: Arc<Mutex<Vec<String>>>,
    _cache: tempfile::TempDir,
}

fn text(text: &str) -> acp::SessionUpdate {
    acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(acp::ContentBlock::Text(
        acp::TextContent::new(text),
    )))
}

fn usage() -> acp::SessionUpdate {
    acp::SessionUpdate::UsageUpdate(acp::UsageUpdate::new(1_000, 200_000))
}

fn question() -> acp::CreateElicitationRequest {
    let schema = acp::ElicitationSchema::new().property(
        "q1",
        acp::StringPropertySchema::new()
            .title("Which target?")
            .one_of(vec![
                acp::EnumOption::new("1", "staging"),
                acp::EnumOption::new("2", "production"),
            ]),
        false,
    );
    acp::CreateElicitationRequest::new(
        acp::ElicitationFormMode::new(acp::ElicitationSessionScope::new("session"), schema),
        "The agent has 1 question.",
    )
}

async fn fixture(name: &'static str, version: &'static str) -> Fixture {
    let go = Arc::new(Notify::new());
    let told = Arc::new(Mutex::new(Vec::new()));
    let (agent_go, agent_told) = (go.clone(), told.clone());
    let (cancel_told, new_told) = (told.clone(), told.clone());
    let cancelled = Arc::new(Notify::new());
    let on_cancel = cancelled.clone();
    let agent = Agent
        .builder()
        .on_receive_request(
            async move |request: acp::InitializeRequest, responder, _: Client| {
                responder.respond(
                    acp::InitializeResponse::new(request.protocol_version)
                        .agent_info(acp::Implementation::new(name, version)),
                )
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_request(
            async move |request: acp::NewSessionRequest, responder, _: Client| {
                new_told
                    .lock()
                    .unwrap()
                    .push(serde_json::to_string(&request.meta).unwrap());
                responder.respond(acp::NewSessionResponse::new("session"))
            },
            agent_client_protocol::on_receive_request!(),
        )
        .on_receive_notification(
            async move |_: acp::CancelNotification, _: Client| {
                cancel_told.lock().unwrap().push("stop".into());
                on_cancel.notify_one();
                Ok(())
            },
            agent_client_protocol::on_receive_notification!(),
        )
        .on_receive_request(
            async move |request: acp::PromptRequest, responder, connection: Client| {
                let (go, told, cancelled) =
                    (agent_go.clone(), agent_told.clone(), cancelled.clone());
                tokio::spawn(async move {
                    let send = |update| {
                        connection.send_notification(acp::SessionNotification::new(
                            request.session_id.clone(),
                            update,
                        ))
                    };
                    let prompt = serde_json::to_string(&request.prompt).unwrap();
                    let end = acp::PromptResponse::new(acp::StopReason::EndTurn);
                    if prompt.contains("withdraw") {
                        let asked = connection.send_request(question());
                        asked.cancel()?;
                        let _ = asked.block_task().await;
                        go.notified().await;
                        return responder.respond(end);
                    }
                    if prompt.contains("press the button") {
                        // As grok 2.0 asks about MCP tools; the last one is a
                        // command whose input only looks like a click.
                        for (native, tool) in [
                            ("use_tool", "inline-computer__click"),
                            ("use_tool", "inline-computer__snapshot"),
                            ("use_tool", "linear__create"),
                            ("run_terminal_cmd", "inline-computer__click"),
                        ] {
                            let meta = serde_json::json!({"x.ai/tool": {"name": native}});
                            let call = acp::ToolCallUpdate::new(
                                format!("{native}-{tool}"),
                                acp::ToolCallUpdateFields::new()
                                    .kind(acp::ToolKind::Other)
                                    .title(tool)
                                    .raw_input(serde_json::json!({"tool_name": tool})),
                            )
                            .meta(meta.as_object().cloned());
                            let option = acp::PermissionOption::new;
                            let answer = connection
                                .send_request(acp::RequestPermissionRequest::new(
                                    request.session_id.clone(),
                                    call,
                                    vec![
                                        option(
                                            "always-allow",
                                            "always allow",
                                            acp::PermissionOptionKind::AllowAlways,
                                        ),
                                        option(
                                            "allow-once",
                                            "allow once",
                                            acp::PermissionOptionKind::AllowOnce,
                                        ),
                                        option(
                                            "reject-once",
                                            "reject once",
                                            acp::PermissionOptionKind::RejectOnce,
                                        ),
                                    ],
                                ))
                                .block_task()
                                .await?;
                            let acp::RequestPermissionOutcome::Selected(picked) = answer.outcome
                            else {
                                panic!("answered");
                            };
                            told.lock().unwrap().push(picked.option_id.to_string());
                        }
                        return responder.respond(end);
                    }
                    if prompt.contains("image") {
                        use base64::Engine;
                        let bytes = base64::engine::general_purpose::STANDARD
                            .encode(b"\x89PNG\r\n\x1a\ninline-test");
                        send(acp::SessionUpdate::AgentMessageChunk(
                            acp::ContentChunk::new(acp::ContentBlock::Image(
                                acp::ImageContent::new(bytes, "image/png"),
                            )),
                        ))?;
                        return responder.respond(end);
                    }
                    responder.respond(end)?;
                    go.notified().await;
                    if prompt.contains("wake") {
                        send(text("The build "))?;
                        send(text("finished."))?;
                        send(usage())?;
                    } else if prompt.contains("two replies") {
                        for reply in ["The build finished.", "Tests passed."] {
                            send(text(reply))?;
                            send(usage())?;
                        }
                    } else if prompt.contains("silent tool") {
                        send(acp::SessionUpdate::ToolCall(acp::ToolCall::new(
                            "tool-1",
                            "Read the project",
                        )))?;
                        go.notified().await;
                        send(acp::SessionUpdate::ToolCallUpdate(
                            acp::ToolCallUpdate::new(
                                "tool-1",
                                acp::ToolCallUpdateFields::new()
                                    .status(acp::ToolCallStatus::Completed),
                            ),
                        ))?;
                    } else if prompt.contains("late usage") {
                        send(usage())?;
                    } else if prompt.contains("deploy") {
                        let answer = connection
                            .send_request(acp::RequestPermissionRequest::new(
                                request.session_id.clone(),
                                acp::ToolCallUpdate::new(
                                    "interaction_1",
                                    acp::ToolCallUpdateFields::new().title("Deploy now?"),
                                ),
                                vec![acp::PermissionOption::new(
                                    "yes",
                                    "Yes",
                                    acp::PermissionOptionKind::AllowOnce,
                                )],
                            ))
                            .block_task()
                            .await?;
                        told.lock().unwrap().push(format!("{:?}", answer.outcome));
                        let answer = connection.send_request(question()).block_task().await?;
                        told.lock().unwrap().push(format!("{:?}", answer.action));
                        send(text("Deployed."))?;
                        send(usage())?;
                    } else if prompt.contains("keep going") {
                        send(acp::SessionUpdate::ToolCall(acp::ToolCall::new(
                            "tool-1",
                            "Read the project",
                        )))?;
                        cancelled.notified().await;
                        send(text("Stopped work still talking."))?;
                    }
                    Ok(())
                });
                Ok(())
            },
            agent_client_protocol::on_receive_request!(),
        );
    let cache = tempfile::tempdir().unwrap();
    let mut driver = AcpDriver::connect_transport_with_output_cache(
        agent,
        "test",
        Some(cache.path().to_path_buf()),
    )
    .await
    .unwrap();
    driver.set_stdio_mcp_servers(&[inline_agent_bridge::StdioMcpServer {
        name: "inline-computer".into(),
        command: "/bin/true".into(),
        args: Vec::new(),
        tools: vec![
            inline_agent_bridge::StdioMcpTool::new("snapshot", true),
            inline_agent_bridge::StdioMcpTool::new("click", false),
        ],
    }]);
    let harness = AcpHarness::new(
        Arc::new(driver),
        ProviderId::new("antigravity").unwrap(),
        ExecutableInfo {
            path: "agy".into(),
            source: ExecutableSource::Path,
            version: None,
            sha256: None,
            other_installs: Vec::new(),
        },
        "test",
    );
    let session = harness
        .open(OpenSpec {
            mode: OpenMode::Start,
            folder: PathBuf::from("/tmp"),
            settings: Default::default(),
            instructions: None,
            title: None,
            after: None,
            output_mode: OutputMode::Detailed,
        })
        .await
        .unwrap();
    let events = session.events();
    Fixture {
        session,
        events,
        go,
        told,
        _cache: cache,
    }
}

impl Fixture {
    async fn send(&self, prompt: &str) -> Result<InputReceipt, SendError> {
        self.session
            .send(Input {
                id: InputId::new(prompt).unwrap(),
                content: InputContent::text(prompt),
                origin: Origin::Owner { user: UserId(1) },
                delivery: Delivery::Turn,
            })
            .await
    }

    async fn next(&mut self) -> Event {
        tokio::time::timeout(Duration::from_secs(10), self.events.next())
            .await
            .expect("event timed out")
            .expect("stream ended")
            .event
    }

    /// Everything until a turn ends, and how it ended.
    async fn turn(&mut self) -> (Vec<Event>, TurnOutcome) {
        let mut events = Vec::new();
        loop {
            let event = self.next().await;
            if let Event::Turn {
                phase: TurnPhase::Completed { outcome, .. },
                ..
            } = &event
            {
                let outcome = *outcome;
                return (events, outcome);
            }
            events.push(event);
        }
    }

    /// Runs a prompt to its end, then lets the agent go on by itself.
    async fn prompt(&mut self, prompt: &str) {
        self.send(prompt).await.unwrap();
        assert_eq!(self.turn().await.1, TurnOutcome::Completed);
        self.go.notify_one();
    }

    async fn stays_quiet(&mut self) {
        let next = tokio::time::timeout(Duration::from_millis(300), async {
            loop {
                if let Event::Turn { phase, .. } = self.next().await {
                    return phase;
                }
            }
        })
        .await;
        assert!(next.is_err(), "no turn may start, got {next:?}");
        assert!(self.session.live_work().is_idle());
    }
}

fn messages(events: &[Event]) -> Vec<&str> {
    events
        .iter()
        .filter_map(|event| match event {
            Event::Item(Item {
                update:
                    ItemUpdate::Completed {
                        body: ItemBody::Message { text, .. },
                        ..
                    },
                ..
            }) => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn antigravity_waking_by_itself_shows_as_its_own_turn() {
    let mut f = fixture("Antigravity", "1.5.20").await;
    f.prompt("wake later").await;
    let (events, outcome) = f.turn().await;
    assert!(events.iter().any(|event| matches!(
        event,
        Event::Turn {
            phase: TurnPhase::Started { inputs },
            ..
        } if inputs.is_empty()
    )));
    assert_eq!(messages(&events), ["The build finished."]);
    assert_eq!(outcome, TurnOutcome::Completed);
    assert!(f.session.live_work().is_idle());
}

#[tokio::test]
async fn two_replies_in_one_own_turn_are_two_messages() {
    let mut f = fixture("Antigravity", "1.5.20").await;
    f.prompt("two replies later").await;
    assert_eq!(
        messages(&f.turn().await.0),
        ["The build finished.", "Tests passed."]
    );
}

/// On a paused clock, which only moves while everything waits.
#[tokio::test]
async fn a_silent_tool_keeps_an_own_turn_open_but_not_forever() {
    for (tool_ends, ended_after) in [(true, 2..4), (false, 5..7)] {
        let mut f = fixture("Antigravity", "1.5.20").await;
        f.prompt("silent tool").await;
        while !matches!(f.next().await, Event::Item(_)) {}
        tokio::time::pause();
        let started = tokio::time::Instant::now();
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert!(f.session.live_work().turn.is_some(), "the tool still runs");
        if tool_ends {
            f.go.notify_one();
        }
        assert_eq!(f.turn().await.1, TurnOutcome::Completed);
        let elapsed = started.elapsed().as_secs();
        assert!(ended_after.contains(&elapsed), "ended after {elapsed}s");
        tokio::time::resume();
    }
}

#[tokio::test]
async fn approvals_and_questions_of_an_own_turn_reach_the_user() {
    let mut f = fixture("Antigravity", "1.5.20").await;
    f.prompt("deploy later").await;
    let mut events = Vec::new();
    loop {
        let event = f.next().await;
        if let Event::Interaction(interaction) = &event {
            // Longer than an own turn may stay silent: a card keeps it open.
            tokio::time::sleep(Duration::from_millis(800)).await;
            assert!(matches!(
                f.send("too early").await,
                Err(SendError::Busy { .. })
            ));
            let response = match &interaction.kind {
                InteractionKind::Approval { decisions, .. } => InteractionResponse::Decision {
                    decision: decisions[0].id.clone(),
                    message: None,
                },
                InteractionKind::Question { form } => InteractionResponse::Answers {
                    answers: vec![FieldAnswer {
                        field: form.fields[0].id.clone(),
                        values: vec!["production".into()],
                    }],
                },
                other => panic!("unexpected interaction {other:?}"),
            };
            f.session
                .control(Op::Answer {
                    interaction: interaction.id.clone(),
                    response,
                    by: UserId(1),
                })
                .await
                .unwrap();
        }
        if let Event::Turn {
            phase: TurnPhase::Completed { outcome, .. },
            ..
        } = &event
        {
            assert_eq!(*outcome, TurnOutcome::Completed);
            break;
        }
        events.push(event);
    }
    assert_eq!(messages(&events), ["Deployed."]);
    let shown = format!("{events:?}");
    assert!(
        shown.contains("Deploy now?"),
        "the approval is the question"
    );
    let told = f.told.lock().unwrap().join("\n");
    assert!(told.contains("yes") && told.contains("\"2\""), "{told}");
}

/// Grok saves an "always allow" for the whole project, so for a tool of the
/// bridge's own servers that acts the lasting yes belongs to the Inline
/// thread: Grok hears "allow once". Everything else keeps Grok's choice.
#[tokio::test]
async fn a_lasting_yes_to_a_click_is_not_saved_in_grok() {
    let mut f = fixture("grok", "2.0.0").await;
    f.told.lock().unwrap().clear();
    f.send("press the button").await.unwrap();
    let mut lasting = Vec::new();
    loop {
        match f.next().await {
            Event::Interaction(interaction) => {
                let InteractionKind::Approval { decisions, .. } = &interaction.kind else {
                    panic!("approval");
                };
                lasting.push(decisions[0].label.clone());
                f.session
                    .control(Op::Answer {
                        interaction: interaction.id.clone(),
                        response: InteractionResponse::Decision {
                            decision: decisions[0].id.clone(),
                            message: None,
                        },
                        by: UserId(1),
                    })
                    .await
                    .unwrap();
            }
            Event::Turn {
                phase: TurnPhase::Completed { outcome, .. },
                ..
            } => {
                assert_eq!(outcome, TurnOutcome::Completed);
                break;
            }
            _ => {}
        }
    }
    let always = "Always allow";
    assert_eq!(
        lasting,
        [
            "Yes, and don't ask again in this thread",
            always,
            always,
            always
        ]
    );
    let saved = "always-allow";
    assert_eq!(*f.told.lock().unwrap(), ["allow-once", saved, saved, saved]);
}

#[tokio::test]
async fn stop_ends_an_own_turn_and_what_the_stopped_work_still_sends() {
    let mut f = fixture("Antigravity", "1.5.20").await;
    f.prompt("keep going").await;
    while !matches!(f.next().await, Event::Item(_)) {}
    f.session
        .control(Op::Interrupt {
            cancel_queued: false,
        })
        .await
        .unwrap();
    assert_eq!(f.turn().await.1, TurnOutcome::Interrupted);
    f.stays_quiet().await;
    assert_eq!(f.told.lock().unwrap().last().unwrap(), "stop");

    // Writing again lets the agent wake again.
    f.prompt("wake later").await;
    assert_eq!(messages(&f.turn().await.0), ["The build finished."]);
}

#[tokio::test]
async fn late_reports_open_no_turn() {
    let mut antigravity = fixture("Antigravity", "1.5.20").await;
    antigravity.prompt("late usage").await;
    antigravity.stays_quiet().await;

    let mut other = fixture("grok", "2.0.0").await;
    other.prompt("wake later").await;
    other.stays_quiet().await;
}

#[tokio::test]
async fn a_withdrawn_question_closes_its_card() {
    let mut f = fixture("Antigravity", "1.5.20").await;
    f.send("withdraw").await.unwrap();
    let asked = loop {
        if let Event::Interaction(interaction) = f.next().await {
            break interaction.id;
        }
    };
    loop {
        match f.next().await {
            Event::InteractionClosed { id, .. } => {
                assert_eq!(id, asked);
                break;
            }
            Event::Turn {
                phase: TurnPhase::Completed { .. },
                ..
            } => panic!("the card stayed open until the turn ended"),
            _ => {}
        }
    }
    assert!(f.session.live_work().interactions.is_empty());
    f.go.notify_one();
    assert_eq!(f.turn().await.1, TurnOutcome::Completed);
}

#[tokio::test]
async fn a_generated_image_is_posted_as_a_file() {
    let mut f = fixture("Antigravity", "1.5.20").await;
    f.send("image").await.unwrap();
    let (events, _) = f.turn().await;
    let saved = events
        .iter()
        .find_map(|event| match event {
            Event::Item(Item {
                update:
                    ItemUpdate::Completed {
                        body: ItemBody::Tool { name, input, .. },
                        ..
                    },
                ..
            }) if name == "image_generation" => input["saved_path"].as_str(),
            _ => None,
        })
        .expect("generated image item");
    assert!(std::path::Path::new(saved).is_absolute());
    assert!(std::fs::read(saved).unwrap().ends_with(b"inline-test"));
}

#[tokio::test]
async fn new_antigravity_versions_are_told_to_load_our_tools() {
    for (name, version, eager) in [
        ("Antigravity", "1.5.25", false),
        ("Antigravity", "1.5.26", true),
        ("grok", "2.0.0", false),
    ] {
        let f = fixture(name, version).await;
        let meta = f.told.lock().unwrap().remove(0);
        let expected = r#"{"antigravity":{"eagerMcpServers":["inline-computer"]}}"#;
        assert_eq!(meta, if eager { expected } else { "null" }, "{version}");
    }
}

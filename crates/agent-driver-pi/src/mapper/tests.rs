use super::*;

fn input(id: &str) -> InputId {
    InputId::new(id).expect("input id")
}

fn run(mapper: &mut Mapper, records: &[Value]) -> Vec<Event> {
    records
        .iter()
        .flat_map(|record| mapper.map(record))
        .collect()
}

fn user(text: &str) -> Value {
    json!({"type": "message_start", "message": {"role": "user", "content": [{"type": "text", "text": text}]}})
}

fn assistant_start() -> Value {
    json!({"type": "message_start", "message": {"role": "assistant", "content": []}})
}

fn text_delta(index: u64, delta: &str) -> Value {
    json!({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "contentIndex": index, "delta": delta}})
}

fn assistant_end(text: &str, stop: &str) -> Value {
    json!({"type": "message_end", "message": {
        "role": "assistant",
        "content": [{"type": "text", "text": text}],
        "stopReason": stop,
        "usage": {"input": 10, "output": 5, "cacheRead": 2, "cacheWrite": 0, "totalTokens": 17}
    }})
}

fn completed(events: &[Event]) -> Option<(TurnOutcome, Vec<InputId>, Option<String>)> {
    events.iter().find_map(|event| match event {
        Event::Turn {
            phase:
                TurnPhase::Completed {
                    outcome,
                    inputs_consumed,
                    error,
                    ..
                },
            ..
        } => Some((*outcome, inputs_consumed.clone(), error.clone())),
        _ => None,
    })
}

fn completed_items(events: &[Event]) -> Vec<&Item> {
    events
        .iter()
        .filter_map(|event| match event {
            Event::Item(item) if matches!(item.update, ItemUpdate::Completed { .. }) => Some(item),
            _ => None,
        })
        .collect()
}

#[test]
fn a_prompt_runs_to_a_final_answer() {
    let mut mapper = Mapper::new(Some(PathBuf::from("/work")));
    mapper.sent(
        input("in-1"),
        "<inline-message/>\n\nhello".into(),
        "hello".into(),
        Sent::Prompt,
    );
    let (turn, _) = mapper.start_turn(vec![input("in-1")]);
    let events = run(
        &mut mapper,
        &[
            json!({"type": "agent_start"}),
            json!({"type": "message_start", "message": {"role": "system", "content": "x"}}),
            user("<inline-message/>\n\nhello"),
            assistant_start(),
            json!({"type": "message_update", "assistantMessageEvent": {"type": "text_start", "contentIndex": 0}}),
            text_delta(0, "po"),
            text_delta(0, "ng"),
            assistant_end("pong", "stop"),
            json!({"type": "turn_end"}),
            json!({"type": "agent_end", "messages": []}),
            json!({"type": "agent_settled", "aborted": false}),
        ],
    );
    // The echo is shown with the author's words and consumes the input.
    let echo = events
        .iter()
        .find_map(|event| match event {
            Event::Item(Item {
                update:
                    ItemUpdate::Completed {
                        body:
                            ItemBody::Message {
                                role: MessageRole::User,
                                text,
                                input,
                            },
                        ..
                    },
                ..
            }) => Some((text.clone(), input.clone())),
            _ => None,
        })
        .expect("user echo");
    assert_eq!(echo, ("hello".to_string(), Some(input("in-1"))));
    assert!(events.iter().any(|event| matches!(
        event,
        Event::Input { id, fact: InputFact::Consumed { turn: consumed } } if *id == input("in-1") && *consumed == turn
    )));
    let deltas: String = events
        .iter()
        .filter_map(|event| match event {
            Event::Item(Item {
                update: ItemUpdate::Delta { delta },
                ..
            }) => Some(delta.text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(deltas, "pong");
    let answer = completed_items(&events)
        .into_iter()
        .find(|item| item.kind == ItemKind::Message && item.phase.is_some())
        .expect("answer");
    assert_eq!(answer.phase, Some(AgentMessagePhase::FinalAnswer));
    assert!(events.iter().any(|event| matches!(
        event,
        Event::Usage { usage } if usage.last.as_ref().is_some_and(|usage| usage.input == 12 && usage.total == 17)
    )));
    let (outcome, consumed, error) = completed(&events).expect("turn completed");
    assert_eq!(outcome, TurnOutcome::Completed);
    assert_eq!(consumed, vec![input("in-1")]);
    assert_eq!(error, None);
    assert!(mapper.active_turn().is_none());
}

#[test]
fn tools_map_to_commands_edits_and_mcp_calls() {
    let mut mapper = Mapper::new(Some(PathBuf::from("/work")));
    mapper.start_turn(Vec::new());
    let events = run(
        &mut mapper,
        &[
            json!({"type": "tool_execution_start", "toolCallId": "c1", "toolName": "bash", "args": {"command": "echo hi"}}),
            json!({"type": "tool_execution_update", "toolCallId": "c1", "partialResult": {"content": [{"type": "text", "text": "h"}]}}),
            json!({"type": "tool_execution_end", "toolCallId": "c1", "toolName": "bash", "isError": false, "durationMs": 12,
                   "result": {"content": [{"type": "text", "text": "hi\n"}], "structuredContent": {"exit_code": 0}}}),
            json!({"type": "tool_execution_start", "toolCallId": "c2", "toolName": "edit", "args": {"path": "src/lib.rs"}}),
            json!({"type": "tool_execution_end", "toolCallId": "c2", "toolName": "edit", "isError": false,
                   "result": {"content": [{"type": "text", "text": "ok"}], "details": {"diff": "-a\n+b"}}}),
            json!({"type": "tool_execution_start", "toolCallId": "c3", "toolName": "mcp__inline__send_message", "args": {"text": "x"}}),
            json!({"type": "tool_execution_end", "toolCallId": "c3", "toolName": "mcp__inline__send_message", "isError": true,
                   "result": {"content": [{"type": "text", "text": "denied"}]}}),
        ],
    );
    let items = completed_items(&events);
    match &items[0].update {
        ItemUpdate::Completed {
            body:
                ItemBody::Command {
                    command,
                    output,
                    exit_code,
                    duration_ms,
                    ..
                },
            status,
        } => {
            assert_eq!(command, "echo hi");
            assert_eq!(output.as_deref(), Some("hi\n"));
            assert_eq!(*exit_code, Some(0));
            assert_eq!(*duration_ms, Some(12));
            assert_eq!(*status, ItemStatus::Completed);
        }
        other => panic!("expected a command, got {other:?}"),
    }
    match &items[1].update {
        ItemUpdate::Completed {
            body: ItemBody::FileChange { changes },
            ..
        } => {
            assert_eq!(changes[0].path, PathBuf::from("src/lib.rs"));
            assert_eq!(changes[0].diff.as_deref(), Some("-a\n+b"));
        }
        other => panic!("expected a file change, got {other:?}"),
    }
    match &items[2].update {
        ItemUpdate::Completed {
            body:
                ItemBody::Tool {
                    name,
                    server,
                    error,
                    ..
                },
            status,
        } => {
            assert_eq!(name, "send_message");
            assert_eq!(server.as_deref(), Some("inline"));
            assert_eq!(error.as_deref(), Some("denied"));
            assert_eq!(*status, ItemStatus::Failed);
        }
        other => panic!("expected a tool, got {other:?}"),
    }
}

#[test]
fn steers_and_follow_ups_are_matched_by_their_echo() {
    let mut mapper = Mapper::new(None);
    mapper.sent(input("first"), "first".into(), "first".into(), Sent::Prompt);
    mapper.start_turn(vec![input("first")]);
    mapper.sent(
        input("later"),
        "later".into(),
        "later".into(),
        Sent::FollowUp,
    );
    mapper.sent(input("now"), "now".into(), "now".into(), Sent::Steer);
    assert_eq!(mapper.queued_inputs().len(), 1);
    let events = run(
        &mut mapper,
        &[
            user("first"),
            assistant_start(),
            assistant_end("working", "toolUse"),
            // Pi delivers the steer before the follow-up it got earlier.
            user("now"),
            assistant_start(),
            assistant_end("done", "stop"),
            user("later"),
            assistant_start(),
            assistant_end("also done", "stop"),
            json!({"type": "agent_settled", "aborted": false}),
        ],
    );
    let (_, consumed, _) = completed(&events).expect("completed");
    assert_eq!(consumed, vec![input("first"), input("now"), input("later")]);
    assert!(mapper.queued_inputs().is_empty());
    let phases: Vec<_> = completed_items(&events)
        .into_iter()
        .filter(|item| item.kind == ItemKind::Message && item.phase.is_some())
        .map(|item| item.phase)
        .collect();
    assert_eq!(
        phases,
        [
            Some(AgentMessagePhase::Commentary),
            Some(AgentMessagePhase::FinalAnswer),
            Some(AgentMessagePhase::FinalAnswer)
        ]
    );
}

#[test]
fn failures_and_aborts_set_the_outcome() {
    let mut mapper = Mapper::new(None);
    mapper.start_turn(Vec::new());
    let events = run(
        &mut mapper,
        &[
            assistant_start(),
            json!({"type": "message_end", "message": {"role": "assistant", "content": [], "stopReason": "error", "errorMessage": "No API key for provider"}}),
            json!({"type": "agent_settled", "aborted": false}),
        ],
    );
    let (outcome, _, error) = completed(&events).expect("completed");
    assert_eq!(outcome, TurnOutcome::AuthenticationRequired);
    assert_eq!(error.as_deref(), Some("No API key for provider"));

    mapper.start_turn(Vec::new());
    let events = run(
        &mut mapper,
        &[json!({"type": "agent_settled", "aborted": true})],
    );
    assert_eq!(
        completed(&events).expect("completed").0,
        TurnOutcome::Interrupted
    );

    // A run Pi starts on its own gets a turn of its own.
    let events = run(&mut mapper, &[json!({"type": "agent_start"})]);
    assert!(matches!(
        events.as_slice(),
        [Event::Turn { phase: TurnPhase::Started { inputs }, .. }] if inputs.is_empty()
    ));
}

#[test]
fn extension_dialogs_become_questions_and_approvals() {
    let mut mapper = Mapper::new(None);
    mapper.start_turn(Vec::new());
    let events = mapper.map(&json!({"type": "extension_ui_request", "id": "d1", "method": "confirm", "title": "Delete?", "message": "rm -rf build"}));
    match events.as_slice() {
        [
            Event::Interaction(Interaction {
                kind: InteractionKind::Approval { decisions, .. },
                ..
            }),
        ] => {
            assert_eq!(decisions.len(), 2);
        }
        other => panic!("expected an approval, got {other:?}"),
    }
    let events = mapper.map(&json!({"type": "extension_ui_request", "id": "d2", "method": "select", "title": "Pick", "options": ["a", "b"]}));
    assert!(matches!(
        events.as_slice(),
        [Event::Interaction(Interaction {
            kind: InteractionKind::Question { .. },
            ..
        })]
    ));
    assert!(
        mapper
            .map(&json!({"type": "extension_ui_request", "id": "d3", "method": "setStatus"}))
            .is_empty()
    );
    assert_eq!(mapper.open_dialogs().len(), 2);
    assert_eq!(
        mapper.answer("d1").map(|dialog| dialog.method),
        Some("confirm".to_string())
    );
    let events = run(
        &mut mapper,
        &[json!({"type": "agent_settled", "aborted": false})],
    );
    assert!(events.iter().any(|event| matches!(
        event,
        Event::InteractionClosed { id, by: ClosedBy::Cancelled } if id.as_str() == "d2"
    )));
    assert!(mapper.open_dialogs().is_empty());
}

#[test]
fn status_records_become_notices_settings_and_renames() {
    let mut mapper = Mapper::new(None);
    let events = run(
        &mut mapper,
        &[
            json!({"type": "auto_retry_start", "attempt": 1, "maxAttempts": 3, "delayMs": 10, "errorMessage": "overloaded"}),
            json!({"type": "auto_retry_end", "success": true, "attempt": 1}),
            json!({"type": "session_info_changed", "name": "Fix CI"}),
            json!({"type": "thinking_level_changed", "level": "high"}),
        ],
    );
    assert!(
        matches!(&events[0], Event::Notice(Notice { code, message: Some(message), .. }) if code == LIVE_STATUS_NOTICE && message == "Retrying (1/3)")
    );
    assert!(
        matches!(&events[1], Event::Notice(Notice { code, message: None, .. }) if code == LIVE_STATUS_NOTICE)
    );
    assert!(matches!(&events[2], Event::Renamed { title } if title == "Fix CI"));
    assert!(
        matches!(&events[3], Event::Settings { effective } if effective.effort.as_deref() == Some("high"))
    );
}

#[test]
fn file_tools_explore_and_new_files_are_added() {
    let dir = tempfile::tempdir().expect("dir");
    std::fs::write(dir.path().join("old.md"), "old\n").unwrap();
    let mut mapper = Mapper::new(Some(dir.path().to_path_buf()));
    mapper.start_turn(Vec::new());
    let events = run(
        &mut mapper,
        &[
            json!({"type": "tool_execution_start", "toolCallId": "r", "toolName": "read", "args": {"path": "src/a.rs"}}),
            json!({"type": "tool_execution_end", "toolCallId": "r", "toolName": "read", "isError": false,
                   "result": {"content": [{"type": "text", "text": "fn a() {}"}]}}),
            json!({"type": "tool_execution_start", "toolCallId": "g", "toolName": "grep", "args": {"pattern": "parse", "path": "src"}}),
            json!({"type": "tool_execution_end", "toolCallId": "g", "toolName": "grep", "isError": false, "result": {"content": []}}),
            json!({"type": "tool_execution_start", "toolCallId": "n", "toolName": "write", "args": {"path": "NOTES.md", "content": "# Notes\n- a\n"}}),
            json!({"type": "tool_execution_end", "toolCallId": "n", "toolName": "write", "isError": false, "result": {"content": []}}),
            json!({"type": "tool_execution_start", "toolCallId": "o", "toolName": "write", "args": {"path": "old.md", "content": "new\n"}}),
            json!({"type": "tool_execution_end", "toolCallId": "o", "toolName": "write", "isError": false, "result": {"content": []}}),
        ],
    );
    let bodies: Vec<_> = completed_items(&events)
        .into_iter()
        .map(|item| match &item.update {
            ItemUpdate::Completed { body, .. } => body.clone(),
            other => panic!("{other:?}"),
        })
        .collect();
    assert!(matches!(
        &bodies[0],
        ItemBody::Command { actions, .. } if actions == &[CommandAction::Read { path: "src/a.rs".into() }]
    ));
    assert!(matches!(
        &bodies[1],
        ItemBody::Command { actions, .. } if actions == &[CommandAction::Search { query: Some("parse".into()), path: Some("src".into()) }]
    ));
    match &bodies[2] {
        ItemBody::FileChange { changes } => {
            assert_eq!(changes[0].change, FileChangeKind::Add);
            assert_eq!(changes[0].diff.as_deref(), Some("# Notes\n- a\n"));
        }
        other => panic!("{other:?}"),
    }
    match &bodies[3] {
        ItemBody::FileChange { changes } => {
            assert_eq!(changes[0].change, FileChangeKind::Update { moved_to: None });
        }
        other => panic!("{other:?}"),
    }
}

/// A prompt that met a run of Pi's own is in its queue. A message that an
/// extension's hook still holds is not.
#[test]
fn what_was_in_pis_queue_is_taken_out_and_the_rest_stays() {
    let mut mapper = Mapper::new(None);
    for (id, sent) in [
        ("prompt", Sent::Prompt),
        ("answered", Sent::Steer),
        ("held by a hook", Sent::FollowUp),
    ] {
        mapper.sent(input(id), id.into(), id.into(), sent);
    }
    mapper.requeue(&input("prompt"));
    mapper.taken(&input("answered"));
    assert_eq!(mapper.take_queued(), [input("prompt"), input("answered")]);
    assert!(mapper.has_unread());
    assert_eq!(mapper.take_unread(), [input("held by a hook")]);
}

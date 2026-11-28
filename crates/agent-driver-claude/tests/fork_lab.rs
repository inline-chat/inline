//! Lab: forking at a turn through the harness, with the real `claude`
//! against the fake Messages API and an isolated config dir.
//!
//! `CLAUDE_LAB_BIN=$(which claude) cargo test -p inline-agent-driver-claude --test fork_lab -- --ignored --nocapture`

mod support;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use inline_agent_bridge::TurnId;
use inline_agent_bridge::harness::{
    Delivery, Event, ForkPoint, HarnessDriver, Input, InputContent, InputId, OpenMode, OpenSpec,
    Origin, OutputMode, Session, SettingsChange, TurnPhase, UserId,
};
use inline_agent_driver_claude::harness::{ClaudeHarness, ClaudeHarnessConfig};
use serde_json::Value;
use support::FakeMessages;
use support::fake_messages::Served;

const TURN: Duration = Duration::from_secs(60);

fn spec(mode: OpenMode, folder: &std::path::Path) -> OpenSpec {
    OpenSpec {
        mode,
        folder: folder.to_path_buf(),
        settings: SettingsChange::default(),
        instructions: None,
        title: None,
        after: None,
        output_mode: OutputMode::default(),
    }
}

fn input(text: &str) -> Input {
    Input {
        id: InputId::new(uuid::Uuid::new_v4().to_string()).unwrap(),
        content: InputContent::text(text),
        origin: Origin::Owner { user: UserId(1) },
        delivery: Delivery::Turn,
    }
}

/// Collects a session's events.
fn record(session: &Arc<dyn Session>) -> Arc<Mutex<Vec<Event>>> {
    let events = Arc::new(Mutex::new(Vec::new()));
    let sink = events.clone();
    let mut stream = session.events();
    tokio::spawn(async move {
        while let Some(envelope) = stream.next().await {
            sink.lock().unwrap().push(envelope.event);
        }
    });
    events
}

async fn completed(events: &Mutex<Vec<Event>>, count: usize) {
    let deadline = Instant::now() + TURN;
    loop {
        let done = events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| {
                matches!(
                    event,
                    Event::Turn {
                        phase: TurnPhase::Completed { .. },
                        ..
                    }
                )
            })
            .count();
        if done >= count {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for turn {count}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The conversation one call sent, as `role: text` lines.
fn conversation(call: &Served) -> Vec<String> {
    call.body["messages"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|message| {
            let role = message["role"].as_str().unwrap_or_default().to_string();
            let texts: Vec<String> = match &message["content"] {
                Value::String(text) => vec![text.clone()],
                Value::Array(blocks) => blocks
                    .iter()
                    .filter_map(|block| block["text"].as_str().map(str::to_string))
                    .collect(),
                _ => Vec::new(),
            };
            texts
                .into_iter()
                .filter(|text| !text.contains("<system-reminder>"))
                .map(move |text| format!("{role}: {}", text.trim()))
        })
        .collect()
}

/// A task forked at the lead's last finished turn carries that turn, prompt
/// and reply, and nothing after it.
#[tokio::test]
#[ignore = "lab: needs CLAUDE_LAB_BIN"]
async fn lab_fork_at_turn() {
    let Some(bin) = std::env::var_os("CLAUDE_LAB_BIN") else {
        return;
    };
    let api = FakeMessages::start().await;
    let config_dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let folder_path = folder.path().canonicalize().unwrap();
    let mut config = ClaudeHarnessConfig::new(bin, "lab");
    config.model = Some("claude-sonnet-4-5".into());
    config.env = vec![
        ("ANTHROPIC_BASE_URL".into(), api.base_url.clone().into()),
        ("ANTHROPIC_API_KEY".into(), "sk-ant-lab-dummy".into()),
        ("CLAUDE_CONFIG_DIR".into(), config_dir.path().into()),
        ("DISABLE_AUTOUPDATER".into(), "1".into()),
        ("DISABLE_TELEMETRY".into(), "1".into()),
        (
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(),
            "1".into(),
        ),
        ("DISABLE_ERROR_REPORTING".into(), "1".into()),
    ];
    let harness = ClaudeHarness::new(config);

    let lead = harness
        .open(spec(OpenMode::Start, &folder_path))
        .await
        .unwrap_or_else(|error| panic!("the lead did not open: {error:?}"));
    let lead_events = record(&lead);
    let kept = input("@text KEPT-REPLY-1\nKEEP-PROMPT-1");
    let kept_turn = TurnId::new(kept.id.as_str()).unwrap();
    lead.send(kept).await.expect("first turn");
    completed(&lead_events, 1).await;
    lead.send(input("@text DROPPED-REPLY-2\nDROP-PROMPT-2"))
        .await
        .expect("second turn");
    completed(&lead_events, 2).await;
    let lead_session = lead.key().session.clone();
    lead.release().await.expect("the lead released");

    let task = harness
        .open(spec(
            OpenMode::Fork {
                session: lead_session.clone(),
                at: Some(ForkPoint::Turn { turn: kept_turn }),
            },
            &folder_path,
        ))
        .await
        .unwrap_or_else(|error| panic!("the fork did not open: {error:?}"));
    assert_ne!(
        task.key().session,
        lead_session,
        "a fork is its own session"
    );
    let task_events = record(&task);
    let calls_before = api.conversation_calls().len();
    task.send(input("FORKED-3")).await.expect("forked turn");
    completed(&task_events, 1).await;
    // The fork's own turn (not the prompt-suggestion call that may follow),
    // with Inline's sender notes left out.
    let calls = api.conversation_calls();
    let call = calls[calls_before..]
        .iter()
        .find(|call| {
            call.last_user_parts()
                .iter()
                .any(|part| part.contains("FORKED-3"))
        })
        .expect("the fork's turn called the API");
    let seen: Vec<String> = conversation(call)
        .into_iter()
        .filter(|line| !line.contains("<inline-message"))
        .collect();
    eprintln!("fork sent: {seen:#?}");
    task.release().await.ok();

    assert_eq!(
        seen,
        [
            "user: @text KEPT-REPLY-1\nKEEP-PROMPT-1",
            "assistant: KEPT-REPLY-1",
            "user: FORKED-3",
        ]
    );
}

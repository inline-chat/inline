//! The driver against a real `pi` and a scripted OpenAI-compatible model.
//!
//! Runs when `pi` (1.8+) and `node` are on PATH, or `INLINE_PI_EXECUTABLE`
//! names Pi; otherwise it skips. Pi uses a scratch agent directory whose only
//! model is the fake server in `fixtures/fake-openai.mjs`, so the test needs
//! no credentials and never touches the user's own Pi sessions.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use futures_util::StreamExt;
use inline_agent_bridge::harness::*;
use inline_agent_bridge::{AgentMessagePhase, ProviderSessionId, StdioMcpServer, TurnOutcome};
use inline_agent_driver_pi::{PiHarness, PiHarnessConfig};
use tokio::io::{AsyncBufReadExt, BufReader};

const TURN_TIMEOUT: Duration = Duration::from_secs(60);

fn find(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

struct Lab {
    _fake: tokio::process::Child,
    _dir: tempfile::TempDir,
    folder: PathBuf,
    harness: PiHarness,
}

async fn lab() -> Option<Lab> {
    let pi = std::env::var_os("INLINE_PI_EXECUTABLE")
        .map(PathBuf::from)
        .or_else(|| find("pi"));
    let (Some(pi), Some(node)) = (pi, find("node")) else {
        eprintln!("skipping: pi or node is not on PATH");
        return None;
    };
    let version = std::process::Command::new(&pi)
        .arg("--version")
        .output()
        .ok()?;
    let version = String::from_utf8_lossy(&version.stdout).trim().to_string();
    if !inline_agent_driver_pi::version::parse(&version)
        .is_some_and(|parsed| inline_agent_driver_pi::version::supported(&parsed))
    {
        eprintln!("skipping: pi {version} is older than the driver's floor");
        return None;
    }

    let mut fake = tokio::process::Command::new(&node)
        .arg(fixture("fake-openai.mjs"))
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .expect("fake model server");
    let mut port = String::new();
    BufReader::new(fake.stdout.take().expect("stdout"))
        .read_line(&mut port)
        .await
        .expect("port");
    let port = port.trim().to_string();

    let dir = tempfile::tempdir().expect("scratch");
    let agent = dir.path().join("agent");
    let folder = dir.path().join("work");
    std::fs::create_dir_all(&agent).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        agent.join("models.json"),
        serde_json::json!({"providers": {"fake": {
            "baseUrl": format!("http://127.0.0.1:{port}/v1"),
            "api": "openai-completions",
            "apiKey": "x",
            "models": [{"id": "fake-1", "name": "Fake One", "reasoning": false,
                        "input": ["text"], "contextWindow": 100000, "maxTokens": 4096,
                        "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0}}]
        }}})
        .to_string(),
    )
    .unwrap();

    let mut config = PiHarnessConfig::new(pi, "test");
    config.version = Some(version);
    config.agent_dir = Some(agent);
    config.scratch_root = Some(dir.path().join("scratch"));
    config.stdio_mcp_servers = vec![StdioMcpServer {
        name: "echo".to_string(),
        command: node,
        args: vec![fixture("echo-mcp.mjs").display().to_string()],
        tools: Vec::new(),
    }];
    Some(Lab {
        _fake: fake,
        _dir: dir,
        folder,
        harness: PiHarness::new(config),
    })
}

fn spec(lab: &Lab, mode: OpenMode) -> OpenSpec {
    OpenSpec {
        mode,
        folder: lab.folder.clone(),
        settings: SettingsChange::default(),
        instructions: Some("You are Inline's test agent.".to_string()),
        title: Some("Live lab".to_string()),
        after: None,
        output_mode: OutputMode::default(),
    }
}

struct Turn {
    outcome: TurnOutcome,
    consumed: Vec<InputId>,
    answer: String,
    events: Vec<Event>,
}

async fn turn(session: &dyn Session, id: &str, text: &str) -> Turn {
    let mut events = session.events();
    let receipt = session
        .send(Input {
            id: InputId::new(id).unwrap(),
            content: InputContent::text(text),
            origin: Origin::Owner { user: UserId(1) },
            delivery: Delivery::Turn,
        })
        .await
        .expect("turn accepted");
    let InputDisposition::Started { turn } = receipt.disposition else {
        panic!("{receipt:?}");
    };
    let mut seen = Vec::new();
    let mut answer = String::new();
    tokio::time::timeout(TURN_TIMEOUT, async {
        while let Some(envelope) = events.next().await {
            let event = envelope.event;
            if let Event::Item(Item {
                phase: Some(AgentMessagePhase::FinalAnswer),
                update:
                    ItemUpdate::Completed {
                        body: ItemBody::Message { text, .. },
                        ..
                    },
                ..
            }) = &event
            {
                answer = text.clone();
            }
            if let Event::Turn {
                turn: done,
                phase:
                    TurnPhase::Completed {
                        outcome,
                        inputs_consumed,
                        ..
                    },
            } = &event
                && *done == turn
            {
                let finished = Turn {
                    outcome: *outcome,
                    consumed: inputs_consumed.clone(),
                    answer: answer.clone(),
                    events: seen.clone(),
                };
                return finished;
            }
            seen.push(event);
        }
        panic!("event stream ended");
    })
    .await
    .expect("turn finished in time")
}

#[tokio::test]
async fn pi_runs_turns_tools_and_resumes() {
    let Some(lab) = lab().await else { return };

    // The catalog comes from a throwaway process in the folder.
    let catalog = lab
        .harness
        .catalog(CatalogScope {
            folder: Some(lab.folder.clone()),
            ..CatalogScope::default()
        })
        .await
        .expect("catalog");
    assert!(
        catalog
            .models
            .iter()
            .any(|model| model.value == "fake/fake-1"),
        "{catalog:?}"
    );

    let session = lab
        .harness
        .open(spec(&lab, OpenMode::Start))
        .await
        .expect("open");
    let key = session.key().clone();

    let first = turn(session.as_ref(), "in-1", "hello there").await;
    assert_eq!(first.outcome, TurnOutcome::Completed);
    assert_eq!(first.consumed, vec![InputId::new("in-1").unwrap()]);
    assert_eq!(first.answer, "pong: hello there");

    // The bridge's MCP server is declared to the model directly.
    let tools = turn(session.as_ref(), "in-2", "tools?").await;
    assert!(tools.answer.contains("mcp__echo__ping"), "{}", tools.answer);
    assert!(tools.answer.contains("bash"), "{}", tools.answer);

    let bash = turn(session.as_ref(), "in-3", "please use bash").await;
    assert_eq!(bash.outcome, TurnOutcome::Completed);
    assert_eq!(bash.answer, "Ran it: pi-bridge");
    let command = bash
        .events
        .iter()
        .find_map(|event| match event {
            Event::Item(Item {
                update:
                    ItemUpdate::Completed {
                        body:
                            ItemBody::Command {
                                command,
                                exit_code,
                                output,
                                ..
                            },
                        ..
                    },
                ..
            }) => Some((command.clone(), *exit_code, output.clone())),
            _ => None,
        })
        .expect("command item");
    assert_eq!(command.0, "echo pi-bridge");
    assert_eq!(command.1, Some(0));
    assert_eq!(command.2.as_deref().map(str::trim), Some("pi-bridge"));

    session
        .control(Op::Rename {
            title: "Renamed lab".into(),
        })
        .await
        .expect("rename");
    let released = session.release().await.expect("release");
    assert_eq!(released.outcome, ReleaseOutcome::NativeReleased);

    // The session is an ordinary Pi session: listed, with history.
    let page = lab
        .harness
        .sessions(SessionQuery {
            folder: Some(lab.folder.clone()),
            ..SessionQuery::default()
        })
        .await
        .expect("sessions");
    let listed = page
        .sessions
        .iter()
        .find(|summary| summary.key == key)
        .expect("listed");
    assert_eq!(listed.title.as_deref(), Some("Renamed lab"));
    assert_eq!(listed.preview.as_deref(), Some("hello there"));
    let history = lab
        .harness
        .history(&key.session, None)
        .await
        .expect("history");
    assert_eq!(history.len(), 3);
    assert_eq!(history[0].entries[0].text, "hello there");
    assert!(history[0].from_inline);
    assert_eq!(history[2].steps.commands, 1);

    // Resume continues the same conversation.
    let resumed = lab
        .harness
        .open(spec(
            &lab,
            OpenMode::Resume {
                session: key.session.clone(),
            },
        ))
        .await
        .expect("resume");
    assert_eq!(resumed.key(), &key);
    let again = turn(resumed.as_ref(), "in-4", "back again").await;
    assert_eq!(again.answer, "pong: back again");
    resumed.release().await.expect("release");
    assert_eq!(
        lab.harness.history(&key.session, None).await.unwrap().len(),
        4
    );

    // Forking makes a new session from the end.
    let fork = lab
        .harness
        .open(spec(
            &lab,
            OpenMode::Fork {
                session: key.session.clone(),
                at: None,
            },
        ))
        .await
        .expect("fork");
    assert_ne!(fork.key().session, key.session);
    fork.release().await.expect("release");

    // Once the session's own folder is gone, a copy goes on in the one asked
    // for, with the whole conversation.
    let left = lab.folder.join("left");
    std::fs::create_dir_all(&left).unwrap();
    let mut start = spec(&lab, OpenMode::Start);
    start.folder = left.clone();
    let session = lab.harness.open(start).await.expect("open");
    let old = session.key().clone();
    turn(session.as_ref(), "in-5", "remember me").await;
    session.release().await.expect("release");
    std::fs::remove_dir_all(&left).unwrap();
    let resumed = lab
        .harness
        .open(spec(
            &lab,
            OpenMode::Resume {
                session: old.session.clone(),
            },
        ))
        .await
        .expect("goes on elsewhere");
    let copy = resumed.key().clone();
    assert_ne!(copy, old);
    let answer = turn(resumed.as_ref(), "in-6", "still there").await;
    assert_eq!(answer.answer, "pong: still there");
    resumed.release().await.expect("release");
    let history = lab.harness.history(&copy.session, None).await.unwrap();
    assert_eq!(history.len(), 2);
    assert_eq!(history[0].entries[0].text, "remember me");

    let missing = lab
        .harness
        .open(spec(
            &lab,
            OpenMode::Resume {
                session: ProviderSessionId::new("nope").unwrap(),
            },
        ))
        .await;
    assert!(matches!(missing, Err(OpenError::NotFound)));
}

#[tokio::test]
async fn pi_interrupts_and_queues() {
    let Some(lab) = lab().await else { return };
    let session = lab
        .harness
        .open(spec(&lab, OpenMode::Start))
        .await
        .expect("open");
    let mut events = session.events();

    let receipt = session
        .send(Input {
            id: InputId::new("slow-1").unwrap(),
            content: InputContent::text("slow one two three four five six seven"),
            origin: Origin::Owner { user: UserId(1) },
            delivery: Delivery::Turn,
        })
        .await
        .expect("turn");
    let InputDisposition::Started { turn } = receipt.disposition else {
        panic!("{receipt:?}");
    };
    // A second message while it runs waits in Pi's follow-up queue.
    let queued = session
        .send(Input {
            id: InputId::new("later").unwrap(),
            content: InputContent::text("later"),
            origin: Origin::Owner { user: UserId(1) },
            delivery: Delivery::Queue,
        })
        .await
        .expect("queue");
    assert!(
        matches!(queued.disposition, InputDisposition::Queued { .. }),
        "{queued:?}"
    );
    assert_eq!(session.live_work().queued.len(), 1);

    tokio::time::sleep(Duration::from_millis(600)).await;
    session
        .control(Op::Interrupt {
            cancel_queued: true,
        })
        .await
        .expect("interrupt");
    let outcome = tokio::time::timeout(TURN_TIMEOUT, async {
        while let Some(envelope) = events.next().await {
            if let Event::Turn {
                turn: done,
                phase: TurnPhase::Completed { outcome, .. },
            } = envelope.event
                && done == turn
            {
                return outcome;
            }
        }
        panic!("stream ended");
    })
    .await
    .expect("interrupted in time");
    assert_eq!(outcome, TurnOutcome::Interrupted);
    assert!(session.live_work().turn.is_none());
    assert!(session.live_work().queued.is_empty());
    session.release().await.expect("release");
}

/// What Pi did not read before a stop comes back, to run next. Left in Pi's
/// queue it went along with the next message, and a stop during a tool put it
/// into the history without an answer.
#[tokio::test]
async fn a_stop_gives_back_what_pi_did_not_read() {
    let Some(lab) = lab().await else { return };
    let session = lab
        .harness
        .open(spec(&lab, OpenMode::Start))
        .await
        .expect("open");
    let send = |id: &str, text: &str, delivery: Delivery| {
        session.send(Input {
            id: InputId::new(id).unwrap(),
            content: InputContent::text(text),
            origin: Origin::Owner { user: UserId(1) },
            delivery,
        })
    };
    for (run, work) in [
        ("words", "slow one two three four five six seven eight nine"),
        ("tool", "Run `sleep 20`"),
    ] {
        let mut events = session.events();
        let receipt = send(run, work, Delivery::Turn).await.expect("turn");
        let InputDisposition::Started { turn } = receipt.disposition else {
            panic!("{receipt:?}");
        };
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let steer = Delivery::Steer {
            expected_turn: turn.clone(),
            priority: SteerPriority::Next,
        };
        let unread = InputId::new(format!("{run}-unread")).unwrap();
        send(unread.as_str(), "use the other file", steer)
            .await
            .expect("steer");
        session
            .control(Op::Interrupt {
                cancel_queued: false,
            })
            .await
            .expect("interrupt");
        let mut facts = Vec::new();
        let ends = async {
            while let Some(envelope) = events.next().await {
                match envelope.event {
                    Event::Input { id, fact } if id == unread => facts.push(fact),
                    Event::Turn {
                        turn: done,
                        phase: TurnPhase::Completed { .. },
                    } if done == turn => return,
                    _ => {}
                }
            }
        };
        tokio::time::timeout(TURN_TIMEOUT, ends).await.expect("end");
        assert_eq!(facts, [InputFact::Unread], "{run}");
        assert!(session.live_work().queued.is_empty());
        let next = self::turn(session.as_ref(), &format!("{run}-next"), "and now?").await;
        assert_eq!(next.answer, "pong: and now?", "{run}");
        let reads = format!("{:?}", next.events);
        assert!(!reads.contains("the other file"), "{run}: {reads}");
    }
    session.release().await.expect("release");
}

/// Pi's own reason reaches the chat, and a session that could never run a
/// message is not opened: Pi keeps no file of it to resume.
#[tokio::test]
async fn a_model_pi_cannot_run_fails_the_open_with_the_reason() {
    let Some(lab) = lab().await else { return };
    let open = |model: &str| {
        let mut spec = spec(&lab, OpenMode::Start);
        spec.settings.model = Some(model.to_owned());
        lab.harness.open(spec)
    };
    let reason = |opened: Result<std::sync::Arc<dyn Session>, OpenError>| match opened {
        Err(OpenError::Driver(error)) => error.reason().to_owned(),
        Err(other) => panic!("{other:?}"),
        Ok(_) => panic!("opened"),
    };
    let unknown = reason(open("nope/none").await);
    assert!(
        unknown.starts_with("Model \"nope/none\" not found"),
        "{unknown}"
    );
    let signed_out = reason(open("anthropic/claude-opus-5-5").await);
    assert!(
        signed_out.starts_with("Pi is not signed in to anthropic."),
        "{signed_out}"
    );
    // An unlisted model of a signed-in provider still opens, and so does part
    // of a name. Both run after the bridge has handed the open session the
    // thread's settings again, where Pi refuses these names.
    for model in ["fake/not-listed", "fake-1"] {
        let session = open(model).await.expect("open");
        let change = SettingsChange {
            model: Some(model.to_owned()),
            ..SettingsChange::default()
        };
        let scope = SettingsScope::Thread;
        let again = session.control(Op::Settings { change, scope }).await;
        assert!(matches!(again, Err(OpError::Rejected(_))), "{again:?}");
        let answered = turn(&*session, "hello", "say hi").await;
        assert_eq!(answered.outcome, TurnOutcome::Completed);
        session.release().await.expect("release");
    }
}

/// With nobody signed in to anything, Pi still opens on a model named to it
/// and lists none.
#[tokio::test]
async fn a_pi_nobody_signed_in_to_says_so_before_a_message_is_sent() {
    let Some(lab) = lab().await else { return };
    std::fs::write(lab._dir.path().join("agent/models.json"), "{}").unwrap();
    let mut spec = spec(&lab, OpenMode::Start);
    spec.settings.model = Some("anthropic/claude-opus-5-5".to_owned());
    match lab.harness.open(spec).await {
        Err(error) => assert_eq!(error, OpenError::NeedsSetup(SetupReason::SignIn)),
        Ok(_) => panic!("opened"),
    }
}

//! Lab: continuing a session that Claude's desktop app holds. The app's
//! waiting copy of a session is stood in for by the app's own Claude Code
//! binary (under `~/Library/Application Support/Claude/claude-code*/`)
//! resuming it over stream-json, exactly as the app runs it. Real `claude`,
//! fake Messages API, isolated config dir: no model calls.
//!
//! Run it outside Claude Code (or with `CLAUDE_CODE_*` unset): a lab started
//! from a Claude session passes that session's variables to `claude agents`.
//!
//! `CLAUDE_LAB_BIN=$(which claude) CLAUDE_APP_LAB_BIN="$HOME/Library/Application Support/Claude/claude-code-fixed/a/claude.app/Contents/MacOS/claude" cargo test -p inline-agent-driver-claude --test takeover_lab -- --ignored --nocapture`

mod support;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use inline_agent_bridge::harness::{
    Delivery, Event, HarnessDriver, HeldSurface, HistoryRole, Input, InputContent, InputId,
    OpenError, OpenMode, OpenSpec, Origin, OutputMode, Session, SettingsChange, TakeOverError,
    TurnPhase, UserId,
};
use inline_agent_driver_claude::harness::{ClaudeHarness, ClaudeHarnessConfig};
use support::FakeMessages;

const TURN: Duration = Duration::from_secs(60);

fn spec(mode: OpenMode, folder: &Path) -> OpenSpec {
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

/// A copy of the session as a client keeps it: stream-json, resumed, waiting
/// for input with stdin open. Reaped in the background as its app would.
struct Copy {
    pid: u32,
    status: Arc<Mutex<Option<std::process::ExitStatus>>>,
    /// Held open: `Child::wait` would close it, and the copy would end.
    _stdin: Option<std::process::ChildStdin>,
}

impl Copy {
    fn kill(&self) {
        // SAFETY: plain signal delivery to the copy this test started.
        unsafe {
            libc::kill(self.pid as libc::pid_t, libc::SIGKILL);
        }
    }
}

fn copy(bin: &Path, env: &[(OsString, OsString)], folder: &Path, session: &str) -> Copy {
    let mut child = spawn_copy(bin, env, folder, session);
    let pid = child.id();
    let stdin = child.stdin.take();
    let status = Arc::new(Mutex::new(None));
    let sink = status.clone();
    std::thread::spawn(move || {
        let exit = child.wait().ok();
        *sink.lock().unwrap() = exit;
    });
    Copy {
        pid,
        status,
        _stdin: stdin,
    }
}

fn spawn_copy(bin: &Path, env: &[(OsString, OsString)], folder: &Path, session: &str) -> Child {
    let mut command = Command::new(bin);
    // A lab run inside Claude Code must not hand its own session to the copy.
    for (name, _) in std::env::vars_os() {
        let text = name.to_string_lossy();
        if text == "CLAUDECODE" || text.starts_with("CLAUDE_CODE_") || text == "CLAUDE_PID" {
            command.env_remove(&name);
        }
    }
    command
        .args([
            "--output-format",
            "stream-json",
            "--verbose",
            "--input-format",
            "stream-json",
            "--resume",
            session,
        ])
        .envs(env.iter().cloned())
        .current_dir(folder)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("the copy starts")
}

/// Waits until `harness` sees `session` held, and returns who holds it.
async fn held(
    harness: &ClaudeHarness,
    session: &inline_agent_bridge::ProviderSessionId,
) -> HeldSurface {
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Some(by) = harness
            .session(session)
            .await
            .ok()
            .flatten()
            .and_then(|summary| summary.held_by)
        {
            return by.surface;
        }
        if Instant::now() >= deadline {
            let summary = harness.session(session).await;
            panic!("the copy never showed as holding the session: {summary:?}");
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

async fn exits(copy: &Copy, within: Duration) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + within;
    loop {
        if let Some(status) = *copy.status.lock().unwrap() {
            return Some(status);
        }
        if Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
#[ignore = "lab: needs CLAUDE_LAB_BIN and CLAUDE_APP_LAB_BIN"]
async fn lab_continue_here_takes_over_from_the_desktop_app() {
    let (Some(bin), Some(app_bin)) = (
        std::env::var_os("CLAUDE_LAB_BIN"),
        std::env::var_os("CLAUDE_APP_LAB_BIN"),
    ) else {
        return;
    };
    let app_bin = PathBuf::from(app_bin);
    let api = FakeMessages::start().await;
    let config_dir = tempfile::tempdir().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let folder_path = folder.path().canonicalize().unwrap();
    let env: Vec<(OsString, OsString)> = vec![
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
    let mut config = ClaudeHarnessConfig::new(PathBuf::from(&bin), "lab");
    config.model = Some("claude-sonnet-4-5".into());
    config.env = env.clone();
    let harness = ClaudeHarness::new(config);

    // A session with one turn, then left alone.
    let first = harness
        .open(spec(OpenMode::Start, &folder_path))
        .await
        .unwrap_or_else(|error| panic!("the session did not open: {error:?}"));
    let first_events = record(&first);
    first
        .send(input("@text FIRST-REPLY\nFIRST-PROMPT"))
        .await
        .expect("first turn");
    completed(&first_events, 1).await;
    let session = first.key().session.clone();
    first.release().await.expect("released");

    // A terminal's copy cannot be stopped from here.
    let terminal = copy(Path::new(&bin), &env, &folder_path, session.as_str());
    assert_eq!(held(&harness, &session).await, HeldSurface::Terminal);
    assert!(matches!(
        harness.take_over(&session).await,
        Err(TakeOverError::NotStoppable(_))
    ));
    terminal.kill();
    exits(&terminal, Duration::from_secs(5))
        .await
        .expect("the terminal copy ended");

    // The app's copy waits for input: Continue here stops it the way the app
    // puts idle sessions away (SIGTERM, exit 143).
    let app = copy(&app_bin, &env, &folder_path, session.as_str());
    assert_eq!(held(&harness, &session).await, HeldSurface::DesktopApp);
    match harness
        .open(spec(
            OpenMode::Resume {
                session: session.clone(),
            },
            &folder_path,
        ))
        .await
    {
        Err(OpenError::HeldElsewhere(by)) => assert_eq!(by.surface, HeldSurface::DesktopApp),
        other => panic!("expected held by the app, got {:?}", other.map(|_| ())),
    }
    harness.take_over(&session).await.expect("taken over");
    let status = exits(&app, Duration::from_secs(5))
        .await
        .expect("the app's copy stopped");
    eprintln!("app copy exit: {status:?}");
    assert!(!status.success());

    // The app starts its copy again when the session is on screen; resuming
    // here still works, and each turn here stops that waiting copy so the
    // app starts again from the transcript that has the turn.
    let restarted = copy(&app_bin, &env, &folder_path, session.as_str());
    assert_eq!(held(&harness, &session).await, HeldSurface::DesktopApp);
    let here = harness
        .open(spec(
            OpenMode::Resume {
                session: session.clone(),
            },
            &folder_path,
        ))
        .await
        .unwrap_or_else(|error| panic!("resume after the takeover failed: {error:?}"));
    let here_events = record(&here);
    here.send(input("@text HERE-REPLY\nHERE-PROMPT"))
        .await
        .expect("turn here");
    completed(&here_events, 1).await;
    let refreshed = exits(&restarted, Duration::from_secs(15)).await;
    eprintln!("restarted app copy after the turn: {refreshed:?}");
    assert!(
        refreshed.is_some(),
        "the app's waiting copy was not refreshed after the turn"
    );
    here.release().await.ok();

    // A plain resume (nothing taken over) leaves a copy the app opens later
    // alone, as it would a terminal's.
    let plain = harness
        .open(spec(
            OpenMode::Resume {
                session: session.clone(),
            },
            &folder_path,
        ))
        .await
        .unwrap_or_else(|error| panic!("plain resume failed: {error:?}"));
    let plain_events = record(&plain);
    let later = copy(&app_bin, &env, &folder_path, session.as_str());
    assert_eq!(held(&harness, &session).await, HeldSurface::DesktopApp);
    plain
        .send(input("@text PLAIN-REPLY\nPLAIN-PROMPT"))
        .await
        .expect("plain turn");
    completed(&plain_events, 1).await;
    assert_eq!(
        exits(&later, Duration::from_secs(3)).await,
        None,
        "a session that was not taken over stopped the app's copy"
    );
    later.kill();
    plain.release().await.ok();

    // The transcript the app starts again from has both turns.
    let history = harness
        .history(&session, Some(&folder_path))
        .await
        .expect("history");
    let said: Vec<String> = history
        .iter()
        .flat_map(|turn| turn.entries.iter())
        .filter(|entry| entry.role == HistoryRole::User)
        .map(|entry| entry.text.clone())
        .collect();
    eprintln!("prompts: {said:#?}");
    assert!(said.iter().any(|text| text.contains("FIRST-PROMPT")));
    assert!(said.iter().any(|text| text.contains("HERE-PROMPT")));
}

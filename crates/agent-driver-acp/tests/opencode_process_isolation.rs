#![cfg(unix)]
use futures_util::StreamExt;
use inline_agent_bridge::harness::*;
use inline_agent_bridge::{
    HostToolCall, HostToolConfiguration, HostToolFuture, HostToolHandler, HostToolResult,
    HostToolSpec, ProviderSessionId, TurnOutcome,
};
use inline_agent_driver_acp::{AcpLaunchDescriptor, IsolatedAcpHarness};
use std::{path::PathBuf, sync::Arc, time::Duration};

struct Tools;
impl HostToolHandler for Tools {
    fn call<'a>(&'a self, _: HostToolCall) -> HostToolFuture<'a> {
        Box::pin(async { HostToolResult::failure("fixture does not execute tools") })
    }
}
fn spec(mode: OpenMode, folder: PathBuf) -> OpenSpec {
    OpenSpec {
        mode,
        folder,
        settings: Default::default(),
        instructions: None,
        title: None,
        after: None,
        output_mode: OutputMode::Detailed,
    }
}
async fn reply(session: &dyn Session, text: &str) -> String {
    let mut events = session.events();
    session
        .send(Input {
            id: InputId::new(text).unwrap(),
            content: InputContent::text(text),
            delivery: Delivery::Turn,
            origin: Origin::Owner { user: UserId(1) },
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut result = String::new();
        while let Some(envelope) = events.next().await {
            match envelope.event {
                Event::Item(Item {
                    update:
                        ItemUpdate::Completed {
                            body: ItemBody::Message { text, .. },
                            ..
                        },
                    ..
                }) => result = text,
                Event::Turn {
                    phase: TurnPhase::Completed { outcome, .. },
                    ..
                } => {
                    assert_eq!(outcome, TurnOutcome::Completed);
                    return result;
                }
                _ => {}
            }
        }
        panic!("no completion")
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn same_directory_sessions_own_separate_processes_and_tool_registrations() {
    use std::os::unix::fs::PermissionsExt;
    let temp = tempfile::tempdir().unwrap();
    let script = temp.path().join("opencode-fixture");
    std::fs::write(&script, r#"#!/usr/bin/env python3
import json, sys, os
servers = 0
session = 'ses_' + str(os.getpid())
for line in sys.stdin:
    r = json.loads(line)
    method, p = r.get('method'), r.get('params', {})
    if 'id' not in r: continue
    if method == 'initialize':
        value = {'protocolVersion':1, 'agentInfo':{'name':'opencode','version':'2.0.32'}, 'agentCapabilities':{'sessionCapabilities':{'resume':{}}}, 'authMethods':[]}
    elif method in ['session/new', 'session/resume']:
        servers = len(p.get('mcpServers', []))
        session = p.get('sessionId', session)
        value = {'sessionId':session, 'configOptions':[]}
    elif method == 'session/prompt':
        text = 'pid=' + str(os.getpid()) + ' tools=' + str(servers)
        print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':session,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}}}), flush=True)
        value = {'stopReason':'end_turn'}
    else: value = {}
    print(json.dumps({'jsonrpc':'2.0','id':r['id'],'result':value}), flush=True)
"#).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    let harness = IsolatedAcpHarness::connect(
        AcpLaunchDescriptor::opencode(script),
        "test",
        Some(HostToolConfiguration {
            specs: vec![HostToolSpec {
                name: "current_context".into(),
                description: "Fixture".into(),
                input_schema: serde_json::json!({"type":"object"}),
                read_only: true,
            }],
            handler: Arc::new(Tools),
        }),
    )
    .await
    .unwrap();
    let cwd = temp.path().canonicalize().unwrap();
    let first = harness
        .open(spec(OpenMode::Start, cwd.clone()))
        .await
        .unwrap();
    let second = harness
        .open(spec(OpenMode::Start, cwd.clone()))
        .await
        .unwrap();
    assert_ne!(
        first.key().session,
        second.key().session,
        "one PID per session"
    );
    let first_text = reply(first.as_ref(), "first").await;
    let second_text = reply(second.as_ref(), "second").await;
    assert_ne!(first_text, second_text);
    assert!(first_text.ends_with("tools=1"));
    assert!(second_text.ends_with("tools=1"));
    assert!(
        harness
            .open(spec(
                OpenMode::Resume {
                    session: first.key().session.clone()
                },
                cwd.clone()
            ))
            .await
            .is_err(),
        "do not double-open a native session"
    );
    assert_eq!(
        first.release().await.unwrap().outcome,
        ReleaseOutcome::NativeReleased
    );
    assert!(
        matches!(
            harness
                .catalog(CatalogScope {
                    folder: Some(cwd.clone()),
                    session: Some(first.key().session.clone()),
                })
                .await,
            Err(inline_agent_bridge::DriverError::InvalidSession(_))
        ),
        "a stale exact session must not use the other chat's catalog"
    );
    assert_eq!(
        reply(second.as_ref(), "still-working").await,
        second_text,
        "releasing one chat preserves the other process"
    );
    let resumed = harness
        .open(spec(
            OpenMode::Resume {
                session: first.key().session.clone(),
            },
            cwd,
        ))
        .await
        .unwrap();
    assert_eq!(resumed.key(), first.key());
    assert_ne!(
        reply(resumed.as_ref(), "resumed").await,
        first_text,
        "resume owns a fresh process"
    );
    harness.shutdown().await.unwrap();
    assert!(
        harness
            .open(spec(OpenMode::Start, temp.path().to_path_buf()))
            .await
            .is_err()
    );
}

fn lifecycle_fixture(root: &std::path::Path) -> AcpLaunchDescriptor {
    use std::os::unix::fs::PermissionsExt;
    let script = root.join("lifecycle-fixture");
    std::fs::write(&script, r#"#!/usr/bin/env python3
import json, sys, os, time, threading
root = os.path.dirname(__file__)
session = 'ses_' + str(os.getpid())
def record(method):
    with open(os.path.join(root, 'requests'), 'a') as f:
        f.write(str(os.getpid()) + ' ' + method + '\n')
def exit_later():
    time.sleep(0.2)
    os._exit(7)
for line in sys.stdin:
    r = json.loads(line)
    method, p = r.get('method'), r.get('params', {})
    record(method)
    if 'id' not in r: continue
    if method == 'initialize':
        value = {'protocolVersion':1, 'agentInfo':{'name':'opencode','version':'2.0.32'}, 'agentCapabilities':{'sessionCapabilities':{'resume':{}}}, 'authMethods':[]}
    elif method in ['session/new', 'session/resume']:
        if os.path.basename(p.get('cwd', '')) == 'slow':
            open(os.path.join(root, 'waiting'), 'w').close()
            while not os.path.exists(os.path.join(root, 'continue')): time.sleep(0.01)
        session = p.get('sessionId', session)
        value = {'sessionId':session, 'configOptions':[]}
    elif method == 'session/prompt':
        text = ' '.join(part.get('text', '') for part in p.get('prompt', []))
        print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':session,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'ready'}}}}), flush=True)
        # Prompts lead with the sender's context; the fixture command is the user's text at the end.
        if text.endswith('ignore-cancel'): continue
        if text.endswith('exit-after-turn'): threading.Thread(target=exit_later, daemon=True).start()
        value = {'stopReason':'end_turn'}
    else: value = {}
    print(json.dumps({'jsonrpc':'2.0','id':r['id'],'result':value}), flush=True)
"#).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    AcpLaunchDescriptor::opencode(script)
}

fn new_sessions(root: &std::path::Path) -> usize {
    std::fs::read_to_string(root.join("requests"))
        .unwrap()
        .lines()
        .filter(|line| line.ends_with(" session/new"))
        .count()
}

async fn exited(events: &mut EventStream) {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            if matches!(
                events.next().await.unwrap().event,
                Event::State {
                    state: RunState::Offline
                }
            ) {
                return;
            }
        }
    })
    .await
    .expect("process exit must take the session offline");
}

#[tokio::test]
async fn catalog_reuses_sessions_and_slow_probe_does_not_block_chat_open() {
    let temp = tempfile::tempdir().unwrap();
    let harness = IsolatedAcpHarness::connect(lifecycle_fixture(temp.path()), "test", None)
        .await
        .unwrap();
    let folder = temp.path().canonicalize().unwrap();
    for _ in 0..3 {
        harness
            .catalog(CatalogScope {
                folder: Some(folder.clone()),
                session: None,
            })
            .await
            .unwrap();
    }
    assert_eq!(
        new_sessions(temp.path()),
        1,
        "catalog refreshes retain one probe session"
    );
    let chat = harness
        .open(spec(OpenMode::Start, folder.clone()))
        .await
        .unwrap();
    harness
        .catalog(CatalogScope {
            folder: Some(folder.clone()),
            session: None,
        })
        .await
        .unwrap();
    harness
        .catalog(CatalogScope {
            folder: Some(folder.clone()),
            session: Some(chat.key().session.clone()),
        })
        .await
        .unwrap();
    assert_eq!(
        new_sessions(temp.path()),
        2,
        "live catalog reads use the chat's metadata"
    );
    let slow_folder = folder.join("slow");
    std::fs::create_dir(&slow_folder).unwrap();
    let slow = harness.catalog(CatalogScope {
        folder: Some(slow_folder),
        session: None,
    });
    let concurrent = async {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !folder.join("waiting").exists() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let opened = tokio::time::timeout(
            Duration::from_secs(3),
            harness.open(spec(OpenMode::Start, folder.clone())),
        )
        .await;
        // Unblock the probe even on failure so the assertion reports a lock
        // regression without leaving a fixture process hung.
        std::fs::write(folder.join("continue"), "").unwrap();
        opened
            .expect("a catalog request must not hold the chat-open lock")
            .unwrap()
    };
    let (catalog, opened) = tokio::join!(slow, concurrent);
    catalog.unwrap();
    assert_ne!(opened.key().session, chat.key().session);
    harness.shutdown().await.unwrap();
}

#[tokio::test]
async fn alternating_catalog_folders_resume_only_their_probe_sessions() {
    let temp = tempfile::tempdir().unwrap();
    let harness = IsolatedAcpHarness::connect(lifecycle_fixture(temp.path()), "test", None)
        .await
        .unwrap();
    let a = temp.path().join("a");
    let b = temp.path().join("b");
    std::fs::create_dir(&a).unwrap();
    std::fs::create_dir(&b).unwrap();
    for folder in [&a, &b, &a] {
        harness
            .catalog(CatalogScope {
                folder: Some(folder.clone()),
                session: None,
            })
            .await
            .unwrap();
    }
    assert_eq!(
        new_sessions(temp.path()),
        2,
        "returning to a folder resumes its tool-free probe session"
    );
    let requests = std::fs::read_to_string(temp.path().join("requests")).unwrap();
    assert_eq!(
        requests
            .lines()
            .filter(|line| line.ends_with(" session/resume"))
            .count(),
        1
    );
    harness.shutdown().await.unwrap();
}

#[tokio::test]
async fn crashed_idle_process_reports_offline_and_remains_releasable() {
    let temp = tempfile::tempdir().unwrap();
    let harness = IsolatedAcpHarness::connect(lifecycle_fixture(temp.path()), "test", None)
        .await
        .unwrap();
    let session = harness
        .open(spec(OpenMode::Start, temp.path().to_path_buf()))
        .await
        .unwrap();
    let mut events = session.events();
    assert_eq!(reply(session.as_ref(), "exit-after-turn").await, "ready");
    exited(&mut events).await;
    assert_eq!(
        session.release().await.unwrap().outcome,
        ReleaseOutcome::NativeReleased
    );
    assert_eq!(
        session.release().await.unwrap().outcome,
        ReleaseOutcome::NativeReleased
    );
    let resumed = harness
        .open(spec(
            OpenMode::Resume {
                session: session.key().session.clone(),
            },
            temp.path().to_path_buf(),
        ))
        .await
        .unwrap();
    assert_eq!(reply(resumed.as_ref(), "resumed").await, "ready");
    drop(session);
    harness.shutdown().await.unwrap();
}

/// Starts a turn whose cancel the agent ignores, and waits until it replies.
async fn ignoring_cancel(session: &dyn Session) -> EventStream {
    let mut events = session.events();
    session
        .send(Input {
            id: InputId::new("ignored-cancel").unwrap(),
            content: InputContent::text("ignore-cancel"),
            delivery: Delivery::Turn,
            origin: Origin::Owner { user: UserId(1) },
        })
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !matches!(events.next().await.unwrap().event, Event::Item(_)) {}
    })
    .await
    .unwrap();
    events
}

/// The turn reads as stopped and the session as let go, never as a crash.
async fn stopped_on_purpose(session: Arc<dyn Session>, mut events: EventStream) {
    // The events end with the session, once its exit has been handled.
    drop(session);
    let (mut outcomes, mut states) = (Vec::new(), Vec::new());
    tokio::time::timeout(Duration::from_secs(20), async {
        while let Some(envelope) = events.next().await {
            match envelope.event {
                Event::Turn {
                    phase: TurnPhase::Completed { outcome, error, .. },
                    ..
                } => outcomes.push((outcome, error)),
                Event::State { state } => states.push(state),
                _ => {}
            }
        }
    })
    .await
    .expect("the events must end with the session");
    assert_eq!(outcomes, [(TurnOutcome::Interrupted, None)]);
    assert_eq!(states.last(), Some(&RunState::Released), "{states:?}");
    assert!(!states.contains(&RunState::Offline), "{states:?}");
}

#[tokio::test]
async fn stop_closes_an_agent_that_ignores_the_cancel_and_lets_the_session_go() {
    let temp = tempfile::tempdir().unwrap();
    let harness = IsolatedAcpHarness::connect(lifecycle_fixture(temp.path()), "test", None)
        .await
        .unwrap();
    let session = harness
        .open(spec(OpenMode::Start, temp.path().to_path_buf()))
        .await
        .unwrap();
    let events = ignoring_cancel(session.as_ref()).await;
    session
        .control(Op::Interrupt {
            cancel_queued: false,
        })
        .await
        .expect("the turn was stopped");
    let resumed = harness
        .open(spec(
            OpenMode::Resume {
                session: session.key().session.clone(),
            },
            temp.path().to_path_buf(),
        ))
        .await
        .expect("the next message opens the session again");
    assert_eq!(reply(resumed.as_ref(), "resumed").await, "ready");
    stopped_on_purpose(session, events).await;
    harness.shutdown().await.unwrap();
}

#[tokio::test]
async fn release_still_reaps_process_when_cancel_is_not_acknowledged() {
    let temp = tempfile::tempdir().unwrap();
    let harness = IsolatedAcpHarness::connect(lifecycle_fixture(temp.path()), "test", None)
        .await
        .unwrap();
    let session = harness
        .open(spec(OpenMode::Start, temp.path().to_path_buf()))
        .await
        .unwrap();
    let events = ignoring_cancel(session.as_ref()).await;
    let result = tokio::time::timeout(Duration::from_secs(20), session.release())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result.outcome, ReleaseOutcome::NativeReleased);
    stopped_on_purpose(session, events).await;
    harness.shutdown().await.unwrap();
}

/// An agent that starts on its own model and level, and reopens a session on
/// the level it was left on. It answers with what it runs on.
async fn models_fixture(dir: &std::path::Path) -> (IsolatedAcpHarness, PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    let script = dir.join("models-fixture");
    std::fs::write(&script, r#"#!/usr/bin/env python3
import json, sys, os
session = 'ses_' + str(os.getpid())
now = {'model':'own', 'level':'low'}
def select(id, category, values):
    return {'id':id, 'name':id, 'category':category, 'type':'select', 'currentValue':now[id],
        'options':[{'value':v,'name':v} for v in values]}
def options():
    return [select('model', 'model', ['own', 'other']), select('level', 'thought_level', ['low', 'high'])]
for line in sys.stdin:
    r = json.loads(line)
    method, p = r.get('method'), r.get('params', {})
    if 'id' not in r: continue
    if method == 'initialize':
        value = {'protocolVersion':1, 'agentInfo':{'name':'opencode','version':'2.0.32'}, 'agentCapabilities':{'sessionCapabilities':{'resume':{}}}, 'authMethods':[]}
    elif method in ['session/new', 'session/resume']:
        if method == 'session/resume': now['level'] = 'high'
        session = p.get('sessionId', session)
        value = {'sessionId':session, 'configOptions':options()}
    elif method == 'session/set_config_option':
        now[p['configId']] = p['value']
        value = {'configOptions':options()}
    elif method == 'session/prompt':
        text = now['model'] + ' ' + now['level']
        print(json.dumps({'jsonrpc':'2.0','method':'session/update','params':{'sessionId':session,'update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':text}}}}), flush=True)
        value = {'stopReason':'end_turn'}
    else: value = {}
    print(json.dumps({'jsonrpc':'2.0','id':r['id'],'result':value}), flush=True)
"#).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    let harness = IsolatedAcpHarness::connect(AcpLaunchDescriptor::opencode(script), "test", None)
        .await
        .unwrap();
    (harness, dir.canonicalize().unwrap())
}

async fn own_model(harness: &IsolatedAcpHarness, folder: PathBuf) -> String {
    let scope = CatalogScope {
        folder: Some(folder),
        session: None,
    };
    let models = harness.catalog(scope).await.unwrap().models;
    let own = models.into_iter().find(|model| model.is_default);
    own.unwrap().value
}

#[tokio::test]
async fn a_model_picked_in_a_chat_is_not_the_agents_default() {
    let temp = tempfile::tempdir().unwrap();
    let (harness, folder) = models_fixture(temp.path()).await;
    let mut picked = spec(OpenMode::Start, folder.clone());
    picked.settings.model = Some("other".into());
    let chat = harness.open(picked).await.unwrap();
    assert_eq!(reply(chat.as_ref(), "hello").await, "other low");
    assert_eq!(own_model(&harness, folder).await, "own");
    harness.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_new_session_is_on_the_agents_own_model_and_level() {
    let temp = tempfile::tempdir().unwrap();
    let (harness, folder) = models_fixture(temp.path()).await;
    assert_eq!(own_model(&harness, folder.clone()).await, "own");
    let chat = harness.open(spec(OpenMode::Start, folder)).await.unwrap();
    assert_eq!(reply(chat.as_ref(), "hello").await, "own low");
    harness.shutdown().await.unwrap();
}

#[tokio::test]
async fn a_reopened_session_without_a_level_is_on_the_agents_own() {
    let temp = tempfile::tempdir().unwrap();
    let (harness, folder) = models_fixture(temp.path()).await;
    own_model(&harness, folder.clone()).await;
    let session = ProviderSessionId::new("ses_left").unwrap();
    let mut reopened = spec(OpenMode::Resume { session }, folder);
    reopened.settings.model = Some("other".into());
    let chat = harness.open(reopened).await.unwrap();
    assert_eq!(reply(chat.as_ref(), "hello").await, "other low");
    harness.shutdown().await.unwrap();
}

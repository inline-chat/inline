//! Real Codex against a localhost model server, through the driver bots use.
//! Codex itself, not a protocol mock, owns context injection and compaction.
//! Harness compatibility CI runs these on each Codex version.

use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use futures_util::StreamExt;
use inline_agent_bridge::harness::{
    Delivery, Event, EventStream, ExecutableSource, HarnessDriver, Input, InputContent, InputId,
    ItemBody, ItemUpdate, MessageRole, Op, OpenMode, OpenSpec, Origin, TurnPhase, UserId,
};
use inline_agent_bridge::{TurnContext, TurnOutcome};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use super::{CodexHarness, CodexHarnessConfig};
use crate::{CodexLaunchConfig, should_scrub_codex_environment_name};

const DELIVERY_MARKER: &str = "INLINE_NATIVE_DELIVERY_MARKER";
const QUOTED_MARKER: &str = "INLINE_NATIVE_QUOTED_MARKER";
const WORKSPACE_MARKER: &str = "INLINE_NATIVE_WORKSPACE_MARKER";
const EXISTING_DEVELOPER_MARKER: &str = "INLINE_NATIVE_EXISTING_DEVELOPER_MARKER";

type Requests = Arc<StdMutex<Vec<Value>>>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum CompactionMode {
    BetweenInputs,
    BeforeNextInput,
    WithinTurn,
}

async fn serve_response(stream: TcpStream, requests: Requests, mode: CompactionMode) {
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    if reader.read_line(&mut line).await.unwrap() == 0 {
        // Native clients may warm a connection and close it without a request.
        return;
    }
    let request_line = line.clone();
    let compact = request_line
        .split_whitespace()
        .nth(1)
        .unwrap()
        .ends_with("/compact");
    let mut length = 0;
    loop {
        line.clear();
        assert!(reader.read_line(&mut line).await.unwrap() > 0);
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse::<usize>().unwrap();
        }
    }
    // Codex can discover optional provider metadata before its first response.
    if request_line.starts_with("GET ") {
        reader
            .get_mut()
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .await
            .unwrap();
        return;
    }
    assert!(
        length > 0 && length < 2 * 1024 * 1024,
        "{request_line:?}, length={length}"
    );
    let mut body = vec![0; length];
    reader.read_exact(&mut body).await.unwrap();
    let body: Value = serde_json::from_slice(&body).unwrap();
    let number = {
        let mut requests = requests.lock().unwrap();
        requests.push(body);
        requests.len()
    };
    let (content_type, payload) = if compact {
        (
            "application/json",
            json!({"output": [{
                "type": "message", "role": "user",
                "content": [{"type": "input_text", "text": "COMPACTION_SUMMARY"}]
            }]})
            .to_string(),
        )
    } else {
        let id = format!("fixture-{number}");
        let output = if mode == CompactionMode::WithinTurn && number == 1 {
            // An unknown synthetic tool requires a continuation without running
            // a real tool. Reported usage triggers native mid-turn compaction.
            json!({"id": "synthetic-tool", "type": "function_call", "call_id": "synthetic-call",
                "name": "inline_fixture_unknown_noop", "arguments": "{}"})
        } else {
            json!({"id": format!("message-{number}"), "type": "message", "role": "assistant",
                "content": [{"type": "output_text", "text": "COMPACTION_SUMMARY"}]})
        };
        let input_tokens = if mode != CompactionMode::BetweenInputs && number == 1 {
            100_000
        } else {
            10
        };
        let events = [
            json!({"type": "response.created", "response": {"id": id}}),
            json!({"type": "response.output_item.done", "output_index": 0, "item": output}),
            json!({"type": "response.completed", "response": {"id": id,
                "usage": {"input_tokens": input_tokens, "output_tokens": 1, "total_tokens": input_tokens + 1}
            }}),
        ];
        (
            "text/event-stream",
            events
                .into_iter()
                .map(|event| format!("data: {event}\n\n"))
                .collect::<String>(),
        )
    };
    reader.get_mut().write_all(format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    ).as_bytes()).await.unwrap();
}

fn model_texts(request: &Value) -> Vec<(&str, &str)> {
    request["input"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|item| {
            let role = item["role"].as_str().unwrap_or("");
            item["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(move |part| part["text"].as_str().map(|text| (role, text)))
        })
        .collect()
}

fn has_untrusted_conversation(request: &Value, quoted: &str) -> bool {
    // Codex's legacy native context uses an external user fragment. Newer
    // runtimes use a named agent tool output, with no model-issued call ID, and
    // drop the dot from the name.
    // Both are source data, separate from developer guidance and visible input.
    model_texts(request).into_iter().any(|(role, text)| {
        role == "user"
            && text.starts_with("<external_inline.conversation>")
            && text.ends_with("</external_inline.conversation>")
            && text.contains(quoted)
    }) || request["input"].as_array().unwrap().iter().any(|item| {
        item["type"] == "function_call_output"
            && item["namespace"] == "agent"
            && item["name"] == "inlineconversation"
            && item.get("call_id").is_none_or(Value::is_null)
            && item["output"]
                .as_str()
                .is_some_and(|text| text.contains(quoted))
    })
}

#[test]
fn quoted_context_requires_a_native_untrusted_representation() {
    let legacy = json!({"input": [{"role":"user", "content":[{"type":"input_text",
        "text":format!("<external_inline.conversation>{QUOTED_MARKER}</external_inline.conversation>")}]}]});
    assert!(has_untrusted_conversation(&legacy, QUOTED_MARKER));
    let current = json!({"input":[{"type":"function_call_output", "namespace":"agent",
        "name":"inlineconversation", "output":QUOTED_MARKER}]});
    assert!(has_untrusted_conversation(&current, QUOTED_MARKER));
    for mut invalid in [legacy.clone(), current.clone()] {
        if invalid["input"][0]["role"] == "user" {
            invalid["input"][0]["role"] = json!("developer");
        } else if invalid["input"][0]["call_id"].is_null() {
            invalid["input"][0]["call_id"] = json!("unrelated-model-tool-call");
        }
        assert!(!has_untrusted_conversation(&invalid, QUOTED_MARKER));
    }
    for field in ["name", "namespace"] {
        let mut invalid = current.clone();
        invalid["input"][0][field] = json!("unrelated-context");
        assert!(!has_untrusted_conversation(&invalid, QUOTED_MARKER));
    }
    assert!(!has_untrusted_conversation(
        &json!({"input":[{"role":"user", "content":[{"text":QUOTED_MARKER}]}]}),
        QUOTED_MARKER
    ));
}

/// What Codex showed the session, for the checks after the turns.
#[derive(Default)]
struct Seen {
    user_texts: Vec<String>,
    compactions: usize,
}

/// Reads the stream until a turn ends.
async fn finish(events: &mut EventStream, seen: &mut Seen, requests: &Requests) {
    let ended = tokio::time::timeout(Duration::from_secs(25), async {
        while let Some(envelope) = events.next().await {
            match envelope.event {
                Event::Item(item) => match item.update {
                    ItemUpdate::Completed {
                        body:
                            ItemBody::Message {
                                role: MessageRole::User,
                                text,
                                ..
                            },
                        ..
                    } => seen.user_texts.push(text),
                    ItemUpdate::Completed {
                        body: ItemBody::Usage { label },
                        ..
                    } if label == "Context compacted" => seen.compactions += 1,
                    _ => {}
                },
                Event::Turn {
                    phase: TurnPhase::Completed { outcome, error, .. },
                    ..
                } => {
                    assert_eq!(outcome, TurnOutcome::Completed, "{error:?}");
                    return;
                }
                _ => {}
            }
        }
        panic!("the session stream ended before the turn did");
    })
    .await;
    assert!(
        ended.is_ok(),
        "the turn did not end; provider requests: {}",
        requests.lock().unwrap().len()
    );
}

#[tokio::test]
#[ignore = "set INLINE_CODEX_CONTEXT_EXECUTABLE; runs real Codex against a localhost-only provider"]
async fn context_survives_compaction_without_polluting_visible_input() {
    qualify_context(CompactionMode::BetweenInputs).await;
}

#[tokio::test]
#[ignore = "set INLINE_CODEX_CONTEXT_EXECUTABLE; runs real Codex against a localhost-only provider"]
async fn context_survives_pre_turn_automatic_compaction() {
    qualify_context(CompactionMode::BeforeNextInput).await;
}

#[tokio::test]
#[ignore = "set INLINE_CODEX_CONTEXT_EXECUTABLE; runs real Codex against a localhost-only provider"]
async fn delivery_guidance_survives_mid_turn_automatic_compaction() {
    qualify_context(CompactionMode::WithinTurn).await;
}

/// Codex with a home of its own: no account, no user settings, and nothing
/// but the local model server to reach.
fn isolated_codex(dir: &std::path::Path, provider: std::net::SocketAddr) -> CodexHarness {
    let executable = std::env::var("INLINE_CODEX_CONTEXT_EXECUTABLE")
        .expect("explicit runtime under qualification");
    let home = dir.join("codex-home");
    std::fs::create_dir(&home).unwrap();
    std::fs::write(
        home.join("config.toml"),
        format!(
            r#"model = "gpt-5"
model_provider = "inline_context_fixture"
developer_instructions = "{EXISTING_DEVELOPER_MARKER}"
model_auto_compact_token_limit = 50000

[model_providers.inline_context_fixture]
name = "Inline context fixture"
base_url = "http://{provider}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false

[analytics]
enabled = false

[feedback]
enabled = false
"#
        ),
    )
    .unwrap();
    let mut unset = String::new();
    for (name, _) in std::env::vars_os() {
        let Some(name) = name.to_str() else { continue };
        if should_scrub_codex_environment_name(name.as_ref())
            || name.starts_with("CODEX_")
            || name.starts_with("OPENAI_")
        {
            unset.push_str(&format!(" -u {name}"));
        }
    }
    let wrapper = dir.join("codex");
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\nexec env{unset} CODEX_HOME='{}' '{executable}' \"$@\"\n",
            home.display()
        ),
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    CodexHarness::new(CodexHarnessConfig {
        launch: CodexLaunchConfig {
            executable: wrapper,
            ..CodexLaunchConfig::default()
        },
        source: ExecutableSource::Path,
        pinned_sha256: None,
        bridge_version: "inline-context-qualification".to_owned(),
        cache_root: dir.join("cache"),
    })
}

async fn qualify_context(mode: CompactionMode) {
    let runtime = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    std::fs::write(
        workspace.path().join("AGENTS.md"),
        format!("Keep {WORKSPACE_MARKER} as project guidance.\n"),
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let requests = Requests::default();
    let address = listener.local_addr().unwrap();
    let captures = requests.clone();
    let server = tokio::spawn(async move {
        let mut connections = tokio::task::JoinSet::new();
        loop {
            tokio::select! {
                accepted = listener.accept() => {
                    let (stream, _) = accepted.unwrap();
                    connections.spawn(serve_response(stream, captures.clone(), mode));
                }
                Some(result) = connections.join_next() => { result.unwrap(); }
            }
        }
    });

    let harness = isolated_codex(runtime.path(), address);
    let session = harness
        .open(OpenSpec {
            mode: OpenMode::Start,
            folder: workspace.path().to_owned(),
            settings: Default::default(),
            instructions: Some(DELIVERY_MARKER.to_owned()),
            title: None,
            after: None,
            output_mode: Default::default(),
        })
        .await
        .unwrap_or_else(|error| panic!("open: {error}"));
    let mut events = session.events();
    let mut seen = Seen::default();
    // Each input quotes messages of its own, as in a real chat. Older Codex
    // (0.146) leaves out a context value it was already given.
    let quoted = |id: &str| format!("{QUOTED_MARKER} for {id}");
    let input = |id: &str| Input {
        id: InputId::new(id).unwrap(),
        content: InputContent {
            context: Some(TurnContext {
                instructions: String::new(),
                conversation: quoted(id),
            }),
            ..InputContent::text("clean user request")
        },
        origin: Origin::Owner { user: UserId(1) },
        delivery: Delivery::Turn,
    };
    session
        .send(input("input-1"))
        .await
        .unwrap_or_else(|error| panic!("send: {error:?}"));
    finish(&mut events, &mut seen, &requests).await;
    if mode == CompactionMode::BetweenInputs {
        session
            .control(Op::Compact)
            .await
            .unwrap_or_else(|error| panic!("compact: {error:?}"));
        finish(&mut events, &mut seen, &requests).await;
    }
    if mode != CompactionMode::WithinTurn {
        session
            .send(input("input-2"))
            .await
            .unwrap_or_else(|error| panic!("send: {error:?}"));
        finish(&mut events, &mut seen, &requests).await;
    }
    session
        .release()
        .await
        .unwrap_or_else(|error| panic!("release: {error:?}"));
    server.abort();

    let requests = requests.lock().unwrap();
    assert!(
        requests.len() >= 3,
        "actual provider compaction request missing"
    );
    for (index, request) in [requests.first().unwrap(), requests.last().unwrap()]
        .into_iter()
        .enumerate()
    {
        let texts = model_texts(request);
        assert!(
            texts
                .iter()
                .any(|(role, text)| *role == "developer" && text.contains(DELIVERY_MARKER)),
            "Inline's guide missing in provider request {index}"
        );
        assert!(
            texts.iter().any(
                |(role, text)| *role == "developer" && text.contains(EXISTING_DEVELOPER_MARKER)
            ),
            "the person's own developer instructions replaced in provider request {index}"
        );
        // Quoted history is summarized during mid-turn compaction; the stable
        // delivery guide must remain exact in the reconstructed instructions.
        if mode != CompactionMode::WithinTurn || index == 0 {
            assert!(
                has_untrusted_conversation(request, &quoted(["input-1", "input-2"][index])),
                "quoted context missing in provider request {index}: {:?}",
                request["input"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|item| item.to_string().contains(QUOTED_MARKER))
                    .collect::<Vec<_>>()
            );
        }
        assert!(
            !texts
                .iter()
                .any(|(role, text)| matches!(*role, "developer" | "system")
                    && text.contains(QUOTED_MARKER)),
            "quoted conversation promoted to trusted instructions in provider request {index}"
        );
        assert!(
            texts
                .iter()
                .any(|(_, text)| text.contains(WORKSPACE_MARKER)),
            "project instructions replaced"
        );
        assert!(
            texts
                .iter()
                .any(|(role, text)| *role == "user" && *text == "clean user request")
        );
    }
    let inputs = if mode == CompactionMode::WithinTurn {
        1
    } else {
        2
    };
    assert_eq!(seen.user_texts, vec!["clean user request"; inputs]);
    assert_eq!(seen.compactions, 1, "native compaction did not execute");
}

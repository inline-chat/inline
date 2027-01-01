//! End-to-end check of the v2 runtime: a real Inline realtime server, a real
//! `codex app-server`, and a local fake model, with no model usage or
//! account. The server side (`server/src/__tests__/e2e/bridgeV2.e2e.test.ts`)
//! creates the users and the DM, starts realtime, and runs this test with:
//!
//! - `INLINE_V2_E2E_REALTIME_URL`, `INLINE_V2_E2E_API_URL`
//! - `INLINE_V2_E2E_BOT_TOKEN`, `INLINE_V2_E2E_OWNER_TOKEN`
//! - `INLINE_V2_E2E_BOT_USER_ID`, `INLINE_V2_E2E_OWNER_USER_ID`
//! - `INLINE_V2_E2E_DM_CHAT_ID`
//!
//! Codex runs with a temporary `CODEX_HOME`, so the machine's own Codex
//! sessions and settings are never touched.

use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use inline_agent_bridge::harness::{ExecutableSource, HarnessDriver};
use inline_client::{
    AddChatParticipantRequest, AuthCredential, AuthToken, ChatCreateParticipant, ClientIdentity,
    ConnectRequest, CreateThreadRequest, HistoryRequest, InlineClient, InlineId, MessageContent,
    PeerRef, SdkBackend, SendTextRequest, SqliteStore,
};
use inline_protocol::proto;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};

use super::folders::FolderSource;
use super::render::Vocabulary;
use super::runtime::{Runtime, V2Config};
use super::tools::{Tools, ToolsConfig};
use super::work::{LookupError, OwnerCalls};

// The Claude driver's fake Messages API: replies follow `@text` and `@tool`
// directives in the user's message.
#[allow(dead_code)]
#[path = "../../../../crates/agent-driver-claude/tests/support/fake_messages.rs"]
mod fake_messages;

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} is required"))
}

/// A thread with no pick of its own runs in the agent's saved permission
/// default, else Full access, where nothing asks. These tests cover the
/// approval cards, so the person's saved pick is the harness's ask-first mode.
fn save_permission_default(dir: &std::path::Path, mode: &str) {
    super::ledger::Ledger::open(&dir.join("ledger.sqlite"))
        .and_then(|ledger| ledger.save_default_value(super::settings::DEFAULT_PERMISSION_KEY, mode))
        .expect("saving the permission default");
}

/// Scripted model turns: each request gets the next output item.
#[derive(Clone)]
struct FakeModel {
    outputs: Arc<StdMutex<Vec<Value>>>,
    requests: Arc<StdMutex<Vec<Value>>>,
}

impl FakeModel {
    async fn start(outputs: Vec<Value>) -> (Self, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let model = Self {
            outputs: Arc::new(StdMutex::new(outputs)),
            requests: Arc::new(StdMutex::new(Vec::new())),
        };
        let serving = model.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let model = serving.clone();
                tokio::spawn(async move { model.serve(stream).await });
            }
        });
        (model, format!("http://{address}/v1"))
    }

    /// Adds outputs for steps after the scripted ones have been used.
    fn script(&self, outputs: Vec<Value>) {
        self.outputs.lock().unwrap().extend(outputs);
    }

    async fn serve(&self, stream: TcpStream) {
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
            return;
        }
        let request_line = line.clone();
        let mut length = 0;
        loop {
            line.clear();
            if reader.read_line(&mut line).await.unwrap_or(0) == 0 || line == "\r\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':')
                && name.eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse::<usize>().unwrap_or(0);
            }
        }
        if request_line.starts_with("GET ") || length == 0 {
            let _ = reader
                .get_mut()
                .write_all(
                    b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await;
            return;
        }
        let mut body = vec![0; length];
        if reader.read_exact(&mut body).await.is_err() {
            return;
        }
        let body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        // Codex asks for a prediction of the user's next message after some
        // turns. That side request is not part of the agent's work, so it is
        // answered without using a scripted output or counting as a request.
        if is_next_message_prediction(&body) {
            let output = json!({"type": "message", "role": "assistant",
                "content": [{"type": "output_text", "text": "E2E_PREDICTION"}]});
            write_response(
                &mut reader,
                &format!("prediction-{}", uuid::Uuid::new_v4()),
                output,
            )
            .await;
            return;
        }
        let number = {
            let mut requests = self.requests.lock().unwrap();
            requests.push(json!({
                "request": request_line.trim(),
                "model": body.get("model"),
                "reasoning": body.get("reasoning"),
                "last_input": body.get("input").and_then(Value::as_array).and_then(|input| input.last().cloned()),
                // Everything the request carried, for context checks.
                "input_text": body.get("input").map(Value::to_string),
                "ask_tool": std::env::var_os("INLINE_V2_E2E_DUMP_TOOLS").and_then(|_| {
                    body.get("tools")?.as_array()?.iter().find(|tool| tool.get("name") == Some(&json!("request_user_input"))).cloned()
                }),
                "tools": body.get("tools").and_then(Value::as_array).map(|tools| {
                    tools
                        .iter()
                        .map(|tool| tool.get("name").or(tool.get("type")).cloned())
                        .collect::<Vec<_>>()
                }),
            }));
            requests.len()
        };
        let output = {
            let mut outputs = self.outputs.lock().unwrap();
            if outputs.is_empty() {
                json!({"type": "message", "role": "assistant",
                    "content": [{"type": "output_text", "text": "E2E_DONE"}]})
            } else {
                outputs.remove(0)
            }
        };
        let mut output = output;
        // `_delay_ms` holds the reply back, so a turn stays running.
        if let Some(delay) = output
            .as_object_mut()
            .and_then(|output| output.remove("_delay_ms"))
            .and_then(|delay| delay.as_u64())
        {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        // `_status` answers with that HTTP error and `_body` instead.
        if let Some(status) = output.get("_status").and_then(Value::as_u64) {
            let body = output
                .get("_body")
                .cloned()
                .unwrap_or(Value::Null)
                .to_string();
            let _ = reader
                .get_mut()
                .write_all(
                    format!(
                        "HTTP/1.1 {status} Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await;
            return;
        }
        write_response(&mut reader, &number.to_string(), output).await;
    }

    fn request_count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
}

fn is_next_message_prediction(body: &Value) -> bool {
    body.get("input")
        .and_then(Value::as_array)
        .and_then(|input| input.last())
        .and_then(|item| item.get("content"))
        .and_then(Value::as_array)
        .is_some_and(|content| {
            content.iter().any(|part| {
                part.get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| {
                        text.starts_with("Predict the next message the user will send")
                    })
            })
        })
}

/// Streams one output item as a completed Responses API reply.
async fn write_response(reader: &mut BufReader<TcpStream>, suffix: &str, mut output: Value) {
    if output.get("id").is_none() {
        output["id"] = json!(format!("item-{suffix}"));
    }
    let id = format!("response-{suffix}");
    let events = [
        json!({"type": "response.created", "response": {"id": id}}),
        json!({"type": "response.output_item.done", "output_index": 0, "item": output}),
        json!({"type": "response.completed", "response": {"id": id,
                "usage": {"input_tokens": 10, "output_tokens": 1, "total_tokens": 11}}}),
    ];
    let payload: String = events
        .into_iter()
        .map(|event| format!("data: {event}\n\n"))
        .collect();
    let _ = reader
            .get_mut()
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                )
                .as_bytes(),
            )
            .await;
}

struct OwnerClient(InlineClient);

impl OwnerCalls for OwnerClient {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        Box::pin(async move {
            self.0
                .connect_agent_session(input)
                .await
                .map_err(|error| error.to_string())
        })
    }

    fn lookup(
        &self,
        input: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        Box::pin(async move {
            self.0
                .get_agent_session(input)
                .await
                .map_err(|error| LookupError::Passing(error.to_string()))
        })
    }
}

async fn client(dir: &std::path::Path, name: &str, token: &str) -> InlineClient {
    let store = SqliteStore::open(dir.join(format!("{name}.sqlite"))).unwrap();
    let backend = SdkBackend::builder()
        .api_base_url(env("INLINE_V2_E2E_API_URL"))
        .realtime_url(env("INLINE_V2_E2E_REALTIME_URL"))
        .identity(ClientIdentity::new(
            "agent-bridge-e2e",
            env!("CARGO_PKG_VERSION"),
        ))
        .store(store)
        .build()
        .unwrap();
    let client = InlineClient::builder().backend(backend).build().spawn();
    client
        .connect(ConnectRequest::new(AuthCredential::AccessToken {
            token: AuthToken::try_new(token).unwrap(),
        }))
        .await
        .unwrap();
    client
}

/// Bot messages in the DM, oldest first, as text.
async fn bot_texts(owner: &InlineClient, chat_id: i64, bot_user_id: i64) -> Vec<(i64, String)> {
    let page = owner
        .history(HistoryRequest {
            chat_id: InlineId::new(chat_id),
            limit: Some(100),
            before_message_id: None,
            after_message_id: None,
        })
        .await
        .unwrap();
    page.messages
        .into_iter()
        .filter(|message| message.sender_id.get() == bot_user_id)
        .map(|message| {
            let text = match message.content {
                MessageContent::Text { text } => text,
                _ => String::new(),
            };
            (message.message_id.get(), text)
        })
        .collect()
}

/// Waits until the agent's message with `needle` replies to `asked`.
async fn wait_reply(
    owner: &InlineClient,
    chat_id: i64,
    bot_user_id: i64,
    needle: &str,
    asked: i64,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        for (id, text) in bot_texts(owner, chat_id, bot_user_id).await {
            if text.contains(needle) && reply_target(owner, chat_id, id).await == Some(asked) {
                return;
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no answer with {needle} replies to message {asked}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// The message a message replies to.
async fn reply_target(owner: &InlineClient, chat_id: i64, message_id: i64) -> Option<i64> {
    let page = owner
        .history(HistoryRequest {
            chat_id: InlineId::new(chat_id),
            limit: Some(100),
            before_message_id: None,
            after_message_id: None,
        })
        .await
        .unwrap();
    page.messages
        .into_iter()
        .find(|message| message.message_id.get() == message_id)
        .expect("the message")
        .reply_to_message_id
        .map(InlineId::get)
}

/// What the fake model saw, for failure messages.
trait Seen {
    fn seen(&self) -> String;
}

impl Seen for FakeModel {
    fn seen(&self) -> String {
        format!("{:#?}", self.requests.lock().unwrap())
    }
}

impl Seen for fake_messages::FakeMessages {
    fn seen(&self) -> String {
        format!(
            "{:#?}",
            self.served()
                .iter()
                .map(fake_messages::Served::summary)
                .collect::<Vec<_>>()
        )
    }
}

async fn wait_for(
    model: &dyn Seen,
    owner: &InlineClient,
    chat_id: i64,
    bot_user_id: i64,
    what: &str,
    found: impl Fn(&[(i64, String)]) -> bool,
) -> Vec<(i64, String)> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    loop {
        let texts = bot_texts(owner, chat_id, bot_user_id).await;
        if found(&texts) {
            return texts;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for {what}; bot said: {texts:#?}; model saw: {}",
            model.seen()
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// The owner @'s the agent in a thread it isn't in. It starts then, as the
/// composer asks for its settings, and the message that brings it in goes to
/// the session that waits.
async fn mention_starts_it(
    model: &dyn Seen,
    owner: &InlineClient,
    (owner_user_id, bot_user_id): (i64, i64),
    spare: &LatestSpare,
    (text, answer): (&str, &str),
) {
    let spare = spare.lock().unwrap().clone().expect("a run");
    let before = spare.taken.load(std::sync::atomic::Ordering::SeqCst);
    let thread = owner
        .create_thread(CreateThreadRequest {
            title: Some("E2E mention".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![ChatCreateParticipant::from(InlineId::new(owner_user_id))],
        })
        .await
        .unwrap()
        .chat_id;
    // As apps ask that don't say what is being written.
    settings_start_it(owner, thread.get(), bot_user_id, None, &spare).await;
    // Sending is what adds it.
    owner
        .add_chat_participant(AddChatParticipantRequest {
            chat_id: thread,
            user_id: InlineId::new(bot_user_id),
        })
        .await
        .unwrap();
    let mut mention = SendTextRequest::new(
        PeerRef::Chat { chat_id: thread },
        format!("[@Agent](inline://user?id={bot_user_id}) {text}"),
    );
    mention.parse_markdown = true;
    owner.send_text(mention).await.unwrap();
    wait_for(
        model,
        owner,
        thread.get(),
        bot_user_id,
        "the answer to the @",
        |texts| texts.iter().any(|(_, text)| text.contains(answer)),
    )
    .await;
    let taken = spare.taken.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(taken, before + 1, "the message started another session");
}

/// The owner writes the first message of a new thread, for which they picked
/// the agent. It starts then, before the thread is made, and the message goes
/// to the session that waits.
async fn new_thread_starts_it(
    model: &dyn Seen,
    owner: &InlineClient,
    (owner_user_id, dm_chat_id): (i64, i64),
    spare: &LatestSpare,
    context: proto::AgentThreadContext,
    (text, answer): (&str, &str),
) {
    let spare = spare.lock().unwrap().clone().expect("a run");
    let before = spare.taken.load(std::sync::atomic::Ordering::SeqCst);
    let bot_user_id = context.bot_user_id;
    let draft = proto::BotDraft {
        new_thread: Some(context.clone()),
    };
    settings_start_it(owner, dm_chat_id, bot_user_id, Some(draft), &spare).await;
    let participant = |user_id| proto::InputChatParticipant {
        user_id: Some(user_id),
        group_id: None,
    };
    let made = owner
        .invoke_rpc(
            proto::Method::CreateChat,
            proto::rpc_call::Input::CreateChat(proto::CreateChatInput {
                title: Some("E2E new thread".to_owned()),
                participants: vec![participant(owner_user_id), participant(bot_user_id)],
                agent_context: Some(context),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let proto::rpc_result::Result::CreateChat(made) = made else {
        panic!("unexpected result");
    };
    let thread = made.chat.unwrap().id;
    send(owner, thread, text).await;
    wait_for(
        model,
        owner,
        thread,
        bot_user_id,
        "the answer in the new thread",
        |texts| texts.iter().any(|(_, text)| text.contains(answer)),
    )
    .await;
    let taken = spare.taken.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(taken, before + 1, "the message started another session");
}

/// Asks for the agent's settings and waits until that has started it.
async fn settings_start_it(
    owner: &InlineClient,
    chat_id: i64,
    bot_user_id: i64,
    draft: Option<proto::BotDraft>,
    spare: &super::spare::Spare,
) {
    owner
        .invoke_rpc(
            proto::Method::RequestBotChatSettings,
            proto::rpc_call::Input::RequestBotChatSettings(proto::RequestBotChatSettingsInput {
                peer_id: Some(super::api::chat_peer(chat_id)),
                bot_user_id,
                version: 1,
                draft,
            }),
        )
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while !spare.is_ready() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the settings request started nothing"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn send(owner: &InlineClient, chat_id: i64, text: &str) {
    owner
        .send_text(SendTextRequest::new(
            PeerRef::Chat {
                chat_id: InlineId::new(chat_id),
            },
            text,
        ))
        .await
        .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the server side of the bridge v2 end-to-end test"]
async fn codex_round_trip_through_inline() {
    let _ = env_logger::builder()
        .is_test(true)
        .parse_filters(
            "inline::bridge::v2=debug,inline_agent_driver_codex=debug,inline_client=info",
        )
        .try_init();
    let bot_user_id: i64 = env("INLINE_V2_E2E_BOT_USER_ID").parse().unwrap();
    let owner_user_id: i64 = env("INLINE_V2_E2E_OWNER_USER_ID").parse().unwrap();
    let chat_id: i64 = env("INLINE_V2_E2E_DM_CHAT_ID").parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("README.md"), "e2e project\n").unwrap();
    // A second folder, for a thread that picks it (step 10).
    let other_project = std::fs::canonicalize(dir.path())
        .unwrap()
        .join("other-project");
    std::fs::create_dir_all(&other_project).unwrap();

    // Turn 1 answers directly. Turn 2 uses Inline tools. Turn 3 runs a
    // command that needs approval, then answers. In a group thread, the agent
    // then moves its work into a subthread and keeps answering there.
    let inline_tool = |name: &str, arguments: Value| {
        json!({"type": "function_call", "call_id": format!("call-{name}-{}", uuid::Uuid::new_v4()),
            "namespace": "inline", "name": name, "arguments": arguments.to_string()})
    };
    let (model, base_url) = FakeModel::start(vec![
        // Markdown, which must render rather than show its markers.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "**E2E_ANSWER_ONE** done"}]}),
        // After /model, the next turn runs on the chosen model.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_NEW_MODEL"}]}),
        inline_tool("send_message", json!({"text": "E2E_TOOL_SENT"})),
        inline_tool("get_current_context", json!({})),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_TOOLS_DONE"}]}),
        // A question the owner answers through the card's form.
        json!({"type": "function_call", "call_id": "call-ask", "name": "request_user_input",
            "arguments": json!({"questions": [{"id": "color", "header": "Color",
                "question": "Which color fits?", "options": [
                    {"label": "Red", "description": "Warm"},
                    {"label": "Blue", "description": "Cool"}]}]}).to_string()}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_ASKED"}]}),
        // A slow reply, so a message sent meanwhile steers the running turn.
        json!({"_delay_ms": 3000, "type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_BEFORE_STEER"}]}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_AFTER_STEER"}]}),
        // A slow reply that /stop interrupts; it must never be posted.
        json!({"_delay_ms": 6000, "type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_NEVER_POSTED"}]}),
        // `/new` starts a fresh session in a new thread under the DM message.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_NEW_THREAD"}]}),
        // The message after /pause, which Inline no longer has.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_CARRIED_ON"}]}),
        // Escalation makes Codex ask for approval before running it.
        json!({"type": "function_call", "call_id": "call-1", "name": "exec_command",
            "arguments": json!({"cmd": "echo E2E_RAN > ran.txt",
                "sandbox_permissions": "require_escalated",
                "justification": "Write the e2e marker",
                "workdir": folder.display().to_string()}).to_string()}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_ANSWER_TWO"}]}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_AFTER_RESTART"}]}),
        inline_tool(
            "start_subthread",
            json!({"title": "E2E sub", "summary": "Moved for the long part"}),
        ),
        inline_tool("send_message", json!({"text": "E2E_IN_SUBTHREAD"})),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_SUB_DONE"}]}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_SUB_REPLY"}]}),
        // A second group thread: a mention, then (mentions-only) a plain
        // message the agent observes, then a mention that sees it.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_G2_ONE"}]}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_G2_TWO"}]}),
        // A plain reply to the agent's answer addresses it.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_G2_REPLY"}]}),
        // Friendly mode: a tool call shows no progress; the answer does.
        inline_tool("get_current_context", json!({})),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_FRIENDLY_DONE"}]}),
        // A teammate with access: an answer, then a command only the owner
        // may approve.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_TEAMMATE_OK"}]}),
        json!({"type": "function_call", "call_id": "call-team", "name": "exec_command",
            "arguments": json!({"cmd": "echo TEAM > team.txt",
                "sandbox_permissions": "require_escalated",
                "justification": "Write the teammate marker",
                "workdir": folder.display().to_string()}).to_string()}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_TEAMMATE_RAN"}]}),
        // A thread its owner bound to the agent: plain messages address it.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_BOUND"}]}),
        // An @ in a thread it isn't in.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_MENTIONED"}]}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_NEW_BOX"}]}),
        // Out of usage, then back once it reset.
        json!({"_status": 429, "_body": {"error": {"type": "usage_limit_reached",
            "message": "You've hit your usage limit.", "plan_type": "pro",
            "resets_in_seconds": 3600}}}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_AFTER_LIMIT"}]}),
    ])
    .await;
    let codex_home = dir.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    std::fs::write(
        codex_home.join("config.toml"),
        format!(
            "model_provider = \"inline_e2e\"\nmodel = \"gpt-5\"\napproval_policy = \"on-request\"\n\
             sandbox_mode = \"read-only\"\nthread_unload_delay_secs = 1\n\n[model_providers.inline_e2e]\nname = \"Inline E2E\"\n\
             base_url = \"{base_url}\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n\
             supports_websockets = false\n\n[analytics]\nenabled = false\n\n[feedback]\nenabled = false\n"
        ),
    )
    .unwrap();
    // SAFETY: set before any thread reads the environment for Codex.
    unsafe { isolate_codex(&codex_home) };

    let owner = client(dir.path(), "owner", &env("INLINE_V2_E2E_OWNER_TOKEN")).await;
    let bridge = CodexBridge {
        dir: dir.path().to_owned(),
        folder: folder.clone(),
        owner: owner.clone(),
        owner_user_id,
        bot_user_id,
        dm_chat_id: chat_id,
        spare: LatestSpare::default(),
    };
    let (stop, running, bot) = bridge.start().await;

    // 1. A DM message runs a turn and the answer arrives.
    send(&owner, chat_id, "Say the first answer").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the first answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_ANSWER_ONE"))
        },
    )
    .await;
    assert!(model.request_count() >= 1);
    // The answer went out as Markdown: Inline parsed the bold.
    let answer = owner
        .history(HistoryRequest {
            chat_id: InlineId::new(chat_id),
            limit: Some(20),
            before_message_id: None,
            after_message_id: None,
        })
        .await
        .unwrap()
        .messages
        .into_iter()
        .find(|message| {
            matches!(&message.content, MessageContent::Text { text } if text.contains("E2E_ANSWER_ONE"))
        })
        .expect("the first answer");
    assert!(
        matches!(&answer.content, MessageContent::Text { text } if !text.contains("**")),
        "the answer shows its Markdown markers"
    );
    assert!(
        answer
            .metadata
            .entities
            .iter()
            .any(|entity| entity.kind.contains("BOLD")),
        "the answer has no bold entity: {:?}",
        answer.metadata.entities
    );

    // The work is recorded on the server, connected by the owner.
    let work = owner
        .get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(chat_id)),
            bot_user_id,
            ..Default::default()
        })
        .await
        .unwrap();
    let connection = work.connection.expect("the work is connected");
    assert!(!connection.session_ref.is_empty());
    let agent_session_id = connection
        .agent_session
        .as_ref()
        .map(|session| session.id)
        .unwrap();

    // 1b. Commands and settings: /status and an unknown command answer in
    // text; the settings document comes from the harness's catalog, and a
    // model chosen there runs the next turn.
    send(&owner, chat_id, "/status").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the status",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.starts_with("Codex on e2e"))
        },
    )
    .await;
    send(&owner, chat_id, "/frobnicate now").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the unavailable command",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.starts_with("/frobnicate isn't available"))
        },
    )
    .await;
    let settings = owner
        .invoke_rpc(
            proto::Method::RequestBotChatSettings,
            proto::rpc_call::Input::RequestBotChatSettings(proto::RequestBotChatSettingsInput {
                peer_id: Some(super::api::chat_peer(chat_id)),
                bot_user_id,
                version: 1,
                draft: None,
            }),
        )
        .await
        .unwrap();
    let proto::rpc_result::Result::RequestBotChatSettings(settings) = settings else {
        panic!("unexpected result");
    };
    let document = match settings.response.and_then(|response| response.result) {
        Some(proto::bot_chat_settings_response::Result::Document(document)) => document,
        other => panic!("no settings document: {other:?}"),
    };
    let model_item = document
        .sections
        .iter()
        .flat_map(|section| &section.items)
        .find(|item| item.id == "agent.model")
        .expect("the document offers a model");
    let Some(proto::bot_chat_settings_item::Control::Select(select)) = &model_item.control else {
        panic!("the model is a select");
    };
    let chosen = select
        .options
        .iter()
        .map(|option| option.value.clone())
        .find(|value| value != "__inline_provider_default__" && value != "gpt-5")
        .expect("the catalog offers another model");
    let invoked = owner
        .invoke_rpc(
            proto::Method::InvokeBotChatSettingsItem,
            proto::rpc_call::Input::InvokeBotChatSettingsItem(
                proto::InvokeBotChatSettingsItemInput {
                    peer_id: Some(super::api::chat_peer(chat_id)),
                    bot_user_id,
                    version: 1,
                    item_id: "agent.model".to_owned(),
                    value: Some(proto::BotChatSettingsValue {
                        value: Some(proto::bot_chat_settings_value::Value::StringValue(
                            chosen.clone(),
                        )),
                    }),
                    document_revision: document.revision.clone(),
                },
            ),
        )
        .await
        .unwrap();
    let proto::rpc_result::Result::InvokeBotChatSettingsItem(invoked) = invoked else {
        panic!("unexpected result");
    };
    let updated = match invoked.response.and_then(|response| response.result) {
        Some(proto::bot_chat_settings_response::Result::Document(document)) => document,
        other => panic!("the change was refused: {other:?}"),
    };
    assert!(
        updated
            .sections
            .iter()
            .flat_map(|section| &section.items)
            .any(|item| item.id == "agent.model"
                && matches!(&item.control, Some(proto::bot_chat_settings_item::Control::Select(select)) if select.value == chosen)),
        "the document shows the chosen model"
    );
    // A reasoning level for the bound thread below.
    let bound_effort = updated
        .sections
        .iter()
        .flat_map(|section| &section.items)
        .find(|item| item.id == "agent.reasoning")
        .and_then(|item| match &item.control {
            Some(proto::bot_chat_settings_item::Control::Select(select)) => select
                .options
                .iter()
                .map(|option| option.value.clone())
                .find(|value| value != "__inline_provider_default__"),
            _ => None,
        });
    send(&owner, chat_id, "Answer on the new model").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the answer on the new model",
        |texts| texts.iter().any(|(_, text)| text.contains("E2E_NEW_MODEL")),
    )
    .await;
    let used = model.requests.lock().unwrap().last().cloned().unwrap();
    assert_eq!(
        used.get("model").and_then(Value::as_str),
        Some(chosen.as_str()),
        "the next turn ran on the model chosen in settings"
    );

    // 2. Inline tools act as the agent: a message sent by the tool arrives,
    // and the context names this work's thread.
    send(&owner, chat_id, "Use your tools").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the tool turn",
        |texts| {
            texts.iter().any(|(_, text)| text.contains("E2E_TOOL_SENT"))
                && texts
                    .iter()
                    .any(|(_, text)| text.contains("E2E_TOOLS_DONE"))
        },
    )
    .await;
    assert!(
        tool_outputs(&model)
            .iter()
            .any(|output| output.contains(&format!("\"chat_id\":{chat_id}"))),
        "get_current_context names the DM: {:#?}",
        tool_outputs(&model)
    );

    // 3. A one-choice question card asks with message buttons, which every
    // app shows; the owner taps one, and the answer reaches Codex.
    send(&owner, chat_id, "Ask me something").await;
    let (card, first) = wait_card(
        &model,
        &owner,
        chat_id,
        "Which color fits?",
        CardKind::Buttons,
    )
    .await;
    assert_eq!(first, "v2-q0-0", "the first option's button");
    invoke_action(&owner, chat_id, card, "v2-q0-1")
        .await
        .unwrap();
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the answer after the question",
        |texts| texts.iter().any(|(_, text)| text.contains("E2E_ASKED")),
    )
    .await;
    assert!(
        tool_outputs(&model)
            .iter()
            .any(|output| output.contains("Blue")),
        "the form's choice reached Codex: {:#?}",
        tool_outputs(&model)
    );

    // 4. A message sent while a turn runs steers it.
    let before = model.request_count();
    send(&owner, chat_id, "Start the long part").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while model.request_count() == before {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the long turn never reached the model"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    send(&owner, chat_id, "E2E_STEER also do this").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the steered answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_AFTER_STEER"))
        },
    )
    .await;
    assert!(
        model.requests.lock().unwrap().iter().any(|request| request
            .get("last_input")
            .is_some_and(|input| input.to_string().contains("E2E_STEER"))),
        "the steer reached the running turn"
    );

    // 4b. /stop interrupts a running turn: its late reply is dropped and the
    // work settles idle.
    let before = model.request_count();
    send(&owner, chat_id, "Begin something slow").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while model.request_count() == before {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the slow turn never reached the model"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    send(&owner, chat_id, "/stop").await;
    let work_id = owner
        .get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(chat_id)),
            bot_user_id,
            ..Default::default()
        })
        .await
        .unwrap()
        .connection
        .and_then(|connection| connection.agent_session)
        .map(|session| session.id)
        .unwrap();
    wait_idle(&owner, chat_id, work_id).await;
    // Past the held reply's delay: nothing from the stopped turn appears.
    tokio::time::sleep(Duration::from_secs(7)).await;
    let texts = bot_texts(&owner, chat_id, bot_user_id).await;
    assert!(
        !texts
            .iter()
            .any(|(_, text)| text.contains("E2E_NEVER_POSTED")),
        "a stopped turn posted its late reply: {texts:#?}"
    );

    // 4c. `/new` opens a thread under the message with a fresh session.
    send(&owner, chat_id, "/new the side task").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    let new_thread = loop {
        let chats = owner
            .invoke_rpc(
                proto::Method::GetChats,
                proto::rpc_call::Input::GetChats(proto::GetChatsInput {
                    include_subthreads: Some(true),
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
        let proto::rpc_result::Result::GetChats(chats) = chats else {
            panic!("unexpected result");
        };
        if let Some(chat) = chats
            .chats
            .iter()
            .find(|chat| chat.parent_chat_id == Some(chat_id))
        {
            break chat.id;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "/new opened no thread under the DM; bot said: {:#?}",
            bot_texts(&owner, chat_id, bot_user_id).await
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    wait_for(
        &model,
        &owner,
        new_thread,
        bot_user_id,
        "the answer in the new thread",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_NEW_THREAD"))
        },
    )
    .await;
    let new_work = owner
        .get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(new_thread)),
            bot_user_id,
            ..Default::default()
        })
        .await
        .unwrap()
        .connection
        .map(|connection| connection.session_ref)
        .unwrap_or_default();
    let dm_work = owner
        .get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(chat_id)),
            bot_user_id,
            ..Default::default()
        })
        .await
        .unwrap()
        .connection
        .map(|connection| connection.session_ref)
        .unwrap_or_default();
    assert!(
        !new_work.is_empty() && new_work != dm_work,
        "the new thread has its own session"
    );

    // 4d. Editing a message that already ran does not run it again.
    let first = owner
        .history(HistoryRequest {
            chat_id: InlineId::new(chat_id),
            limit: Some(100),
            before_message_id: None,
            after_message_id: None,
        })
        .await
        .unwrap()
        .messages
        .into_iter()
        .find(|message| {
            message.sender_id.get() == owner_user_id
                && matches!(&message.content, MessageContent::Text { text } if text == "Say the first answer")
        })
        .map(|message| message.message_id)
        .unwrap();
    let requests_before = model.request_count();
    owner
        .edit_message(inline_client::EditMessageRequest {
            entities: Vec::new(),
            chat_id: InlineId::new(chat_id),
            message_id: first,
            text: "Say the first answer, edited".to_owned(),
            external_id: None,
            parse_markdown: false,
        })
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(
        model.request_count(),
        requests_before,
        "an edited message ran again"
    );

    // 4e. /pause is gone: it says what to use, and the next message runs.
    send(&owner, chat_id, "/pause").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the answer to /pause",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("There is no /pause any more. Use /stop"))
        },
    )
    .await;
    send(&owner, chat_id, "Carry on").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the answer after /pause",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CARRIED_ON"))
        },
    )
    .await;

    // 5. A command needs approval: the card carries Codex's own choices, and
    // the owner's approval runs it.
    send(&owner, chat_id, "Run the check").await;
    let (card, action) =
        wait_card(&model, &owner, chat_id, "echo E2E_RAN", CardKind::Buttons).await;
    owner
        .invoke_rpc(
            proto::Method::InvokeMessageAction,
            proto::rpc_call::Input::InvokeMessageAction(proto::InvokeMessageActionInput {
                peer_id: Some(super::api::chat_peer(chat_id)),
                message_id: card,
                action_id: action,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the second answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_ANSWER_TWO"))
        },
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(folder.join("ran.txt"))
            .unwrap()
            .trim(),
        "E2E_RAN",
        "the approved command ran in the work's folder"
    );

    // The run state reached the server and settled.
    wait_idle(&owner, chat_id, agent_session_id).await;

    // 6. /release hands the session back with a resume command.
    send(&owner, chat_id, "/release").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the release handoff",
        |texts| texts.iter().any(|(_, text)| text.contains("codex resume")),
    )
    .await;

    // 6b. The bridge restarts (new client, new Codex process, same ledger):
    // the next message resumes the same native session from the server.
    let session_ref = |work: proto::GetAgentSessionResult| {
        work.connection
            .map(|connection| connection.session_ref)
            .unwrap_or_default()
    };
    let before_restart = session_ref(
        owner
            .get_agent_session(proto::GetAgentSessionInput {
                peer_id: Some(super::api::chat_peer(chat_id)),
                bot_user_id,
                ..Default::default()
            })
            .await
            .unwrap(),
    );
    let _ = stop.send(());
    let outcome = tokio::time::timeout(Duration::from_secs(20), running).await;
    assert!(
        matches!(outcome, Ok(Ok(Ok(())))),
        "runtime ended cleanly: {outcome:?}"
    );
    drop(bot);
    // While it is down, a run whose Codex went missing reports what to fix.
    let (broken_stop, broken, broken_bot) =
        bridge.start_with(dir.path().join("missing-codex")).await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let setup = loop {
        let result = owner
            .invoke_rpc(
                proto::Method::GetAgentRuntime,
                proto::rpc_call::Input::GetAgentRuntime(proto::GetAgentRuntimeInput {
                    bot_user_id,
                }),
            )
            .await
            .unwrap();
        let proto::rpc_result::Result::GetAgentRuntime(result) = result else {
            panic!("unexpected result");
        };
        let runtime = result.runtime.expect("the runtime reported");
        if runtime.status == proto::AgentRuntimeStatus::NeedsSetup as i32 {
            break runtime.setup.expect("what to fix");
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the runtime never reported setup: {runtime:?}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    assert_eq!(
        setup.reason,
        proto::agent_runtime_setup::Reason::ExecutableMissing as i32
    );
    assert!(
        setup
            .text
            .is_some_and(|text| text.contains("missing-codex"))
    );
    let _ = broken_stop.send(());
    let outcome = tokio::time::timeout(Duration::from_secs(20), broken).await;
    assert!(
        matches!(outcome, Ok(Ok(Ok(())))),
        "the broken run ended cleanly: {outcome:?}"
    );
    drop(broken_bot);
    // Sent while the bridge is down: the restarted bridge catches up.
    send(&owner, chat_id, "Back after the restart").await;
    let (stop, running, _bot) = bridge.start().await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the answer after the restart",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_AFTER_RESTART"))
        },
    )
    .await;
    let after_restart = session_ref(
        owner
            .get_agent_session(proto::GetAgentSessionInput {
                peer_id: Some(super::api::chat_peer(chat_id)),
                bot_user_id,
                ..Default::default()
            })
            .await
            .unwrap(),
    );
    assert!(!before_restart.is_empty());
    assert_eq!(
        before_restart, after_restart,
        "the restarted bridge resumed the same Codex thread"
    );

    // 7. In a group thread, a mention starts a work that moves itself into a
    // subthread; the parent keeps a card and the work goes on there.
    let group = owner
        .create_thread(CreateThreadRequest {
            title: Some("E2E group".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![
                ChatCreateParticipant::from(InlineId::new(owner_user_id)),
                ChatCreateParticipant::from(InlineId::new(bot_user_id)),
            ],
        })
        .await
        .unwrap()
        .chat_id
        .get();
    let mut mention = SendTextRequest::new(
        PeerRef::Chat {
            chat_id: InlineId::new(group),
        },
        format!("[@Codex](inline://user?id={bot_user_id}) take this to a subthread"),
    );
    mention.parse_markdown = true;
    owner.send_text(mention).await.unwrap();
    wait_for(
        &model,
        &owner,
        group,
        bot_user_id,
        "the parent card",
        |texts| texts.iter().any(|(_, text)| text.contains("continues in")),
    )
    .await;
    // The model sees the tool's result only with its next request.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let subthread = loop {
        if let Some(subthread) = tool_outputs(&model)
            .iter()
            .filter_map(|output| serde_json::from_str::<Value>(output).ok())
            .find(|output| output.get("link").is_some())
            .and_then(|output| output["chat_id"].as_i64())
        {
            break subthread;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "start_subthread never returned: {:#?}",
            tool_outputs(&model)
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    wait_for(
        &model,
        &owner,
        subthread,
        bot_user_id,
        "output in the subthread",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_IN_SUBTHREAD"))
                && texts.iter().any(|(_, text)| text.contains("E2E_SUB_DONE"))
        },
    )
    .await;
    let parent = bot_texts(&owner, group, bot_user_id).await;
    assert!(
        !parent.iter().any(|(_, text)| text.contains("E2E_SUB_DONE")),
        "the answer went to the subthread only: {parent:#?}"
    );
    // The server publishes the work in the subthread now.
    let moved = owner
        .get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(subthread)),
            bot_user_id,
            ..Default::default()
        })
        .await
        .unwrap();
    assert!(
        moved
            .connection
            .is_some_and(|connection| !connection.session_ref.is_empty()),
        "the work is recorded in the subthread"
    );
    // A plain reply in the subthread reaches the same work.
    send(&owner, subthread, "Keep going here").await;
    wait_for(
        &model,
        &owner,
        subthread,
        bot_user_id,
        "the subthread reply",
        |texts| texts.iter().any(|(_, text)| text.contains("E2E_SUB_REPLY")),
    )
    .await;

    // 8. Passive context: in a mentions-only group thread a plain message
    // does not wake the agent, and reaches it with its next mention as
    // untrusted context.
    let group_two = owner
        .create_thread(CreateThreadRequest {
            title: Some("E2E group two".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![
                ChatCreateParticipant::from(InlineId::new(owner_user_id)),
                ChatCreateParticipant::from(InlineId::new(bot_user_id)),
            ],
        })
        .await
        .unwrap()
        .chat_id
        .get();
    let mention = |text: &str| {
        let mut request = SendTextRequest::new(
            PeerRef::Chat {
                chat_id: InlineId::new(group_two),
            },
            format!("[@Codex](inline://user?id={bot_user_id}) {text}"),
        );
        request.parse_markdown = true;
        request
    };
    owner.send_text(mention("hello there")).await.unwrap();
    wait_for(
        &model,
        &owner,
        group_two,
        bot_user_id,
        "the first group answer",
        |texts| texts.iter().any(|(_, text)| text.contains("E2E_G2_ONE")),
    )
    .await;
    // Joining a thread, the agent learns its title and who is in it.
    let joined = model
        .requests
        .lock()
        .unwrap()
        .iter()
        .find(|request| request.to_string().contains("hello there"))
        .and_then(|request| {
            request
                .get("input_text")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .expect("the first group turn");
    assert!(
        joined.contains("E2E group two") && joined.contains("Participants:"),
        "the join context names the thread and its people: {joined}"
    );
    owner
        .invoke_rpc(
            proto::Method::SetAgentParticipation,
            proto::rpc_call::Input::SetAgentParticipation(proto::SetAgentParticipationInput {
                peer_id: Some(super::api::chat_peer(group_two)),
                bot_user_id,
                mode: proto::AgentParticipationMode::MentionsOnly as i32,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let requests_before = model.request_count();
    send(&owner, group_two, "E2E_PASSIVE_LINE for whoever reads this").await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(
        model.request_count(),
        requests_before,
        "an unaddressed message in a mentions-only thread woke the agent"
    );
    let asked = owner
        .send_text(mention("what did I just say?"))
        .await
        .unwrap()
        .message_id
        .expect("sent")
        .get();
    wait_for(
        &model,
        &owner,
        group_two,
        bot_user_id,
        "the second group answer",
        |texts| texts.iter().any(|(_, text)| text.contains("E2E_G2_TWO")),
    )
    .await;
    let last = model.requests.lock().unwrap().last().cloned().unwrap();
    assert!(
        last.get("input_text")
            .and_then(Value::as_str)
            .is_some_and(|input| input.contains("E2E_PASSIVE_LINE")),
        "the observed message reached the agent as context"
    );
    // In a group thread the answer replies to whoever asked (spec §6).
    wait_reply(&owner, group_two, bot_user_id, "E2E_G2_TWO", asked).await;
    let texts = bot_texts(&owner, group_two, bot_user_id).await;
    let answer = texts
        .iter()
        .rev()
        .find(|(_, text)| text.contains("E2E_G2_TWO"))
        .map(|(id, _)| *id)
        .unwrap();
    let mut reply = SendTextRequest::new(
        PeerRef::Chat {
            chat_id: InlineId::new(group_two),
        },
        "and one more thing",
    );
    reply.reply_to_message_id = Some(InlineId::new(answer));
    owner.send_text(reply).await.unwrap();
    wait_for(
        &model,
        &owner,
        group_two,
        bot_user_id,
        "the answer to a reply",
        |texts| texts.iter().any(|(_, text)| text.contains("E2E_G2_REPLY")),
    )
    .await;

    // 8b. Friendly mode for this thread: no progress messages, only the
    // answer. The change reaches the running bridge without a restart.
    owner
        .invoke_rpc(
            proto::Method::SetAgentParticipation,
            proto::rpc_call::Input::SetAgentParticipation(proto::SetAgentParticipationInput {
                peer_id: Some(super::api::chat_peer(group_two)),
                bot_user_id,
                output_mode: Some(proto::AgentOutputMode::Friendly as i32),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let seen_before = bot_texts(&owner, group_two, bot_user_id).await.len();
    // The mode change arrives as an access update; give it a moment.
    tokio::time::sleep(Duration::from_secs(2)).await;
    owner.send_text(mention("friendly please")).await.unwrap();
    let texts = wait_for(
        &model,
        &owner,
        group_two,
        bot_user_id,
        "the friendly answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_FRIENDLY_DONE"))
        },
    )
    .await;
    let new: Vec<&String> = texts[seen_before..].iter().map(|(_, text)| text).collect();
    assert!(
        !new.iter().any(|text| text.contains("get_current_context")),
        "Friendly mode showed progress: {new:#?}"
    );

    // 9. A teammate: no access until the owner grants it, and never the
    // owner's approvals.
    let teammate_id: i64 = env("INLINE_V2_E2E_TEAMMATE_USER_ID").parse().unwrap();
    let teammate = client(dir.path(), "teammate", &env("INLINE_V2_E2E_TEAMMATE_TOKEN")).await;
    let group_three = owner
        .create_thread(CreateThreadRequest {
            title: Some("E2E team".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![
                ChatCreateParticipant::from(InlineId::new(owner_user_id)),
                ChatCreateParticipant::from(InlineId::new(bot_user_id)),
                ChatCreateParticipant::from(InlineId::new(teammate_id)),
            ],
        })
        .await
        .unwrap()
        .chat_id
        .get();
    let teammate_mention = |text: &str| {
        let mut request = SendTextRequest::new(
            PeerRef::Chat {
                chat_id: InlineId::new(group_three),
            },
            format!("[@Codex](inline://user?id={bot_user_id}) {text}"),
        );
        request.parse_markdown = true;
        request
    };
    let requests_before = model.request_count();
    teammate
        .send_text(teammate_mention("can you help?"))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(
        model.request_count(),
        requests_before,
        "a teammate without access reached the agent"
    );
    // The owner shares the agent with /allowlist in their DM.
    let mut allow = SendTextRequest::new(
        PeerRef::Chat {
            chat_id: InlineId::new(chat_id),
        },
        format!("/allowlist [@Teammate](inline://user?id={teammate_id})"),
    );
    allow.parse_markdown = true;
    owner.send_text(allow).await.unwrap();
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the allowlist answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("can now use me"))
        },
    )
    .await;
    teammate
        .send_text(teammate_mention("now can you help?"))
        .await
        .unwrap();
    wait_for(
        &model,
        &owner,
        group_three,
        bot_user_id,
        "the answer to the teammate",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_TEAMMATE_OK"))
        },
    )
    .await;
    teammate
        .send_text(teammate_mention("run the team check"))
        .await
        .unwrap();
    let (card, action) =
        wait_card(&model, &owner, group_three, "echo TEAM", CardKind::Buttons).await;
    assert!(
        invoke_action(&teammate, group_three, card, &action)
            .await
            .is_err(),
        "a teammate without APPROVE answered the owner's approval"
    );
    assert!(
        !folder.join("team.txt").exists(),
        "the command ran before the owner approved"
    );
    invoke_action(&owner, group_three, card, &action)
        .await
        .unwrap();
    wait_for(
        &model,
        &owner,
        group_three,
        bot_user_id,
        "the answer after the owner approved",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_TEAMMATE_RAN"))
        },
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(folder.join("team.txt"))
            .unwrap()
            .trim(),
        "TEAM"
    );

    // 10. A thread the owner bound to the agent is the agent's own: a plain
    // message reaches it, in the folder, on the model and reasoning its
    // composer chain set.
    let other_project_id = crate::bridge::workspace_id(&other_project)
        .unwrap()
        .as_str()
        .to_owned();
    let bound = owner
        .invoke_rpc(
            proto::Method::CreateChat,
            proto::rpc_call::Input::CreateChat(proto::CreateChatInput {
                title: Some("E2E bound".to_owned()),
                participants: vec![
                    proto::InputChatParticipant {
                        user_id: Some(owner_user_id),
                        group_id: None,
                    },
                    proto::InputChatParticipant {
                        user_id: Some(bot_user_id),
                        group_id: None,
                    },
                ],
                agent_context: Some(proto::AgentThreadContext {
                    bot_user_id,
                    agent_id: None,
                    configuration: Some(proto::AgentThreadConfiguration {
                        project_id: Some(other_project_id.clone()),
                        model_id: Some(chosen.clone()),
                        reasoning_effort_id: bound_effort.clone(),
                    }),
                }),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let proto::rpc_result::Result::CreateChat(bound) = bound else {
        panic!("unexpected result");
    };
    let bound = bound.chat.unwrap().id;
    send(&owner, bound, "a plain request").await;
    wait_for(
        &model,
        &owner,
        bound,
        bot_user_id,
        "the answer in the bound thread",
        |texts| texts.iter().any(|(_, text)| text.contains("E2E_BOUND")),
    )
    .await;
    let used = model
        .requests
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find(|request| request.to_string().contains("a plain request"))
        .cloned()
        .expect("the bound thread's turn");
    let texts = bot_texts(&owner, bound, bot_user_id).await;
    let answer = texts
        .iter()
        .find(|(_, text)| text.contains("E2E_BOUND"))
        .map(|(id, _)| *id)
        .unwrap();
    assert_eq!(
        reply_target(&owner, bound, answer).await,
        None,
        "an answer in the agent's own thread stands on its own"
    );
    assert_eq!(
        used.get("model").and_then(Value::as_str),
        Some(chosen.as_str()),
        "the bound thread ran on its composer's model"
    );
    if let Some(effort) = &bound_effort {
        assert_eq!(
            used.pointer("/reasoning/effort").and_then(Value::as_str),
            Some(effort.as_str()),
            "the bound thread ran on its composer's reasoning: {:?}",
            used.get("reasoning")
        );
    }
    // Its session opened in the chosen folder, not the agent's.
    assert!(
        used.get("input_text")
            .and_then(Value::as_str)
            .is_some_and(|input| input.contains(&other_project.display().to_string())),
        "Codex ran the bound thread in its folder: {:?}",
        used.get("input_text")
    );
    let bound_work = owner
        .get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(bound)),
            bot_user_id,
            ..Default::default()
        })
        .await
        .unwrap()
        .connection
        .and_then(|connection| connection.agent_session)
        .expect("the bound thread's work");
    assert_eq!(
        bound_work.workspace_label.as_deref(),
        Some("other-project"),
        "the work is recorded in its folder"
    );

    // 10b. An @ in a thread it isn't in starts it before the message.
    mention_starts_it(
        &model,
        &owner,
        (owner_user_id, bot_user_id),
        &bridge.spare,
        ("started early?", "E2E_MENTIONED"),
    )
    .await;

    // 10c. So does writing a new thread's first message, before the thread is
    // there, in the folder and on the model picked for it.
    new_thread_starts_it(
        &model,
        &owner,
        (owner_user_id, chat_id),
        &bridge.spare,
        proto::AgentThreadContext {
            bot_user_id,
            agent_id: None,
            configuration: Some(proto::AgentThreadConfiguration {
                project_id: Some(other_project_id.clone()),
                model_id: Some(chosen.clone()),
                reasoning_effort_id: bound_effort.clone(),
            }),
        },
        ("started before the thread?", "E2E_NEW_BOX"),
    )
    .await;

    // 11. Out of usage: one notice says so and the owner's attention points
    // at it; the next turn that runs clears it.
    send(&owner, chat_id, "Run into the limit").await;
    let texts = wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the usage limit notice",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("reached its usage limit"))
        },
    )
    .await;
    let notice = texts
        .iter()
        .rev()
        .find(|(_, text)| text.contains("reached its usage limit"))
        .map(|(id, _)| *id)
        .unwrap();
    let dm_session = owner
        .get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(chat_id)),
            bot_user_id,
            ..Default::default()
        })
        .await
        .unwrap()
        .connection
        .and_then(|connection| connection.agent_session)
        .expect("the DM's work")
        .id;
    let state = wait_state(&owner, chat_id, dm_session, |state| {
        state.waiting_reason == proto::AgentWaitingReason::Limit as i32
    })
    .await;
    let attention = state.attention.expect("the owner's attention");
    assert_eq!(attention.kind, proto::AgentAttentionKind::Limit as i32);
    assert_eq!(attention.message_id, Some(notice));
    assert_eq!(attention.user_ids, vec![owner_user_id]);
    send(&owner, chat_id, "And now?").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the answer after the limit",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_AFTER_LIMIT"))
        },
    )
    .await;
    wait_state(&owner, chat_id, dm_session, |state| {
        state.attention.is_none() && state.run_state == proto::AgentRunState::Idle as i32
    })
    .await;

    // 12. Agents going back and forth without a person: past the loop cap
    // this agent stops answering the other one and says so, and the owner
    // allows more in place.
    let other_bot_id: i64 = env("INLINE_V2_E2E_OTHER_BOT_USER_ID").parse().unwrap();
    let other_bot = client(
        dir.path(),
        "other-bot",
        &env("INLINE_V2_E2E_OTHER_BOT_TOKEN"),
    )
    .await;
    owner
        .invoke_rpc(
            proto::Method::SetAgentGrant,
            proto::rpc_call::Input::SetAgentGrant(proto::SetAgentGrantInput {
                bot_user_id,
                user_id: other_bot_id,
                operations: vec![
                    proto::AgentGrantOperation::Invoke as i32,
                    proto::AgentGrantOperation::Steer as i32,
                ],
                subject: None,
            }),
        )
        .await
        .unwrap();
    let agents = owner
        .create_thread(CreateThreadRequest {
            title: Some("E2E agents".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![
                ChatCreateParticipant::from(InlineId::new(owner_user_id)),
                ChatCreateParticipant::from(InlineId::new(bot_user_id)),
                ChatCreateParticipant::from(InlineId::new(other_bot_id)),
            ],
        })
        .await
        .unwrap()
        .chat_id
        .get();
    let agent_mention = |text: String| {
        let mut request = SendTextRequest::new(
            PeerRef::Chat {
                chat_id: InlineId::new(agents),
            },
            format!("[@Codex](inline://user?id={bot_user_id}) {text}"),
        );
        request.parse_markdown = true;
        request
    };
    let cap = inline_agent_bridge::group::DEFAULT_LOOP_CAP_HOPS;
    for hop in 0..=cap {
        other_bot
            .send_text(agent_mention(format!("hop {hop}")))
            .await
            .unwrap();
        // A person doesn't send these all at once either.
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    let texts = wait_for(
        &model,
        &owner,
        agents,
        bot_user_id,
        "the loop cap notice",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("stopped answering other agents"))
        },
    )
    .await;
    let notice = texts
        .iter()
        .find(|(_, text)| text.contains("stopped answering other agents"))
        .map(|(id, _)| *id)
        .unwrap();
    // Past the cap another agent's message runs nothing.
    settle(&model).await;
    let requests_before = model.request_count();
    other_bot
        .send_text(agent_mention("one more hop".to_owned()))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(
        model.request_count(),
        requests_before,
        "an agent past the loop cap still started a turn"
    );
    // The other agent cannot lift the cap (refused by Inline or the
    // bridge); the owner can.
    let _ = invoke_action(&other_bot, agents, notice, "v2-0").await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert!(
        bot_texts(&owner, agents, bot_user_id)
            .await
            .iter()
            .any(|(id, text)| *id == notice && text.contains("stopped answering other agents")),
        "the other agent extended the loop cap"
    );
    invoke_action(&owner, agents, notice, "v2-0").await.unwrap();
    wait_for(
        &model,
        &owner,
        agents,
        bot_user_id,
        "the loop cap lifted",
        |texts| {
            texts
                .iter()
                .any(|(id, text)| *id == notice && text.contains("answers other agents here again"))
        },
    )
    .await;
    other_bot
        .send_text(agent_mention("and again".to_owned()))
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while model.request_count() == requests_before {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the agent never answered after the owner allowed more"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    other_bot.shutdown().await.unwrap();

    // 14. A long turn: dozens of tool calls with long output continue in a
    // new progress message before Inline's size limit, and the answer lands.
    // A full message ends with only how long it worked, like the last one
    // (no "continued below"), so the turn shows two.
    settle(&model).await;
    let before_long = bot_texts(&owner, chat_id, bot_user_id)
        .await
        .iter()
        .map(|(id, _)| *id)
        .max()
        .unwrap_or(0);
    let mut long_turn: Vec<Value> = (0..45)
        .map(|_| inline_tool("get_messages", json!({"limit": 100})))
        .collect();
    long_turn.push(json!({"type": "message", "role": "assistant",
        "content": [{"type": "output_text", "text": "E2E_LONG_DONE"}]}));
    model.script(long_turn);
    send(&owner, chat_id, "Run the long check").await;
    let texts = wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the answer after the long turn",
        |texts| texts.iter().any(|(_, text)| text.contains("E2E_LONG_DONE")),
    )
    .await;
    let progress = texts
        .iter()
        .filter(|(id, text)| *id > before_long && text.starts_with("Worked for"))
        .count();
    assert!(
        progress >= 2,
        "the long turn never continued in a new message: {texts:#?}"
    );

    // 15. Following: a thread whose first message mentions the agent is one
    // it follows (Inline's opener rule), so plain messages reach it; the
    // agent's follow_thread tool stops that when asked.
    settle(&model).await;
    let followed = owner
        .create_thread(CreateThreadRequest {
            title: Some("E2E follow".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![
                ChatCreateParticipant::from(InlineId::new(owner_user_id)),
                ChatCreateParticipant::from(InlineId::new(bot_user_id)),
            ],
        })
        .await
        .unwrap()
        .chat_id
        .get();
    let in_followed = |text: String| {
        let mut request = SendTextRequest::new(
            PeerRef::Chat {
                chat_id: InlineId::new(followed),
            },
            text,
        );
        request.parse_markdown = true;
        request
    };
    model.script(vec![
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_FOLLOW_ONE"}]}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_FOLLOWED"}]}),
        inline_tool("follow_thread", json!({"action": "unfollow"})),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_UNFOLLOWED"}]}),
    ]);
    owner
        .send_text(in_followed(format!(
            "[@Codex](inline://user?id={bot_user_id}) start the follow check"
        )))
        .await
        .unwrap();
    wait_for(
        &model,
        &owner,
        followed,
        bot_user_id,
        "the opener's answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_FOLLOW_ONE"))
        },
    )
    .await;
    settle(&model).await;
    owner
        .send_text(in_followed("and keep going".to_owned()))
        .await
        .unwrap();
    wait_for(
        &model,
        &owner,
        followed,
        bot_user_id,
        "an unmentioned answer",
        |texts| texts.iter().any(|(_, text)| text.contains("E2E_FOLLOWED")),
    )
    .await;
    settle(&model).await;
    // A reply to another participant's message is for them, even in a
    // thread whose plain messages reach this agent: several agents share it.
    let other_bot = client(
        dir.path(),
        "other-bot-follow",
        &env("INLINE_V2_E2E_OTHER_BOT_TOKEN"),
    )
    .await;
    owner
        .add_chat_participant(inline_client::AddChatParticipantRequest {
            chat_id: InlineId::new(followed),
            user_id: InlineId::new(other_bot_id),
        })
        .await
        .unwrap();
    let theirs = other_bot
        .send_text(in_followed("the other agent's note".to_owned()))
        .await
        .unwrap()
        .message_id
        .expect("the other agent's message id")
        .get();
    let requests_before = model.request_count();
    let mut to_them = in_followed("thanks, that settles it".to_owned());
    to_them.reply_to_message_id = Some(InlineId::new(theirs));
    owner.send_text(to_them).await.unwrap();
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(
        model.request_count(),
        requests_before,
        "a reply to another agent's message woke this agent"
    );
    other_bot.shutdown().await.unwrap();
    owner
        .send_text(in_followed(format!(
            "[@Codex](inline://user?id={bot_user_id}) stop following this thread"
        )))
        .await
        .unwrap();
    wait_for(
        &model,
        &owner,
        followed,
        bot_user_id,
        "the unfollow answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_UNFOLLOWED"))
        },
    )
    .await;
    assert!(
        tool_outputs(&model)
            .iter()
            .any(|output| output.contains("\"follow_mode\":\"unfollowed\"")),
        "follow_thread did not report the unfollow: {:#?}",
        tool_outputs(&model)
    );
    settle(&model).await;
    let answers_before = bot_texts(&owner, followed, bot_user_id).await.len();
    owner
        .send_text(in_followed("anyone there?".to_owned()))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(
        bot_texts(&owner, followed, bot_user_id).await.len(),
        answers_before,
        "an unfollowed thread still answered a message without a mention"
    );

    // 16. /help lists the commands, Codex's own included.
    send(&owner, chat_id, "/help").await;
    wait_for(
        &model,
        &owner,
        chat_id,
        bot_user_id,
        "the help answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("/share") && text.contains("/review"))
        },
    )
    .await;

    let _ = stop.send(());
    let outcome = tokio::time::timeout(Duration::from_secs(20), running).await;
    assert!(
        matches!(outcome, Ok(Ok(Ok(())))),
        "runtime ended cleanly: {outcome:?}"
    );
}

/// Waits until the model has been quiet for a few seconds.
async fn settle(model: &FakeModel) {
    let mut last = model.request_count();
    loop {
        tokio::time::sleep(Duration::from_secs(3)).await;
        let now = model.request_count();
        if now == last {
            return;
        }
        last = now;
    }
}

/// Waits until the work's reported state matches.
async fn wait_state(
    owner: &InlineClient,
    chat_id: i64,
    agent_session_id: i64,
    matches: impl Fn(&proto::AgentSessionState) -> bool,
) -> proto::AgentSessionState {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let states = owner
            .invoke_rpc(
                proto::Method::GetAgentSessionStates,
                proto::rpc_call::Input::GetAgentSessionStates(proto::GetAgentSessionStatesInput {
                    peer_id: Some(super::api::chat_peer(chat_id)),
                }),
            )
            .await
            .unwrap();
        let proto::rpc_result::Result::GetAgentSessionStates(states) = states else {
            panic!("unexpected result");
        };
        let state = states
            .sessions
            .iter()
            .find(|session| session.id == agent_session_id)
            .and_then(|session| session.state.clone());
        if let Some(state) = state.as_ref().filter(|state| matches(state)) {
            return state.clone();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the work's state never matched; last: {state:?}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// One run of the bridge for the Codex test: its own bot client, tool host
/// and Codex process, over the shared ledger.
struct CodexBridge {
    dir: std::path::PathBuf,
    folder: std::path::PathBuf,
    owner: InlineClient,
    owner_user_id: i64,
    bot_user_id: i64,
    dm_chat_id: i64,
    /// What the latest run keeps open ahead of a message.
    spare: LatestSpare,
}

type Running = tokio::task::JoinHandle<Result<(), String>>;
type LatestSpare = StdMutex<Option<Arc<super::spare::Spare>>>;

impl CodexBridge {
    /// Starts the bridge on the bot's persisted store, so a restart catches
    /// up from where the last run stopped.
    async fn start(&self) -> (tokio::sync::oneshot::Sender<()>, Running, InlineClient) {
        self.start_with(which_codex()).await
    }

    async fn start_with(
        &self,
        executable: std::path::PathBuf,
    ) -> (tokio::sync::oneshot::Sender<()>, Running, InlineClient) {
        let bot = client(&self.dir, "bot", &env("INLINE_V2_E2E_BOT_TOKEN")).await;
        let tools = Tools::new(ToolsConfig {
            bot: bot.clone(),
            provider: inline_agent_bridge::ProviderId::new("codex").unwrap(),
            bot_user_id: self.bot_user_id,
            owner_user_id: self.owner_user_id,
            agent_name: "Codex".to_owned(),
            folder: self.folder.clone(),
            attachments_dir: self.dir.join("attachments"),
        });
        let codex = inline_agent_driver_codex::harness::CodexHarness::new(
            inline_agent_driver_codex::harness::CodexHarnessConfig {
                launch: inline_agent_driver_codex::CodexLaunchConfig {
                    executable: executable.clone(),
                    ..Default::default()
                },
                source: ExecutableSource::Path,
                pinned_sha256: None,
                bridge_version: env!("CARGO_PKG_VERSION").to_owned(),
                cache_root: self.dir.join("cache"),
            },
        );
        codex.configure_host_tools(tools.configuration());
        let harness: Arc<dyn HarnessDriver> = Arc::new(codex);
        let mut events = bot.take_lossless_events().unwrap();
        // Codex's workspace profile, with escalations reviewed by the person.
        save_permission_default(&self.dir, ":workspace");
        let runtime = Runtime::new(
            V2Config {
                vocabulary: Vocabulary::Codex,
                acp: false,
                agent_name: "Codex".to_owned(),
                installation_id: "e2e-installation".to_owned(),
                owner_user_id: self.owner_user_id,
                bot_user_id: self.bot_user_id,
                bot_username: "e2e_codex_bot".to_owned(),
                dm_chat_id: self.dm_chat_id,
                folder: self.folder.clone(),
                machine_label: "e2e".to_owned(),
                executable_path: Some(executable.display().to_string()),
                accept_messages_after: 0,
                allowlist: Vec::new(),
                ledger_path: self.dir.join("ledger.sqlite"),
                attachments_dir: self.dir.join("attachments"),
            },
            bot.clone(),
            Arc::new(OwnerClient(self.owner.clone())),
            harness,
            Some(tools),
        )
        .unwrap()
        // A second folder, registered with the bridge, a thread can pick.
        .with_folders(FolderSource::listing(
            &self.dir.join("bridge.sqlite"),
            "e2e-installation",
            &[&self.dir.join("other-project")],
        ));
        *self.spare.lock().unwrap() = Some(runtime.spare());
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let running = tokio::spawn(async move {
            runtime
                .run(&mut events, async {
                    let _ = stopped.await;
                })
                .await
                .map_err(|error| error.to_string())
        });
        (stop, running, bot)
    }
}

/// Presses a card's button as `client`.
async fn invoke_action(
    client: &InlineClient,
    chat_id: i64,
    message_id: i64,
    action_id: &str,
) -> Result<proto::rpc_result::Result, inline_client::ClientRequestError> {
    client
        .invoke_rpc(
            proto::Method::InvokeMessageAction,
            proto::rpc_call::Input::InvokeMessageAction(proto::InvokeMessageActionInput {
                peer_id: Some(super::api::chat_peer(chat_id)),
                message_id,
                action_id: action_id.to_owned(),
                ..Default::default()
            }),
        )
        .await
}

/// A stand-in for Inline's computer use, under its name and with its tools:
/// each call only adds a line to `computer-calls.txt` in `dir`.
fn fake_computer_use(dir: &std::path::Path) -> inline_agent_bridge::StdioMcpServer {
    inline_agent_bridge::StdioMcpServer {
        name: inline_computer_use::SERVER_NAME.to_owned(),
        command: which("node", "INLINE_V2_E2E_NODE"),
        args: vec![
            concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../crates/agent-driver-claude/tests/support/computer-mcp.mjs"
            )
            .to_owned(),
            dir.join("computer-calls.txt").display().to_string(),
        ],
        tools: crate::bridge::computer_use_tools(),
    }
}

/// Waits until the stand-in's calls are exactly `expected`.
async fn wait_computer_calls(dir: &std::path::Path, expected: &[&str]) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    loop {
        let calls = std::fs::read_to_string(dir.join("computer-calls.txt")).unwrap_or_default();
        if calls.lines().eq(expected.iter().copied()) {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "computer use calls: expected {expected:?}, got {calls:?}"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Waits until the server reports the work idle.
async fn wait_idle(owner: &InlineClient, chat_id: i64, agent_session_id: i64) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let states = owner
            .invoke_rpc(
                proto::Method::GetAgentSessionStates,
                proto::rpc_call::Input::GetAgentSessionStates(proto::GetAgentSessionStatesInput {
                    peer_id: Some(super::api::chat_peer(chat_id)),
                }),
            )
            .await
            .unwrap();
        let proto::rpc_result::Result::GetAgentSessionStates(states) = states else {
            panic!("unexpected result");
        };
        let state = states
            .sessions
            .iter()
            .find(|session| session.id == agent_session_id)
            .and_then(|session| session.state.clone());
        if state.is_some_and(|state| state.run_state == proto::AgentRunState::Idle as i32) {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "run state never settled to idle"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Outputs of Inline tool calls, as the model received them.
fn tool_outputs(model: &FakeModel) -> Vec<String> {
    model
        .requests
        .lock()
        .unwrap()
        .iter()
        .filter_map(|request| request.get("last_input"))
        .filter(|input| input.get("type") == Some(&json!("function_call_output")))
        .filter_map(|input| match input.get("output") {
            Some(Value::String(text)) => Some(text.clone()),
            Some(other) => Some(other.to_string()),
            None => None,
        })
        .collect()
}

enum CardKind {
    Buttons,
    /// The button with this label.
    Button(&'static str),
    Form,
}

/// Waits for the bot's card whose text contains `needle`: the message with
/// decision buttons, or with a form. A progress row can show the same text
/// first. Returns the card and its first button, or the one asked for.
async fn wait_card(
    model: &dyn Seen,
    owner: &InlineClient,
    chat_id: i64,
    needle: &str,
    kind: CardKind,
) -> (i64, String) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    loop {
        let result = owner
            .invoke_rpc(
                proto::Method::GetChatHistory,
                proto::rpc_call::Input::GetChatHistory(proto::GetChatHistoryInput {
                    peer_id: Some(super::api::chat_peer(chat_id)),
                    limit: Some(100),
                    ..Default::default()
                }),
            )
            .await
            .unwrap();
        let proto::rpc_result::Result::GetChatHistory(history) = result else {
            panic!("unexpected result");
        };
        for message in &history.messages {
            if !message
                .message
                .as_deref()
                .unwrap_or_default()
                .contains(needle)
            {
                continue;
            }
            match kind {
                CardKind::Buttons => {
                    if let Some(action) = message
                        .actions
                        .as_ref()
                        .and_then(|actions| actions.rows.first())
                        .and_then(|row| row.actions.first())
                    {
                        return (message.id, action.action_id.clone());
                    }
                }
                CardKind::Button(label) => {
                    if let Some(action) = message
                        .actions
                        .iter()
                        .flat_map(|actions| &actions.rows)
                        .flat_map(|row| &row.actions)
                        .find(|action| action.text == label)
                    {
                        return (message.id, action.action_id.clone());
                    }
                }
                CardKind::Form => {
                    if message.block_content.as_ref().is_some_and(|content| {
                        content
                            .blocks
                            .iter()
                            .any(|block| matches!(block.kind, Some(proto::block::Kind::Form(_))))
                    }) {
                        return (message.id, String::new());
                    }
                }
            }
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for the card with {needle}; model saw: {}",
            model.seen()
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// The imported thread as the iOS harness draws it (`--timeline-harness-bridge`)
/// and as Markdown, from Inline's own stored messages.
async fn dump_thread(
    owner: &InlineClient,
    chat_id: i64,
    owner_user_id: i64,
    out: &std::path::Path,
    name: &str,
) {
    use base64::Engine as _;
    use prost::Message as _;
    let result = owner
        .invoke_rpc(
            proto::Method::GetChatHistory,
            proto::rpc_call::Input::GetChatHistory(proto::GetChatHistoryInput {
                peer_id: Some(super::api::chat_peer(chat_id)),
                limit: Some(100),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let proto::rpc_result::Result::GetChatHistory(history) = result else {
        panic!("unexpected result");
    };
    let mut messages = history.messages;
    messages.sort_by_key(|message| message.id);
    let encode = |bytes: Vec<u8>| base64::engine::general_purpose::STANDARD.encode(bytes);
    let mut markdown = String::new();
    let items: Vec<Value> = messages
        .iter()
        .map(|message| {
            let who = if message.from_id == owner_user_id { "Owner" } else { "Bot" };
            let when = chrono::DateTime::from_timestamp(message.date, 0)
                .map(|time| time.format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_default();
            let text = message.message.clone().unwrap_or_default();
            markdown.push_str(&format!(
                "---\n**{who}** · {when} · id {} · blocks {}\n\n{text}\n\n",
                message.id,
                message.block_content.as_ref().map_or(0, |content| content.blocks.len())
            ));
            json!({
                "label": format!("{who} {}", message.id),
                "text": text,
                "blocks": message.block_content.as_ref().map(|content| encode(content.encode_to_vec())),
                "entities": message.entities.as_ref().map(|entities| encode(entities.encode_to_vec())),
            })
        })
        .collect();
    std::fs::write(
        out.join(format!("{name}.messages.json")),
        serde_json::to_string_pretty(&json!({"agent": name, "messages": items})).unwrap(),
    )
    .unwrap();
    std::fs::write(out.join(format!("{name}.md")), markdown).unwrap();
}

/// Opens forks of this machine's real sessions in Inline, with the real
/// `claude` and `codex` and their real models, and asks each a question
/// about what came before (opt-in; spends model usage):
/// `INLINE_V2_E2E_REAL_CLAUDE=<session>` and/or
/// `INLINE_V2_E2E_REAL_CODEX=<thread>`, `INLINE_V2_E2E_REAL_OUT=<dir>`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the server side and spends real model usage"]
async fn real_sessions_open_in_inline() {
    let _ = env_logger::builder()
        .is_test(true)
        .parse_filters("inline::bridge::v2=info,inline_client=warn")
        .try_init();
    let bot_user_id: i64 = env("INLINE_V2_E2E_BOT_USER_ID").parse().unwrap();
    let owner_user_id: i64 = env("INLINE_V2_E2E_OWNER_USER_ID").parse().unwrap();
    let dm_chat_id: i64 = env("INLINE_V2_E2E_DM_CHAT_ID").parse().unwrap();
    // The server's test environment sets dummy keys, which would replace the
    // machine's own Claude and Codex sign-ins.
    // SAFETY: before Claude or Codex starts.
    unsafe {
        std::env::remove_var("ANTHROPIC_API_KEY");
        std::env::remove_var("OPENAI_API_KEY");
    }
    let out = std::path::PathBuf::from(env("INLINE_V2_E2E_REAL_OUT"));
    std::fs::create_dir_all(&out).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let owner = client(dir.path(), "owner", &env("INLINE_V2_E2E_OWNER_TOKEN")).await;
    let question = "Without running any tools: in two or three sentences, what did I first ask you in this conversation, and what did you end up doing?";
    let cases: Vec<(&str, String, Vocabulary)> = [
        (
            "claude",
            std::env::var("INLINE_V2_E2E_REAL_CLAUDE").ok(),
            Vocabulary::Claude,
        ),
        (
            "codex",
            std::env::var("INLINE_V2_E2E_REAL_CODEX").ok(),
            Vocabulary::Codex,
        ),
    ]
    .into_iter()
    .filter_map(|(name, id, vocabulary)| Some((name, id?, vocabulary)))
    .collect();
    for (name, session, vocabulary) in cases {
        let run_dir = dir.path().join(name);
        std::fs::create_dir_all(&run_dir).unwrap();
        let (stop, running, _bot) = match vocabulary {
            Vocabulary::Claude => {
                ClaudeBridge {
                    dir: run_dir.clone(),
                    folder: run_dir.clone(),
                    config_dir: run_dir.join("unused"),
                    api_base_url: String::new(),
                    owner: owner.clone(),
                    owner_user_id,
                    bot_user_id,
                    dm_chat_id,
                    spare: LatestSpare::default(),
                }
                .start()
                .await
            }
            _ => {
                std::fs::create_dir_all(run_dir.join("other-project")).unwrap();
                CodexBridge {
                    dir: run_dir.clone(),
                    folder: run_dir.clone(),
                    owner: owner.clone(),
                    owner_user_id,
                    bot_user_id,
                    dm_chat_id,
                    spare: LatestSpare::default(),
                }
                .start()
                .await
            }
        };
        let (paste, instance, provider) = match vocabulary {
            Vocabulary::Claude => (
                format!("claude --resume {session}"),
                "e2e-claude",
                proto::AgentSessionProvider::Claude,
            ),
            _ => (
                format!("codex resume {session}"),
                "e2e-installation",
                proto::AgentSessionProvider::Codex,
            ),
        };
        let opened_before = bot_texts(&owner, dm_chat_id, bot_user_id)
            .await
            .iter()
            .filter(|(_, text)| text.contains("Opened"))
            .count();
        let started = std::time::Instant::now();
        send(&owner, dm_chat_id, &paste).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
        let thread = loop {
            let result = owner
                .connect_agent_session(proto::ConnectAgentSessionInput {
                    bot_user_id,
                    provider: provider as i32,
                    instance_ref: instance.to_owned(),
                    session_ref: session.clone(),
                    ..Default::default()
                })
                .await
                .unwrap();
            if let Some(proto::peer::Type::Chat(chat)) = result
                .agent_session
                .and_then(|session| session.peer_id?.r#type)
            {
                break chat.chat_id;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{name}: never opened"
            );
            tokio::time::sleep(Duration::from_millis(300)).await;
        };
        // The import finishes when the DM says so.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
        while bot_texts(&owner, dm_chat_id, bot_user_id)
            .await
            .iter()
            .filter(|(_, text)| text.contains("Opened"))
            .count()
            == opened_before
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{name}: import never finished"
            );
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        eprintln!("{name}: imported in {:?}", started.elapsed());
        dump_thread(
            &owner,
            thread,
            owner_user_id,
            &out,
            &format!("{name}-imported"),
        )
        .await;
        let before = chat_messages(&owner, thread)
            .await
            .last()
            .map_or(0, |message| message.0);
        let asked = std::time::Instant::now();
        send(&owner, thread, question).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(300);
        let answer = loop {
            let texts = bot_texts(&owner, thread, bot_user_id).await;
            if let Some((_, text)) = texts.iter().find(|(id, text)| {
                *id > before
                    && text.len() > 40
                    && !text.starts_with("Working")
                    && !text.contains("Worked for")
            }) {
                break text.clone();
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{name}: no answer; bot said {texts:#?}"
            );
            tokio::time::sleep(Duration::from_secs(1)).await;
        };
        // Let the answer finish streaming.
        tokio::time::sleep(Duration::from_secs(8)).await;
        eprintln!("{name}: answered in {:?}: {answer}", asked.elapsed());
        dump_thread(
            &owner,
            thread,
            owner_user_id,
            &out,
            &format!("{name}-after"),
        )
        .await;
        let _ = stop.send(());
        let _ = running.await;
    }
}

/// Serves the owner's DM with the real `claude` or `codex`, for a person or a
/// script that writes to it from the apps (opt-in; spends model usage), until
/// the file `INLINE_V2_E2E_STOP` exists or its time is over. The server is
/// one that already runs: `INLINE_V2_E2E_REAL_AGENT=claude|codex`,
/// `INLINE_V2_E2E_REAL_FOLDER=<project>`, `INLINE_V2_E2E_REAL_STATE=<dir>`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs a running server and spends real model usage"]
async fn a_real_agent_serves_the_dm() {
    let _ = env_logger::builder()
        .is_test(true)
        .parse_filters("inline::bridge::v2=info,inline_client=warn")
        .try_init();
    let id = |name| env(name).parse::<i64>().unwrap();
    let bot_user_id = id("INLINE_V2_E2E_BOT_USER_ID");
    let owner_user_id = id("INLINE_V2_E2E_OWNER_USER_ID");
    let dm_chat_id = id("INLINE_V2_E2E_DM_CHAT_ID");
    let path = |name| std::path::PathBuf::from(env(name));
    let (dir, folder) = (
        path("INLINE_V2_E2E_REAL_STATE"),
        path("INLINE_V2_E2E_REAL_FOLDER"),
    );
    std::fs::create_dir_all(dir.join("other-project")).unwrap();
    let owner = client(&dir, "owner", &env("INLINE_V2_E2E_OWNER_TOKEN")).await;
    let (stop, running, _bot) = if env("INLINE_V2_E2E_REAL_AGENT") == "claude" {
        let bridge = ClaudeBridge {
            config_dir: dir.join("unused"),
            api_base_url: String::new(),
            dir,
            folder,
            owner,
            owner_user_id,
            bot_user_id,
            dm_chat_id,
            spare: Default::default(),
        };
        bridge.start().await
    } else {
        let bridge = CodexBridge {
            dir,
            folder,
            owner,
            owner_user_id,
            bot_user_id,
            dm_chat_id,
            spare: Default::default(),
        };
        bridge.start().await
    };
    eprintln!("serving");
    let until = tokio::time::Instant::now() + Duration::from_secs(45 * 60);
    while !path("INLINE_V2_E2E_STOP").exists() && tokio::time::Instant::now() < until {
        assert!(!running.is_finished(), "the bridge ended by itself");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let _ = stop.send(());
    running.await.unwrap().unwrap();
}

/// Every message of a chat, oldest first: (id, sender, time, text).
async fn chat_messages(owner: &InlineClient, chat_id: i64) -> Vec<(i64, i64, i64, String)> {
    let page = owner
        .history(HistoryRequest {
            chat_id: InlineId::new(chat_id),
            limit: Some(100),
            before_message_id: None,
            after_message_id: None,
        })
        .await
        .unwrap();
    let mut messages: Vec<_> = page
        .messages
        .into_iter()
        .map(|message| {
            let text = match message.content {
                MessageContent::Text { text } => text,
                other => format!("{other:?}"),
            };
            (
                message.message_id.get(),
                message.sender_id.get(),
                message.timestamp,
                text,
            )
        })
        .collect();
    messages.sort_by_key(|message| message.0);
    messages
}

/// Runs one turn on a Codex thread outside Inline, over `codex app-server`
/// as the Codex app does (no Inline client id or envelope), and returns the
/// thread's id.
async fn codex_turn_outside_inline(
    folder: &std::path::Path,
    resume: Option<&str>,
    text: &str,
) -> String {
    use tokio::process::Command;
    let mut child = Command::new(which_codex())
        .arg("app-server")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut next_id = 0;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(90);
    macro_rules! call {
        ($method:expr, $params:expr) => {{
            next_id += 1;
            let id = next_id;
            let line = json!({"jsonrpc": "2.0", "id": id, "method": $method, "params": $params});
            stdin.write_all(format!("{line}\n").as_bytes()).await.unwrap();
            loop {
                let line = tokio::time::timeout_at(deadline, lines.next_line())
                    .await
                    .expect("codex answered in time")
                    .unwrap()
                    .expect("codex app-server kept running");
                let message: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
                if message.get("id") == Some(&json!(id)) {
                    assert!(message.get("error").is_none(), "{} failed: {message}", $method);
                    break message["result"].clone();
                }
            }
        }};
    }
    call!(
        "initialize",
        json!({"clientInfo": {"name": "e2e-outside", "version": "0"}})
    );
    stdin
        .write_all(format!("{}\n", json!({"jsonrpc": "2.0", "method": "initialized"})).as_bytes())
        .await
        .unwrap();
    let thread = match resume {
        Some(id) => call!("thread/resume", json!({"threadId": id, "cwd": folder})),
        None => call!("thread/start", json!({"cwd": folder})),
    };
    let thread_id = thread["thread"]["id"]
        .as_str()
        .expect("a thread id")
        .to_owned();
    call!(
        "turn/start",
        json!({"threadId": thread_id, "input": [{"type": "text", "text": text}]})
    );
    loop {
        let line = tokio::time::timeout_at(deadline, lines.next_line())
            .await
            .expect("the outside turn finished in time")
            .unwrap()
            .expect("codex app-server kept running");
        let message: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
        if message.get("method") == Some(&json!("turn/completed")) {
            break;
        }
    }
    drop(stdin);
    let _ = child.kill().await;
    thread_id
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the server side of the bridge v2 end-to-end test"]
async fn codex_opens_a_session_from_the_machine() {
    let _ = env_logger::builder()
        .is_test(true)
        .parse_filters("inline::bridge::v2=debug,inline_client=info")
        .try_init();
    let bot_user_id: i64 = env("INLINE_V2_E2E_BOT_USER_ID").parse().unwrap();
    let owner_user_id: i64 = env("INLINE_V2_E2E_OWNER_USER_ID").parse().unwrap();
    let dm_chat_id: i64 = env("INLINE_V2_E2E_DM_CHAT_ID").parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let folder = std::fs::canonicalize(dir.path()).unwrap().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    // The bridge lists a second folder (see CodexBridge::start_with).
    std::fs::create_dir_all(dir.path().join("other-project")).unwrap();
    let (model, base_url) = FakeModel::start(vec![
        // The turn taken outside Inline, before the import: a command, then
        // the answer.
        json!({"type": "function_call", "call_id": "call-ls", "name": "exec_command",
            "arguments": json!({"cmd": "ls", "workdir": folder.display().to_string()}).to_string()}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "**E2E_OUTSIDE_ANSWER** fixed"}]}),
        // The first turn in Inline.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_LIVE_ANSWER"}]}),
        // Another turn outside Inline, after the import.
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_OUTSIDE_LATER"}]}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_LIVE_AGAIN"}]}),
    ])
    .await;
    let codex_home = dir.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    std::fs::write(
        codex_home.join("config.toml"),
        format!(
            "model_provider = \"inline_e2e\"\nmodel = \"gpt-5\"\napproval_policy = \"never\"\n\
             sandbox_mode = \"read-only\"\nthread_unload_delay_secs = 1\n\n[model_providers.inline_e2e]\nname = \"Inline E2E\"\n\
             base_url = \"{base_url}\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n\
             supports_websockets = false\n"
        ),
    )
    .unwrap();
    // SAFETY: set before Codex starts.
    unsafe { isolate_codex(&codex_home) };

    // 1. A session made outside Inline.
    let before = chrono::Utc::now().timestamp();
    let thread =
        codex_turn_outside_inline(&folder, None, "E2E_OUTSIDE_PROMPT fix the parser").await;
    eprintln!("outside thread {thread}");

    let owner = client(dir.path(), "owner", &env("INLINE_V2_E2E_OWNER_TOKEN")).await;
    let bridge = CodexBridge {
        dir: dir.path().to_path_buf(),
        folder: folder.clone(),
        owner: owner.clone(),
        owner_user_id,
        bot_user_id,
        dm_chat_id,
        spare: LatestSpare::default(),
    };
    let (stop, running, _bot) = bridge.start().await;

    // 2. The picker lists it; its button opens it.
    send(&owner, dm_chat_id, "/sessions").await;
    let texts = wait_for(
        &model,
        &owner,
        dm_chat_id,
        bot_user_id,
        "the picker",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("Open a Codex session"))
        },
    )
    .await;
    let (picker, picker_text) = texts
        .iter()
        .find(|(_, text)| text.contains("Open a Codex session"))
        .cloned()
        .unwrap();
    assert!(picker_text.contains("E2E_OUTSIDE_PROMPT"), "{picker_text}");
    let open = super::work::action_id(&super::work::ActionData::OpenSession { s: thread.clone() });
    invoke_action(&owner, dm_chat_id, picker, &open)
        .await
        .unwrap();
    let texts = wait_for(
        &model,
        &owner,
        dm_chat_id,
        bot_user_id,
        "the opened thread",
        |texts| texts.iter().any(|(_, text)| text.contains("Opened")),
    )
    .await;
    let opened = texts
        .iter()
        .find(|(_, text)| text.contains("Opened"))
        .unwrap()
        .1
        .clone();
    eprintln!("opened: {opened}");

    // The thread the session opened in.
    let thread_chat = {
        let result = owner
            .connect_agent_session(proto::ConnectAgentSessionInput {
                bot_user_id,
                provider: proto::AgentSessionProvider::Codex as i32,
                instance_ref: "e2e-installation".to_owned(),
                session_ref: thread.clone(),
                ..Default::default()
            })
            .await
            .unwrap();
        match result
            .agent_session
            .unwrap()
            .peer_id
            .unwrap()
            .r#type
            .unwrap()
        {
            proto::peer::Type::Chat(chat) => chat.chat_id,
            other => panic!("unexpected peer {other:?}"),
        }
    };

    // 3. Its whole conversation: the notice, the prompt as the owner, the
    // answer as the bot, at the time they happened.
    let messages = chat_messages(&owner, thread_chat).await;
    eprintln!("imported: {messages:#?}");
    assert!(messages.len() >= 3, "{messages:#?}");
    assert_eq!(messages[0].1, bot_user_id);
    assert!(
        messages[0].3.contains("Imported from Codex"),
        "{messages:#?}"
    );
    assert_eq!(messages[1].1, owner_user_id, "the prompt is the owner's");
    assert!(messages[1].3.contains("E2E_OUTSIDE_PROMPT"));
    assert!(messages[1].2 >= before - 5 && messages[1].2 <= chrono::Utc::now().timestamp());
    assert_eq!(messages[2].1, bot_user_id, "the answer is the bot's");
    assert!(
        messages[2].3.contains("E2E_OUTSIDE_ANSWER"),
        "{messages:#?}"
    );
    assert!(messages[2].3.contains("Ran 1 command"), "{messages:#?}");
    assert!(
        !messages[2].3.contains("**"),
        "Markdown renders: {messages:#?}"
    );

    // Opening it again points at the same thread.
    send(&owner, dm_chat_id, &format!("codex resume {thread}")).await;
    wait_for(
        &model,
        &owner,
        dm_chat_id,
        bot_user_id,
        "already open",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("already has this session"))
        },
    )
    .await;

    // 4. A message in the thread continues the same native session.
    let before_live = model.request_count();
    send(&owner, thread_chat, "E2E_LIVE_PROMPT keep going").await;
    wait_for(
        &model,
        &owner,
        thread_chat,
        bot_user_id,
        "the live answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_LIVE_ANSWER"))
        },
    )
    .await;
    let live_request = model.requests.lock().unwrap()[before_live].clone();
    assert!(
        live_request["input_text"]
            .as_str()
            .unwrap_or("")
            .contains("E2E_OUTSIDE_PROMPT"),
        "the resumed session still has the outside conversation: {live_request:#?}"
    );

    // 5. Inline lets the session go; a turn in Codex comes in on its own.
    send(&owner, thread_chat, "/release").await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    codex_turn_outside_inline(&folder, Some(&thread), "E2E_OUTSIDE_LATER_PROMPT").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let messages = loop {
        let messages = chat_messages(&owner, thread_chat).await;
        // The prompt can come in before its answer.
        if messages
            .iter()
            .any(|message| message.1 == bot_user_id && message.3.contains("E2E_OUTSIDE_LATER"))
        {
            break messages;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the outside turn never synced: {messages:#?}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    eprintln!("caught up: {messages:#?}");
    let live_prompts = messages
        .iter()
        .filter(|message| message.3.contains("E2E_LIVE_PROMPT"))
        .count();
    assert_eq!(
        live_prompts, 1,
        "Inline's own turn is not imported again: {messages:#?}"
    );
    let later = messages
        .iter()
        .position(|message| message.3.contains("E2E_OUTSIDE_LATER_PROMPT"))
        .expect("the outside prompt");
    assert_eq!(messages[later].1, owner_user_id);
    assert!(messages[later + 1].3.contains("E2E_OUTSIDE_LATER"));

    // And the thread goes on after it.
    send(&owner, thread_chat, "E2E_LIVE_AGAIN_PROMPT").await;
    wait_for(
        &model,
        &owner,
        thread_chat,
        bot_user_id,
        "the next live answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_LIVE_AGAIN"))
        },
    )
    .await;
    let _ = stop.send(());
    let _ = running.await;
}

/// A chat's direct child threads, as the owner sees them.
async fn child_threads(owner: &InlineClient, parent: i64) -> Vec<i64> {
    let chats = owner
        .invoke_rpc(
            proto::Method::GetChats,
            proto::rpc_call::Input::GetChats(proto::GetChatsInput {
                include_subthreads: Some(true),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let proto::rpc_result::Result::GetChats(chats) = chats else {
        panic!("unexpected result");
    };
    chats
        .chats
        .iter()
        .filter(|chat| chat.parent_chat_id == Some(parent))
        .map(|chat| chat.id)
        .collect()
}

/// Runs one turn of a Claude Code session outside Inline, as `claude -p`
/// in the bridge's isolated config, and returns the session id.
async fn claude_turn_outside_inline(
    bridge: &ClaudeBridge,
    resume: Option<&str>,
    prompt: &str,
) -> String {
    let id = resume.map_or_else(|| uuid::Uuid::new_v4().to_string(), str::to_owned);
    let mut command = tokio::process::Command::new(which("claude", "INLINE_V2_E2E_CLAUDE"));
    command
        .current_dir(&bridge.folder)
        .arg("-p")
        .arg(prompt)
        .args(["--output-format", "json", "--model", "claude-sonnet-4-5"])
        .args(["--permission-mode", "bypassPermissions"])
        .env("ANTHROPIC_BASE_URL", &bridge.api_base_url)
        .env("ANTHROPIC_API_KEY", "sk-ant-e2e-dummy")
        .env("CLAUDE_CONFIG_DIR", &bridge.config_dir)
        .env("DISABLE_AUTOUPDATER", "1")
        .env("DISABLE_TELEMETRY", "1")
        .env("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
        .env("DISABLE_ERROR_REPORTING", "1")
        .kill_on_drop(true);
    match resume {
        Some(id) => command.args(["--resume", id]),
        None => command.args(["--session-id", &id]),
    };
    let output = tokio::time::timeout(Duration::from_secs(120), command.output())
        .await
        .expect("claude -p finished in time")
        .unwrap();
    assert!(
        output.status.success(),
        "claude -p failed: {}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    id
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the server side of the bridge v2 end-to-end test"]
async fn claude_opens_a_session_from_the_machine() {
    let _ = env_logger::builder()
        .is_test(true)
        .parse_filters("inline::bridge::v2=debug,inline_client=info")
        .try_init();
    let bot_user_id: i64 = env("INLINE_V2_E2E_BOT_USER_ID").parse().unwrap();
    let owner_user_id: i64 = env("INLINE_V2_E2E_OWNER_USER_ID").parse().unwrap();
    let dm_chat_id: i64 = env("INLINE_V2_E2E_DM_CHAT_ID").parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let folder = std::fs::canonicalize(dir.path()).unwrap().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    let api = fake_messages::FakeMessages::start().await;
    let owner = client(dir.path(), "owner", &env("INLINE_V2_E2E_OWNER_TOKEN")).await;
    let config_dir = dir.path().join("claude-config");
    std::fs::create_dir_all(&config_dir).unwrap();
    let bridge = ClaudeBridge {
        dir: dir.path().to_owned(),
        folder: folder.clone(),
        config_dir,
        api_base_url: api.base_url.clone(),
        owner: owner.clone(),
        owner_user_id,
        bot_user_id,
        dm_chat_id,
        spare: LatestSpare::default(),
    };

    // 1. A session made outside Inline: a command, then the answer.
    let before = chrono::Utc::now().timestamp();
    let session = claude_turn_outside_inline(
        &bridge,
        None,
        "E2E_OUTSIDE_PROMPT list the files\n@text E2E_NOTE looking first\n@tool Bash {\"command\": \"ls\", \"description\": \"List files\"}",
    )
    .await;
    eprintln!("outside session {session}");
    let (stop, running, _bot) = bridge.start().await;

    // 2. The owner pastes its resume command in the DM.
    send(&owner, dm_chat_id, &format!("claude --resume {session}")).await;
    let texts = wait_for(
        &api,
        &owner,
        dm_chat_id,
        bot_user_id,
        "the opened thread",
        |texts| texts.iter().any(|(_, text)| text.contains("Opened")),
    )
    .await;
    eprintln!("opened: {texts:?}");
    let thread_chat = {
        let result = owner
            .connect_agent_session(proto::ConnectAgentSessionInput {
                bot_user_id,
                provider: proto::AgentSessionProvider::Claude as i32,
                instance_ref: "e2e-claude".to_owned(),
                session_ref: session.clone(),
                ..Default::default()
            })
            .await
            .unwrap();
        match result
            .agent_session
            .unwrap()
            .peer_id
            .unwrap()
            .r#type
            .unwrap()
        {
            proto::peer::Type::Chat(chat) => chat.chat_id,
            other => panic!("unexpected peer {other:?}"),
        }
    };
    let messages = chat_messages(&owner, thread_chat).await;
    eprintln!("imported: {messages:#?}");
    assert!(
        messages[0].3.contains("Imported from Claude Code"),
        "{messages:#?}"
    );
    assert_eq!(messages[0].1, bot_user_id);
    assert_eq!(messages[1].1, owner_user_id, "the prompt is the owner's");
    assert!(
        messages[1].3.starts_with("E2E_OUTSIDE_PROMPT"),
        "{messages:#?}"
    );
    assert!(messages[1].2 >= before - 5);
    assert_eq!(messages[2].1, bot_user_id);
    // The narration folds under the turn's work; the answer is the message.
    assert!(messages[2].3.contains("FAKE-DONE"), "{messages:#?}");
    assert!(messages[2].3.contains("Ran 1 command"), "{messages:#?}");
    assert!(
        messages[2].3.contains("E2E_NOTE looking first"),
        "{messages:#?}"
    );
    assert!(
        !messages[2].3.contains("<details>"),
        "the fold renders: {messages:#?}"
    );
    let note = messages[2].3.find("E2E_NOTE").unwrap();
    let answer = messages[2].3.find("FAKE-DONE").unwrap();
    assert!(
        note < answer,
        "the notes come before the answer: {messages:#?}"
    );

    // 3. A message in the thread resumes the same session.
    let served_before = api.served().len();
    send(
        &owner,
        thread_chat,
        "E2E_LIVE_PROMPT\n@text E2E_CLAUDE_LIVE",
    )
    .await;
    wait_for(
        &api,
        &owner,
        thread_chat,
        bot_user_id,
        "the live answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_LIVE"))
        },
    )
    .await;
    let resumed = api.served()[served_before..].iter().any(|served| {
        served.body["messages"]
            .to_string()
            .contains("E2E_OUTSIDE_PROMPT")
    });
    assert!(
        resumed,
        "the resumed session still has the outside conversation"
    );

    // 3b. `/fork` continues the conversation in a new thread; this one stays.
    send(&owner, thread_chat, "/fork\n@text E2E_CLAUDE_FORKED").await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let fork = loop {
        if let Some(fork) = child_threads(&owner, thread_chat).await.first().copied() {
            break fork;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "/fork opened no thread"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    let fork_texts = wait_for(
        &api,
        &owner,
        fork,
        bot_user_id,
        "the fork's answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_FORKED"))
        },
    )
    .await;
    assert!(
        fork_texts
            .iter()
            .any(|(_, text)| text.contains("Forked from")),
        "{fork_texts:#?}"
    );
    let forked = api
        .served()
        .iter()
        .rev()
        .find(|served| {
            served.body["messages"]
                .to_string()
                .contains("E2E_CLAUDE_FORKED")
        })
        .map(|served| served.body["messages"].to_string())
        .unwrap();
    assert!(
        forked.contains("E2E_OUTSIDE_PROMPT"),
        "the fork has the conversation"
    );
    let fork_session = owner
        .get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(fork)),
            bot_user_id,
            ..Default::default()
        })
        .await
        .unwrap()
        .connection
        .unwrap()
        .session_ref;
    assert_ne!(fork_session, session, "the fork is its own session");

    // 3c. While Inline still holds the session open, a turn taken elsewhere
    // comes in, and Inline lets its process go so the next message sees it.
    claude_turn_outside_inline(
        &bridge,
        Some(&session),
        "E2E_WHILE_HELD_PROMPT\n@text E2E_WHILE_HELD",
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while !chat_messages(&owner, thread_chat)
        .await
        .iter()
        .any(|message| message.3.contains("E2E_WHILE_HELD_PROMPT"))
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the held-time turn never synced"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let served_before = api.served().len();
    send(&owner, thread_chat, "after\n@text E2E_CLAUDE_SEES_IT").await;
    wait_for(
        &api,
        &owner,
        thread_chat,
        bot_user_id,
        "the answer after the outside turn",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_SEES_IT"))
        },
    )
    .await;
    let saw = api.served()[served_before..].iter().any(|served| {
        served.body["messages"]
            .to_string()
            .contains("E2E_WHILE_HELD_PROMPT")
    });
    assert!(saw, "the next Inline turn knows the turn taken elsewhere");

    // 4. Inline lets it go; a turn in the terminal comes in on its own,
    // and Inline's own turn is not imported again.
    send(&owner, thread_chat, "/release").await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    claude_turn_outside_inline(
        &bridge,
        Some(&session),
        "E2E_OUTSIDE_LATER_PROMPT\n@text E2E_CLAUDE_LATER",
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    let messages = loop {
        let messages = chat_messages(&owner, thread_chat).await;
        if messages
            .iter()
            .any(|message| message.3.contains("E2E_CLAUDE_LATER"))
        {
            break messages;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the outside turn never synced: {messages:#?}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    eprintln!("caught up: {messages:#?}");
    assert_eq!(
        messages
            .iter()
            .filter(|message| message.3.contains("E2E_LIVE_PROMPT"))
            .count(),
        1,
        "{messages:#?}"
    );
    assert_eq!(
        messages
            .iter()
            .filter(|message| message.1 == bot_user_id && message.3.contains("E2E_CLAUDE_LIVE"))
            .count(),
        1,
        "{messages:#?}"
    );
    let later = messages
        .iter()
        .position(|message| message.3.contains("E2E_OUTSIDE_LATER_PROMPT"))
        .unwrap();
    assert_eq!(messages[later].1, owner_user_id);

    // 5. The thread goes on.
    send(&owner, thread_chat, "next\n@text E2E_CLAUDE_AGAIN").await;
    wait_for(
        &api,
        &owner,
        thread_chat,
        bot_user_id,
        "the next live answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_AGAIN"))
        },
    )
    .await;
    let _ = stop.send(());
    let _ = running.await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the server side of the bridge v2 end-to-end test"]
async fn claude_round_trip_through_inline() {
    let _ = env_logger::builder()
        .is_test(true)
        .parse_filters(
            "inline::bridge::v2=debug,inline_agent_driver_claude=debug,inline_client=info",
        )
        .try_init();
    let bot_user_id: i64 = env("INLINE_V2_E2E_BOT_USER_ID").parse().unwrap();
    let owner_user_id: i64 = env("INLINE_V2_E2E_OWNER_USER_ID").parse().unwrap();
    let chat_id: i64 = env("INLINE_V2_E2E_DM_CHAT_ID").parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    let api = fake_messages::FakeMessages::start().await;
    let owner = client(dir.path(), "owner", &env("INLINE_V2_E2E_OWNER_TOKEN")).await;
    // An isolated config and a dummy key against the fake API: no account.
    let config_dir = dir.path().join("claude-config");
    std::fs::create_dir_all(&config_dir).unwrap();
    let bridge = ClaudeBridge {
        dir: dir.path().to_owned(),
        folder: folder.clone(),
        config_dir,
        api_base_url: api.base_url.clone(),
        owner: owner.clone(),
        owner_user_id,
        bot_user_id,
        dm_chat_id: chat_id,
        spare: LatestSpare::default(),
    };
    let (stop, running, bot) = bridge.start().await;

    // 1. A DM message runs a turn and the answer arrives.
    send(&owner, chat_id, "Say hello\n@text E2E_CLAUDE_ONE").await;
    wait_for(
        &api,
        &owner,
        chat_id,
        bot_user_id,
        "the first answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_ONE"))
        },
    )
    .await;

    // 2. Inline tools reach Claude over `mcp_message` and act as the agent.
    send(
        &owner,
        chat_id,
        "Use a tool\n@tool mcp__inline__send_message {\"text\": \"E2E_CLAUDE_TOOL\"}",
    )
    .await;
    wait_for(
        &api,
        &owner,
        chat_id,
        bot_user_id,
        "the tool message",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_TOOL"))
                && texts.iter().any(|(_, text)| text.contains("FAKE-DONE"))
        },
    )
    .await;

    // 3. AskUserQuestion: a one-choice question asks with buttons; Claude
    // also takes an answer of its own, given by replying to the card.
    send(
        &owner,
        chat_id,
        &format!(
            "Ask me\n@tool AskUserQuestion {}",
            json!({"questions": [{"question": "Which color fits?", "header": "Color",
                "multiSelect": false, "options": [
                    {"label": "Red", "description": "Warm"},
                    {"label": "Blue", "description": "Cool"}]}]})
        ),
    )
    .await;
    let (card, _) = wait_card(
        &api,
        &owner,
        chat_id,
        "Which color fits?",
        CardKind::Buttons,
    )
    .await;
    let mut reply = SendTextRequest::new(
        PeerRef::Chat {
            chat_id: InlineId::new(chat_id),
        },
        "Teal",
    );
    reply.reply_to_message_id = Some(InlineId::new(card));
    owner.send_text(reply).await.unwrap();
    wait_for(
        &api,
        &owner,
        chat_id,
        bot_user_id,
        "Claude's answer after the question",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("FAKE-DONE") && text.contains("Teal"))
        },
    )
    .await;

    // 3b. A message sent while Claude works steers it.
    let before = api.conversation_calls().len();
    send(
        &owner,
        chat_id,
        "Slow one\n@sleep 3000\n@text E2E_CLAUDE_SLOW",
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while api.conversation_calls().len() == before {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the slow turn never reached the API"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // Claude may coalesce this steer with the original user's text. Give
    // the fake model a new directive so the earlier @text cannot win.
    send(
        &owner,
        chat_id,
        "E2E_CLAUDE_STEER also this\n@sleep 0\n@text E2E_CLAUDE_AFTER_STEER",
    )
    .await;
    wait_for(
        &api,
        &owner,
        chat_id,
        bot_user_id,
        "the steered reply",
        |texts| {
            // No tool runs, so the steer cuts the slow reply off.
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_AFTER_STEER"))
        },
    )
    .await;

    // 3c. /stop interrupts a running turn; its late reply never appears.
    let before = api.conversation_calls().len();
    send(
        &owner,
        chat_id,
        "Slow two\n@sleep 6000\n@text E2E_CLAUDE_NEVER",
    )
    .await;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while api.conversation_calls().len() == before {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the slow turn never reached the API"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    send(&owner, chat_id, "/stop").await;
    let work_id = owner
        .get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(chat_id)),
            bot_user_id,
            ..Default::default()
        })
        .await
        .unwrap()
        .connection
        .and_then(|connection| connection.agent_session)
        .map(|session| session.id)
        .unwrap();
    wait_idle(&owner, chat_id, work_id).await;
    tokio::time::sleep(Duration::from_secs(7)).await;
    let texts = bot_texts(&owner, chat_id, bot_user_id).await;
    assert!(
        !texts
            .iter()
            .any(|(_, text)| text.contains("E2E_CLAUDE_NEVER")),
        "a stopped Claude turn posted its late reply: {texts:#?}"
    );

    // 4. Asking before Bash: the card carries the command, and the owner's
    // approval runs it.
    send(
        &owner,
        chat_id,
        "Run the check\n@tool Bash {\"command\": \"echo E2E_RAN > ran.txt\", \"description\": \"Write the marker\"}",
    )
    .await;
    let (card, action) = wait_card(&api, &owner, chat_id, "echo E2E_RAN", CardKind::Buttons).await;
    owner
        .invoke_rpc(
            proto::Method::InvokeMessageAction,
            proto::rpc_call::Input::InvokeMessageAction(proto::InvokeMessageActionInput {
                peer_id: Some(super::api::chat_peer(chat_id)),
                message_id: card,
                action_id: action,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    wait_for(
        &api,
        &owner,
        chat_id,
        bot_user_id,
        "the answer after approval",
        |texts| {
            texts
                .iter()
                .filter(|(_, text)| text.contains("FAKE-DONE"))
                .count()
                >= 3
        },
    )
    .await;
    assert_eq!(
        std::fs::read_to_string(folder.join("ran.txt"))
            .unwrap()
            .trim(),
        "E2E_RAN",
        "the approved command ran in the work's folder"
    );

    // 4b. Computer use follows the same mode: looking runs, clicking asks,
    // and the click happens only once the owner approves it.
    send(
        &owner,
        chat_id,
        "Look first\n@tool mcp__computer__snapshot {}",
    )
    .await;
    wait_computer_calls(dir.path(), &["snapshot"]).await;
    send(
        &owner,
        chat_id,
        "Press it\n@tool mcp__computer__click {\"ref\": \"E2E_REF\"}",
    )
    .await;
    let (card, action) = wait_card(&api, &owner, chat_id, "E2E_REF", CardKind::Buttons).await;
    wait_computer_calls(dir.path(), &["snapshot"]).await;
    invoke_action(&owner, chat_id, card, &action).await.unwrap();
    wait_computer_calls(dir.path(), &["snapshot", "click"]).await;

    // 4c. The lasting yes: this click runs, and so does the next one, with
    // no card to answer. Nothing is saved for the project.
    send(
        &owner,
        chat_id,
        "Press it again\n@tool mcp__computer__click {\"ref\": \"E2E_REF_TWO\"}",
    )
    .await;
    let lasting = CardKind::Button("Yes, and don't ask again in this thread");
    let (card, action) = wait_card(&api, &owner, chat_id, "E2E_REF_TWO", lasting).await;
    invoke_action(&owner, chat_id, card, &action).await.unwrap();
    wait_computer_calls(dir.path(), &["snapshot", "click", "click"]).await;
    send(
        &owner,
        chat_id,
        "And again\n@tool mcp__computer__click {\"ref\": \"E2E_REF_THREE\"}",
    )
    .await;
    wait_computer_calls(dir.path(), &["snapshot", "click", "click", "click"]).await;
    assert!(!folder.join(".claude/settings.local.json").exists());

    // 5. /release ends the process and hands the session back.
    send(&owner, chat_id, "/release").await;
    wait_for(
        &api,
        &owner,
        chat_id,
        bot_user_id,
        "the release handoff",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("claude --resume"))
        },
    )
    .await;

    // 6. The bridge restarts on the same store: a message sent while it was
    // down is caught up, and the released session resumes (`--resume`).
    let session_ref = |work: proto::GetAgentSessionResult| {
        work.connection
            .map(|connection| connection.session_ref)
            .unwrap_or_default()
    };
    let lookup = || {
        owner.get_agent_session(proto::GetAgentSessionInput {
            peer_id: Some(super::api::chat_peer(chat_id)),
            bot_user_id,
            ..Default::default()
        })
    };
    let before_restart = session_ref(lookup().await.unwrap());
    let _ = stop.send(());
    let outcome = tokio::time::timeout(Duration::from_secs(20), running).await;
    assert!(
        matches!(outcome, Ok(Ok(Ok(())))),
        "runtime ended cleanly: {outcome:?}"
    );
    drop(bot);
    send(&owner, chat_id, "Back again\n@text E2E_CLAUDE_RESTARTED").await;
    let (stop, running, _bot) = bridge.start().await;
    wait_for(
        &api,
        &owner,
        chat_id,
        bot_user_id,
        "the answer after the restart",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_RESTARTED"))
        },
    )
    .await;
    assert!(!before_restart.is_empty());
    assert_eq!(
        before_restart,
        session_ref(lookup().await.unwrap()),
        "the restarted bridge resumed the same Claude session"
    );
    // The lasting yes from 4c still counts in its thread.
    send(
        &owner,
        chat_id,
        "Press it after the restart\n@tool mcp__computer__click {\"ref\": \"E2E_REF_FOUR\"}",
    )
    .await;
    wait_computer_calls(
        dir.path(),
        &["snapshot", "click", "click", "click", "click"],
    )
    .await;

    // 7. Agent Settings: a model picked there runs the next turn.
    let model_of = |needle: &str| {
        api.conversation_calls()
            .iter()
            .rev()
            .find(|served| served.body.to_string().contains(needle))
            .and_then(|served| served.body["model"].as_str().map(str::to_owned))
    };
    let before = model_of("E2E_CLAUDE_RESTARTED").expect("the last turn's model");
    let settings = owner
        .invoke_rpc(
            proto::Method::RequestBotChatSettings,
            proto::rpc_call::Input::RequestBotChatSettings(proto::RequestBotChatSettingsInput {
                peer_id: Some(super::api::chat_peer(chat_id)),
                bot_user_id,
                version: 1,
                draft: None,
            }),
        )
        .await
        .unwrap();
    let proto::rpc_result::Result::RequestBotChatSettings(settings) = settings else {
        panic!("unexpected result");
    };
    let document = match settings.response.and_then(|response| response.result) {
        Some(proto::bot_chat_settings_response::Result::Document(document)) => document,
        other => panic!("no settings document: {other:?}"),
    };
    let Some(proto::bot_chat_settings_item::Control::Select(select)) = document
        .sections
        .iter()
        .flat_map(|section| &section.items)
        .find(|item| item.id == "agent.model")
        .and_then(|item| item.control.clone())
    else {
        panic!("the document offers a model select: {document:?}");
    };
    let chosen = select
        .options
        .iter()
        .map(|option| option.value.clone())
        .find(|value| value != "__inline_provider_default__" && value != "default")
        .expect("Claude offers another model");
    let invoked = owner
        .invoke_rpc(
            proto::Method::InvokeBotChatSettingsItem,
            proto::rpc_call::Input::InvokeBotChatSettingsItem(
                proto::InvokeBotChatSettingsItemInput {
                    peer_id: Some(super::api::chat_peer(chat_id)),
                    bot_user_id,
                    version: 1,
                    item_id: "agent.model".to_owned(),
                    value: Some(proto::BotChatSettingsValue {
                        value: Some(proto::bot_chat_settings_value::Value::StringValue(
                            chosen.clone(),
                        )),
                    }),
                    document_revision: document.revision.clone(),
                },
            ),
        )
        .await
        .unwrap();
    let proto::rpc_result::Result::InvokeBotChatSettingsItem(invoked) = invoked else {
        panic!("unexpected result");
    };
    assert!(
        matches!(
            invoked.response.and_then(|response| response.result),
            Some(proto::bot_chat_settings_response::Result::Document(_))
        ),
        "the model change was taken"
    );
    send(
        &owner,
        chat_id,
        "On the new model\n@text E2E_CLAUDE_NEW_MODEL",
    )
    .await;
    wait_for(
        &api,
        &owner,
        chat_id,
        bot_user_id,
        "the answer on the new model",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_NEW_MODEL"))
        },
    )
    .await;
    let after = model_of("E2E_CLAUDE_NEW_MODEL").expect("the new turn's model");
    assert_ne!(
        before, after,
        "the turn after choosing {chosen} still ran on {before}"
    );

    // 8. A group thread: joining, the agent learns where it is; its answer
    // replies to the request; in mentions-only mode a plain message comes
    // along as context with the next mention.
    let group = owner
        .create_thread(CreateThreadRequest {
            title: Some("E2E Claude group".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![
                ChatCreateParticipant::from(InlineId::new(owner_user_id)),
                ChatCreateParticipant::from(InlineId::new(bot_user_id)),
            ],
        })
        .await
        .unwrap()
        .chat_id
        .get();
    let mention = |chat: i64, text: &str| {
        let mut request = SendTextRequest::new(
            PeerRef::Chat {
                chat_id: InlineId::new(chat),
            },
            format!("[@Claude](inline://user?id={bot_user_id}) {text}"),
        );
        request.parse_markdown = true;
        request
    };
    let asked = owner
        .send_text(mention(group, "hello group\n@text E2E_CLAUDE_G_ONE"))
        .await
        .unwrap()
        .message_id
        .expect("sent")
        .get();
    let texts = wait_for(
        &api,
        &owner,
        group,
        bot_user_id,
        "the first group answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_G_ONE"))
        },
    )
    .await;
    let _ = texts;
    // Claude streams into progress first; the final answer replaces it.
    wait_reply(&owner, group, bot_user_id, "E2E_CLAUDE_G_ONE", asked).await;
    let joined = api
        .conversation_calls()
        .iter()
        .find(|served| served.body.to_string().contains("E2E_CLAUDE_G_ONE"))
        .map(|served| served.body.to_string())
        .expect("the first group turn");
    assert!(
        joined.contains("E2E Claude group") && joined.contains("Participants:"),
        "the join context names the thread and its people"
    );
    owner
        .invoke_rpc(
            proto::Method::SetAgentParticipation,
            proto::rpc_call::Input::SetAgentParticipation(proto::SetAgentParticipationInput {
                peer_id: Some(super::api::chat_peer(group)),
                bot_user_id,
                mode: proto::AgentParticipationMode::MentionsOnly as i32,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
    let calls_before = api.conversation_calls().len();
    send(&owner, group, "E2E_CLAUDE_PASSIVE for whoever reads this").await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(
        api.conversation_calls().len(),
        calls_before,
        "an unaddressed message in a mentions-only thread woke Claude"
    );
    owner
        .send_text(mention(group, "what did I say?\n@text E2E_CLAUDE_G_TWO"))
        .await
        .unwrap();
    wait_for(
        &api,
        &owner,
        group,
        bot_user_id,
        "the second group answer",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_G_TWO"))
        },
    )
    .await;
    assert!(
        api.conversation_calls().iter().any(|served| {
            let body = served.body.to_string();
            body.contains("E2E_CLAUDE_G_TWO") && body.contains("E2E_CLAUDE_PASSIVE")
        }),
        "the observed message reached Claude as context"
    );

    // 9. A teammate: nothing until the owner grants access, then answered.
    let teammate_id: i64 = env("INLINE_V2_E2E_TEAMMATE_USER_ID").parse().unwrap();
    let teammate = client(dir.path(), "teammate", &env("INLINE_V2_E2E_TEAMMATE_TOKEN")).await;
    let team = owner
        .create_thread(CreateThreadRequest {
            title: Some("E2E Claude team".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![
                ChatCreateParticipant::from(InlineId::new(owner_user_id)),
                ChatCreateParticipant::from(InlineId::new(bot_user_id)),
                ChatCreateParticipant::from(InlineId::new(teammate_id)),
            ],
        })
        .await
        .unwrap()
        .chat_id
        .get();
    let calls_before = api.conversation_calls().len();
    teammate
        .send_text(mention(team, "can you help?\n@text E2E_CLAUDE_NO"))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(
        api.conversation_calls().len(),
        calls_before,
        "a teammate without access reached Claude"
    );
    owner
        .invoke_rpc(
            proto::Method::SetAgentGrant,
            proto::rpc_call::Input::SetAgentGrant(proto::SetAgentGrantInput {
                bot_user_id,
                user_id: teammate_id,
                operations: vec![
                    proto::AgentGrantOperation::Invoke as i32,
                    proto::AgentGrantOperation::Steer as i32,
                ],
                subject: None,
            }),
        )
        .await
        .unwrap();
    teammate
        .send_text(mention(team, "now?\n@text E2E_CLAUDE_TEAMMATE"))
        .await
        .unwrap();
    wait_for(
        &api,
        &owner,
        team,
        bot_user_id,
        "the answer to the teammate",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_TEAMMATE"))
        },
    )
    .await;
    teammate.shutdown().await.unwrap();

    // 10. A group work moves itself into a subthread with Inline's tool; the
    // parent keeps a card and replies there reach the same work.
    let moving = owner
        .create_thread(CreateThreadRequest {
            title: Some("E2E Claude move".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![
                ChatCreateParticipant::from(InlineId::new(owner_user_id)),
                ChatCreateParticipant::from(InlineId::new(bot_user_id)),
            ],
        })
        .await
        .unwrap()
        .chat_id
        .get();
    owner
        .send_text(mention(
            moving,
            "take this to a subthread\n@tool mcp__inline__start_subthread {\"title\": \"E2E Claude sub\"}",
        ))
        .await
        .unwrap();
    wait_for(
        &api,
        &owner,
        moving,
        bot_user_id,
        "the parent card",
        |texts| texts.iter().any(|(_, text)| text.contains("continues in")),
    )
    .await;
    // The tool's result names the subthread; Claude sees it next request.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let subthread = loop {
        let moved = api.served().iter().find_map(|served| {
            let body = served.body.to_string();
            body.match_indices("inline://chat?id=")
                .find_map(|(at, link)| {
                    body[at + link.len()..]
                        .chars()
                        .take_while(char::is_ascii_digit)
                        .collect::<String>()
                        .parse::<i64>()
                        .ok()
                        .filter(|chat| *chat != moving)
                })
        });
        if let Some(chat) = moved {
            break chat;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the work never moved into a subthread"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    send(&owner, subthread, "keep going\n@text E2E_CLAUDE_SUB_REPLY").await;
    wait_for(
        &api,
        &owner,
        subthread,
        bot_user_id,
        "the subthread reply",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_CLAUDE_SUB_REPLY"))
        },
    )
    .await;

    // 11. An @ in a thread it isn't in starts it before the message.
    mention_starts_it(
        &api,
        &owner,
        (owner_user_id, bot_user_id),
        &bridge.spare,
        (
            "started early?\n@text E2E_CLAUDE_MENTIONED",
            "E2E_CLAUDE_MENTIONED",
        ),
    )
    .await;
    // 11b. So does writing a new thread's first message.
    new_thread_starts_it(
        &api,
        &owner,
        (owner_user_id, chat_id),
        &bridge.spare,
        proto::AgentThreadContext {
            bot_user_id,
            agent_id: None,
            configuration: None,
        },
        (
            "started before the thread?\n@text E2E_CLAUDE_NEW_BOX",
            "E2E_CLAUDE_NEW_BOX",
        ),
    )
    .await;

    let _ = stop.send(());
    let outcome = tokio::time::timeout(Duration::from_secs(20), running).await;
    assert!(
        matches!(outcome, Ok(Ok(Ok(())))),
        "runtime ended cleanly: {outcome:?}"
    );
}

/// One run of the bridge for the Claude test, over the shared ledger and the
/// bot's persisted store.
struct ClaudeBridge {
    dir: std::path::PathBuf,
    folder: std::path::PathBuf,
    config_dir: std::path::PathBuf,
    api_base_url: String,
    owner: InlineClient,
    owner_user_id: i64,
    bot_user_id: i64,
    dm_chat_id: i64,
    /// What the latest run keeps open ahead of a message.
    spare: LatestSpare,
}

impl ClaudeBridge {
    async fn start(&self) -> (tokio::sync::oneshot::Sender<()>, Running, InlineClient) {
        let executable = which("claude", "INLINE_V2_E2E_CLAUDE");
        let bot = client(&self.dir, "bot", &env("INLINE_V2_E2E_BOT_TOKEN")).await;
        let tools = Tools::new(ToolsConfig {
            bot: bot.clone(),
            provider: inline_agent_bridge::ProviderId::new("claude").unwrap(),
            bot_user_id: self.bot_user_id,
            owner_user_id: self.owner_user_id,
            agent_name: "Claude".to_owned(),
            folder: self.folder.clone(),
            attachments_dir: self.dir.join("attachments"),
        });
        let mut config = inline_agent_driver_claude::harness::ClaudeHarnessConfig::new(
            executable.clone(),
            env!("CARGO_PKG_VERSION"),
        );
        // No fake API: the machine's own Claude Code, sign-in and sessions
        // (`real_sessions_open_in_inline`).
        let real = self.api_base_url.is_empty();
        config.env = vec![
            (
                "ANTHROPIC_BASE_URL".into(),
                self.api_base_url.clone().into(),
            ),
            ("ANTHROPIC_API_KEY".into(), "sk-ant-e2e-dummy".into()),
            (
                "CLAUDE_CONFIG_DIR".into(),
                self.config_dir.clone().into_os_string(),
            ),
            ("DISABLE_AUTOUPDATER".into(), "1".into()),
            ("DISABLE_TELEMETRY".into(), "1".into()),
            (
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC".into(),
                "1".into(),
            ),
            ("DISABLE_ERROR_REPORTING".into(), "1".into()),
            // Newer Claude Code defers MCP tools behind ToolSearch; the scripted
            // model calls Inline's tools directly.
            ("ENABLE_TOOL_SEARCH".into(), "false".into()),
        ];
        config.model = Some("claude-sonnet-4-5".to_owned());
        // Ask before tools, so approvals become cards.
        config.permission_mode = "default".to_owned();
        if real {
            config.env = vec![("DISABLE_AUTOUPDATER".into(), "1".into())];
            config.model = Some("sonnet".to_owned());
            // A real session in a real folder: it may read, never change.
            config.permission_mode = std::env::var("INLINE_V2_E2E_REAL_PERMISSION")
                .unwrap_or_else(|_| "plan".to_owned());
        }
        config.host_tools = Some(tools.configuration());
        config.stdio_mcp_servers = vec![fake_computer_use(&self.dir)];
        save_permission_default(&self.dir, &config.permission_mode);
        let harness: Arc<dyn HarnessDriver> = Arc::new(
            inline_agent_driver_claude::harness::ClaudeHarness::new(config),
        );
        let mut events = bot.take_lossless_events().unwrap();
        let runtime = Runtime::new(
            V2Config {
                vocabulary: Vocabulary::Claude,
                acp: false,
                agent_name: "Claude".to_owned(),
                installation_id: "e2e-claude".to_owned(),
                owner_user_id: self.owner_user_id,
                bot_user_id: self.bot_user_id,
                bot_username: "e2e_claude_bot".to_owned(),
                dm_chat_id: self.dm_chat_id,
                folder: self.folder.clone(),
                machine_label: "e2e".to_owned(),
                executable_path: Some(executable.display().to_string()),
                accept_messages_after: 0,
                allowlist: Vec::new(),
                ledger_path: self.dir.join("ledger.sqlite"),
                attachments_dir: self.dir.join("attachments"),
            },
            bot.clone(),
            Arc::new(OwnerClient(self.owner.clone())),
            harness,
            Some(tools),
        )
        .unwrap();
        *self.spare.lock().unwrap() = Some(runtime.spare());
        let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
        let running = tokio::spawn(async move {
            runtime
                .run(&mut events, async {
                    let _ = stopped.await;
                })
                .await
                .map_err(|error| error.to_string())
        });
        (stop, running, bot)
    }
}

/// Points Codex at the temporary home and keeps its fake-model requests off
/// any proxy (a system proxy would otherwise get 127.0.0.1 too).
///
/// # Safety
/// Call before other threads read the environment.
unsafe fn isolate_codex(codex_home: &std::path::Path) {
    unsafe {
        std::env::set_var("CODEX_HOME", codex_home);
        std::env::set_var("NO_PROXY", "127.0.0.1,localhost");
        std::env::set_var("no_proxy", "127.0.0.1,localhost");
    }
}

fn which_codex() -> std::path::PathBuf {
    which("codex", "INLINE_V2_E2E_CODEX")
}

fn which(name: &str, override_variable: &str) -> std::path::PathBuf {
    if let Ok(path) = std::env::var(override_variable) {
        return path.into();
    }
    for dir in std::env::var("PATH").unwrap_or_default().split(':') {
        let candidate = std::path::Path::new(dir).join(name);
        if candidate.is_file() {
            return candidate;
        }
    }
    panic!("{name} is not installed");
}

/// The owner opens a subthread from the bot DM, as the app's "New
/// subthread" does (no anchor message), and writes in it. The server then
/// posts its "Started a subthread" card in the DM as the owner. Only the
/// subthread's message is input: the card must not start a second turn in
/// the DM.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs the server side of the bridge v2 end-to-end test"]
async fn codex_subthread_card_starts_no_turn() {
    let _ = env_logger::builder()
        .is_test(true)
        .parse_filters("inline::bridge::v2=debug,inline_client=info")
        .try_init();
    let bot_user_id: i64 = env("INLINE_V2_E2E_BOT_USER_ID").parse().unwrap();
    let owner_user_id: i64 = env("INLINE_V2_E2E_OWNER_USER_ID").parse().unwrap();
    let dm_chat_id: i64 = env("INLINE_V2_E2E_DM_CHAT_ID").parse().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::create_dir_all(dir.path().join("other-project")).unwrap();
    let (model, base_url) = FakeModel::start(vec![
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_SUBTHREAD_ANSWER"}]}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_CARD_TURN"}]}),
    ])
    .await;
    let codex_home = dir.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    std::fs::write(
        codex_home.join("config.toml"),
        format!(
            "model_provider = \"inline_e2e\"\nmodel = \"gpt-5\"\napproval_policy = \"on-request\"\n\
             sandbox_mode = \"read-only\"\n\n[model_providers.inline_e2e]\nname = \"Inline E2E\"\n\
             base_url = \"{base_url}\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n\
             supports_websockets = false\n"
        ),
    )
    .unwrap();
    // SAFETY: set before Codex starts.
    unsafe { isolate_codex(&codex_home) };
    let owner = client(dir.path(), "owner", &env("INLINE_V2_E2E_OWNER_TOKEN")).await;
    let bridge = CodexBridge {
        dir: dir.path().to_path_buf(),
        folder: folder.clone(),
        owner: owner.clone(),
        owner_user_id,
        bot_user_id,
        dm_chat_id,
        spare: LatestSpare::default(),
    };
    let (stop, running, _bot) = bridge.start().await;

    let subthread = owner
        .create_reply_thread(inline_client::CreateReplyThreadRequest {
            parent_chat_id: InlineId::new(dm_chat_id),
            parent_message_id: None,
            title: None,
            description: None,
            emoji: None,
            participants: Vec::new(),
            agent_context: None,
        })
        .await
        .unwrap()
        .chat_id
        .get();
    send(&owner, subthread, "look into the flaky test").await;
    wait_for(
        &model,
        &owner,
        subthread,
        bot_user_id,
        "the answer in the subthread",
        |texts| {
            texts
                .iter()
                .any(|(_, text)| text.contains("E2E_SUBTHREAD_ANSWER"))
        },
    )
    .await;
    // The server's card reaches the DM.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let card =
            chat_messages(&owner, dm_chat_id)
                .await
                .into_iter()
                .any(|(_, sender, _, text)| {
                    sender == owner_user_id && text.starts_with("Started a subthread: ")
                });
        if card {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the server never posted the subthread card in the DM"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    settle(&model).await;
    assert_eq!(
        model.request_count(),
        1,
        "only the subthread's message reached the model: {}",
        model.seen()
    );
    let in_dm = bot_texts(&owner, dm_chat_id, bot_user_id).await;
    assert!(
        !in_dm
            .iter()
            .any(|(_, text)| text.contains("E2E_CARD_TURN") || text.starts_with("Worked for")),
        "the DM got no turn: {in_dm:#?}"
    );

    let _ = stop.send(());
    running.await.unwrap().unwrap();
}

/// Codex and the fake model alone, without Inline: isolates model wiring.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "runs the installed Codex against a local fake model"]
async fn codex_reaches_the_fake_model() {
    use futures_util::StreamExt;
    use inline_agent_bridge::harness::{
        Delivery, Input, InputContent, InputId, OpenMode, OpenSpec, Origin, UserId,
    };
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    let (model, base_url) = FakeModel::start(vec![
        json!({"type": "function_call", "call_id": "call-tool", "namespace": "inline",
            "name": "get_current_context", "arguments": "{}"}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "E2E_ANSWER_ONE"}]}),
    ])
    .await;
    let codex_home = dir.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    std::fs::write(
        codex_home.join("config.toml"),
        format!(
            "model_provider = \"inline_e2e\"\nmodel = \"gpt-5\"\napproval_policy = \"on-request\"\n\
             sandbox_mode = \"read-only\"\nthread_unload_delay_secs = 1\n\n[model_providers.inline_e2e]\nname = \"Inline E2E\"\n\
             base_url = \"{base_url}\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n\
             supports_websockets = false\n"
        ),
    )
    .unwrap();
    // SAFETY: set before Codex starts.
    unsafe { isolate_codex(&codex_home) };
    let harness = inline_agent_driver_codex::harness::CodexHarness::new(
        inline_agent_driver_codex::harness::CodexHarnessConfig {
            launch: inline_agent_driver_codex::CodexLaunchConfig {
                executable: which_codex(),
                ..Default::default()
            },
            source: ExecutableSource::Path,
            pinned_sha256: None,
            bridge_version: env!("CARGO_PKG_VERSION").to_owned(),
            cache_root: dir.path().join("cache"),
        },
    );
    // Inline's tools as Codex dynamic tools, answered by an echo.
    struct Echo;
    impl inline_agent_bridge::HostToolHandler for Echo {
        fn call<'a>(
            &'a self,
            call: inline_agent_bridge::HostToolCall,
        ) -> inline_agent_bridge::HostToolFuture<'a> {
            Box::pin(async move {
                inline_agent_bridge::HostToolResult::success(format!("echo {}", call.tool_name))
            })
        }
    }
    harness.configure_host_tools(inline_agent_bridge::HostToolConfiguration {
        specs: super::tools::specs(),
        handler: Arc::new(Echo),
    });
    let session = harness
        .open(OpenSpec {
            mode: OpenMode::Start,
            folder: folder.clone(),
            settings: Default::default(),
            instructions: None,
            title: None,
            after: None,
            output_mode: Default::default(),
        })
        .await
        .unwrap();
    let mut events = session.events();
    session
        .send(Input {
            id: InputId::new(uuid::Uuid::new_v4().to_string()).unwrap(),
            content: InputContent::text("hello"),
            origin: Origin::Owner { user: UserId(1) },
            delivery: Delivery::Turn,
        })
        .await
        .unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while let Ok(Some(envelope)) = tokio::time::timeout_at(deadline, events.next()).await {
        eprintln!("EVENT {:?}", envelope.event);
        if matches!(
            envelope.event,
            inline_agent_bridge::harness::Event::Turn {
                phase: inline_agent_bridge::harness::TurnPhase::Completed { .. },
                ..
            }
        ) {
            break;
        }
    }
    eprintln!("MODEL SAW {:#?}", model.requests.lock().unwrap());
    assert!(model.request_count() >= 1, "the model was reached");
}

/// Two Codex threads on one app-server connection, without Inline: each gets
/// its own turn events.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "runs the installed Codex against a local fake model"]
async fn codex_two_threads_on_one_connection() {
    use inline_agent_bridge::harness::{
        Delivery, Input, InputContent, InputId, OpenMode, OpenSpec, Origin, UserId,
    };
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("project");
    std::fs::create_dir_all(&folder).unwrap();
    let (model, base_url) = FakeModel::start(vec![
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "ANSWER_A"}]}),
        // A's second turn is interrupted while its reply is held back.
        json!({"_delay_ms": 6000, "type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "ANSWER_A_LATE"}]}),
        json!({"type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "ANSWER_B"}]}),
    ])
    .await;
    let codex_home = dir.path().join("codex-home");
    std::fs::create_dir_all(&codex_home).unwrap();
    std::fs::write(
        codex_home.join("config.toml"),
        format!(
            "model_provider = \"inline_e2e\"\nmodel = \"gpt-5\"\napproval_policy = \"on-request\"\n\
             sandbox_mode = \"read-only\"\n\n[model_providers.inline_e2e]\nname = \"Inline E2E\"\n\
             base_url = \"{base_url}\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n\
             supports_websockets = false\n"
        ),
    )
    .unwrap();
    // SAFETY: set before Codex starts.
    unsafe { isolate_codex(&codex_home) };
    let harness = inline_agent_driver_codex::harness::CodexHarness::new(
        inline_agent_driver_codex::harness::CodexHarnessConfig {
            launch: inline_agent_driver_codex::CodexLaunchConfig {
                executable: which_codex(),
                ..Default::default()
            },
            source: ExecutableSource::Path,
            pinned_sha256: None,
            bridge_version: env!("CARGO_PKG_VERSION").to_owned(),
            cache_root: dir.path().join("cache"),
        },
    );
    let spec = || OpenSpec {
        mode: OpenMode::Start,
        folder: folder.clone(),
        settings: Default::default(),
        instructions: None,
        title: None,
        after: None,
        output_mode: Default::default(),
    };
    let input = |text: &str| Input {
        id: InputId::new(uuid::Uuid::new_v4().to_string()).unwrap(),
        content: InputContent::text(text),
        origin: Origin::Owner { user: UserId(1) },
        delivery: Delivery::Turn,
    };
    let a = harness.open(spec()).await.unwrap();
    let mut a_events = a.events();
    tokio::time::timeout(Duration::from_secs(30), a.send(input("first")))
        .await
        .expect("turn/start A answered")
        .unwrap();
    assert!(
        turn_completed(&mut a_events).await,
        "thread A completed its turn"
    );
    // A's next turn waits on the model; interrupt it, then start B.
    a.send(input("slow")).await.unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while model.request_count() < 2 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "A's slow turn never reached the model"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    a.control(inline_agent_bridge::harness::Op::Interrupt {
        cancel_queued: false,
    })
    .await
    .unwrap();
    assert!(
        turn_completed(&mut a_events).await,
        "A's interrupted turn ended"
    );
    let b = harness.open(spec()).await.unwrap();
    let mut b_events = b.events();
    tokio::time::timeout(Duration::from_secs(30), b.send(input("second")))
        .await
        .expect("turn/start B answered while A is open")
        .unwrap();
    assert!(
        turn_completed(&mut b_events).await,
        "thread B completed its turn"
    );
}

async fn turn_completed(events: &mut inline_agent_bridge::harness::EventStream) -> bool {
    use futures_util::StreamExt;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    while let Ok(Some(envelope)) = tokio::time::timeout_at(deadline, events.next()).await {
        if matches!(
            envelope.event,
            inline_agent_bridge::harness::Event::Turn {
                phase: inline_agent_bridge::harness::TurnPhase::Completed { .. },
                ..
            }
        ) {
            return true;
        }
    }
    false
}

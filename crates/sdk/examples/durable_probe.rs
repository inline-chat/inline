//! Real-server check of session continuity across sockets.
//!
//! Sends `sendMessage` without a `random_id` (so only the server's replay
//! table can stop a second execution), kills the socket right after the bytes
//! leave, reconnects, and counts how many messages with that text exist.
//!
//! - `durable`: one session across sockets; the request goes out again under
//!   its original message ID (`SessionConfig::resend_window`).
//! - `perlink`: today's behaviour, a new session per socket; the caller sends
//!   the request again as a new message.
//!
//! ```text
//! cargo run -p inline-sdk --example durable_probe -- begin <email> [ws-url] [well-known-url]
//! cargo run -p inline-sdk --example durable_probe -- complete <code>
//! cargo run -p inline-sdk --example durable_probe -- run <trials> [kill-delay-ms]
//! ```
//! State (the account's permanent key) lives in `$PROBE_STATE` (a JSON file).

use futures_util::{SinkExt, StreamExt};
use inline_protocol::proto;
use inline_protocol::secure::{InlineApplicationObject, decode_inline_application_object};
use inline_sdk::realtime_v3::{
    InlineProtocolAuthorization, InlineProtocolPublicKey, InlineProtocolV3Connection,
    InlineProtocolV3Options,
};
use inline_session::{
    Event, Input, Instant, Now, OsRng, Output, RequestId, Session, SessionConfig, Start,
};
use prost::Message as _;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio_tungstenite::tungstenite::Message;

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

#[derive(serde::Serialize, serde::Deserialize)]
struct State {
    url: String,
    well_known: String,
    authorization: InlineProtocolAuthorization,
    challenge_id: Option<Vec<u8>>,
    user_id: Option<i64>,
}

fn state_path() -> String {
    std::env::var("PROBE_STATE").unwrap_or_else(|_| "durable-probe.json".into())
}

fn load() -> State {
    serde_json::from_str(&std::fs::read_to_string(state_path()).expect("state file"))
        .expect("state")
}

fn save(state: &State) {
    std::fs::write(state_path(), serde_json::to_string(state).unwrap()).unwrap();
}

fn client_info() -> proto::ClientInfo {
    proto::ClientInfo {
        device_id: Some("netlab-durable-probe".into()),
        client_type: Some("cli".into()),
        client_version: Some("0.0.1".into()),
        os_version: None,
        device_name: Some("netlab probe".into()),
    }
}

/// A monotonic and wall clock pair for the session.
struct Clock(std::time::Instant);

impl Clock {
    fn now(&self) -> Now {
        let mono = Instant::from_millis(self.0.elapsed().as_millis() as u64);
        let unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        Now::new(mono, unix_ms)
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    inline_sdk::tls::ensure_crypto_provider();
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("begin") => begin(&args[1], args.get(2), args.get(3)).await,
        Some("complete") => complete(&args[1]).await,
        Some("restart") => restart().await,
        Some("run") => {
            let trials = args.get(1).map_or(5, |value| value.parse().unwrap());
            let delay = args.get(2).map_or(0, |value| value.parse().unwrap());
            run(trials, delay).await;
        }
        _ => eprintln!(
            "usage: begin <email> [ws-url] [well-known-url] | complete <code> | run <trials> [kill-delay-ms]"
        ),
    }
}

async fn begin(email: &str, url: Option<&String>, well_known: Option<&String>) {
    let url = url
        .cloned()
        .unwrap_or_else(|| "ws://localhost:8000/realtime/v3".into());
    let well_known = well_known
        .cloned()
        .unwrap_or_else(|| "http://localhost:8000/.well-known/inline-protocol".into());
    let keys = ring(&well_known).await;
    let mut connection =
        InlineProtocolV3Connection::connect(InlineProtocolV3Options::permanent(&url, keys))
            .await
            .unwrap();
    let challenge = connection
        .auth_begin(proto::AuthBeginRequest {
            identifier: Some(proto::auth_begin_request::Identifier::Email(email.into())),
            client: Some(client_info()),
        })
        .await
        .unwrap();
    save(&State {
        url,
        well_known,
        authorization: connection.authorization(),
        challenge_id: Some(challenge.challenge_id),
        user_id: None,
    });
    println!("code sent to {email}");
}

async fn ring(well_known: &str) -> Vec<inline_protocol::secure::handshake::RsaPublicKey> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Ring {
        rsa_public_key_ring: Vec<InlineProtocolPublicKey>,
    }
    let ring: Ring = reqwest::get(well_known)
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    ring.rsa_public_key_ring
        .into_iter()
        .map(|key| key.try_into().unwrap())
        .collect()
}

async fn complete(code: &str) {
    let mut state = load();
    let mut connection = InlineProtocolV3Connection::connect(InlineProtocolV3Options::reconnect(
        &state.url,
        state.authorization.clone(),
    ))
    .await
    .unwrap();
    let completed = connection
        .auth_complete(proto::AuthCompleteRequest {
            challenge_id: state.challenge_id.take().unwrap(),
            code: code.into(),
            invite_code: None,
            time_zone: None,
        })
        .await
        .unwrap();
    let Some(proto::auth_complete_result::State::Authorized(authorized)) = completed.state else {
        panic!("not authorized: {completed:?}");
    };
    state.user_id = authorized.user.map(|user| user.id);
    // Sessions run on a temporary key bound to the permanent one, as clients do.
    let permanent = connection.authorization();
    let options = InlineProtocolV3Options {
        temporary: true,
        ..InlineProtocolV3Options::permanent(&state.url, ring(&state.well_known).await)
    };
    let mut temporary = InlineProtocolV3Connection::connect(options).await.unwrap();
    temporary.bind_temporary(&permanent).await.unwrap();
    state.authorization = temporary.authorization();
    save(&state);
    println!("signed in as user {:?}", state.user_id);
}

fn rpc(method: proto::Method, input: proto::rpc_call::Input) -> Vec<u8> {
    proto::RealtimeV3Request {
        body: Some(proto::realtime_v3_request::Body::Rpc(proto::RpcCall {
            method: method as i32,
            input: Some(input),
        })),
    }
    .encode_to_vec()
}

fn self_peer() -> proto::InputPeer {
    proto::InputPeer {
        r#type: Some(proto::input_peer::Type::Self_(proto::InputPeerSelf {})),
    }
}

/// Sends everything the session has queued; returns its events.
async fn flush(session: &mut Session, socket: &mut Socket) -> (Vec<Event>, Option<Instant>) {
    let mut events = Vec::new();
    loop {
        match session.poll_output() {
            Output::Transmit(transmit) => {
                let _ = socket.send(Message::Binary(transmit.bytes.into())).await;
            }
            Output::Event(event) => events.push(event),
            Output::Timeout(deadline) => return (events, deadline),
        }
    }
}

/// Drives the session on `socket` until `id` has an outcome (or a deadline).
async fn await_result(
    session: &mut Session,
    socket: &mut Socket,
    clock: &Clock,
    id: RequestId,
) -> Result<Vec<u8>, String> {
    let give_up = std::time::Instant::now() + Duration::from_secs(90);
    loop {
        let (events, deadline) = flush(session, socket).await;
        for event in events {
            match event {
                Event::Result { id: done, body } if done == id => return Ok(body),
                Event::Released {
                    id: done,
                    transmitted,
                } if done == id => {
                    return Err(format!("released (transmitted {transmitted})"));
                }
                Event::Closed(reason) => return Err(format!("closed {reason:?}")),
                _ => {}
            }
        }
        let wait = deadline
            .map(|at| {
                Duration::from_millis(at.as_millis().saturating_sub(clock.now().mono.as_millis()))
            })
            .unwrap_or(Duration::from_secs(5))
            .min(Duration::from_secs(5));
        if std::time::Instant::now() > give_up {
            return Err("gave up".into());
        }
        tokio::select! {
            frame = socket.next() => match frame {
                Some(Ok(Message::Binary(bytes))) => session.handle_input(Input::Frame(clock.now(), &bytes)),
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(format!("socket {error}")),
                None => return Err("socket closed".into()),
            },
            _ = tokio::time::sleep(wait) => session.handle_input(Input::Timeout(clock.now())),
        }
    }
}

fn decode(body: &[u8]) -> Option<proto::RealtimeV3Response> {
    match decode_inline_application_object(body).ok()? {
        InlineApplicationObject::Result(payload) => {
            proto::RealtimeV3Response::decode(payload.as_slice()).ok()
        }
        _ => None,
    }
}

async fn count_messages(
    session: &mut Session,
    socket: &mut Socket,
    clock: &Clock,
    text: &str,
) -> usize {
    let request = rpc(
        proto::Method::GetChatHistory,
        proto::rpc_call::Input::GetChatHistory(proto::GetChatHistoryInput {
            peer_id: Some(self_peer()),
            limit: Some(100),
            ..Default::default()
        }),
    );
    let id = session.invoke(&request, clock.now()).unwrap();
    let body = await_result(session, socket, clock, id)
        .await
        .expect("history");
    let response = decode(&body);
    let Some(proto::realtime_v3_response::Body::RpcResult(result)) =
        response.clone().and_then(|response| response.body)
    else {
        panic!(
            "history: unexpected response {response:?} raw {:?}",
            &body[..body.len().min(64)]
        );
    };
    let Some(proto::rpc_result::Result::GetChatHistory(history)) = result.result else {
        panic!("history: {result:?}");
    };
    history
        .messages
        .iter()
        .filter(|message| message.message.as_deref() == Some(text))
        .count()
}

async fn connect(url: &str) -> Socket {
    // The server admits 60 upgrades per IP per minute; wait it out.
    for attempt in 0..30 {
        match tokio_tungstenite::connect_async(url).await {
            Ok((socket, _)) => return socket,
            Err(error) if attempt < 29 => {
                eprintln!("connect: {error}; retrying");
                tokio::time::sleep(Duration::from_secs(5)).await;
            }
            Err(error) => panic!("connect: {error}"),
        }
    }
    unreachable!()
}

async fn run(trials: usize, kill_delay_ms: u64) {
    let state = load();
    let clock = Clock(std::time::Instant::now());
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    for mode in ["perlink", "durable"] {
        let mut copies = Vec::new();
        let mut outcomes = Vec::new();
        for trial in 0..trials {
            let durable = mode == "durable";
            let config = SessionConfig {
                resend_window: durable.then_some(SessionConfig::DURABLE_RESEND_WINDOW),
                ..SessionConfig::default()
            };
            let start = Start::Resume(Box::new(state.authorization.clone().into()));
            let mut session =
                Session::new(config.clone(), start, clock.now(), Box::new(OsRng)).unwrap();
            let mut socket = connect(&state.url).await;
            flush(&mut session, &mut socket).await;

            let text = format!("netlab {mode} {nonce}-{trial}");
            let request = rpc(
                proto::Method::SendMessage,
                proto::rpc_call::Input::SendMessage(proto::SendMessageInput {
                    peer_id: Some(self_peer()),
                    message: Some(text.clone()),
                    random_id: None,
                    ..Default::default()
                }),
            );
            let id = session.invoke(&request, clock.now()).unwrap();
            flush(&mut session, &mut socket).await;
            if kill_delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(kill_delay_ms)).await;
            }
            // The socket dies with the request in flight: no close frame, no answer.
            drop(socket);
            session.handle_input(Input::LinkClosed(clock.now()));

            let mut socket = connect(&state.url).await;
            let outcome = if durable {
                session.attach(clock.now()).unwrap();
                await_result(&mut session, &mut socket, &clock, id).await
            } else {
                // The old session released it as possibly run; a caller that
                // retries sends it again as a new message in a new session.
                let start = Start::Resume(Box::new(state.authorization.clone().into()));
                session = Session::new(config, start, clock.now(), Box::new(OsRng)).unwrap();
                flush(&mut session, &mut socket).await;
                let retry = session.invoke(&request, clock.now()).unwrap();
                await_result(&mut session, &mut socket, &clock, retry).await
            };
            let mut outcome = outcome;
            let mut notes = Vec::new();
            // 503: rejected before execution (cached under that ID): it never
            // ran, so send it again as a new message.
            while let Ok(body) = &outcome {
                match inline_protocol::secure::decode_rpc_error_code(body)
                    .ok()
                    .flatten()
                {
                    Some(503) => {
                        notes.push("503");
                        let again = session.invoke(&request, clock.now()).unwrap();
                        outcome = await_result(&mut session, &mut socket, &clock, again).await;
                    }
                    Some(code) => {
                        notes.push(if code == 504 { "504" } else { "error" });
                        break;
                    }
                    None => break,
                }
            }
            outcomes.push(match &outcome {
                Ok(_) => format!(
                    "ok{}",
                    if notes.is_empty() {
                        String::new()
                    } else {
                        format!("({})", notes.join(","))
                    }
                ),
                Err(error) => error.clone(),
            });
            tokio::time::sleep(Duration::from_millis(300)).await;
            copies.push(count_messages(&mut session, &mut socket, &clock, &text).await);
        }
        println!(
            "{mode:8} kill after {kill_delay_ms:>3} ms: copies per send {copies:?} outcomes {outcomes:?}"
        );
    }
}

/// One durable send whose socket dies mid-flight, then the server restarts
/// (the operator does it when told) before the client reconnects.
async fn restart() {
    let state = load();
    let clock = Clock(std::time::Instant::now());
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let config = SessionConfig {
        resend_window: Some(SessionConfig::DURABLE_RESEND_WINDOW),
        ..SessionConfig::default()
    };
    let start = Start::Resume(Box::new(state.authorization.clone().into()));
    let mut session = Session::new(config, start, clock.now(), Box::new(OsRng)).unwrap();
    let mut socket = connect(&state.url).await;
    flush(&mut session, &mut socket).await;
    let text = format!("netlab restart {nonce}");
    let request = rpc(
        proto::Method::SendMessage,
        proto::rpc_call::Input::SendMessage(proto::SendMessageInput {
            peer_id: Some(self_peer()),
            message: Some(text.clone()),
            random_id: None,
            ..Default::default()
        }),
    );
    let id = session.invoke(&request, clock.now()).unwrap();
    flush(&mut session, &mut socket).await;
    tokio::time::sleep(Duration::from_millis(15)).await;
    drop(socket);
    session.handle_input(Input::LinkClosed(clock.now()));
    let go = format!("{}.go", state_path());
    let _ = std::fs::remove_file(&go);
    println!("RESTART THE SERVER NOW, then create {go}");
    while std::fs::metadata(&go).is_err() {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let mut socket = connect(&state.url).await;
    session.attach(clock.now()).unwrap();
    let outcome = await_result(&mut session, &mut socket, &clock, id).await;
    println!(
        "after restart, durable resend: {:?}",
        outcome.as_ref().map(|_| "result")
    );
}

//! End-to-end checks of the V3 runtime: the real WebSocket connection and
//! multiplexed session against the in-process server from `inline-session`,
//! served over a local socket.

use futures_util::{SinkExt, StreamExt};
use inline_protocol::proto;
use inline_protocol::secure::auth_key_id;
use inline_sdk::{
    InlineProtocolAuthorization, InlineProtocolV3Connection, InlineProtocolV3Error,
    InlineProtocolV3Options, RealtimeError, RealtimeEvent,
};
use inline_session::testing::{FakeServer, Request};
use inline_session::{Authorization, Rng, SeededRng};
use prost::Message;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;

#[derive(Clone, Copy, Default)]
struct Script {
    /// Reject the first invoke with a time error (16) before answering.
    reject_first: bool,
    /// Push one update after every answer.
    push_after_reply: bool,
    /// Close the socket instead of answering writes.
    drop_writes: bool,
}

fn authorization() -> InlineProtocolAuthorization {
    let mut key = [0_u8; 256];
    SeededRng::new(42).fill(&mut key);
    InlineProtocolAuthorization {
        key,
        key_id: auth_key_id(&key).unwrap(),
        server_salt: 0x5151,
        temporary: false,
        expires_at: None,
    }
}

fn unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64
}

fn get_me_response() -> Vec<u8> {
    proto::RealtimeV3Response {
        body: Some(proto::realtime_v3_response::Body::RpcResult(
            proto::RpcResult {
                req_msg_id: 0,
                result: Some(proto::rpc_result::Result::GetMe(proto::GetMeResult {
                    user: Some(proto::User {
                        id: 7,
                        ..Default::default()
                    }),
                })),
            },
        )),
    }
    .encode_to_vec()
}

fn update_payload() -> Vec<u8> {
    proto::RealtimeV3Update {
        message: Some(proto::ServerMessage {
            payload: Some(proto::server_message::Payload::Update(
                proto::UpdatesPayload {
                    updates: vec![proto::Update {
                        seq: Some(1),
                        date: Some(1),
                        ..Default::default()
                    }],
                },
            )),
        }),
    }
    .encode_to_vec()
}

/// Serves one connection with the fake server and returns its URL.
async fn serve(script: Script) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/realtime/v3", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        let mut server = FakeServer::new(authorization().into(), None);
        let mut rejected = false;
        while let Some(Ok(message)) = socket.next().await {
            let WsMessage::Binary(frame) = message else {
                continue;
            };
            let now = unix_ms();
            for received in server.receive(&frame, now) {
                let Request::Invoke(payload) = &received.request else {
                    continue;
                };
                let request = proto::RealtimeV3Request::decode(payload.as_slice()).unwrap();
                let write = matches!(
                    &request.body,
                    Some(proto::realtime_v3_request::Body::Rpc(rpc))
                        if rpc.method == proto::Method::SendMessage as i32
                );
                if script.drop_writes && write {
                    let _ = socket.close(None).await;
                    return;
                }
                if script.reject_first && !rejected {
                    rejected = true;
                    server.bad_msg(received.message_id, received.sequence_number, 16, now);
                    continue;
                }
                server.reply(received.message_id, &get_me_response(), now);
                if script.push_after_reply {
                    server.push_update(&update_payload(), now);
                }
            }
            for frame in server.take_frames() {
                if socket.send(WsMessage::Binary(frame.into())).await.is_err() {
                    return;
                }
            }
        }
    });
    url
}

async fn connect(script: Script) -> InlineProtocolV3Connection {
    let url = serve(script).await;
    let mut options = InlineProtocolV3Options::reconnect(url, authorization());
    options.request_timeout = Duration::from_secs(5);
    InlineProtocolV3Connection::connect(options).await.unwrap()
}

#[tokio::test]
async fn a_serialized_call_round_trips() {
    let mut connection = connect(Script::default()).await;
    let me = connection.call(proto::GetMeInput {}).await.unwrap();
    assert_eq!(me.user.unwrap().id, 7);
    assert!(inline_sdk::inline_protocol_server_time_offset_millis().is_some());
}

#[tokio::test]
async fn a_time_rejection_is_resent_transparently() {
    let mut connection = connect(Script {
        reject_first: true,
        ..Script::default()
    })
    .await;
    let me = connection.call(proto::GetMeInput {}).await.unwrap();
    assert_eq!(me.user.unwrap().id, 7);
}

#[tokio::test]
async fn the_multiplexed_session_answers_calls_and_delivers_updates() {
    let connection = connect(Script {
        push_after_reply: true,
        ..Script::default()
    })
    .await;
    let session = connection.into_session();
    let mut events = session.subscribe();
    let (a, b) = tokio::join!(
        session.call(proto::GetMeInput {}),
        session.call(proto::GetMeInput {})
    );
    assert_eq!(a.unwrap().user.unwrap().id, 7);
    assert_eq!(b.unwrap().user.unwrap().id, 7);
    let event = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let RealtimeEvent::Updates(updates) = events.recv().await.unwrap() {
                return updates;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(event[0].seq, Some(1));
}

#[tokio::test]
async fn a_write_lost_with_the_socket_is_commit_unknown() {
    let mut connection = connect(Script {
        drop_writes: true,
        ..Script::default()
    })
    .await;
    let error = connection
        .call(proto::SendMessageInput {
            peer_id: Some(proto::InputPeer::default()),
            random_id: Some(1),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert!(
        matches!(error, InlineProtocolV3Error::CommitOutcomeUnknown),
        "{error:?}"
    );
}

#[tokio::test]
async fn a_write_lost_on_the_multiplexed_session_is_commit_unknown() {
    let connection = connect(Script {
        drop_writes: true,
        ..Script::default()
    })
    .await;
    let session = connection.into_session();
    let error = session
        .call(proto::SendMessageInput {
            peer_id: Some(proto::InputPeer::default()),
            random_id: Some(1),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert!(
        matches!(error, RealtimeError::CommitOutcomeUnknown),
        "{error:?}"
    );
}

#[test]
fn authorization_converts_both_ways() {
    let original = authorization();
    let session: Authorization = original.clone().into();
    assert_eq!(InlineProtocolAuthorization::from(session), original);
}

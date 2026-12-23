//! What the client does when its connection drops: whatever was pushed in
//! between is asked for, once, on whichever connection comes next.
//!
//! The real client runs over a real socket against a server that keeps chats
//! as numbered updates and answers discovery the way ours does.

use super::*;
use crate::{ClientStatus, InlineClient, ReconnectPolicy, SqliteStore};
use futures_util::{SinkExt, StreamExt};
use std::collections::BTreeMap;
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc;
use tokio_tungstenite::{accept_async, tungstenite::Message as WsMessage};

/// What happens to a call.
#[derive(Clone, Copy)]
enum Fate {
    /// The connection drops.
    Drop,
    /// It is answered, then the connection drops.
    AnswerAndDrop,
    /// It is never answered.
    Hold,
}

#[derive(Default)]
struct World {
    chats: BTreeMap<i64, Vec<proto::Update>>,
    /// The sync calls of each connection.
    calls: Vec<Vec<&'static str>>,
    /// To each connection: an update, or the end of it.
    links: Vec<mpsc::UnboundedSender<Option<proto::Update>>>,
    /// What happens to the next calls of a kind, or the next sign-ins.
    fates: BTreeMap<&'static str, Vec<Fate>>,
}

#[derive(Clone, Default)]
struct Server(Arc<StdMutex<World>>);

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

fn chat_peer(chat_id: i64) -> Option<proto::Peer> {
    Some(proto::Peer {
        r#type: Some(proto::peer::Type::Chat(proto::PeerChat { chat_id })),
    })
}

impl Server {
    /// Stores a message without telling anyone.
    fn write(&self, chat_id: i64, date: i64) -> proto::Update {
        let mut world = self.0.lock().unwrap();
        let updates = world.chats.entry(chat_id).or_default();
        let seq = updates.len() as i32 + 1;
        let update = proto::Update {
            seq: Some(seq),
            date: Some(date),
            update: Some(proto::update::Update::NewMessage(proto::UpdateNewMessage {
                message: Some(proto::Message {
                    id: i64::from(seq),
                    from_id: 2,
                    chat_id,
                    peer_id: chat_peer(chat_id),
                    message: Some(format!("{chat_id}/{seq}")),
                    date,
                    ..Default::default()
                }),
            })),
        };
        updates.push(update.clone());
        update
    }

    /// Stores a message and pushes it if a connection is open.
    fn send(&self, chat_id: i64) {
        let update = self.write(chat_id, now());
        self.push(Some(update));
    }

    /// Ends the open connection.
    fn cut(&self) {
        self.push(None);
    }

    fn push(&self, message: Option<proto::Update>) {
        for link in &self.0.lock().unwrap().links {
            let _ = link.send(message.clone());
        }
    }

    fn fail_next(&self, call: &'static str, fates: &[Fate]) {
        self.0.lock().unwrap().fates.insert(call, fates.to_vec());
    }

    /// The sync calls of each connection. They go out together, so their
    /// order says nothing.
    fn calls(&self) -> Vec<Vec<&'static str>> {
        let mut calls = self.0.lock().unwrap().calls.clone();
        calls.iter_mut().for_each(|calls| calls.sort_unstable());
        calls
    }

    async fn listen(&self) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = self.clone();
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                tokio::spawn(server.clone().serve(stream));
            }
        });
        format!("ws://{address}/realtime")
    }

    async fn serve(self, stream: TcpStream) {
        use proto::server_protocol_message::Body;
        let Ok(mut socket) = accept_async(stream).await else {
            return;
        };
        let (link, mut pushes) = mpsc::unbounded_channel();
        let connection = {
            let mut world = self.0.lock().unwrap();
            world.links.push(link);
            world.calls.push(Vec::new());
            world.calls.len() - 1
        };
        let mut id = 0;
        let mut drop_after = false;
        while !drop_after {
            let mut out = Vec::new();
            tokio::select! {
                push = pushes.recv() => match push {
                    Some(Some(update)) => out.push(pushed(vec![update])),
                    _ => return,
                },
                frame = socket.next() => {
                    let Some(Ok(frame)) = frame else { return };
                    let WsMessage::Binary(bytes) = frame else { continue };
                    let message = proto::ClientMessage::decode(&*bytes).unwrap();
                    match message.body {
                        Some(proto::client_message::Body::ConnectionInit(_)) => {
                            if self.0.lock().unwrap().fate("sign-in").is_some() {
                                return;
                            }
                            out.push(Body::ConnectionOpen(Default::default()));
                        }
                        Some(proto::client_message::Body::RpcCall(call)) => {
                            let mut world = self.0.lock().unwrap();
                            let (kind, hints, result) = world.answer(call.input.unwrap());
                            if kind != "other" {
                                world.calls[connection].push(kind);
                            }
                            match world.fate(kind) {
                                Some(Fate::Drop) => return,
                                Some(Fate::Hold) => continue,
                                Some(Fate::AnswerAndDrop) => drop_after = true,
                                None => {}
                            }
                            if !hints.is_empty() {
                                out.push(pushed(hints));
                            }
                            out.push(Body::RpcResult(proto::RpcResult {
                                req_msg_id: message.id,
                                result: Some(result),
                            }));
                        }
                        _ => {}
                    }
                }
            }
            for body in out {
                id += 1;
                let message = proto::ServerProtocolMessage {
                    id,
                    body: Some(body),
                };
                let frame = WsMessage::Binary(message.encode_to_vec().into());
                if socket.send(frame).await.is_err() {
                    return;
                }
            }
        }
    }
}

impl World {
    fn fate(&mut self, kind: &str) -> Option<Fate> {
        let fates = self.fates.get_mut(kind)?;
        (!fates.is_empty()).then(|| fates.remove(0))
    }

    fn answer(
        &self,
        input: proto::rpc_call::Input,
    ) -> (&'static str, Vec<proto::Update>, proto::rpc_result::Result) {
        match input {
            // Without a date the server gives a checkpoint and names no chat.
            // With one it names each chat that changed since.
            proto::rpc_call::Input::GetUpdatesState(input) => {
                let hints: Vec<_> = self
                    .chats
                    .iter()
                    .filter(|(_, updates)| {
                        let changed = updates.last().and_then(|update| update.date);
                        input.date.is_some_and(|date| changed >= Some(date))
                    })
                    .map(|(chat_id, updates)| proto::Update {
                        update: Some(proto::update::Update::ChatHasNewUpdates(
                            proto::UpdateChatHasNewUpdates {
                                chat_id: *chat_id,
                                update_seq: updates.len() as i32,
                                peer_id: chat_peer(*chat_id),
                            },
                        )),
                        ..Default::default()
                    })
                    .collect();
                let state = proto::GetUpdatesStateResult {
                    date: now(),
                    updates_found: Some(!hints.is_empty()),
                    seq: Some(0),
                };
                (
                    "state",
                    hints,
                    proto::rpc_result::Result::GetUpdatesState(state),
                )
            }
            proto::rpc_call::Input::GetUpdates(input) => {
                let bucket = input.bucket.and_then(|bucket| bucket.r#type);
                let (kind, updates, seq) = match bucket {
                    Some(proto::update_bucket::Type::Chat(chat)) => {
                        let chat_id = test_chat_id(chat.peer_id);
                        let all = &self.chats[&chat_id];
                        let start = input.start_seq as usize;
                        ("chat", all[start..].to_vec(), all.len() as i64)
                    }
                    _ => ("user", Vec::new(), 0),
                };
                let kind_of_result = if updates.is_empty() {
                    proto::get_updates_result::ResultType::Empty
                } else {
                    proto::get_updates_result::ResultType::Slice
                };
                let page = proto::GetUpdatesResult {
                    updates,
                    seq,
                    date: now(),
                    r#final: Some(true),
                    result_type: kind_of_result as i32,
                    ..Default::default()
                };
                (
                    kind,
                    Vec::new(),
                    proto::rpc_result::Result::GetUpdates(page),
                )
            }
            _ => (
                "other",
                Vec::new(),
                proto::rpc_result::Result::GetMe(Default::default()),
            ),
        }
    }
}

fn test_chat_id(peer: Option<proto::InputPeer>) -> i64 {
    match peer.and_then(|peer| peer.r#type) {
        Some(proto::input_peer::Type::Chat(chat)) => chat.chat_id,
        other => panic!("not a chat: {other:?}"),
    }
}

fn pushed(updates: Vec<proto::Update>) -> proto::server_protocol_message::Body {
    proto::server_protocol_message::Body::Message(proto::ServerMessage {
        payload: Some(proto::server_message::Payload::Update(
            proto::UpdatesPayload { updates },
        )),
    })
}

fn credential() -> AuthCredential {
    AuthCredential::AccessToken {
        token: AuthToken::try_new("test").unwrap(),
    }
}

/// A store that has synced before: what comes now is news.
async fn synced_store() -> SqliteStore {
    let store = SqliteStore::open_in_memory().unwrap();
    store
        .save_session(StoredSession {
            auth: credential(),
            account_namespace: Some("one".to_owned()),
        })
        .await
        .unwrap();
    store
        .save_sync_state(SyncState {
            last_sync_date: now() - 60,
        })
        .await
        .unwrap();
    store
}

fn builder(url: String, store: SqliteStore) -> SdkBackendBuilder {
    SdkBackend::builder()
        // Nothing listens here.
        .api_base_url("http://127.0.0.1:9")
        .store(store)
        .realtime_url(url)
}

/// A backend on its own, called as the runner calls it.
async fn synced_backend(server: &Server) -> SdkBackend {
    builder(server.listen().await, synced_store().await)
        .build()
        .unwrap()
}

async fn until(what: &str, done: impl Fn() -> bool) {
    let waiting = async {
        while !done() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), waiting)
        .await
        .unwrap_or_else(|_| panic!("{what} did not happen"));
}

async fn until_called(server: &Server, calls: &[&str]) {
    until("the call", || {
        let called = server.calls().concat();
        calls.iter().all(|call| called.contains(call))
    })
    .await;
    // And answered.
    tokio::time::sleep(Duration::from_millis(50)).await;
}

/// The next batch, as the messages in it.
async fn next(backend: &SdkBackend) -> BackendResult<Vec<(i64, i64)>> {
    let waiting = backend.receive_next_event_deliveries();
    let deliveries = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .expect("it listens and hears nothing")?;
    Ok(deliveries
        .iter()
        .filter_map(|delivery| told(&delivery.event))
        .collect())
}

fn told(event: &ClientEvent) -> Option<(i64, i64)> {
    match event {
        ClientEvent::MessageStored { message } => {
            Some((message.chat_id.get(), message.message_id.get()))
        }
        _ => None,
    }
}

/// Calls it until it has told this many messages. An error only means that
/// the next call catches up.
async fn told_by(backend: &SdkBackend, count: usize) -> Vec<(i64, i64)> {
    let mut messages = Vec::new();
    let calling = async {
        while messages.len() < count {
            messages.extend(next(backend).await.unwrap_or_default());
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    let done = tokio::time::timeout(Duration::from_secs(15), calling).await;
    messages.sort_unstable();
    assert!(done.is_ok(), "told only {messages:?}");
    messages
}

/// Waits for the first connection, then holds up everything that stores.
async fn opened_and_busy(backend: &SdkBackend) -> tokio::sync::OwnedRwLockWriteGuard<()> {
    while backend.realtime.lock().await.is_none() {
        tokio::task::yield_now().await;
    }
    backend.account_writes.clone().write_owned().await
}

/// Cuts the backend's connection. A busy backend does not notice.
async fn cut(server: &Server, backend: &SdkBackend) {
    let connection = backend.realtime.lock().await.clone().unwrap();
    server.cut();
    until("the end of the connection", || connection.is_closed()).await;
}

/// Cuts the backend's connection and has a request open the next one.
async fn replace_connection(server: &Server, backend: &SdkBackend) -> tokio::task::JoinHandle<()> {
    let connections = server.calls().len();
    cut(server, backend).await;
    let backend = backend.clone();
    let request = tokio::spawn(async move {
        let get_me = proto::rpc_call::Input::GetMe(Default::default());
        backend
            .invoke_rpc(proto::Method::GetMe, get_me)
            .await
            .unwrap();
    });
    until("the next connection", || server.calls().len() > connections).await;
    request
}

/// The backend under the real runner, with everything it was told.
struct Running {
    server: Server,
    backend: SdkBackend,
    client: InlineClient,
    told: Arc<StdMutex<Vec<(i64, i64)>>>,
}

fn run(server: &Server, backend: SdkBackend) -> Running {
    let client = InlineClient::builder()
        .backend(backend.clone())
        .reconnect_policy(ReconnectPolicy {
            initial_delay: Duration::from_millis(50),
            jitter_percent: 0,
            ..ReconnectPolicy::default()
        })
        .build()
        .spawn();
    let mut events = client.take_lossless_events().unwrap();
    let heard = Arc::new(StdMutex::new(Vec::new()));
    let running = Running {
        server: server.clone(),
        backend,
        client,
        told: heard.clone(),
    };
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            heard.lock().unwrap().extend(told(&event));
        }
    });
    running
}

impl Running {
    /// A client that has caught up and waits for the next update.
    async fn start() -> Self {
        let server = Server::default();
        let backend = synced_backend(&server).await;
        Self::start_from(server, backend).await
    }

    async fn start_from(server: Server, backend: SdkBackend) -> Self {
        let running = run(&server, backend);
        running.client.resume_session().await.unwrap();
        running
            .until("the first catch-up", |running| {
                running.server.calls() == [["state", "user"]]
            })
            .await;
        running.rest().await;
        running
    }

    async fn until(&self, what: &str, done: impl Fn(&Self) -> bool) {
        let waiting = async {
            while !done(self) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(10), waiting)
            .await
            .is_err()
        {
            panic!(
                "{what} did not happen; told {:?}, status {:?}, calls {:?}",
                self.told.lock().unwrap(),
                self.client.status(),
                self.server.calls(),
            );
        }
    }

    /// Waits for messages, then a little longer for any that should not come.
    async fn is_told(&self, expected: &[(i64, i64)]) {
        self.until("being told", |running| {
            running.told.lock().unwrap().len() >= expected.len()
        })
        .await;
        self.rest().await;
        let mut told = self.told.lock().unwrap().clone();
        told.sort_unstable();
        assert_eq!(told, expected);
    }

    async fn is_connected(&self) {
        self.until("being connected", |running| {
            running.client.status() == ClientStatus::Connected
        })
        .await;
        self.rest().await;
        assert_eq!(self.client.status(), ClientStatus::Connected);
    }

    /// Several retry delays.
    async fn rest(&self) {
        tokio::time::sleep(Duration::from_millis(250)).await;
    }

    /// The connection drops while the client stores an update, and a message
    /// is sent before it is back.
    async fn drop_while_busy(&self) {
        let busy = self.backend.account_writes.write().await;
        self.server.send(10);
        tokio::time::sleep(Duration::from_millis(50)).await;
        cut(&self.server, &self.backend).await;
        self.server.write(20, now());
        drop(busy);
    }
}

#[tokio::test]
async fn a_message_sent_during_a_drop_arrives_once() {
    let running = Running::start().await;
    running.server.cut();
    running.server.write(20, now());
    running.is_told(&[(20, 1)]).await;
    running.is_connected().await;
    assert_eq!(running.server.calls()[1..], [["chat", "state", "user"]]);
}

/// Nobody listens at that moment, so nobody hears that the connection ended.
#[tokio::test]
async fn a_message_sent_during_a_drop_while_busy_arrives_once() {
    let running = Running::start().await;
    running.drop_while_busy().await;
    running.is_told(&[(10, 1), (20, 1)]).await;
    running.is_connected().await;
    // The same calls as for any other drop.
    assert_eq!(running.server.calls()[1..], [["chat", "state", "user"]]);
}

/// A request that opened the next connection does not listen on it.
#[tokio::test]
async fn a_connection_opened_by_a_request_is_caught_up() {
    let server = Server::default();
    let backend = synced_backend(&server).await;
    server.write(10, now());
    assert_eq!(next(&backend).await.unwrap(), [(10, 1)]);
    let request = replace_connection(&server, &backend).await;
    server.write(20, now());
    request.await.unwrap();

    assert_eq!(told_by(&backend, 1).await, [(20, 1)]);
    // The request's connection was good: there is no third.
    assert_eq!(server.calls()[1..], [["chat", "state", "user"]]);
}

/// The catch-up asks on one connection, fetches the rest on the next, and ends
/// well. What was sent in between was named on neither.
#[tokio::test]
async fn a_connection_replaced_during_a_catch_up_is_caught_up() {
    let server = Server::default();
    let backend = synced_backend(&server).await;
    for chat_id in 10..30 {
        server.write(chat_id, now());
    }
    let catch_up = tokio::spawn({
        let backend = backend.clone();
        async move { next(&backend).await }
    });
    let busy = opened_and_busy(&backend).await;
    until_called(&server, &["state", "chat"]).await;
    server.write(40, now());
    let request = replace_connection(&server, &backend).await;
    drop(busy);
    request.await.unwrap();
    let mut told = catch_up.await.unwrap().unwrap();
    assert!(server.calls()[1].contains(&"chat"), "it went on");

    told.extend(told_by(&backend, 21 - told.len()).await);
    let expected: Vec<_> = (10..30).chain([40]).map(|chat_id| (chat_id, 1)).collect();
    told.sort_unstable();
    assert_eq!(told, expected);
}

/// The chats that changed were named on the connection that is gone.
#[tokio::test]
async fn an_answer_without_its_hints_does_not_count() {
    let server = Server::default();
    let backend = synced_backend(&server).await;
    server.write(10, now());
    assert_eq!(next(&backend).await.unwrap(), [(10, 1)]);
    let connection = backend.connection_number.load(Ordering::Acquire);
    assert!(
        backend
            .capture_state_preceding_updates(connection)
            .await
            .is_ok()
    );
    let request = replace_connection(&server, &backend).await;
    request.await.unwrap();
    let hints = backend.capture_state_preceding_updates(connection).await;
    assert_eq!(hints.unwrap_err().category, ClientErrorCategory::Network);
}

/// A caller cancelled while it opens the next connection leaves none behind,
/// not one that is open and has nobody listening.
#[tokio::test]
async fn a_cancelled_open_does_not_leave_half_a_connection() {
    let server = Server::default();
    let backend = synced_backend(&server).await;
    assert!(next(&backend).await.unwrap().is_empty());
    cut(&server, &backend).await;
    // As a listener does while it waits.
    let listening = backend.realtime_events.clone().lock_owned().await;
    let opening = tokio::spawn({
        let backend = backend.clone();
        async move {
            let session = backend.require_session().await.unwrap();
            let _ = backend.ensure_realtime(&session).await;
        }
    });
    until("the next connection", || server.calls().len() == 2).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    opening.abort();
    assert!(opening.await.unwrap_err().is_cancelled());
    drop(listening);

    server.write(20, now());
    assert_eq!(told_by(&backend, 1).await, [(20, 1)]);
    server.send(30);
    assert_eq!(told_by(&backend, 1).await, [(30, 1)]);
}

/// Too many events at once end the connection, but a sign-out among them is
/// kept for the listener, also when a failed call cleans up after that.
#[tokio::test]
async fn a_late_cleanup_keeps_a_sign_out() {
    let server = Server::default();
    let backend = synced_backend(&server).await;
    assert!(next(&backend).await.unwrap().is_empty());
    let old = backend.realtime.lock().await.clone().unwrap();
    let kept = VecDeque::from([RealtimeEvent::AuthenticationInvalidated]);
    backend.reset_realtime_after_event_overflow(kept).await;
    backend.clear_realtime_if_current(&old).await;
    assert_eq!(backend.queued_realtime_events.lock().await.len(), 1);
}

/// The cleanup after a failed call may run before the next connection opens,
/// before that one is caught up, or after.
#[tokio::test]
async fn late_cleanup_leaves_the_next_connection_alone() {
    for cleanup_at in 0..3 {
        let server = Server::default();
        let backend = synced_backend(&server).await;
        assert!(next(&backend).await.unwrap().is_empty());
        let old = backend.realtime.lock().await.clone().unwrap();
        cut(&server, &backend).await;

        if cleanup_at == 0 {
            backend.clear_realtime_if_current(&old).await;
        }
        let session = backend.require_session().await.unwrap();
        backend.ensure_realtime(&session).await.unwrap();
        if cleanup_at == 1 {
            backend.clear_realtime_if_current(&old).await;
        }
        // Not listened on before it is caught up.
        assert!(next(&backend).await.is_err(), "cleanup at {cleanup_at}");
        assert!(next(&backend).await.unwrap().is_empty());
        let event = RealtimeEvent::Updates(vec![server.write(40, now())]);
        backend.queued_realtime_events.lock().await.push_back(event);
        if cleanup_at == 2 {
            backend.clear_realtime_if_current(&old).await;
        }

        // Kept, and still listening on the same connection.
        assert_eq!(next(&backend).await.unwrap(), [(40, 1)]);
        server.send(41);
        assert_eq!(next(&backend).await.unwrap(), [(41, 1)]);
        assert_eq!(server.calls().len(), 2, "cleanup at {cleanup_at}");
    }
}

#[tokio::test]
async fn a_drop_during_a_catch_up_is_caught_up_too() {
    for lost_call in ["state", "user", "chat"] {
        let running = Running::start().await;
        running
            .server
            .fail_next(lost_call, &[Fate::Drop, Fate::AnswerAndDrop]);
        running.drop_while_busy().await;
        running
            .until("the third connection", |running| {
                running.server.calls().len() >= 3
            })
            .await;
        running.server.send(40);
        running.is_told(&[(10, 1), (20, 1), (40, 1)]).await;
        running.is_connected().await;
    }
}

/// Nothing was missed, so there is nothing to tell but that it is back.
#[tokio::test]
async fn a_quiet_account_does_not_stay_reconnecting() {
    let running = Running::start().await;
    running.server.fail_next("state", &[Fate::Drop, Fate::Drop]);
    running.server.cut();
    running
        .until("the third drop", |running| {
            running.server.calls().len() == 4
        })
        .await;
    running.is_connected().await;
    assert_eq!(running.server.calls().len(), 4);
}

#[tokio::test]
async fn a_failed_start_does_not_stay_reconnecting() {
    let server = Server::default();
    server.fail_next("sign-in", &[Fate::Drop]);
    let running = run(&server, synced_backend(&server).await);
    running.client.resume_session().await.unwrap();
    running
        .until("being offline", |running| {
            running.client.status() == ClientStatus::Reconnecting
        })
        .await;
    running.is_connected().await;
}

/// The old connection is still good and is listened on again.
#[tokio::test]
async fn a_failed_connect_does_not_stay_reconnecting() {
    let server = Server::default();
    let backend = builder(server.listen().await, synced_store().await)
        .enable_realtime_handshake()
        .build()
        .unwrap();
    let running = Running::start_from(server, backend).await;
    running.server.fail_next("sign-in", &[Fate::Drop]);
    let request = ConnectRequest::new(credential()).with_account_namespace("one");
    running.client.connect(request).await.unwrap_err();
    running.is_connected().await;
    running.server.send(20);
    running.is_told(&[(20, 1)]).await;
}

#[tokio::test]
async fn a_catch_up_cancelled_while_it_asks_starts_again() {
    let server = Server::default();
    server.fail_next("state", &[Fate::Hold]);
    cancelled_catch_up_starts_again(server, "state").await;
}

#[tokio::test]
async fn a_catch_up_cancelled_while_it_stores_starts_again() {
    cancelled_catch_up_starts_again(Server::default(), "chat").await;
}

async fn cancelled_catch_up_starts_again(server: Server, last_call: &str) {
    let backend = synced_backend(&server).await;
    server.write(20, now());
    let catch_up = tokio::spawn({
        let backend = backend.clone();
        async move { next(&backend).await }
    });
    let busy = opened_and_busy(&backend).await;
    until_called(&server, &[last_call]).await;
    catch_up.abort();
    assert!(catch_up.await.unwrap_err().is_cancelled());
    drop(busy);
    assert_eq!(next(&backend).await.unwrap(), [(20, 1)]);
}

/// Each new connection comes after a wait of at least 50 ms.
#[tokio::test]
async fn a_connection_that_keeps_dropping_is_not_retried_in_a_spin() {
    let running = Running::start().await;
    running
        .server
        .fail_next("user", &[Fate::AnswerAndDrop; 1_000]);
    let started = tokio::time::Instant::now();
    running.server.cut();
    running
        .until("the sixth connection", |running| {
            running.server.calls().len() >= 6
        })
        .await;
    assert!(started.elapsed() >= Duration::from_millis(5 * 50));
}

/// A chat that changed seconds before the first start has old messages and no
/// position here: a second round would find it and read it from its beginning.
#[tokio::test]
async fn a_first_start_asks_once_and_tells_nothing_old() {
    for (handshake, at_current_position) in
        [(false, false), (false, true), (true, false), (true, true)]
    {
        let server = Server::default();
        for age in (1..=5).rev() {
            server.write(10, now() - age);
        }
        let running = run(&server, new_backend(&server, handshake).await);
        let connecting = running.client.connect(first_start(at_current_position));
        connecting.await.unwrap();
        running.rest().await;
        let started = server.calls();
        assert_eq!(started.len(), 1, "one connection");
        assert_eq!(started[0].iter().filter(|call| **call == "user").count(), 1);
        running.server.send(30);
        running.is_told(&[(30, 1)]).await;
        assert_eq!(server.calls(), started, "one round");
    }
}

/// The first round ends well on a connection that was replaced meanwhile.
#[tokio::test]
async fn a_first_start_with_a_drop_tells_nothing_old() {
    let server = Server::default();
    server.write(10, now() - 1);
    let running = run(&server, new_backend(&server, false).await);
    let backend = running.backend.clone();
    let client = running.client.clone();
    let connecting = tokio::spawn(async move { client.connect(first_start(false)).await });
    let busy = opened_and_busy(&backend).await;
    until_called(&server, &["state", "user"]).await;
    let request = replace_connection(&server, &backend).await;
    drop(busy);
    request.await.unwrap();
    connecting.await.unwrap().unwrap();
    running.rest().await;
    running.server.send(30);
    running.is_told(&[(30, 1)]).await;
}

async fn new_backend(server: &Server, handshake: bool) -> SdkBackend {
    let store = SqliteStore::open_in_memory().unwrap();
    let builder = builder(server.listen().await, store);
    if handshake {
        builder.enable_realtime_handshake().build().unwrap()
    } else {
        builder.build().unwrap()
    }
}

fn first_start(at_current_position: bool) -> ConnectRequest {
    let request = ConnectRequest::new(credential()).with_account_namespace("one");
    if at_current_position {
        request.start_at_current_position()
    } else {
        request.start_after_current()
    }
}

#[tokio::test]
async fn a_restart_tells_only_what_was_missed() {
    let server = Server::default();
    let store = SqliteStore::open_in_memory().unwrap();
    let url = server.listen().await;
    let start = || {
        run(
            &server,
            builder(url.clone(), store.clone()).build().unwrap(),
        )
    };
    let before = start();
    before.client.connect(first_start(false)).await.unwrap();
    server.send(10);
    before.is_told(&[(10, 1)]).await;
    before.client.shutdown().await.unwrap();
    server.write(10, now());

    let after = start();
    let request = ConnectRequest::new(credential()).with_account_namespace("one");
    after.client.connect(request).await.unwrap();
    after.is_told(&[(10, 2)]).await;
    assert_eq!(server.calls()[1..], [["chat", "state", "user"]]);
}

/// Another account's connection is another connection.
#[tokio::test]
async fn a_new_account_is_caught_up() {
    for sign_out in [false, true] {
        let running = Running::start().await;
        if sign_out {
            running.client.logout().await.unwrap();
        }
        let request = ConnectRequest::new(credential()).with_account_namespace("two");
        running.client.connect(request).await.unwrap();
        running
            .until("the new account's catch-up", |running| {
                running.server.calls()[1..] == [["state", "user"]]
            })
            .await;
        running.rest().await;
        running.server.send(30);
        running.is_told(&[(30, 1)]).await;
        assert_eq!(running.server.calls()[1..], [["state", "user"]]);
    }
}

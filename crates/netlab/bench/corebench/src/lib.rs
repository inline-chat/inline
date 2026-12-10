//! What an Apple host would call: the real record layer, the real session with
//! an in-process server peer, and protobuf decode, behind UniFFI.

use inline_protocol::proto;
use inline_protocol::secure::{Direction, RecordFields, decrypt_record, encrypt_record};
use inline_session::testing::{FakeServer, Request};
use inline_session::{Authorization, Event, Input, Instant, Now, Output, SeededRng, Session, SessionConfig, Start};
use prost::Message as _;
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

uniffi::setup_scaffolding!();

pub const UNIX_MS: i64 = 1_800_000_000_000;

pub fn authorization() -> Authorization {
    let mut key = [0_u8; 256];
    inline_session::Rng::fill(&mut SeededRng::new(9), &mut key);
    Authorization {
        key,
        key_id: inline_protocol::secure::auth_key_id(&key).unwrap(),
        server_salt: 1,
        temporary: false,
        expires_at: None,
    }
}

/// Record crypto both ways: what one RPC costs in encryption alone.
#[derive(uniffi::Object)]
pub struct Records {
    key: [u8; 256],
}

#[uniffi::export]
impl Records {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self { key: authorization().key })
    }

    /// Client encrypts a request, server decrypts it, server encrypts a
    /// result, client decrypts it. Returns the result body length.
    pub fn round_trip(&self, request: Vec<u8>, result: Vec<u8>) -> u32 {
        round_trip(&self.key, &request, &result)
    }

    /// One client-side encrypt (an outgoing request).
    pub fn encrypt(&self, body: Vec<u8>) -> Vec<u8> {
        seal(&self.key, Direction::ClientToServer, body, 1)
    }

    /// One client-side decrypt (an incoming record).
    pub fn decrypt(&self, record: Vec<u8>) -> Vec<u8> {
        open(&self.key, Direction::ServerToClient, &record).body
    }

    /// A server record for `decrypt` to open.
    pub fn server_record(&self, body: Vec<u8>) -> Vec<u8> {
        seal(&self.key, Direction::ServerToClient, body, 2)
    }
}

fn seal(key: &[u8], direction: Direction, body: Vec<u8>, sequence: i32) -> Vec<u8> {
    let message_id = ((UNIX_MS / 1_000) << 32) | if direction == Direction::ServerToClient { 1 } else { 4 };
    let padding_length = 12 + ((16 - ((32 + body.len() + 12) % 16)) % 16);
    encrypt_record(
        key,
        direction,
        &RecordFields { server_salt: 1, session_id: 2, message_id, sequence_number: sequence, body },
        &vec![0x5a; padding_length],
    )
    .unwrap()
}

fn open(key: &[u8], direction: Direction, record: &[u8]) -> RecordFields {
    decrypt_record(record, key, direction, 2, &BTreeSet::from([1]), UNIX_MS / 1_000).unwrap()
}

pub fn round_trip(key: &[u8], request: &[u8], result: &[u8]) -> u32 {
    let up = seal(key, Direction::ClientToServer, request.to_vec(), 1);
    let _ = open(key, Direction::ClientToServer, &up);
    let down = seal(key, Direction::ServerToClient, result.to_vec(), 1);
    open(key, Direction::ServerToClient, &down).body.len() as u32
}

/// An `UpdatesPayload` with `count` new-message updates of `text_len` chars.
#[uniffi::export]
pub fn make_updates(count: u32, text_len: u32) -> Vec<u8> {
    updates_payload(count, text_len).encode_to_vec()
}

pub fn updates_payload(count: u32, text_len: u32) -> proto::UpdatesPayload {
    let text: String = "lorem ipsum dolor sit amet ".chars().cycle().take(text_len as usize).collect();
    proto::UpdatesPayload {
        updates: (0..count)
            .map(|i| proto::Update {
                seq: Some(i as i32 + 1),
                date: Some(1_800_000_000 + i64::from(i)),
                update: Some(proto::update::Update::NewMessage(proto::UpdateNewMessage {
                    message: Some(proto::Message {
                        id: i64::from(i) + 1,
                        from_id: 42,
                        peer_id: Some(proto::Peer {
                            r#type: Some(proto::peer::Type::Chat(proto::PeerChat { chat_id: 10 })),
                        }),
                        chat_id: 10,
                        message: Some(text.clone()),
                        date: 1_800_000_000 + i64::from(i),
                        ..Default::default()
                    }),
                })),
            })
            .collect(),
    }
}

/// Decodes an `UpdatesPayload` in Rust; returns how many updates it held.
#[uniffi::export]
pub fn decode_updates(bytes: Vec<u8>) -> u32 {
    proto::UpdatesPayload::decode(bytes.as_slice()).unwrap().updates.len() as u32
}

/// The real session, driven from the host the way a Swift transport would:
/// the host moves bytes, the session does everything else.
#[derive(uniffi::Object)]
pub struct Client {
    session: Mutex<Session>,
}

/// What the client handed back for one inbound frame.
#[derive(uniffi::Enum)]
pub enum ClientEvent {
    Result { body: Vec<u8> },
    Update { payload: Vec<u8> },
    Other,
}

fn now() -> Now {
    Now::new(Instant::from_millis(1), UNIX_MS)
}

#[uniffi::export]
impl Client {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        let session = Session::new(
            SessionConfig::default(),
            Start::Resume(Box::new(authorization())),
            now(),
            Box::new(SeededRng::new(1)),
        )
        .unwrap();
        Arc::new(Self { session: Mutex::new(session) })
    }

    pub fn session_id(&self) -> i64 {
        self.session.lock().unwrap().session_id()
    }

    /// Queues an invoke and returns the frames to send.
    pub fn invoke(&self, payload: Vec<u8>) -> Vec<Vec<u8>> {
        let mut session = self.session.lock().unwrap();
        session.invoke(&payload, now()).unwrap();
        drain(&mut session).0
    }

    /// Feeds one inbound frame and returns what came of it.
    pub fn frame(&self, frame: Vec<u8>) -> Vec<ClientEvent> {
        let mut session = self.session.lock().unwrap();
        session.handle_input(Input::Frame(now(), &frame));
        drain(&mut session).1
    }
}

fn drain(session: &mut Session) -> (Vec<Vec<u8>>, Vec<ClientEvent>) {
    let mut frames = Vec::new();
    let mut events = Vec::new();
    loop {
        match session.poll_output() {
            Output::Transmit(transmit) => frames.push(transmit.bytes),
            Output::Event(Event::Result { body, .. }) => events.push(ClientEvent::Result { body }),
            Output::Event(Event::Update(payload)) => events.push(ClientEvent::Update { payload }),
            Output::Event(_) => events.push(ClientEvent::Other),
            Output::Timeout(_) => return (frames, events),
        }
    }
}

/// The server side, so a host benchmark can close the loop.
#[derive(uniffi::Object)]
pub struct Server {
    fake: Mutex<FakeServer>,
}

#[uniffi::export]
impl Server {
    #[uniffi::constructor]
    pub fn new(session_id: i64) -> Arc<Self> {
        Arc::new(Self { fake: Mutex::new(FakeServer::new(authorization(), Some(session_id))) })
    }

    /// Takes client frames; returns the message IDs of invokes received.
    pub fn receive(&self, frames: Vec<Vec<u8>>) -> Vec<i64> {
        let mut fake = self.fake.lock().unwrap();
        frames
            .iter()
            .flat_map(|frame| fake.receive(frame, UNIX_MS))
            .filter(|message| matches!(message.request, Request::Invoke(_)))
            .map(|message| message.message_id)
            .collect()
    }

    /// Answers an invoke; returns the frames for the client.
    pub fn reply(&self, message_id: i64, payload: Vec<u8>) -> Vec<Vec<u8>> {
        let mut fake = self.fake.lock().unwrap();
        fake.reply(message_id, &payload, UNIX_MS);
        fake.take_frames()
    }

    /// Pushes an update; returns the frames for the client.
    pub fn push(&self, payload: Vec<u8>) -> Vec<Vec<u8>> {
        let mut fake = self.fake.lock().unwrap();
        fake.push_update(&payload, UNIX_MS);
        fake.take_frames()
    }
}

/// Keeps `inline-core` linked so the size measurement includes the sync engine.
#[uniffi::export]
pub fn sync_engine_cursor() -> i64 {
    let sync = inline_core::sync::Sync::new(
        Default::default(),
        Default::default(),
        Instant::ZERO,
        Box::new(SeededRng::new(1)),
    );
    sync.cursor(inline_core::sync::BucketKey::User).seq
}

// ---- A thin C ABI with zero-copy buffers, the shape Telegram's engine uses ----

/// # Safety
/// `bytes` must point to `len` readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn corebench_decode_raw(bytes: *const u8, len: usize) -> u32 {
    let slice = unsafe { std::slice::from_raw_parts(bytes, len) };
    proto::UpdatesPayload::decode(slice).map_or(0, |payload| payload.updates.len() as u32)
}

/// # Safety
/// Both pointers must point to their lengths of readable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn corebench_round_trip_raw(
    request: *const u8,
    request_len: usize,
    result: *const u8,
    result_len: usize,
) -> u32 {
    static KEY: std::sync::OnceLock<[u8; 256]> = std::sync::OnceLock::new();
    let key = KEY.get_or_init(|| authorization().key);
    let request = unsafe { std::slice::from_raw_parts(request, request_len) };
    let result = unsafe { std::slice::from_raw_parts(result, result_len) };
    round_trip(key, request, result)
}

/// Session over the C ABI: frames out through a callback, no marshalling.
pub struct RawPair {
    client: Session,
    server: FakeServer,
}

#[unsafe(no_mangle)]
pub extern "C" fn corebench_pair_new() -> *mut RawPair {
    let client = Session::new(
        SessionConfig::default(),
        Start::Resume(Box::new(authorization())),
        now(),
        Box::new(SeededRng::new(1)),
    )
    .unwrap();
    let server = FakeServer::new(authorization(), Some(client.session_id()));
    Box::into_raw(Box::new(RawPair { client, server }))
}

/// One RPC where the host carries every frame both ways through `carry`
/// (a stand-in for the socket write and the socket read), returning the result
/// length.
///
/// # Safety
/// `pair` comes from `corebench_pair_new`; the payload pointers are readable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn corebench_pair_rpc(
    pair: *mut RawPair,
    request: *const u8,
    request_len: usize,
    result: *const u8,
    result_len: usize,
    carry: extern "C" fn(*const u8, usize),
) -> u32 {
    let pair = unsafe { &mut *pair };
    let request = unsafe { std::slice::from_raw_parts(request, request_len) };
    let result = unsafe { std::slice::from_raw_parts(result, result_len) };
    pair.client.invoke(request, now()).unwrap();
    let mut ids = Vec::new();
    loop {
        match pair.client.poll_output() {
            Output::Transmit(transmit) => {
                carry(transmit.bytes.as_ptr(), transmit.bytes.len());
                ids.extend(
                    pair.server
                        .receive(&transmit.bytes, UNIX_MS)
                        .into_iter()
                        .filter(|message| matches!(message.request, Request::Invoke(_)))
                        .map(|message| message.message_id),
                );
            }
            Output::Event(_) => {}
            Output::Timeout(_) => break,
        }
    }
    pair.server.reply(ids[0], result, UNIX_MS);
    let mut length = 0;
    for frame in pair.server.take_frames() {
        carry(frame.as_ptr(), frame.len());
        pair.client.handle_input(Input::Frame(now(), &frame));
        loop {
            match pair.client.poll_output() {
                Output::Event(Event::Result { body, .. }) => length = body.len() as u32,
                Output::Timeout(_) => break,
                _ => {}
            }
        }
    }
    length
}

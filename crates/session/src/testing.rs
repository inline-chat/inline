//! In-process server peer and a deterministic driver for tests.
//!
//! [`FakeServer`] speaks the server side of the record layer over an
//! established key: it accepts the carrier header, decrypts client records,
//! expands containers, answers pings, and lets a test reply, push updates, or
//! inject the service messages a real server sends (bad message, bad salt, new
//! session). [`Pair`] wires a [`Session`] to it with virtual time and no
//! sockets, so a scenario is ordinary code and replays exactly.

use crate::session::{Authorization, Event, Input, Output, Session};
use crate::time::{Instant, Now};
use crate::wire::{
    BAD_MSG_NOTIFICATION, BAD_SERVER_SALT, BOOL_TRUE, MSGS_ACK, NEW_SESSION_CREATED, PING, PONG,
    RPC_RESULT, read_i32, read_i64, read_u32,
};
use inline_protocol::secure::carrier::{ObfuscatedServerStreams, accept_obfuscated_client_header};
use inline_protocol::secure::{
    AbridgedFrame, Direction, InlineApplicationObject, MESSAGE_CONTAINER_CONSTRUCTOR,
    ReceiveMessageWindow, RecordFields, aes_ige_decrypt, decode_abridged_frame,
    decode_inline_application_object, decrypt_record, derive_v2_aes, encode_abridged_packet,
    encode_inline_result, encode_inline_update, encode_msgs_ack, encode_rpc_error, encrypt_record,
};
use std::collections::{BTreeSet, VecDeque};
use std::time::Duration;

const BIND_TEMP_AUTH_KEY: u32 = 0xcdd4_2a05;

/// What a client message asked for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Request {
    /// `inline.invoke` with its `RealtimeV3Request` bytes.
    Invoke(Vec<u8>),
    /// `auth.bindTempAuthKey`.
    Bind,
    /// `ping`.
    Ping(i64),
    /// `msgs_ack`.
    Acks(Vec<i64>),
    /// Anything else, by constructor.
    Other(u32),
}

/// One decrypted client message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Received {
    /// Client message ID.
    pub message_id: i64,
    /// Client sequence number.
    pub sequence_number: i32,
    /// What it asked for.
    pub request: Request,
    /// Whether the server had already seen this message ID in the session.
    pub duplicate: bool,
    /// The container that carried it: message ID and sequence number.
    pub container: Option<(i64, i32)>,
}

/// Server side of one session over an established key.
pub struct FakeServer {
    authorization: Authorization,
    salts: BTreeSet<i64>,
    session_id: Option<i64>,
    streams: Option<ObfuscatedServerStreams>,
    content_count: i32,
    message_counter: i64,
    window: ReceiveMessageWindow,
    /// Pings are answered automatically unless this is false.
    pub answer_pings: bool,
    outbox: VecDeque<Vec<u8>>,
}

impl FakeServer {
    /// Creates the server end of `session_id` over `authorization`. With no
    /// session ID, the server adopts the one in the client's first record.
    pub fn new(authorization: Authorization, session_id: Option<i64>) -> Self {
        let mut salts = BTreeSet::new();
        salts.insert(authorization.server_salt);
        Self {
            authorization,
            salts,
            session_id,
            streams: None,
            content_count: 0,
            message_counter: 0,
            window: ReceiveMessageWindow::new(1_000),
            answer_pings: true,
            outbox: VecDeque::new(),
        }
    }

    /// Accepts one client WebSocket message and returns what it carried.
    pub fn receive(&mut self, frame: &[u8], unix_ms: i64) -> Vec<Received> {
        let Some(streams) = &mut self.streams else {
            self.streams =
                Some(accept_obfuscated_client_header(frame).expect("client carrier header"));
            return Vec::new();
        };
        let clear = streams.inbound.process(frame);
        let packet = match decode_abridged_frame(&clear).expect("client abridged frame") {
            AbridgedFrame::Packet { payload, .. } => payload,
            AbridgedFrame::QuickAck(_) => return Vec::new(),
        };
        let session_id = *self
            .session_id
            .get_or_insert_with(|| peek_session_id(&packet, &self.authorization.key));
        let fields = decrypt_record(
            &packet,
            &self.authorization.key,
            Direction::ClientToServer,
            session_id,
            &self.salts,
            unix_ms / 1_000,
        )
        .expect("client record decrypts");
        let mut messages = Vec::new();
        if read_u32(&fields.body, 0).ok() == Some(MESSAGE_CONTAINER_CONSTRUCTOR) {
            let container = Some((fields.message_id, fields.sequence_number));
            for (message_id, sequence_number, body) in expand_container(&fields.body) {
                let mut message = self.classify(message_id, sequence_number, &body);
                message.container = container;
                messages.push(message);
            }
        } else {
            messages.push(self.classify(fields.message_id, fields.sequence_number, &fields.body));
        }
        for message in &messages {
            if let Request::Ping(ping_id) = message.request
                && self.answer_pings
            {
                let body = [
                    PONG.to_le_bytes().as_slice(),
                    &message.message_id.to_le_bytes(),
                    &ping_id.to_le_bytes(),
                ]
                .concat();
                self.send(&body, false, unix_ms);
            }
        }
        messages
    }

    fn classify(&mut self, message_id: i64, sequence_number: i32, body: &[u8]) -> Received {
        let duplicate = !self.window.claim(message_id);
        let constructor = read_u32(body, 0).unwrap_or_default();
        let request = match constructor {
            PING => Request::Ping(read_i64(body, 4).unwrap_or_default()),
            MSGS_ACK => {
                let count = read_i32(body, 8).unwrap_or_default().max(0) as usize;
                Request::Acks(
                    (0..count)
                        .filter_map(|index| read_i64(body, 12 + index * 8).ok())
                        .collect(),
                )
            }
            BIND_TEMP_AUTH_KEY => Request::Bind,
            _ => match decode_inline_application_object(body) {
                Ok(InlineApplicationObject::Invoke { payload, .. }) => Request::Invoke(payload),
                _ => Request::Other(constructor),
            },
        };
        Received {
            message_id,
            sequence_number,
            request,
            duplicate,
            container: None,
        }
    }

    /// Answers a request with an `inline.result` around `payload`.
    pub fn reply(&mut self, request_message_id: i64, payload: &[u8], unix_ms: i64) {
        let result = encode_inline_result(payload).expect("result encodes");
        self.reply_raw(request_message_id, &result, unix_ms);
    }

    /// Answers a request with a carrier `rpc_error`.
    pub fn reply_error(&mut self, request_message_id: i64, code: i32, unix_ms: i64) {
        let error = encode_rpc_error(code, "fake server error").expect("error encodes");
        self.reply_raw(request_message_id, &error, unix_ms);
    }

    /// Answers a bind with `boolTrue`.
    pub fn reply_bool_true(&mut self, request_message_id: i64, unix_ms: i64) {
        self.reply_raw(request_message_id, &BOOL_TRUE.to_le_bytes(), unix_ms);
    }

    /// Answers a request with an exact `rpc_result` body.
    pub fn reply_raw(&mut self, request_message_id: i64, result: &[u8], unix_ms: i64) {
        let body = [
            RPC_RESULT.to_le_bytes().as_slice(),
            &request_message_id.to_le_bytes(),
            result,
        ]
        .concat();
        self.send(&body, true, unix_ms);
    }

    /// Answers a duplicate of a request that is still running, as the real
    /// server does from its replay table (`msgs_state_info`, state 0x04).
    pub fn still_running(&mut self, request_message_id: i64, unix_ms: i64) {
        let body = [
            0x04de_b57d_u32.to_le_bytes().as_slice(),
            &request_message_id.to_le_bytes(),
            &[1, 0x04, 0, 0],
        ]
        .concat();
        self.send(&body, false, unix_ms);
    }

    /// Says it has these requests, before their results.
    pub fn acknowledge(&mut self, message_ids: &[i64], unix_ms: i64) {
        self.send(&encode_msgs_ack(message_ids), false, unix_ms);
    }

    /// Pushes an `inline.update` around `payload`.
    pub fn push_update(&mut self, payload: &[u8], unix_ms: i64) {
        let update = encode_inline_update(payload).expect("update encodes");
        self.send(&update, true, unix_ms);
    }

    /// Rejects a message for its time (16 too low, 17 too high).
    pub fn bad_msg(&mut self, message_id: i64, sequence_number: i32, code: i32, unix_ms: i64) {
        let body = [
            BAD_MSG_NOTIFICATION.to_le_bytes().as_slice(),
            &message_id.to_le_bytes(),
            &sequence_number.to_le_bytes(),
            &code.to_le_bytes(),
        ]
        .concat();
        self.send(&body, false, unix_ms);
    }

    /// Rejects a message for its salt and hands out a new one.
    pub fn bad_server_salt(
        &mut self,
        message_id: i64,
        sequence_number: i32,
        new_salt: i64,
        unix_ms: i64,
    ) {
        let body = [
            BAD_SERVER_SALT.to_le_bytes().as_slice(),
            &message_id.to_le_bytes(),
            &sequence_number.to_le_bytes(),
            &48_i32.to_le_bytes(),
            &new_salt.to_le_bytes(),
        ]
        .concat();
        self.send(&body, false, unix_ms);
        self.salts.insert(new_salt);
        self.authorization.server_salt = new_salt;
    }

    /// Announces a new server session with a new salt.
    pub fn new_session_created(&mut self, first_message_id: i64, new_salt: i64, unix_ms: i64) {
        let body = [
            NEW_SESSION_CREATED.to_le_bytes().as_slice(),
            &first_message_id.to_le_bytes(),
            &7_i64.to_le_bytes(),
            &new_salt.to_le_bytes(),
        ]
        .concat();
        self.send(&body, true, unix_ms);
        self.salts.insert(new_salt);
        self.authorization.server_salt = new_salt;
    }

    /// Takes the frames queued for the client, in order.
    pub fn take_frames(&mut self) -> Vec<Vec<u8>> {
        self.outbox.drain(..).collect()
    }

    fn send(&mut self, body: &[u8], content: bool, unix_ms: i64) {
        self.message_counter += 1;
        let message_id = ((unix_ms / 1_000) << 32) | (self.message_counter << 2) | 1;
        let sequence_number = self.content_count * 2 + i32::from(content);
        if content {
            self.content_count += 1;
        }
        let padding_length = 12 + ((16 - ((32 + body.len() + 12) % 16)) % 16);
        let record = encrypt_record(
            &self.authorization.key,
            Direction::ServerToClient,
            &RecordFields {
                server_salt: self.authorization.server_salt,
                session_id: self.session_id.expect("client spoke first"),
                message_id,
                sequence_number,
                body: body.to_vec(),
            },
            &vec![0x5a; padding_length],
        )
        .expect("server record encrypts");
        let frame = encode_abridged_packet(&record).expect("server frame encodes");
        let streams = self.streams.as_mut().expect("carrier accepted");
        self.outbox.push_back(streams.outbound.process(&frame));
    }
}

/// Reads the session ID inside a client record without checking it.
fn peek_session_id(record: &[u8], key: &[u8; 256]) -> i64 {
    let (aes_key, iv) =
        derive_v2_aes(key, &record[8..24], Direction::ClientToServer).expect("client record key");
    let plaintext = aes_ige_decrypt(&record[24..], &aes_key, &iv).expect("client record");
    read_i64(&plaintext, 8).expect("session id")
}

fn expand_container(body: &[u8]) -> Vec<(i64, i32, Vec<u8>)> {
    let count = read_i32(body, 4).unwrap_or_default().max(0) as usize;
    let mut offset = 8;
    let mut children = Vec::with_capacity(count);
    for _ in 0..count {
        let (Ok(message_id), Ok(sequence_number), Ok(length)) = (
            read_i64(body, offset),
            read_i32(body, offset + 8),
            read_i32(body, offset + 12),
        ) else {
            break;
        };
        let start = offset + 16;
        let end = start + length.max(0) as usize;
        let Some(child) = body.get(start..end) else {
            break;
        };
        children.push((message_id, sequence_number, child.to_vec()));
        offset = end;
    }
    children
}

/// A session wired to a fake server with virtual time.
pub struct Pair {
    /// The client under test.
    pub client: Session,
    /// The server peer.
    pub server: FakeServer,
    /// Virtual time.
    pub now: Now,
    /// Every event the client emitted, in order.
    pub events: Vec<Event>,
    /// Every client message the server received, in order.
    pub received: Vec<Received>,
    /// Client frames handed to the link, in order (for drop/replay tests).
    pub sent: Vec<Vec<u8>>,
    /// The client's latest deadline.
    pub deadline: Option<Instant>,
    /// While false, client frames are dropped instead of delivered.
    pub link_up: bool,
}

impl Pair {
    /// Wires `client` to a server over the same key and session ID.
    pub fn new(client: Session, now: Now) -> Self {
        let authorization = client
            .authorization()
            .expect("pair needs an established key")
            .clone();
        let server = FakeServer::new(authorization, Some(client.session_id()));
        let mut pair = Self {
            client,
            server,
            now,
            events: Vec::new(),
            received: Vec::new(),
            sent: Vec::new(),
            deadline: None,
            link_up: true,
        };
        pair.drive();
        pair
    }

    /// Drains the client, delivers frames both ways, and repeats until both
    /// sides are quiet. Returns the client messages the server received.
    pub fn drive(&mut self) -> Vec<Received> {
        let mut received = Vec::new();
        for _ in 0..1_000 {
            let mut progressed = false;
            loop {
                match self.client.poll_output() {
                    Output::Transmit(transmit) => {
                        progressed = true;
                        self.sent.push(transmit.bytes.clone());
                        if self.link_up {
                            received.extend(self.server.receive(&transmit.bytes, self.now.unix_ms));
                        }
                    }
                    Output::Event(event) => {
                        progressed = true;
                        self.events.push(event);
                    }
                    Output::Timeout(deadline) => {
                        self.deadline = deadline;
                        break;
                    }
                }
            }
            for frame in self.server.take_frames() {
                progressed = true;
                self.client.handle_input(Input::Frame(self.now, &frame));
            }
            if !progressed {
                self.received.extend(received.iter().cloned());
                return received;
            }
        }
        panic!("pair did not settle: a zero-time loop");
    }

    /// Moves virtual time forward, firing every deadline on the way.
    pub fn advance(&mut self, by: Duration) -> Vec<Received> {
        let target = self.now.advanced(by);
        let mut received = Vec::new();
        while let Some(deadline) = self.deadline.filter(|deadline| *deadline <= target.mono) {
            let step = deadline.saturating_duration_since(self.now.mono);
            self.now = self.now.advanced(step);
            self.client.handle_input(Input::Timeout(self.now));
            received.extend(self.drive());
            if self.deadline == Some(deadline) {
                panic!("deadline {deadline:?} fired without moving: a zero-time loop");
            }
        }
        self.now = target;
        self.client.handle_input(Input::Timeout(self.now));
        received.extend(self.drive());
        received
    }

    /// Takes the client's events so far.
    pub fn take_events(&mut self) -> Vec<Event> {
        std::mem::take(&mut self.events)
    }
}

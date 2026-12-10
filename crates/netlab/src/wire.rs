//! The lab's wire: V3 records reduced to what the policies under test see.
//!
//! Encryption, framing and containers are left out; what remains is what the
//! real server does with a record (see `2026-12-08-netlab-*` in secret-sauce
//! for the code facts): a key and session per socket, acks on receipt, a
//! replay row per `(key, session, msg_id)` for writes, `msgs_state_info` for a
//! duplicate still running, 503 and 504 results, pushes per socket.

use inline_core::sync::BucketKey;
use inline_protocol::proto;

/// A socket.
pub type LinkId = u64;
/// A temporary authorization key.
pub type KeyId = u64;

/// Client to server.
#[derive(Clone, Debug)]
pub enum Up {
    /// Key exchange round (two rounds produce a key).
    KeyExchange {
        /// 1 or 2.
        step: u8,
    },
    /// First encrypted record on a socket: names the key and session.
    Hello {
        /// The key.
        key: KeyId,
        /// The client's session ID.
        session: i64,
    },
    /// An RPC.
    Rpc {
        /// Message ID; its high bits are the client's estimate of server time.
        msg_id: i64,
        /// What to run.
        call: Call,
    },
    /// A ping.
    Ping {
        /// Echoed in the pong.
        id: u64,
    },
}

/// Server to client.
#[derive(Clone, Debug)]
pub enum Down {
    /// Key exchange answer; `key` is set after the last round.
    KeyExchange {
        /// The new key, after the last round.
        key: Option<KeyId>,
    },
    /// `new_session_created`: the socket's session is ready.
    NewSession,
    /// The record was received.
    Ack {
        /// Its message ID.
        msg_id: i64,
    },
    /// An RPC result.
    Result {
        /// The request's message ID.
        msg_id: i64,
        /// The result.
        reply: Reply,
    },
    /// `msgs_state_info` 0x04: a duplicate of a request still running. Resend
    /// later under the same ID.
    StillRunning {
        /// The request's message ID.
        msg_id: i64,
    },
    /// `bad_msg_notification`.
    BadMsg {
        /// The rejected message ID.
        msg_id: i64,
        /// 16: too old.
        code: i32,
    },
    /// A live update.
    Push(Box<proto::Update>),
    /// Answer to a ping.
    Pong {
        /// The ping's ID.
        id: u64,
    },
}

/// What an RPC asks for.
#[derive(Clone, Debug, PartialEq)]
pub enum Call {
    /// `getUpdatesState` (read-only).
    UpdatesState(proto::GetUpdatesStateInput),
    /// `getUpdates` (read-only).
    Updates(proto::GetUpdatesInput),
    /// `sendMessage` with a random ID: the server dedupes on it.
    Send {
        /// Client-chosen dedupe key.
        random_id: i64,
        /// Where the message goes.
        bucket: BucketKey,
    },
    /// A write with no application-level dedupe (create a thread, forward):
    /// only the replay row stops a second execution.
    Mutate {
        /// Identity for the oracle.
        op: u64,
    },
    /// A read the UI waits for (history, a profile).
    Read {
        /// Identity for the oracle.
        op: u64,
    },
}

impl Call {
    /// Read-only and replay-exempt on the server.
    pub fn is_read_only(&self) -> bool {
        matches!(
            self,
            Call::UpdatesState(_) | Call::Updates(_) | Call::Read { .. }
        )
    }
}

/// An RPC result.
#[derive(Clone, Debug)]
pub enum Reply {
    /// `getUpdatesState`; hints were pushed first.
    UpdatesState(proto::GetUpdatesStateResult),
    /// `getUpdates`.
    Updates(proto::GetUpdatesResult),
    /// The message, as stored (also when deduped).
    Sent(Box<proto::Update>),
    /// Done.
    Done,
    /// A carrier error: 503 rejected before execution, 504 outcome unknown.
    Error(u16),
}

/// How a socket ended, as one side saw it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Closed {
    /// Transport error (reset, refused, unreachable).
    Error,
    /// The server closed with a code.
    Code(u16),
}

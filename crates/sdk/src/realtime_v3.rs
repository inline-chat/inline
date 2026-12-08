//! Inline Protocol secure transport for the Realtime V3 application contract.
//!
//! The protocol itself lives in [`inline_session::Session`], a sans-IO state
//! machine. This module is the tokio runtime around it: it owns the WebSocket
//! and the clock, feeds the session frames and deadlines, and sends what the
//! session asks it to send.

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::{SinkExt, StreamExt};
use inline_protocol::proto;
use inline_protocol::secure::handshake::client::EstablishedAuthorizationKey;
use inline_protocol::secure::handshake::{RsaPublicKey, rsa_public_key_fingerprint};
use inline_protocol::secure::{
    InlineApplicationObject, decode_inline_application_object, decode_rpc_error_code,
};
use inline_session::{
    Authorization, CloseReason, Event, Heartbeat, Input, Now, OsRng, Output, RequestId, SendError,
    Session, SessionConfig, Start,
};
use prost::Message;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::Message as WsMessage;

const SESSION_REVOKED_CLOSE_CODE: u16 = 4401;
/// The only 4401 reason that proves the account session itself is gone. The
/// server also closes with 4401 `authorization_unavailable` when a temporary
/// key is missing, which a fresh temporary key recovers.
const SESSION_REVOKED_CONFIRMED_REASON: &str = "session_revoked_confirmed";
const PENDING_UPDATE_CAPACITY: usize = 256;
const PENDING_UPDATE_BYTE_CAPACITY: usize = 8 * 1024 * 1024;
#[cfg(test)]
const TEMPORARY_KEY_LIFETIME_SECONDS: i64 = 86_400;
#[cfg(test)]
const TEMPORARY_KEY_ROTATION_LEAD_SECONDS: i64 = TEMPORARY_KEY_LIFETIME_SECONDS / 5;

/// Serialized public key entry used by Inline's published RSA key ring.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct InlineProtocolPublicKey {
    /// Base64url-encoded unsigned 2048-bit modulus.
    pub modulus: String,
    /// Base64url-encoded unsigned exponent.
    pub exponent: String,
    /// Signed decimal Telegram-compatible fingerprint.
    pub fingerprint: String,
}

/// Inline's overlapping production verification-key ring.
///
/// These are public keys, not credentials. Custom-server callers should continue to supply their
/// own pinned ring through [`InlineProtocolV3Options`].
pub const INLINE_PROTOCOL_PRODUCTION_PUBLIC_RING_JSON: &str = r#"{"rsaPublicKeyRing":[{"modulus":"y4mCEOAFrQU02g6WBGLvsy6hBh9jOfV6Hg6lvKvnRKj2vybdLTISXilcYbN2ItUfXhFf7Tk660OLhD7lBv2Pme9YVmWswHJ9j7PyyIa6klTiBLSADPPCuknvID1X7bX-Ut5IwmJDciSITHy0Qxf5yGnhRWPWOgxWDt4EdwHiOd9uHwCxLn9k8LfIXN2DOT8aPH306IB0IWMsTlnXBZ7om8nZniJG0NWG1u-BJDEk4Hz8eko1cF4wc-naVY4qcDh9zD9iXrbMJ5b8aw2JG11dvJGEBmWqjPcPJy1VqFNAZOxGUf-LXWRTnNuwECRpgvqm5oO_CFfwXUvM5W1Tw7lIVQ","exponent":"AQAB","fingerprint":"-8339382514522710386"},{"modulus":"mHcArJ0brV69p-pgk5aHpEGWMw1sp-fB7CIxqNTQU9_cTBTUzsBykiEEkZfSj1bCYuTkyhPmlsrf4yA9vP8I5rQqf7UGD1Za_W2qbbv3Wv4C3w4yV-bNJUlxG4qokDHszKgDcNumLJq8uIItXnzeg64UzKW2Bm9KikLtJTB-tq18rrNZ43xS5sZK9HHjvO3i--PdpqB0JVSD4VmjIbXHgq7v9czsYbuqlDn4mCj0rCKylQPxCKVrxbtcuP_brwW-foIkjjX8T7Q5Mi_0Zqx-VZZY7AkT8L7LJH5Lgje_IxYQp2zcLjCQf_ZNioCR0xCPMySvJnBTmVwa65wH0alkPQ","exponent":"AQAB","fingerprint":"-3957383261870667958"}]}"#;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishedPublicKeyRing {
    rsa_public_key_ring: Vec<InlineProtocolPublicKey>,
}

/// Parses and validates Inline's bundled production public-key ring.
pub fn inline_protocol_production_public_key_ring()
-> Result<Vec<InlineProtocolPublicKey>, InlineProtocolV3Error> {
    let ring: PublishedPublicKeyRing =
        serde_json::from_str(INLINE_PROTOCOL_PRODUCTION_PUBLIC_RING_JSON)
            .map_err(|_| InlineProtocolV3Error::InvalidKey)?;
    for key in ring.rsa_public_key_ring.iter().cloned() {
        let _: RsaPublicKey = key.try_into()?;
    }
    Ok(ring.rsa_public_key_ring)
}

/// Returns Inline's bundled production public-key ring in handshake form.
pub fn inline_protocol_production_rsa_keys() -> Result<Vec<RsaPublicKey>, InlineProtocolV3Error> {
    inline_protocol_production_public_key_ring()?
        .into_iter()
        .map(TryInto::try_into)
        .collect()
}

impl TryFrom<InlineProtocolPublicKey> for RsaPublicKey {
    type Error = InlineProtocolV3Error;

    fn try_from(value: InlineProtocolPublicKey) -> Result<Self, Self::Error> {
        let modulus = URL_SAFE_NO_PAD
            .decode(value.modulus)
            .map_err(|_| InlineProtocolV3Error::InvalidKey)?;
        let exponent = URL_SAFE_NO_PAD
            .decode(value.exponent)
            .map_err(|_| InlineProtocolV3Error::InvalidKey)?;
        let fingerprint = value
            .fingerprint
            .parse::<i64>()
            .map_err(|_| InlineProtocolV3Error::InvalidKey)?;
        if rsa_public_key_fingerprint(&modulus, &exponent)
            .map_err(|_| InlineProtocolV3Error::InvalidKey)?
            != fingerprint
        {
            return Err(InlineProtocolV3Error::InvalidKey);
        }
        Ok(Self {
            modulus,
            exponent,
            fingerprint,
        })
    }
}

/// Reusable authorization-key material owned by the calling application.
#[derive(Clone, PartialEq, Eq)]
pub struct InlineProtocolAuthorization {
    /// Exact 256-byte secret authorization key.
    pub key: [u8; 256],
    /// Telegram-compatible key identifier.
    pub key_id: [u8; 8],
    /// Latest authenticated server salt.
    pub server_salt: i64,
    /// Whether the key is temporary.
    pub temporary: bool,
    /// Authenticated expiry time for temporary keys.
    pub expires_at: Option<i32>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct SerializedInlineProtocolAuthorization {
    key: String,
    key_id: String,
    server_salt: i64,
    temporary: bool,
    expires_at: Option<i32>,
}

impl serde::Serialize for InlineProtocolAuthorization {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        SerializedInlineProtocolAuthorization {
            key: URL_SAFE_NO_PAD.encode(self.key),
            key_id: URL_SAFE_NO_PAD.encode(self.key_id),
            server_salt: self.server_salt,
            temporary: self.temporary,
            expires_at: self.expires_at,
        }
        .serialize(serializer)
    }
}

impl<'de> serde::Deserialize<'de> for InlineProtocolAuthorization {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = SerializedInlineProtocolAuthorization::deserialize(deserializer)?;
        let key = URL_SAFE_NO_PAD
            .decode(value.key)
            .map_err(serde::de::Error::custom)?
            .try_into()
            .map_err(|_| serde::de::Error::custom("invalid authorization key length"))?;
        let key_id = URL_SAFE_NO_PAD
            .decode(value.key_id)
            .map_err(serde::de::Error::custom)?
            .try_into()
            .map_err(|_| serde::de::Error::custom("invalid authorization key id length"))?;
        Ok(Self {
            key,
            key_id,
            server_salt: value.server_salt,
            temporary: value.temporary,
            expires_at: value.expires_at,
        })
    }
}

impl std::fmt::Debug for InlineProtocolAuthorization {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("InlineProtocolAuthorization")
            .field("key", &"<redacted>")
            .field("key_id", &self.key_id)
            .field("server_salt", &self.server_salt)
            .field("temporary", &self.temporary)
            .field("expires_at", &self.expires_at)
            .finish()
    }
}

impl From<EstablishedAuthorizationKey> for InlineProtocolAuthorization {
    fn from(value: EstablishedAuthorizationKey) -> Self {
        Authorization::from(value).into()
    }
}

impl From<Authorization> for InlineProtocolAuthorization {
    fn from(value: Authorization) -> Self {
        Self {
            key: value.key,
            key_id: value.key_id,
            server_salt: value.server_salt,
            temporary: value.temporary,
            expires_at: value.expires_at,
        }
    }
}

impl From<InlineProtocolAuthorization> for Authorization {
    fn from(value: InlineProtocolAuthorization) -> Self {
        Self {
            key: value.key,
            key_id: value.key_id,
            server_salt: value.server_salt,
            temporary: value.temporary,
            expires_at: value.expires_at,
        }
    }
}

/// Connection settings for Inline Protocol.
pub struct InlineProtocolV3Options {
    /// `/realtime/v3` WebSocket URL.
    pub url: String,
    /// Pinned RSA public-key ring. It is required only for a fresh handshake.
    pub rsa_public_keys: Vec<RsaPublicKey>,
    /// Existing authorization key used for reconnect.
    pub authorization: Option<InlineProtocolAuthorization>,
    /// Whether a fresh handshake should create a temporary key.
    pub temporary: bool,
    /// Timeout for opening the WebSocket and for each carrier response.
    pub request_timeout: Duration,
}

impl InlineProtocolV3Options {
    /// Creates options for a fresh permanent-key handshake.
    pub fn permanent(url: impl Into<String>, rsa_public_keys: Vec<RsaPublicKey>) -> Self {
        Self {
            url: url.into(),
            rsa_public_keys,
            authorization: None,
            temporary: false,
            request_timeout: Duration::from_secs(60),
        }
    }

    /// Creates options for reconnecting with an established key.
    pub fn reconnect(url: impl Into<String>, authorization: InlineProtocolAuthorization) -> Self {
        Self {
            url: url.into(),
            rsa_public_keys: Vec::new(),
            authorization: Some(authorization),
            temporary: false,
            request_timeout: Duration::from_secs(60),
        }
    }
}

/// Failure returned by the secure Realtime V3 connection.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum InlineProtocolV3Error {
    /// The pinned key ring is empty or internally inconsistent.
    #[error("invalid Inline Protocol RSA key ring")]
    InvalidKey,
    /// The peer sent a record that failed cryptographic or structural validation.
    #[error("invalid Inline Protocol record")]
    Protocol,
    /// WebSocket transport failed.
    #[error("websocket error: {0}")]
    WebSocket(#[from] tokio_tungstenite::tungstenite::Error),
    /// Protobuf application payload failed to decode.
    #[error("Inline Schema error: {0}")]
    Schema(#[from] prost::DecodeError),
    /// The server returned an application-level RPC error.
    #[error("Inline RPC error {error_code} (status {status}): {message}")]
    Rpc {
        /// Transport-level status code.
        status: i32,
        /// Stable application error classification.
        error_code: i32,
        /// Human-readable server error message.
        message: String,
    },
    /// The response did not match the requested application operation.
    #[error("unexpected Realtime V3 response")]
    UnexpectedResponse,
    /// The peer did not answer before the configured timeout.
    #[error("Inline Protocol response timed out")]
    Timeout,
    /// Application request bytes were accepted by the local carrier, but no
    /// authoritative result arrived.
    #[error("Inline Protocol request commit outcome is unknown")]
    CommitOutcomeUnknown,
    /// The connection closed before a response arrived.
    #[error("Inline Protocol connection closed")]
    Closed,
    /// The server rejected the current authorization. This may be recoverable
    /// with a fresh temporary key; see [`Self::SessionRevoked`] for the
    /// confirmed account-session revocation.
    #[error("Inline Protocol session authorization was revoked")]
    AuthorizationInvalidated,
    /// The server confirmed that the account session itself was revoked.
    #[error("Inline Protocol account session was revoked")]
    SessionRevoked,
    /// Application updates arrived faster than an owner could be installed.
    #[error("Inline Protocol pending update capacity exceeded")]
    UpdateBufferOverflow,
}

impl InlineProtocolV3Error {
    /// Returns whether authenticated transport evidence proves that the
    /// active account authorization was revoked.
    pub fn is_authorization_invalidated(&self) -> bool {
        matches!(self, Self::AuthorizationInvalidated | Self::SessionRevoked)
    }

    /// Returns whether the server confirmed that the account session itself
    /// was revoked, which no reconnect or temporary key can recover.
    pub fn is_session_revoked(&self) -> bool {
        matches!(self, Self::SessionRevoked)
    }
}

fn rpc_error(error: proto::RpcError) -> InlineProtocolV3Error {
    InlineProtocolV3Error::Rpc {
        status: error.code,
        error_code: error.error_code,
        message: error.message,
    }
}

fn carrier_rpc_error(code: i32) -> InlineProtocolV3Error {
    if code == 504 {
        return InlineProtocolV3Error::CommitOutcomeUnknown;
    }
    InlineProtocolV3Error::Rpc {
        status: code,
        error_code: proto::rpc_error::Code::Unknown as i32,
        message: "Inline Protocol carrier error".into(),
    }
}

fn commit_unknown_after_application_send(error: InlineProtocolV3Error) -> InlineProtocolV3Error {
    match error {
        InlineProtocolV3Error::Timeout
        | InlineProtocolV3Error::Closed
        | InlineProtocolV3Error::WebSocket(_) => InlineProtocolV3Error::CommitOutcomeUnknown,
        other => other,
    }
}

fn classify_application_send_error(
    error: InlineProtocolV3Error,
    read_only: bool,
    write_admitted: bool,
) -> InlineProtocolV3Error {
    if write_admitted && !read_only {
        commit_unknown_after_application_send(error)
    } else {
        error
    }
}

fn request_is_read_only(request: &proto::RealtimeV3Request) -> bool {
    let Some(proto::realtime_v3_request::Body::Rpc(rpc)) = request.body.as_ref() else {
        return false;
    };
    proto::Method::try_from(rpc.method)
        .map(crate::realtime::rpc_method_is_read_only)
        .unwrap_or(false)
}

fn authenticated_application_result_failure(
    read_only: bool,
    error: InlineProtocolV3Error,
) -> InlineProtocolV3Error {
    if read_only {
        error
    } else {
        InlineProtocolV3Error::CommitOutcomeUnknown
    }
}

type WebSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// Server time minus this host's wall clock, learned from authenticated server messages and
/// shared by every connection in the process, like MTProto's global time difference.
/// `i64::MIN` means unknown.
static SERVER_TIME_OFFSET_MILLIS: AtomicI64 = AtomicI64::new(i64::MIN);

/// Server time minus the local wall clock, once a connection in this process sampled it or a
/// host seeded it from a previous run.
pub fn inline_protocol_server_time_offset_millis() -> Option<i64> {
    match SERVER_TIME_OFFSET_MILLIS.load(Ordering::Relaxed) {
        i64::MIN => None,
        value => Some(value),
    }
}

/// Seeds or clears the process-wide offset, so a host can persist it across runs. A cached-key
/// reconnect and a new handshake then start from server time instead of a wrong device clock.
pub fn set_inline_protocol_server_time_offset_millis(value: Option<i64>) {
    SERVER_TIME_OFFSET_MILLIS.store(value.unwrap_or(i64::MIN), Ordering::Relaxed);
}

/// The estimated server time in Unix seconds: this host's clock plus the learned offset. Use it
/// for any local decision about server-issued times, such as temporary-key expiry.
pub fn inline_protocol_estimated_server_unix_seconds() -> i64 {
    unix_millis().saturating_add(inline_protocol_server_time_offset_millis().unwrap_or(0)) / 1_000
}

/// Host clock for one connection: monotonic milliseconds from its own origin
/// plus the wall clock, in the form the session takes.
struct HostClock {
    origin: Instant,
}

impl HostClock {
    fn new() -> Self {
        Self {
            origin: Instant::now(),
        }
    }

    fn now(&self) -> Now {
        Now::new(
            inline_session::Instant::from_millis(self.origin.elapsed().as_millis() as u64),
            unix_millis(),
        )
    }

    fn deadline(&self, at: inline_session::Instant) -> tokio::time::Instant {
        tokio::time::Instant::from_std(self.origin + Duration::from_millis(at.as_millis()))
    }
}

/// Stateful, serialized Realtime V3 connection.
pub struct InlineProtocolV3Connection {
    url: String,
    socket: WebSocket,
    session: Session,
    clock: HostClock,
    request_timeout: Duration,
    /// Session events drained but not yet consumed by a waiting call.
    events: VecDeque<Event>,
    /// Requests whose bytes were handed to the socket.
    attempted: HashSet<RequestId>,
    pending_update_payloads: VecDeque<Vec<u8>>,
    pending_update_bytes: usize,
    /// Pushed updates were dropped because more arrived than are kept before
    /// an owner takes the session. The owner then resyncs by reconnecting;
    /// a call on this path is never failed for updates it did not ask for.
    updates_overflowed: bool,
}

/// Returns `body` unchanged unless it is `gzip_packed`, which is inflated with
/// a bounded decoder that also checks the trailer CRC and size.
#[cfg(test)]
fn unpack_gzip(body: Vec<u8>) -> Result<Vec<u8>, InlineProtocolV3Error> {
    inline_session::unpack_gzip(body).map_err(|_| InlineProtocolV3Error::Protocol)
}

impl InlineProtocolV3Connection {
    /// Opens the carrier and performs a fresh handshake or authenticated reconnect.
    pub async fn connect(options: InlineProtocolV3Options) -> Result<Self, InlineProtocolV3Error> {
        if options.authorization.is_none()
            && (options.rsa_public_keys.is_empty()
                || options.rsa_public_keys.iter().any(|key| {
                    rsa_public_key_fingerprint(&key.modulus, &key.exponent)
                        .map(|fingerprint| fingerprint != key.fingerprint)
                        .unwrap_or(true)
                }))
        {
            return Err(InlineProtocolV3Error::InvalidKey);
        }
        crate::tls::ensure_crypto_provider();
        let (socket, _) = tokio::time::timeout(
            options.request_timeout,
            tokio_tungstenite::connect_async(&options.url),
        )
        .await
        .map_err(|_| InlineProtocolV3Error::Timeout)??;
        let clock = HostClock::new();
        let handshake = options.authorization.is_none();
        let start = match options.authorization {
            Some(authorization) => Start::Resume(Box::new(authorization.into())),
            None => Start::Handshake {
                rsa_public_keys: options.rsa_public_keys,
                temporary: options.temporary,
            },
        };
        let config = SessionConfig {
            // A seed, not a sample: the first authenticated server message replaces it.
            server_time_offset_ms: inline_protocol_server_time_offset_millis(),
            ..SessionConfig::default()
        };
        let session = Session::new(config, start, clock.now(), Box::new(OsRng))
            .map_err(|_| InlineProtocolV3Error::Protocol)?;
        let mut connection = Self {
            url: options.url,
            socket,
            session,
            clock,
            request_timeout: options.request_timeout,
            events: VecDeque::new(),
            attempted: HashSet::new(),
            pending_update_payloads: VecDeque::new(),
            pending_update_bytes: 0,
            updates_overflowed: false,
        };
        connection.flush().await?;
        if handshake {
            loop {
                if let Some(event) = connection.events.pop_front() {
                    match event {
                        Event::Established(_) => break,
                        Event::Closed(reason) => return Err(close_error(reason)),
                        other => connection.keep_unclaimed(other)?,
                    }
                    continue;
                }
                connection.receive().await?;
            }
        }
        Ok(connection)
    }

    /// Returns a clone suitable for secure host-owned persistence.
    pub fn authorization(&self) -> InlineProtocolAuthorization {
        self.session
            .authorization()
            .cloned()
            .map(Into::into)
            .expect("a connected session has an authorization")
    }

    /// Opens a replacement carrier with the same endpoint, authorization, and
    /// timeout. Higher-level durable operations can then replay an idempotent
    /// request identity without owning protocol key material themselves.
    pub async fn reconnect(&self) -> Result<Self, InlineProtocolV3Error> {
        let mut options =
            InlineProtocolV3Options::reconnect(self.url.clone(), self.authorization());
        options.request_timeout = self.request_timeout;
        Self::connect(options).await
    }

    /// Returns whether an authenticated temporary key has reached its exact
    /// 80%-of-lifetime rotation boundary, according to the server clock.
    ///
    /// The clock is established by the authenticated handshake and refreshed
    /// from authenticated server message IDs. This is intentionally a
    /// decision helper rather than a second credential owner; the existing
    /// reconnect owner remains responsible for replacing and persisting the
    /// key.
    pub fn temporary_key_rotation_due(&self) -> bool {
        self.session.temporary_key_rotation_due(self.clock.now())
    }

    /// Returns the active logical session ID.
    pub fn session_id(&self) -> i64 {
        self.session.session_id()
    }

    /// Opens a second connection on this authorization for bulk transfers and
    /// returns it as a multiplexed session, so file parts can be in flight
    /// together without queueing behind this connection's other requests.
    pub async fn open_transfer_session(
        &self,
    ) -> Result<crate::realtime::RealtimeSession, InlineProtocolV3Error> {
        let mut transfer = self.reconnect().await?;
        // The server then sends this socket no updates, keeps it out of
        // presence, admits only transfer RPCs on it, and closes it when idle.
        let response = transfer
            .invoke(proto::RealtimeV3Request {
                body: Some(proto::realtime_v3_request::Body::ConnectionInit(
                    proto::ConnectionInit {
                        transfer_only: Some(true),
                        ..Default::default()
                    },
                )),
            })
            .await?;
        if !matches!(
            response.body,
            Some(proto::realtime_v3_response::Body::ConnectionOpen(_))
        ) {
            return Err(InlineProtocolV3Error::Protocol);
        }
        Ok(transfer.into_session())
    }

    /// Promotes this authenticated connection into the SDK's single
    /// multiplexed session owner for RPCs and continuously delivered updates.
    pub fn into_session(self) -> crate::realtime::RealtimeSession {
        crate::realtime::RealtimeSession::from_inline_protocol_v3(self)
    }

    /// Invokes one typed Realtime V3 application request.
    pub async fn invoke(
        &mut self,
        request: proto::RealtimeV3Request,
    ) -> Result<proto::RealtimeV3Response, InlineProtocolV3Error> {
        let read_only = request_is_read_only(&request);
        let is_rpc = matches!(
            request.body.as_ref(),
            Some(proto::realtime_v3_request::Body::Rpc(_))
        );
        let result = self
            .request(read_only, |session, now| {
                session.invoke(&request.encode_to_vec(), now)
            })
            .await?;
        if let Some(code) =
            decode_rpc_error_code(&result).map_err(|_| InlineProtocolV3Error::Protocol)?
        {
            return Err(carrier_rpc_error(code));
        }
        let InlineApplicationObject::Result(payload) = decode_inline_application_object(&result)
            .map_err(|_| {
                let error = InlineProtocolV3Error::Protocol;
                if is_rpc {
                    authenticated_application_result_failure(read_only, error)
                } else {
                    error
                }
            })?
        else {
            let error = InlineProtocolV3Error::UnexpectedResponse;
            return Err(if is_rpc {
                authenticated_application_result_failure(read_only, error)
            } else {
                error
            });
        };
        proto::RealtimeV3Response::decode(payload.as_slice()).map_err(|error| {
            let error = InlineProtocolV3Error::Schema(error);
            if is_rpc {
                authenticated_application_result_failure(read_only, error)
            } else {
                error
            }
        })
    }

    /// Begins native authentication without an HTTP login token.
    pub async fn auth_begin(
        &mut self,
        request: proto::AuthBeginRequest,
    ) -> Result<proto::AuthBeginResult, InlineProtocolV3Error> {
        use proto::realtime_v3_request::Body as Request;
        use proto::realtime_v3_response::Body as Response;
        match response_body(
            self.invoke(proto::RealtimeV3Request {
                body: Some(Request::AuthBegin(request)),
            })
            .await?,
        )? {
            Response::AuthBegin(result) => Ok(result),
            Response::RpcError(error) => Err(rpc_error(error)),
            _ => Err(InlineProtocolV3Error::UnexpectedResponse),
        }
    }

    /// Completes native authentication with a challenge code.
    pub async fn auth_complete(
        &mut self,
        request: proto::AuthCompleteRequest,
    ) -> Result<proto::AuthCompleteResult, InlineProtocolV3Error> {
        use proto::realtime_v3_request::Body as Request;
        use proto::realtime_v3_response::Body as Response;
        match response_body(
            self.invoke(proto::RealtimeV3Request {
                body: Some(Request::AuthComplete(request)),
            })
            .await?,
        )? {
            Response::AuthComplete(result) => Ok(result),
            Response::RpcError(error) => Err(rpc_error(error)),
            _ => Err(InlineProtocolV3Error::UnexpectedResponse),
        }
    }

    /// Begins a provider-neutral hosted browser login bound to this permanent key.
    pub async fn auth_begin_browser(
        &mut self,
        request: proto::AuthBeginBrowserRequest,
    ) -> Result<proto::AuthBeginBrowserResult, InlineProtocolV3Error> {
        use proto::realtime_v3_request::Body as Request;
        use proto::realtime_v3_response::Body as Response;
        match response_body(
            self.invoke(proto::RealtimeV3Request {
                body: Some(Request::AuthBeginBrowser(request)),
            })
            .await?,
        )? {
            Response::AuthBeginBrowser(result) => Ok(result),
            Response::RpcError(error) => Err(rpc_error(error)),
            _ => Err(InlineProtocolV3Error::UnexpectedResponse),
        }
    }

    /// Polls a hosted browser login that is bound to this permanent key.
    pub async fn auth_browser_status(
        &mut self,
        request: proto::AuthBrowserStatusRequest,
    ) -> Result<proto::AuthBrowserStatusResult, InlineProtocolV3Error> {
        use proto::realtime_v3_request::Body as Request;
        use proto::realtime_v3_response::Body as Response;
        match response_body(
            self.invoke(proto::RealtimeV3Request {
                body: Some(Request::AuthBrowserStatus(request)),
            })
            .await?,
        )? {
            Response::AuthBrowserStatus(result) => Ok(result),
            Response::RpcError(error) => Err(rpc_error(error)),
            _ => Err(InlineProtocolV3Error::UnexpectedResponse),
        }
    }

    /// Calls an existing Inline RPC through the V3 application bridge.
    pub async fn call_rpc(
        &mut self,
        request: proto::RpcCall,
    ) -> Result<proto::RpcResult, InlineProtocolV3Error> {
        use proto::realtime_v3_request::Body as Request;
        use proto::realtime_v3_response::Body as Response;
        let read_only = proto::Method::try_from(request.method)
            .map(crate::realtime::rpc_method_is_read_only)
            .unwrap_or(false);
        let response = self
            .invoke(proto::RealtimeV3Request {
                body: Some(Request::Rpc(request)),
            })
            .await?;
        let body = response_body(response)
            .map_err(|error| authenticated_application_result_failure(read_only, error))?;
        match body {
            Response::RpcResult(result) => Ok(result),
            Response::RpcError(error) => Err(rpc_error(error)),
            _ => Err(authenticated_application_result_failure(
                read_only,
                InlineProtocolV3Error::UnexpectedResponse,
            )),
        }
    }

    /// Invokes a typed RPC using the same request mapping as Realtime V2.
    pub async fn call<R>(&mut self, request: R) -> Result<R::Response, InlineProtocolV3Error>
    where
        R: crate::realtime::RpcRequest,
    {
        let read_only = crate::realtime::rpc_method_is_read_only(R::METHOD);
        let result = self
            .call_rpc(proto::RpcCall {
                method: R::METHOD as i32,
                input: Some(request.into_rpc_input()),
            })
            .await?
            .result
            .ok_or_else(|| {
                authenticated_application_result_failure(
                    read_only,
                    InlineProtocolV3Error::UnexpectedResponse,
                )
            })?;
        R::response_from_rpc_result(result).map_err(|error| {
            authenticated_application_result_failure(
                read_only,
                InlineProtocolV3Error::Rpc {
                    status: 0,
                    error_code: proto::rpc_error::Code::Unknown as i32,
                    message: error.to_string(),
                },
            )
        })
    }

    /// Binds this temporary connection to an authenticated permanent key.
    pub async fn bind_temporary(
        &mut self,
        permanent: &InlineProtocolAuthorization,
    ) -> Result<(), InlineProtocolV3Error> {
        let permanent: Authorization = permanent.clone().into();
        let result = self
            .request(false, |session, now| {
                session.bind_temporary(&permanent, now)
            })
            .await?;
        if let Some(code) =
            decode_rpc_error_code(&result).map_err(|_| InlineProtocolV3Error::Protocol)?
        {
            return Err(carrier_rpc_error(code));
        }
        if !inline_session::is_bool_true(&result) {
            return Err(InlineProtocolV3Error::Protocol);
        }
        Ok(())
    }

    /// Queues one request in the session, sends it, and waits for its result
    /// body. Errors after the bytes left are commit-unknown for writes.
    async fn request(
        &mut self,
        read_only: bool,
        queue: impl FnOnce(&mut Session, Now) -> Result<RequestId, SendError>,
    ) -> Result<Vec<u8>, InlineProtocolV3Error> {
        let id = queue(&mut self.session, self.clock.now()).map_err(send_error)?;
        let outcome = self.await_result(id).await;
        let attempted = self.attempted.remove(&id);
        outcome.map_err(|error| classify_application_send_error(error, read_only, attempted))
    }

    async fn await_result(&mut self, id: RequestId) -> Result<Vec<u8>, InlineProtocolV3Error> {
        self.flush().await?;
        loop {
            while let Some(event) = self.events.pop_front() {
                match event {
                    Event::Result { id: result, body } if result == id => return Ok(body),
                    Event::MalformedResult { id: result } if result == id => {
                        return Err(InlineProtocolV3Error::Protocol);
                    }
                    Event::Released { id: released, .. } if released == id => {
                        // The session's own close reason follows its releases.
                        let reason = self.events.iter().find_map(|event| match event {
                            Event::Closed(reason) => Some(*reason),
                            _ => None,
                        });
                        return Err(reason.map_or(InlineProtocolV3Error::Closed, close_error));
                    }
                    Event::Closed(reason) => return Err(close_error(reason)),
                    other => self.keep_unclaimed(other)?,
                }
            }
            self.receive().await?;
        }
    }

    /// Keeps what the serialized path cannot use yet: pushed updates wait for
    /// the multiplexed session owner.
    fn keep_unclaimed(&mut self, event: Event) -> Result<(), InlineProtocolV3Error> {
        if let Event::Update(payload) = event {
            if self.updates_overflowed {
                return Ok(());
            }
            if self.pending_update_payloads.len() >= PENDING_UPDATE_CAPACITY
                || self.pending_update_bytes.saturating_add(payload.len())
                    > PENDING_UPDATE_BYTE_CAPACITY
            {
                self.updates_overflowed = true;
                self.pending_update_payloads.clear();
                self.pending_update_bytes = 0;
                return Ok(());
            }
            self.pending_update_bytes += payload.len();
            self.pending_update_payloads.push_back(payload);
        }
        Ok(())
    }

    /// Reads one server frame within the request timeout and feeds it in.
    async fn receive(&mut self) -> Result<(), InlineProtocolV3Error> {
        let frame = tokio::time::timeout(self.request_timeout, read_frame(&mut self.socket))
            .await
            .map_err(|_| InlineProtocolV3Error::Timeout)?;
        match frame {
            Ok(frame) => {
                self.session
                    .handle_input(Input::Frame(self.clock.now(), &frame));
                self.flush().await
            }
            Err(error) => {
                self.session
                    .handle_input(Input::LinkClosed(self.clock.now()));
                Err(error)
            }
        }
    }

    /// Sends everything the session queued and collects its events.
    async fn flush(&mut self) -> Result<(), InlineProtocolV3Error> {
        loop {
            match self.session.poll_output() {
                Output::Transmit(transmit) => {
                    // A cancelled or failed sink future can still have handed
                    // bytes to the kernel. Mark the request before awaiting.
                    self.attempted.extend(transmit.carries.iter().copied());
                    let sent = tokio::time::timeout(
                        self.request_timeout,
                        self.socket.send(WsMessage::Binary(transmit.bytes.into())),
                    )
                    .await
                    .map_err(|_| InlineProtocolV3Error::Timeout)
                    .and_then(|sent| sent.map_err(InlineProtocolV3Error::from));
                    if let Err(error) = sent {
                        self.session
                            .handle_input(Input::LinkClosed(self.clock.now()));
                        return Err(error);
                    }
                }
                Output::Event(event) => self.events.push_back(event),
                Output::Timeout(_) => break,
            }
        }
        record_server_time(&self.session);
        Ok(())
    }
}

fn send_error(error: SendError) -> InlineProtocolV3Error {
    match error {
        SendError::NotOpen => InlineProtocolV3Error::Closed,
        SendError::Encode | SendError::InvalidBinding => InlineProtocolV3Error::Protocol,
    }
}

fn close_error(reason: CloseReason) -> InlineProtocolV3Error {
    match reason {
        CloseReason::Protocol => InlineProtocolV3Error::Protocol,
        CloseReason::PingTimeout => InlineProtocolV3Error::Timeout,
        CloseReason::LinkClosed | CloseReason::Requested => InlineProtocolV3Error::Closed,
    }
}

fn record_server_time(session: &Session) {
    if let Some(offset) = session.server_time_offset_ms() {
        set_inline_protocol_server_time_offset_millis(Some(offset));
    }
}

/// Sends one binary WebSocket message within `timeout`.
async fn send_frame(socket: &mut WebSocket, bytes: Vec<u8>, timeout: Duration) -> bool {
    matches!(
        tokio::time::timeout(timeout, socket.send(WsMessage::Binary(bytes.into()))).await,
        Ok(Ok(()))
    )
}

/// Reads the next binary WebSocket message, mapping a close to its error.
async fn read_frame(socket: &mut WebSocket) -> Result<Vec<u8>, InlineProtocolV3Error> {
    loop {
        let message = socket.next().await.ok_or(InlineProtocolV3Error::Closed)??;
        match message {
            WsMessage::Binary(frame) => return Ok(frame.to_vec()),
            WsMessage::Close(Some(frame))
                if u16::from(frame.code) == SESSION_REVOKED_CLOSE_CODE =>
            {
                return Err(authorization_close_error(frame.reason.as_ref()));
            }
            WsMessage::Close(_) => return Err(InlineProtocolV3Error::Closed),
            _ => continue,
        }
    }
}

struct PendingSessionRpc {
    method: proto::Method,
    read_only: bool,
    attempted: Arc<AtomicBool>,
    response: oneshot::Sender<Result<proto::rpc_result::Result, crate::realtime::RealtimeError>>,
}

/// Owns a promoted connection: multiplexes RPCs from the session facade,
/// delivers pushed updates, and keeps the link alive with pings.
pub(crate) async fn run_inline_protocol_v3_session(
    connection: InlineProtocolV3Connection,
    mut commands: mpsc::Receiver<crate::realtime::SessionCommand>,
    events: broadcast::Sender<crate::realtime::RealtimeEvent>,
    closed: watch::Sender<bool>,
) {
    use crate::realtime::{
        DEFAULT_HEARTBEAT_INTERVAL, DEFAULT_HEARTBEAT_TIMEOUT, RealtimeError, SessionCommand,
    };

    let InlineProtocolV3Connection {
        mut socket,
        mut session,
        clock,
        request_timeout,
        events: unclaimed,
        mut pending_update_payloads,
        updates_overflowed,
        ..
    } = connection;
    // Updates were dropped before this owner took the session: end it, so
    // the client reconnects and its sync fetches what was missed.
    if updates_overflowed {
        let _ = closed.send(true);
        return;
    }
    let mut owner = SessionOwner {
        pending: HashMap::new(),
        events: &events,
        authentication_invalidated: false,
        // The session signals the boundary once; a serialized call before the
        // handoff may already have consumed it.
        rotation_requested: session.temporary_key_rotation_due(clock.now()),
    };

    while let Some(payload) = pending_update_payloads.pop_front() {
        if !owner.deliver_update(&payload) {
            let _ = closed.send(true);
            return;
        }
    }
    for event in unclaimed {
        owner.handle(&mut session, event);
    }
    session.start_heartbeat(
        Heartbeat {
            interval: DEFAULT_HEARTBEAT_INTERVAL,
            timeout: DEFAULT_HEARTBEAT_TIMEOUT,
        },
        clock.now(),
    );

    loop {
        // Drain the session after every input.
        let deadline = loop {
            match session.poll_output() {
                Output::Transmit(transmit) => {
                    for id in &transmit.carries {
                        if let Some(rpc) = owner.pending.get(id) {
                            rpc.attempted.store(true, Ordering::Release);
                        }
                    }
                    // A black-holed link must not freeze pings, commands, and
                    // rotation behind one write.
                    if !send_frame(&mut socket, transmit.bytes, request_timeout).await {
                        session.handle_input(Input::LinkClosed(clock.now()));
                    }
                }
                Output::Event(event) => owner.handle(&mut session, event),
                Output::Timeout(deadline) => break deadline,
            }
        };
        record_server_time(&session);
        if session.is_closed() {
            break;
        }
        owner.pending.retain(|id, rpc| {
            let keep = !rpc.response.is_closed();
            if !keep {
                session.cancel(*id);
            }
            keep
        });
        if owner.rotation_requested && owner.pending.is_empty() {
            break;
        }
        let rotation_requested = owner.rotation_requested;
        tokio::select! {
            _ = async {
                match deadline {
                    Some(at) => tokio::time::sleep_until(clock.deadline(at)).await,
                    None => std::future::pending().await,
                }
            } => {
                session.handle_input(Input::Timeout(clock.now()));
            }
            command = commands.recv(), if !rotation_requested => {
                let Some(SessionCommand::Invoke { method, input, admission, attempted, response }) = command else {
                    break;
                };
                // The timer and command can become ready in the same select
                // turn. Recheck the authenticated clock at the application
                // admission boundary so an exact-boundary command is rejected
                // as known-not-sent instead of leaking onto the old key.
                if session.temporary_key_rotation_due(clock.now()) {
                    owner.rotation_requested = true;
                    let _ = response.send(Err(RealtimeError::ConnectionClosed));
                    continue;
                }
                if !crate::realtime::admit_session_command(&admission) {
                    continue;
                }
                let request = proto::RealtimeV3Request {
                    body: Some(proto::realtime_v3_request::Body::Rpc(proto::RpcCall {
                        method: method as i32,
                        input: Some(input),
                    })),
                };
                match session.invoke(&request.encode_to_vec(), clock.now()) {
                    Ok(id) => {
                        owner.pending.insert(id, PendingSessionRpc {
                            method,
                            read_only: crate::realtime::rpc_method_is_read_only(method),
                            attempted,
                            response,
                        });
                    }
                    Err(error) => {
                        let _ = response.send(Err(realtime_error_from_v3(send_error(error))));
                    }
                }
            }
            frame = read_frame(&mut socket) => {
                match frame {
                    Ok(frame) => session.handle_input(Input::Frame(clock.now(), &frame)),
                    Err(error) => {
                        // Any other 4401 (`authorization_unavailable`: the
                        // server no longer holds this temporary key, e.g. after
                        // a deploy) ends this socket like a plain close. The
                        // reconnect then exchanges a fresh temporary key with
                        // the permanent one instead of logging the account out.
                        if live_close_invalidates_account(&error) {
                            owner.authentication_invalidated = true;
                            let _ = events.send(crate::realtime::RealtimeEvent::AuthenticationInvalidated);
                        }
                        session.handle_input(Input::LinkClosed(clock.now()));
                    }
                }
            }
        }
    }

    // Best effort: the server retains unacknowledged results for resend.
    if !session.is_closed() {
        session.flush_acks(clock.now());
        session.close(CloseReason::Requested);
    }
    loop {
        match session.poll_output() {
            Output::Transmit(transmit) => {
                let _ = send_frame(&mut socket, transmit.bytes, request_timeout).await;
            }
            Output::Event(event) => owner.handle(&mut session, event),
            Output::Timeout(_) => break,
        }
    }
    let _ = closed.send(true);
}

/// The multiplexed owner's view of session events.
struct SessionOwner<'a> {
    pending: HashMap<RequestId, PendingSessionRpc>,
    events: &'a broadcast::Sender<crate::realtime::RealtimeEvent>,
    authentication_invalidated: bool,
    rotation_requested: bool,
}

impl SessionOwner<'_> {
    fn handle(&mut self, session: &mut Session, event: Event) {
        use crate::realtime::{RealtimeError, RealtimeEvent};
        match event {
            Event::Result { id, body } => {
                let Some(rpc) = self.pending.remove(&id) else {
                    return;
                };
                match decode_session_rpc_response(&body) {
                    Ok(Ok(result)) => {
                        if let Err(error) =
                            crate::realtime::validate_rpc_result_for_method(rpc.method, &result)
                        {
                            let error = authenticated_result_failure(rpc.read_only, error);
                            let _ = rpc.response.send(Err(error));
                            session.close(CloseReason::Protocol);
                            return;
                        }
                        let _ = rpc.response.send(Ok(result));
                    }
                    // A valid application error is request-local and does not
                    // compromise request/result correlation for the session.
                    Ok(Err(error)) => {
                        let _ = rpc.response.send(Err(error));
                    }
                    // An authenticated rpc_result that cannot be decoded is a
                    // session-level protocol failure. Keeping the socket alive
                    // would strand transaction ownership on a connection whose
                    // request/result correlation is no longer trustworthy.
                    Err(error) => {
                        let error = authenticated_result_failure(rpc.read_only, error);
                        let _ = rpc.response.send(Err(error));
                        session.close(CloseReason::Protocol);
                    }
                }
            }
            Event::MalformedResult { id } => {
                if let Some(rpc) = self.pending.remove(&id) {
                    let error = authenticated_result_failure(
                        rpc.read_only,
                        RealtimeError::InlineProtocol {
                            message: "invalid gzip_packed result".into(),
                        },
                    );
                    let _ = rpc.response.send(Err(error));
                }
            }
            Event::Update(payload) => {
                if !self.deliver_update(&payload) {
                    session.close(CloseReason::Protocol);
                }
            }
            Event::Pong { ping_id } => {
                let _ = self.events.send(RealtimeEvent::Pong {
                    nonce: ping_id as u64,
                });
            }
            Event::RotationDue => {
                // Stop admitting new work at the authenticated 80% boundary.
                // Existing RPCs are allowed to settle; their callers retain
                // the normal commit-unknown behavior if the transport closes.
                self.rotation_requested = true;
            }
            Event::Released { id, .. } => {
                if let Some(rpc) = self.pending.remove(&id) {
                    let error = if self.authentication_invalidated {
                        authentication_invalidated_realtime_error()
                    } else {
                        RealtimeError::ConnectionClosed
                    };
                    let _ = rpc.response.send(Err(error));
                }
            }
            Event::Established(_) | Event::Closed(_) => {}
        }
    }

    /// Returns false when the payload is undecodable, which ends the session.
    fn deliver_update(&self, payload: &[u8]) -> bool {
        match realtime_event_from_update_payload(payload) {
            Ok(Some(event)) => {
                let _ = self.events.send(event);
                true
            }
            Ok(None) => true,
            Err(_) => false,
        }
    }
}

fn authenticated_result_failure(
    read_only: bool,
    error: crate::realtime::RealtimeError,
) -> crate::realtime::RealtimeError {
    if read_only {
        error
    } else {
        crate::realtime::RealtimeError::CommitOutcomeUnknown
    }
}

#[cfg(test)]
fn realtime_send_error_after_admission(
    error: crate::realtime::RealtimeError,
    read_only: bool,
    write_admitted: bool,
) -> crate::realtime::RealtimeError {
    if write_admitted && !read_only {
        match error {
            crate::realtime::RealtimeError::Timeout { .. }
            | crate::realtime::RealtimeError::ConnectionClosed
            | crate::realtime::RealtimeError::WebSocket(_) => {
                crate::realtime::RealtimeError::CommitOutcomeUnknown
            }
            other => other,
        }
    } else {
        error
    }
}

fn decode_session_rpc_response(
    payload: &[u8],
) -> Result<
    Result<proto::rpc_result::Result, crate::realtime::RealtimeError>,
    crate::realtime::RealtimeError,
> {
    use crate::realtime::RealtimeError;
    use proto::realtime_v3_response::Body as ResponseBody;

    if let Some(code) =
        decode_rpc_error_code(payload).map_err(|_| RealtimeError::InlineProtocol {
            message: "invalid carrier rpc error".into(),
        })?
    {
        return Ok(Err(carrier_realtime_rpc_error(code)));
    }

    let InlineApplicationObject::Result(payload) = decode_inline_application_object(payload)
        .map_err(|_| RealtimeError::InlineProtocol {
            message: "invalid application result".into(),
        })?
    else {
        return Err(RealtimeError::InlineProtocol {
            message: "invalid application result".into(),
        });
    };
    let response = proto::RealtimeV3Response::decode(payload.as_slice())?;
    match response.body {
        Some(ResponseBody::RpcResult(result)) => {
            let result = result.result.ok_or(RealtimeError::MissingResult)?;
            Ok(Ok(result))
        }
        Some(ResponseBody::RpcError(error)) => Ok(Err(realtime_rpc_error(error))),
        _ => Err(RealtimeError::InlineProtocol {
            message: "unexpected application response".into(),
        }),
    }
}

fn realtime_event_from_update_payload(
    payload: &[u8],
) -> Result<Option<crate::realtime::RealtimeEvent>, prost::DecodeError> {
    use crate::realtime::RealtimeEvent;

    let update = proto::RealtimeV3Update::decode(payload)?;
    Ok(update.message.and_then(|message| match message.payload {
        Some(proto::server_message::Payload::Update(update)) => {
            Some(RealtimeEvent::Updates(update.updates))
        }
        Some(proto::server_message::Payload::Grid(event)) => Some(RealtimeEvent::Grid(event)),
        Some(proto::server_message::Payload::Bot(event)) => Some(RealtimeEvent::Bot(event)),
        None => None,
    }))
}

#[cfg(test)]
fn temporary_key_rotation_due_at(
    server_now_seconds: i64,
    temporary: bool,
    expires_at: Option<i32>,
) -> bool {
    if !temporary {
        return false;
    }
    let Some(expires_at) = expires_at else {
        return true;
    };
    server_now_seconds >= i64::from(expires_at).saturating_sub(TEMPORARY_KEY_ROTATION_LEAD_SECONDS)
}

fn realtime_rpc_error(error: proto::RpcError) -> crate::realtime::RealtimeError {
    let error_name = proto::rpc_error::Code::try_from(error.error_code)
        .map(|code| code.as_str_name().to_owned())
        .unwrap_or_else(|_| "UNKNOWN".into());
    crate::realtime::RealtimeError::RpcError {
        code: error.code,
        error_code: error.error_code,
        friendly: format!("Inline RPC error {error_name} (status {})", error.code),
        error_name,
        message: error.message,
    }
}

fn carrier_realtime_rpc_error(code: i32) -> crate::realtime::RealtimeError {
    if code == 504 {
        return crate::realtime::RealtimeError::CommitOutcomeUnknown;
    }
    if code == 503 {
        return crate::realtime::RealtimeError::RpcError {
            code,
            error_code: proto::rpc_error::Code::Unknown as i32,
            error_name: "REJECTED_BEFORE_EXECUTION".into(),
            message: "Realtime application rejected before execution".into(),
            friendly: "Realtime application rejected before execution (status 503)".into(),
        };
    }
    crate::realtime::RealtimeError::InlineProtocol {
        message: format!("Inline Protocol carrier error {code}"),
    }
}

fn realtime_error_from_v3(error: InlineProtocolV3Error) -> crate::realtime::RealtimeError {
    match error {
        InlineProtocolV3Error::Rpc {
            status,
            error_code,
            message,
        } => realtime_rpc_error(proto::RpcError {
            req_msg_id: 0,
            error_code,
            message,
            code: status,
            retry_after_seconds: 0,
        }),
        InlineProtocolV3Error::Timeout => crate::realtime::RealtimeError::Timeout {
            operation: "Inline Protocol",
            timeout: Duration::from_secs(60),
        },
        InlineProtocolV3Error::CommitOutcomeUnknown => {
            crate::realtime::RealtimeError::CommitOutcomeUnknown
        }
        InlineProtocolV3Error::Closed => crate::realtime::RealtimeError::ConnectionClosed,
        InlineProtocolV3Error::AuthorizationInvalidated | InlineProtocolV3Error::SessionRevoked => {
            crate::realtime::RealtimeError::AuthenticationInvalidated
        }
        InlineProtocolV3Error::UpdateBufferOverflow => {
            crate::realtime::RealtimeError::EventLagged { skipped: 1 }
        }
        other => crate::realtime::RealtimeError::InlineProtocol {
            message: other.to_string(),
        },
    }
}

fn authorization_close_error(reason: &str) -> InlineProtocolV3Error {
    if reason == SESSION_REVOKED_CONFIRMED_REASON {
        InlineProtocolV3Error::SessionRevoked
    } else {
        InlineProtocolV3Error::AuthorizationInvalidated
    }
}

/// Whether an error that ended a live, authenticated socket proves the account
/// session is gone. Only the server's confirmed revocation does; a recoverable
/// 4401 must reconnect (and regenerate the temporary key), never log out.
fn live_close_invalidates_account(error: &InlineProtocolV3Error) -> bool {
    error.is_session_revoked()
}

fn authentication_invalidated_realtime_error() -> crate::realtime::RealtimeError {
    crate::realtime::RealtimeError::AuthenticationInvalidated
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::*;
    use inline_protocol::secure::MAX_GZIP_OUTPUT_BYTES;
    use inline_protocol::secure::auth_key_id;

    fn gzip_stream(object: &[u8]) -> Vec<u8> {
        use std::io::Write as _;
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder.write_all(object).unwrap();
        encoder.finish().unwrap()
    }

    fn pack(stream: &[u8]) -> Vec<u8> {
        let mut body = inline_protocol::secure::GZIP_PACKED_CONSTRUCTOR
            .to_le_bytes()
            .to_vec();
        // TL bytes: long form for streams of 254 bytes or more.
        if stream.len() < 254 {
            body.push(stream.len() as u8);
        } else {
            body.push(254);
            body.extend_from_slice(&(stream.len() as u32).to_le_bytes()[..3]);
        }
        body.extend_from_slice(stream);
        while !body.len().is_multiple_of(4) {
            body.push(0);
        }
        body
    }

    #[test]
    fn unpacks_gzip_packed_results_with_a_bounded_decoder() {
        let object = vec![0x41_u8; 4_096];
        assert_eq!(unpack_gzip(pack(&gzip_stream(&object))).unwrap(), object);
        assert_eq!(unpack_gzip(object.clone()).unwrap(), object);

        let mut corrupt = gzip_stream(&object);
        let crc = corrupt.len() - 8;
        corrupt[crc] ^= 0xff;
        assert!(unpack_gzip(pack(&corrupt)).is_err());

        let oversized = vec![0_u8; MAX_GZIP_OUTPUT_BYTES + 1];
        assert!(unpack_gzip(pack(&gzip_stream(&oversized))).is_err());
    }

    #[test]
    fn authorization_round_trips_without_debugging_key_material() {
        let key = [7_u8; 256];
        let authorization = InlineProtocolAuthorization {
            key,
            key_id: auth_key_id(&key).unwrap(),
            server_salt: 42,
            temporary: true,
            expires_at: Some(1_700_086_400),
        };
        let encoded = serde_json::to_string(&authorization).unwrap();
        assert!(!format!("{authorization:?}").contains(&URL_SAFE_NO_PAD.encode(key)));
        assert_eq!(
            serde_json::from_str::<InlineProtocolAuthorization>(&encoded).unwrap(),
            authorization
        );
    }

    #[test]
    fn unauthenticated_application_rpc_is_request_scoped() {
        assert!(
            !InlineProtocolV3Error::Rpc {
                status: 16,
                error_code: proto::rpc_error::Code::Unauthenticated as i32,
                message: "request rejected".into(),
            }
            .is_authorization_invalidated()
        );
    }

    #[test]
    fn bundled_production_ring_is_valid_and_contains_rotation_overlap() {
        let ring = inline_protocol_production_public_key_ring().unwrap();
        let canonical: PublishedPublicKeyRing = serde_json::from_str(include_str!(
            "../../../packages/protocol/trust-roots/inline-protocol-production.json"
        ))
        .unwrap();
        assert_eq!(ring, canonical.rsa_public_key_ring);
    }

    #[test]
    fn application_deadline_status_remains_an_application_error() {
        let error = proto::RpcError {
            code: 504,
            error_code: proto::rpc_error::Code::InternalError as i32,
            message: "deadline elapsed".into(),
            ..Default::default()
        };
        assert!(matches!(
            rpc_error(error.clone()),
            InlineProtocolV3Error::Rpc { status: 504, .. }
        ));
        assert!(matches!(
            realtime_rpc_error(error),
            crate::realtime::RealtimeError::RpcError { code: 504, .. }
        ));
    }

    #[test]
    fn carrier_deadline_is_commit_unknown_for_direct_requests() {
        let payload = inline_protocol::secure::encode_rpc_error(504, "deadline").unwrap();
        let code = decode_rpc_error_code(&payload).unwrap();
        assert_eq!(code, Some(504));
        assert!(matches!(
            carrier_rpc_error(code.unwrap()),
            InlineProtocolV3Error::CommitOutcomeUnknown
        ));
    }

    #[test]
    fn carrier_preexecution_rejection_remains_request_local() {
        let payload = inline_protocol::secure::encode_rpc_error(503, "overloaded").unwrap();
        let code = decode_rpc_error_code(&payload).unwrap();
        assert_eq!(code, Some(503));
        assert!(matches!(
            carrier_rpc_error(code.unwrap()),
            InlineProtocolV3Error::Rpc { status: 503, .. }
        ));
    }

    #[test]
    fn application_send_classification_requires_write_admission() {
        assert!(matches!(
            classify_application_send_error(InlineProtocolV3Error::Timeout, false, false),
            InlineProtocolV3Error::Timeout
        ));
        assert!(matches!(
            classify_application_send_error(InlineProtocolV3Error::Closed, false, true),
            InlineProtocolV3Error::CommitOutcomeUnknown
        ));
        assert!(matches!(
            classify_application_send_error(InlineProtocolV3Error::Timeout, true, true),
            InlineProtocolV3Error::Timeout
        ));
        assert!(matches!(
            classify_application_send_error(InlineProtocolV3Error::Protocol, false, true,),
            InlineProtocolV3Error::Protocol
        ));
    }

    #[test]
    fn direct_authenticated_result_failure_preserves_mutation_uncertainty() {
        assert!(matches!(
            authenticated_application_result_failure(false, InlineProtocolV3Error::Protocol),
            InlineProtocolV3Error::CommitOutcomeUnknown
        ));
        assert!(matches!(
            authenticated_application_result_failure(true, InlineProtocolV3Error::Protocol),
            InlineProtocolV3Error::Protocol
        ));
    }

    #[test]
    fn actor_send_error_classification_keeps_prewrite_failures_retryable() {
        let timeout = || crate::realtime::RealtimeError::Timeout {
            operation: "Inline Protocol",
            timeout: Duration::from_secs(1),
        };
        assert!(matches!(
            realtime_send_error_after_admission(timeout(), false, false),
            crate::realtime::RealtimeError::Timeout { .. }
        ));
        assert!(matches!(
            realtime_send_error_after_admission(timeout(), false, true),
            crate::realtime::RealtimeError::CommitOutcomeUnknown
        ));
        assert!(matches!(
            realtime_send_error_after_admission(timeout(), true, true),
            crate::realtime::RealtimeError::Timeout { .. }
        ));
    }

    #[test]
    fn maps_v3_push_payloads_into_the_existing_session_event_stream() {
        let update = proto::Update::default();
        let payload = proto::RealtimeV3Update {
            message: Some(proto::ServerMessage {
                payload: Some(proto::server_message::Payload::Update(
                    proto::UpdatesPayload {
                        updates: vec![update.clone()],
                    },
                )),
            }),
        }
        .encode_to_vec();
        assert_eq!(
            realtime_event_from_update_payload(&payload).unwrap(),
            Some(crate::realtime::RealtimeEvent::Updates(vec![update]))
        );
    }

    #[test]
    fn explicit_session_revocation_is_terminal_authentication_failure() {
        assert!(InlineProtocolV3Error::AuthorizationInvalidated.is_authorization_invalidated());
        assert!(InlineProtocolV3Error::SessionRevoked.is_authorization_invalidated());
        assert!(!InlineProtocolV3Error::Closed.is_authorization_invalidated());
    }

    #[test]
    fn only_a_confirmed_revocation_close_proves_the_session_is_gone() {
        let confirmed = authorization_close_error("session_revoked_confirmed");
        assert!(confirmed.is_session_revoked());
        assert!(confirmed.is_authorization_invalidated());
        for reason in ["authorization_unavailable", "", "session_revoked"] {
            let recoverable = authorization_close_error(reason);
            assert!(!recoverable.is_session_revoked(), "{reason}");
            assert!(recoverable.is_authorization_invalidated(), "{reason}");
        }
    }

    #[test]
    fn a_recoverable_4401_on_a_live_socket_reconnects_instead_of_logging_out() {
        // A temporary key the server no longer holds (e.g. after a deploy)
        // must not clear the stored session: the reconnect regenerates it.
        for reason in ["authorization_unavailable", "", "session_revoked"] {
            assert!(
                !live_close_invalidates_account(&authorization_close_error(reason)),
                "{reason}"
            );
        }
        assert!(!live_close_invalidates_account(
            &InlineProtocolV3Error::Closed
        ));
        assert!(!live_close_invalidates_account(
            &InlineProtocolV3Error::AuthorizationInvalidated
        ));
        assert!(live_close_invalidates_account(&authorization_close_error(
            "session_revoked_confirmed"
        )));
    }

    #[test]
    fn temporary_key_rotation_uses_the_authenticated_80_percent_boundary() {
        let expires_at = 100_000_i32;
        assert!(!temporary_key_rotation_due_at(
            i64::from(expires_at) - TEMPORARY_KEY_ROTATION_LEAD_SECONDS - 1,
            true,
            Some(expires_at),
        ));
        assert!(temporary_key_rotation_due_at(
            i64::from(expires_at) - TEMPORARY_KEY_ROTATION_LEAD_SECONDS,
            true,
            Some(expires_at),
        ));
        assert!(temporary_key_rotation_due_at(
            i64::from(expires_at) + 1,
            true,
            Some(expires_at),
        ));
        assert!(!temporary_key_rotation_due_at(
            i64::from(expires_at),
            false,
            None,
        ));
        assert!(temporary_key_rotation_due_at(0, true, None));
    }

    #[test]
    fn malformed_or_mismatched_application_results_are_terminal() {
        assert!(matches!(
            decode_session_rpc_response(&[0, 1, 2, 3]),
            Err(crate::realtime::RealtimeError::InlineProtocol { .. })
        ));

        let unexpected = proto::RealtimeV3Response {
            body: Some(proto::realtime_v3_response::Body::AuthBegin(
                proto::AuthBeginResult::default(),
            )),
        };
        let encoded = inline_protocol::secure::encode_inline_result(&unexpected.encode_to_vec())
            .expect("encode application result");
        assert!(matches!(
            decode_session_rpc_response(&encoded),
            Err(crate::realtime::RealtimeError::InlineProtocol { .. })
        ));

        let missing = proto::RealtimeV3Response {
            body: Some(proto::realtime_v3_response::Body::RpcResult(
                proto::RpcResult::default(),
            )),
        };
        let encoded = inline_protocol::secure::encode_inline_result(&missing.encode_to_vec())
            .expect("encode application result");
        assert!(matches!(
            decode_session_rpc_response(&encoded),
            Err(crate::realtime::RealtimeError::MissingResult)
        ));

        let mismatched = proto::rpc_result::Result::GetChats(proto::GetChatsResult::default());
        let mismatch = crate::realtime::validate_rpc_result_for_method(
            proto::Method::SendMessage,
            &mismatched,
        )
        .expect_err("mismatched typed result must fail validation");
        assert!(matches!(
            authenticated_result_failure(false, mismatch),
            crate::realtime::RealtimeError::CommitOutcomeUnknown
        ));

        assert!(matches!(
            authenticated_result_failure(true, crate::realtime::RealtimeError::MissingResult,),
            crate::realtime::RealtimeError::MissingResult
        ));
    }

    #[test]
    fn unauthenticated_application_rpc_does_not_poison_a_healthy_session() {
        let response = proto::RealtimeV3Response {
            body: Some(proto::realtime_v3_response::Body::RpcError(
                proto::RpcError {
                    req_msg_id: 0,
                    error_code: proto::rpc_error::Code::Unauthenticated as i32,
                    message: "request rejected".into(),
                    code: 401,
                    retry_after_seconds: 0,
                },
            )),
        };
        let encoded = inline_protocol::secure::encode_inline_result(&response.encode_to_vec())
            .expect("encode application result");
        assert!(matches!(
            decode_session_rpc_response(&encoded),
            Ok(Err(crate::realtime::RealtimeError::RpcError {
                code: 401,
                ..
            }))
        ));

        let deadline = inline_protocol::secure::encode_inline_result(
            &proto::RealtimeV3Response {
                body: Some(proto::realtime_v3_response::Body::RpcError(
                    proto::RpcError {
                        code: 504,
                        error_code: proto::rpc_error::Code::InternalError as i32,
                        message: "application deadline".into(),
                        ..Default::default()
                    },
                )),
            }
            .encode_to_vec(),
        )
        .unwrap();
        assert!(matches!(
            decode_session_rpc_response(&deadline),
            Ok(Err(crate::realtime::RealtimeError::RpcError {
                code: 504,
                ..
            }))
        ));
    }

    #[test]
    fn carrier_deadline_is_request_local_in_multiplexed_decoder() {
        let payload = inline_protocol::secure::encode_rpc_error(504, "deadline").unwrap();
        assert!(matches!(
            decode_session_rpc_response(&payload),
            Ok(Err(crate::realtime::RealtimeError::CommitOutcomeUnknown))
        ));

        let result = proto::RealtimeV3Response {
            body: Some(proto::realtime_v3_response::Body::RpcResult(
                proto::RpcResult {
                    req_msg_id: 0,
                    result: Some(proto::rpc_result::Result::GetMe(
                        proto::GetMeResult::default(),
                    )),
                },
            )),
        };
        let encoded =
            inline_protocol::secure::encode_inline_result(&result.encode_to_vec()).unwrap();
        assert!(matches!(
            decode_session_rpc_response(&encoded),
            Ok(Ok(proto::rpc_result::Result::GetMe(_)))
        ));
    }

    #[test]
    fn carrier_preexecution_rejection_does_not_poison_multiplexed_decoder() {
        let payload = inline_protocol::secure::encode_rpc_error(503, "overloaded").unwrap();
        assert!(matches!(
            decode_session_rpc_response(&payload),
            Ok(Err(crate::realtime::RealtimeError::RpcError {
                code: 503,
                error_name,
                ..
            })) if error_name == "REJECTED_BEFORE_EXECUTION"
        ));

        let result = proto::RealtimeV3Response {
            body: Some(proto::realtime_v3_response::Body::RpcResult(
                proto::RpcResult {
                    req_msg_id: 0,
                    result: Some(proto::rpc_result::Result::GetMe(
                        proto::GetMeResult::default(),
                    )),
                },
            )),
        };
        let encoded =
            inline_protocol::secure::encode_inline_result(&result.encode_to_vec()).unwrap();
        assert!(matches!(
            decode_session_rpc_response(&encoded),
            Ok(Ok(proto::rpc_result::Result::GetMe(_)))
        ));
    }
}

fn response_body(
    response: proto::RealtimeV3Response,
) -> Result<proto::realtime_v3_response::Body, InlineProtocolV3Error> {
    response
        .body
        .ok_or(InlineProtocolV3Error::UnexpectedResponse)
}

fn unix_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default()
}

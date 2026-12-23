//! Durable, resumable native upload support shared by Realtime V2 and V3.

use crate::photo_metadata::without_metadata;
use crate::{
    InlineProtocolV3Connection, InlineProtocolV3Error, RealtimeClient, RealtimeError,
    RealtimeSession,
};
use futures_util::stream::{FuturesUnordered, StreamExt as _};
use inline_protocol::proto;
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeek, AsyncSeekExt};

const HASH_READ_SIZE: usize = 1024 * 1024;
const NEGOTIATED_PART_SIZE: u32 = 512 * 1024;
const MAX_NEGOTIATED_PARTS: u32 = 1_000;
const MAX_PROCESSING_RETRY_SECONDS: u64 = 30;
const MAX_V3_RESUME_ATTEMPTS: u32 = 3;
const MAX_PART_SAVE_ATTEMPTS: u32 = 3;
const RECONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const PROCESSING_TIMEOUT: Duration = Duration::from_secs(600);
/// Parts in flight per file on a multiplexed session (the server admits 64
/// applications per account session and per-part saves are idempotent).
const PARALLEL_PARTS: usize = 4;
/// A file that fits in one part goes whole inside its create, which stores and finishes it in one
/// round trip. Servers that predate `inline_data` ignore it and the part uploads as usual.
const INLINE_MAX_BYTES: u64 = NEGOTIATED_PART_SIZE as u64;
/// The largest photo file this reads. A photo is read whole, so the size of
/// the file is checked first, by the server's limit for what is uploaded
/// (`INLINE_MEDIA_UPLOAD_MAX_BYTES` in `packages/protocol`): a file that only
/// its metadata or an attached video takes over it is refused too.
const PHOTO_MAX_BYTES: u64 = 40_000_000;

/// What earlier creates showed about the server, as Apple's `DurableUploadCoordinator` remembers
/// it. Process-wide; every create corrects it.
struct ServerTraits {
    /// The last create used the upload ID this client proposed: the server holds a part sent ahead
    /// of a create's reply until that create lands.
    takes_client_upload_ids: AtomicBool,
    /// Takes creates without a digest (`CreateUploadResult.size_at_finish`).
    takes_size_at_finish: AtomicBool,
}

impl ServerTraits {
    const fn new() -> Self {
        Self {
            takes_client_upload_ids: AtomicBool::new(false),
            takes_size_at_finish: AtomicBool::new(false),
        }
    }
}

static SERVER_TRAITS: ServerTraits = ServerTraits::new();

/// How one upload creates, chosen at its first create and kept for every resume and reopen. The
/// process-wide traits change as creates land, but a retried create must carry the identity its
/// first attempt did, or the server starts a new upload and every accepted part goes again.
#[derive(Clone, Copy, Debug, Default)]
struct UploadChoice {
    /// Creates without a digest, under `digestless_client_upload_id`. Unset until the first create.
    digestless: Option<bool>,
}

impl UploadChoice {
    /// The upload's choice, taken from what the server last showed when this is its first create.
    fn digestless(&mut self, traits: &ServerTraits) -> bool {
        *self
            .digestless
            .get_or_insert_with(|| traits.takes_size_at_finish.load(Ordering::Relaxed))
    }
}

/// The upload ID proposed for a client identity (Apple derives it the same way), so a replayed
/// create proposes the ID its first attempt did.
fn proposed_upload_id(client_upload_id: &[u8; 16]) -> Vec<u8> {
    let mut hash = Sha256::new();
    hash.update(b"inline-native-upload-id-v1:");
    hash.update(client_upload_id);
    hash.finalize()[..16].to_vec()
}

/// The identity of a create without a digest. The server rejects a replayed create whose digest
/// differs from the stored one, so creates with and without a digest never share an identity:
/// switching between them (a trait learned or forgotten between attempts) starts a new upload
/// instead of failing.
fn digestless_client_upload_id(client_upload_id: &[u8; 16]) -> [u8; 16] {
    let mut hash = Sha256::new();
    hash.update(b"inline-native-upload-digestless-v1:");
    hash.update(client_upload_id);
    let mut id = [0_u8; 16];
    id.copy_from_slice(&hash.finalize()[..16]);
    id
}

/// A create the server refused as malformed, as a server without digestless creates answers one.
fn is_rejected_create(error: &NativeUploadError) -> bool {
    let bad_request = proto::rpc_error::Code::BadRequest as i32;
    match error {
        NativeUploadError::V2(RealtimeError::RpcError { error_code, .. })
        | NativeUploadError::V3(InlineProtocolV3Error::Rpc { error_code, .. }) => {
            *error_code == bad_request
        }
        _ => false,
    }
}

fn bounded_processing_retry_seconds(seconds: u32) -> u64 {
    u64::from(seconds.max(1)).min(MAX_PROCESSING_RETRY_SECONDS)
}

fn valid_upload_geometry(created: &proto::CreateUploadResult, byte_count: u64) -> bool {
    if created.upload_id.len() != 16
        || created.part_size == 0
        || created.part_size != NEGOTIATED_PART_SIZE
        || created.part_count == 0
        || created.part_count > MAX_NEGOTIATED_PARTS
    {
        return false;
    }
    u64::from(created.part_count) == byte_count.div_ceil(u64::from(created.part_size))
}

/// High-level file input for a native Inline upload.
///
/// A photo goes up without its place, time and camera. Upload it as a document
/// to keep the file as it is.
#[derive(Clone, Debug)]
pub struct NativeUploadInput {
    /// Local file to read in bounded chunks.
    pub path: PathBuf,
    /// File name presented to recipients.
    pub file_name: String,
    /// MIME type supplied to media processing.
    pub mime_type: String,
    /// Media pipeline selected for the completed upload.
    pub kind: proto::UploadKind,
    /// Stable 16-byte retry identity. A random value is generated when absent.
    pub client_upload_id: Option<[u8; 16]>,
    /// Completed photo used as the video's thumbnail.
    pub thumbnail_file_unique_id: Option<String>,
    /// Optional video metadata.
    pub video: Option<proto::UploadVideoMetadata>,
    /// Optional voice metadata.
    pub voice: Option<proto::UploadVoiceMetadata>,
}

impl NativeUploadInput {
    /// Creates a file upload with no kind-specific metadata.
    pub fn new(
        path: impl Into<PathBuf>,
        file_name: impl Into<String>,
        mime_type: impl Into<String>,
        kind: proto::UploadKind,
    ) -> Self {
        Self {
            path: path.into(),
            file_name: file_name.into(),
            mime_type: mime_type.into(),
            kind,
            client_upload_id: None,
            thumbnail_file_unique_id: None,
            video: None,
            voice: None,
        }
    }
}

/// Authoritative progress reported after the server accepts a part.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct NativeUploadProgress {
    /// Bytes durably accepted by the server.
    pub accepted_bytes: u64,
    /// Total source size.
    pub total_bytes: u64,
}

/// Native upload failure.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum NativeUploadError {
    /// The source cannot be opened or changed while being uploaded.
    #[error("upload source error: {0}")]
    Source(#[from] std::io::Error),
    /// Realtime V2 transport or RPC failed.
    #[error("Realtime V2 upload failed: {0}")]
    V2(#[from] RealtimeError),
    /// Realtime V3 transport or RPC failed.
    #[error("Realtime V3 upload failed: {0}")]
    V3(#[from] InlineProtocolV3Error),
    /// The server returned invalid upload geometry or an unexpected result.
    #[error("invalid native upload response")]
    Protocol,
    /// Media processing rejected the complete file.
    #[error("upload finalization failed (code {code}, retryable: {retryable})")]
    Rejected {
        /// Protocol failure code.
        code: i32,
        /// Whether retrying may succeed.
        retryable: bool,
    },
    /// The server canceled the upload before it completed.
    #[error("upload canceled by server")]
    Canceled,
    /// The server expired the upload before it completed.
    #[error("upload expired before completion")]
    Expired,
    /// All bytes were accepted, but media processing did not finish in time.
    /// Retrying with the same upload identity reconciles the existing upload.
    #[error("upload processing timed out; retry with the same upload identity")]
    ProcessingTimedOut,
}

enum Transport<'a> {
    V2(&'a mut RealtimeClient),
    V2Session(&'a RealtimeSession),
    V3(&'a mut InlineProtocolV3Connection),
}

trait NativeUploadTransport {
    async fn create(
        &mut self,
        input: proto::CreateUploadInput,
    ) -> Result<proto::CreateUploadResult, NativeUploadError>;
    async fn save(
        &mut self,
        input: proto::SaveUploadPartInput,
    ) -> Result<proto::SaveUploadPartResult, NativeUploadError>;
    async fn state(
        &mut self,
        upload_id: Vec<u8>,
    ) -> Result<proto::GetUploadStateResult, NativeUploadError>;
    async fn finish(
        &mut self,
        upload_id: Vec<u8>,
    ) -> Result<proto::FinishUploadResult, NativeUploadError>;
    /// Another handle to the same carrier that may run calls concurrently with
    /// this one, when the carrier multiplexes requests.
    fn fork(&self) -> Option<Self>
    where
        Self: Sized,
    {
        None
    }
}

impl NativeUploadTransport for Transport<'_> {
    fn fork(&self) -> Option<Self> {
        match self {
            Self::V2Session(session) => Some(Self::V2Session(session)),
            Self::V2(_) | Self::V3(_) => None,
        }
    }

    async fn create(
        &mut self,
        input: proto::CreateUploadInput,
    ) -> Result<proto::CreateUploadResult, NativeUploadError> {
        Ok(match self {
            Self::V2(client) => client.call(input).await?,
            Self::V2Session(client) => client.call(input).await?,
            Self::V3(client) => client.call(input).await?,
        })
    }

    async fn save(
        &mut self,
        input: proto::SaveUploadPartInput,
    ) -> Result<proto::SaveUploadPartResult, NativeUploadError> {
        Ok(match self {
            Self::V2(client) => client.call(input).await?,
            Self::V2Session(client) => client.call(input).await?,
            Self::V3(client) => client.call(input).await?,
        })
    }

    async fn state(
        &mut self,
        upload_id: Vec<u8>,
    ) -> Result<proto::GetUploadStateResult, NativeUploadError> {
        let input = proto::GetUploadStateInput { upload_id };
        Ok(match self {
            Self::V2(client) => client.call(input).await?,
            Self::V2Session(client) => client.call(input).await?,
            Self::V3(client) => client.call(input).await?,
        })
    }

    async fn finish(
        &mut self,
        upload_id: Vec<u8>,
    ) -> Result<proto::FinishUploadResult, NativeUploadError> {
        // The thumbnail is named at create; finish names none of its own.
        let input = proto::FinishUploadInput {
            upload_id,
            thumbnail_file_unique_id: None,
            // The create already carried the size.
            byte_count: None,
        };
        Ok(match self {
            Self::V2(client) => client.call(input).await?,
            Self::V2Session(client) => client.call(input).await?,
            Self::V3(client) => client.call(input).await?,
        })
    }
}

impl NativeUploadTransport for RealtimeSession {
    fn fork(&self) -> Option<Self> {
        Some(self.clone())
    }

    async fn create(
        &mut self,
        input: proto::CreateUploadInput,
    ) -> Result<proto::CreateUploadResult, NativeUploadError> {
        Transport::V2Session(self).create(input).await
    }

    async fn save(
        &mut self,
        input: proto::SaveUploadPartInput,
    ) -> Result<proto::SaveUploadPartResult, NativeUploadError> {
        Transport::V2Session(self).save(input).await
    }

    async fn state(
        &mut self,
        upload_id: Vec<u8>,
    ) -> Result<proto::GetUploadStateResult, NativeUploadError> {
        Transport::V2Session(self).state(upload_id).await
    }

    async fn finish(
        &mut self,
        upload_id: Vec<u8>,
    ) -> Result<proto::FinishUploadResult, NativeUploadError> {
        Transport::V2Session(self).finish(upload_id).await
    }
}

/// Uploads a file through the typed Realtime V2 RPC carrier.
pub async fn upload_file_v2(
    client: &mut RealtimeClient,
    input: NativeUploadInput,
    mut progress: impl FnMut(NativeUploadProgress),
) -> Result<proto::UploadComplete, NativeUploadError> {
    upload(
        Transport::V2(client),
        input,
        &mut progress,
        &mut UploadChoice::default(),
    )
    .await
}

/// Uploads a file through a multiplexed typed Realtime V2 session.
pub async fn upload_file_session(
    client: &RealtimeSession,
    input: NativeUploadInput,
    mut progress: impl FnMut(NativeUploadProgress),
) -> Result<proto::UploadComplete, NativeUploadError> {
    upload(
        Transport::V2Session(client),
        input,
        &mut progress,
        &mut UploadChoice::default(),
    )
    .await
}

/// Uploads a file through the secure Realtime V3 RPC carrier.
pub async fn upload_file_v3(
    client: &mut InlineProtocolV3Connection,
    input: NativeUploadInput,
    progress: impl FnMut(NativeUploadProgress),
) -> Result<proto::UploadComplete, NativeUploadError> {
    upload_file_v3_resuming(client, input, progress, &mut UploadChoice::default()).await
}

async fn upload_file_v3_resuming(
    client: &mut InlineProtocolV3Connection,
    mut input: NativeUploadInput,
    mut progress: impl FnMut(NativeUploadProgress),
    choice: &mut UploadChoice,
) -> Result<proto::UploadComplete, NativeUploadError> {
    // The retry identity must outlive the carrier. Reusing it (and the upload's
    // create choice) makes create, part saves, and finish reconciliation safe
    // after an abrupt disconnect.
    input
        .client_upload_id
        .get_or_insert_with(|| *uuid::Uuid::new_v4().as_bytes());
    let mut resume_attempts = 0;
    let mut accepted_high_water = 0;
    loop {
        let result = upload(
            Transport::V3(client),
            input.clone(),
            &mut |accepted: NativeUploadProgress| {
                if accepted.accepted_bytes > accepted_high_water {
                    accepted_high_water = accepted.accepted_bytes;
                    resume_attempts = 0;
                }
                progress(accepted);
            },
            choice,
        )
        .await;
        match result {
            Ok(complete) => return Ok(complete),
            Err(error)
                if resumable_v3_upload_error(&error)
                    && resume_attempts < MAX_V3_RESUME_ATTEMPTS =>
            {
                loop {
                    resume_attempts += 1;
                    tokio::time::sleep(v3_resume_delay(resume_attempts)).await;
                    match tokio::time::timeout(RECONNECT_TIMEOUT, client.reconnect())
                        .await
                        .unwrap_or(Err(InlineProtocolV3Error::Timeout))
                    {
                        Ok(reconnected) => {
                            *client = reconnected;
                            break;
                        }
                        Err(error)
                            if resumable_v3_transport_error(&error)
                                && resume_attempts < MAX_V3_RESUME_ATTEMPTS => {}
                        Err(error) => return Err(NativeUploadError::V3(error)),
                    }
                }
            }
            Err(error) => return Err(error),
        }
    }
}

/// Uploads through a separate V3 transfer session with several parts in
/// flight. When that carrier drops, a new transfer session is opened and the
/// upload resumes on it with the same identity (accepted parts are reconciled,
/// not resent). Only when reopening fails, or keeps failing to move bytes,
/// does the rest go one part at a time on `client`.
pub async fn upload_file_v3_parallel(
    client: &mut InlineProtocolV3Connection,
    mut input: NativeUploadInput,
    mut progress: impl FnMut(NativeUploadProgress),
) -> Result<proto::UploadComplete, NativeUploadError> {
    input
        .client_upload_id
        .get_or_insert_with(|| *uuid::Uuid::new_v4().as_bytes());
    // Shared by every transfer session and the main-connection fallback.
    let mut choice = UploadChoice::default();
    // A second carrier pays for itself only beyond a few parts.
    let worth_parallel = tokio::fs::metadata(&input.path)
        .await
        .is_ok_and(|metadata| {
            metadata.len() > u64::from(NEGOTIATED_PART_SIZE) * PARALLEL_PARTS as u64
        });
    if worth_parallel {
        let main: &InlineProtocolV3Connection = client;
        let completed = upload_over_transfer_sessions(
            move || async move {
                match tokio::time::timeout(RECONNECT_TIMEOUT, main.open_transfer_session()).await {
                Ok(Ok(session)) => Some(session),
                Ok(Err(error)) => {
                    log::debug!(target: "inline::upload", "transfer session open failed: {error}");
                    None
                }
                Err(_) => {
                    log::debug!(target: "inline::upload", "transfer session open timed out");
                    None
                }
                }
            },
            &input,
            &mut progress,
            TransferReopenLimits::DEFAULT,
            &mut choice,
        )
        .await?;
        if let Some(complete) = completed {
            return Ok(complete);
        }
        log::debug!(target: "inline::upload", "resuming on the main connection");
    }
    upload_file_v3_resuming(client, input, progress, &mut choice).await
}

/// Bounds on reopening transfer sessions for one upload.
#[derive(Clone, Copy, Debug)]
struct TransferReopenLimits {
    /// Transfer sessions opened for one upload, however productive.
    max_sessions: u32,
    /// Consecutive reopens that either fail to open or end without a newly
    /// accepted part before the upload gives up on transfer sessions. A dead
    /// link therefore costs this many attempts, not a reopen loop.
    max_unproductive: u32,
    /// First backoff before a reopen; doubles per unproductive attempt.
    base_delay: Duration,
}

impl TransferReopenLimits {
    const DEFAULT: Self = Self {
        max_sessions: 16,
        max_unproductive: 2,
        base_delay: Duration::from_millis(250),
    };

    fn delay(&self, unproductive: u32) -> Duration {
        self.base_delay * (1_u32 << unproductive.min(3))
    }
}

/// Runs the upload over transfer sessions from `open`, reopening after a
/// transient carrier failure. Returns `None` when the caller should finish on
/// its main connection: the first open failed, reopening failed or stopped
/// moving bytes, the session cap was reached, or the carrier failed for a
/// reason a new session would not fix.
async fn upload_over_transfer_sessions<T: NativeUploadTransport, F>(
    // A plain closure returning a future (not an async closure) keeps the
    // upload future `Send` for callers that spawn it.
    mut open: impl FnMut() -> F,
    input: &NativeUploadInput,
    progress: &mut impl FnMut(NativeUploadProgress),
    limits: TransferReopenLimits,
    choice: &mut UploadChoice,
) -> Result<Option<proto::UploadComplete>, NativeUploadError>
where
    F: std::future::Future<Output = Option<T>>,
{
    let mut opened = 0_u32;
    let mut unproductive = 0_u32;
    let mut high_water = 0_u64;
    loop {
        if opened > 0 {
            if opened >= limits.max_sessions || unproductive >= limits.max_unproductive {
                log::debug!(target: "inline::upload", "not reopening a transfer session: {opened} opened, {unproductive} in a row without progress");
                return Ok(None);
            }
            tokio::time::sleep(limits.delay(unproductive)).await;
        }
        let Some(session) = open().await else {
            if opened == 0 {
                return Ok(None);
            }
            unproductive += 1;
            continue;
        };
        opened += 1;
        let before = high_water;
        let result = upload_with_transport(
            session,
            input.clone(),
            &mut |accepted| {
                high_water = high_water.max(accepted.accepted_bytes);
                progress(accepted);
            },
            choice,
        )
        .await;
        match result {
            Ok(complete) => return Ok(Some(complete)),
            Err(NativeUploadError::V2(error)) if reopenable_transfer_error(&error) => {
                if high_water > before {
                    unproductive = 0;
                } else {
                    unproductive += 1;
                }
                log::debug!(target: "inline::upload", "transfer session {opened} failed after {high_water} accepted bytes, reopening: {error}");
            }
            Err(NativeUploadError::V2(error)) => {
                log::debug!(target: "inline::upload", "transfer session failed: {error}");
                return Ok(None);
            }
            Err(error) => return Err(error),
        }
    }
}

/// Carrier failures a fresh transfer session can cure.
fn reopenable_transfer_error(error: &RealtimeError) -> bool {
    matches!(
        error,
        RealtimeError::CommitOutcomeUnknown
            | RealtimeError::ConnectionClosed
            | RealtimeError::Timeout { .. }
            | RealtimeError::WebSocket(_)
    )
}

fn resumable_v3_upload_error(error: &NativeUploadError) -> bool {
    matches!(error, NativeUploadError::V3(error) if resumable_v3_transport_error(error))
}

fn resumable_v3_transport_error(error: &InlineProtocolV3Error) -> bool {
    matches!(
        error,
        InlineProtocolV3Error::CommitOutcomeUnknown
            | InlineProtocolV3Error::Closed
            | InlineProtocolV3Error::Timeout
            | InlineProtocolV3Error::WebSocket(_)
    )
}

fn v3_resume_delay(attempt: u32) -> std::time::Duration {
    std::time::Duration::from_millis(250 * u64::from(1_u32 << attempt.saturating_sub(1).min(3)))
}

async fn upload(
    transport: Transport<'_>,
    input: NativeUploadInput,
    progress: &mut impl FnMut(NativeUploadProgress),
    choice: &mut UploadChoice,
) -> Result<proto::UploadComplete, NativeUploadError> {
    upload_with_transport(transport, input, progress, choice).await
}

async fn upload_with_transport(
    transport: impl NativeUploadTransport,
    input: NativeUploadInput,
    progress: &mut impl FnMut(NativeUploadProgress),
    choice: &mut UploadChoice,
) -> Result<proto::UploadComplete, NativeUploadError> {
    upload_with_processing_timeout(
        transport,
        input,
        progress,
        PROCESSING_TIMEOUT,
        &SERVER_TRAITS,
        choice,
    )
    .await
}

async fn upload_with_processing_timeout(
    mut transport: impl NativeUploadTransport,
    input: NativeUploadInput,
    progress: &mut impl FnMut(NativeUploadProgress),
    processing_timeout: Duration,
    traits: &ServerTraits,
    choice: &mut UploadChoice,
) -> Result<proto::UploadComplete, NativeUploadError> {
    let (mut file, byte_count) = open_source(&input).await?;
    if byte_count == 0 {
        return Err(NativeUploadError::Protocol);
    }
    let client_upload_id = input
        .client_upload_id
        .unwrap_or_else(|| *uuid::Uuid::new_v4().as_bytes());
    let metadata = match (input.video, input.voice) {
        (Some(video), None) => Some(proto::create_upload_input::Metadata::Video(video)),
        (None, Some(voice)) => Some(proto::create_upload_input::Metadata::Voice(voice)),
        (None, None) => None,
        _ => return Err(NativeUploadError::Protocol),
    };
    let inline_data = if byte_count <= INLINE_MAX_BYTES {
        Some(read_part(&mut file, 0, NEGOTIATED_PART_SIZE, byte_count).await?)
    } else {
        None
    };
    // A server that takes creates without a digest needs no read of the whole file first. Decided
    // once per upload: a resume keeps the first create's identity even after the traits changed.
    let digestless = choice.digestless(traits);
    let identity = if digestless {
        digestless_client_upload_id(&client_upload_id)
    } else {
        client_upload_id
    };
    let sha256 = if digestless {
        Vec::new()
    } else {
        file_sha256(&mut file, inline_data.as_deref()).await?
    };
    let mut create = proto::CreateUploadInput {
        client_upload_id: identity.to_vec(),
        file_name: input.file_name,
        mime_type: input.mime_type,
        byte_count,
        sha256,
        kind: input.kind as i32,
        thumbnail_file_unique_id: input.thumbnail_file_unique_id,
        metadata,
        inline_data,
        // Picked here, so part 0 can go right behind the create.
        upload_id: Some(proposed_upload_id(&identity)),
    };
    // A server that took this client's upload IDs before holds a part for an upload being created
    // until the create lands: part 0 goes without waiting for the create's reply.
    let mut ahead = match transport.fork() {
        Some(fork)
            if create.inline_data.is_none()
                && traits.takes_client_upload_ids.load(Ordering::Relaxed) =>
        {
            let part = read_part(&mut file, 0, NEGOTIATED_PART_SIZE, byte_count).await?;
            let upload_id = create.upload_id.clone().unwrap_or_default();
            Some(Box::pin(save_indexed(fork, upload_id, 0, part)))
        }
        _ => None,
    };
    let mut ahead_saved = None;
    let created = {
        let call = transport.create(create.clone());
        match ahead.as_mut() {
            None => call.await,
            Some(part) => {
                tokio::pin!(call);
                tokio::select! {
                    created = &mut call => created,
                    saved = part => {
                        ahead_saved = Some(saved.1);
                        call.await
                    }
                }
            }
        }
    };
    if ahead_saved.is_some() {
        ahead = None;
    }
    let mut created = match created {
        Err(error) if digestless && is_rejected_create(&error) => {
            // A server that no longer takes digestless creates (a rollback, a machine mid-deploy):
            // forget the trait and create again with the digest, under the caller's identity. The
            // refused create made no upload, so the upload switches for good: its resumes create
            // with the digest too.
            log::debug!(target: "inline::upload", "digestless create rejected, retrying with the digest: {error}");
            traits.takes_size_at_finish.store(false, Ordering::Relaxed);
            choice.digestless = Some(false);
            (ahead, ahead_saved) = (None, None);
            create.sha256 = file_sha256(&mut file, create.inline_data.as_deref()).await?;
            create.client_upload_id = client_upload_id.to_vec();
            create.upload_id = Some(proposed_upload_id(&client_upload_id));
            transport.create(create.clone()).await?
        }
        created => created?,
    };
    if !valid_upload_geometry(&created, byte_count) {
        return Err(NativeUploadError::Protocol);
    }
    let took_proposed_id = create.upload_id.as_deref() == Some(created.upload_id.as_slice());
    traits
        .takes_client_upload_ids
        .store(took_proposed_id, Ordering::Relaxed);
    traits
        .takes_size_at_finish
        .store(created.size_at_finish == Some(true), Ordering::Relaxed);
    if let Some(complete) = created.complete.take() {
        // The inline data finished the upload in the create.
        progress(NativeUploadProgress {
            accepted_bytes: byte_count,
            total_bytes: byte_count,
        });
        return Ok(complete);
    }

    let mut accepted = vec![false; created.part_count as usize];
    for index in created.accepted_parts {
        let Some(slot) = accepted.get_mut(index as usize) else {
            return Err(NativeUploadError::Protocol);
        };
        *slot = true;
    }
    if !took_proposed_id || accepted[0] {
        // Under another ID the early part reached no upload of ours (part 0 is resent below); an
        // accepted part 0 needs no second copy.
        (ahead, ahead_saved) = (None, None);
    }
    match ahead_saved {
        Some(Ok(Some(complete))) => return Ok(complete),
        Some(Ok(None)) => accepted[0] = true,
        // Missed its create (another machine, or the server's wait ran out): resent below.
        Some(Err(_)) | None => {}
    }
    report_progress(&accepted, created.part_size, byte_count, progress);
    let mut processing_deadline = None;

    loop {
        let missing: Vec<u32> = (0..created.part_count)
            .filter(|index| !accepted[*index as usize])
            .collect();
        if !missing.is_empty() {
            // Missing bytes return the upload to transfer. A previous
            // processing deadline must never cancel a healthy retransmission.
            processing_deadline = None;
        }
        if transport.fork().is_some() {
            let mut in_flight = FuturesUnordered::new();
            // Part 0, still on its way since before the create's reply.
            let mut ahead_in_flight = false;
            if let Some(part) = ahead.take() {
                in_flight.push(part);
                ahead_in_flight = true;
            }
            let mut queue: VecDeque<u32> = missing
                .into_iter()
                .filter(|index| !(ahead_in_flight && *index == 0))
                .collect();
            loop {
                while in_flight.len() < PARALLEL_PARTS {
                    let Some(index) = queue.pop_front() else {
                        break;
                    };
                    let part = read_part(&mut file, index, created.part_size, byte_count).await?;
                    let fork = transport.fork().ok_or(NativeUploadError::Protocol)?;
                    in_flight.push(Box::pin(save_indexed(
                        fork,
                        created.upload_id.clone(),
                        index,
                        part,
                    )));
                }
                // Dropping the remaining saves on an early return abandons only
                // idempotent part writes; the manifest stays authoritative.
                let Some((index, outcome)) = in_flight.next().await else {
                    break;
                };
                if index == 0 && std::mem::take(&mut ahead_in_flight) && outcome.is_err() {
                    // The early part missed its create: send it like any part.
                    queue.push_back(0);
                    continue;
                }
                if let Some(complete) = outcome? {
                    return Ok(complete);
                }
                accepted[index as usize] = true;
                report_progress(&accepted, created.part_size, byte_count, progress);
            }
        } else {
            for index in missing {
                let part = read_part(&mut file, index, created.part_size, byte_count).await?;
                if let Some(complete) =
                    save_part(&mut transport, &created.upload_id, index, part).await?
                {
                    return Ok(complete);
                }
                accepted[index as usize] = true;
                report_progress(&accepted, created.part_size, byte_count, progress);
            }
        }

        let deadline = *processing_deadline
            .get_or_insert_with(|| tokio::time::Instant::now() + processing_timeout);
        let finish =
            match tokio::time::timeout_at(deadline, transport.finish(created.upload_id.clone()))
                .await
                .map_err(|_| NativeUploadError::ProcessingTimedOut)?
            {
                Ok(finish) => finish,
                Err(error) if is_ambiguous_finish_error(&error) => {
                    let state = match tokio::time::timeout_at(
                        deadline,
                        transport.state(created.upload_id.clone()),
                    )
                    .await
                    .map_err(|_| NativeUploadError::ProcessingTimedOut)?
                    {
                        Ok(state) => state,
                        Err(_) => return Err(error),
                    };
                    match proto::UploadStatus::try_from(state.status) {
                        Ok(proto::UploadStatus::Uploading) => {
                            accepted.fill(false);
                            for index in state.accepted_parts {
                                let Some(slot) = accepted.get_mut(index as usize) else {
                                    return Err(NativeUploadError::Protocol);
                                };
                                *slot = true;
                            }
                        }
                        Ok(proto::UploadStatus::Processing) => {
                            tokio::time::timeout_at(
                                deadline,
                                tokio::time::sleep(Duration::from_secs(1)),
                            )
                            .await
                            .map_err(|_| NativeUploadError::ProcessingTimedOut)?;
                        }
                        Ok(proto::UploadStatus::Complete) => {
                            return state.complete.ok_or(NativeUploadError::Protocol);
                        }
                        Ok(proto::UploadStatus::Failed) => {
                            let failure = state.failure.ok_or(NativeUploadError::Protocol)?;
                            return Err(NativeUploadError::Rejected {
                                code: failure.code,
                                retryable: failure.retryable,
                            });
                        }
                        Ok(proto::UploadStatus::Canceled) => {
                            return Err(NativeUploadError::Canceled);
                        }
                        Ok(proto::UploadStatus::Expired) => {
                            return Err(NativeUploadError::Expired);
                        }
                        Ok(proto::UploadStatus::Unspecified) | Err(_) => {
                            return Err(NativeUploadError::Protocol);
                        }
                    }
                    continue;
                }
                Err(error) => return Err(error),
            };
        match finish.state.ok_or(NativeUploadError::Protocol)? {
            proto::finish_upload_result::State::Complete(complete) => return Ok(complete),
            proto::finish_upload_result::State::Missing(missing) => {
                if missing.part_indices.is_empty() {
                    return Err(NativeUploadError::Protocol);
                }
                for index in missing.part_indices {
                    let Some(slot) = accepted.get_mut(index as usize) else {
                        return Err(NativeUploadError::Protocol);
                    };
                    *slot = false;
                }
            }
            proto::finish_upload_result::State::Processing(processing) => {
                tokio::time::timeout_at(
                    deadline,
                    tokio::time::sleep(Duration::from_secs(bounded_processing_retry_seconds(
                        processing.retry_after_seconds,
                    ))),
                )
                .await
                .map_err(|_| NativeUploadError::ProcessingTimedOut)?;
            }
            proto::finish_upload_result::State::Failed(failure) => {
                return Err(NativeUploadError::Rejected {
                    code: failure.code,
                    retryable: failure.retryable,
                });
            }
        }
    }
}

/// What an upload reads its bytes from.
trait UploadSource: AsyncRead + AsyncSeek + Send + Unpin {}

impl<T: AsyncRead + AsyncSeek + Send + Unpin> UploadSource for T {}

/// The bytes to upload and how many there are: the file, or for a photo what
/// is left of it without its metadata.
async fn open_source(
    input: &NativeUploadInput,
) -> Result<(Box<dyn UploadSource>, u64), NativeUploadError> {
    let mut file = tokio::fs::File::open(&input.path).await?;
    let byte_count = file.metadata().await?.len();
    if input.kind != proto::UploadKind::Photo {
        return Ok((Box::new(file), byte_count));
    }
    if byte_count > PHOTO_MAX_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "a photo can be up to 40 MB; send a larger one as a document",
        )
        .into());
    }
    let mut photo = Vec::new();
    file.read_to_end(&mut photo).await?;
    let photo = without_metadata(photo).ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "there is no picture in this photo",
        )
    })?;
    let byte_count = photo.len() as u64;
    Ok((Box::new(std::io::Cursor::new(photo)), byte_count))
}

async fn file_sha256(
    file: &mut impl UploadSource,
    whole: Option<&[u8]>,
) -> Result<Vec<u8>, NativeUploadError> {
    if let Some(bytes) = whole {
        return Ok(Sha256::digest(bytes).to_vec());
    }
    file.seek(std::io::SeekFrom::Start(0)).await?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; HASH_READ_SIZE];
    loop {
        let read = file.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher.finalize().to_vec())
}

async fn read_part(
    file: &mut impl UploadSource,
    index: u32,
    part_size: u32,
    byte_count: u64,
) -> Result<Vec<u8>, NativeUploadError> {
    let offset = u64::from(index) * u64::from(part_size);
    let length = u64::from(part_size).min(byte_count - offset) as usize;
    let mut part = vec![0_u8; length];
    file.seek(std::io::SeekFrom::Start(offset)).await?;
    file.read_exact(&mut part).await?;
    Ok(part)
}

/// Saves one part on its own handle to a multiplexed carrier, tagged with its index.
async fn save_indexed<T: NativeUploadTransport>(
    mut transport: T,
    upload_id: Vec<u8>,
    index: u32,
    part: Vec<u8>,
) -> (
    u32,
    Result<Option<proto::UploadComplete>, NativeUploadError>,
) {
    let outcome = save_part(&mut transport, &upload_id, index, part).await;
    (index, outcome)
}

/// Saves one part, reconciling an ambiguous failure against the manifest.
/// Returns the completed upload when reconciliation finds it already complete.
async fn save_part(
    transport: &mut impl NativeUploadTransport,
    upload_id: &[u8],
    index: u32,
    part: Vec<u8>,
) -> Result<Option<proto::UploadComplete>, NativeUploadError> {
    let mut save_attempts = 0;
    loop {
        let save = transport
            .save(proto::SaveUploadPartInput {
                upload_id: upload_id.to_vec(),
                part_index: index,
                data: part.clone(),
                // Whole parts.
                offset: None,
            })
            .await;
        let Err(error) = save else {
            return Ok(None);
        };
        let state = match transport.state(upload_id.to_vec()).await {
            Ok(state) => state,
            Err(_) => return Err(error),
        };
        match proto::UploadStatus::try_from(state.status) {
            Ok(proto::UploadStatus::Complete) => {
                return state.complete.ok_or(NativeUploadError::Protocol).map(Some);
            }
            Ok(proto::UploadStatus::Failed) => {
                let failure = state.failure.ok_or(NativeUploadError::Protocol)?;
                return Err(NativeUploadError::Rejected {
                    code: failure.code,
                    retryable: failure.retryable,
                });
            }
            Ok(proto::UploadStatus::Canceled) => return Err(NativeUploadError::Canceled),
            Ok(proto::UploadStatus::Expired) => return Err(NativeUploadError::Expired),
            Ok(proto::UploadStatus::Uploading | proto::UploadStatus::Processing)
                if state.accepted_parts.contains(&index) =>
            {
                return Ok(None);
            }
            Ok(proto::UploadStatus::Uploading) => {}
            Ok(proto::UploadStatus::Processing | proto::UploadStatus::Unspecified) | Err(_) => {
                return Err(NativeUploadError::Protocol);
            }
        }
        save_attempts += 1;
        if save_attempts >= MAX_PART_SAVE_ATTEMPTS {
            return Err(error);
        }
        tokio::time::sleep(std::time::Duration::from_millis(
            100 * u64::from(1_u32 << save_attempts.saturating_sub(1)),
        ))
        .await;
    }
}

fn is_ambiguous_finish_error(error: &NativeUploadError) -> bool {
    matches!(
        error,
        NativeUploadError::V2(
            RealtimeError::CommitOutcomeUnknown | RealtimeError::ConnectionClosed
        ) | NativeUploadError::V3(
            InlineProtocolV3Error::CommitOutcomeUnknown | InlineProtocolV3Error::Closed
        )
    )
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::*;

    #[test]
    fn bounds_authenticated_processing_retry_hints() {
        assert_eq!(bounded_processing_retry_seconds(0), 1);
        assert_eq!(bounded_processing_retry_seconds(2), 2);
        assert_eq!(bounded_processing_retry_seconds(u32::MAX), 30);
    }

    #[test]
    fn rejects_invalid_geometry_before_division_or_allocation() {
        let mut created = proto::CreateUploadResult {
            upload_id: vec![7; 16],
            part_size: 0,
            part_count: 1,
            expires_at: 1_900_000_000,
            accepted_parts: vec![],
            complete: None,
            piece_granularity: None,
            size_at_finish: None,
        };
        assert!(!valid_upload_geometry(&created, 1));

        created.part_size = NEGOTIATED_PART_SIZE;
        created.part_count = MAX_NEGOTIATED_PARTS + 1;
        assert!(!valid_upload_geometry(
            &created,
            u64::from(NEGOTIATED_PART_SIZE) * u64::from(created.part_count),
        ));

        created.part_count = 1;
        assert!(valid_upload_geometry(&created, 3));
    }

    #[test]
    fn classifies_only_transient_v3_carrier_failures_for_resume() {
        assert!(resumable_v3_transport_error(&InlineProtocolV3Error::Closed));
        assert!(resumable_v3_transport_error(
            &InlineProtocolV3Error::Timeout
        ));
        assert!(!resumable_v3_transport_error(
            &InlineProtocolV3Error::AuthorizationInvalidated,
        ));
        assert_eq!(v3_resume_delay(1), std::time::Duration::from_millis(250));
        assert_eq!(v3_resume_delay(3), std::time::Duration::from_secs(1));
    }

    struct LostResponseTransport {
        accepted: bool,
        lose_response: bool,
        lose_finish_response: bool,
        finish_state: Option<ReconciledState>,
        calls: Vec<&'static str>,
    }

    #[derive(Clone, Copy)]
    enum ReconciledState {
        Complete,
        Failed,
        Canceled,
        Expired,
    }

    impl NativeUploadTransport for LostResponseTransport {
        async fn create(
            &mut self,
            _input: proto::CreateUploadInput,
        ) -> Result<proto::CreateUploadResult, NativeUploadError> {
            self.calls.push("create");
            Ok(proto::CreateUploadResult {
                upload_id: vec![7; 16],
                part_size: 512 * 1024,
                part_count: 1,
                expires_at: 1_900_000_000,
                accepted_parts: vec![],
                complete: None,
                piece_granularity: None,
                size_at_finish: None,
            })
        }

        async fn save(
            &mut self,
            input: proto::SaveUploadPartInput,
        ) -> Result<proto::SaveUploadPartResult, NativeUploadError> {
            self.calls.push("save");
            assert_eq!(input.part_index, 0);
            assert_eq!(input.data, vec![1, 2, 3]);
            self.accepted = true;
            if self.lose_response {
                self.lose_response = false;
                return Err(NativeUploadError::Protocol);
            }
            Ok(proto::SaveUploadPartResult {
                already_present: false,
            })
        }

        async fn state(
            &mut self,
            upload_id: Vec<u8>,
        ) -> Result<proto::GetUploadStateResult, NativeUploadError> {
            self.calls.push("state");
            assert_eq!(upload_id, vec![7; 16]);
            if let Some(finish_state) = self.finish_state {
                return Ok(match finish_state {
                    ReconciledState::Complete => proto::GetUploadStateResult {
                        status: proto::UploadStatus::Complete as i32,
                        accepted_parts: vec![0],
                        complete: Some(proto::UploadComplete {
                            file_unique_id: "INDnative".into(),
                            media: None,
                        }),
                        failure: None,
                    },
                    ReconciledState::Failed => proto::GetUploadStateResult {
                        status: proto::UploadStatus::Failed as i32,
                        accepted_parts: vec![0],
                        complete: None,
                        failure: Some(proto::UploadFailure {
                            code: proto::upload_failure::Code::UploadFailureInvalidMedia as i32,
                            retryable: false,
                        }),
                    },
                    ReconciledState::Canceled => proto::GetUploadStateResult {
                        status: proto::UploadStatus::Canceled as i32,
                        accepted_parts: vec![0],
                        complete: None,
                        failure: None,
                    },
                    ReconciledState::Expired => proto::GetUploadStateResult {
                        status: proto::UploadStatus::Expired as i32,
                        accepted_parts: vec![0],
                        complete: None,
                        failure: None,
                    },
                });
            }
            Ok(proto::GetUploadStateResult {
                status: proto::UploadStatus::Uploading as i32,
                accepted_parts: if self.accepted { vec![0] } else { vec![] },
                complete: None,
                failure: None,
            })
        }

        async fn finish(
            &mut self,
            upload_id: Vec<u8>,
        ) -> Result<proto::FinishUploadResult, NativeUploadError> {
            self.calls.push("finish");
            assert_eq!(upload_id, vec![7; 16]);
            if self.lose_finish_response {
                self.lose_finish_response = false;
                if self.finish_state.is_none() {
                    self.finish_state = Some(ReconciledState::Complete);
                }
                return Err(NativeUploadError::V3(
                    InlineProtocolV3Error::CommitOutcomeUnknown,
                ));
            }
            Ok(proto::FinishUploadResult {
                state: Some(proto::finish_upload_result::State::Complete(
                    proto::UploadComplete {
                        file_unique_id: "INDnative".into(),
                        media: None,
                    },
                )),
            })
        }
    }

    struct StalledProcessing(LostResponseTransport);

    impl NativeUploadTransport for StalledProcessing {
        async fn create(
            &mut self,
            input: proto::CreateUploadInput,
        ) -> Result<proto::CreateUploadResult, NativeUploadError> {
            self.0.create(input).await
        }

        async fn save(
            &mut self,
            input: proto::SaveUploadPartInput,
        ) -> Result<proto::SaveUploadPartResult, NativeUploadError> {
            self.0.save(input).await
        }

        async fn state(
            &mut self,
            upload_id: Vec<u8>,
        ) -> Result<proto::GetUploadStateResult, NativeUploadError> {
            self.0.state(upload_id).await
        }

        async fn finish(
            &mut self,
            _: Vec<u8>,
        ) -> Result<proto::FinishUploadResult, NativeUploadError> {
            std::future::pending().await
        }
    }

    #[derive(Default)]
    struct ConcurrentState {
        in_flight: usize,
        max_in_flight: usize,
        saved: std::collections::BTreeSet<u32>,
        fail_once: Option<u32>,
    }

    #[derive(Clone, Default)]
    struct ConcurrentTransport(std::sync::Arc<std::sync::Mutex<ConcurrentState>>);

    impl NativeUploadTransport for ConcurrentTransport {
        async fn create(
            &mut self,
            input: proto::CreateUploadInput,
        ) -> Result<proto::CreateUploadResult, NativeUploadError> {
            Ok(proto::CreateUploadResult {
                upload_id: vec![9; 16],
                part_size: NEGOTIATED_PART_SIZE,
                part_count: input.byte_count.div_ceil(u64::from(NEGOTIATED_PART_SIZE)) as u32,
                expires_at: 1_900_000_000,
                accepted_parts: vec![],
                complete: None,
                piece_granularity: None,
                size_at_finish: None,
            })
        }

        async fn save(
            &mut self,
            input: proto::SaveUploadPartInput,
        ) -> Result<proto::SaveUploadPartResult, NativeUploadError> {
            {
                let mut state = self.0.lock().unwrap();
                state.in_flight += 1;
                state.max_in_flight = state.max_in_flight.max(state.in_flight);
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
            let mut state = self.0.lock().unwrap();
            state.in_flight -= 1;
            state.saved.insert(input.part_index);
            if state.fail_once == Some(input.part_index) {
                state.fail_once = None;
                // The part was stored; only its response was lost.
                return Err(NativeUploadError::Protocol);
            }
            Ok(proto::SaveUploadPartResult {
                already_present: false,
            })
        }

        async fn state(
            &mut self,
            _upload_id: Vec<u8>,
        ) -> Result<proto::GetUploadStateResult, NativeUploadError> {
            Ok(proto::GetUploadStateResult {
                status: proto::UploadStatus::Uploading as i32,
                accepted_parts: self.0.lock().unwrap().saved.iter().copied().collect(),
                complete: None,
                failure: None,
            })
        }

        async fn finish(
            &mut self,
            _upload_id: Vec<u8>,
        ) -> Result<proto::FinishUploadResult, NativeUploadError> {
            Ok(proto::FinishUploadResult {
                state: Some(proto::finish_upload_result::State::Complete(
                    proto::UploadComplete {
                        file_unique_id: "INDparallel".into(),
                        media: None,
                    },
                )),
            })
        }

        fn fork(&self) -> Option<Self> {
            Some(self.clone())
        }
    }

    #[tokio::test]
    async fn multiplexed_carriers_keep_four_parts_in_flight_and_reconcile_each() {
        let path = std::env::temp_dir().join(format!("inline-parallel-{}", uuid::Uuid::new_v4()));
        let bytes = vec![5_u8; NEGOTIATED_PART_SIZE as usize * 10 + 7];
        tokio::fs::write(&path, &bytes).await.unwrap();
        let transport = ConcurrentTransport::default();
        transport.0.lock().unwrap().fail_once = Some(3);
        let mut progress = vec![];
        let result = upload_with_processing_timeout(
            transport.clone(),
            NativeUploadInput::new(
                &path,
                "parallel.bin",
                "application/octet-stream",
                proto::UploadKind::Document,
            ),
            &mut |value| progress.push(value.accepted_bytes),
            Duration::from_secs(5),
            &ServerTraits::new(),
            &mut UploadChoice::default(),
        )
        .await
        .unwrap();
        assert_eq!(result.file_unique_id, "INDparallel");
        {
            let state = transport.0.lock().unwrap();
            assert_eq!(state.max_in_flight, PARALLEL_PARTS);
            assert_eq!(state.saved, (0..11).collect());
        }
        assert_eq!(*progress.last().unwrap(), bytes.len() as u64);
        tokio::fs::remove_file(path).await.unwrap();
    }

    #[tokio::test]
    async fn stalled_finalization_expires_after_accepted_bytes_without_deleting_the_source() {
        let path = std::env::temp_dir().join(format!(
            "inline-processing-timeout-{}",
            uuid::Uuid::new_v4()
        ));
        tokio::fs::write(&path, [1_u8, 2, 3]).await.unwrap();
        let transport = StalledProcessing(LostResponseTransport {
            accepted: false,
            lose_response: false,
            lose_finish_response: false,
            finish_state: None,
            calls: vec![],
        });
        let mut progress = vec![];
        let result = upload_with_processing_timeout(
            transport,
            NativeUploadInput::new(
                &path,
                "proof.bin",
                "application/octet-stream",
                proto::UploadKind::Document,
            ),
            &mut |value| progress.push(value.accepted_bytes),
            Duration::from_millis(10),
            &ServerTraits::new(),
            &mut UploadChoice::default(),
        )
        .await;
        assert!(matches!(result, Err(NativeUploadError::ProcessingTimedOut)));
        assert_eq!(progress, vec![0, 3]);
        assert_eq!(tokio::fs::read(&path).await.unwrap(), [1, 2, 3]);
        tokio::fs::remove_file(path).await.unwrap();
    }

    #[tokio::test]
    async fn reconciles_a_part_committed_before_its_response_was_lost() {
        let path = std::env::temp_dir().join(format!(
            "inline-native-upload-test-{}",
            uuid::Uuid::new_v4()
        ));
        tokio::fs::write(&path, [1_u8, 2, 3]).await.unwrap();
        let transport = LostResponseTransport {
            accepted: false,
            lose_response: true,
            lose_finish_response: false,
            finish_state: None,
            calls: vec![],
        };
        let mut progress = vec![];
        let result = upload_with_transport(
            transport,
            NativeUploadInput::new(
                &path,
                "proof.bin",
                "application/octet-stream",
                proto::UploadKind::Document,
            ),
            &mut |value| progress.push(value.accepted_bytes),
            &mut UploadChoice::default(),
        )
        .await
        .unwrap();
        tokio::fs::remove_file(&path).await.unwrap();

        assert_eq!(result.file_unique_id, "INDnative");
        assert_eq!(progress, vec![0, 3]);
    }

    #[tokio::test]
    async fn reconciles_finish_committed_before_its_response_was_lost() {
        let result = run_lost_finish(None).await.unwrap();

        assert_eq!(result.file_unique_id, "INDnative");
    }

    #[tokio::test]
    async fn preserves_authoritative_failed_finish_state() {
        let error = run_lost_finish(Some(ReconciledState::Failed))
            .await
            .unwrap_err();

        assert!(matches!(
            error,
            NativeUploadError::Rejected {
                code,
                retryable: false
            } if code == proto::upload_failure::Code::UploadFailureInvalidMedia as i32
        ));
    }

    #[tokio::test]
    async fn preserves_authoritative_canceled_finish_state() {
        let error = run_lost_finish(Some(ReconciledState::Canceled))
            .await
            .unwrap_err();

        assert!(matches!(error, NativeUploadError::Canceled));
    }

    #[tokio::test]
    async fn preserves_authoritative_expired_finish_state() {
        let error = run_lost_finish(Some(ReconciledState::Expired))
            .await
            .unwrap_err();

        assert!(matches!(error, NativeUploadError::Expired));
    }

    /// Server side shared by every fake transfer session of one upload.
    #[derive(Default)]
    struct FlakyServer {
        stored: std::collections::BTreeMap<u32, Vec<u8>>,
        part_count: u32,
        /// Saves for a part the server had already stored.
        duplicate_saves: u32,
    }

    /// A transfer session that accepts `budget` saves, then dies on the next
    /// one after storing it (its response is lost), like a reset mid-flight.
    #[derive(Clone)]
    struct FlakyCarrier {
        server: std::sync::Arc<std::sync::Mutex<FlakyServer>>,
        budget: std::sync::Arc<std::sync::atomic::AtomicI64>,
        alive: std::sync::Arc<std::sync::atomic::AtomicBool>,
    }

    impl FlakyCarrier {
        fn new(server: &std::sync::Arc<std::sync::Mutex<FlakyServer>>, budget: i64) -> Self {
            Self {
                server: server.clone(),
                budget: std::sync::Arc::new(budget.into()),
                alive: std::sync::Arc::new(true.into()),
            }
        }

        fn check(&self) -> Result<(), NativeUploadError> {
            if self.alive.load(std::sync::atomic::Ordering::SeqCst) {
                Ok(())
            } else {
                Err(NativeUploadError::V2(RealtimeError::ConnectionClosed))
            }
        }
    }

    impl NativeUploadTransport for FlakyCarrier {
        async fn create(
            &mut self,
            input: proto::CreateUploadInput,
        ) -> Result<proto::CreateUploadResult, NativeUploadError> {
            self.check()?;
            let mut server = self.server.lock().unwrap();
            server.part_count = input.byte_count.div_ceil(u64::from(NEGOTIATED_PART_SIZE)) as u32;
            Ok(proto::CreateUploadResult {
                upload_id: vec![4; 16],
                part_size: NEGOTIATED_PART_SIZE,
                part_count: server.part_count,
                expires_at: 1_900_000_000,
                accepted_parts: server.stored.keys().copied().collect(),
                complete: None,
                piece_granularity: None,
                size_at_finish: None,
            })
        }

        async fn save(
            &mut self,
            input: proto::SaveUploadPartInput,
        ) -> Result<proto::SaveUploadPartResult, NativeUploadError> {
            self.check()?;
            tokio::time::sleep(Duration::from_millis(2)).await;
            self.check()?;
            let dies = self
                .budget
                .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
                <= 0;
            let mut server = self.server.lock().unwrap();
            if server.stored.contains_key(&input.part_index) {
                server.duplicate_saves += 1;
            }
            server.stored.insert(input.part_index, input.data);
            if dies {
                self.alive.store(false, std::sync::atomic::Ordering::SeqCst);
                return Err(NativeUploadError::V2(RealtimeError::CommitOutcomeUnknown));
            }
            Ok(proto::SaveUploadPartResult {
                already_present: false,
            })
        }

        async fn state(
            &mut self,
            _upload_id: Vec<u8>,
        ) -> Result<proto::GetUploadStateResult, NativeUploadError> {
            self.check()?;
            Ok(proto::GetUploadStateResult {
                status: proto::UploadStatus::Uploading as i32,
                accepted_parts: self.server.lock().unwrap().stored.keys().copied().collect(),
                complete: None,
                failure: None,
            })
        }

        async fn finish(
            &mut self,
            _upload_id: Vec<u8>,
        ) -> Result<proto::FinishUploadResult, NativeUploadError> {
            self.check()?;
            let server = self.server.lock().unwrap();
            let missing: Vec<u32> = (0..server.part_count)
                .filter(|index| !server.stored.contains_key(index))
                .collect();
            Ok(proto::FinishUploadResult {
                state: Some(if missing.is_empty() {
                    proto::finish_upload_result::State::Complete(proto::UploadComplete {
                        file_unique_id: "INDreopened".into(),
                        media: None,
                    })
                } else {
                    proto::finish_upload_result::State::Missing(proto::UploadMissingParts {
                        part_indices: missing,
                    })
                }),
            })
        }

        fn fork(&self) -> Option<Self> {
            Some(self.clone())
        }
    }

    const FAST_REOPEN: TransferReopenLimits = TransferReopenLimits {
        max_sessions: 16,
        max_unproductive: 2,
        base_delay: Duration::from_millis(1),
    };

    async fn flaky_file(parts: usize) -> (PathBuf, Vec<u8>) {
        let path = std::env::temp_dir().join(format!("inline-reopen-{}", uuid::Uuid::new_v4()));
        let bytes: Vec<u8> = (0..NEGOTIATED_PART_SIZE as usize * parts + 7)
            .map(|index| (index % 251) as u8)
            .collect();
        tokio::fs::write(&path, &bytes).await.unwrap();
        (path, bytes)
    }

    fn flaky_input(path: &std::path::Path) -> NativeUploadInput {
        NativeUploadInput::new(
            path,
            "reopen.bin",
            "application/octet-stream",
            proto::UploadKind::Document,
        )
    }

    #[tokio::test]
    async fn reopened_transfer_sessions_finish_the_upload_without_resending_accepted_parts() {
        let (path, bytes) = flaky_file(20).await;
        let server = std::sync::Arc::new(std::sync::Mutex::new(FlakyServer::default()));
        let mut opened = 0;
        let mut progress = vec![];
        let result = upload_over_transfer_sessions(
            || {
                opened += 1;
                std::future::ready(Some(FlakyCarrier::new(&server, 5)))
            },
            &flaky_input(&path),
            &mut |value| progress.push(value.accepted_bytes),
            FAST_REOPEN,
            &mut UploadChoice::default(),
        )
        .await
        .unwrap()
        .expect("finished on transfer sessions");
        tokio::fs::remove_file(&path).await.unwrap();

        assert_eq!(result.file_unique_id, "INDreopened");
        // 21 parts, 6 stored per session (the last one's response lost).
        assert_eq!(opened, 4);
        let server = server.lock().unwrap();
        assert_eq!(server.duplicate_saves, 0, "an accepted part was sent again");
        let stored: Vec<u8> = server.stored.values().flatten().copied().collect();
        assert_eq!(stored, bytes);
        assert!(progress.windows(2).all(|pair| pair[0] <= pair[1]));
        assert_eq!(*progress.last().unwrap(), bytes.len() as u64);
    }

    #[tokio::test]
    async fn a_dead_link_gets_bounded_reopens_then_the_main_connection() {
        let (path, _) = flaky_file(20).await;
        let input = flaky_input(&path);

        // The first open fails: straight to the main connection, as before.
        let mut opened = 0;
        let result = upload_over_transfer_sessions(
            || {
                opened += 1;
                std::future::ready(None::<FlakyCarrier>)
            },
            &input,
            &mut |_| {},
            FAST_REOPEN,
            &mut UploadChoice::default(),
        )
        .await
        .unwrap();
        assert!(result.is_none());
        assert_eq!(opened, 1);

        // A session drops, then the link is gone: two failed reopens, no more.
        let server = std::sync::Arc::new(std::sync::Mutex::new(FlakyServer::default()));
        let mut opened = 0;
        let result = upload_over_transfer_sessions(
            || {
                opened += 1;
                std::future::ready((opened == 1).then(|| FlakyCarrier::new(&server, 3)))
            },
            &input,
            &mut |_| {},
            FAST_REOPEN,
            &mut UploadChoice::default(),
        )
        .await
        .unwrap();
        assert!(result.is_none());
        assert_eq!(opened, 1 + FAST_REOPEN.max_unproductive);

        // Sessions open but die before accepting anything: no reopen loop.
        let server = std::sync::Arc::new(std::sync::Mutex::new(FlakyServer::default()));
        let mut opened = 0;
        let result = upload_over_transfer_sessions(
            || {
                opened += 1;
                let carrier = FlakyCarrier::new(&server, 5);
                carrier
                    .alive
                    .store(false, std::sync::atomic::Ordering::SeqCst);
                std::future::ready(Some(carrier))
            },
            &input,
            &mut |_| {},
            FAST_REOPEN,
            &mut UploadChoice::default(),
        )
        .await
        .unwrap();
        assert!(result.is_none());
        assert_eq!(opened, FAST_REOPEN.max_unproductive);

        // Every session moves one part, then drops: the session cap holds.
        let server = std::sync::Arc::new(std::sync::Mutex::new(FlakyServer::default()));
        let mut opened = 0;
        let limits = TransferReopenLimits {
            max_sessions: 4,
            ..FAST_REOPEN
        };
        let result = upload_over_transfer_sessions(
            || {
                opened += 1;
                std::future::ready(Some(FlakyCarrier::new(&server, 0)))
            },
            &input,
            &mut |_| {},
            limits,
            &mut UploadChoice::default(),
        )
        .await
        .unwrap();
        assert!(result.is_none());
        assert_eq!(opened, 4);
        assert_eq!(server.lock().unwrap().duplicate_saves, 0);
        tokio::fs::remove_file(&path).await.unwrap();
    }

    #[test]
    fn reopen_backoff_doubles_and_is_capped() {
        let limits = TransferReopenLimits::DEFAULT;
        assert_eq!(limits.delay(0), Duration::from_millis(250));
        assert_eq!(limits.delay(1), Duration::from_millis(500));
        assert_eq!(limits.delay(9), Duration::from_secs(2));
        assert!(reopenable_transfer_error(&RealtimeError::ConnectionClosed));
        assert!(!reopenable_transfer_error(
            &RealtimeError::AuthenticationInvalidated
        ));
    }

    async fn run_lost_finish(
        finish_state: Option<ReconciledState>,
    ) -> Result<proto::UploadComplete, NativeUploadError> {
        let path = std::env::temp_dir().join(format!(
            "inline-native-upload-finish-state-test-{}",
            uuid::Uuid::new_v4()
        ));
        tokio::fs::write(&path, [1_u8, 2, 3]).await.unwrap();
        let transport = LostResponseTransport {
            accepted: false,
            lose_response: false,
            lose_finish_response: true,
            finish_state,
            calls: vec![],
        };
        let result = upload_with_transport(
            transport,
            NativeUploadInput::new(
                &path,
                "proof.bin",
                "application/octet-stream",
                proto::UploadKind::Document,
            ),
            &mut |_| {},
            &mut UploadChoice::default(),
        )
        .await;
        tokio::fs::remove_file(&path).await.unwrap();
        result
    }

    #[derive(Default)]
    struct FastPathState {
        events: Vec<String>,
        creates: Vec<proto::CreateUploadInput>,
        saves: Vec<(Vec<u8>, u32)>,
        /// Answers like a server without `blocks_v1`: a create without a digest is malformed.
        rejects_digestless: bool,
        /// Answers like a current server: proposed IDs, digestless creates, inline finishes.
        current: bool,
    }

    #[derive(Clone, Default)]
    struct FastPathTransport(std::sync::Arc<std::sync::Mutex<FastPathState>>);

    impl NativeUploadTransport for FastPathTransport {
        async fn create(
            &mut self,
            input: proto::CreateUploadInput,
        ) -> Result<proto::CreateUploadResult, NativeUploadError> {
            let (rejected, current) = {
                let mut state = self.0.lock().unwrap();
                state.events.push("create".into());
                state.creates.push(input.clone());
                (
                    state.rejects_digestless && input.sha256.is_empty(),
                    state.current,
                )
            };
            tokio::time::sleep(Duration::from_millis(20)).await;
            self.0.lock().unwrap().events.push("created".into());
            if rejected {
                return Err(NativeUploadError::V3(InlineProtocolV3Error::Rpc {
                    status: 400,
                    error_code: proto::rpc_error::Code::BadRequest as i32,
                    message: "bad request".into(),
                }));
            }
            Ok(proto::CreateUploadResult {
                upload_id: if current {
                    input.upload_id.clone().unwrap()
                } else {
                    vec![9; 16]
                },
                part_size: NEGOTIATED_PART_SIZE,
                part_count: input.byte_count.div_ceil(u64::from(NEGOTIATED_PART_SIZE)) as u32,
                expires_at: 1_900_000_000,
                accepted_parts: vec![],
                complete: (current && input.inline_data.is_some()).then(|| proto::UploadComplete {
                    file_unique_id: "INDinline".into(),
                    media: None,
                }),
                piece_granularity: None,
                size_at_finish: current.then_some(true),
            })
        }

        async fn save(
            &mut self,
            input: proto::SaveUploadPartInput,
        ) -> Result<proto::SaveUploadPartResult, NativeUploadError> {
            let mut state = self.0.lock().unwrap();
            state.events.push(format!("save{}", input.part_index));
            state.saves.push((input.upload_id, input.part_index));
            Ok(proto::SaveUploadPartResult {
                already_present: false,
            })
        }

        async fn state(
            &mut self,
            _upload_id: Vec<u8>,
        ) -> Result<proto::GetUploadStateResult, NativeUploadError> {
            Err(NativeUploadError::Protocol)
        }

        async fn finish(
            &mut self,
            _upload_id: Vec<u8>,
        ) -> Result<proto::FinishUploadResult, NativeUploadError> {
            self.0.lock().unwrap().events.push("finish".into());
            Ok(proto::FinishUploadResult {
                state: Some(proto::finish_upload_result::State::Complete(
                    proto::UploadComplete {
                        file_unique_id: "INDfast".into(),
                        media: None,
                    },
                )),
            })
        }

        fn fork(&self) -> Option<Self> {
            Some(self.clone())
        }
    }

    async fn fast_path_upload(
        transport: &FastPathTransport,
        traits: &ServerTraits,
        bytes: &[u8],
        client_upload_id: [u8; 16],
    ) -> (Result<proto::UploadComplete, NativeUploadError>, Vec<u64>) {
        let path = std::env::temp_dir().join(format!("inline-fast-path-{}", uuid::Uuid::new_v4()));
        tokio::fs::write(&path, bytes).await.unwrap();
        let mut input = NativeUploadInput::new(
            &path,
            "fast.bin",
            "application/octet-stream",
            proto::UploadKind::Document,
        );
        input.client_upload_id = Some(client_upload_id);
        let mut progress = vec![];
        let result = upload_with_processing_timeout(
            transport.clone(),
            input,
            &mut |value| progress.push(value.accepted_bytes),
            Duration::from_secs(5),
            traits,
            &mut UploadChoice::default(),
        )
        .await;
        tokio::fs::remove_file(path).await.unwrap();
        (result, progress)
    }

    #[tokio::test]
    async fn learned_traits_skip_the_digest_and_send_part_zero_ahead_of_the_create_reply() {
        let transport = FastPathTransport::default();
        transport.0.lock().unwrap().current = true;
        let traits = ServerTraits::new();
        let bytes = vec![4_u8; NEGOTIATED_PART_SIZE as usize * 2 + 5];

        // Nothing learned yet: digest, caller's identity, part 0 after the reply.
        let (result, _) = fast_path_upload(&transport, &traits, &bytes, [1; 16]).await;
        assert_eq!(result.unwrap().file_unique_id, "INDfast");
        {
            let mut state = transport.0.lock().unwrap();
            let create = &state.creates[0];
            assert_eq!(create.sha256, Sha256::digest(&bytes).to_vec());
            assert_eq!(create.client_upload_id, vec![1; 16]);
            assert_eq!(create.upload_id, Some(proposed_upload_id(&[1; 16])));
            assert!(create.inline_data.is_none());
            assert_eq!(&state.events[..2], ["create", "created"]);
            *state = FastPathState {
                current: true,
                ..Default::default()
            };
        }
        assert!(traits.takes_client_upload_ids.load(Ordering::Relaxed));
        assert!(traits.takes_size_at_finish.load(Ordering::Relaxed));

        // Learned: no digest, and part 0 goes before the create's reply.
        let (result, progress) = fast_path_upload(&transport, &traits, &bytes, [2; 16]).await;
        assert_eq!(result.unwrap().file_unique_id, "INDfast");
        assert_eq!(*progress.last().unwrap(), bytes.len() as u64);
        let state = transport.0.lock().unwrap();
        assert_eq!(state.creates.len(), 1);
        let identity = digestless_client_upload_id(&[2; 16]);
        assert!(state.creates[0].sha256.is_empty());
        assert_eq!(state.creates[0].client_upload_id, identity.to_vec());
        let position = |event: &str| state.events.iter().position(|seen| seen == event).unwrap();
        assert!(
            position("save0") < position("created"),
            "{:?}",
            state.events
        );
        let proposed = proposed_upload_id(&identity);
        let mut saves = state.saves.clone();
        saves.sort_by_key(|(_, index)| *index);
        assert_eq!(
            saves,
            vec![(proposed.clone(), 0), (proposed.clone(), 1), (proposed, 2)]
        );
    }

    #[tokio::test]
    async fn rejected_digestless_create_falls_back_to_the_digest_and_forgets_the_trait() {
        let transport = FastPathTransport::default();
        transport.0.lock().unwrap().rejects_digestless = true;
        let traits = ServerTraits::new();
        traits.takes_size_at_finish.store(true, Ordering::Relaxed);
        traits
            .takes_client_upload_ids
            .store(true, Ordering::Relaxed);
        let bytes = vec![6_u8; NEGOTIATED_PART_SIZE as usize + 9];

        let (result, _) = fast_path_upload(&transport, &traits, &bytes, [3; 16]).await;

        assert_eq!(result.unwrap().file_unique_id, "INDfast");
        assert!(!traits.takes_size_at_finish.load(Ordering::Relaxed));
        assert!(!traits.takes_client_upload_ids.load(Ordering::Relaxed));
        let state = transport.0.lock().unwrap();
        assert_eq!(state.creates.len(), 2);
        assert!(state.creates[0].sha256.is_empty());
        assert_eq!(
            state.creates[0].client_upload_id,
            digestless_client_upload_id(&[3; 16]).to_vec()
        );
        assert_eq!(state.creates[1].sha256, Sha256::digest(&bytes).to_vec());
        assert_eq!(state.creates[1].client_upload_id, vec![3; 16]);
        // The server picked its own ID, so every part goes to it, part 0 included.
        let mut to_server_id: Vec<u32> = state
            .saves
            .iter()
            .filter(|(id, _)| *id == vec![9; 16])
            .map(|(_, index)| *index)
            .collect();
        to_server_id.sort();
        assert_eq!(to_server_id, vec![0, 1]);
    }

    /// A current server that keys uploads by create identity, as the real one does.
    #[derive(Default)]
    struct IdentityServer {
        creates: Vec<proto::CreateUploadInput>,
        /// Stored parts per create identity.
        uploads: std::collections::HashMap<Vec<u8>, std::collections::BTreeSet<u32>>,
        /// Upload ID to the identity that created it.
        identities: std::collections::HashMap<Vec<u8>, Vec<u8>>,
        /// Every save, per carrier: (carrier, part index).
        saves: Vec<(u32, u32)>,
        part_count: u32,
    }

    /// One carrier to an `IdentityServer` that stores `budget` saves, then stores one more and
    /// drops with its response lost.
    struct IdentityCarrier {
        server: std::sync::Arc<std::sync::Mutex<IdentityServer>>,
        carrier: u32,
        budget: i64,
        alive: bool,
    }

    impl IdentityCarrier {
        fn check(&self) -> Result<(), NativeUploadError> {
            if self.alive {
                Ok(())
            } else {
                Err(NativeUploadError::V2(RealtimeError::ConnectionClosed))
            }
        }

        fn stored(&self, upload_id: &[u8]) -> Vec<u32> {
            let server = self.server.lock().unwrap();
            let identity = &server.identities[upload_id];
            server.uploads[identity].iter().copied().collect()
        }
    }

    impl NativeUploadTransport for IdentityCarrier {
        async fn create(
            &mut self,
            input: proto::CreateUploadInput,
        ) -> Result<proto::CreateUploadResult, NativeUploadError> {
            self.check()?;
            let mut server = self.server.lock().unwrap();
            server.creates.push(input.clone());
            server.part_count = input.byte_count.div_ceil(u64::from(NEGOTIATED_PART_SIZE)) as u32;
            let upload_id = input.upload_id.clone().unwrap();
            server
                .identities
                .insert(upload_id.clone(), input.client_upload_id.clone());
            let stored = server
                .uploads
                .entry(input.client_upload_id)
                .or_default()
                .clone();
            Ok(proto::CreateUploadResult {
                upload_id,
                part_size: NEGOTIATED_PART_SIZE,
                part_count: server.part_count,
                expires_at: 1_900_000_000,
                accepted_parts: stored.into_iter().collect(),
                complete: None,
                piece_granularity: None,
                size_at_finish: Some(true),
            })
        }

        async fn save(
            &mut self,
            input: proto::SaveUploadPartInput,
        ) -> Result<proto::SaveUploadPartResult, NativeUploadError> {
            self.check()?;
            let mut server = self.server.lock().unwrap();
            server.saves.push((self.carrier, input.part_index));
            let identity = server.identities[&input.upload_id].clone();
            server
                .uploads
                .get_mut(&identity)
                .unwrap()
                .insert(input.part_index);
            self.budget -= 1;
            if self.budget < 0 {
                self.alive = false;
                return Err(NativeUploadError::V2(RealtimeError::CommitOutcomeUnknown));
            }
            Ok(proto::SaveUploadPartResult {
                already_present: false,
            })
        }

        async fn state(
            &mut self,
            upload_id: Vec<u8>,
        ) -> Result<proto::GetUploadStateResult, NativeUploadError> {
            self.check()?;
            Ok(proto::GetUploadStateResult {
                status: proto::UploadStatus::Uploading as i32,
                accepted_parts: self.stored(&upload_id),
                complete: None,
                failure: None,
            })
        }

        async fn finish(
            &mut self,
            upload_id: Vec<u8>,
        ) -> Result<proto::FinishUploadResult, NativeUploadError> {
            self.check()?;
            let stored = self.stored(&upload_id);
            let part_count = self.server.lock().unwrap().part_count;
            let missing: Vec<u32> = (0..part_count)
                .filter(|index| !stored.contains(index))
                .collect();
            Ok(proto::FinishUploadResult {
                state: Some(if missing.is_empty() {
                    proto::finish_upload_result::State::Complete(proto::UploadComplete {
                        file_unique_id: "INDresumed".into(),
                        media: None,
                    })
                } else {
                    proto::finish_upload_result::State::Missing(proto::UploadMissingParts {
                        part_indices: missing,
                    })
                }),
            })
        }
    }

    #[tokio::test]
    async fn a_resumed_upload_keeps_its_first_create_identity_after_learning_size_at_finish() {
        let (path, _) = flaky_file(2).await;
        let mut input = flaky_input(&path);
        input.client_upload_id = Some([5; 16]);
        let server = std::sync::Arc::new(std::sync::Mutex::new(IdentityServer::default()));
        // A fresh process: nothing learned, so the first create sends the digest.
        let traits = ServerTraits::new();
        let mut choice = UploadChoice::default();
        let carrier = |carrier, budget| IdentityCarrier {
            server: server.clone(),
            carrier,
            budget,
            alive: true,
        };

        // Parts 0 and 1 land, then the carrier drops with part 1's response lost.
        let first = upload_with_processing_timeout(
            carrier(1, 1),
            input.clone(),
            &mut |_| {},
            Duration::from_secs(5),
            &traits,
            &mut choice,
        )
        .await;
        assert!(matches!(first, Err(NativeUploadError::V2(_))), "{first:?}");
        // The create's reply taught the process digestless creates, for the next upload.
        assert!(traits.takes_size_at_finish.load(Ordering::Relaxed));

        let mut progress = vec![];
        let resumed = upload_with_processing_timeout(
            carrier(2, 10),
            input,
            &mut |value| progress.push(value.accepted_bytes),
            Duration::from_secs(5),
            &traits,
            &mut choice,
        )
        .await;
        tokio::fs::remove_file(&path).await.unwrap();

        assert_eq!(resumed.unwrap().file_unique_id, "INDresumed");
        let server = server.lock().unwrap();
        assert_eq!(server.creates.len(), 2);
        let (first, retried) = (&server.creates[0], &server.creates[1]);
        assert_eq!(first.client_upload_id, vec![5; 16]);
        assert_eq!(retried.client_upload_id, first.client_upload_id);
        assert_eq!(retried.upload_id, first.upload_id);
        assert_eq!(retried.sha256, first.sha256);
        assert!(!retried.sha256.is_empty());
        // Only the part the first carrier never stored goes on the second.
        let resent: Vec<u32> = server
            .saves
            .iter()
            .filter(|(carrier, _)| *carrier == 2)
            .map(|(_, index)| *index)
            .collect();
        assert_eq!(resent, vec![2]);
        assert_eq!(
            server.uploads.len(),
            1,
            "the resume started a second upload"
        );
        // Progress picks up from the accepted parts instead of starting over.
        assert_eq!(progress[0], u64::from(NEGOTIATED_PART_SIZE) * 2);
    }

    #[tokio::test]
    async fn a_file_within_one_part_goes_inline_and_finishes_in_the_create() {
        let transport = FastPathTransport::default();
        transport.0.lock().unwrap().current = true;
        let traits = ServerTraits::new();
        let bytes = vec![8_u8; 1_000];

        let (result, progress) = fast_path_upload(&transport, &traits, &bytes, [4; 16]).await;

        assert_eq!(result.unwrap().file_unique_id, "INDinline");
        assert_eq!(progress, vec![1_000]);
        let state = transport.0.lock().unwrap();
        assert_eq!(state.creates.len(), 1);
        assert_eq!(
            state.creates[0].inline_data.as_deref(),
            Some(bytes.as_slice())
        );
        assert_eq!(state.creates[0].sha256, Sha256::digest(&bytes).to_vec());
        assert!(state.saves.is_empty());
        assert_eq!(state.events, ["create", "created"]);
    }

    #[tokio::test]
    async fn a_photo_goes_without_its_metadata_and_a_document_as_it_is() {
        let picture = [&[0xFF, 0xD8][..], &[0xFF, 0xDA, 0, 2, 9, 0xFF, 0xD9]].concat();
        let comment = [&[0xFF, 0xFE, 0, 5][..], b"GPS"].concat();
        let photo = [&picture[..2], &comment, &picture[2..]].concat();
        let path = std::env::temp_dir().join(format!("inline-photo-{}", uuid::Uuid::new_v4()));
        tokio::fs::write(&path, &photo).await.unwrap();

        for (kind, sent) in [
            (proto::UploadKind::Photo, &picture),
            (proto::UploadKind::Document, &photo),
        ] {
            let transport = FastPathTransport::default();
            transport.0.lock().unwrap().current = true;
            upload_with_processing_timeout(
                transport.clone(),
                NativeUploadInput::new(&path, "photo.jpg", "image/jpeg", kind),
                &mut |_| {},
                Duration::from_secs(5),
                &ServerTraits::new(),
                &mut UploadChoice::default(),
            )
            .await
            .unwrap();
            let state = transport.0.lock().unwrap();
            assert_eq!(state.creates[0].byte_count, sent.len() as u64);
            assert_eq!(state.creates[0].inline_data.as_ref(), Some(sent));
            assert_eq!(state.creates[0].sha256, Sha256::digest(sent).to_vec());
        }
        assert_eq!(tokio::fs::read(&path).await.unwrap(), photo);
        tokio::fs::remove_file(path).await.unwrap();
    }

    #[tokio::test]
    async fn a_photo_over_the_limit_is_refused_before_it_is_read() {
        let path = std::env::temp_dir().join(format!("inline-photo-{}", uuid::Uuid::new_v4()));
        // Starts like a photo and holds nothing: reading it finds no picture.
        tokio::fs::write(&path, [0xFF, 0xD8]).await.unwrap();
        let file = tokio::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .await
            .unwrap();
        let mut refusals = Vec::new();
        for length in [PHOTO_MAX_BYTES, PHOTO_MAX_BYTES + 1] {
            file.set_len(length).await.unwrap();
            let photo =
                NativeUploadInput::new(&path, "photo.jpg", "image/jpeg", proto::UploadKind::Photo);
            refusals.push(
                open_source(&photo)
                    .await
                    .map(|_| ())
                    .map_err(|error| error.to_string()),
            );
        }
        tokio::fs::remove_file(path).await.unwrap();
        let [Err(read), Err(refused)] = &refusals[..] else {
            panic!("{refusals:?}");
        };
        assert!(read.contains("there is no picture"), "{read}");
        assert!(refused.contains("up to 40 MB"), "{refused}");
    }
}

fn report_progress(
    accepted: &[bool],
    part_size: u32,
    byte_count: u64,
    progress: &mut impl FnMut(NativeUploadProgress),
) {
    let accepted_bytes = accepted
        .iter()
        .enumerate()
        .filter(|(_, accepted)| **accepted)
        .map(|(index, _)| {
            let offset = index as u64 * u64::from(part_size);
            u64::from(part_size).min(byte_count - offset)
        })
        .sum();
    progress(NativeUploadProgress {
        accepted_bytes,
        total_bytes: byte_count,
    });
}

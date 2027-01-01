use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use futures_util::StreamExt;
use inline_agent_bridge::{InputAttachment, InputAttachmentKind};
use inline_client::{MediaKind, MessageContent, MessageEntityRecord};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use super::super::render_inline_text;

/// Inline's own per-file upload limit, so every file a person can send
/// reaches the agent as a local file.
const MAX_LOCAL_ATTACHMENT_BYTES: u64 = crate::attachments::MAX_ATTACHMENT_BYTES;
const ATTACHMENT_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// A download that stops sending for this long is abandoned; a large file
/// that keeps arriving is not cut off.
const ATTACHMENT_READ_TIMEOUT: Duration = Duration::from_secs(30);
/// A download left by a process that stopped mid-transfer is removed after
/// this long; no live transfer runs this long (see `transfer_deadline`).
const PARTIAL_MAX_AGE: Duration = Duration::from_secs(60 * 60);
/// Cached files are kept as long as the input ledger keeps its inputs.
const CACHED_MAX_AGE: Duration = Duration::from_secs(14 * 24 * 60 * 60);
const SWEEP_EVERY: Duration = Duration::from_secs(60 * 60);
/// Past this, the sweep drops the least recently used cached files.
const MAX_CACHE_BYTES: u64 = 5 * 1024 * 1024 * 1024;
const PARTIAL_PREFIX: &str = ".partial-";

/// The longest a transfer of `bytes` may take in all: a minute plus 256 KiB/s,
/// so a slow link still finishes and a stalled or trickling one ends.
pub(in crate::bridge) fn transfer_deadline(bytes: u64) -> Duration {
    Duration::from_secs(60 + bytes / (256 * 1024))
}

/// Whether any of these attachments still has to be downloaded.
pub(in crate::bridge) fn needs_download(attachments: &[InputAttachment]) -> bool {
    attachments
        .iter()
        .any(|attachment| attachment.local_uri.is_none())
}

static ATTACHMENT_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// One pooled client for attachment downloads, carrying the CLI identity.
fn attachment_http_client() -> io::Result<&'static reqwest::Client> {
    if let Some(client) = ATTACHMENT_HTTP_CLIENT.get() {
        return Ok(client);
    }
    let client = crate::identity::http_client_builder()
        .connect_timeout(ATTACHMENT_CONNECT_TIMEOUT)
        .read_timeout(ATTACHMENT_READ_TIMEOUT)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(io::Error::other)?;
    Ok(ATTACHMENT_HTTP_CLIENT.get_or_init(|| client))
}

pub(in crate::bridge) struct InboundContent {
    pub text: String,
    pub attachments: Vec<InputAttachment>,
}

pub(in crate::bridge) fn normalize_inbound_content(
    content: &MessageContent,
    entities: &[MessageEntityRecord],
    addressed_bot: i64,
) -> Option<InboundContent> {
    let normalized = match content {
        MessageContent::Text { text } => InboundContent {
            text: render_inline_text(text, entities, Some(addressed_bot))
                .trim()
                .to_string(),
            attachments: Vec::new(),
        },
        MessageContent::Media {
            caption,
            kind,
            url,
            mime_type,
            file_name,
            size_bytes,
            width,
            height,
            duration_ms,
            ..
        } => {
            let text = caption
                .as_deref()
                .map(|caption| render_inline_text(caption, entities, Some(addressed_bot)))
                .filter(|caption| !caption.is_empty())
                .map(|caption| caption.trim().to_string())
                .filter(|caption| !caption.is_empty())
                .unwrap_or_else(|| default_media_direction(*kind).to_string());
            let attachment = url
                .as_deref()
                .map(str::trim)
                .filter(|url| !url.is_empty())
                .map(|uri| InputAttachment {
                    kind: attachment_kind(*kind),
                    uri: uri.to_string(),
                    local_uri: None,
                    mime_type: mime_type.clone(),
                    file_name: file_name.clone(),
                    size_bytes: *size_bytes,
                    width: *width,
                    height: *height,
                    duration_ms: *duration_ms,
                });
            InboundContent {
                text,
                attachments: attachment.into_iter().collect(),
            }
        }
        // Structural message cards and unknown empty payloads must not become
        // synthetic Agent turns. Supported text/media paths above are the only
        // consumable input boundary.
        MessageContent::Unsupported { .. } | _ => return None,
    };

    (!normalized.text.is_empty()).then_some(normalized)
}

/// Adds a private, immutable local file URI to each downloadable attachment.
/// The original Inline URL remains available as a transport fallback, but
/// provider adapters should prefer the local URI so queued work and repeated
/// reads do not depend on a temporary signed URL.
pub(in crate::bridge) async fn materialize_inbound_attachments(
    attachments: &[InputAttachment],
    cache_dir: &Path,
) -> Vec<InputAttachment> {
    if needs_download(attachments) {
        sweep_if_due(cache_dir).await;
    }
    let mut materialized = Vec::with_capacity(attachments.len());
    for attachment in attachments {
        let mut attachment = attachment.clone();
        if attachment.local_uri.is_none() {
            let deadline =
                transfer_deadline(attachment.size_bytes.unwrap_or(MAX_LOCAL_ATTACHMENT_BYTES));
            let downloaded = tokio::time::timeout(
                deadline,
                materialize_inbound_attachment(&attachment, cache_dir),
            )
            .await
            .unwrap_or_else(|_| Err(io::Error::other("attachment download took too long").into()));
            match downloaded {
                Ok(local_uri) => attachment.local_uri = Some(local_uri),
                Err(error) => log::warn!(
                    target: "inline::bridge::media",
                    "phase=attachment_materialization_failed kind={:?} reason={}",
                    attachment.kind,
                    super::super::safe_diagnostic(&error.to_string())
                ),
            }
        }
        materialized.push(attachment);
    }
    materialized
}

async fn materialize_inbound_attachment(
    attachment: &InputAttachment,
    cache_dir: &Path,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    if attachment
        .size_bytes
        .is_some_and(|size| size == 0 || size > MAX_LOCAL_ATTACHMENT_BYTES)
    {
        return Err(io::Error::other("attachment size is outside the local cache limit").into());
    }
    let url = reqwest::Url::parse(&attachment.uri)
        .map_err(|_| io::Error::other("attachment URL is invalid"))?;
    if url.scheme() != "https" || url.host_str().is_none() {
        return Err(io::Error::other("attachment URL must use HTTPS").into());
    }
    let response = attachment_http_client()?.get(url).send().await?;
    if !response.status().is_success() {
        return Err(io::Error::other(format!(
            "attachment download returned HTTP {}",
            response.status().as_u16()
        ))
        .into());
    }
    if response
        .content_length()
        .is_some_and(|size| size == 0 || size > MAX_LOCAL_ATTACHMENT_BYTES)
    {
        return Err(
            io::Error::other("attachment download is outside the local cache limit").into(),
        );
    }
    tokio::fs::create_dir_all(cache_dir).await?;
    // Streams to a private partial file, so a large download never sits in
    // memory; it takes its content-addressed name only once complete.
    let mut partial =
        PartialFile::new(cache_dir.join(format!("{PARTIAL_PREFIX}{}", uuid::Uuid::new_v4())));
    let (digest, byte_count) =
        stream_to_file(response, &partial.path, attachment.size_bytes).await?;
    let extension = safe_attachment_extension(attachment);
    let file_name = extension.map_or_else(
        || digest.clone(),
        |extension| format!("{digest}.{extension}"),
    );
    let path = cache_dir.join(file_name);
    let existing = match tokio::fs::metadata(&path).await {
        Ok(_) => Some(file_digest(&path).await?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    match existing {
        Some((existing_digest, existing_count)) => {
            if existing_count != byte_count || existing_digest != digest {
                return Err(
                    io::Error::other("cached attachment failed integrity validation").into(),
                );
            }
            // Used again: the sweep keeps it from now.
            let _ = std::fs::File::options()
                .write(true)
                .open(&path)
                .and_then(|file| file.set_modified(SystemTime::now()));
        }
        None => {
            tokio::fs::rename(&partial.path, &path).await?;
            partial.kept = true;
        }
    }
    url::Url::from_file_path(&path)
        .map(|url| url.to_string())
        .map_err(|_| {
            io::Error::other("cached attachment path cannot be represented as a file URL").into()
        })
}

/// A download in progress. Dropped before it takes its cached name (an
/// error, a deadline, a cancelled queue), it removes its file.
struct PartialFile {
    path: PathBuf,
    kept: bool,
}

impl PartialFile {
    fn new(path: PathBuf) -> Self {
        Self { path, kept: false }
    }
}

impl Drop for PartialFile {
    fn drop(&mut self) {
        if !self.kept {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Writes a download to `path`, returning its SHA-256 hex digest and length.
/// A download that ends short of the size Inline gave is refused.
async fn stream_to_file(
    response: reqwest::Response,
    path: &Path,
    expected_bytes: Option<u64>,
) -> Result<(String, u64), Box<dyn std::error::Error + Send + Sync>> {
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .await?;
    let mut hasher = Sha256::new();
    let mut byte_count: u64 = 0;
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        byte_count = byte_count.saturating_add(chunk.len() as u64);
        if byte_count > MAX_LOCAL_ATTACHMENT_BYTES {
            return Err(io::Error::other("attachment exceeded the local cache limit").into());
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await?;
    }
    if byte_count == 0 {
        return Err(io::Error::other("attachment download was empty").into());
    }
    // Only short: older records can understate a photo's size.
    if expected_bytes.is_some_and(|expected| byte_count < expected) {
        return Err(io::Error::other("attachment download was incomplete").into());
    }
    file.flush().await?;
    file.sync_all().await?;
    Ok((format!("{:x}", hasher.finalize()), byte_count))
}

/// The SHA-256 hex digest and length of a file, read in chunks.
async fn file_digest(path: &Path) -> io::Result<(String, u64)> {
    use tokio::io::AsyncReadExt;
    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut byte_count: u64 = 0;
    let mut buffer = vec![0_u8; 256 * 1024];
    loop {
        let read = file.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        byte_count += read as u64;
    }
    Ok((format!("{:x}", hasher.finalize()), byte_count))
}

/// Clears the cache at most once an hour per folder, off the async workers.
async fn sweep_if_due(cache_dir: &Path) {
    static LAST: OnceLock<Mutex<HashMap<PathBuf, Instant>>> = OnceLock::new();
    {
        let mut last = LAST
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if last
            .get(cache_dir)
            .is_some_and(|at| at.elapsed() < SWEEP_EVERY)
        {
            return;
        }
        last.insert(cache_dir.to_path_buf(), Instant::now());
    }
    let dir = cache_dir.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || {
        sweep_attachment_cache(&dir, SystemTime::now(), MAX_CACHE_BYTES)
    })
    .await;
}

/// Removes downloads a stopped process left half done, cached files unused
/// for longer than the ledger keeps their inputs, and, past `max_bytes`, the
/// least recently used.
fn sweep_attachment_cache(cache_dir: &Path, now: SystemTime, max_bytes: u64) {
    let Ok(entries) = std::fs::read_dir(cache_dir) else {
        return;
    };
    let mut kept = Vec::new();
    for entry in entries.flatten() {
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if !metadata.is_file() {
            continue;
        }
        let age = metadata
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .unwrap_or_default();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let stale = if name.starts_with(PARTIAL_PREFIX) {
            age > PARTIAL_MAX_AGE
        } else {
            !name.starts_with('.') && age > CACHED_MAX_AGE
        };
        if stale {
            let _ = std::fs::remove_file(entry.path());
        } else if !name.starts_with('.') {
            kept.push((
                metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                metadata.len(),
                entry.path(),
            ));
        }
    }
    // Over the cap, the least recently used go first.
    let mut total: u64 = kept.iter().map(|(_, size, _)| size).sum();
    kept.sort_by_key(|(modified, _, _)| *modified);
    for (_, size, path) in kept {
        if total <= max_bytes {
            break;
        }
        if std::fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

fn safe_attachment_extension(attachment: &InputAttachment) -> Option<String> {
    attachment
        .file_name
        .as_deref()
        .and_then(|name| Path::new(name).extension())
        .and_then(|extension| extension.to_str())
        .map(str::to_ascii_lowercase)
        .filter(|extension| {
            !extension.is_empty()
                && extension.len() <= 12
                && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
        .or_else(|| {
            attachment
                .mime_type
                .as_deref()
                .and_then(mime_guess::get_mime_extensions_str)
                .and_then(|extensions| extensions.first().copied())
                .map(str::to_string)
        })
}

fn attachment_kind(kind: MediaKind) -> InputAttachmentKind {
    match kind {
        MediaKind::Photo => InputAttachmentKind::Image,
        MediaKind::Voice => InputAttachmentKind::Audio,
        MediaKind::Video => InputAttachmentKind::Video,
        MediaKind::Document => InputAttachmentKind::File,
        _ => InputAttachmentKind::File,
    }
}

/// Whether a file came without words of its sender's, so `text` is ours.
pub(in crate::bridge) fn is_media_direction(text: &str) -> bool {
    [
        MediaKind::Photo,
        MediaKind::Voice,
        MediaKind::Video,
        MediaKind::Document,
    ]
    .into_iter()
    .any(|kind| default_media_direction(kind) == text)
}

fn default_media_direction(kind: MediaKind) -> &'static str {
    match kind {
        MediaKind::Photo => "Review the attached image.",
        MediaKind::Voice => "Review the attached voice message.",
        MediaKind::Video => "Review the attached video.",
        MediaKind::Document => "Review the attached file.",
        _ => "Review the attached media.",
    }
}

#[cfg(test)]
mod tests {
    use inline_client::{MediaKind, MessageContent};

    use super::*;

    fn normalize_inbound_content(content: &MessageContent) -> Option<InboundContent> {
        super::normalize_inbound_content(content, &[], 99)
    }

    /// Serves `body` once over plain HTTP and returns the response.
    async fn served(body: Vec<u8>) -> reqwest::Response {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = [0_u8; 1024];
            let _ = socket.read(&mut request).await;
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                body.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
        });
        crate::identity::http_client_builder()
            .build()
            .unwrap()
            .get(format!("http://{address}/"))
            .send()
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn downloads_stream_to_disk_with_their_digest() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".partial-test");
        let body = (0..3 * 1024 * 1024)
            .map(|i| (i % 251) as u8)
            .collect::<Vec<_>>();
        let (digest, byte_count) =
            stream_to_file(served(body.clone()).await, &path, Some(body.len() as u64))
                .await
                .unwrap();
        assert_eq!(byte_count, body.len() as u64);
        assert_eq!(digest, format!("{:x}", Sha256::digest(&body)));
        assert_eq!(std::fs::read(&path).unwrap(), body);
        assert_eq!(file_digest(&path).await.unwrap(), (digest, byte_count));

        let empty = dir.path().join(".partial-empty");
        assert!(
            stream_to_file(served(Vec::new()).await, &empty, None)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn a_download_shorter_than_inline_said_is_refused_and_a_longer_one_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".partial-short");
        let served_short = served(vec![1_u8; 1024]).await;
        assert!(
            stream_to_file(served_short, &path, Some(4096))
                .await
                .is_err()
        );
        // Older records can understate a photo's size.
        let path = dir.path().join(".partial-long");
        let served_long = served(vec![1_u8; 4096]).await;
        let (_, byte_count) = stream_to_file(served_long, &path, Some(1024))
            .await
            .unwrap();
        assert_eq!(byte_count, 4096);
    }

    #[test]
    fn the_sweep_removes_left_partials_and_long_unused_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let write = |name: &str| {
            let path = dir.path().join(name);
            std::fs::write(&path, b"x").unwrap();
            path
        };
        let fresh_partial = write(".partial-fresh");
        let old_partial = write(".partial-old");
        let fresh = write("fresh.pdf");
        let old = write("old.pdf");
        let now = SystemTime::now();
        let age = |path: &Path, by: Duration| {
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(now - by)
                .unwrap();
        };
        age(&old_partial, PARTIAL_MAX_AGE + Duration::from_secs(60));
        age(&fresh, PARTIAL_MAX_AGE + Duration::from_secs(60));
        age(&old, CACHED_MAX_AGE + Duration::from_secs(60));
        sweep_attachment_cache(dir.path(), now, u64::MAX);
        assert!(fresh_partial.exists());
        assert!(!old_partial.exists());
        assert!(fresh.exists());
        assert!(!old.exists());
    }

    #[test]
    fn over_its_cap_the_cache_drops_the_least_recently_used_first() {
        let dir = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        let file = |name: &str, bytes: usize, used_ago: u64| {
            let path = dir.path().join(name);
            std::fs::write(&path, vec![0_u8; bytes]).unwrap();
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(now - Duration::from_secs(used_ago))
                .unwrap();
            path
        };
        let oldest = file("oldest.bin", 400, 300);
        let older = file("older.bin", 400, 200);
        let newest = file("newest.bin", 400, 100);
        let partial = file(".partial-live", 400, 10);
        sweep_attachment_cache(dir.path(), now, 900);
        assert!(!oldest.exists());
        assert!(older.exists());
        assert!(newest.exists());
        // A live download is not the cache's to drop.
        assert!(partial.exists());
    }

    #[test]
    fn a_dropped_download_removes_its_partial_file_unless_kept() {
        let dir = tempfile::tempdir().unwrap();
        let dropped = dir.path().join(".partial-dropped");
        std::fs::write(&dropped, b"half").unwrap();
        drop(PartialFile::new(dropped.clone()));
        assert!(!dropped.exists());
        let kept = dir.path().join(".partial-kept");
        std::fs::write(&kept, b"whole").unwrap();
        let mut partial = PartialFile::new(kept.clone());
        partial.kept = true;
        drop(partial);
        assert!(kept.exists());
    }

    #[test]
    fn transfer_deadlines_grow_with_size() {
        assert_eq!(transfer_deadline(0), Duration::from_secs(60));
        assert!(transfer_deadline(500_000_000) > Duration::from_secs(30 * 60));
        assert!(transfer_deadline(500_000_000) < Duration::from_secs(35 * 60));
    }

    #[test]
    fn trims_text_and_ignores_empty_messages() {
        let normalized = normalize_inbound_content(&MessageContent::Text {
            text: "  inspect this  ".to_string(),
        })
        .expect("text content");
        assert_eq!(normalized.text, "inspect this");
        assert!(normalized.attachments.is_empty());

        assert!(
            normalize_inbound_content(&MessageContent::Text {
                text: "  \n ".to_string(),
            })
            .is_none()
        );
    }

    #[test]
    fn preserves_media_caption_for_routing_and_names_the_attachment() {
        let normalized = normalize_inbound_content(&MessageContent::Media {
            kind: MediaKind::Document,
            file_id: "file-1".to_string(),
            url: None,
            mime_type: Some("text/plain".to_string()),
            file_name: Some("notes.txt".to_string()),
            caption: Some("  /help  ".to_string()),
            size_bytes: None,
            width: None,
            height: None,
            duration_ms: None,
        })
        .expect("media content");

        assert_eq!(normalized.text, "/help");
        assert!(normalized.attachments.is_empty());
    }

    #[test]
    fn uses_media_kind_when_the_attachment_has_no_name() {
        let normalized = normalize_inbound_content(&MessageContent::Media {
            kind: MediaKind::Photo,
            file_id: "file-2".to_string(),
            url: None,
            mime_type: None,
            file_name: None,
            caption: None,
            size_bytes: None,
            width: None,
            height: None,
            duration_ms: None,
        })
        .expect("media content");

        assert_eq!(normalized.text, "Review the attached image.");
    }

    #[test]
    fn unsupported_or_structural_content_does_not_start_an_agent_turn() {
        assert!(
            normalize_inbound_content(&MessageContent::Unsupported {
                reason: "redacted".to_string(),
            })
            .is_none()
        );
    }

    #[test]
    fn preserves_downloadable_media_as_a_provider_neutral_attachment() {
        let normalized = normalize_inbound_content(&MessageContent::Media {
            kind: MediaKind::Photo,
            file_id: "file-3".to_string(),
            url: Some("https://cdn.inline.chat/photo.jpg".to_string()),
            mime_type: Some("image/jpeg".to_string()),
            file_name: Some("photo.jpg".to_string()),
            caption: Some("inspect this".to_string()),
            size_bytes: Some(42),
            width: Some(10),
            height: Some(10),
            duration_ms: None,
        })
        .expect("media content");

        assert_eq!(normalized.text, "inspect this");
        assert_eq!(normalized.attachments.len(), 1);
        assert_eq!(normalized.attachments[0].kind, InputAttachmentKind::Image);
        assert_eq!(
            normalized.attachments[0].uri,
            "https://cdn.inline.chat/photo.jpg"
        );
    }

    #[test]
    fn captions_render_original_entities_before_trimming_or_stripping_the_address() {
        let caption = "  @Mo’s Codex, 😀 show @Dena this";
        let entities = [
            crate::bridge::text_links::tests::entity(caption, "@Mo’s Codex", "TYPE_MENTION", 99),
            crate::bridge::text_links::tests::entity(caption, "@Dena", "TYPE_MENTION", 123),
        ];
        let normalized = super::normalize_inbound_content(
            &MessageContent::Media {
                kind: MediaKind::Photo,
                file_id: "file-4".to_string(),
                url: Some("https://cdn.inline.chat/photo.jpg".to_string()),
                mime_type: Some("image/jpeg".to_string()),
                file_name: None,
                caption: Some(caption.to_string()),
                size_bytes: None,
                width: None,
                height: None,
                duration_ms: None,
            },
            &entities,
            99,
        )
        .expect("caption content");
        assert_eq!(normalized.text, "😀 show [@Dena](inline://user/123) this");
        assert_eq!(normalized.attachments.len(), 1);
    }
}

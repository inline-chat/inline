use std::io;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;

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
    pub unsupported_notice: Option<String>,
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
            unsupported_notice: None,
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
            let label = file_name
                .as_deref()
                .filter(|name| !name.trim().is_empty())
                .map_or_else(|| format!("{kind:?}").to_lowercase(), str::to_string);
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
                unsupported_notice: attachment.is_none().then(|| {
                    format!(
                        "I can’t access the attached {label} because Inline did not provide a download URL."
                    )
                }),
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
    let mut materialized = Vec::with_capacity(attachments.len());
    for attachment in attachments {
        let mut attachment = attachment.clone();
        if attachment.local_uri.is_none() {
            match materialize_inbound_attachment(&attachment, cache_dir).await {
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
    let partial = cache_dir.join(format!(".partial-{}", uuid::Uuid::new_v4()));
    let downloaded = stream_to_file(response, &partial).await;
    let (digest, byte_count) = match downloaded {
        Ok(downloaded) => downloaded,
        Err(error) => {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(error);
        }
    };
    let extension = safe_attachment_extension(attachment);
    let file_name = extension.map_or_else(
        || digest.clone(),
        |extension| format!("{digest}.{extension}"),
    );
    let path = cache_dir.join(file_name);
    let existing = match tokio::fs::metadata(&path).await {
        Ok(_) => Some(file_digest(&path).await?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => {
            let _ = tokio::fs::remove_file(&partial).await;
            return Err(error.into());
        }
    };
    match existing {
        Some((existing_digest, existing_count)) => {
            let _ = tokio::fs::remove_file(&partial).await;
            if existing_count != byte_count || existing_digest != digest {
                return Err(
                    io::Error::other("cached attachment failed integrity validation").into(),
                );
            }
        }
        None => {
            if let Err(error) = tokio::fs::rename(&partial, &path).await {
                let _ = tokio::fs::remove_file(&partial).await;
                return Err(error.into());
            }
        }
    }
    url::Url::from_file_path(&path)
        .map(|url| url.to_string())
        .map_err(|_| {
            io::Error::other("cached attachment path cannot be represented as a file URL").into()
        })
}

/// Writes a download to `path`, returning its SHA-256 hex digest and length.
async fn stream_to_file(
    response: reqwest::Response,
    path: &Path,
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
        let (digest, byte_count) = stream_to_file(served(body.clone()).await, &path)
            .await
            .unwrap();
        assert_eq!(byte_count, body.len() as u64);
        assert_eq!(digest, format!("{:x}", Sha256::digest(&body)));
        assert_eq!(std::fs::read(&path).unwrap(), body);
        assert_eq!(file_digest(&path).await.unwrap(), (digest, byte_count));

        let empty = dir.path().join(".partial-empty");
        assert!(
            stream_to_file(served(Vec::new()).await, &empty)
                .await
                .is_err()
        );
    }

    #[test]
    fn trims_text_and_ignores_empty_messages() {
        let normalized = normalize_inbound_content(&MessageContent::Text {
            text: "  inspect this  ".to_string(),
        })
        .expect("text content");
        assert_eq!(normalized.text, "inspect this");
        assert_eq!(normalized.unsupported_notice, None);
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
        assert_eq!(
            normalized.unsupported_notice.as_deref(),
            Some(
                "I can’t access the attached notes.txt because Inline did not provide a download URL."
            )
        );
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
        assert!(
            normalized
                .unsupported_notice
                .as_deref()
                .is_some_and(|notice| notice.contains("attached photo"))
        );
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
        assert_eq!(normalized.unsupported_notice, None);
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

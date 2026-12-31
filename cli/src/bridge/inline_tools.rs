//! Bot-authenticated Inline tools exposed to verified provider transports.

use super::*;

const MAX_HOST_TOOL_CALL_ID_BYTES: usize = 256;
const MAX_HOST_TOOL_RESULT_BYTES: usize = 16 * 1024;
pub(in crate::bridge) const HOST_TOOL_EXECUTION_TIMEOUT: Duration = Duration::from_secs(15);
/// The tool answers within this, under every provider's own tool deadline
/// (Codex and ACP 20 s, OpenCode 25 s); an upload still running then goes on
/// in the background.
pub(in crate::bridge) const RETURN_ATTACHMENT_TIMEOUT: Duration = Duration::from_secs(30);
const RETURN_ATTACHMENT_ANSWER_WAIT: Duration = Duration::from_secs(15);
const MAX_RETURN_ATTACHMENT_BYTES: u64 = crate::attachments::MAX_ATTACHMENT_BYTES;
const MAX_VIDEO_THUMBNAIL_BYTES: usize = 2 * 1024 * 1024;

/// A local file an agent shows in a conversation as native Inline media, or
/// as a plain file where Inline can't take it as that kind. Without an alert:
/// the agent's answer follows.
pub(in crate::bridge) struct ReturnFile<'a> {
    pub chat_id: i64,
    pub arguments: &'a serde_json::Value,
    /// Folders the file must be inside.
    pub roots: &'a [&'a Path],
    /// The triggering message's attachments, for original names and video
    /// metadata.
    pub attachments: &'a [inline_agent_bridge::InputAttachment],
    pub attachment_cache_dir: &'a Path,
    /// Binds upload idempotency to the request (the chat and turn), not the
    /// provider's call ID, so a retried call posts the file once.
    pub idempotency_seed: &'a str,
}

impl ReturnFile<'_> {
    fn job(&self) -> ReturnJob {
        ReturnJob {
            chat_id: self.chat_id,
            arguments: self.arguments.clone(),
            roots: self.roots.iter().map(|root| root.to_path_buf()).collect(),
            attachments: self.attachments.to_vec(),
            attachment_cache_dir: self.attachment_cache_dir.to_path_buf(),
            idempotency_seed: self.idempotency_seed.to_owned(),
        }
    }

    pub(in crate::bridge) fn upload(
        &self,
        bot: &InlineClient,
    ) -> impl Future<Output = Returned> + Send + 'static {
        upload_returned_file(bot.clone(), self.job())
    }
}

/// [`ReturnFile`], owned by the upload task.
struct ReturnJob {
    chat_id: i64,
    arguments: serde_json::Value,
    roots: Vec<PathBuf>,
    attachments: Vec<inline_agent_bridge::InputAttachment>,
    attachment_cache_dir: PathBuf,
    idempotency_seed: String,
}

/// Returns going up now, by idempotency key: a retry while the first is
/// still uploading is told so instead of starting a second upload.
fn returns_in_flight() -> &'static std::sync::Mutex<HashSet<String>> {
    static IN_FLIGHT: std::sync::OnceLock<std::sync::Mutex<HashSet<String>>> =
        std::sync::OnceLock::new();
    IN_FLIGHT.get_or_init(Default::default)
}

struct InFlight(String);
impl Drop for InFlight {
    fn drop(&mut self) {
        returns_in_flight()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&self.0);
    }
}

/// Sends several one after another, so they stay in order. One that fails
/// keeps none of the others back. The answer comes within
/// [`RETURN_ATTACHMENT_ANSWER_WAIT`]; a larger upload finishes in the
/// background, and says so in the chat if it fails.
pub(in crate::bridge) async fn return_files(
    bot: &InlineClient,
    chat_id: i64,
    sends: Vec<futures_util::future::BoxFuture<'static, Returned>>,
) -> HostToolResult {
    let all = async move {
        let (mut said, mut notices, mut success) = (Vec::new(), Vec::new(), true);
        for send in sends {
            let sent = send.await;
            success &= sent.result.success;
            said.push(sent.result.content);
            notices.extend(sent.late_notice);
        }
        let content = said.join("\n");
        Returned {
            result: match success {
                true => HostToolResult::success(content),
                false => HostToolResult::failure(content),
            },
            late_notice: (!notices.is_empty()).then(|| notices.join("\n")),
        }
    };
    let notify = chat_notifier(bot.clone(), chat_id);
    answer_within(RETURN_ATTACHMENT_ANSWER_WAIT, all, notify).await
}

/// A return's outcome: the tool's answer, and what the chat is told if the
/// tool had already answered that the file was on its way.
pub(in crate::bridge) struct Returned {
    pub result: HostToolResult,
    late_notice: Option<String>,
}

impl Returned {
    pub(in crate::bridge) fn done(result: HostToolResult) -> Self {
        Self {
            result,
            late_notice: None,
        }
    }

    pub(in crate::bridge) fn failed(message: impl Into<String>, file_name: &str) -> Self {
        Self {
            result: HostToolResult::failure(message),
            late_notice: Some(format!("Inline could not upload {file_name}.")),
        }
    }
}

type Notifier = Box<dyn FnOnce(String) -> futures_util::future::BoxFuture<'static, ()> + Send>;

/// Posts a short notice in the chat, a few tries under one random ID, so a
/// lost reply never posts it twice.
fn chat_notifier(bot: InlineClient, chat_id: i64) -> Notifier {
    Box::new(move |text| {
        Box::pin(async move {
            let random_id = interaction_random_id(
                "return-attachment-notice",
                &uuid::Uuid::new_v4().to_string(),
            );
            for attempt in 0..3_u32 {
                let mut notice = SendTextRequest::new(
                    PeerRef::Chat {
                        chat_id: InlineId::new(chat_id),
                    },
                    text.clone(),
                );
                notice.random_id = Some(random_id);
                if bot.send_text(notice).await.is_ok() {
                    return;
                }
                if attempt < 2 {
                    tokio::time::sleep(Duration::from_secs(5 << attempt)).await;
                }
            }
            log::warn!(target: "inline::bridge::tool", "phase=return_notice_failed chat={chat_id}");
        })
    })
}

/// Runs `work` in its own task and answers with its result if it ends within
/// `wait`; otherwise it goes on and the answer says the file is on its way.
/// The task holds an update lease until it ends, and any failure after that
/// answer is told in the chat through `notify`.
async fn answer_within<F>(wait: Duration, work: F, notify: Notifier) -> HostToolResult
where
    F: std::future::Future<Output = Returned> + Send + 'static,
{
    let answered = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = answered.clone();
    let lease = crate::bridge::update_activity::global().maintenance();
    let mut task = tokio::spawn(async move {
        let _lease = lease;
        let returned = work.await;
        if let Some(notice) = returned.late_notice
            && flag.load(std::sync::atomic::Ordering::SeqCst)
        {
            notify(notice).await;
        }
        returned.result
    });
    match tokio::time::timeout(wait, &mut task).await {
        Ok(Ok(result)) => result,
        Ok(Err(_)) => HostToolResult::failure("Inline could not upload the local file."),
        Err(_) => {
            answered.store(true, std::sync::atomic::Ordering::SeqCst);
            // It ended just now, before it could see the answer was given.
            if task.is_finished()
                && let Ok(result) = task.await
            {
                return result;
            }
            HostToolResult::success(
                "It is still uploading to the current Inline conversation and will appear there when it finishes. Do not send it again, and do not return the local path to the user.",
            )
        }
    }
}

async fn upload_returned_file(bot: InlineClient, request: ReturnJob) -> Returned {
    // Named in a late notice before the file's own name is known.
    let shown_name = string_arg(&request.arguments, "file_name", 240)
        .as_deref()
        .and_then(safe_file_name)
        .or_else(|| {
            string_arg(&request.arguments, "path", 4_096)
                .and_then(|path| local_file_argument(&path).ok())
                .and_then(|path| path.file_name()?.to_str().and_then(safe_file_name))
        })
        .unwrap_or_else(|| "the file".to_string());
    let Some(path) = string_arg(&request.arguments, "path", 4_096) else {
        return Returned::failed("path is required.", &shown_name);
    };
    let requested_path = match local_file_argument(&path) {
        Ok(path) => path,
        Err(message) => return Returned::failed(message, &shown_name),
    };
    let roots = request
        .roots
        .iter()
        .map(PathBuf::as_path)
        .collect::<Vec<_>>();
    let (path, size_bytes) = match validated_return_attachment_path(&requested_path, &roots) {
        Ok(value) => value,
        Err(message) => return Returned::failed(message, &shown_name),
    };
    let Some(bytes) = read_exact_file(&path, size_bytes).await else {
        return Returned::failed(
            "The local file changed before Inline could upload it.",
            &shown_name,
        );
    };
    let file_name = string_arg(&request.arguments, "file_name", 240)
        .as_deref()
        .and_then(safe_file_name)
        .or_else(|| inbound_attachment_file_name(&request.attachments, &path))
        .or_else(|| {
            unique_cached_attachment_file_name(
                &request.attachments,
                &path,
                &bytes,
                &request.attachment_cache_dir,
            )
        })
        .or_else(|| {
            path.file_name()
                .and_then(|name| name.to_str())
                .and_then(safe_file_name)
        })
        .unwrap_or_else(|| "agent-file".to_string());
    // A picture's name can say another kind than it is.
    let mime_type = picture_type(&bytes)
        .or_else(|| mime_guess::from_path(&path).first_raw())
        .unwrap_or("application/octet-stream")
        .to_string();
    let Some(media_kind) = string_arg(&request.arguments, "kind", 16)
        .as_deref()
        .and_then(ReturnAttachmentKind::parse)
    else {
        return Returned::failed(
            "kind must be image, video, or file based on the user's request.",
            &shown_name,
        );
    };
    let mut media_kind = media_kind.for_mime_type(&mime_type);
    if !media_kind.accepts_mime_type(&mime_type) {
        let message = match media_kind {
            ReturnAttachmentKind::Image => {
                "Image kind requires an image file; use file for documents."
            }
            ReturnAttachmentKind::Video => "Video kind requires a video media type.",
            ReturnAttachmentKind::File => unreachable!("files accept any MIME type"),
        };
        return Returned::failed(message, &file_name);
    }
    // Providers retry a tool they think timed out, under a new call ID.
    // Bound to the request and the verified bytes, a retry names the same
    // upload, so Inline keeps one message for it.
    let idempotency_key =
        return_attachment_idempotency_key(&request.idempotency_seed, media_kind.as_str(), &bytes);
    let _in_flight = {
        let mut in_flight = returns_in_flight()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if !in_flight.insert(idempotency_key.clone()) {
            return Returned::done(HostToolResult::success(format!(
                "{file_name} is already uploading to the current Inline conversation and will appear there when it finishes. Do not send it again."
            )));
        }
        InFlight(idempotency_key.clone())
    };
    let mut note = String::new();
    let (video_metadata, video_thumbnail) = if media_kind == ReturnAttachmentKind::Video {
        let metadata = inbound_video_metadata(
            &request.attachments,
            &path,
            &bytes,
            &request.attachment_cache_dir,
        )
        .or(probe_video_metadata(&path).await);
        let thumbnail = match metadata {
            Some(_) => generate_video_thumbnail(&path).await,
            None => None,
        };
        match (metadata, thumbnail) {
            (Some(metadata), Some(thumbnail)) => (Some(metadata), Some(thumbnail)),
            (metadata, _) => {
                let needs = if metadata.is_none() {
                    "ffprobe"
                } else {
                    "ffmpeg"
                };
                note = format!(" It can play in the chat once {needs} is installed here.");
                media_kind = ReturnAttachmentKind::File;
                (None, None)
            }
        }
    } else {
        (None, None)
    };
    let upload = UploadRequest {
        entities: Vec::new(),
        peer: PeerRef::Chat {
            chat_id: InlineId::new(request.chat_id),
        },
        kind: media_kind.protocol_kind(),
        file_name: Some(file_name.clone()),
        mime_type: Some(mime_type),
        size_bytes: Some(size_bytes),
        caption: string_arg(&request.arguments, "caption", 2_000),
        width: video_metadata.map(|metadata| metadata.width),
        height: video_metadata.map(|metadata| metadata.height),
        duration_ms: video_metadata.map(|metadata| metadata.duration_ms),
        external_id: ExternalId::try_new("agent-tool", format!("return-{idempotency_key}")).ok(),
        random_id: Some(interaction_random_id("return-attachment", &idempotency_key)),
        reply_to_message_id: None,
        details: inline_client::UploadMediaDetails {
            is_silent: true,
            ..Default::default()
        },
    };
    let sent = tokio::time::timeout(
        crate::bridge::runtime::transfer_deadline(size_bytes),
        bot.send_media_with_thumbnail(upload, bytes, video_thumbnail),
    )
    .await;
    match sent {
        Ok(Ok(_)) => Returned::done(HostToolResult::success(format!(
            "{file_name} is in the chat as {}.{note}",
            media_kind.result_label()
        ))),
        // The client keeps sending past this wait, so the file may still
        // arrive: say it is slow, not that it failed.
        Err(_) => {
            log::warn!(target: "inline::bridge::tool", "phase=return_attachment_slow chat={}", request.chat_id);
            Returned {
                result: HostToolResult::failure(format!(
                    "Uploading {file_name} is taking longer than expected; it may still appear in the conversation. Do not send it again."
                )),
                late_notice: Some(format!(
                    "{file_name} is taking longer than expected to upload. It may still appear here."
                )),
            }
        }
        Ok(Err(_)) => {
            log::warn!(target: "inline::bridge::tool", "phase=return_attachment_failed chat={}", request.chat_id);
            Returned::failed("Inline could not upload the local file.", &file_name)
        }
    }
}

/// Reads exactly `expected` bytes from one open handle: a file that changed
/// size since it was checked, or keeps growing, is refused, never read past.
async fn read_exact_file(path: &Path, expected: u64) -> Option<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut file = tokio::fs::File::open(path).await.ok()?;
    if file.metadata().await.ok()?.len() != expected {
        return None;
    }
    let mut bytes = Vec::with_capacity(usize::try_from(expected).ok()?);
    (&mut file)
        .take(expected.saturating_add(1))
        .read_to_end(&mut bytes)
        .await
        .ok()?;
    (bytes.len() as u64 == expected).then_some(bytes)
}

pub(in crate::bridge) fn positive_i64(arguments: &serde_json::Value, key: &str) -> Option<i64> {
    arguments.get(key)?.as_i64().filter(|value| *value > 0)
}

pub(in crate::bridge) fn bounded_limit(
    arguments: &serde_json::Value,
    default: u32,
    maximum: u32,
) -> u32 {
    arguments
        .get("limit")
        .and_then(serde_json::Value::as_u64)
        .and_then(|value| u32::try_from(value).ok())
        .unwrap_or(default)
        .clamp(1, maximum)
}

pub(in crate::bridge) fn string_arg(
    arguments: &serde_json::Value,
    key: &str,
    maximum: usize,
) -> Option<String> {
    let value = arguments.get(key)?.as_str()?.trim();
    (!value.is_empty() && !has_disallowed_control(value, multiline_field(key)))
        .then(|| value.chars().take(maximum).collect())
}

/// A control character the field may not hold: line breaks and tabs are
/// allowed only in prose fields.
fn has_disallowed_control(value: &str, multiline: bool) -> bool {
    value.chars().any(|character| {
        character.is_control() && !(multiline && matches!(character, '\n' | '\r' | '\t'))
    })
}

pub(in crate::bridge) fn bool_arg(arguments: &serde_json::Value, key: &str) -> bool {
    arguments.get(key).and_then(serde_json::Value::as_bool) == Some(true)
}

pub(in crate::bridge) fn local_file_argument(value: &str) -> Result<PathBuf, &'static str> {
    let path = if value.starts_with("file:") {
        let url = url::Url::parse(value).map_err(|_| "The local file URL is invalid.")?;
        if url.scheme() != "file" {
            return Err("Only a local file URL or absolute path can be returned.");
        }
        url.to_file_path()
            .map_err(|_| "The local file URL does not name a valid path.")?
    } else {
        PathBuf::from(value)
    };
    path.is_absolute()
        .then_some(path)
        .ok_or("The returned file path must be absolute.")
}

pub(in crate::bridge) fn validated_return_attachment_path(
    requested_path: &Path,
    allowed_roots: &[&Path],
) -> Result<(PathBuf, u64), &'static str> {
    let original =
        fs::symlink_metadata(requested_path).map_err(|_| "The local file is unavailable.")?;
    if !original.file_type().is_file() {
        return Err("Only regular, non-symlink local files can be returned.");
    }
    let canonical =
        fs::canonicalize(requested_path).map_err(|_| "The local file path cannot be verified.")?;
    let allowed = allowed_roots.iter().any(|root| {
        fs::canonicalize(root)
            .ok()
            .is_some_and(|root| canonical.starts_with(root))
    });
    if !allowed {
        return Err(
            "The file must be inside the active workspace or Inline's private attachment cache.",
        );
    }
    let metadata = fs::metadata(&canonical).map_err(|_| "The local file is unavailable.")?;
    if metadata.len() == 0 || metadata.len() > MAX_RETURN_ATTACHMENT_BYTES {
        return Err("The local file must be between 1 byte and 500 MB.");
    }
    Ok((canonical, metadata.len()))
}

/// The kinds of picture Inline shows, by how the file begins.
pub(in crate::bridge) fn picture_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else {
        None
    }
}

fn inbound_attachment_file_name(
    attachments: &[inline_agent_bridge::InputAttachment],
    returned_path: &Path,
) -> Option<String> {
    attachments.iter().find_map(|attachment| {
        let local_uri = attachment.local_uri.as_deref()?;
        let local_path = local_file_argument(local_uri).ok()?;
        let canonical = fs::canonicalize(local_path).ok()?;
        (canonical == returned_path)
            .then(|| attachment.file_name.as_deref().and_then(safe_file_name))
            .flatten()
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ReturnedVideoMetadata {
    width: u32,
    height: u32,
    duration_ms: u64,
}

fn inbound_video_metadata(
    attachments: &[inline_agent_bridge::InputAttachment],
    returned_path: &Path,
    bytes: &[u8],
    attachment_cache_dir: &Path,
) -> Option<ReturnedVideoMetadata> {
    let exact = attachments.iter().find_map(|attachment| {
        let local_uri = attachment.local_uri.as_deref()?;
        let local_path = local_file_argument(local_uri).ok()?;
        let canonical = fs::canonicalize(local_path).ok()?;
        if canonical != returned_path {
            return None;
        }
        returned_video_metadata(attachment)
    });
    if exact.is_some() {
        return exact;
    }

    let [attachment] = attachments else {
        return None;
    };
    let canonical_cache = fs::canonicalize(attachment_cache_dir).ok()?;
    if !returned_path.starts_with(canonical_cache)
        || returned_path.file_stem()?.to_str()? != hex_digest(bytes)
    {
        return None;
    }
    returned_video_metadata(attachment)
}

fn returned_video_metadata(
    attachment: &inline_agent_bridge::InputAttachment,
) -> Option<ReturnedVideoMetadata> {
    (attachment.kind == inline_agent_bridge::InputAttachmentKind::Video).then_some(())?;
    Some(ReturnedVideoMetadata {
        width: attachment.width.filter(|value| *value > 0)?,
        height: attachment.height.filter(|value| *value > 0)?,
        duration_ms: attachment.duration_ms.filter(|value| *value > 0)?,
    })
}

async fn probe_video_metadata(path: &Path) -> Option<ReturnedVideoMetadata> {
    let mut command = tokio::process::Command::new("ffprobe");
    command
        .kill_on_drop(true)
        .args([
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,duration:format=duration",
            "-of",
            "json",
        ])
        .arg(path);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() || output.stdout.len() > 16 * 1024 {
        return None;
    }
    let parsed: FfprobeVideoOutput = serde_json::from_slice(&output.stdout).ok()?;
    let stream = parsed.streams.into_iter().next()?;
    let duration = stream
        .duration
        .or_else(|| parsed.format.and_then(|format| format.duration))?
        .parse::<f64>()
        .ok()?;
    if stream.width == 0
        || stream.height == 0
        || !duration.is_finite()
        || duration <= 0.0
        || duration > f64::from(i32::MAX)
    {
        return None;
    }
    Some(ReturnedVideoMetadata {
        width: stream.width,
        height: stream.height,
        duration_ms: (duration * 1_000.0).ceil() as u64,
    })
}

async fn generate_video_thumbnail(path: &Path) -> Option<UploadThumbnail> {
    let mut command = tokio::process::Command::new("ffmpeg");
    command.kill_on_drop(true).args(["-v", "error", "-i"]);
    command.arg(path).args([
        "-map",
        "0:v:0",
        "-frames:v",
        "1",
        "-vf",
        "thumbnail,scale=640:640:force_original_aspect_ratio=decrease",
        "-c:v",
        "mjpeg",
        "-q:v",
        "4",
        "-f",
        "image2pipe",
        "pipe:1",
    ]);
    let output = tokio::time::timeout(Duration::from_secs(10), command.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() || !valid_video_thumbnail_bytes(&output.stdout) {
        return None;
    }
    log::trace!(
        target: "inline::bridge::media",
        "phase=video_thumbnail_generated byte_count={} mime_type=\"image/jpeg\"",
        output.stdout.len()
    );
    Some(UploadThumbnail {
        bytes: output.stdout,
        file_name: "video-thumbnail.jpg".to_string(),
        mime_type: "image/jpeg".to_string(),
    })
}

fn valid_video_thumbnail_bytes(bytes: &[u8]) -> bool {
    !bytes.is_empty()
        && bytes.len() <= MAX_VIDEO_THUMBNAIL_BYTES
        && bytes.starts_with(b"\xff\xd8\xff")
        && bytes.ends_with(b"\xff\xd9")
}

#[derive(serde::Deserialize)]
struct FfprobeVideoOutput {
    streams: Vec<FfprobeVideoStream>,
    format: Option<FfprobeVideoFormat>,
}

#[derive(serde::Deserialize)]
struct FfprobeVideoStream {
    width: u32,
    height: u32,
    duration: Option<String>,
}

#[derive(serde::Deserialize)]
struct FfprobeVideoFormat {
    duration: Option<String>,
}

fn unique_cached_attachment_file_name(
    attachments: &[inline_agent_bridge::InputAttachment],
    returned_path: &Path,
    bytes: &[u8],
    attachment_cache_dir: &Path,
) -> Option<String> {
    let [attachment] = attachments else {
        return None;
    };
    let canonical_cache = fs::canonicalize(attachment_cache_dir).ok()?;
    if !returned_path.starts_with(canonical_cache) {
        return None;
    }
    let cached_digest = returned_path.file_stem()?.to_str()?;
    if cached_digest != hex_digest(bytes) {
        return None;
    }
    attachment.file_name.as_deref().and_then(safe_file_name)
}

fn safe_file_name(value: &str) -> Option<String> {
    let name = Path::new(value).file_name()?.to_str()?.trim();
    (!name.is_empty() && !name.chars().any(char::is_control))
        .then(|| name.chars().take(240).collect())
}

pub(in crate::bridge) fn valid_tool_call_id(call_id: &str) -> bool {
    !call_id.is_empty()
        && call_id.len() <= MAX_HOST_TOOL_CALL_ID_BYTES
        && !call_id.chars().any(char::is_control)
}

pub(in crate::bridge) fn validate_tool_arguments(
    arguments: &serde_json::Value,
    schema: &serde_json::Value,
) -> Result<(), ()> {
    let arguments = arguments.as_object().ok_or(())?;
    let properties = schema
        .get("properties")
        .and_then(serde_json::Value::as_object)
        .ok_or(())?;
    let required = schema
        .get("required")
        .and_then(serde_json::Value::as_array)
        .ok_or(())?;
    if arguments.keys().any(|key| !properties.contains_key(key)) {
        return Err(());
    }
    for key in required.iter().filter_map(serde_json::Value::as_str) {
        if !arguments.contains_key(key) {
            return Err(());
        }
    }
    for (key, value) in arguments {
        validate_schema_value(value, properties.get(key).ok_or(())?, multiline_field(key))?;
    }
    Ok(())
}

/// Prose fields: a message, caption, summary or task brief may span lines.
/// Every other string (ids, names, emoji, paths, queries) stays on one line.
fn multiline_field(key: &str) -> bool {
    matches!(
        key,
        "text"
            | "initial_message"
            | "task"
            | "caption"
            | "description"
            | "summary"
            | "body"
            | "brief"
            | "recap"
    )
}

fn validate_schema_value(
    value: &serde_json::Value,
    schema: &serde_json::Value,
    multiline: bool,
) -> Result<(), ()> {
    // One of several shapes (`integer | "current"`).
    if let Some(options) = schema.get("anyOf").and_then(serde_json::Value::as_array) {
        return options
            .iter()
            .any(|option| validate_schema_value(value, option, multiline).is_ok())
            .then_some(())
            .ok_or(());
    }
    match schema.get("type").and_then(serde_json::Value::as_str) {
        Some("integer") => {
            let value = value.as_i64().ok_or(())?;
            if schema
                .get("minimum")
                .and_then(serde_json::Value::as_i64)
                .is_some_and(|minimum| value < minimum)
                || schema
                    .get("maximum")
                    .and_then(serde_json::Value::as_i64)
                    .is_some_and(|maximum| value > maximum)
            {
                return Err(());
            }
        }
        Some("boolean") if !value.is_boolean() => return Err(()),
        Some("string") => {
            let value = value.as_str().ok_or(())?;
            let length = value.chars().count();
            if has_disallowed_control(value, multiline)
                || schema
                    .get("minLength")
                    .and_then(serde_json::Value::as_u64)
                    .is_some_and(|minimum| length < minimum as usize)
                || schema
                    .get("maxLength")
                    .and_then(serde_json::Value::as_u64)
                    .is_some_and(|maximum| length > maximum as usize)
            {
                return Err(());
            }
        }
        Some("boolean") => {}
        Some("object") => validate_tool_arguments(value, schema)?,
        Some("array") => {
            let items = value.as_array().ok_or(())?;
            if schema
                .get("minItems")
                .and_then(serde_json::Value::as_u64)
                .is_some_and(|minimum| (items.len() as u64) < minimum)
                || schema
                    .get("maxItems")
                    .and_then(serde_json::Value::as_u64)
                    .is_some_and(|maximum| items.len() as u64 > maximum)
            {
                return Err(());
            }
            let item_schema = schema.get("items").ok_or(())?;
            for item in items {
                validate_schema_value(item, item_schema, multiline)?;
            }
        }
        _ => return Err(()),
    }
    if schema
        .get("const")
        .is_some_and(|expected| expected != value)
    {
        return Err(());
    }
    if schema
        .get("enum")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|options| !options.contains(value))
    {
        return Err(());
    }
    Ok(())
}

pub(in crate::bridge) fn bounded_tool_result(result: HostToolResult) -> HostToolResult {
    if result.content.len() <= MAX_HOST_TOOL_RESULT_BYTES {
        result
    } else {
        HostToolResult::failure("Inline tool result is too large; narrow the request.")
    }
}

pub(in crate::bridge) fn project_proto_messages(
    messages: Vec<proto::Message>,
) -> Vec<serde_json::Value> {
    messages
        .into_iter()
        .take(100)
        .map(|message| {
            serde_json::json!({
                "chat_id": message.chat_id,
                "message_id": message.id,
                "sender_user_id": message.from_id,
                "timestamp": message.date,
                "text": message.message.unwrap_or_default().chars().take(2_000).collect::<String>(),
                "reply_to_message_id": message.reply_to_msg_id,
            })
        })
        .collect()
}

pub(in crate::bridge) fn json_value_result<T: Serialize>(value: &T) -> HostToolResult {
    serde_json::to_string(value)
        .map(HostToolResult::success)
        .unwrap_or_else(|_| HostToolResult::failure("Inline result could not be encoded."))
}

fn hex_digest(value: &[u8]) -> String {
    Sha256::digest(value)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReturnAttachmentKind {
    Image,
    Video,
    File,
}

impl ReturnAttachmentKind {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "image" => Some(Self::Image),
            "video" => Some(Self::Video),
            "file" => Some(Self::File),
            _ => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Video => "video",
            Self::File => "file",
        }
    }

    fn protocol_kind(self) -> MediaKind {
        match self {
            Self::Image => MediaKind::Photo,
            Self::Video => MediaKind::Video,
            Self::File => MediaKind::Document,
        }
    }

    fn result_label(self) -> &'static str {
        match self {
            Self::Image => "an image",
            Self::Video => "a video",
            Self::File => "a file",
        }
    }

    /// The server stores photos only as JPEG or PNG; other images (GIF, WebP, HEIC, TIFF, SVG,
    /// ...) go as files instead of failing the upload.
    fn for_mime_type(self, mime_type: &str) -> Self {
        if self == Self::Image
            && mime_type.starts_with("image/")
            && !Self::Image.accepts_mime_type(mime_type)
        {
            Self::File
        } else {
            self
        }
    }

    fn accepts_mime_type(self, mime_type: &str) -> bool {
        match self {
            Self::Image => matches!(mime_type, "image/jpeg" | "image/png"),
            Self::Video => mime_type.starts_with("video/"),
            Self::File => true,
        }
    }
}

fn return_attachment_idempotency_key(event_id: &str, presentation: &str, bytes: &[u8]) -> String {
    let mut digest = Sha256::new();
    digest.update(event_id.as_bytes());
    digest.update([0]);
    digest.update(presentation.as_bytes());
    digest.update([0]);
    digest.update(Sha256::digest(bytes));
    digest
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A notifier that records what the chat would be told.
    fn recording() -> (Notifier, Arc<std::sync::Mutex<Vec<String>>>) {
        let told = Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = told.clone();
        let notify: Notifier =
            Box::new(move |text| Box::pin(async move { sink.lock().unwrap().push(text) }));
        (notify, told)
    }

    #[tokio::test(start_paused = true)]
    async fn a_slow_return_answers_in_time_and_keeps_uploading() {
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let (notify, told) = recording();
        let work = async move {
            tokio::time::sleep(Duration::from_secs(120)).await;
            let _ = done_tx.send(());
            Returned::done(HostToolResult::success("Uploaded"))
        };
        let result = answer_within(Duration::from_secs(15), work, notify).await;
        assert!(result.success);
        assert!(result.content.contains("still uploading"));
        done_rx.await.unwrap();
        tokio::task::yield_now().await;
        // It arrived: the chat is not told anything.
        assert!(told.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_return_that_fails_after_the_answer_tells_the_chat() {
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<()>();
        let (notify, told) = recording();
        let work = async move {
            // A slow read and a video probe that fails, past the answer.
            tokio::time::sleep(Duration::from_secs(20)).await;
            let returned = Returned::failed("Inline could not verify this video.", "clip.mov");
            let _ = done_tx.send(());
            returned
        };
        let result = answer_within(Duration::from_secs(15), work, notify).await;
        assert!(result.content.contains("still uploading"));
        done_rx.await.unwrap();
        for _ in 0..10 {
            tokio::task::yield_now().await;
        }
        assert_eq!(
            *told.lock().unwrap(),
            ["Inline could not upload clip.mov.".to_string()]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_quick_return_answers_with_its_own_result_and_tells_no_one() {
        let (notify, told) = recording();
        let work = async { Returned::failed("The local file is unavailable.", "a.pdf") };
        let result = answer_within(Duration::from_secs(15), work, notify).await;
        assert!(!result.success);
        assert_eq!(result.content, "The local file is unavailable.");
        tokio::task::yield_now().await;
        // The agent heard it; the chat is not told twice.
        assert!(told.lock().unwrap().is_empty());
    }

    #[tokio::test(start_paused = true)]
    async fn a_return_already_uploading_is_not_a_failure_to_tell() {
        let (notify, told) = recording();
        let work = async {
            tokio::time::sleep(Duration::from_secs(20)).await;
            Returned::done(HostToolResult::success("a.pdf is already uploading"))
        };
        answer_within(Duration::from_secs(15), work, notify).await;
        tokio::time::sleep(Duration::from_secs(10)).await;
        assert!(told.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn returned_files_are_read_exactly_as_checked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("out.bin");
        std::fs::write(&path, b"abcdef").unwrap();
        assert_eq!(
            read_exact_file(&path, 6).await.as_deref(),
            Some(&b"abcdef"[..])
        );
        // Grew or shrank since the check: refused.
        assert!(read_exact_file(&path, 5).await.is_none());
        assert!(read_exact_file(&path, 7).await.is_none());
    }

    #[test]
    fn message_text_may_span_lines_but_identifiers_may_not() {
        let schema = serde_json::json!({
            "type": "object",
            "properties": {
                "text": {"type": "string", "minLength": 1, "maxLength": 8000},
                "emoji": {"type": "string"}
            },
            "required": ["text"]
        });
        assert!(
            validate_tool_arguments(&serde_json::json!({"text": "a\nb\r\n\tc"}), &schema).is_ok()
        );
        assert!(validate_tool_arguments(&serde_json::json!({"text": "a\u{0}b"}), &schema).is_err());
        assert!(
            validate_tool_arguments(&serde_json::json!({"text": "ok", "emoji": "a\nb"}), &schema)
                .is_err()
        );
    }

    #[test]
    fn multi_line_message_text_survives_argument_reading() {
        let arguments = serde_json::json!({
            "text": "Intro\r\n\n<iframe title=\"Chart\">\n\t<div></div>\n</iframe>",
            "initial_message": "a\nb",
            "task": "step 1\nstep 2",
            "emoji": "a\nb",
            "title": "Line\tbreak",
        });
        assert_eq!(
            string_arg(&arguments, "text", 8_000).as_deref(),
            Some("Intro\r\n\n<iframe title=\"Chart\">\n\t<div></div>\n</iframe>")
        );
        assert_eq!(
            string_arg(&arguments, "initial_message", 8_000).as_deref(),
            Some("a\nb")
        );
        assert_eq!(
            string_arg(&arguments, "task", 8_000).as_deref(),
            Some("step 1\nstep 2")
        );
        assert_eq!(string_arg(&arguments, "emoji", 32), None);
        assert_eq!(string_arg(&arguments, "title", 200), None);
        assert_eq!(string_arg(&arguments, "text", 5).as_deref(), Some("Intro"));
        let bell = serde_json::json!({"text": "a\u{7}b"});
        assert_eq!(string_arg(&bell, "text", 8_000), None);
    }

    #[test]
    fn returned_files_are_regular_bounded_and_contained() {
        let root = tempfile::tempdir().expect("root");
        let file = root.path().join("result.txt");
        fs::write(&file, b"result").expect("write result");
        let file_url = url::Url::from_file_path(&file).expect("file URL");
        assert_eq!(
            local_file_argument(file_url.as_str()).expect("local URL"),
            file
        );
        assert_eq!(
            validated_return_attachment_path(&file, &[root.path()])
                .expect("contained file")
                .1,
            6
        );

        let outside = tempfile::NamedTempFile::new().expect("outside");
        assert!(
            validated_return_attachment_path(outside.path(), &[root.path()])
                .expect_err("outside file")
                .contains("active workspace")
        );
        assert!(local_file_argument("relative.txt").is_err());
    }

    #[test]
    fn returned_inbound_attachment_preserves_its_inline_file_name() {
        let root = tempfile::tempdir().expect("root");
        let cached = root.path().join("content-digest.svg");
        fs::write(&cached, b"<svg/>").expect("cached attachment");
        let canonical = fs::canonicalize(&cached).expect("canonical cached attachment");
        let local_uri = url::Url::from_file_path(&canonical)
            .expect("local URI")
            .to_string();
        let attachments = vec![inline_agent_bridge::InputAttachment {
            kind: inline_agent_bridge::InputAttachmentKind::File,
            uri: "https://cdn.inline.chat/file".to_string(),
            local_uri: Some(local_uri),
            mime_type: Some("image/svg+xml".to_string()),
            file_name: Some("original-logo.svg".to_string()),
            size_bytes: Some(6),
            width: None,
            height: None,
            duration_ms: None,
        }];

        assert_eq!(
            inbound_attachment_file_name(&attachments, &canonical).as_deref(),
            Some("original-logo.svg")
        );
        assert_eq!(
            safe_file_name("../nested/report.pdf").as_deref(),
            Some("report.pdf")
        );
    }

    #[test]
    fn returned_attachment_retries_share_one_direction_and_content_identity() {
        let first = return_attachment_idempotency_key("inline-message-1", "image", b"same bytes");
        let retry = return_attachment_idempotency_key("inline-message-1", "image", b"same bytes");
        let other_direction =
            return_attachment_idempotency_key("inline-message-2", "image", b"same bytes");
        let other_file =
            return_attachment_idempotency_key("inline-message-1", "image", b"other bytes");
        let other_presentation =
            return_attachment_idempotency_key("inline-message-1", "file", b"same bytes");

        assert_eq!(first, retry);
        assert_ne!(first, other_direction);
        assert_ne!(first, other_file);
        assert_ne!(first, other_presentation);
    }

    #[test]
    fn returned_inbound_video_reuses_verified_inline_metadata() {
        let root = tempfile::tempdir().expect("root");
        let cached = root.path().join("clip.mp4");
        fs::write(&cached, b"video").expect("cached attachment");
        let canonical = fs::canonicalize(&cached).expect("canonical cached attachment");
        let local_uri = url::Url::from_file_path(&canonical)
            .expect("local URI")
            .to_string();
        let attachments = vec![inline_agent_bridge::InputAttachment {
            kind: inline_agent_bridge::InputAttachmentKind::Video,
            uri: "https://cdn.inline.chat/clip.mp4".to_string(),
            local_uri: Some(local_uri),
            mime_type: Some("video/mp4".to_string()),
            file_name: Some("clip.mp4".to_string()),
            size_bytes: Some(5),
            width: Some(640),
            height: Some(360),
            duration_ms: Some(1_500),
        }];

        assert_eq!(
            inbound_video_metadata(&attachments, &canonical, b"video", root.path()),
            Some(ReturnedVideoMetadata {
                width: 640,
                height: 360,
                duration_ms: 1_500,
            })
        );
    }

    #[test]
    fn returned_cached_video_recovers_metadata_before_local_uri_is_persisted() {
        let cache = tempfile::tempdir().expect("cache");
        let bytes = b"video";
        let cached = cache.path().join(format!("{}.mp4", hex_digest(bytes)));
        fs::write(&cached, bytes).expect("cached attachment");
        let canonical = fs::canonicalize(&cached).expect("canonical cached attachment");
        let attachments = vec![inline_agent_bridge::InputAttachment {
            kind: inline_agent_bridge::InputAttachmentKind::Video,
            uri: "https://cdn.inline.chat/clip.mp4".to_string(),
            local_uri: None,
            mime_type: Some("video/mp4".to_string()),
            file_name: Some("clip.mp4".to_string()),
            size_bytes: Some(5),
            width: Some(320),
            height: Some(240),
            duration_ms: Some(1_000),
        }];

        assert_eq!(
            inbound_video_metadata(&attachments, &canonical, bytes, cache.path()),
            Some(ReturnedVideoMetadata {
                width: 320,
                height: 240,
                duration_ms: 1_000,
            })
        );
    }

    #[test]
    fn returned_media_kind_matches_inline_protocol_surfaces() {
        assert_eq!(
            ReturnAttachmentKind::Image.protocol_kind(),
            MediaKind::Photo
        );
        assert_eq!(
            ReturnAttachmentKind::Video.protocol_kind(),
            MediaKind::Video
        );
        assert_eq!(
            ReturnAttachmentKind::File.protocol_kind(),
            MediaKind::Document
        );
        assert!(ReturnAttachmentKind::Image.accepts_mime_type("image/png"));
        assert!(!ReturnAttachmentKind::Image.accepts_mime_type("image/svg+xml"));
        for mime in [
            "image/heic",
            "image/heif",
            "image/tiff",
            "image/svg+xml",
            "image/gif",
            "image/webp",
        ] {
            assert!(
                ReturnAttachmentKind::Image.for_mime_type(mime) == ReturnAttachmentKind::File,
                "{mime}"
            );
        }
        assert!(
            ReturnAttachmentKind::Image.for_mime_type("image/png") == ReturnAttachmentKind::Image
        );
        assert!(
            ReturnAttachmentKind::Image.for_mime_type("application/pdf")
                == ReturnAttachmentKind::Image
        );
        assert!(ReturnAttachmentKind::Video.accepts_mime_type("video/mp4"));
        assert!(!ReturnAttachmentKind::Video.accepts_mime_type("audio/mp4"));
    }

    #[test]
    fn generated_video_thumbnail_requires_a_bounded_complete_jpeg() {
        assert!(valid_video_thumbnail_bytes(b"\xff\xd8\xffjpeg\xff\xd9"));
        assert!(!valid_video_thumbnail_bytes(b"\xff\xd8\xfftruncated"));
        assert!(!valid_video_thumbnail_bytes(b"not-a-jpeg"));
        assert!(!valid_video_thumbnail_bytes(&vec![
            0;
            MAX_VIDEO_THUMBNAIL_BYTES
                + 1
        ]));
    }

    #[test]
    fn single_content_addressed_inbound_attachment_recovers_original_name() {
        let cache = tempfile::tempdir().expect("cache");
        let bytes = b"<svg/>";
        let digest = hex_digest(bytes);
        let cached = cache.path().join(format!("{digest}.svg"));
        fs::write(&cached, bytes).expect("cached attachment");
        let canonical = fs::canonicalize(&cached).expect("canonical cached attachment");
        let attachments = vec![inline_agent_bridge::InputAttachment {
            kind: inline_agent_bridge::InputAttachmentKind::File,
            uri: "https://cdn.inline.chat/file".to_string(),
            local_uri: None,
            mime_type: Some("image/svg+xml".to_string()),
            file_name: Some("original-logo.svg".to_string()),
            size_bytes: Some(bytes.len() as u64),
            width: None,
            height: None,
            duration_ms: None,
        }];

        assert_eq!(
            unique_cached_attachment_file_name(&attachments, &canonical, bytes, cache.path())
                .as_deref(),
            Some("original-logo.svg")
        );
    }

    #[test]
    fn host_tool_results_fail_closed_before_provider_or_cache_limits() {
        let allowed = "x".repeat(MAX_HOST_TOOL_RESULT_BYTES);
        assert_eq!(
            bounded_tool_result(HostToolResult::success(&allowed)).content,
            allowed
        );

        let rejected = bounded_tool_result(HostToolResult::success(
            "x".repeat(MAX_HOST_TOOL_RESULT_BYTES + 1),
        ));
        assert!(!rejected.success);
        assert_eq!(
            rejected.content,
            "Inline tool result is too large; narrow the request."
        );
    }
}

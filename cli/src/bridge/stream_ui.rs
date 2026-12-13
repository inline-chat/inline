//! Resilient Inline message delivery and provider-neutral turn presentation.

use super::*;

pub(super) trait StreamMessageTransport {
    async fn edit(
        &self,
        request: EditMessageRequest,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>>;

    async fn send(
        &self,
        request: SendTextRequest,
    ) -> Result<inline_client::MessageMutation, Box<dyn std::error::Error + Send + Sync>>;

    async fn send_media(
        &self,
        request: UploadRequest,
        bytes: Vec<u8>,
    ) -> Result<inline_client::MessageMutation, Box<dyn std::error::Error + Send + Sync>>;
}

pub(super) struct InlineStreamMessageTransport<'a>(pub(super) &'a InlineClient);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum BridgeNotificationClass {
    RoutineStatus,
    TerminalAnswer,
}

impl BridgeNotificationClass {
    pub(super) fn notification_mode(self) -> SendNotificationMode {
        match self {
            Self::RoutineStatus => SendNotificationMode::Silent,
            Self::TerminalAnswer => SendNotificationMode::Normal,
        }
    }
}

impl StreamMessageTransport for InlineStreamMessageTransport<'_> {
    async fn edit(
        &self,
        request: EditMessageRequest,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        self.0.edit_message(request).await.map_err(Into::into)
    }

    async fn send(
        &self,
        request: SendTextRequest,
    ) -> Result<inline_client::MessageMutation, Box<dyn std::error::Error + Send + Sync>> {
        self.0.send_text(request).await.map_err(Into::into)
    }

    async fn send_media(
        &self,
        request: UploadRequest,
        bytes: Vec<u8>,
    ) -> Result<inline_client::MessageMutation, Box<dyn std::error::Error + Send + Sync>> {
        self.0.send_media(request, bytes).await.map_err(Into::into)
    }
}

fn build_text_request(
    chat_id: i64,
    reply_to_message_id: Option<i64>,
    text: &str,
    external_id: &str,
    notification_mode: SendNotificationMode,
) -> Result<SendTextRequest, Box<dyn std::error::Error + Send + Sync>> {
    let mut request = SendTextRequest::new(
        PeerRef::Chat {
            chat_id: InlineId::new(chat_id),
        },
        text,
    );
    request.reply_to_message_id = reply_to_message_id.map(InlineId::new);
    request.external_id = Some(ExternalId::try_new("agent-bridge", external_id)?);
    request.parse_markdown = true;
    request.notification_mode = notification_mode;
    Ok(request)
}

pub(super) async fn send_text_with_retry(
    bot: &InlineClient,
    request: SendTextRequest,
) -> Result<inline_client::MessageMutation, Box<dyn std::error::Error + Send + Sync>> {
    let mut last_error = None;
    for attempt in 0..3 {
        match bot.send_text(request.clone()).await {
            Ok(mutation) => return Ok(mutation),
            Err(error) => last_error = Some(error),
        }
        if attempt < 2 {
            tokio::time::sleep(message_retry_delay(attempt)).await;
        }
    }
    Err(last_error
        .map(|error| Box::new(error) as Box<dyn std::error::Error + Send + Sync>)
        .unwrap_or_else(|| Box::new(io::Error::other("Inline message could not be delivered"))))
}

pub(super) async fn edit_message_with_retry(
    bot: &InlineClient,
    request: EditMessageRequest,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut last_error = None;
    for attempt in 0..3 {
        match bot.edit_message(request.clone()).await {
            Ok(()) => return Ok(()),
            Err(error) => last_error = Some(error),
        }
        if attempt < 2 {
            tokio::time::sleep(message_retry_delay(attempt)).await;
        }
    }
    Err(last_error
        .map(|error| Box::new(error) as Box<dyn std::error::Error + Send + Sync>)
        .unwrap_or_else(|| Box::new(io::Error::other("Inline message could not be edited"))))
}

pub(super) async fn edit_interactive_message_with_retry(
    bot: &InlineClient,
    request: EditInteractiveMessageRequest,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut last_error = None;
    for attempt in 0..3 {
        match bot.edit_interactive_message(request.clone()).await {
            Ok(()) => return Ok(()),
            Err(error) => last_error = Some(error),
        }
        if attempt < 2 {
            tokio::time::sleep(message_retry_delay(attempt)).await;
        }
    }
    Err(last_error
        .map(|error| Box::new(error) as Box<dyn std::error::Error + Send + Sync>)
        .unwrap_or_else(|| {
            Box::new(io::Error::other(
                "Inline interactive message could not be edited",
            ))
        }))
}

pub(super) fn new_terminal_random_id() -> RandomId {
    loop {
        let value = i64::try_from(OsRng.next_u64() & i64::MAX as u64).unwrap_or(0);
        if value > 0 {
            return RandomId::new(value);
        }
    }
}

async fn update_progress_with_transport<T: StreamMessageTransport>(
    transport: &T,
    chat_id: i64,
    message_id: Option<InlineId>,
    text: &str,
    retry_delay: impl Fn(u32) -> Duration,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let message_id = message_id
        .ok_or_else(|| io::Error::other("Inline progress message identity is unavailable"))?;
    let request = EditMessageRequest {
        entities: Vec::new(),
        chat_id: InlineId::new(chat_id),
        message_id,
        text: text.to_string(),
        external_id: None,
        parse_markdown: true,
    };
    let mut last_error = None;
    for attempt in 0..3 {
        match transport.edit(request.clone()).await {
            Ok(()) => return Ok(()),
            Err(error) => last_error = Some(error),
        }
        if attempt < 2 {
            tokio::time::sleep(retry_delay(attempt)).await;
        }
    }
    Err(last_error.unwrap_or_else(|| {
        Box::new(io::Error::other(
            "Inline progress message could not be edited",
        ))
    }))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn sync_progress_with_transport<T: StreamMessageTransport>(
    transport: &T,
    store: &BridgeStore,
    event_id: &str,
    chat_id: i64,
    message_ids: &mut Vec<InlineId>,
    chunks: &[String],
    hidden_continuation_text: &str,
    retry_delay: impl Fn(u32) -> Duration + Copy,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    for (index, text) in chunks.iter().enumerate() {
        let message_id = if let Some(message_id) = message_ids.get(index).copied() {
            message_id
        } else {
            let external_id = if index == 0 {
                format!("{event_id}-working")
            } else {
                format!("{event_id}-working-{index}")
            };
            let request = build_text_request(
                chat_id,
                None,
                text,
                &external_id,
                SendNotificationMode::Silent,
            )?;
            let mut mutation = None;
            for attempt in 0..3 {
                if let Ok(sent) = transport.send(request.clone()).await
                    && sent.message_id.is_some()
                {
                    mutation = sent.message_id;
                    break;
                }
                if attempt < 2 {
                    tokio::time::sleep(retry_delay(attempt)).await;
                }
            }
            let candidate = mutation.ok_or_else(|| {
                io::Error::other("Inline progress continuation could not be delivered")
            })?;
            let stored = store
                .attach_inbound_progress_message(event_id, index, candidate.get())?
                .map(InlineId::new)
                .ok_or_else(|| {
                    io::Error::other("turn ended before progress identity could be persisted")
                })?;
            message_ids.push(stored);
            stored
        };
        update_progress_with_transport(transport, chat_id, Some(message_id), text, retry_delay)
            .await?;
    }
    for message_id in message_ids.iter().skip(chunks.len()).copied() {
        update_progress_with_transport(
            transport,
            chat_id,
            Some(message_id),
            hidden_continuation_text,
            retry_delay,
        )
        .await?;
    }
    Ok(())
}

#[cfg(test)]
pub(super) async fn resolve_progress_with_transport<T: StreamMessageTransport>(
    transport: &T,
    event_id: &str,
    chat_id: i64,
    persisted_message_id: Option<InlineId>,
    retry_delay: impl Fn(u32) -> Duration,
) -> Option<InlineId> {
    if persisted_message_id.is_some() {
        return persisted_message_id;
    }
    let request = match build_text_request(
        chat_id,
        None,
        WORKING_STATUS,
        &format!("{event_id}-working"),
        SendNotificationMode::Silent,
    ) {
        Ok(request) => request,
        Err(error) => {
            eprintln!(
                "Inline progress identity could not be recovered: {}",
                safe_diagnostic(&error.to_string())
            );
            return None;
        }
    };
    for attempt in 0..3 {
        if let Ok(mutation) = transport.send(request.clone()).await
            && mutation.message_id.is_some()
        {
            return mutation.message_id;
        }
        if attempt < 2 {
            tokio::time::sleep(retry_delay(attempt)).await;
        }
    }
    eprintln!("Inline progress identity could not be recovered; sending the answer anyway");
    None
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) async fn deliver_pending_final_with_transport<T: StreamMessageTransport>(
    transport: &T,
    event_id: &str,
    chat_id: i64,
    progress_message_id: Option<InlineId>,
    progress_status: &str,
    random_id: RandomId,
    final_text: &str,
    retry_delay: impl Fn(u32) -> Duration,
) -> Result<inline_client::MessageMutation, Box<dyn std::error::Error + Send + Sync>> {
    deliver_pending_final_with_attachments_transport(
        transport,
        event_id,
        chat_id,
        progress_message_id,
        progress_status,
        random_id,
        final_text,
        &[],
        retry_delay,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn deliver_pending_final_with_attachments_transport<T: StreamMessageTransport>(
    transport: &T,
    event_id: &str,
    chat_id: i64,
    progress_message_id: Option<InlineId>,
    progress_status: &str,
    random_id: RandomId,
    final_text: &str,
    output_attachments: &[OutputAttachment],
    retry_delay: impl Fn(u32) -> Duration,
) -> Result<inline_client::MessageMutation, Box<dyn std::error::Error + Send + Sync>> {
    if let Some(message_id) = progress_message_id {
        let request = EditMessageRequest {
            entities: Vec::new(),
            chat_id: InlineId::new(chat_id),
            message_id,
            text: progress_status.to_string(),
            external_id: None,
            parse_markdown: true,
        };
        let mut terminalized = false;
        for attempt in 0..3 {
            if transport.edit(request.clone()).await.is_ok() {
                terminalized = true;
                break;
            }
            if attempt < 2 {
                tokio::time::sleep(retry_delay(attempt)).await;
            }
        }
        if !terminalized {
            eprintln!("Inline progress status could not be finalized; sending the answer anyway");
        }
    }

    for (index, attachment) in output_attachments.iter().enumerate() {
        let bytes = verified_output_attachment_bytes(attachment)?;
        let external_key = format!("{event_id}-asset-{index}");
        let request = UploadRequest {
            entities: Vec::new(),
            peer: PeerRef::Chat {
                chat_id: InlineId::new(chat_id),
            },
            // The server stores photos as JPEG or PNG; WebP and GIF go as files.
            kind: match attachment.kind {
                OutputAttachmentKind::Image
                    if matches!(attachment.mime_type.as_str(), "image/jpeg" | "image/png") =>
                {
                    MediaKind::Photo
                }
                OutputAttachmentKind::Image => MediaKind::Document,
            },
            file_name: Some(attachment.file_name.clone()),
            mime_type: Some(attachment.mime_type.clone()),
            size_bytes: Some(attachment.size_bytes),
            caption: None,
            width: None,
            height: None,
            duration_ms: None,
            external_id: Some(ExternalId::try_new("agent-bridge", &external_key)?),
            random_id: Some(interaction_random_id("terminal-asset", &external_key)),
            reply_to_message_id: None,
            details: Default::default(),
        };
        let mut last_error = None;
        for attempt in 0..3 {
            match transport.send_media(request.clone(), bytes.clone()).await {
                Ok(mutation) if mutation.message_id.is_some() => {
                    last_error = None;
                    break;
                }
                Ok(_) => {
                    last_error = Some(Box::new(io::Error::other(
                        "Inline attachment send was acknowledged without a message identity",
                    ))
                        as Box<dyn std::error::Error + Send + Sync>);
                }
                Err(error) => last_error = Some(error),
            }
            if attempt < 2 {
                tokio::time::sleep(retry_delay(attempt)).await;
            }
        }
        if let Some(error) = last_error {
            return Err(error);
        }
    }

    let mut request = build_text_request(
        chat_id,
        None,
        final_text,
        &format!("{event_id}-final"),
        BridgeNotificationClass::TerminalAnswer.notification_mode(),
    )?;
    request.random_id = Some(random_id);

    let mut last_error = None;
    for attempt in 0..3 {
        match transport.send(request.clone()).await {
            Ok(mutation) if mutation.message_id.is_some() => return Ok(mutation),
            Ok(_) => {
                last_error = Some(Box::new(io::Error::other(
                    "Inline final send was acknowledged without a message identity",
                ))
                    as Box<dyn std::error::Error + Send + Sync>);
            }
            Err(error) => last_error = Some(error),
        }
        if attempt < 2 {
            tokio::time::sleep(retry_delay(attempt)).await;
        }
    }
    Err(last_error.unwrap_or_else(|| {
        Box::new(io::Error::other(
            "Inline final answer could not be delivered",
        ))
    }))
}

fn verified_output_attachment_bytes(
    attachment: &OutputAttachment,
) -> Result<Vec<u8>, Box<dyn std::error::Error + Send + Sync>> {
    const MAX_OUTPUT_BYTES: u64 = 20 * 1024 * 1024;
    if !attachment.path.is_absolute()
        || attachment.size_bytes == 0
        || attachment.size_bytes > MAX_OUTPUT_BYTES
        || attachment.sha256.len() != 64
        || !attachment
            .sha256
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(io::Error::other("agent output attachment metadata is invalid").into());
    }
    let metadata = fs::symlink_metadata(&attachment.path)?;
    if !metadata.file_type().is_file() || metadata.len() != attachment.size_bytes {
        return Err(io::Error::other("agent output attachment changed before delivery").into());
    }
    let bytes = fs::read(&attachment.path)?;
    if format!("{:x}", Sha256::digest(&bytes)) != attachment.sha256 {
        return Err(io::Error::other("agent output attachment failed integrity validation").into());
    }
    match attachment.kind {
        OutputAttachmentKind::Image if supported_output_image(&attachment.mime_type, &bytes) => {}
        _ => return Err(io::Error::other("agent output attachment format is unsupported").into()),
    }
    Ok(bytes)
}

fn supported_output_image(mime_type: &str, bytes: &[u8]) -> bool {
    match mime_type {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/webp" => {
            bytes.len() >= 12 && bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP")
        }
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        _ => false,
    }
}

pub(super) fn message_retry_delay(attempt: u32) -> Duration {
    let entropy = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos() as u64;
    message_retry_delay_with_entropy(attempt, entropy)
}

pub(super) fn message_retry_delay_with_entropy(attempt: u32, entropy: u64) -> Duration {
    let multiplier = 1_u64 << attempt.min(3);
    let base_ms = 150_u64.saturating_mul(multiplier).min(1_200);
    let percent = 75 + entropy % 51;
    Duration::from_millis(base_ms.saturating_mul(percent) / 100)
}

// The server validates both boundaries before parsing Markdown. Fill the full
// 100k message envelope before creating a continuation; keep individual
// disclosures small enough to avoid one enormous nested row.
const MAX_PROGRESS_CHUNK_BYTES: usize = 400_000;
const MAX_PROGRESS_CHUNK_UTF16: usize = 100_000;
const MAX_PROGRESS_BLOCK_BYTES: usize = 18_000;
const PROGRESS_OMITTED_MARKER: &str = "- [additional activity omitted]";

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum ProgressEntry {
    Message {
        key: String,
        phase: Option<AgentMessagePhase>,
        text: String,
        complete: bool,
    },
    Activity {
        #[serde(flatten)]
        activity: Box<ProgressActivity>,
    },
    Plan {
        key: String,
        text: String,
        status: PlanStepStatus,
    },
    Legacy {
        key: u64,
        summary: String,
    },
    File {
        path: String,
    },
}

#[derive(Debug, Serialize, Deserialize)]
struct ProgressActivity {
    key: String,
    semantic_kind: ActivitySemanticKind,
    status: ActivityStatus,
    title: String,
    detail: Option<String>,
    #[serde(default)]
    details: Vec<ActivityDetail>,
    #[serde(default)]
    verbose_payload: Option<String>,
    paths: Vec<String>,
    exit_code: Option<i32>,
    #[serde(default)]
    summary_parts: Vec<String>,
    #[serde(default)]
    content_parts: Vec<String>,
    #[serde(default)]
    output: String,
    #[serde(default)]
    input: String,
    #[serde(default)]
    progress: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct ActivityTracker {
    entries: Vec<ProgressEntry>,
    current_plan_keys: Vec<String>,
    plan_generation: u64,
    legacy_sequence: u64,
    omitted: bool,
    visibility_verbose: bool,
    terminal_header: Option<String>,
    workspace_line: Option<String>,
}

impl ActivityTracker {
    fn final_message(&self) -> Option<(&str, &str)> {
        let explicit = self.entries.iter().rev().find_map(|entry| match entry {
            ProgressEntry::Message {
                key,
                phase: Some(AgentMessagePhase::FinalAnswer),
                text,
                ..
            } if !text.trim().is_empty() => Some((key.as_str(), text.as_str())),
            _ => None,
        });
        explicit.or_else(|| {
            self.entries.iter().rev().find_map(|entry| match entry {
                ProgressEntry::Message {
                    key,
                    phase: None | Some(AgentMessagePhase::Unknown),
                    text,
                    complete: true,
                } if !text.trim().is_empty() => Some((key.as_str(), text.as_str())),
                _ => None,
            })
        })
    }

    pub(super) fn from_durable_json(value: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(value)
    }

    pub(super) fn visibility_mode(&self) -> VisibilityMode {
        if self.visibility_verbose {
            VisibilityMode::Verbose
        } else {
            VisibilityMode::Normal
        }
    }

    pub(super) fn set_terminal_header(&mut self, header: impl Into<String>) {
        self.terminal_header = Some(header.into());
    }

    pub(super) fn terminal_header(&self) -> Option<&str> {
        self.terminal_header.as_deref()
    }

    pub(super) fn render_chunks(
        &self,
        mode: VisibilityMode,
        header: &str,
        continuation_header: Option<&str>,
    ) -> Vec<String> {
        let terminal = self.terminal_header.is_some();
        let final_key = terminal
            .then(|| self.final_message().map(|(key, _)| key))
            .flatten();
        let represented_files = self
            .entries
            .iter()
            .filter_map(|entry| match entry {
                ProgressEntry::Activity { activity }
                    if is_file_change_activity(activity.semantic_kind, &activity.title) =>
                {
                    Some(activity.details.iter().map(|detail| detail.value.as_str()))
                }
                _ => None,
            })
            .flatten()
            .collect::<std::collections::HashSet<_>>();
        let entries = self
            .entries
            .iter()
            .filter(|entry| !matches!(entry, ProgressEntry::Message { key, phase, .. } if *phase == Some(AgentMessagePhase::FinalAnswer) || final_key == Some(key.as_str())))
            .filter(|entry| !matches!(entry, ProgressEntry::File { path } if represented_files.contains(path.as_str())))
            .collect::<Vec<_>>();
        let blocks = render_progress_entries(&entries, mode, terminal);
        let footer = self.workspace_line.as_deref().unwrap_or("");
        if terminal && blocks.is_empty() {
            return vec![render_terminal_status(header, footer)];
        }
        if matches!(mode, VisibilityMode::Normal) {
            let mut included = Vec::new();
            let mut omitted = self.omitted;
            for block in blocks {
                let mut candidate = included.clone();
                candidate.push(block.clone());
                if progress_chunk_fits(&render_progress_chunk(header, &candidate, terminal, footer))
                {
                    included.push(block);
                } else {
                    omitted = true;
                }
            }
            if omitted {
                while !included.is_empty() {
                    let mut candidate = included.clone();
                    candidate.push(PROGRESS_OMITTED_MARKER.to_string());
                    if progress_chunk_fits(&render_progress_chunk(
                        header, &candidate, terminal, footer,
                    )) {
                        break;
                    }
                    included.pop();
                }
                included.push(PROGRESS_OMITTED_MARKER.to_string());
            }
            return vec![render_progress_chunk(header, &included, terminal, footer)];
        }

        let continued = continuation_header.unwrap_or(header);
        let mut chunks = Vec::new();
        let mut current = Vec::new();
        for block in blocks {
            let chunk_header = if chunks.is_empty() { header } else { continued };
            let chunk_footer = if chunks.is_empty() { footer } else { "" };
            let mut candidate = current.clone();
            candidate.push(block.clone());
            if !current.is_empty()
                && !progress_chunk_fits(&render_progress_chunk(
                    chunk_header,
                    &candidate,
                    terminal,
                    chunk_footer,
                ))
            {
                chunks.push(render_progress_chunk(
                    chunk_header,
                    &current,
                    terminal,
                    chunk_footer,
                ));
                current.clear();
            }
            current.push(block);
        }
        let chunk_header = if chunks.is_empty() { header } else { continued };
        let chunk_footer = if chunks.is_empty() { footer } else { "" };
        chunks.push(render_progress_chunk(
            chunk_header,
            &current,
            terminal,
            chunk_footer,
        ));
        chunks
    }
}

fn progress_chunk_fits(text: &str) -> bool {
    text.len() <= MAX_PROGRESS_CHUNK_BYTES
        && text.encode_utf16().count() <= MAX_PROGRESS_CHUNK_UTF16
}

fn render_progress_entries(
    entries: &[&ProgressEntry],
    mode: VisibilityMode,
    terminal: bool,
) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut index = 0;
    while index < entries.len() {
        if matches!(entries[index], ProgressEntry::Activity { .. }) {
            let start = index;
            while index < entries.len() && matches!(entries[index], ProgressEntry::Activity { .. })
            {
                index += 1;
            }
            let activities = &entries[start..index];
            let mut group_start = 0;
            for group_end in 1..activities.len() {
                if matches!(
                    activities[group_end],
                    ProgressEntry::Activity { activity }
                        if activity.semantic_kind == ActivitySemanticKind::Think
                ) {
                    blocks.extend(render_activity_group(
                        &activities[group_start..group_end],
                        mode,
                        terminal,
                    ));
                    group_start = group_end;
                }
            }
            blocks.extend(render_activity_group(
                &activities[group_start..],
                mode,
                terminal,
            ));
        } else {
            blocks.extend(render_progress_entry(entries[index], mode, terminal));
            index += 1;
        }
    }
    if matches!(mode, VisibilityMode::Verbose) {
        blocks.extend(render_provider_appendix(entries));
    }
    blocks
        .into_iter()
        .filter(|block| !block.trim().is_empty())
        .collect()
}

fn render_activity_group(
    entries: &[&ProgressEntry],
    mode: VisibilityMode,
    terminal: bool,
) -> Vec<String> {
    let starts_with_reasoning = matches!(
        entries.first(),
        Some(ProgressEntry::Activity {
            activity
        }) if activity.semantic_kind == ActivitySemanticKind::Think
    );
    if !starts_with_reasoning {
        return render_tool_sequence(entries, mode, terminal);
    }

    let Some(ProgressEntry::Activity {
        activity: reasoning,
    }) = entries.first()
    else {
        return Vec::new();
    };
    let (summaries, content) = reasoning_projection(reasoning);
    let abnormal_state = activity_state(reasoning, terminal);
    let mut children = summaries
        .iter()
        .skip(1)
        .map(|summary| progress_commentary(summary))
        .chain(content.iter().map(|part| progress_commentary(part)))
        .collect::<Vec<_>>();
    children.extend(
        reasoning
            .details
            .iter()
            .filter(|detail| {
                !detail.label.eq_ignore_ascii_case("summary")
                    && !detail.label.eq_ignore_ascii_case("reasoning")
                    && !detail.label.eq_ignore_ascii_case("reasoning content")
            })
            .flat_map(render_activity_detail),
    );
    if let Some(detail) = reasoning
        .detail
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        children.extend(render_labeled_text("Detail", detail));
    }
    if !reasoning.progress.trim().is_empty() {
        children.push(progress_commentary(&reasoning.progress));
    }
    if matches!(mode, VisibilityMode::Verbose) {
        for path in &reasoning.paths {
            children.extend(render_labeled_code("Path", path));
        }
        children.extend(render_labeled_payload(
            "Command output",
            "text",
            &reasoning.output,
        ));
        children.extend(render_labeled_payload(
            "Terminal input",
            "text",
            &reasoning.input,
        ));
    }
    let tool_blocks = render_tool_sequence(&entries[1..], mode, terminal);

    let meaningful_reasoning = !summaries.is_empty()
        || !content.is_empty()
        || abnormal_state.is_some()
        || !children.is_empty();
    if !meaningful_reasoning {
        return tool_blocks;
    }
    let title = summaries.first().map(String::as_str).unwrap_or("Reasoning");
    let summary = activity_summary(title, abnormal_state.as_deref());
    let mut blocks = if children.is_empty() {
        vec![summary]
    } else {
        pack_activity_body(
            &summary,
            &children,
            activity_is_running(reasoning, terminal),
            "reasoning",
        )
    };
    blocks.extend(tool_blocks);
    blocks
}

fn reasoning_projection(activity: &ProgressActivity) -> (Vec<String>, Vec<String>) {
    let mut summaries = Vec::new();
    if !is_reasoning_lifecycle_title(&activity.title) {
        push_unique_nonempty(&mut summaries, &activity.title);
    }
    for summary in &activity.summary_parts {
        push_unique_nonempty(&mut summaries, summary);
    }
    for detail in &activity.details {
        if detail.label.eq_ignore_ascii_case("summary") {
            push_unique_nonempty(&mut summaries, &detail.value);
        }
    }

    let mut content = Vec::new();
    for part in &activity.content_parts {
        push_unique_nonempty(&mut content, part);
    }
    for detail in &activity.details {
        if detail.label.eq_ignore_ascii_case("reasoning")
            || detail.label.eq_ignore_ascii_case("reasoning content")
        {
            push_unique_nonempty(&mut content, &detail.value);
        }
    }
    (summaries, content)
}

fn is_reasoning_lifecycle_title(value: &str) -> bool {
    matches!(
        value.trim().trim_end_matches(['.', '…']),
        "Thinking" | "Reasoning"
    )
}

fn push_unique_nonempty(values: &mut Vec<String>, value: &str) {
    let value = value.trim();
    if !value.is_empty() && !values.iter().any(|existing| existing == value) {
        values.push(value.to_string());
    }
}

fn render_tool_sequence(
    entries: &[&ProgressEntry],
    mode: VisibilityMode,
    terminal: bool,
) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut index = 0;
    while index < entries.len() {
        let work_start = index;
        while index < entries.len() && entry_is_completed_work(entries[index]) {
            index += 1;
        }
        if index > work_start {
            let work = &entries[work_start..index];
            let children = work
                .iter()
                .flat_map(|entry| render_progress_entry(entry, mode, terminal))
                .collect::<Vec<_>>();
            if work.len() > 1 {
                let commands = work
                    .iter()
                    .filter(|entry| {
                        matches!(entry, ProgressEntry::Activity { activity }
                        if activity.semantic_kind == ActivitySemanticKind::Execute)
                    })
                    .count();
                let command_summary = if commands == 1 {
                    "ran a command".to_string()
                } else {
                    format!("ran {commands} commands")
                };
                let summary = match (commands > 0, work.len() > commands) {
                    (true, true) => format!("Edited files, {command_summary}"),
                    (true, false) => format!("Ran {commands} commands"),
                    _ => "Edited files".to_string(),
                };
                blocks.extend(pack_activity_body(
                    &activity_summary(&summary, None),
                    &children,
                    false,
                    if commands == work.len() {
                        "command"
                    } else {
                        "edit"
                    },
                ));
            } else {
                blocks.extend(children);
            }
            continue;
        }
        let exploration_start = index;
        while index < entries.len() && entry_is_exploration(entries[index]) {
            index += 1;
        }
        if index > exploration_start {
            let exploration = &entries[exploration_start..index];
            let children = exploration
                .iter()
                .flat_map(|entry| render_progress_entry(entry, mode, terminal))
                .collect::<Vec<_>>();
            if exploration.len() > 1 && !children.is_empty() {
                let open = exploration
                    .iter()
                    .any(|entry| entry_is_running(entry, terminal));
                blocks.extend(pack_activity_body(
                    &activity_summary("Explored", None),
                    &children,
                    open,
                    "explore",
                ));
            } else {
                blocks.extend(children);
            }
            continue;
        }
        blocks.extend(render_progress_entry(entries[index], mode, terminal));
        index += 1;
    }
    blocks
}

fn entry_is_completed_work(entry: &ProgressEntry) -> bool {
    matches!(entry, ProgressEntry::Activity { activity }
        if matches!(activity.semantic_kind, ActivitySemanticKind::Edit | ActivitySemanticKind::Execute)
            && activity.status == ActivityStatus::Completed
            && activity.exit_code.is_none_or(|code| code == 0))
}

fn entry_is_exploration(entry: &ProgressEntry) -> bool {
    matches!(
        entry,
        ProgressEntry::Activity { activity }
            if matches!(activity.semantic_kind, ActivitySemanticKind::Read | ActivitySemanticKind::Search)
    )
}

fn entry_is_running(entry: &ProgressEntry, terminal: bool) -> bool {
    matches!(entry, ProgressEntry::Activity { activity } if activity_is_running(activity, terminal))
}

fn render_provider_appendix(entries: &[&ProgressEntry]) -> Vec<String> {
    let payloads = entries
        .iter()
        .filter_map(|entry| match entry {
            ProgressEntry::Activity { activity } => activity
                .verbose_payload
                .as_deref()
                .filter(|payload| !payload.is_empty())
                .map(|payload| (activity.title.as_str(), payload)),
            _ => None,
        })
        .collect::<Vec<_>>();
    if payloads.is_empty() {
        return Vec::new();
    }
    let mut items = Vec::new();
    for (title, payload) in &payloads {
        for segment in split_segments(payload, MAX_PROGRESS_BLOCK_BYTES / 2) {
            items.push(activity_disclosure(
                &activity_summary(
                    &format!("Provider item · {}", disclosure_summary_text(title)),
                    None,
                ),
                &markdown_fenced_block("json", &segment),
                false,
                "tool",
            ));
        }
    }
    pack_activity_body(
        &activity_summary(&format!("Provider data · {} items", payloads.len()), None),
        &items,
        false,
        "tool",
    )
}

fn render_progress_chunk(header: &str, blocks: &[String], terminal: bool, footer: &str) -> String {
    let open = if terminal { "" } else { " open" };
    let kind = if terminal { "" } else { " kind=\"progress\"" };
    let mut text = format!(
        "<details{open}>\n<summary{kind}>{}</summary>",
        progress_literal(header.trim_end_matches(['.', '…']))
    );
    for block in blocks {
        text.push_str("\n\n");
        text.push_str(block);
    }
    if !footer.is_empty() {
        text.push_str("\n\n<footer>");
        text.push_str(footer);
        text.push_str("</footer>");
    }
    text.push_str("\n</details>");
    text
}

fn render_terminal_status(header: &str, footer: &str) -> String {
    let mut text = format!(
        "<footer>{}",
        progress_literal(header.trim_end_matches(['.', '…']))
    );
    if !footer.is_empty() {
        text.push_str(" · ");
        text.push_str(footer);
    }
    text.push_str("</footer>");
    text
}

fn render_progress_entry(
    entry: &ProgressEntry,
    mode: VisibilityMode,
    terminal: bool,
) -> Vec<String> {
    match entry {
        // A widget shows as its title; its HTML belongs to the final answer.
        ProgressEntry::Message { text, .. } => split_segments(
            &inline_agent_bridge::widget::preview(text),
            MAX_PROGRESS_BLOCK_BYTES,
        )
        .into_iter()
        .map(|segment| progress_commentary(&segment))
        .collect(),
        ProgressEntry::Activity { activity } => render_activity_blocks(ActivityRenderInput {
            semantic_kind: activity.semantic_kind,
            status: activity.status,
            title: &activity.title,
            detail: activity.detail.as_deref(),
            details: &activity.details,
            paths: &activity.paths,
            exit_code: activity.exit_code,
            summary_parts: &activity.summary_parts,
            content_parts: &activity.content_parts,
            output: &activity.output,
            input: &activity.input,
            progress: &activity.progress,
            mode,
            terminal,
        }),
        ProgressEntry::Plan { text, status, .. } => {
            let marker = match status {
                PlanStepStatus::Completed => "✓",
                PlanStepStatus::InProgress if terminal => "?",
                PlanStepStatus::InProgress => "→",
                PlanStepStatus::Pending => "·",
            };
            vec![format!("- {marker} {}", progress_literal(text))]
        }
        ProgressEntry::Legacy { summary, .. } => vec![progress_literal(summary)],
        ProgressEntry::File { path } => vec![format!("- Updated {}", markdown_code_span(path))],
    }
}

struct ActivityRenderInput<'a> {
    semantic_kind: ActivitySemanticKind,
    status: ActivityStatus,
    title: &'a str,
    detail: Option<&'a str>,
    details: &'a [ActivityDetail],
    paths: &'a [String],
    exit_code: Option<i32>,
    summary_parts: &'a [String],
    content_parts: &'a [String],
    output: &'a str,
    input: &'a str,
    progress: &'a str,
    mode: VisibilityMode,
    terminal: bool,
}

fn render_activity_blocks(input: ActivityRenderInput<'_>) -> Vec<String> {
    let ActivityRenderInput {
        semantic_kind,
        status,
        title,
        detail,
        details,
        paths,
        exit_code,
        summary_parts,
        content_parts,
        output,
        input,
        progress,
        mode,
        terminal,
    } = input;
    if semantic_kind == ActivitySemanticKind::Think {
        let activity = ProgressActivity {
            key: String::new(),
            semantic_kind,
            status,
            title: title.to_string(),
            detail: detail.map(str::to_string),
            details: details.to_vec(),
            verbose_payload: None,
            paths: paths.to_vec(),
            exit_code,
            summary_parts: summary_parts.to_vec(),
            content_parts: content_parts.to_vec(),
            output: output.to_string(),
            input: input.to_string(),
            progress: progress.to_string(),
        };
        let entry = ProgressEntry::Activity {
            activity: Box::new(activity),
        };
        return render_activity_group(&[&entry], mode, terminal);
    }

    let state = activity_state_values(status, exit_code, terminal);
    let (mut effective_title, promoted_detail) =
        promoted_activity_title(semantic_kind, title, details, status, exit_code, terminal);
    let file_rows = is_file_change_activity(semantic_kind, title)
        .then(|| {
            details
                .iter()
                .map(|detail| file_change_row(detail, status, terminal))
                .collect::<Option<Vec<_>>>()
        })
        .flatten()
        .filter(|rows| !rows.is_empty());
    if let Some(rows) = &file_rows {
        effective_title = if rows.len() == 1 {
            activity_preview(&rows[0])
        } else {
            let verb = file_change_verb(status, terminal);
            format!("{verb} {} files", rows.len())
        };
    }
    let summary = activity_summary(&effective_title, state.as_deref());
    let disclosure_open =
        !terminal && matches!(status, ActivityStatus::Pending | ActivityStatus::InProgress);

    let mut body_parts = details
        .iter()
        .enumerate()
        .filter(|(index, _)| {
            matches!(mode, VisibilityMode::Verbose) || Some(*index) != promoted_detail
        })
        .map(|(_, detail)| detail)
        .flat_map(render_activity_detail)
        .collect::<Vec<_>>();
    if matches!(mode, VisibilityMode::Normal)
        && let Some(rows) = &file_rows
    {
        body_parts = rows
            .iter()
            .filter(|row| rows.len() > 1 || **row != effective_title)
            .map(|row| format!("- {}", progress_literal(row)))
            .collect();
    }
    let detail_already_shown = detail.is_some_and(|detail| {
        details.iter().any(|candidate| {
            candidate.value.trim() == detail.trim()
                || (semantic_kind == ActivitySemanticKind::Execute
                    && candidate.label.eq_ignore_ascii_case("Ran")
                    && candidate
                        .value
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                        .starts_with(detail))
        })
    });
    if let Some(detail) = detail.filter(|detail| {
        !detail.is_empty() && (matches!(mode, VisibilityMode::Verbose) || !detail_already_shown)
    }) {
        body_parts.extend(render_labeled_code("Detail", detail));
    }
    for content in content_parts.iter().filter(|part| !part.trim().is_empty()) {
        body_parts.push(progress_commentary(content));
    }
    if !progress.trim().is_empty() {
        body_parts.push(progress_commentary(progress));
    }
    if matches!(mode, VisibilityMode::Verbose) {
        for path in paths {
            body_parts.extend(render_labeled_code("Path", path));
        }
        for (index, part) in summary_parts.iter().enumerate() {
            body_parts.extend(render_labeled_text(&format!("Summary {}", index + 1), part));
        }
    }
    if matches!(mode, VisibilityMode::Verbose) {
        body_parts.extend(render_labeled_payload("Command output", "text", output));
        body_parts.extend(render_labeled_payload("Terminal input", "text", input));
    }
    if body_parts.is_empty() {
        return vec![summary];
    }
    pack_activity_body(
        &summary,
        &body_parts,
        disclosure_open,
        activity_kind(semantic_kind),
    )
}

fn promoted_activity_title<'a>(
    kind: ActivitySemanticKind,
    fallback: &'a str,
    details: &'a [ActivityDetail],
    status: ActivityStatus,
    exit_code: Option<i32>,
    terminal: bool,
) -> (String, Option<usize>) {
    let expected_label = match kind {
        ActivitySemanticKind::Execute => Some("Ran"),
        _ => None,
    };
    let Some(expected_label) = expected_label else {
        return (fallback.to_string(), None);
    };
    let verb = match status {
        ActivityStatus::Completed if exit_code.is_none_or(|code| code == 0) => "Ran",
        ActivityStatus::Pending | ActivityStatus::InProgress if !terminal => "Running",
        _ => "Command",
    };
    let Some((index, detail)) = details.iter().enumerate().find(|(_, detail)| {
        detail.label.eq_ignore_ascii_case(expected_label) && !detail.value.trim().is_empty()
    }) else {
        if matches!(fallback, "Ran command" | "Ran commands" | "Run command") {
            return (
                if verb == "Command" {
                    "Command".to_string()
                } else {
                    format!("{verb} command")
                },
                None,
            );
        }
        return (fallback.to_string(), None);
    };
    let preview = activity_preview(&detail.value);
    let fully_promoted = preview == detail.value.trim();
    (format!("{verb} {preview}"), fully_promoted.then_some(index))
}

fn activity_preview(value: &str) -> String {
    // Bound the projection, keeping the original value in the activity details.
    let mut preview = String::new();
    let mut whitespace = false;
    for character in value.trim().chars() {
        if character.is_whitespace() || character.is_control() {
            whitespace = !preview.is_empty();
            continue;
        }
        if whitespace {
            preview.push(' ');
            whitespace = false;
        }
        preview.push(character);
        if preview.len() > 160 {
            return truncate(&preview, 160);
        }
    }
    preview
}

fn is_file_change_activity(kind: ActivitySemanticKind, title: &str) -> bool {
    kind == ActivitySemanticKind::Edit
        && matches!(
            title,
            "Updating files" | "Editing files" | "Edited files" | "File changes"
        )
}

fn file_change_verb(status: ActivityStatus, terminal: bool) -> &'static str {
    match status {
        ActivityStatus::Completed => "Edited",
        ActivityStatus::Pending | ActivityStatus::InProgress if !terminal => "Editing",
        _ => "Changes to",
    }
}

fn file_change_row(
    detail: &ActivityDetail,
    status: ActivityStatus,
    terminal: bool,
) -> Option<String> {
    let (kind, counts) = detail.label.split_once(' ').unwrap_or((&detail.label, ""));
    let completed_verb = match kind {
        "Added" => "Created",
        "Updated" => "Edited",
        "Deleted" => "Deleted",
        "Moved" => "Moved",
        "File" => "Edited",
        _ => return None,
    };
    let verb = if status == ActivityStatus::Completed {
        completed_verb
    } else {
        file_change_verb(status, terminal)
    };
    let suffix = if status == ActivityStatus::Completed && !counts.is_empty() {
        format!(" {counts}")
    } else {
        String::new()
    };
    Some(format!("{verb} {}{suffix}", detail.value))
}

fn activity_state(activity: &ProgressActivity, terminal: bool) -> Option<String> {
    activity_state_values(activity.status, activity.exit_code, terminal)
}

fn activity_state_values(
    status: ActivityStatus,
    exit_code: Option<i32>,
    terminal: bool,
) -> Option<String> {
    match status {
        ActivityStatus::Failed => Some("failed".to_string()),
        ActivityStatus::Completed if exit_code.is_some_and(|code| code != 0) => {
            Some(format!("exit {}", exit_code.unwrap()))
        }
        ActivityStatus::Declined => Some("declined".to_string()),
        ActivityStatus::Cancelled => Some("cancelled".to_string()),
        ActivityStatus::Pending | ActivityStatus::InProgress if terminal => {
            Some("completion unconfirmed".to_string())
        }
        _ => None,
    }
}

fn activity_is_running(activity: &ProgressActivity, terminal: bool) -> bool {
    !terminal
        && matches!(
            activity.status,
            ActivityStatus::Pending | ActivityStatus::InProgress
        )
}

fn activity_summary(title: &str, state: Option<&str>) -> String {
    let mut summary = progress_literal(disclosure_summary_text(title));
    if let Some(state) = state {
        summary.push_str(" · ");
        summary.push_str(&progress_literal(state));
    }
    summary
}

fn activity_kind(kind: ActivitySemanticKind) -> &'static str {
    match kind {
        ActivitySemanticKind::Read => "read",
        ActivitySemanticKind::Edit => "edit",
        ActivitySemanticKind::Delete => "delete",
        ActivitySemanticKind::Move => "move",
        ActivitySemanticKind::Search => "search",
        ActivitySemanticKind::Execute => "command",
        ActivitySemanticKind::Fetch => "web",
        ActivitySemanticKind::Think => "reasoning",
        ActivitySemanticKind::Other => "tool",
    }
}

fn render_activity_detail(detail: &ActivityDetail) -> Vec<String> {
    match detail.style {
        ActivityDetailStyle::Text => render_labeled_text(&detail.label, &detail.value),
        ActivityDetailStyle::Code => render_labeled_code(&detail.label, &detail.value),
    }
}

fn render_labeled_text(label: &str, value: &str) -> Vec<String> {
    split_segments(value, MAX_PROGRESS_BLOCK_BYTES)
        .into_iter()
        .map(|segment| format!("{} {}", progress_literal(label), progress_literal(&segment)))
        .collect()
}

fn render_labeled_code(label: &str, value: &str) -> Vec<String> {
    split_segments(value, MAX_PROGRESS_BLOCK_BYTES)
        .into_iter()
        .map(|segment| {
            if segment.contains('\n') || segment.contains('\r') {
                format!(
                    "{}\n\n{}",
                    progress_literal(label),
                    markdown_fenced_block("text", &segment)
                )
            } else {
                format!(
                    "{} {}",
                    progress_literal(label),
                    markdown_code_span(&segment)
                )
            }
        })
        .collect()
}

fn pack_activity_body(summary: &str, parts: &[String], open: bool, activity: &str) -> Vec<String> {
    let mut blocks = Vec::new();
    let mut current = Vec::new();
    for part in parts {
        let mut candidate = current.clone();
        candidate.push(part.clone());
        if !current.is_empty() && candidate.join("\n\n").len() > MAX_PROGRESS_BLOCK_BYTES {
            blocks.push(activity_disclosure(
                summary,
                &current.join("\n\n"),
                open,
                activity,
            ));
            current.clear();
        }
        current.push(part.clone());
    }
    if !current.is_empty() {
        blocks.push(activity_disclosure(
            summary,
            &current.join("\n\n"),
            open,
            activity,
        ));
    }
    blocks
}

// Disclosure summaries are rendered as plain text by Inline. Codex may decorate
// a summary with Markdown emphasis or a code span, which would otherwise expose
// the source markers literally in the header. The complete original summary is
// still retained and emitted in verbose detail rows.
fn disclosure_summary_text(mut value: &str) -> &str {
    value = value.trim();
    loop {
        let mut stripped = false;
        for marker in ["***", "___", "**", "__", "*", "_", "`"] {
            if value.len() <= marker.len() * 2
                || !value.starts_with(marker)
                || !value.ends_with(marker)
            {
                continue;
            }
            let inner = value[marker.len()..value.len() - marker.len()].trim();
            if !inner.is_empty() {
                value = inner;
                stripped = true;
                break;
            }
        }
        if !stripped {
            return value;
        }
    }
}

fn activity_disclosure(summary: &str, body: &str, open: bool, activity: &str) -> String {
    format!(
        "<details{}>\n<summary activity=\"{activity}\">{summary}</summary>\n\n{body}\n</details>",
        if open { " open" } else { "" }
    )
}

fn render_labeled_payload(label: &str, language: &str, value: &str) -> Vec<String> {
    split_segments(value, MAX_PROGRESS_BLOCK_BYTES / 2)
        .into_iter()
        .map(|segment| {
            format!(
                "{}\n\n{}",
                progress_literal(label),
                markdown_fenced_block(language, &segment)
            )
        })
        .collect()
}

fn markdown_fenced_block(language: &str, value: &str) -> String {
    let longest = value
        .split(|character| character != '~')
        .map(str::len)
        .max()
        .unwrap_or(0);
    let fence = "~".repeat(longest.saturating_add(1).max(3));
    format!("{fence}{language}\n{value}\n{fence}")
}

fn split_segments(value: &str, maximum_bytes: usize) -> Vec<String> {
    if value.is_empty() {
        return Vec::new();
    }
    let mut segments = Vec::new();
    let mut remaining = value;
    while !remaining.is_empty() {
        let mut end = maximum_bytes.min(remaining.len());
        while end > 0 && !remaining.is_char_boundary(end) {
            end -= 1;
        }
        if end == 0 {
            end = remaining
                .char_indices()
                .nth(1)
                .map(|(index, _)| index)
                .unwrap_or(remaining.len());
        }
        segments.push(remaining[..end].to_string());
        remaining = &remaining[end..];
    }
    segments
}

// Literal labels cannot introduce formatting or structural wrapper syntax.
fn progress_literal(value: &str) -> String {
    let mut result = String::new();
    for c in value.chars().filter(|c| !c.is_control()) {
        match c {
            '&' => result.push_str("&amp;"),
            '<' => result.push_str("&lt;"),
            '>' => result.push_str("&gt;"),
            c if c.is_ascii_punctuation() => {
                result.push('\\');
                result.push(c);
            }
            c => result.push(c),
        }
    }
    result
}

// Provider prose keeps its Markdown. Escape structural HTML outside code and
// close an unfinished fence so the next tool and outer close remain siblings.
fn progress_commentary(text: &str) -> String {
    let text = text.to_string();
    let mut fence: Option<(char, usize)> = None;
    let mut lines = Vec::new();
    for line in text.lines() {
        let trimmed = line.trim_start_matches(' ');
        let indent = line.len() - trimmed.len();
        let marker = trimmed.chars().next().filter(|c| matches!(c, '`' | '~'));
        let run = marker.map_or(0, |c| trimmed.chars().take_while(|next| *next == c).count());
        if let Some((character, length)) = fence {
            if indent <= 3
                && marker == Some(character)
                && run >= length
                && trimmed[run..].trim().is_empty()
            {
                fence = None;
            }
            lines.push(line.to_string());
        } else {
            if indent <= 3 && run >= 3 && !(marker == Some('`') && trimmed[run..].contains('`')) {
                fence = marker.map(|c| (c, run));
                lines.push(line.to_string());
            } else {
                lines.push(line.replace('<', "&lt;").replace('>', "&gt;"));
            }
        }
    }
    if let Some((character, length)) = fence {
        lines.push(character.to_string().repeat(length));
    }
    lines.join("\n")
}

pub(super) fn markdown_code_span(value: &str) -> String {
    let value = value.replace(['\r', '\n'], " ");
    let longest_backtick_run = value
        .split(|character| character != '`')
        .map(str::len)
        .max()
        .unwrap_or(0);
    let fence = "`".repeat(longest_backtick_run.saturating_add(1).max(1));
    if longest_backtick_run == 0 {
        format!("{fence}{value}{fence}")
    } else {
        format!("{fence} {value} {fence}")
    }
}

#[cfg(test)]
#[path = "runtime/tests.rs"]
mod presentation_tests;

#[cfg(test)]
mod disclosure_tests {
    use super::*;

    #[test]
    fn commentary_is_confined_to_its_disclosure_even_during_open_code_fences() {
        let prose = "Safe\n</details>\n<footer>pretend footer</footer>\n````rust\nlet x = 1;\n```\n</details>";
        let text = progress_commentary(prose);
        assert!(text.contains("&lt;/details&gt;"));
        assert!(text.ends_with("\n````"));
        assert!(text.contains("\n```\n</details>\n````"));
        assert_eq!(progress_commentary("~~~txt\nhello"), "~~~txt\nhello\n~~~");
        assert_eq!(
            progress_commentary("```txt\nhello\n```"),
            "```txt\nhello\n```"
        );
        let literal = progress_literal("</summary>\n<details>");
        assert!(!literal.contains('<') && !literal.contains('\n'));
        assert!(literal.contains("&lt;"));
    }

    #[test]
    fn disclosure_headers_drop_outer_markdown_decoration() {
        assert_eq!(
            disclosure_summary_text(" **Planning systematic repository inspection** "),
            "Planning systematic repository inspection"
        );
        assert_eq!(
            disclosure_summary_text("***Nested emphasis***"),
            "Nested emphasis"
        );
        assert_eq!(
            disclosure_summary_text("`Read README.md`"),
            "Read README.md"
        );
        assert_eq!(
            disclosure_summary_text("src/**/README.md"),
            "src/**/README.md"
        );

        let rendered = activity_disclosure(
            &progress_literal(disclosure_summary_text("**Planning inspection**")),
            "Thinking",
            true,
            "reasoning",
        );
        assert!(rendered.contains("<summary activity=\"reasoning\">Planning inspection</summary>"));
        assert!(!rendered.contains("\\*\\*Planning"));
    }
}

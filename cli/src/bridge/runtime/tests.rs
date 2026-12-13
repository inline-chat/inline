use super::*;

use std::sync::{
    Mutex,
    atomic::{AtomicUsize, Ordering},
};

use inline_client::{MessageMutation, RandomId, TransactionId, TransactionIdentity};

fn voice_message(
    caption: Option<&str>,
    edit_timestamp: Option<i64>,
) -> inline_client::MessageRecord {
    inline_client::MessageRecord {
        chat_id: InlineId::new(42),
        message_id: InlineId::new(9),
        sender_id: InlineId::new(7),
        timestamp: 1,
        is_outgoing: false,
        content: MessageContent::Media {
            kind: inline_client::MediaKind::Voice,
            file_id: "voice-1".to_string(),
            url: Some("https://cdn.inline.chat/voice.ogg".to_string()),
            mime_type: Some("audio/ogg".to_string()),
            file_name: None,
            caption: caption.map(str::to_string),
            size_bytes: Some(42),
            width: None,
            height: None,
            duration_ms: Some(1_000),
        },
        reply_to_message_id: None,
        metadata: inline_client::MessageMetadata {
            edit_timestamp,
            ..inline_client::MessageMetadata::default()
        },
        transaction: None,
    }
}

#[test]
fn mentioned_agent_requires_the_backing_bot_pair() {
    let mut message = voice_message(Some("@Data inspect this"), None);
    message.metadata.entities = vec![inline_client::MessageEntityRecord {
        kind: "TYPE_MENTION".to_string(),
        offset: 0,
        length: 5,
        user_id: Some(InlineId::new(20)),
        agent_id: Some(InlineId::new(73)),
        group_id: None,
        chat_id: None,
        value: None,
    }];

    assert_eq!(mentioned_agent_id(&message, 20), Some(73));
    assert_eq!(mentioned_agent_id(&message, 21), None);
}

#[test]
fn agent_specialization_uses_name_only_fallback_and_optional_harness_fields() {
    let name_only = proto::BotAgent {
        name: "Data Analyst".to_string(),
        ..proto::BotAgent::default()
    };
    let fallback = agent_specialization_instruction(&name_only, "Inspect this");
    assert!(fallback.contains(
        "You are a specialized agent named \"Data Analyst\". Proceed with the user's request."
    ));
    assert!(fallback.ends_with("Current task:\nInspect this"));

    let configured = proto::BotAgent {
        name: "Researcher".to_string(),
        skill_key: Some("research".to_string()),
        instructions: Some("Use primary sources.".to_string()),
        ..proto::BotAgent::default()
    };
    let projected = agent_specialization_instruction(&configured, "Find evidence");
    assert!(projected.contains("Use primary sources."));
    assert!(projected.contains("Configured skill key: research."));
    assert!(!projected.contains("specialized agent named"));

    let skill_only = proto::BotAgent {
        name: "Analyst".to_string(),
        skill_key: Some("data-analysis".to_string()),
        ..proto::BotAgent::default()
    };
    let projected = agent_specialization_instruction(&skill_only, "Inspect this");
    assert!(projected.contains("Configured skill key: data-analysis."));
    assert!(!projected.contains("specialized agent named"));
}

#[test]
fn ordinary_progress_is_top_level_but_explicit_status_can_reply() {
    let progress = build_text_request(
        42,
        None,
        "Working…",
        "event-working",
        SendNotificationMode::Silent,
    )
    .expect("progress request");
    assert_eq!(progress.reply_to_message_id, None);
    assert!(progress.parse_markdown);

    let queued = build_text_request(
        42,
        Some(7),
        "Queued for next.",
        "event-queued",
        SendNotificationMode::Normal,
    )
    .expect("queued request");
    assert_eq!(queued.reply_to_message_id, Some(InlineId::new(7)));
    assert!(queued.parse_markdown);
}

#[derive(Debug)]
struct FaultingStreamTransport {
    remaining_edit_failures: AtomicUsize,
    remaining_send_failures: AtomicUsize,
    remaining_unconfirmed_sends: AtomicUsize,
    edits: AtomicUsize,
    sends: AtomicUsize,
    media_sends: AtomicUsize,
    silent_sends: AtomicUsize,
    edit_requests: Mutex<Vec<EditMessageRequest>>,
    send_requests: Mutex<Vec<SendTextRequest>>,
    silent_message_id: InlineId,
    normal_message_id: InlineId,
}

impl FaultingStreamTransport {
    fn new(edit_failures: usize, send_failures: usize, replacement_message_id: i64) -> Self {
        Self {
            remaining_edit_failures: AtomicUsize::new(edit_failures),
            remaining_send_failures: AtomicUsize::new(send_failures),
            remaining_unconfirmed_sends: AtomicUsize::new(0),
            edits: AtomicUsize::new(0),
            sends: AtomicUsize::new(0),
            media_sends: AtomicUsize::new(0),
            silent_sends: AtomicUsize::new(0),
            edit_requests: Mutex::new(Vec::new()),
            send_requests: Mutex::new(Vec::new()),
            silent_message_id: InlineId::new(replacement_message_id),
            normal_message_id: InlineId::new(replacement_message_id + 1),
        }
    }

    fn fail_once(counter: &AtomicUsize) -> bool {
        counter
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |remaining| {
                remaining.checked_sub(1)
            })
            .is_ok()
    }
}

impl StreamMessageTransport for FaultingStreamTransport {
    async fn edit(
        &self,
        request: EditMessageRequest,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        self.edits.fetch_add(1, Ordering::Relaxed);
        self.edit_requests
            .lock()
            .expect("edit requests")
            .push(request);
        if Self::fail_once(&self.remaining_edit_failures) {
            Err(io::Error::new(io::ErrorKind::ConnectionReset, "injected edit failure").into())
        } else {
            Ok(())
        }
    }

    async fn send(
        &self,
        request: SendTextRequest,
    ) -> Result<MessageMutation, Box<dyn std::error::Error + Send + Sync>> {
        self.sends.fetch_add(1, Ordering::Relaxed);
        let message_id = if request.notification_mode == SendNotificationMode::Silent {
            self.silent_sends.fetch_add(1, Ordering::Relaxed);
            self.silent_message_id
        } else {
            self.normal_message_id
        };
        self.send_requests
            .lock()
            .expect("send requests")
            .push(request.clone());
        if Self::fail_once(&self.remaining_send_failures) {
            return Err(
                io::Error::new(io::ErrorKind::ConnectionReset, "injected send failure").into(),
            );
        }
        Ok(MessageMutation {
            transaction: TransactionIdentity::new(
                TransactionId::try_new("stream-test").expect("transaction"),
                request.external_id,
                request.random_id.unwrap_or(RandomId::new(1)),
            )
            .with_final_message_id(message_id),
            message_id: (!Self::fail_once(&self.remaining_unconfirmed_sends)).then_some(message_id),
            state: None,
            failure: None,
        })
    }

    async fn send_media(
        &self,
        request: UploadRequest,
        _bytes: Vec<u8>,
    ) -> Result<MessageMutation, Box<dyn std::error::Error + Send + Sync>> {
        self.sends.fetch_add(1, Ordering::Relaxed);
        self.media_sends.fetch_add(1, Ordering::Relaxed);
        if Self::fail_once(&self.remaining_send_failures) {
            return Err(
                io::Error::new(io::ErrorKind::ConnectionReset, "injected send failure").into(),
            );
        }
        Ok(MessageMutation {
            transaction: TransactionIdentity::new(
                TransactionId::try_new("media-stream-test").expect("transaction"),
                request.external_id,
                request.random_id.unwrap_or(RandomId::new(1)),
            )
            .with_final_message_id(self.normal_message_id),
            message_id: (!Self::fail_once(&self.remaining_unconfirmed_sends))
                .then_some(self.normal_message_id),
            state: None,
            failure: None,
        })
    }
}

#[tokio::test]
async fn unconfirmed_final_sends_retry_without_claiming_delivery() {
    let transport = FaultingStreamTransport::new(0, 0, 40);
    transport
        .remaining_unconfirmed_sends
        .store(3, Ordering::Relaxed);
    let result = deliver_pending_final_with_transport(
        &transport,
        "unconfirmed-final",
        42,
        None,
        "Completed.",
        RandomId::new(77),
        "Done.",
        |_| Duration::ZERO,
    )
    .await;
    assert!(result.is_err());
    assert_eq!(transport.sends.load(Ordering::Relaxed), 3);
    let requests = transport.send_requests.lock().expect("requests");
    assert!(
        requests
            .iter()
            .all(|request| request.random_id == Some(RandomId::new(77)))
    );
}

#[tokio::test]
async fn final_delivery_uploads_a_verified_generated_image_before_text() {
    let directory = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("generated.png");
    let bytes = b"\x89PNG\r\n\x1a\nverified-output";
    fs::write(&path, bytes).expect("write output");
    let attachment = OutputAttachment {
        id: "image-1".to_string(),
        kind: OutputAttachmentKind::Image,
        path,
        mime_type: "image/png".to_string(),
        file_name: "generated-image.png".to_string(),
        size_bytes: bytes.len() as u64,
        sha256: format!("{:x}", Sha256::digest(bytes)),
    };
    let transport = FaultingStreamTransport::new(0, 0, 40);

    let mutation = deliver_pending_final_with_attachments_transport(
        &transport,
        "event-1",
        42,
        None,
        "Worked for 1s",
        RandomId::new(77),
        "Done.",
        &[attachment],
        |_| Duration::ZERO,
    )
    .await
    .expect("deliver output and text");

    assert_eq!(transport.media_sends.load(Ordering::Relaxed), 1);
    assert_eq!(transport.sends.load(Ordering::Relaxed), 2);
    assert_eq!(mutation.message_id, Some(transport.normal_message_id));
}

#[tokio::test]
async fn unconfirmed_attachment_sends_prevent_final_commit() {
    let directory = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("generated.png");
    let bytes = b"\x89PNG\r\n\x1a\nverified-output";
    fs::write(&path, bytes).expect("write output");
    let attachment = OutputAttachment {
        id: "image-1".to_string(),
        kind: OutputAttachmentKind::Image,
        path,
        mime_type: "image/png".to_string(),
        file_name: "generated-image.png".to_string(),
        size_bytes: bytes.len() as u64,
        sha256: format!("{:x}", Sha256::digest(bytes)),
    };
    let transport = FaultingStreamTransport::new(0, 0, 40);
    transport
        .remaining_unconfirmed_sends
        .store(3, Ordering::Relaxed);
    let result = deliver_pending_final_with_attachments_transport(
        &transport,
        "unconfirmed-media",
        42,
        None,
        "Completed.",
        RandomId::new(77),
        "Done.",
        &[attachment],
        |_| Duration::ZERO,
    )
    .await;
    assert!(result.is_err());
    assert_eq!(transport.media_sends.load(Ordering::Relaxed), 3);
    assert!(
        transport
            .send_requests
            .lock()
            .expect("no final text")
            .is_empty()
    );
}

#[tokio::test]
async fn final_delivery_rejects_a_generated_image_changed_after_staging() {
    let directory = tempfile::tempdir().expect("tempdir");
    let path = directory.path().join("generated.png");
    let original = b"\x89PNG\r\n\x1a\noriginal";
    fs::write(&path, original).expect("write output");
    let attachment = OutputAttachment {
        id: "image-1".to_string(),
        kind: OutputAttachmentKind::Image,
        path: path.clone(),
        mime_type: "image/png".to_string(),
        file_name: "generated-image.png".to_string(),
        size_bytes: original.len() as u64,
        sha256: format!("{:x}", Sha256::digest(original)),
    };
    fs::write(&path, b"\x89PNG\r\n\x1a\ntampered").expect("tamper output");
    let transport = FaultingStreamTransport::new(0, 0, 40);

    let error = deliver_pending_final_with_attachments_transport(
        &transport,
        "event-1",
        42,
        None,
        "Worked for 1s",
        RandomId::new(77),
        "Done.",
        &[attachment],
        |_| Duration::ZERO,
    )
    .await
    .expect_err("changed output must fail");

    assert!(error.to_string().contains("output attachment"));
    assert_eq!(transport.media_sends.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn separate_final_send_reuses_identity_after_retry_and_restart() {
    let directory = tempfile::tempdir().expect("tempdir");
    let database = directory.path().join("bridge.sqlite");
    let binding = BindingKey {
        installation_id: InstallationId::new("codex").expect("installation"),
        chat_id: 42,
        workspace_id: WorkspaceId::new("workspace").expect("workspace"),
    };
    let store = BridgeStore::open(&database).expect("store");
    store
        .accept_inbound(&InboundRecord {
            event_id: "event-1".to_string(),
            binding: binding.clone(),
            message_id: 10,
            delivery_chat_id: 42,
            sender_user_id: 1,
            direction: Direction::new(DirectionId::new("direction-1").expect("direction"), "work"),
            state: InboundState::Accepted,
            accepted_at: 1,
            started_at: None,
            lease_expires_at: None,
            attempt_count: 0,
            provider_turn_id: None,
            stream_message_id: None,
            failure: None,
        })
        .expect("accept");
    assert!(store.start_inbound("event-1", 2).expect("start"));
    assert!(
        store
            .attach_inbound_turn(
                "event-1",
                &inline_agent_bridge::TurnId::new("turn-1").expect("turn"),
                Some(55),
            )
            .expect("attach")
    );
    assert!(
        store
            .stage_inbound_final_send(
                "event-1",
                InboundState::Completed,
                "Authoritative final result.",
                None,
            )
            .expect("stage")
    );
    let terminal_random_id = store
        .ensure_inbound_final_send_random_id("event-1", 777)
        .expect("final send identity")
        .expect("staged identity");

    let first_transport = FaultingStreamTransport::new(0, 2, 99);
    let mutation = deliver_pending_final_with_transport(
        &first_transport,
        "event-1",
        binding.chat_id,
        Some(InlineId::new(55)),
        "Completed.",
        RandomId::new(terminal_random_id),
        "Authoritative final result.",
        |_| Duration::ZERO,
    )
    .await
    .expect("replacement delivery");
    assert_eq!(mutation.message_id, Some(InlineId::new(100)));
    assert_eq!(first_transport.edits.load(Ordering::Relaxed), 1);
    assert_eq!(first_transport.sends.load(Ordering::Relaxed), 3);
    {
        let edits = first_transport.edit_requests.lock().expect("edit requests");
        assert_eq!(edits[0].message_id, InlineId::new(55));
        assert_eq!(edits[0].text, "Completed.");
    }
    let first_external_id = {
        let sends = first_transport.send_requests.lock().expect("send requests");
        assert_eq!(sends.len(), 3);
        assert!(sends.iter().all(|request| {
            request.random_id == Some(RandomId::new(777))
                && request.notification_mode == SendNotificationMode::Normal
                && request.reply_to_message_id.is_none()
                && request.parse_markdown
                && request.text == "Authoritative final result."
        }));
        let first_external_id = sends[0].external_id.clone();
        assert!(
            sends
                .iter()
                .all(|request| request.external_id == first_external_id)
        );
        first_external_id
    };
    drop(store);

    let reopened = BridgeStore::open(&database).expect("reopen");
    let pending = reopened
        .pending_inbound_final_sends(&binding.installation_id)
        .expect("pending final send");
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].stream_message_id, Some(55));
    assert_eq!(pending[0].final_text, "Authoritative final result.");

    let recovered_transport = FaultingStreamTransport::new(0, 0, 99);
    let recovered = deliver_pending_final_with_transport(
        &recovered_transport,
        &pending[0].event_id,
        binding.chat_id,
        pending[0].stream_message_id.map(InlineId::new),
        "Completed.",
        RandomId::new(
            pending[0]
                .terminal_random_id
                .expect("persisted final send identity"),
        ),
        &pending[0].final_text,
        |_| Duration::ZERO,
    )
    .await
    .expect("recovery send");
    assert_eq!(recovered.message_id, Some(InlineId::new(100)));
    let recovered_sends = recovered_transport
        .send_requests
        .lock()
        .expect("recovered sends");
    assert_eq!(recovered_sends.len(), 1);
    assert_eq!(recovered_sends[0].random_id, Some(RandomId::new(777)));
    assert_eq!(recovered_sends[0].external_id, first_external_id);
    drop(recovered_sends);
    assert!(
        reopened
            .commit_inbound_final_send("event-1")
            .expect("commit")
    );
    assert_eq!(
        reopened
            .get_inbound("event-1")
            .expect("load")
            .expect("record")
            .state,
        InboundState::Completed
    );
}

#[tokio::test]
async fn terminal_progress_failure_does_not_suppress_normal_final_send() {
    let transport = FaultingStreamTransport::new(3, 0, 99);
    let mutation = deliver_pending_final_with_transport(
        &transport,
        "event-final",
        42,
        Some(InlineId::new(55)),
        "Failed.",
        RandomId::new(808),
        "The agent failed safely.",
        |_| Duration::ZERO,
    )
    .await
    .expect("final send");

    assert_eq!(transport.edits.load(Ordering::Relaxed), 3);
    assert_eq!(transport.sends.load(Ordering::Relaxed), 1);
    assert_eq!(transport.silent_sends.load(Ordering::Relaxed), 0);
    assert_eq!(mutation.message_id, Some(InlineId::new(100)));
}

#[tokio::test]
async fn progress_edit_failure_does_not_create_a_replacement_message() {
    let transport = FaultingStreamTransport::new(3, 0, 99);

    let error = update_progress_with_transport(
        &transport,
        42,
        Some(InlineId::new(55)),
        "Running checks…",
        |_| Duration::ZERO,
    )
    .await
    .expect_err("edit should fail without sending another progress message");

    assert!(error.to_string().contains("injected edit failure"));
    assert_eq!(transport.edits.load(Ordering::Relaxed), 3);
    assert_eq!(transport.sends.load(Ordering::Relaxed), 0);
    assert_eq!(transport.silent_sends.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn recovery_reconciles_progress_accepted_before_store_attachment() {
    let transport = FaultingStreamTransport::new(0, 0, 99);
    let initial = build_text_request(
        42,
        None,
        "Working in inline…",
        "event-crash-working",
        SendNotificationMode::Silent,
    )
    .expect("initial progress request");
    let accepted = transport.send(initial).await.expect("server acceptance");
    assert_eq!(accepted.message_id, Some(InlineId::new(99)));

    let recovered =
        resolve_progress_with_transport(&transport, "event-crash", 42, None, |_| Duration::ZERO)
            .await;
    assert_eq!(recovered, Some(InlineId::new(99)));

    {
        let requests = transport.send_requests.lock().expect("send requests");
        assert_eq!(requests.len(), 2);
        assert!(requests.iter().all(|request| {
            request.notification_mode == SendNotificationMode::Silent
                && request.reply_to_message_id.is_none()
                && request.external_id == requests[0].external_id
        }));
    }

    deliver_pending_final_with_transport(
        &transport,
        "event-crash",
        42,
        recovered,
        "Stopped.",
        RandomId::new(909),
        "This turn was interrupted when the bridge restarted.",
        |_| Duration::ZERO,
    )
    .await
    .expect("final delivery");
    let edits = transport.edit_requests.lock().expect("edit requests");
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0].message_id, InlineId::new(99));
    assert_eq!(edits[0].text, "Stopped.");
}

#[tokio::test]
async fn final_send_preserves_owner_dm_and_reply_thread_chat_targets() {
    for chat_id in [706, 910] {
        let transport = FaultingStreamTransport::new(0, 0, 99);
        deliver_pending_final_with_transport(
            &transport,
            &format!("event-{chat_id}"),
            chat_id,
            Some(InlineId::new(55)),
            "Completed.",
            RandomId::new(chat_id),
            "Done.",
            |_| Duration::ZERO,
        )
        .await
        .expect("final delivery");

        let sends = transport.send_requests.lock().expect("send requests");
        assert_eq!(sends.len(), 1);
        assert_eq!(
            sends[0].peer,
            PeerRef::Chat {
                chat_id: InlineId::new(chat_id)
            }
        );
    }
}

#[tokio::test]
async fn recovery_sends_pending_final_results_in_ingest_order() {
    let store = BridgeStore::open_in_memory().expect("store");
    let installation_id = InstallationId::new("codex").expect("installation");
    let workspace_id = WorkspaceId::new("workspace").expect("workspace");
    for (index, event_id, final_text) in [
        (1_i64, "event-first", "First final result."),
        (2_i64, "event-second", "Second final result."),
    ] {
        store
            .accept_inbound(&InboundRecord {
                event_id: event_id.to_string(),
                binding: BindingKey {
                    installation_id: installation_id.clone(),
                    chat_id: 42,
                    workspace_id: workspace_id.clone(),
                },
                message_id: 10 + index,
                delivery_chat_id: 42,
                sender_user_id: 1,
                direction: Direction::new(
                    DirectionId::new(format!("direction-{index}")).expect("direction"),
                    "work",
                ),
                state: InboundState::Accepted,
                accepted_at: index,
                started_at: None,
                lease_expires_at: None,
                attempt_count: 0,
                provider_turn_id: None,
                stream_message_id: None,
                failure: None,
            })
            .expect("accept");
        assert!(store.start_inbound(event_id, 10 + index).expect("start"));
        assert!(
            store
                .attach_inbound_turn(
                    event_id,
                    &inline_agent_bridge::TurnId::new(format!("turn-{index}")).expect("turn"),
                    Some(50 + index),
                )
                .expect("attach")
        );
        let agent_output_session_id = (event_id == "event-first").then_some(77);
        assert!(
            store
                .stage_inbound_final_send_with_attachments_and_link(
                    event_id,
                    InboundState::Completed,
                    final_text,
                    &[],
                    None,
                    agent_output_session_id,
                )
                .expect("stage")
        );
    }

    let transport = FaultingStreamTransport::new(0, 0, 99);
    recover_pending_final_sends_with_transport(&transport, &store, &installation_id, |_| {
        Duration::ZERO
    })
    .await
    .expect("recover pending sends");

    {
        let sends = transport.send_requests.lock().expect("send requests");
        assert_eq!(sends.len(), 2);
        assert_eq!(sends[0].text, "First final result.");
        assert_eq!(sends[1].text, "Second final result.");
        assert!(sends.iter().all(|request| {
            request.notification_mode == SendNotificationMode::Normal
                && request
                    .random_id
                    .is_some_and(|random_id| random_id.get() > 0)
        }));
    }
    assert!(
        store
            .pending_inbound_final_sends(&installation_id)
            .expect("pending")
            .is_empty()
    );
    let pending_links = store
        .pending_agent_output_links(&installation_id)
        .expect("pending output links");
    assert_eq!(pending_links.len(), 1);
    assert_eq!(pending_links[0].event_id, "event-first");
    assert_eq!(pending_links[0].agent_session_id, 77);
    assert_eq!(pending_links[0].message_id, 100);
}

#[tokio::test]
async fn recovery_progress_failure_does_not_suppress_the_staged_final() {
    let store = BridgeStore::open_in_memory().expect("store");
    let installation_id = InstallationId::new("codex").expect("installation");
    let event_id = "event-progress-failed";
    store
        .accept_inbound(&InboundRecord {
            event_id: event_id.to_string(),
            binding: BindingKey {
                installation_id: installation_id.clone(),
                chat_id: 42,
                workspace_id: WorkspaceId::new("workspace").expect("workspace"),
            },
            message_id: 10,
            delivery_chat_id: 42,
            sender_user_id: 1,
            direction: Direction::new(
                DirectionId::new("direction-progress-failed").expect("direction"),
                "work",
            ),
            state: InboundState::Accepted,
            accepted_at: 1,
            started_at: None,
            lease_expires_at: None,
            attempt_count: 0,
            provider_turn_id: None,
            stream_message_id: None,
            failure: None,
        })
        .expect("accept");
    assert!(store.start_inbound(event_id, 2).expect("start"));
    assert!(
        store
            .attach_inbound_turn(
                event_id,
                &inline_agent_bridge::TurnId::new("turn-progress-failed").expect("turn"),
                None,
            )
            .expect("attach")
    );
    assert!(
        store
            .stage_inbound_final_send(
                event_id,
                InboundState::Completed,
                "Authoritative final result.",
                None,
            )
            .expect("stage")
    );

    // The three silent progress attempts fail. The following normal final send
    // succeeds and remains authoritative.
    let transport = FaultingStreamTransport::new(0, 3, 99);
    recover_pending_final_sends_with_transport(&transport, &store, &installation_id, |_| {
        Duration::ZERO
    })
    .await
    .expect("recover final after progress failure");

    assert_eq!(transport.sends.load(Ordering::Relaxed), 4);
    assert_eq!(transport.silent_sends.load(Ordering::Relaxed), 3);
    let requests = transport.send_requests.lock().expect("send requests");
    let final_request = requests.last().expect("final request");
    assert_eq!(final_request.text, "Authoritative final result.");
    assert_eq!(
        final_request.notification_mode,
        SendNotificationMode::Normal
    );
    assert_eq!(
        store
            .get_inbound(event_id)
            .expect("load")
            .expect("record")
            .state,
        InboundState::Completed
    );
}

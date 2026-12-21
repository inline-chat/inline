//! One live Pi session: one `pi --mode rpc` process bound to one session file.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use inline_agent_bridge::harness::{
    Acceptance, Availability, AvailabilityMatrix, ClosedBy, Delivery, DeliveryKind, Event,
    EventHub, EventStream, HarnessFuture, Input, InputDisposition, InputFact, InputReceipt,
    InteractionId, InteractionResponse, LiveWork, Op, OpError, OpKind, OpOutcome, ReleaseOutcome,
    Released, RunState, RunStateTracker, SendError, Session, SessionKey, SettingsScope,
};
use inline_agent_bridge::{DriverError, InputAttachmentKind, TurnOutcome};
use inline_agent_driver_acp::{InlineToolsGrant, InlineToolsServer};
use serde_json::{Value, json};

use crate::mapper::{DIALOG_FIELD, Mapper, Sent};
use crate::rpc::{PiProcess, RpcError, command};

/// How long Pi gets to answer an ordinary command.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
/// `abort` answers once the session is idle.
const ABORT_TIMEOUT: Duration = Duration::from_secs(60);
/// Compaction calls the model.
const COMPACT_TIMEOUT: Duration = Duration::from_secs(600);
/// Time Pi gets to finish after stdin closes.
const CLOSE_GRACE: Duration = Duration::from_secs(10);
/// Largest image sent inline.
const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;

/// What the bridge can do with a Pi session.
pub fn pi_availability() -> AvailabilityMatrix {
    let none = |reason: &str| Availability::unavailable(reason);
    AvailabilityMatrix::default()
        .with_delivery(DeliveryKind::Turn, Availability::Supported)
        // Pi delivers a steer after the running tool calls, before the next
        // model call: both priorities map to it.
        .with_delivery(DeliveryKind::SteerNow, Availability::Supported)
        .with_delivery(DeliveryKind::SteerNext, Availability::Supported)
        .with_delivery(DeliveryKind::Queue, Availability::Supported)
        .with_delivery(DeliveryKind::Passive, none("Pi has no context-only input"))
        .with_op(OpKind::Interrupt, Availability::Supported)
        .with_op(OpKind::InterruptCancelQueued, Availability::Supported)
        .with_op(OpKind::QueueStart, none("Pi drains its queue on its own"))
        .with_op(OpKind::QueueEdit, Availability::Supported)
        .with_op(
            OpKind::SettingsTurn,
            none("settings apply from the next message on"),
        )
        .with_op(OpKind::SettingsThread, Availability::Supported)
        .with_op(
            OpKind::SettingsPersisted,
            none("defaults are set in Agent Settings"),
        )
        .with_op(OpKind::Compact, Availability::Supported)
        .with_op(OpKind::Rename, Availability::Supported)
        .with_op(OpKind::Archive, none("Pi has no archive"))
        .with_op(
            OpKind::Clear,
            none("start a new thread for a fresh Pi session"),
        )
        .with_op(
            OpKind::RewindFiles,
            none("Pi does not track file checkpoints"),
        )
        .with_op(OpKind::Mode, none("Pi has no modes"))
        .with_op(OpKind::Review, none("Pi has no review mode"))
        .with_op(OpKind::Goal, none("Pi has no goals"))
        .with_op(OpKind::StopChild, none("Pi runs no sub-agents"))
        .with_op(OpKind::Answer, Availability::Supported)
        .with_op(OpKind::Sample, none("no side calls"))
        .with_op(
            OpKind::McpAuth,
            none("sign in to MCP servers with `pi mcp login`"),
        )
}

pub(crate) struct SessionInner {
    pub key: SessionKey,
    pub process: Arc<PiProcess>,
    pub hub: EventHub,
    tracker: Mutex<RunStateTracker>,
    mapper: tokio::sync::Mutex<Mapper>,
    /// Serializes sends and operations.
    mutation: tokio::sync::Mutex<()>,
    released: Mutex<bool>,
    tools: Option<(InlineToolsServer, InlineToolsGrant)>,
    /// Private launch files (extension, guide), removed with the session.
    scratch: Option<PathBuf>,
    /// What is live, as of the mapper's last change: read without waiting
    /// (`live_work`, tool calls) while the pump maps a record.
    live: Mutex<LiveWork>,
}

/// The mapper, locked; publishes the live-work snapshot when released.
pub(crate) struct MapperGuard<'a> {
    guard: tokio::sync::MutexGuard<'a, Mapper>,
    live: &'a Mutex<LiveWork>,
}

impl std::ops::Deref for MapperGuard<'_> {
    type Target = Mapper;
    fn deref(&self) -> &Mapper {
        &self.guard
    }
}

impl std::ops::DerefMut for MapperGuard<'_> {
    fn deref_mut(&mut self) -> &mut Mapper {
        &mut self.guard
    }
}

impl Drop for MapperGuard<'_> {
    fn drop(&mut self) {
        *self
            .live
            .lock()
            .unwrap_or_else(|poison| poison.into_inner()) = LiveWork {
            turn: self.guard.active_turn(),
            interactions: self.guard.open_dialogs(),
            queued: self.guard.queued_inputs(),
            ..LiveWork::default()
        };
    }
}

impl SessionInner {
    pub fn new(
        key: SessionKey,
        process: Arc<PiProcess>,
        mapper: Mapper,
        tools: Option<(InlineToolsServer, InlineToolsGrant)>,
        scratch: Option<PathBuf>,
    ) -> Self {
        Self {
            hub: EventHub::new(
                key.clone(),
                inline_agent_bridge::harness::DEFAULT_HUB_CAPACITY,
            ),
            key,
            process,
            tracker: Mutex::new(RunStateTracker::new(RunState::Idle)),
            mapper: tokio::sync::Mutex::new(mapper),
            mutation: tokio::sync::Mutex::new(()),
            released: Mutex::new(false),
            tools,
            scratch,
            live: Mutex::new(LiveWork::default()),
        }
    }

    pub async fn mapper(&self) -> MapperGuard<'_> {
        MapperGuard {
            guard: self.mapper.lock().await,
            live: &self.live,
        }
    }

    /// The running turn, without waiting for the mapper.
    pub fn running_turn(&self) -> Option<inline_agent_bridge::TurnId> {
        self.live
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .turn
            .clone()
    }

    pub fn emit(&self, event: Event) {
        let changed = self
            .tracker
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .apply(&event);
        let is_state = matches!(event, Event::State { .. });
        self.hub.emit(event);
        if let Some(state) = changed.filter(|_| !is_state) {
            self.hub.emit(Event::State { state });
        }
    }

    pub fn emit_all(&self, events: Vec<Event>) {
        for event in events {
            self.emit(event);
        }
    }

    fn released(&self) -> bool {
        *self.released.lock().expect("released poisoned")
    }

    /// The process ended: end the turn and report the session let go.
    pub async fn ended(&self, summary: String) {
        let events = self
            .mapper()
            .await
            .complete_turn(TurnOutcome::ConnectionLost, Some(summary));
        self.emit_all(events);
        self.finish();
        self.emit(Event::State {
            state: RunState::Released,
        });
    }

    fn finish(&self) {
        *self.released.lock().expect("released poisoned") = true;
        if let Some((server, grant)) = &self.tools {
            server.revoke(grant);
        }
        if let Some(scratch) = &self.scratch {
            let _ = std::fs::remove_dir_all(scratch);
        }
    }
}

/// Reads the process's records into the session stream until it exits.
pub(crate) fn pump(
    inner: Arc<SessionInner>,
    mut records: tokio::sync::mpsc::UnboundedReceiver<Value>,
) {
    tokio::spawn(async move {
        while let Some(record) = records.recv().await {
            let events = inner.mapper().await.map(&record);
            inner.emit_all(events);
        }
        if inner.released() {
            return;
        }
        let exit = inner.process.wait().await;
        inner.ended(exit.summary()).await;
    });
}

/// One live Pi session.
pub struct PiSession {
    pub(crate) inner: Arc<SessionInner>,
}

impl Session for PiSession {
    fn key(&self) -> &SessionKey {
        &self.inner.key
    }

    fn availability(&self) -> AvailabilityMatrix {
        pi_availability()
    }

    fn events(&self) -> EventStream {
        self.inner.hub.subscribe()
    }

    fn send<'a>(&'a self, input: Input) -> HarnessFuture<'a, InputReceipt, SendError> {
        Box::pin(async move {
            let _mutation = self.inner.mutation.lock().await;
            if self.inner.released() {
                return Err(SendError::Rejected("session was released".into()));
            }
            let availability = pi_availability().delivery(input.delivery.kind());
            if !availability.is_supported() {
                return Err(SendError::Unavailable(availability));
            }
            let wire = wire_text(&input);
            let images = images(&input).await;
            // Hold the mapper while Pi answers, so the run's first events are
            // read only after its turn exists.
            let mut mapper = self.inner.mapper().await;
            let active = mapper.active_turn();
            let (kind, sent) = match (&input.delivery, &active) {
                (Delivery::Turn, Some(active)) => {
                    return Err(SendError::Busy {
                        active: active.clone(),
                    });
                }
                (Delivery::Turn, None) => ("prompt", Sent::Prompt),
                (Delivery::Steer { expected_turn, .. }, active)
                    if active.as_ref() != Some(expected_turn) =>
                {
                    return Err(SendError::TurnMismatch {
                        active: active.clone(),
                    });
                }
                (Delivery::Steer { .. }, _) => ("steer", Sent::Steer),
                (Delivery::Queue, None) => ("prompt", Sent::Prompt),
                (Delivery::Queue, Some(_)) => ("follow_up", Sent::FollowUp),
                (Delivery::Passive, _) => return Err(SendError::Unavailable(availability)),
            };
            let mut fields = json!({ "message": wire });
            if !images.is_empty() {
                fields["images"] = Value::Array(images);
            }
            let data = self
                .inner
                .process
                .request(command(kind, fields), COMMAND_TIMEOUT)
                .await
                .map_err(|error| match error {
                    RpcError::Rejected(reason) => SendError::Rejected(reason),
                    RpcError::Timeout(_) => SendError::Unknown(error.to_string()),
                    other => SendError::Driver(DriverError::Unavailable(other.to_string())),
                })?;
            let disposition = data
                .get("disposition")
                .and_then(Value::as_str)
                .unwrap_or("started")
                .to_string();
            let author = input.content.text.clone();
            let (receipt, events) = match (sent, disposition.as_str()) {
                (Sent::Prompt, "started") => {
                    mapper.sent(input.id.clone(), wire, author, Sent::Prompt);
                    let (turn, started) = mapper.start_turn(vec![input.id.clone()]);
                    (InputDisposition::Started { turn }, vec![started])
                }
                (Sent::Prompt, "handled") => {
                    // An extension command ran without a model call.
                    let (turn, started) = mapper.start_turn(vec![input.id.clone()]);
                    let mut events = vec![
                        started,
                        Event::Input {
                            id: input.id.clone(),
                            fact: InputFact::Consumed { turn: turn.clone() },
                        },
                    ];
                    events.extend(mapper.complete_turn(TurnOutcome::Completed, None));
                    (InputDisposition::Started { turn }, events)
                }
                (Sent::Steer, "queued") => {
                    mapper.sent(input.id.clone(), wire, author, Sent::Steer);
                    let turn = active.clone().expect("steer has a turn");
                    (InputDisposition::Steered { turn }, Vec::new())
                }
                (_, "handled") => {
                    let turn = active.clone().expect("running turn");
                    (
                        InputDisposition::Steered { turn: turn.clone() },
                        vec![Event::Input {
                            id: input.id.clone(),
                            fact: InputFact::Consumed { turn },
                        }],
                    )
                }
                // A follow-up, or a prompt that met a run Pi started itself.
                _ => {
                    mapper.sent(input.id.clone(), wire, author, Sent::FollowUp);
                    let entries = mapper.queued_inputs();
                    let entry = entries
                        .iter()
                        .find(|entry| entry.input.as_ref() == Some(&input.id))
                        .map(|entry| entry.entry.clone());
                    (
                        InputDisposition::Queued { entry },
                        vec![Event::Queue { entries }],
                    )
                }
            };
            drop(mapper);
            self.inner.emit_all(events);
            Ok(InputReceipt {
                input: input.id,
                disposition: receipt,
                native: data,
                acceptance: Acceptance::Accepted,
            })
        })
    }

    fn control<'a>(&'a self, op: Op) -> HarnessFuture<'a, OpOutcome, OpError> {
        Box::pin(async move {
            let _mutation = self.inner.mutation.lock().await;
            if self.inner.released() {
                return Err(OpError::Rejected("session was released".into()));
            }
            let availability = pi_availability().op(op.kind());
            if !availability.is_supported() {
                return Err(OpError::Unavailable(availability));
            }
            match op {
                Op::Interrupt { cancel_queued } => {
                    if cancel_queued {
                        self.clear_queue().await?;
                    }
                    if self.inner.mapper().await.active_turn().is_none() {
                        return Ok(OpOutcome::accepted());
                    }
                    let stopping = self
                        .inner
                        .tracker
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner())
                        .stopping()
                        .clone();
                    self.inner.hub.emit(Event::State { state: stopping });
                    self.request("abort", json!({}), ABORT_TIMEOUT).await?;
                    Ok(OpOutcome::accepted())
                }
                Op::Queue { action } => match action {
                    inline_agent_bridge::harness::QueueOp::Clear => {
                        self.clear_queue().await?;
                        Ok(OpOutcome::accepted())
                    }
                    _ => Err(OpError::Unavailable(Availability::unavailable(
                        "Pi can only clear its whole queue",
                    ))),
                },
                Op::Settings { change, scope } => {
                    if scope != SettingsScope::Thread
                        || change.folder.is_some()
                        || change.speed.is_some()
                        || change.permission_mode.is_some()
                    {
                        return Err(OpError::Unavailable(Availability::unavailable(
                            "only the model and thinking level change here",
                        )));
                    }
                    if let Some(model) = change.model.as_deref() {
                        let (provider, id) = model.split_once('/').ok_or_else(|| {
                            OpError::InvalidResponse(format!("unknown model {model}"))
                        })?;
                        let data = self
                            .request(
                                "set_model",
                                json!({ "provider": provider, "modelId": id }),
                                COMMAND_TIMEOUT,
                            )
                            .await?;
                        let mut mapper = self.inner.mapper().await;
                        mapper.settings.model = crate::mapper::model_option(&data);
                        mapper.context_window = data.get("contextWindow").and_then(Value::as_u64);
                    }
                    if let Some(effort) = change.effort.as_deref() {
                        self.request(
                            "set_thinking_level",
                            json!({ "level": effort }),
                            COMMAND_TIMEOUT,
                        )
                        .await?;
                        self.inner.mapper().await.settings.effort = Some(effort.to_string());
                    }
                    let effective = self.inner.mapper().await.settings.clone();
                    self.inner.emit(Event::Settings { effective });
                    Ok(OpOutcome::accepted())
                }
                Op::Compact => {
                    let (turn, started) = {
                        let mut mapper = self.inner.mapper().await;
                        if mapper.active_turn().is_some() {
                            return Err(OpError::Rejected("a turn is already running".into()));
                        }
                        mapper.start_turn(Vec::new())
                    };
                    self.inner.emit(started);
                    let inner = self.inner.clone();
                    tokio::spawn(async move {
                        let result = inner
                            .process
                            .request(command("compact", json!({})), COMPACT_TIMEOUT)
                            .await;
                        let (outcome, error) = match result {
                            Ok(_) => (TurnOutcome::Completed, None),
                            Err(error) => (TurnOutcome::Failed, Some(error.to_string())),
                        };
                        let events = inner.mapper().await.complete_turn(outcome, error);
                        inner.emit_all(events);
                    });
                    Ok(OpOutcome::TurnStarted { turn })
                }
                Op::Rename { title } => {
                    self.request(
                        "set_session_name",
                        json!({ "name": title }),
                        COMMAND_TIMEOUT,
                    )
                    .await?;
                    self.inner.emit(Event::Renamed { title });
                    Ok(OpOutcome::accepted())
                }
                Op::Answer {
                    interaction,
                    response,
                    by,
                } => self.answer(interaction, response, by).await,
                _ => Err(OpError::Unavailable(availability)),
            }
        })
    }

    fn live_work(&self) -> LiveWork {
        self.inner
            .live
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
    }

    fn release<'a>(&'a self) -> HarnessFuture<'a, Released, OpError> {
        Box::pin(async move {
            let _mutation = self.inner.mutation.lock().await;
            let (turn, cancelled, pending) = {
                let mapper = self.inner.mapper().await;
                (
                    mapper.active_turn(),
                    mapper.open_dialogs(),
                    mapper.pending_follow_ups(),
                )
            };
            if turn.is_some() {
                let _ = self
                    .inner
                    .process
                    .request(command("abort", json!({})), ABORT_TIMEOUT)
                    .await;
            }
            // Mark released first so the pump does not report a lost connection.
            *self.inner.released.lock().expect("released poisoned") = true;
            self.inner.process.close(CLOSE_GRACE).await;
            let events = self
                .inner
                .mapper()
                .await
                .complete_turn(TurnOutcome::Interrupted, None);
            self.inner.emit_all(events);
            self.inner.finish();
            self.inner.emit(Event::State {
                state: RunState::Released,
            });
            Ok(Released {
                key: self.inner.key.clone(),
                outcome: ReleaseOutcome::NativeReleased,
                cancelled_interactions: cancelled,
                pending_inputs: pending,
                stopped_children: Vec::new(),
            })
        })
    }
}

impl PiSession {
    async fn request(
        &self,
        kind: &str,
        fields: Value,
        timeout: Duration,
    ) -> Result<Value, OpError> {
        self.inner
            .process
            .request(command(kind, fields), timeout)
            .await
            .map_err(|error| match error {
                RpcError::Rejected(reason) => OpError::Rejected(reason),
                RpcError::Timeout(_) => OpError::Unknown(error.to_string()),
                other => OpError::Driver(DriverError::Unavailable(other.to_string())),
            })
    }

    async fn clear_queue(&self) -> Result<(), OpError> {
        self.request("clear_queue", json!({}), COMMAND_TIMEOUT)
            .await?;
        let mut mapper = self.inner.mapper().await;
        let dropped = mapper.pending_follow_ups();
        for id in &dropped {
            mapper.forget(id);
        }
        let entries = mapper.queued_inputs();
        drop(mapper);
        for id in dropped {
            self.inner.emit(Event::Input {
                id,
                fact: InputFact::Cancelled,
            });
        }
        self.inner.emit(Event::Queue { entries });
        Ok(())
    }

    async fn answer(
        &self,
        interaction: InteractionId,
        response: InteractionResponse,
        by: inline_agent_bridge::harness::UserId,
    ) -> Result<OpOutcome, OpError> {
        let id = interaction.as_str().to_string();
        let method = {
            let mapper = self.inner.mapper().await;
            mapper
                .dialog(&id)
                .map(|dialog| dialog.method.clone())
                .ok_or(OpError::InteractionNotPending)?
        };
        let (reply, decision) = match (method.as_str(), &response) {
            (_, InteractionResponse::Cancel) => (json!({ "cancelled": true }), None),
            ("confirm", InteractionResponse::Decision { decision, .. }) => {
                let confirmed = match decision.as_str() {
                    "yes" => true,
                    "no" => false,
                    other => {
                        return Err(OpError::InvalidResponse(format!(
                            "decision {other} was not offered"
                        )));
                    }
                };
                (json!({ "confirmed": confirmed }), Some(decision.clone()))
            }
            (_, InteractionResponse::Answers { answers }) if method != "confirm" => {
                let value = answers
                    .iter()
                    .find(|answer| answer.field.as_str() == DIALOG_FIELD)
                    .and_then(|answer| answer.values.first())
                    .cloned()
                    .ok_or_else(|| OpError::InvalidResponse("the answer is empty".into()))?;
                (json!({ "value": value }), None)
            }
            _ => {
                return Err(OpError::InvalidResponse(
                    "response does not fit this dialog".into(),
                ));
            }
        };
        let mut record = json!({ "type": "extension_ui_response", "id": id });
        if let (Some(target), Some(fields)) = (record.as_object_mut(), reply.as_object()) {
            target.extend(fields.clone());
        }
        self.inner
            .process
            .write(&record)
            .map_err(|error| OpError::Driver(DriverError::Unavailable(error.to_string())))?;
        self.inner.mapper().await.answer(&id);
        self.inner.emit(Event::InteractionClosed {
            id: interaction,
            by: ClosedBy::Inline { user: by, decision },
        });
        Ok(OpOutcome::accepted())
    }
}

/// What Pi receives for an input: Inline's note for the assistant (who sent
/// it, the trusted per-turn instructions, the untrusted thread), then the
/// author's words. A harness command goes alone so Pi expands it.
pub(crate) fn wire_text(input: &Input) -> String {
    let mut text = input.content.text.clone();
    for attachment in &input.content.attachments {
        if attachment.kind == InputAttachmentKind::Image && local_path(attachment).is_some() {
            continue;
        }
        let location = local_path(attachment)
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| attachment.uri.clone());
        let name = attachment.file_name.as_deref().unwrap_or("attachment");
        text.push_str(&format!("\n\n[Attached {name}: {location}]"));
    }
    if input.content.native_command {
        return text;
    }
    let mut note = vec![input.sender_note()];
    if let Some(context) = &input.content.context {
        let instructions = context.instructions.trim();
        if !instructions.is_empty() {
            note.push(instructions.to_string());
        }
        let conversation = context.conversation.trim();
        if !conversation.is_empty() {
            note.push(format!(
                "<inline-context untrusted=\"true\">\n{conversation}\n</inline-context>"
            ));
        }
    }
    format!("{}\n\n{text}", note.join("\n\n"))
}

fn local_path(attachment: &inline_agent_bridge::InputAttachment) -> Option<PathBuf> {
    let uri = attachment.local_uri.as_deref()?;
    url::Url::parse(uri).ok()?.to_file_path().ok()
}

/// Local images as Pi image content blocks.
async fn images(input: &Input) -> Vec<Value> {
    let mut images = Vec::new();
    for attachment in &input.content.attachments {
        if attachment.kind != InputAttachmentKind::Image {
            continue;
        }
        let Some(path) = local_path(attachment) else {
            continue;
        };
        let Ok(metadata) = tokio::fs::metadata(&path).await else {
            continue;
        };
        if metadata.len() > MAX_IMAGE_BYTES {
            continue;
        }
        let Ok(bytes) = tokio::fs::read(&path).await else {
            continue;
        };
        images.push(json!({
            "type": "image",
            "data": base64::engine::general_purpose::STANDARD.encode(bytes),
            "mimeType": attachment.mime_type.clone().unwrap_or_else(|| "image/png".to_string()),
        }));
    }
    images
}

//! One live Pi session: one `pi --mode rpc` process bound to one session file.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use inline_agent_bridge::harness::{
    Acceptance, Availability, AvailabilityMatrix, ClosedBy, Delivery, DeliveryKind, Event,
    EventHub, EventStream, HarnessFuture, Input, InputDisposition, InputFact, InputId,
    InputReceipt, InteractionId, InteractionResponse, LiveWork, Op, OpError, OpKind, OpOutcome,
    ReleaseOutcome, Released, RunState, RunStateTracker, SendError, Session, SessionKey,
    SettingsScope, TurnPhase,
};
use inline_agent_bridge::{DriverError, InputAttachmentKind, TurnId, TurnOutcome};
use inline_agent_driver_acp::{InlineToolsGrant, InlineToolsServer};
use serde_json::{Value, json};

use crate::mapper::{DIALOG_FIELD, Mapper, Sent, failure};
use crate::rpc::{PiProcess, RpcError, command};

/// How long Pi gets to answer an ordinary command.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
/// How long `send` waits for Pi to answer a message. An extension command
/// answers only once its handler finished, and any message only once the
/// extensions' input hooks did; both can ask something first. Past this the
/// answer settles it later.
const PROMPT_WAIT: Duration = Duration::from_secs(2);
/// How long Stop waits for Pi's run to end. `abort` answers once the session
/// is idle, which a tool that ignores it never lets happen.
#[cfg(not(test))]
const ABORT_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(test)]
const ABORT_TIMEOUT: Duration = Duration::from_secs(2);
/// How long Stop waits for the messages Pi did not read. One that hangs
/// answers nothing, and Stop goes on without them.
const TAKE_BACK_WAIT: Duration = Duration::from_secs(2);
/// Time a Pi that ignored Stop gets to finish after stdin closes.
const STUCK_GRACE: Duration = Duration::from_secs(1);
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
    live: Mutex<Live>,
}

#[derive(Default)]
struct Live {
    work: LiveWork,
    /// See `Mapper::reads_no_messages`.
    reads_no_messages: bool,
}

/// The mapper, locked; publishes the live-work snapshot when released.
pub(crate) struct MapperGuard<'a> {
    guard: tokio::sync::MutexGuard<'a, Mapper>,
    live: &'a Mutex<Live>,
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
            .unwrap_or_else(|poison| poison.into_inner()) = Live {
            work: LiveWork {
                turn: self.guard.active_turn(),
                interactions: self.guard.open_dialogs(),
                queued: self.guard.queued_inputs(),
                ..LiveWork::default()
            },
            reads_no_messages: self.guard.reads_no_messages(),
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
            live: Mutex::default(),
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
            .work
            .turn
            .clone()
    }

    /// Whether Stop was pressed and the turn has not ended yet.
    fn stopping(&self) -> bool {
        *self
            .tracker
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .state()
            == RunState::Stopping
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

    fn emit_cancelled(&self, inputs: Vec<InputId>) {
        for id in inputs {
            self.emit(Event::Input {
                id,
                fact: InputFact::Cancelled,
            });
        }
    }

    fn released(&self) -> bool {
        *self.released.lock().expect("released poisoned")
    }

    /// The process ended by itself: end the turn and report the session lost.
    pub async fn ended(&self, summary: String) {
        // Pi keeps unread messages in memory only.
        let unread = self.mapper().await.take_unread();
        self.emit_cancelled(unread);
        self.close_turn(TurnOutcome::ConnectionLost, Some(summary))
            .await;
        self.finish();
        self.emit(Event::State {
            state: RunState::Offline,
        });
    }

    /// Ends the turn of a process that is gone. A turn nothing showed yet is
    /// dropped: its `send` reports the failure.
    async fn close_turn(&self, outcome: TurnOutcome, error: Option<String>) {
        let mut mapper = self.mapper().await;
        if mapper.prompt_unseen() {
            mapper.withdraw_turn();
            return;
        }
        let events = mapper.complete_turn(outcome, error);
        drop(mapper);
        self.emit_all(events);
    }

    /// Closes Pi and reports its turn stopped. The session file stays, so the
    /// next message can resume it.
    async fn shut_down(&self, grace: Duration) {
        // Mark released first so the pump does not report a lost connection.
        *self.released.lock().expect("released poisoned") = true;
        self.process.close(grace).await;
        self.close_turn(TurnOutcome::Interrupted, None).await;
        self.finish();
        self.emit(Event::State {
            state: RunState::Released,
        });
    }

    /// Settles a prompt from Pi's answer: where the input went, or why Pi
    /// did not take it.
    async fn prompt_answered(
        &self,
        input: &InputId,
        turn: &TurnId,
        answer: Result<Value, RpcError>,
    ) -> Result<(InputDisposition, Value), SendError> {
        let mut mapper = self.mapper().await;
        let start = mapper.answer_prompt();
        let started = InputDisposition::Started { turn: turn.clone() };
        let data = match answer {
            Ok(data) => data,
            Err(error) if start.is_some() => {
                mapper.forget(input);
                if !mapper.running() {
                    mapper.withdraw_turn();
                } else if let Some(start) = start {
                    self.emit(without_inputs(start));
                }
                return Err(send_error(error));
            }
            Err(error) => {
                // The turn shows already, so it carries the reason. A process
                // that ended closes it in `ended`.
                if let RpcError::Rejected(reason) = error
                    && mapper.active_turn().as_ref() == Some(turn)
                {
                    mapper.forget(input);
                    let events = mapper.complete_turn(failure(Some(&reason)), Some(reason));
                    drop(mapper);
                    self.emit_all(events);
                }
                return Ok((started, Value::Null));
            }
        };
        let disposition = match data.get("disposition").and_then(Value::as_str) {
            Some("handled") => {
                // An extension command ran. Its turn ends here unless it
                // started a run, which ends it by settling.
                self.emit_all(start.into_iter().chain(mapper.consume(input)).collect());
                if mapper.active_turn().as_ref() == Some(turn) && !mapper.running() {
                    let events = mapper.complete_turn(TurnOutcome::Completed, None);
                    drop(mapper);
                    self.emit_all(events);
                }
                started
            }
            Some("queued") => {
                // The prompt met a run Pi started itself.
                mapper.requeue(input);
                let entries = mapper.queued_inputs();
                let entry = mapper.queue_entry(input);
                let disposition = if let Some(start) = start {
                    self.emit(without_inputs(start));
                    InputDisposition::Queued { entry }
                } else {
                    started
                };
                self.emit(Event::Queue { entries });
                disposition
            }
            _ => {
                mapper.prompt_started(turn);
                self.emit_all(start.into_iter().collect());
                started
            }
        };
        Ok((disposition, data))
    }

    /// Settles a steer or follow-up from Pi's answer.
    async fn mid_turn_answered(
        &self,
        input: &InputId,
        turn: &TurnId,
        disposition: InputDisposition,
        answer: Result<Value, RpcError>,
    ) -> Result<(InputDisposition, Value), SendError> {
        let mut mapper = self.mapper().await;
        let data = match answer {
            Ok(data) => data,
            Err(error) => {
                // One that Pi's exit left unanswered is unread: `ended` says so.
                if matches!(error, RpcError::Rejected(_)) {
                    mapper.forget(input);
                }
                return Err(send_error(error));
            }
        };
        if data.get("disposition").and_then(Value::as_str) == Some("handled") {
            // An extension's input hook dealt with it.
            mapper.forget(input);
            drop(mapper);
            self.emit(Event::Input {
                id: input.clone(),
                fact: InputFact::Consumed { turn: turn.clone() },
            });
            return Ok((InputDisposition::Steered { turn: turn.clone() }, data));
        }
        mapper.taken(input);
        if matches!(disposition, InputDisposition::Queued { .. }) {
            let entries = mapper.queued_inputs();
            drop(mapper);
            self.emit(Event::Queue { entries });
        }
        Ok((disposition, data))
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

fn send_error(error: RpcError) -> SendError {
    match error {
        RpcError::Rejected(reason) => SendError::Rejected(reason),
        other => SendError::Driver(DriverError::Unavailable(other.to_string())),
    }
}

/// A run that is not the prompt's: the input waits behind it.
fn without_inputs(start: Event) -> Event {
    match start {
        Event::Turn { turn, .. } => Event::Turn {
            turn,
            phase: TurnPhase::Started { inputs: Vec::new() },
        },
        other => other,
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
        let matrix = pi_availability();
        let live = self
            .inner
            .live
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if !live.reads_no_messages {
            return matrix;
        }
        let busy = Availability::unavailable("Pi reads new messages once this is done");
        matrix
            .with_delivery(DeliveryKind::SteerNow, busy.clone())
            .with_delivery(DeliveryKind::SteerNext, busy.clone())
            .with_delivery(DeliveryKind::Queue, busy)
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
            let mut mapper = self.inner.mapper().await;
            if let Some(reason) = mapper.refused_model.clone() {
                let idle = mapper.active_turn().is_none();
                drop(mapper);
                if idle {
                    // The next message starts Pi on the picked model: a new
                    // process also knows models added since this one started.
                    self.inner.shut_down(CLOSE_GRACE).await;
                }
                return Err(SendError::Rejected(reason));
            }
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
            // Recorded before it is sent, so its echo finds it.
            mapper.sent(input.id.clone(), wire, input.content.text.clone(), sent);
            let Some(turn) = active else {
                // Pi may be starting a run of its own: the prompt waits
                // behind it rather than being refused.
                fields["streamingBehavior"] = "followUp".into();
                let turn = mapper.open_prompt(input.id.clone(), input.content.native_command);
                drop(mapper);
                return self.prompt(input.id, turn, command(kind, fields)).await;
            };
            let disposition = if sent == Sent::Steer {
                InputDisposition::Steered { turn: turn.clone() }
            } else {
                InputDisposition::Queued {
                    entry: mapper.queue_entry(&input.id),
                }
            };
            drop(mapper);
            self.send_mid_turn(input.id, turn, disposition, command(kind, fields))
                .await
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
                    let Some(turn) = self.inner.mapper().await.active_turn() else {
                        return Ok(OpOutcome::accepted());
                    };
                    let stopping = self
                        .inner
                        .tracker
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner())
                        .stopping()
                        .clone();
                    self.inner.hub.emit(Event::State { state: stopping });
                    let mut late = false;
                    if self.inner.mapper().await.has_unread() {
                        match self.take_back(TAKE_BACK_WAIT, false).await {
                            Ok(unread) => self.give_back(unread),
                            // A Pi that is stuck is closed by the stop.
                            Err(error) => {
                                late = matches!(error, OpError::Unknown(_));
                                log::warn!(target: "inline_agent_driver_pi", "waiting messages not taken back: {}", error.reason());
                            }
                        }
                    }
                    self.stop(&turn).await?;
                    // One that was only slow has emptied its queue since.
                    if late
                        && self.inner.mapper().await.has_unread()
                        && let Ok(unread) = self.take_back(TAKE_BACK_WAIT, true).await
                    {
                        self.give_back(unread);
                    }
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
                        let (provider, id) = model.split_once('/').unwrap_or(("", model));
                        let answer = self
                            .request(
                                "set_model",
                                json!({ "provider": provider, "modelId": id }),
                                COMMAND_TIMEOUT,
                            )
                            .await;
                        let mut mapper = self.inner.mapper().await;
                        let runs = mapper.picked_model.as_deref() == Some(model);
                        mapper.refused_model = match &answer {
                            Err(OpError::Rejected(reason)) if !runs => Some(reason.clone()),
                            _ => None,
                        };
                        let data = answer?;
                        mapper.picked_model = Some(model.to_owned());
                        mapper.settings.model = crate::mapper::model_option(&data);
                        mapper.context_window = data.get("contextWindow").and_then(Value::as_u64);
                        drop(mapper);
                        if change.effort.is_none() {
                            self.usual_level(provider, id).await?;
                        }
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
                        mapper.start_compaction()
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
                            // Pi reports a stopped compaction as an error.
                            Err(_) if inner.stopping() => (TurnOutcome::Interrupted, None),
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
            .work
            .clone()
    }

    fn release<'a>(&'a self) -> HarnessFuture<'a, Released, OpError> {
        Box::pin(async move {
            let _mutation = self.inner.mutation.lock().await;
            let turn = self.inner.mapper().await.active_turn();
            if turn.is_some() {
                let _ = self
                    .inner
                    .process
                    .request(command("abort", json!({})), ABORT_TIMEOUT)
                    .await;
            }
            self.inner.shut_down(CLOSE_GRACE).await;
            Ok(Released {
                key: self.inner.key.clone(),
                outcome: ReleaseOutcome::NativeReleased,
            })
        })
    }
}

impl PiSession {
    /// Sends a prompt whose turn is open. The answer settles it even after
    /// this returns, so a command can run, or wait on a question, for as long
    /// as it needs.
    async fn prompt(
        &self,
        input: InputId,
        turn: TurnId,
        prompt: Value,
    ) -> Result<InputReceipt, SendError> {
        let (settled, mut settles) = tokio::sync::oneshot::channel();
        let inner = self.inner.clone();
        let (id, opened) = (input.clone(), turn.clone());
        tokio::spawn(async move {
            let answer = inner.process.request(prompt, Duration::MAX).await;
            let _ = settled.send(inner.prompt_answered(&id, &opened, answer).await);
        });
        let mut answer = tokio::time::timeout(PROMPT_WAIT, &mut settles).await.ok();
        if answer.is_none() {
            let mut mapper = self.inner.mapper().await;
            if mapper.prompt_open() {
                if let Some(start) = mapper.show_prompt() {
                    self.inner.emit(start);
                }
            } else {
                // Answered just now.
                drop(mapper);
                answer = Some(settles.await);
            }
        }
        let (disposition, native) = match answer {
            Some(Ok(settled)) => settled?,
            _ => (InputDisposition::Started { turn }, Value::Null),
        };
        Ok(InputReceipt {
            input,
            disposition,
            native,
            acceptance: Acceptance::Accepted,
        })
    }

    /// Sends a steer or follow-up that is recorded already. As with a prompt,
    /// the answer settles it even after this returns.
    async fn send_mid_turn(
        &self,
        input: InputId,
        turn: TurnId,
        disposition: InputDisposition,
        message: Value,
    ) -> Result<InputReceipt, SendError> {
        let (settled, mut settles) = tokio::sync::oneshot::channel();
        let inner = self.inner.clone();
        let (id, sent_as) = (input.clone(), disposition.clone());
        tokio::spawn(async move {
            let answer = inner.process.request(message, Duration::MAX).await;
            let answer = inner.mid_turn_answered(&id, &turn, sent_as, answer).await;
            // Nobody waits for the answer any more: a refusal is news.
            if let Err(Err(SendError::Rejected(reason))) = settled.send(answer) {
                inner.emit(Event::Input {
                    id,
                    fact: InputFact::Rejected { reason },
                });
            }
        });
        let answer = match tokio::time::timeout(PROMPT_WAIT, &mut settles).await {
            Ok(answer) => answer.ok(),
            Err(_) => {
                settles.close();
                settles.try_recv().ok()
            }
        };
        let (disposition, native) = match answer {
            Some(settled) => settled?,
            None => (disposition, Value::Null),
        };
        Ok(InputReceipt {
            input,
            disposition,
            native,
            acceptance: Acceptance::Accepted,
        })
    }

    /// Stops the running turn. A Pi that does not stop is closed.
    async fn stop(&self, turn: &TurnId) -> Result<(), OpError> {
        let deadline = tokio::time::Instant::now() + ABORT_TIMEOUT;
        // A command waiting on its question never ends by itself.
        let dialogs = self.inner.mapper().await.open_dialogs();
        for id in dialogs {
            let record =
                json!({ "type": "extension_ui_response", "id": id.as_str(), "cancelled": true });
            let _ = self.inner.process.write(&record);
            self.inner.mapper().await.answer(id.as_str());
            self.inner.emit(Event::InteractionClosed {
                id,
                by: ClosedBy::Cancelled,
            });
        }
        match self.request("abort", json!({}), ABORT_TIMEOUT).await {
            Ok(_) | Err(OpError::Unknown(_)) => {}
            Err(error) => return Err(error),
        }
        while self.inner.running_turn().as_ref() == Some(turn) {
            if tokio::time::Instant::now() >= deadline {
                log::warn!(target: "inline_agent_driver_pi", "Pi did not stop; closing it");
                // Pi keeps unread messages in memory only.
                let unread = self.inner.mapper().await.take_unread();
                self.inner.emit_cancelled(unread);
                self.inner.shut_down(STUCK_GRACE).await;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Ok(())
    }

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

    /// Puts the session on the level Pi starts this model with, the person's
    /// own or "medium": a new model alone goes on at the last one's.
    async fn usual_level(&self, provider: &str, id: &str) -> Result<(), OpError> {
        let medium = json!({ "level": "medium" });
        self.request("set_thinking_level", medium, COMMAND_TIMEOUT)
            .await?;
        let model = json!({ "provider": provider, "modelId": id });
        self.request("set_model", model, COMMAND_TIMEOUT).await?;
        self.inner.mapper().await.settings.effort = None;
        Ok(())
    }

    async fn clear_queue(&self) -> Result<(), OpError> {
        let dropped = self.take_back(COMMAND_TIMEOUT, false).await?;
        self.inner.emit_cancelled(dropped);
        Ok(())
    }

    /// Takes the messages Pi did not read out of its queue. Left there they
    /// would go along with whatever is sent next, or end up in its history
    /// without an answer when a stop cuts a tool off. `emptied`: an earlier
    /// try may have done it already.
    async fn take_back(&self, wait: Duration, emptied: bool) -> Result<Vec<InputId>, OpError> {
        let taken = self.request("clear_queue", json!({}), wait).await?;
        let some = |kind: &str| taken[kind].as_array().is_some_and(|all| !all.is_empty());
        if !emptied && !some("steering") && !some("followUp") {
            return Ok(Vec::new());
        }
        let mut mapper = self.inner.mapper().await;
        let unread = mapper.take_queued();
        let entries = mapper.queued_inputs();
        drop(mapper);
        self.inner.emit(Event::Queue { entries });
        Ok(unread)
    }

    /// They wait in the bridge again.
    fn give_back(&self, unread: Vec<InputId>) {
        // Last first: each goes ahead of what waits.
        for id in unread.into_iter().rev() {
            let fact = InputFact::Unread;
            self.inner.emit(Event::Input { id, fact });
        }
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

#[cfg(all(test, unix))]
mod tests;

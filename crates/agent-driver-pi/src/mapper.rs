//! Pi RPC records → bridge session events.
//!
//! An Inline turn is one Pi run from the prompt (or an `agent_start` Pi began
//! on its own) to `agent_settled`, so retries, compaction recovery, steers and
//! drained follow-ups stay inside it. Pi's own "turn" (one model response and
//! its tool calls) has no counterpart; its messages become items.
//!
//! Pi messages carry no ids on the wire. Assistant messages are numbered
//! within the turn and their content blocks by `contentIndex`; tool items use
//! Pi's `toolCallId`. User messages are matched to the Inline input whose text
//! Pi echoes, in either delivery order (steers land before follow-ups).

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::time::Instant;

use inline_agent_bridge::harness::{
    ApprovalSubject, ClosedBy, CommandAction, Decision, DecisionId, DecisionKind, DeltaStream,
    EffectiveSettings, Event, FieldId, FieldInput, FieldOption, FileChangeKind, FileDiff,
    FormField, InputFact, InputId, Interaction, InteractionId, InteractionKind, Item, ItemBody,
    ItemDelta, ItemId, ItemKind, ItemStatus, ItemUpdate, LIVE_STATUS_NOTICE, MessageRole, Notice,
    NoticeLevel, QuestionForm, QueueEntryId, QueuedInput, TokenUsage, TurnPhase, UsageUpdate,
};
use inline_agent_bridge::{AgentMessagePhase, DriverSettingOption, TurnId, TurnOutcome};
use serde_json::{Value, json};

use crate::rpc::truncate;

/// Longest queue preview.
const MAX_PREVIEW_CHARS: usize = 160;
/// Longest tool output kept on an item.
const MAX_OUTPUT_CHARS: usize = 16_000;

/// How an input reached Pi.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Sent {
    Prompt,
    Steer,
    FollowUp,
}

#[derive(Clone, Debug)]
struct PendingInput {
    id: InputId,
    /// Exactly what Pi was sent, to match its echo.
    wire: String,
    /// What the author typed, for the echoed item.
    author: String,
    sent: Sent,
    /// It is in Pi's queue: an extension's input hook may still hold it
    /// before that.
    taken: bool,
}

#[derive(Debug)]
struct ActiveTurn {
    id: TurnId,
    consumed: Vec<InputId>,
    started: Instant,
    messages: u32,
    /// Pi began a run in it, which ends the turn when it settles.
    running: bool,
    /// Pi reads messages in it. A compaction and an extension command have no
    /// agent loop, so a message queued into one would stay unread.
    reads_messages: bool,
    /// Last assistant stop reason and error in this turn.
    last_stop: Option<(String, Option<String>)>,
}

#[derive(Debug, Default)]
struct AssistantMessage {
    id: String,
    /// contentIndex → (kind, text so far).
    blocks: HashMap<u64, (ItemKind, String)>,
}

/// A running tool call, as it started.
#[derive(Clone, Debug)]
struct ToolCall {
    name: String,
    args: Value,
    /// For `write`: the file did not exist when the call started.
    creates: bool,
}

/// One pending extension dialog.
#[derive(Clone, Debug)]
pub(crate) struct Dialog {
    pub method: String,
}

/// A prompt Pi has not answered yet. Pi answers an extension command only
/// once its handler finished, and the handler can ask something meanwhile.
#[derive(Debug)]
struct OpenPrompt {
    /// The turn's start, until something shows the turn. A prompt Pi refuses
    /// before that leaves no trace.
    start: Option<Event>,
}

/// Translation state for one session.
#[derive(Debug)]
pub(crate) struct Mapper {
    turn: Option<ActiveTurn>,
    /// The prompt Pi has not answered yet.
    prompt: Option<OpenPrompt>,
    pending: VecDeque<PendingInput>,
    assistant: Option<AssistantMessage>,
    tools: HashMap<String, ToolCall>,
    dialogs: HashMap<String, Dialog>,
    answered: HashSet<String>,
    pub(crate) settings: EffectiveSettings,
    /// The name Pi took its model by. It starts on names it refuses later:
    /// models it doesn't list, or part of a name.
    pub(crate) picked_model: Option<String>,
    /// Pi's reason for refusing the picked model, until another is picked.
    pub(crate) refused_model: Option<String>,
    pub(crate) context_window: Option<u64>,
    folder: Option<PathBuf>,
}

impl Mapper {
    pub fn new(folder: Option<PathBuf>) -> Self {
        Self {
            turn: None,
            prompt: None,
            pending: VecDeque::new(),
            assistant: None,
            tools: HashMap::new(),
            dialogs: HashMap::new(),
            answered: HashSet::new(),
            settings: EffectiveSettings {
                folder: folder.clone(),
                ..EffectiveSettings::default()
            },
            picked_model: None,
            refused_model: None,
            context_window: None,
            folder,
        }
    }

    pub fn active_turn(&self) -> Option<TurnId> {
        self.turn.as_ref().map(|turn| turn.id.clone())
    }

    pub fn open_dialogs(&self) -> Vec<InteractionId> {
        self.dialogs
            .keys()
            .filter_map(|id| InteractionId::new(id.as_str()).ok())
            .collect()
    }

    pub fn queued_inputs(&self) -> Vec<QueuedInput> {
        self.pending
            .iter()
            .filter(|pending| pending.sent == Sent::FollowUp)
            .enumerate()
            .filter_map(|(index, pending)| {
                Some(QueuedInput {
                    entry: QueueEntryId::new(format!("follow-up:{index}")).ok()?,
                    input: Some(pending.id.clone()),
                    preview: truncate(&pending.author, MAX_PREVIEW_CHARS),
                })
            })
            .collect()
    }

    /// Records an input Pi accepted, so its echo is attributed to it.
    pub fn sent(&mut self, id: InputId, wire: String, author: String, sent: Sent) {
        self.pending.push_back(PendingInput {
            id,
            wire,
            author,
            sent,
            taken: false,
        });
    }

    /// Pi answered a steer or follow-up.
    pub fn taken(&mut self, id: &InputId) {
        for pending in &mut self.pending {
            pending.taken |= &pending.id == id;
        }
    }

    /// Drops a pending input Pi no longer holds (cleared queue). Whether it
    /// was still pending.
    pub fn forget(&mut self, id: &InputId) -> bool {
        let before = self.pending.len();
        self.pending.retain(|pending| &pending.id != id);
        self.pending.len() < before
    }

    /// The place of a follow-up in the queue.
    pub fn queue_entry(&self, id: &InputId) -> Option<QueueEntryId> {
        self.queued_inputs()
            .into_iter()
            .find(|queued| queued.input.as_ref() == Some(id))
            .map(|queued| queued.entry)
    }

    /// Whether Pi holds a steer or follow-up it has not read.
    pub fn has_unread(&self) -> bool {
        self.pending
            .iter()
            .any(|pending| pending.sent != Sent::Prompt)
    }

    /// Takes out the steers and follow-ups Pi has not read.
    pub fn take_unread(&mut self) -> Vec<InputId> {
        let unread = self
            .pending
            .iter()
            .filter(|pending| pending.sent != Sent::Prompt)
            .map(|pending| pending.id.clone())
            .collect();
        self.pending.retain(|pending| pending.sent == Sent::Prompt);
        unread
    }

    /// Takes out the messages Pi had in its queue. One that an extension's
    /// input hook still holds comes into it yet, and stays.
    pub fn take_queued(&mut self) -> Vec<InputId> {
        let queued = self.pending.iter().filter(|pending| pending.taken);
        let queued = queued.map(|pending| pending.id.clone()).collect();
        self.pending.retain(|pending| !pending.taken);
        queued
    }

    /// Pi queued a prompt behind a run of its own.
    pub fn requeue(&mut self, id: &InputId) {
        for pending in &mut self.pending {
            if &pending.id == id {
                pending.sent = Sent::FollowUp;
                pending.taken = true;
            }
        }
    }

    /// Starts the turn of a prompt about to be sent, not shown yet. A
    /// `command` may be an extension's, which runs without the agent.
    pub fn open_prompt(&mut self, input: InputId, command: bool) -> TurnId {
        let (turn, start) = self.start_turn(vec![input]);
        self.set_reads_messages(!command);
        self.prompt = Some(OpenPrompt { start: Some(start) });
        turn
    }

    /// Starts the turn of a compaction.
    pub fn start_compaction(&mut self) -> (TurnId, Event) {
        let started = self.start_turn(Vec::new());
        self.set_reads_messages(false);
        started
    }

    /// Pi took the prompt of this turn and starts a run for it.
    pub fn prompt_started(&mut self, turn: &TurnId) {
        if self.active_turn().as_ref() == Some(turn) {
            self.set_reads_messages(true);
        }
    }

    fn set_reads_messages(&mut self, reads: bool) {
        if let Some(turn) = self.turn.as_mut() {
            turn.reads_messages = reads;
        }
    }

    /// Whether a message sent now would stay unread until another prompt.
    pub fn reads_no_messages(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| !turn.reads_messages)
    }

    /// Whether Pi still owes the answer to a prompt.
    pub fn prompt_open(&self) -> bool {
        self.prompt.is_some()
    }

    /// Whether nothing showed the open prompt's turn yet.
    pub fn prompt_unseen(&self) -> bool {
        self.prompt
            .as_ref()
            .is_some_and(|prompt| prompt.start.is_some())
    }

    /// The start of the open prompt's turn, if nothing showed it yet.
    pub fn show_prompt(&mut self) -> Option<Event> {
        self.prompt.as_mut()?.start.take()
    }

    /// Pi answered the prompt. Its turn's start, if nothing showed it yet.
    pub fn answer_prompt(&mut self) -> Option<Event> {
        self.prompt.take()?.start
    }

    /// Takes back a turn nothing showed.
    pub fn withdraw_turn(&mut self) {
        self.turn = None;
    }

    /// Whether Pi runs in the active turn, so `agent_settled` will end it.
    pub fn running(&self) -> bool {
        self.turn.as_ref().is_some_and(|turn| turn.running)
    }

    /// Marks an input Pi took without echoing it.
    pub fn consume(&mut self, id: &InputId) -> Option<Event> {
        if !self.forget(id) {
            return None;
        }
        let turn = self.turn.as_mut()?;
        turn.consumed.push(id.clone());
        Some(Event::Input {
            id: id.clone(),
            fact: InputFact::Consumed {
                turn: turn.id.clone(),
            },
        })
    }

    /// Starts a turn for an accepted prompt (or for a run Pi began itself).
    pub fn start_turn(&mut self, inputs: Vec<InputId>) -> (TurnId, Event) {
        let id = TurnId::new(format!("pi-turn-{}", uuid::Uuid::new_v4().simple()))
            .expect("valid turn id");
        self.turn = Some(ActiveTurn {
            id: id.clone(),
            consumed: Vec::new(),
            started: Instant::now(),
            messages: 0,
            running: false,
            reads_messages: true,
            last_stop: None,
        });
        self.assistant = None;
        (
            id.clone(),
            Event::Turn {
                turn: id,
                phase: TurnPhase::Started { inputs },
            },
        )
    }

    /// Ends the active turn, if any, closing what it left open.
    pub fn complete_turn(&mut self, outcome: TurnOutcome, error: Option<String>) -> Vec<Event> {
        let Some(turn) = self.turn.take() else {
            return Vec::new();
        };
        let mut events = Vec::new();
        for (id, _) in self.dialogs.drain() {
            if let Ok(id) = InteractionId::new(id) {
                events.push(Event::InteractionClosed {
                    id,
                    by: ClosedBy::Cancelled,
                });
            }
        }
        self.assistant = None;
        self.tools.clear();
        events.push(Event::Turn {
            turn: turn.id,
            phase: TurnPhase::Completed {
                outcome,
                inputs_consumed: turn.consumed,
                error,
                duration_ms: u64::try_from(turn.started.elapsed().as_millis()).ok(),
            },
        });
        events
    }

    /// Marks a dialog answered from Inline.
    pub fn answer(&mut self, id: &str) -> Option<Dialog> {
        let dialog = self.dialogs.remove(id)?;
        self.answered.insert(id.to_string());
        Some(dialog)
    }

    pub fn dialog(&self, id: &str) -> Option<&Dialog> {
        self.dialogs.get(id)
    }

    /// Maps one Pi record.
    pub fn map(&mut self, record: &Value) -> Vec<Event> {
        let mut events = self.map_record(record);
        if !events.is_empty()
            && let Some(start) = self.show_prompt()
        {
            events.insert(0, start);
        }
        events
    }

    fn map_record(&mut self, record: &Value) -> Vec<Event> {
        let kind = record
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        match kind {
            "agent_start" => {
                // Without a turn it is a run nobody here asked for: an
                // extension, or a follow-up that outlived the turn that
                // queued it.
                let started = if self.turn.is_none() {
                    vec![self.start_turn(Vec::new()).1]
                } else {
                    Vec::new()
                };
                if let Some(turn) = self.turn.as_mut() {
                    turn.running = true;
                    turn.reads_messages = true;
                }
                started
            }
            "agent_settled" => {
                let aborted = record.get("aborted").and_then(Value::as_bool) == Some(true);
                let (outcome, error) =
                    match self.turn.as_ref().and_then(|turn| turn.last_stop.clone()) {
                        _ if aborted => (TurnOutcome::Interrupted, None),
                        Some((reason, error)) if reason == "error" => {
                            (failure(error.as_deref()), error)
                        }
                        Some((reason, _)) if reason == "length" => (TurnOutcome::TokenLimit, None),
                        Some((reason, _)) if reason == "aborted" => {
                            (TurnOutcome::Interrupted, None)
                        }
                        _ => (TurnOutcome::Completed, None),
                    };
                self.complete_turn(outcome, error)
            }
            "message_start" => self.message_start(record.get("message").unwrap_or(&Value::Null)),
            "message_update" => self.message_update(record),
            "message_end" => self.message_end(record.get("message").unwrap_or(&Value::Null)),
            "tool_execution_start" => self.tool_start(record),
            "tool_execution_update" => self.tool_update(record),
            "tool_execution_end" => self.tool_end(record),
            "queue_update" => vec![Event::Queue {
                entries: self.queued_inputs(),
            }],
            "compaction_start" => vec![live_status(Some("Compacting context"))],
            "compaction_end" => {
                let mut events = vec![live_status(None)];
                if let Some(result) = record.get("result").filter(|result| result.is_object()) {
                    let before = result.get("tokensBefore").and_then(Value::as_u64);
                    let label = match before {
                        Some(before) => {
                            format!("Compacted context ({} tokens before)", group(before))
                        }
                        None => "Compacted context".to_string(),
                    };
                    events.push(self.item(
                        format!("compaction-{}", uuid::Uuid::new_v4().simple()),
                        ItemUpdate::Completed {
                            body: ItemBody::Usage { label },
                            status: ItemStatus::Completed,
                        },
                        Value::Null,
                    ));
                } else if let Some(message) = record.get("errorMessage").and_then(Value::as_str) {
                    events.push(notice(
                        NoticeLevel::Warning,
                        "pi/compaction_failed",
                        message,
                        record,
                    ));
                }
                events
            }
            "auto_retry_start" => {
                let attempt = record.get("attempt").and_then(Value::as_u64).unwrap_or(1);
                let max = record.get("maxAttempts").and_then(Value::as_u64);
                let text = match max {
                    Some(max) => format!("Retrying ({attempt}/{max})"),
                    None => format!("Retrying ({attempt})"),
                };
                vec![live_status(Some(&text))]
            }
            "auto_retry_end" => {
                let mut events = vec![live_status(None)];
                if record.get("success").and_then(Value::as_bool) == Some(false)
                    && let Some(error) = record.get("finalError").and_then(Value::as_str)
                {
                    events.push(notice(NoticeLevel::Error, "pi/retry_failed", error, record));
                }
                events
            }
            "session_info_changed" => record
                .get("name")
                .and_then(Value::as_str)
                .filter(|name| !name.trim().is_empty())
                .map(|name| {
                    vec![Event::Renamed {
                        title: name.to_string(),
                    }]
                })
                .unwrap_or_default(),
            "thinking_level_changed" => {
                self.settings.effort = record
                    .get("level")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                vec![Event::Settings {
                    effective: self.settings.clone(),
                }]
            }
            "extension_ui_request" => self.dialog_request(record),
            "extension_error" => {
                let error = record
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("an extension failed");
                vec![notice(
                    NoticeLevel::Warning,
                    "pi/extension_error",
                    error,
                    record,
                )]
            }
            // Pi's own turn boundaries and run end have no counterpart:
            // the Inline turn ends at `agent_settled`.
            "turn_start"
            | "turn_end"
            | "agent_end"
            | "entry_appended"
            | "summarization_retry_scheduled"
            | "summarization_retry_attempt_start"
            | "summarization_retry_finished"
            | "bash_execution_update" => Vec::new(),
            other => vec![Event::Notice(Notice {
                level: NoticeLevel::Info,
                code: format!("pi/{other}"),
                message: None,
                native: record.clone(),
            })],
        }
    }

    fn item(&self, id: String, update: ItemUpdate, native: Value) -> Event {
        Event::Item(Item::new(item_id(&id), self.active_turn(), update, native))
    }

    fn message_start(&mut self, message: &Value) -> Vec<Event> {
        match message.get("role").and_then(Value::as_str) {
            Some("user") => self.user_message(message),
            Some("assistant") => {
                let Some(turn) = self.turn.as_mut() else {
                    return Vec::new();
                };
                turn.messages += 1;
                self.assistant = Some(AssistantMessage {
                    id: format!("{}.m{}", turn.id, turn.messages),
                    blocks: HashMap::new(),
                });
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn user_message(&mut self, message: &Value) -> Vec<Event> {
        let text = user_text(message.get("content").unwrap_or(&Value::Null));
        let position = self
            .pending
            .iter()
            .position(|pending| pending.wire.trim() == text.trim())
            .or_else(|| {
                // Pi may expand a template or skill; fall back to the oldest
                // input that a run could be taking now.
                self.pending
                    .iter()
                    .position(|pending| pending.sent != Sent::FollowUp || self.turn.is_some())
            });
        let pending = position.and_then(|index| self.pending.remove(index));
        let id = format!(
            "{}.u{}",
            self.active_turn()
                .map(|turn| turn.to_string())
                .unwrap_or_default(),
            uuid::Uuid::new_v4().simple()
        );
        let mut events = Vec::new();
        let input = pending.as_ref().map(|pending| pending.id.clone());
        let shown = pending
            .as_ref()
            .map_or(text.clone(), |pending| pending.author.clone());
        events.push(self.item(
            id,
            ItemUpdate::Completed {
                body: ItemBody::Message {
                    role: MessageRole::User,
                    text: shown,
                    input: input.clone(),
                },
                status: ItemStatus::Completed,
            },
            Value::Null,
        ));
        if let (Some(input), Some(turn)) = (input, self.turn.as_mut()) {
            turn.consumed.push(input.clone());
            events.push(Event::Input {
                id: input,
                fact: InputFact::Consumed {
                    turn: turn.id.clone(),
                },
            });
        }
        if pending.is_some_and(|pending| pending.sent == Sent::FollowUp) {
            events.push(Event::Queue {
                entries: self.queued_inputs(),
            });
        }
        events
    }

    fn message_update(&mut self, record: &Value) -> Vec<Event> {
        let Some(update) = record.get("assistantMessageEvent") else {
            return Vec::new();
        };
        let Some(message) = self.assistant.as_mut() else {
            return Vec::new();
        };
        let index = update
            .get("contentIndex")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let kind = update
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let id = format!("{}.{}", message.id, index);
        let (item_kind, stream) = match kind {
            "text_start" | "text_delta" => (ItemKind::Message, DeltaStream::Text),
            "thinking_start" | "thinking_delta" => {
                (ItemKind::Reasoning, DeltaStream::ReasoningSummary)
            }
            _ => return Vec::new(),
        };
        let turn = self.turn.as_ref().map(|turn| turn.id.clone());
        if kind.ends_with("_start") {
            if message.blocks.contains_key(&index) {
                return Vec::new();
            }
            message.blocks.insert(index, (item_kind, String::new()));
            let body = start_body(item_kind);
            return vec![Event::Item(Item::new(
                item_id(&id),
                turn,
                ItemUpdate::Started { body },
                Value::Null,
            ))];
        }
        let delta = update
            .get("delta")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if delta.is_empty() {
            return Vec::new();
        }
        let mut events = Vec::new();
        let block = message.blocks.entry(index).or_insert_with(|| {
            events.push(Event::Item(Item::new(
                item_id(&id),
                turn.clone(),
                ItemUpdate::Started {
                    body: start_body(item_kind),
                },
                Value::Null,
            )));
            (item_kind, String::new())
        });
        block.1.push_str(delta);
        events.push(Event::Item(
            Item::new(
                item_id(&id),
                turn,
                ItemUpdate::Delta {
                    delta: ItemDelta {
                        stream,
                        index: (item_kind == ItemKind::Reasoning).then_some(0),
                        text: delta.to_string(),
                    },
                },
                Value::Null,
            )
            .with_kind(item_kind),
        ));
        events
    }

    fn message_end(&mut self, message: &Value) -> Vec<Event> {
        if message.get("role").and_then(Value::as_str) != Some("assistant") {
            return Vec::new();
        }
        let Some(state) = self.assistant.take() else {
            return Vec::new();
        };
        let stop = message
            .get("stopReason")
            .and_then(Value::as_str)
            .unwrap_or("stop")
            .to_string();
        let error = message
            .get("errorMessage")
            .and_then(Value::as_str)
            .map(str::to_string);
        let turn = self.active_turn();
        let phase = match stop.as_str() {
            "toolUse" => Some(AgentMessagePhase::Commentary),
            "stop" | "length" => Some(AgentMessagePhase::FinalAnswer),
            _ => None,
        };
        let mut events = Vec::new();
        let content = message
            .get("content")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for (index, block) in content.iter().enumerate() {
            let index = index as u64;
            let id = item_id(&format!("{}.{}", state.id, index));
            let (kind, body) = match block.get("type").and_then(Value::as_str) {
                Some("text") => {
                    let text = block
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if text.trim().is_empty() && !state.blocks.contains_key(&index) {
                        continue;
                    }
                    (
                        ItemKind::Message,
                        ItemBody::Message {
                            role: MessageRole::Assistant,
                            text: text.to_string(),
                            input: None,
                        },
                    )
                }
                Some("thinking") => {
                    let text = block
                        .get("thinking")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if text.trim().is_empty() && !state.blocks.contains_key(&index) {
                        continue;
                    }
                    (
                        ItemKind::Reasoning,
                        ItemBody::Reasoning {
                            summary: vec![text.to_string()],
                            content: Vec::new(),
                        },
                    )
                }
                _ => continue,
            };
            if !state.blocks.contains_key(&index) {
                events.push(Event::Item(Item::new(
                    id.clone(),
                    turn.clone(),
                    ItemUpdate::Started {
                        body: start_body(kind),
                    },
                    Value::Null,
                )));
            }
            let item = Item::new(
                id,
                turn.clone(),
                ItemUpdate::Completed {
                    body,
                    status: ItemStatus::Completed,
                },
                Value::Null,
            );
            events.push(Event::Item(if kind == ItemKind::Message {
                item.with_phase(phase)
            } else {
                item
            }));
        }
        if stop == "error"
            && let Some(error) = error.clone()
        {
            events.push(self.item(
                format!("{}.error", state.id),
                ItemUpdate::Completed {
                    body: ItemBody::Error { message: error },
                    status: ItemStatus::Failed,
                },
                Value::Null,
            ));
        }
        if let Some(usage) = message.get("usage").and_then(token_usage) {
            events.push(Event::Usage {
                usage: UsageUpdate {
                    last: Some(usage),
                    total: None,
                    context_window: self.context_window,
                    limits: Vec::new(),
                },
            });
        }
        if let Some(turn) = self.turn.as_mut() {
            turn.last_stop = Some((stop, error));
        }
        events
    }

    fn tool_start(&mut self, record: &Value) -> Vec<Event> {
        let Some(call) = record.get("toolCallId").and_then(Value::as_str) else {
            return Vec::new();
        };
        let name = record
            .get("toolName")
            .and_then(Value::as_str)
            .unwrap_or("tool")
            .to_string();
        let args = record.get("args").cloned().unwrap_or(Value::Null);
        let creates = name == "write"
            && args
                .get("path")
                .and_then(Value::as_str)
                .is_some_and(|path| !self.resolve(path).exists());
        let tool = ToolCall {
            name,
            args,
            creates,
        };
        let body = tool_body(&tool, None, None, self.folder.as_deref());
        self.tools.insert(call.to_string(), tool);
        vec![self.item(
            call.to_string(),
            ItemUpdate::Started { body },
            record.clone(),
        )]
    }

    fn tool_update(&mut self, record: &Value) -> Vec<Event> {
        let Some(call) = record.get("toolCallId").and_then(Value::as_str) else {
            return Vec::new();
        };
        let Some(tool) = self.tools.get(call).cloned() else {
            return Vec::new();
        };
        let output = record
            .get("partialResult")
            .map(result_text)
            .filter(|text| !text.is_empty());
        if output.is_none() {
            return Vec::new();
        }
        let body = tool_body(&tool, output, None, self.folder.as_deref());
        vec![self.item(call.to_string(), ItemUpdate::Updated { body }, Value::Null)]
    }

    fn tool_end(&mut self, record: &Value) -> Vec<Event> {
        let Some(call) = record.get("toolCallId").and_then(Value::as_str) else {
            return Vec::new();
        };
        let tool = self.tools.remove(call).unwrap_or_else(|| ToolCall {
            name: record
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string(),
            args: Value::Null,
            creates: false,
        });
        let result = record.get("result").cloned().unwrap_or(Value::Null);
        let failed = record.get("isError").and_then(Value::as_bool) == Some(true);
        let text = result_text(&result);
        let mut body = tool_body(
            &tool,
            (!text.is_empty()).then_some(text.clone()),
            Some(&result),
            self.folder.as_deref(),
        );
        if let ItemBody::Command { duration_ms, .. } = &mut body {
            *duration_ms = record.get("durationMs").and_then(Value::as_u64);
        }
        if failed && let ItemBody::Tool { error, output, .. } = &mut body {
            *error = output.take().or(Some(text));
        }
        vec![self.item(
            call.to_string(),
            ItemUpdate::Completed {
                body,
                status: if failed {
                    ItemStatus::Failed
                } else {
                    ItemStatus::Completed
                },
            },
            record.clone(),
        )]
    }

    /// A tool path as Pi resolves it: relative to the session folder.
    fn resolve(&self, path: &str) -> PathBuf {
        let path = std::path::Path::new(path);
        match &self.folder {
            Some(folder) if path.is_relative() => folder.join(path),
            _ => path.to_path_buf(),
        }
    }

    fn dialog_request(&mut self, record: &Value) -> Vec<Event> {
        let id = record
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let method = record
            .get("method")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let title = record
            .get("title")
            .and_then(Value::as_str)
            .map(str::to_string);
        let timeout = record.get("timeout").and_then(Value::as_u64);
        let kind = match method {
            "notify" => {
                let level = match record.get("notifyType").and_then(Value::as_str) {
                    Some("error") => NoticeLevel::Error,
                    Some("warning") => NoticeLevel::Warning,
                    _ => NoticeLevel::Info,
                };
                let message = record
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                return vec![notice(level, "pi/notify", message, record)];
            }
            // Terminal chrome with no Inline surface.
            "setStatus" | "setWidget" | "setTitle" | "set_editor_text" => return Vec::new(),
            "confirm" => InteractionKind::Approval {
                subject: ApprovalSubject::Other {
                    title: title.unwrap_or_else(|| "Pi asks to confirm".to_string()),
                    detail: record
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                },
                decisions: vec![
                    decision("yes", "Yes", DecisionKind::Accept, json!(true)),
                    decision("no", "No", DecisionKind::Decline, json!(false)),
                ],
            },
            "select" => {
                let options = record
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|options| {
                        options
                            .iter()
                            .filter_map(Value::as_str)
                            .map(|label| FieldOption {
                                label: label.to_string(),
                                description: None,
                                preview: None,
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                question(
                    title,
                    FieldInput::Select {
                        options,
                        multiple: false,
                        allow_other: false,
                    },
                    timeout,
                )
            }
            "input" => question(
                title,
                FieldInput::Text {
                    multiline: false,
                    default: None,
                },
                timeout,
            ),
            "editor" => question(
                title,
                FieldInput::Text {
                    multiline: true,
                    default: record
                        .get("prefill")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                },
                timeout,
            ),
            other => InteractionKind::Dialog {
                dialog: other.to_string(),
            },
        };
        let Ok(interaction) = InteractionId::new(id.clone()) else {
            return Vec::new();
        };
        if self.answered.contains(&id) {
            return Vec::new();
        }
        self.dialogs.insert(
            id,
            Dialog {
                method: method.to_string(),
            },
        );
        vec![Event::Interaction(Interaction {
            id: interaction,
            turn: self.active_turn(),
            item: None,
            parent: None,
            kind,
            native: record.clone(),
        })]
    }
}

/// How a turn that ended with an error is reported.
pub(crate) fn failure(error: Option<&str>) -> TurnOutcome {
    if error.is_some_and(looks_like_auth) {
        TurnOutcome::AuthenticationRequired
    } else {
        TurnOutcome::Failed
    }
}

/// The one field id of a Pi dialog's form.
pub(crate) const DIALOG_FIELD: &str = "value";

fn question(title: Option<String>, input: FieldInput, timeout: Option<u64>) -> InteractionKind {
    InteractionKind::Question {
        form: QuestionForm {
            title: None,
            fields: vec![FormField {
                id: FieldId::new(DIALOG_FIELD).expect("field id"),
                header: None,
                prompt: title.unwrap_or_else(|| "Pi asks".to_string()),
                input,
                required: true,
            }],
            asynchronous: false,
            auto_resolution_ms: timeout,
        },
    }
}

fn decision(id: &str, label: &str, kind: DecisionKind, native: Value) -> Decision {
    Decision {
        id: DecisionId::new(id).expect("decision id"),
        label: label.to_string(),
        kind,
        description: None,
        accepts_message: false,
        native,
    }
}

fn start_body(kind: ItemKind) -> ItemBody {
    match kind {
        ItemKind::Reasoning => ItemBody::Reasoning {
            summary: Vec::new(),
            content: Vec::new(),
        },
        _ => ItemBody::Message {
            role: MessageRole::Assistant,
            text: String::new(),
            input: None,
        },
    }
}

/// The normalized body of one Pi tool call.
fn tool_body(
    tool: &ToolCall,
    output: Option<String>,
    result: Option<&Value>,
    folder: Option<&std::path::Path>,
) -> ItemBody {
    let (name, args) = (tool.name.as_str(), &tool.args);
    let output = output.map(|text| tail(&text, MAX_OUTPUT_CHARS));
    let arg = |key: &str| args.get(key).and_then(Value::as_str).map(str::to_string);
    // Pi's file tools, shown as the exploring commands Codex reports.
    let explore = |command: String, action: CommandAction| ItemBody::Command {
        command,
        cwd: folder.map(PathBuf::from),
        actions: vec![action],
        output: output.clone(),
        exit_code: None,
        duration_ms: None,
    };
    match name {
        "read" if arg("path").is_some() => {
            let path = arg("path").unwrap_or_default();
            explore(format!("read {path}"), CommandAction::Read { path })
        }
        "grep" | "find" if arg("pattern").is_some() => {
            let pattern = arg("pattern").unwrap_or_default();
            let path = arg("path");
            explore(
                format!(
                    "{name} {pattern:?}{}",
                    path.as_deref()
                        .map(|path| format!(" {path}"))
                        .unwrap_or_default()
                ),
                CommandAction::Search {
                    query: Some(pattern),
                    path,
                },
            )
        }
        "ls" => {
            let path = arg("path");
            explore(
                format!("ls {}", path.as_deref().unwrap_or(".")),
                CommandAction::ListFiles { path },
            )
        }
        "bash" => ItemBody::Command {
            command: arg("command").unwrap_or_default(),
            cwd: folder.map(PathBuf::from),
            actions: Vec::new(),
            output,
            exit_code: result
                .and_then(|result| result.get("structuredContent"))
                .and_then(|content| content.get("exit_code"))
                .and_then(Value::as_i64)
                .and_then(|code| i32::try_from(code).ok()),
            duration_ms: None,
        },
        "edit" | "write" if arg("path").is_some() => ItemBody::FileChange {
            changes: vec![FileDiff {
                path: PathBuf::from(arg("path").unwrap_or_default()),
                change: if tool.creates {
                    FileChangeKind::Add
                } else {
                    FileChangeKind::Update { moved_to: None }
                },
                // A new file's content is its diff; `edit` reports a diff.
                diff: if tool.creates {
                    arg("content")
                } else {
                    result
                        .and_then(|result| result.get("details"))
                        .and_then(|details| details.get("diff"))
                        .and_then(Value::as_str)
                        .map(str::to_string)
                },
            }],
        },
        _ => {
            let (server, tool) = match name
                .strip_prefix("mcp__")
                .and_then(|rest| rest.split_once("__"))
            {
                Some((server, tool)) => (Some(server.to_string()), tool.to_string()),
                None => (None, name.to_string()),
            };
            ItemBody::Tool {
                name: tool,
                server,
                input: args.clone(),
                output,
                error: None,
            }
        }
    }
}

/// Text of a tool result or partial result.
pub(crate) fn result_text(result: &Value) -> String {
    result
        .get("content")
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
}

/// Text of a user message's content.
pub(crate) fn user_text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

pub(crate) fn token_usage(usage: &Value) -> Option<TokenUsage> {
    let number = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
    let total = number("totalTokens");
    if total == 0 && number("input") == 0 && number("output") == 0 {
        return None;
    }
    Some(TokenUsage {
        input: number("input") + number("cacheRead") + number("cacheWrite"),
        cached_input: number("cacheRead"),
        output: number("output"),
        reasoning: 0,
        total,
    })
}

/// A model as the catalog and settings name it: `provider/id`.
pub(crate) fn model_option(model: &Value) -> Option<DriverSettingOption> {
    let provider = model.get("provider").and_then(Value::as_str)?;
    let id = model.get("id").and_then(Value::as_str)?;
    Some(DriverSettingOption {
        value: format!("{provider}/{id}"),
        label: model
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or(id)
            .to_string(),
        description: Some(provider.to_string()),
        disabled: false,
    })
}

fn looks_like_auth(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    [
        "api key",
        "unauthorized",
        "401",
        "login",
        "authenticat",
        "credential",
    ]
    .iter()
    .any(|needle| error.contains(needle))
}

fn live_status(message: Option<&str>) -> Event {
    Event::Notice(Notice {
        level: NoticeLevel::Info,
        code: LIVE_STATUS_NOTICE.to_string(),
        message: message.map(str::to_string),
        native: Value::Null,
    })
}

fn notice(level: NoticeLevel, code: &str, message: &str, native: &Value) -> Event {
    Event::Notice(Notice {
        level,
        code: code.to_string(),
        message: Some(truncate(message, 2_000)),
        native: native.clone(),
    })
}

fn item_id(id: &str) -> ItemId {
    ItemId::new(id).unwrap_or_else(|_| {
        ItemId::new(format!(
            "pi-{}",
            uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, id.as_bytes())
        ))
        .expect("uuid item id")
    })
}

fn tail(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let mut out = String::from("…");
    out.extend(text.chars().skip(count - max_chars));
    out
}

fn group(value: u64) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

#[cfg(test)]
mod tests;

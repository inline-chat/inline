//! Delivery faults through the real runtime, work actor and SQLite ledger,
//! with only the native session scripted (from the Oct 27 independent
//! review's probes, asserting the intended behavior).

use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use inline_agent_bridge::harness::{
    Availability, AvailabilityMatrix, Catalog, CatalogFolder, CatalogScope, ChildStatus,
    ChildUpdate, DeliveryKind, Event, EventHub, EventStream, ExecutableInfo, ExecutableSource,
    HarnessFuture, HistoryEntry, HistoryRole, HistoryTurn, InputDisposition, InputFact,
    InputReceipt, LiveWork, Op, OpError, OpKind, OpOutcome, OpenError, OpenMode, OpenSpec, Origin,
    Released, RuntimeInfo, SendError, Session, SessionKey, SessionPage, SessionQuery,
};
use inline_agent_bridge::{DriverFuture, DriverSettingOption, ProviderId, TurnId};

use super::*;

mod gaps;

use crate::bridge::v2::ledger::VoiceHoldState;
use crate::bridge::v2::work::{self, OwnerCalls};

struct Cleanup {
    dir: PathBuf,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        for task in &self.tasks {
            task.abort();
        }
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct Owner;

impl OwnerCalls for Owner {
    fn connect(
        &self,
        _: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        Box::pin(async {
            Ok(proto::ConnectAgentSessionResult {
                agent_session: Some(proto::AgentSession {
                    id: 1,
                    ..Default::default()
                }),
                state: 1,
            })
        })
    }

    fn lookup(
        &self,
        _: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        Box::pin(async {
            Ok(proto::GetAgentSessionResult {
                connection: Some(proto::AgentSessionConnection {
                    agent_session: Some(proto::AgentSession {
                        id: 1,
                        ..Default::default()
                    }),
                    session_ref: "fault-session".to_owned(),
                    ..Default::default()
                }),
            })
        })
    }
}

struct FakeSession {
    key: SessionKey,
    hub: EventHub,
    sends: AtomicUsize,
    received: Mutex<Vec<Input>>,
    unknown_first: bool,
    /// Modes the work switched the session to, in order.
    modes: Mutex<Vec<String>>,
    /// Settings the work handed the open session, in order.
    settings: Mutex<Vec<SettingsChange>>,
    settings_fail: std::sync::atomic::AtomicBool,
    /// Takes a permission mode only on this model.
    mode_needs: Mutex<Option<String>>,
    /// A started turn stays live until the test ends it with [`finish`].
    turns: bool,
    /// With `turns`: whether input can join a running turn. Without, the
    /// session is scripted like ACP: no steering and no native queue.
    steers: bool,
    live: Mutex<Option<TurnId>>,
    /// Interactions the session waits on, as `live_work` reports them.
    open: Mutex<Vec<inline_agent_bridge::harness::InteractionId>>,
    /// Answers that reached the session (interaction, decision), each
    /// claimed once as a harness does.
    answers: Mutex<Vec<(String, String)>>,
    /// Background work still running, as `live_work` reports it.
    children: Mutex<Vec<inline_agent_bridge::harness::ChildRef>>,
    /// Stops that reached the session: `interrupt` or the stopped child.
    stops: Mutex<Vec<String>>,
    /// Closes itself when interrupted, as Pi does when it is stuck.
    closes_on_stop: std::sync::atomic::AtomicBool,
    /// Never confirms that a child stopped.
    children_hang: std::sync::atomic::AtomicBool,
    /// Lets the session go when asked, after writing this.
    last_words: Mutex<Option<String>>,
    /// Like Codex, answers that it will let go or stop a child, and says on
    /// the stream when it has.
    lets_go_later: std::sync::atomic::AtomicBool,
    /// With `lets_go_later`: the test says when it has.
    still_closing: std::sync::atomic::AtomicBool,
    /// It refuses to end its turn.
    stop_refused: std::sync::atomic::AtomicBool,
    /// A stop takes until the test lets it end.
    slow_stop: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    /// Input it took into the running turn and drops unread when that turn is
    /// interrupted, as Codex does.
    unread: Mutex<Vec<InputId>>,
    /// The next answer comes back as this input.
    follow_up: Mutex<Option<String>>,
    /// It takes no input.
    refuses: std::sync::atomic::AtomicBool,
    /// It has to be opened again before the next input.
    reopen_first: std::sync::atomic::AtomicBool,
    /// Turns it will start by itself: "scheduled wakeup", or a job's times.
    wakeups: Mutex<Vec<String>>,
    /// Every operation that reached the session, in order.
    ops: Mutex<Vec<OpKind>>,
    /// What it was asked to review.
    reviews: Mutex<Vec<inline_agent_bridge::harness::ReviewTarget>>,
    /// Every answer to an interaction, whole.
    responses: Mutex<Vec<inline_agent_bridge::harness::InteractionResponse>>,
    /// Like Claude, says that a turn runs only after it took its input: the
    /// test starts it with `turn_started`.
    starts_later: std::sync::atomic::AtomicBool,
    /// Its running turn takes nothing in, as when Codex shortens its history.
    takes_nothing: std::sync::atomic::AtomicBool,
    /// Its process is gone.
    ended: std::sync::atomic::AtomicBool,
}

impl FakeSession {
    /// A turn-tracking send, shaped like the ACP harness's.
    fn send_turns(&self, n: usize, input: Input) -> Result<InputReceipt, SendError> {
        let mut live = self.live.lock().unwrap();
        let disposition = match (&input.delivery, live.clone()) {
            (Delivery::Turn, Some(active)) => return Err(SendError::Busy { active }),
            (_, Some(active)) if self.takes_nothing.load(Ordering::SeqCst) => {
                return Err(SendError::Busy { active });
            }
            (Delivery::Turn, None) => {
                let turn = TurnId::new(format!("turn-{n}")).unwrap();
                if !self.starts_later.load(Ordering::SeqCst) {
                    *live = Some(turn.clone());
                }
                InputDisposition::Started { turn }
            }
            (_, _) if !self.steers => {
                return Err(SendError::Unavailable(Availability::unavailable(
                    "this agent cannot be steered mid-turn",
                )));
            }
            (Delivery::Steer { expected_turn, .. }, active)
                if active.as_ref() != Some(expected_turn) =>
            {
                return Err(SendError::TurnMismatch { active });
            }
            (Delivery::Steer { expected_turn, .. }, _) => InputDisposition::Steered {
                turn: expected_turn.clone(),
            },
            (Delivery::Queue, _) => InputDisposition::Queued { entry: None },
            (Delivery::Passive, _) => InputDisposition::Absorbed,
        };
        drop(live);
        self.received.lock().unwrap().push(input.clone());
        Ok(InputReceipt {
            input: input.id,
            disposition,
            native: serde_json::Value::Null,
            acceptance: Default::default(),
        })
    }
}

impl Session for FakeSession {
    fn key(&self) -> &SessionKey {
        &self.key
    }

    fn availability(&self) -> AvailabilityMatrix {
        let matrix =
            AvailabilityMatrix::default().with_op(OpKind::SettingsThread, Availability::Supported);
        DeliveryKind::ALL
            .into_iter()
            .fold(matrix, |matrix, kind| {
                let supported =
                    self.steers || matches!(kind, DeliveryKind::Turn | DeliveryKind::Passive);
                matrix.with_delivery(
                    kind,
                    if supported {
                        Availability::Supported
                    } else {
                        Availability::unavailable("this agent cannot be steered mid-turn")
                    },
                )
            })
            .with_op(
                inline_agent_bridge::harness::OpKind::StopChild,
                Availability::Supported,
            )
    }

    fn events(&self) -> EventStream {
        self.hub.subscribe()
    }

    fn send<'a>(&'a self, input: Input) -> HarnessFuture<'a, InputReceipt, SendError> {
        Box::pin(async move {
            let n = self.sends.fetch_add(1, Ordering::SeqCst);
            if self.unknown_first && n == 0 {
                return Err(SendError::Unknown("the reply was lost".into()));
            }
            if self.refuses.load(Ordering::SeqCst) {
                return Err(SendError::Rejected("not now".into()));
            }
            if self.turns {
                return self.send_turns(n, input);
            }
            self.received.lock().unwrap().push(input.clone());
            Ok(InputReceipt {
                input: input.id,
                disposition: InputDisposition::Started {
                    turn: TurnId::new(format!("turn-{n}")).unwrap(),
                },
                native: serde_json::Value::Null,
                acceptance: Default::default(),
            })
        })
    }

    fn control<'a>(&'a self, op: Op) -> HarnessFuture<'a, OpOutcome, OpError> {
        self.ops.lock().unwrap().push(op.kind());
        if let Op::Review { target } = &op {
            self.reviews.lock().unwrap().push(target.clone());
        }
        if let Op::Answer { response, .. } = &op {
            self.responses.lock().unwrap().push(response.clone());
        }
        if let Op::Mode { mode } = &op {
            if self.settings_fail.load(Ordering::SeqCst) {
                return Box::pin(async { Err(OpError::Rejected("busy".into())) });
            }
            self.modes.lock().unwrap().push(mode.as_str().to_owned());
            self.hub.emit(in_mode(mode.as_str()));
        }
        if let Op::Settings { change, .. } = &op {
            if self.settings_fail.load(Ordering::SeqCst) {
                return Box::pin(async { Err(OpError::Rejected("busy".into())) });
            }
            let mut settings = self.settings.lock().unwrap();
            let needs = self.mode_needs.lock().unwrap().clone();
            let on = settings.iter().rev().find_map(|had| had.model.clone());
            if change.permission_mode.is_some() && needs.is_some() && needs != on {
                return Box::pin(async { Err(OpError::Rejected("not on this model".into())) });
            }
            settings.push(change.clone());
        }
        match &op {
            // As Codex, which keeps its queue after a stop.
            Op::Interrupt {
                cancel_queued: true,
            } => {
                let refused = OpError::Unavailable(self.availability().op(op.kind()));
                return Box::pin(async move { Err(refused) });
            }
            Op::Interrupt { .. } if self.stop_refused.load(Ordering::SeqCst) => {
                return Box::pin(async { Err(OpError::Rejected("the server is busy".into())) });
            }
            Op::Interrupt { .. } => {
                self.stops.lock().unwrap().push("interrupt".to_owned());
                // As Claude: jobs stay.
                let mut wakeups = self.wakeups.lock().unwrap();
                wakeups.retain(|wakeup| wakeup != "scheduled wakeup");
                drop(wakeups);
                if let Some(end) = self.slow_stop.lock().unwrap().clone() {
                    return Box::pin(async move {
                        end.acquire().await.unwrap().forget();
                        Ok(OpOutcome::accepted())
                    });
                }
                let unread = std::mem::take(&mut *self.unread.lock().unwrap());
                if !unread.is_empty() {
                    let turn = self.live.lock().unwrap().take().expect("a turn runs");
                    for id in unread.into_iter().rev() {
                        let fact = InputFact::Unread;
                        self.hub.emit(Event::Input { id, fact });
                    }
                    self.hub.emit(Event::Turn {
                        turn,
                        phase: inline_agent_bridge::harness::TurnPhase::Completed {
                            outcome: inline_agent_bridge::TurnOutcome::Interrupted,
                            inputs_consumed: Vec::new(),
                            error: None,
                            duration_ms: None,
                        },
                    });
                }
                if self.closes_on_stop.load(Ordering::SeqCst) {
                    self.live.lock().unwrap().take();
                    self.hub.emit(Event::State {
                        state: inline_agent_bridge::harness::RunState::Released,
                    });
                }
            }
            Op::StopChild { child } => {
                self.stops
                    .lock()
                    .unwrap()
                    .push(child.id.as_str().to_owned());
                if self.children_hang.load(Ordering::SeqCst) {
                    return Box::pin(std::future::pending());
                }
                if !self.lets_go_later.load(Ordering::SeqCst) {
                    self.children
                        .lock()
                        .unwrap()
                        .retain(|running| running.id != child.id);
                }
            }
            _ => {}
        }
        if let Op::Answer {
            interaction,
            response,
            ..
        } = &op
        {
            let mut answers = self.answers.lock().unwrap();
            if answers.iter().any(|(id, _)| id == interaction.as_str()) {
                return Box::pin(async { Err(OpError::InteractionNotPending) });
            }
            let decision = match response {
                inline_agent_bridge::harness::InteractionResponse::Decision {
                    decision, ..
                } => decision.as_str().to_owned(),
                inline_agent_bridge::harness::InteractionResponse::Cancel => "(cancel)".to_owned(),
                _ => "(answers)".to_owned(),
            };
            answers.push((interaction.as_str().to_owned(), decision));
            if let Some(text) = self.follow_up.lock().unwrap().take() {
                let native = serde_json::json!({ "follow_up": text });
                return Box::pin(async move { Ok(OpOutcome::Accepted { native }) });
            }
        }
        Box::pin(async { Ok(OpOutcome::accepted()) })
    }

    fn reopen_first(&self) -> bool {
        self.reopen_first.load(Ordering::SeqCst)
    }

    fn has_ended(&self) -> bool {
        self.ended.load(Ordering::SeqCst)
    }

    fn live_work(&self) -> LiveWork {
        LiveWork {
            turn: self.live.lock().unwrap().clone(),
            interactions: self.open.lock().unwrap().clone(),
            children: self.children.lock().unwrap().clone(),
            wakeups: self.wakeups.lock().unwrap().clone(),
            ..LiveWork::default()
        }
    }

    fn release<'a>(&'a self) -> HarnessFuture<'a, Released, OpError> {
        Box::pin(async {
            let Some(text) = self.last_words.lock().unwrap().take() else {
                return Err(OpError::Rejected("not in these tests".into()));
            };
            self.live.lock().unwrap().take();
            self.hub.emit(said("last-words", &text));
            let mut outcome = inline_agent_bridge::harness::ReleaseOutcome::NativeReleased;
            if self.lets_go_later.load(Ordering::SeqCst) {
                outcome = inline_agent_bridge::harness::ReleaseOutcome::Unsubscribed;
                if !self.still_closing.load(Ordering::SeqCst) {
                    self.hub.emit(Event::State {
                        state: inline_agent_bridge::harness::RunState::Released,
                    });
                }
            }
            Ok(Released {
                key: self.key.clone(),
                outcome,
            })
        })
    }
}

/// The agent's word on the permission mode it is in, as Claude Code gives it
/// with every change.
fn in_mode(mode: &str) -> Event {
    Event::Settings {
        effective: inline_agent_bridge::harness::EffectiveSettings {
            permission_mode: Some(mode.to_owned()),
            ..Default::default()
        },
    }
}

/// A finished text of the main agent.
fn said(id: &str, text: &str) -> Event {
    use inline_agent_bridge::harness::{Item, ItemBody, ItemId, ItemStatus, ItemUpdate};
    Event::Item(Item::new(
        ItemId::new(id).unwrap(),
        None,
        ItemUpdate::Completed {
            body: ItemBody::Message {
                role: inline_agent_bridge::harness::MessageRole::Assistant,
                text: text.to_owned(),
                input: None,
            },
            status: ItemStatus::Completed,
        },
        serde_json::Value::Null,
    ))
}

/// A command of the main agent that starts.
fn runs(id: &str, command: &str) -> Event {
    use inline_agent_bridge::harness::{Item, ItemBody, ItemId, ItemUpdate};
    Event::Item(Item::new(
        ItemId::new(id).unwrap(),
        None,
        ItemUpdate::Started {
            body: ItemBody::Command {
                command: command.to_owned(),
                cwd: None,
                actions: Vec::new(),
                output: None,
                exit_code: None,
                duration_ms: None,
            },
        },
        serde_json::Value::Null,
    ))
}

/// More output of a command that runs.
fn prints(id: &str, text: &str) -> Event {
    use inline_agent_bridge::harness::{DeltaStream, Item, ItemDelta, ItemId, ItemUpdate};
    Event::Item(
        Item::new(
            ItemId::new(id).unwrap(),
            None,
            ItemUpdate::Delta {
                delta: ItemDelta {
                    stream: DeltaStream::Output,
                    index: None,
                    text: text.to_owned(),
                },
            },
            serde_json::Value::Null,
        )
        .with_kind(inline_agent_bridge::harness::ItemKind::Command),
    )
}

/// What the bot posted: each message's text as last edited, by ID, and
/// every edit in order.
#[derive(Default)]
struct Posted {
    messages: std::collections::BTreeMap<i64, String>,
    edits: Vec<String>,
    /// Nothing gets through while set.
    offline: bool,
    /// Messages arrive, and nobody hears that they did.
    answers_lost: bool,
    /// Rows of an opened session's conversation, in the order they came.
    history: Vec<String>,
    blocks: std::collections::BTreeMap<i64, Option<proto::BlockContent>>,
    /// Each message's buttons as last sent; none once they were cleared.
    buttons: std::collections::BTreeMap<i64, Vec<(String, Vec<u8>)>>,
    /// Which message each one answers.
    replies: HashMap<i64, i64>,
    /// Each message's random ID, and the ID it got.
    sent: HashMap<i64, i64>,
    /// The run states reported to Inline, in order.
    states: Vec<proto::AgentSessionState>,
    /// Next messages put in someone's composer: for whom, and the text.
    suggested: Vec<(i64, String)>,
}

impl Posted {
    fn set_buttons(&mut self, message: i64, actions: Option<proto::MessageActions>) {
        let Some(actions) = actions else { return };
        let buttons = actions
            .rows
            .into_iter()
            .flat_map(|row| row.actions)
            .map(|action| match action.action {
                Some(proto::message_action::Action::Callback(callback)) => {
                    (action.text, callback.data)
                }
                Some(proto::message_action::Action::OpenUrl(open)) => {
                    (action.text, open.url.into_bytes())
                }
                Some(proto::message_action::Action::CopyText(copy)) => {
                    (action.text, copy.text.into_bytes())
                }
                Some(proto::message_action::Action::OpenLink(link)) => {
                    let message = link.message_id.unwrap_or_default();
                    (action.text, message.to_string().into_bytes())
                }
                other => panic!("not a button of ours: {other:?}"),
            })
            .collect();
        self.buttons.insert(message, buttons);
    }

    /// The one message that has buttons, and their labels.
    fn card(&self) -> (i64, Vec<String>) {
        let mut open = self.buttons.iter().filter(|(_, it)| !it.is_empty());
        let (message, buttons) = open.next().expect("a message with buttons");
        assert!(open.next().is_none(), "{:?}", self.messages);
        let labels = buttons.iter().map(|(label, _)| label.clone());
        (*message, labels.collect())
    }

    fn has_buttons(&self) -> bool {
        self.buttons.values().any(|buttons| !buttons.is_empty())
    }

    fn containing(&self, text: &str) -> usize {
        self.messages
            .values()
            .filter(|message| message.contains(text))
            .count()
    }
}

/// Takes every message the bot posts, edits or deletes, as Inline does.
fn record_posts(backend: &inline_client::InMemoryBackend) -> Arc<Mutex<Posted>> {
    let posted = Arc::new(Mutex::new(Posted::default()));
    record_posts_in(backend, posted.clone());
    posted
}

/// The same, for a bridge that starts again in a chat that has messages.
fn record_posts_in(backend: &inline_client::InMemoryBackend, kept: Arc<Mutex<Posted>>) {
    backend.handle_rpc(move |_, input| {
        let mut posted = kept.lock().unwrap();
        let result = match input {
            _ if posted.offline => Err(inline_client::BackendError::new(
                inline_client::ClientErrorCategory::Network,
                "offline",
            )),
            proto::rpc_call::Input::SendMessage(send) => {
                let new = 5_000 + posted.messages.len() as i64 + posted.edits.len() as i64;
                // Never one that a deleted message had.
                let last = posted.sent.values().max();
                let new = last.map_or(new, |last| new.max(last + 1));
                let random_id = send.random_id.unwrap_or_default();
                // A repeated send is the same message, as Inline has it.
                let known = posted.sent.get(&random_id).copied();
                let id = known.unwrap_or(new);
                if known.is_none() {
                    posted.sent.insert(random_id, id);
                    posted.messages.insert(id, send.message.unwrap_or_default());
                    posted.blocks.insert(id, send.block_content);
                    posted.set_buttons(id, send.actions);
                    if let Some(to) = send.reply_to_msg_id {
                        posted.replies.insert(id, to);
                    }
                }
                if posted.answers_lost {
                    let lost = inline_client::ClientErrorCategory::Network;
                    let lost = inline_client::BackendError::new(lost, "lost");
                    return Box::pin(async move { Err(lost) });
                }
                Ok(proto::rpc_result::Result::SendMessage(
                    proto::SendMessageResult {
                        updates: vec![proto::Update {
                            update: Some(proto::update::Update::UpdateMessageId(
                                proto::UpdateMessageId {
                                    message_id: id,
                                    random_id: send.random_id.unwrap_or_default(),
                                },
                            )),
                            ..Default::default()
                        }],
                        ..Default::default()
                    },
                ))
            }
            proto::rpc_call::Input::EditMessage(edit) => {
                posted.edits.push(edit.text.clone());
                posted.messages.insert(edit.message_id, edit.text);
                posted.blocks.insert(edit.message_id, edit.block_content);
                posted.set_buttons(edit.message_id, edit.actions);
                Ok(proto::rpc_result::Result::EditMessage(Default::default()))
            }
            // Only what the bot posted: the rest is not kept here.
            proto::rpc_call::Input::GetMessages(get)
                if get
                    .message_ids
                    .iter()
                    .any(|id| posted.messages.contains_key(id)) =>
            {
                let found = get.message_ids.into_iter().filter_map(|id| {
                    Some(proto::Message {
                        id,
                        from_id: 2,
                        message: Some(posted.messages.get(&id)?.clone()),
                        block_content: posted.blocks.get(&id).cloned().flatten(),
                        ..Default::default()
                    })
                });
                let messages = found.collect();
                Ok(proto::rpc_result::Result::GetMessages(
                    proto::GetMessagesResult {
                        messages,
                        ..Default::default()
                    },
                ))
            }
            proto::rpc_call::Input::DeleteMessages(delete) => {
                for id in delete.message_ids {
                    posted.messages.remove(&id);
                }
                Ok(proto::rpc_result::Result::DeleteMessages(Default::default()))
            }
            proto::rpc_call::Input::UpdateAgentSessionState(update) => {
                posted.states.extend(update.state);
                Ok(proto::rpc_result::Result::UpdateAgentSessionState(
                    Default::default(),
                ))
            }
            proto::rpc_call::Input::SendComposeSuggestion(next) => {
                posted.suggested.push((next.user_id, next.text));
                Ok(proto::rpc_result::Result::SendComposeSuggestion(
                    Default::default(),
                ))
            }
            proto::rpc_call::Input::SyncAgentSessionMessages(sync) => {
                let mut messages = Vec::new();
                for (index, row) in sync.messages.into_iter().enumerate() {
                    posted.history.push(match row.operation {
                        Some(proto::agent_session_message_sync::Operation::Upsert(upsert)) => {
                            upsert.text
                        }
                        other => format!("{other:?}"),
                    });
                    messages.push(proto::AgentSessionMessageSyncResult {
                        index: index as i32,
                        state: proto::AgentSessionMessageSyncState::Created as i32,
                        message_id: Some(9_000 + posted.history.len() as i64),
                        current_revision_ref: None,
                    });
                }
                Ok(proto::rpc_result::Result::SyncAgentSessionMessages(
                    proto::SyncAgentSessionMessagesResult { messages },
                ))
            }
            _ => Err(inline_client::BackendError::new(
                inline_client::ClientErrorCategory::Network,
                "offline",
            )),
        };
        Box::pin(async move { result })
    });
}

struct FakeHarness {
    session: Arc<FakeSession>,
    opened: Mutex<Vec<OpenSpec>>,
    /// Folders the harness knows, as Codex lists its projects.
    folders: Mutex<Vec<CatalogFolder>>,
    /// Sessions a resume does not find.
    missing: Mutex<Vec<String>>,
    /// It can't copy a session now.
    no_copies: std::sync::atomic::AtomicBool,
    /// How long it takes to open a session.
    opens_in: Mutex<Duration>,
    /// How many opens got to their end.
    opens_done: AtomicUsize,
    /// A start goes on when nobody waits for it any more, as Codex's does.
    starts_go_on: std::sync::atomic::AtomicBool,
    /// Another client has the session open.
    elsewhere: std::sync::atomic::AtomicBool,
    /// It was told of another account.
    signed_in: std::sync::atomic::AtomicBool,
    /// When set, opening waits for a permit: an agent that starts slowly.
    opens_slowly: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    catalog_scopes: Mutex<Vec<CatalogScope>>,
    together: std::sync::atomic::AtomicBool,
    models: Mutex<Vec<inline_agent_bridge::DriverModelOption>>,
    commands: Mutex<HashMap<PathBuf, Vec<inline_agent_bridge::DriverCommand>>>,
    /// When set, each listing waits for a permit: a slow harness.
    catalog_gate: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    /// Listings fail while set.
    catalog_fails: std::sync::atomic::AtomicBool,
    /// What the session's own app shows of it. `None` when this harness
    /// cannot read sessions.
    history: Mutex<Option<Vec<HistoryTurn>>>,
}

impl HarnessDriver for FakeHarness {
    fn opens_ahead(&self) -> bool {
        true
    }

    fn open_ends_when_dropped(&self) -> bool {
        !self.starts_go_on.load(Ordering::SeqCst)
    }

    fn signed_in(&self) {
        self.signed_in
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    fn describe(&self) -> RuntimeInfo {
        RuntimeInfo {
            provider: ProviderId::new("claude").unwrap(),
            executable: ExecutableInfo {
                path: PathBuf::from("/fault-claude"),
                source: ExecutableSource::User,
                version: None,
                sha256: None,
                other_installs: vec![],
            },
            driver_version: "faults".into(),
            health: RuntimeHealth::Ready,
            manifest: None,
        }
    }

    fn settings_go_together(&self) -> bool {
        self.together.load(Ordering::SeqCst)
    }

    fn catalog<'a>(&'a self, scope: CatalogScope) -> DriverFuture<'a, Catalog> {
        Box::pin(async move {
            let gate = self.catalog_gate.lock().unwrap().clone();
            if let Some(gate) = gate {
                gate.acquire().await.unwrap().forget();
            }
            if self.catalog_fails.load(Ordering::SeqCst) {
                self.catalog_scopes.lock().unwrap().push(scope);
                return Err(inline_agent_bridge::DriverError::Unavailable(
                    "plugins did not finish activating".into(),
                ));
            }
            let commands = scope
                .folder
                .as_ref()
                .and_then(|folder| self.commands.lock().unwrap().get(folder).cloned())
                .unwrap_or_default();
            self.catalog_scopes.lock().unwrap().push(scope);
            Ok(Catalog {
                commands,
                models: self.models.lock().unwrap().clone(),
                permission_modes: vec![DriverSettingOption {
                    value: "plan".into(),
                    label: "Plan".into(),
                    description: None,
                    disabled: false,
                }],
                folders: self.folders.lock().unwrap().clone(),
                ..Default::default()
            })
        })
    }

    fn sessions<'a>(&'a self, _: SessionQuery) -> DriverFuture<'a, SessionPage> {
        Box::pin(async { Ok(Default::default()) })
    }

    fn session_updated_at<'a>(&'a self, _: &'a ProviderSessionId) -> DriverFuture<'a, Option<i64>> {
        let readable = self.history.lock().unwrap().is_some();
        Box::pin(async move { Ok(readable.then_some(1_700_000_000)) })
    }

    fn history<'a>(
        &'a self,
        _: &'a ProviderSessionId,
        _: Option<&'a Path>,
    ) -> DriverFuture<'a, Vec<HistoryTurn>> {
        let turns = self.history.lock().unwrap().clone();
        Box::pin(async move {
            turns.ok_or(inline_agent_bridge::DriverError::Unsupported(
                "session history",
            ))
        })
    }

    fn open<'a>(&'a self, spec: OpenSpec) -> HarnessFuture<'a, Arc<dyn Session>, OpenError> {
        let missing = matches!(&spec.mode, OpenMode::Resume { session } | OpenMode::Fork { session, .. }
            if self.missing.lock().unwrap().iter().any(|id| id == session.as_str()));
        let fails =
            matches!(spec.mode, OpenMode::Fork { .. }) && self.no_copies.load(Ordering::SeqCst);
        self.opened.lock().unwrap().push(spec);
        let opens_in = *self.opens_in.lock().unwrap();
        Box::pin(async move {
            if fails {
                return Err(OpenError::Driver(
                    inline_agent_bridge::DriverError::Unavailable("the answer was too long".into()),
                ));
            }
            let gate = self.opens_slowly.lock().unwrap().clone();
            if let Some(gate) = gate {
                gate.acquire().await.unwrap().forget();
            }
            if !opens_in.is_zero() {
                tokio::time::sleep(opens_in).await;
            }
            self.opens_done.fetch_add(1, Ordering::SeqCst);
            if missing {
                return Err(OpenError::NotFound);
            }
            if self.elsewhere.load(Ordering::SeqCst) {
                return Err(OpenError::HeldElsewhere(
                    inline_agent_bridge::harness::HeldBy {
                        surface: inline_agent_bridge::harness::HeldSurface::Terminal,
                        detail: None,
                    },
                ));
            }
            Ok(self.session.clone() as Arc<dyn Session>)
        })
    }
}

fn runtime(cleanup: &mut Cleanup, harness: Arc<FakeHarness>) -> Runtime {
    runtime_on(cleanup, harness, inline_client::InMemoryBackend::new())
}

fn runtime_on(
    cleanup: &mut Cleanup,
    harness: Arc<FakeHarness>,
    backend: inline_client::InMemoryBackend,
) -> Runtime {
    let built = InlineClient::builder().backend(backend).build();
    cleanup.tasks.push(tokio::spawn(built.runner.run()));
    Runtime::new(
        V2Config {
            vocabulary: Vocabulary::Claude,
            acp: false,
            agent_name: "Fault".into(),
            installation_id: "faults".into(),
            owner_user_id: 1,
            bot_user_id: 2,
            bot_username: "fault_bot".into(),
            dm_chat_id: 9,
            folder: cleanup.dir.clone(),
            machine_label: "faults".into(),
            executable_path: None,
            accept_messages_after: 0,
            allowlist: vec![],
            ledger_path: cleanup.dir.join("ledger.sqlite"),
            attachments_dir: cleanup.dir.join("media"),
        },
        built.client,
        Arc::new(Owner),
        harness,
        None,
    )
    .unwrap()
}

fn fixture(unknown_first: bool) -> (Runtime, Arc<FakeHarness>, Cleanup) {
    session_fixture(unknown_first, false, true)
}

fn session_fixture(
    unknown_first: bool,
    turns: bool,
    steers: bool,
) -> (Runtime, Arc<FakeHarness>, Cleanup) {
    session_fixture_on(
        unknown_first,
        turns,
        steers,
        inline_client::InMemoryBackend::new(),
    )
}

fn session_fixture_on(
    unknown_first: bool,
    turns: bool,
    steers: bool,
    backend: inline_client::InMemoryBackend,
) -> (Runtime, Arc<FakeHarness>, Cleanup) {
    let dir = std::env::temp_dir().join(format!("inline-v2-faults-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let mut cleanup = Cleanup { dir, tasks: vec![] };
    let key = SessionKey {
        provider: ProviderId::new("claude").unwrap(),
        session: ProviderSessionId::new("fault-session").unwrap(),
    };
    let session = Arc::new(FakeSession {
        hub: EventHub::new(key.clone(), 32),
        key,
        sends: AtomicUsize::new(0),
        received: Mutex::new(Vec::new()),
        unknown_first,
        modes: Mutex::new(Vec::new()),
        settings: Mutex::new(Vec::new()),
        settings_fail: std::sync::atomic::AtomicBool::new(false),
        mode_needs: Mutex::new(None),
        turns,
        steers,
        live: Mutex::new(None),
        open: Mutex::new(Vec::new()),
        answers: Mutex::new(Vec::new()),
        children: Mutex::new(Vec::new()),
        stops: Mutex::new(Vec::new()),
        closes_on_stop: Default::default(),
        children_hang: Default::default(),
        last_words: Mutex::new(None),
        lets_go_later: Default::default(),
        still_closing: Default::default(),
        stop_refused: Default::default(),
        slow_stop: Mutex::new(None),
        unread: Mutex::new(Vec::new()),
        follow_up: Mutex::new(None),
        refuses: Default::default(),
        reopen_first: Default::default(),
        wakeups: Default::default(),
        ops: Mutex::new(Vec::new()),
        reviews: Mutex::new(Vec::new()),
        responses: Mutex::new(Vec::new()),
        starts_later: Default::default(),
        takes_nothing: Default::default(),
        ended: Default::default(),
    });
    let harness = Arc::new(FakeHarness {
        session,
        opened: Mutex::new(vec![]),
        folders: Mutex::new(vec![]),
        missing: Mutex::new(vec![]),
        no_copies: std::sync::atomic::AtomicBool::new(false),
        opens_in: Mutex::new(Duration::ZERO),
        opens_done: AtomicUsize::new(0),
        starts_go_on: Default::default(),
        elsewhere: Default::default(),
        signed_in: Default::default(),
        opens_slowly: Mutex::new(None),
        catalog_scopes: Mutex::new(vec![]),
        together: false.into(),
        models: Mutex::new(vec![]),
        commands: Mutex::new(HashMap::new()),
        catalog_gate: Mutex::new(None),
        catalog_fails: std::sync::atomic::AtomicBool::new(false),
        history: Mutex::new(None),
    });
    (
        runtime_on(&mut cleanup, harness.clone(), backend),
        harness,
        cleanup,
    )
}

fn input(runtime: &Runtime, message: i64) -> (String, Command) {
    let id = input_id(2, 9, message, "direct");
    runtime.agent.ledger.begin(&id, 9, message, 1).unwrap();
    let input = InputId::new(id.clone()).unwrap();
    (
        id,
        Command::Input {
            input: Box::new(Input {
                id: input.clone(),
                content: InputContent::text("a task"),
                origin: Origin::Owner { user: UserId(1) },
                delivery: Delivery::Turn,
            }),
            pending: PendingInput {
                id: input,
                sender: UserId(1),
                required: Operation::StartWork,
            },
            message_id: message,
            answer_reply: false,
            reply_to: None,
        },
    )
}

fn state(runtime: &Runtime, id: &str) -> Option<InputState> {
    runtime
        .agent
        .ledger
        .get(id)
        .unwrap()
        .map(|record| record.state)
}

async fn until(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(3), async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("no progress");
}

fn spawn_work(runtime: &Runtime, cleanup: &mut Cleanup) -> crate::bridge::v2::work::CommandSender {
    let handle = work::spawn(
        runtime.agent.clone(),
        9,
        Known {
            agent_session_id: Some(1),
            native: Some(ProviderSessionId::new("fault-session").unwrap()),
            from_v1: false,
            fork_from: None,
            fork_at: None,
        },
        OutputMode::Detailed,
        SettingsChange::default(),
    );
    cleanup.tasks.push(handle.task);
    handle.tx
}

#[tokio::test]
async fn first_delivery_of_an_edited_agent_handoff_runs_once() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime
        .agent
        .names
        .remember(1, "Allowed agent".into())
        .await;
    runtime.loop_roots.insert(9, 9);
    let mut message = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(35),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        reply_to_message_id: None,
        transaction: None,
        content: inline_client::MessageContent::Text {
            text: "@Fault handle this".into(),
        },
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(true),
            revision: Some(4),
            entities: vec![inline_client::MessageEntityRecord {
                kind: "TYPE_MENTION".into(),
                offset: 0,
                length: 6,
                user_id: Some(InlineId::new(2)),
                agent_id: None,
                group_id: None,
                chat_id: None,
                value: None,
            }],
            ..Default::default()
        },
    };
    runtime.on_message(&message).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    message.metadata.revision = Some(5);
    runtime.on_message(&message).await.unwrap();
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 1);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn an_observed_agent_reply_edited_into_a_handoff_runs_once() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime
        .agent
        .names
        .remember(1, "Allowed agent".into())
        .await;
    runtime.loop_roots.insert(9, 9);
    let mut message = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(36),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        reply_to_message_id: None,
        transaction: None,
        content: inline_client::MessageContent::Text {
            text: "Thinking".into(),
        },
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(true),
            ..Default::default()
        },
    };
    // A streamed reply starts unaddressed and is only observed.
    runtime.on_message(&message).await.unwrap();
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    // Its final edit hands off to this agent.
    message.content = inline_client::MessageContent::Text {
        text: "@Fault handle this".into(),
    };
    message.metadata.revision = Some(1);
    message.metadata.entities = vec![inline_client::MessageEntityRecord {
        kind: "TYPE_MENTION".into(),
        offset: 0,
        length: 6,
        user_id: Some(InlineId::new(2)),
        agent_id: None,
        group_id: None,
        chat_id: None,
        value: None,
    }];
    runtime.on_message(&message).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    message.metadata.revision = Some(2);
    runtime.on_message(&message).await.unwrap();
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 1);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn replayed_agent_progress_does_not_invoke_or_exhaust_the_loop_guard() {
    let (mut runtime, harness, _cleanup) = fixture(false);
    runtime.agent.names.remember(3, "Other agent".into()).await;
    runtime.loop_roots.insert(9, 9);
    let mut message = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(35),
        sender_id: InlineId::new(3),
        timestamp: 1,
        is_outgoing: false,
        content: inline_client::MessageContent::Text {
            text: "@Fault Working".into(),
        },
        reply_to_message_id: None,
        transaction: None,
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(true),
            ..Default::default()
        },
    };
    for revision in 1..=100 {
        message.metadata.revision = Some(revision);
        tokio::time::timeout(Duration::from_millis(200), runtime.on_message(&message))
            .await
            .expect("edits must not wait on the native session")
            .unwrap();
    }
    assert!(runtime.works.is_empty());
    assert!(harness.opened.lock().unwrap().is_empty());
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    assert!(matches!(
        runtime.loop_guards.record(9, true),
        LoopVerdict::Allowed { .. }
    ));
}

#[tokio::test]
async fn a_refused_agent_mention_streamed_in_many_edits_takes_one_loop_hop() {
    let backend = inline_client::InMemoryBackend::new();
    // Inline says nobody else may use the agent.
    threads(&backend, &[]);
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
    runtime
        .agent
        .names
        .remember(1, "Allowed agent".into())
        .await;
    runtime.agent.names.remember(3, "Other agent".into()).await;
    runtime.loop_roots.insert(9, 9);
    let mention = inline_client::MessageEntityRecord {
        kind: "TYPE_MENTION".into(),
        offset: 0,
        length: 6,
        user_id: Some(InlineId::new(2)),
        agent_id: None,
        group_id: None,
        chat_id: None,
        value: None,
    };
    let mut refused = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(40),
        sender_id: InlineId::new(3),
        timestamp: 1,
        is_outgoing: false,
        reply_to_message_id: None,
        transaction: None,
        content: inline_client::MessageContent::Text {
            text: "@Fault working".into(),
        },
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(true),
            entities: vec![mention.clone()],
            ..Default::default()
        },
    };
    // An agent without access mentions this one in progress it streams in
    // more edits than the loop cap allows hops.
    for revision in 1..=90 {
        refused.metadata.revision = Some(revision);
        runtime.on_message(&refused).await.unwrap();
    }
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    assert_eq!(
        runtime.loop_guards.guard(9).map(|guard| guard.hops()),
        Some(1)
    );
    // A later handoff from an agent with access still runs.
    let handoff = MessageRecord {
        message_id: InlineId::new(41),
        sender_id: InlineId::new(1),
        content: inline_client::MessageContent::Text {
            text: "@Fault handle this".into(),
        },
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(true),
            entities: vec![mention],
            ..Default::default()
        },
        ..refused.clone()
    };
    runtime.on_message(&handoff).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// A fetched user without a name is kept as "user N" (one lookup, not one
/// per message), and a real name seen later replaces only that placeholder.
#[tokio::test]
async fn a_user_without_a_name_is_remembered_until_a_name_turns_up() {
    let (runtime, _harness, _cleanup) = fixture(false);
    let names = &runtime.agent.names;
    names
        .learn(&proto::User {
            id: 7,
            bot: Some(true),
            ..Default::default()
        })
        .await;
    // The fixture answers no lookups: both come from what was learned.
    assert!(names.is_bot(7).await);
    assert_eq!(names.of(7).await, "user 7");
    names.remember(7, "Ada".into()).await;
    assert_eq!(names.of(7).await, "Ada");
    names.remember(7, "Someone else".into()).await;
    assert_eq!(names.of(7).await, "Ada");
}

#[tokio::test]
async fn agent_messages_not_addressed_to_this_agent_never_reach_the_loop_cap() {
    let (mut runtime, harness, _cleanup) = fixture(false);
    runtime.agent.names.remember(3, "Other agent".into()).await;
    runtime.loop_roots.insert(9, 9);
    for message_id in 1..=(i64::from(DEFAULT_LOOP_CAP_HOPS) + 5) {
        let message = MessageRecord {
            chat_id: InlineId::new(9),
            message_id: InlineId::new(message_id),
            sender_id: InlineId::new(3),
            timestamp: 1,
            is_outgoing: false,
            content: inline_client::MessageContent::Text {
                text: "Working".into(),
            },
            reply_to_message_id: None,
            transaction: None,
            metadata: inline_client::MessageMetadata {
                sender_is_bot: Some(true),
                ..Default::default()
            },
        };
        runtime.on_message(&message).await.unwrap();
    }
    assert!(runtime.loop_guards.guard(9).is_none());
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn service_messages_are_skipped_but_identical_human_text_still_runs() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let mut message = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(35),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        content: inline_client::MessageContent::Text {
            text: "Linked from another thread".into(),
        },
        reply_to_message_id: None,
        metadata: inline_client::MessageMetadata {
            is_service: true,
            ..Default::default()
        },
        transaction: None,
    };
    for chat_id in [9, 10, 11] {
        runtime.own_threads.insert(chat_id, chat_id == 10);
        runtime
            .follows
            .insert(chat_id, (Some(true), Some(std::time::Instant::now())));
        message.chat_id = InlineId::new(chat_id);
        tokio::time::timeout(Duration::from_millis(200), runtime.on_message(&message))
            .await
            .expect("service events must be skipped before any native or network call")
            .unwrap();
        assert!(
            runtime
                .agent
                .ledger
                .get(&input_id(2, chat_id, 35, "direct"))
                .unwrap()
                .is_none()
        );
    }
    assert!(runtime.works.is_empty());
    assert!(harness.opened.lock().unwrap().is_empty());
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);

    // The fallback wording is also valid human input; only provenance
    // distinguishes it. The skipped notice must not occupy its input ID.
    message.chat_id = InlineId::new(10);
    message.metadata.is_service = false;
    message.metadata.sender_is_bot = Some(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.on_message(&message).await.unwrap();
    cleanup.tasks.push(runtime.works.remove(&10).unwrap().task);
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    assert!(state(&runtime, &input_id(2, 10, 35, "direct")).is_some());
}

#[tokio::test]
async fn v1_receipts_prevent_replayed_work_after_v2_cutover_and_restart() {
    let (first, harness, mut cleanup) = fixture(false);
    let path = cleanup.dir.join("bridge.sqlite");
    let legacy = Arc::new(inline_agent_bridge::BridgeStore::open(&path).unwrap());
    legacy.claim_event("inline-message-9-35", 1).unwrap();
    let message = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(35),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        content: inline_client::MessageContent::Text {
            text: "old work".into(),
        },
        reply_to_message_id: None,
        metadata: Default::default(),
        transaction: None,
    };
    let mut first = first.with_legacy_store(legacy);
    let mut second = runtime(&mut cleanup, harness.clone()).with_legacy_store(Arc::new(
        inline_agent_bridge::BridgeStore::open(&path).unwrap(),
    ));
    for runtime in [&mut first, &mut second] {
        tokio::time::timeout(Duration::from_millis(200), runtime.on_message(&message))
            .await
            .expect("old input must be skipped before any native or network call")
            .unwrap();
        assert!(
            runtime
                .agent
                .ledger
                .get(&input_id(2, 9, 35, "direct"))
                .unwrap()
                .is_none()
        );
    }
    assert!(harness.opened.lock().unwrap().is_empty());
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    let legacy = inline_agent_bridge::BridgeStore::open(path).unwrap();
    assert!(legacy.event_processed("inline-message-9-35").unwrap());
    assert!(!legacy.event_processed("inline-message-10-35").unwrap());
    assert!(!legacy.event_processed("inline-message-9-36").unwrap());
}

#[tokio::test]
async fn an_input_the_ledger_cannot_record_is_never_sent() {
    let (runtime, harness, mut cleanup) = fixture(false);
    let (id, command) = input(&runtime, 12);
    rusqlite::Connection::open(cleanup.dir.join("ledger.sqlite"))
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_updates BEFORE UPDATE ON v2_inputs
             BEGIN SELECT RAISE(FAIL, 'disk full'); END;",
        )
        .unwrap();
    let tx = spawn_work(&runtime, &mut cleanup);
    tx.send(command).await.unwrap();
    until(|| !harness.opened.lock().unwrap().is_empty()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    assert_eq!(state(&runtime, &id), Some(InputState::Received));
}

#[tokio::test]
async fn an_unknown_delivery_is_settled_by_the_session_never_resent() {
    let (runtime, harness, mut cleanup) = fixture(true);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (first, command) = input(&runtime, 10);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &first) == Some(InputState::Unknown)).await;
    // Later input is not held back by it.
    let (second, command) = input(&runtime, 11);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &second) == Some(InputState::Accepted)).await;
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 2);
    // The session shows it ran: settled, and it was sent only once.
    harness.session.hub.emit(Event::Input {
        id: InputId::new(first.clone()).unwrap(),
        fact: InputFact::Consumed {
            turn: TurnId::new("turn-0").unwrap(),
        },
    });
    until(|| state(&runtime, &first) == Some(InputState::Consumed)).await;
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn restart_accepts_positive_receipts_and_settles_unconfirmed_input() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, _cleanup) = session_fixture_on(false, false, true, backend.clone());
    let (ran, _) = input(&runtime, 13);
    let (lost, _) = input(&runtime, 14);
    runtime.agent.ledger.set(&ran, InputState::Unknown).unwrap();
    runtime.agent.ledger.set(&lost, InputState::Sent).unwrap();
    // The resumed session reports what it already consumed.
    harness.session.hub.emit(Event::Input {
        id: InputId::new(ran.clone()).unwrap(),
        fact: InputFact::Consumed {
            turn: TurnId::new("turn-9").unwrap(),
        },
    });
    let _posted = record_posts(&backend);
    runtime.recover().await;
    until(|| {
        state(&runtime, &ran) == Some(InputState::Consumed)
            && state(&runtime, &lost) == Some(InputState::Failed)
    })
    .await;
    assert!(matches!(
        harness.opened.lock().unwrap()[0].mode,
        OpenMode::Resume { .. }
    ));
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
}

/// Inline can be out of reach as the bridge starts. Whoever could not be
/// told that a message did not run hears at the next start.
#[tokio::test]
async fn a_sender_who_could_not_be_told_hears_at_the_next_start() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, false, true, backend.clone());
    // The task of a `/new`, whose text no message holds.
    let waiting = input_id(2, 8, 17, "new");
    runtime.agent.ledger.begin(&waiting, 9, 17, 1).unwrap();
    let (lost, _) = input(&runtime, 18);
    runtime.agent.ledger.set(&lost, InputState::Sent).unwrap();
    runtime.recover().await;
    // The session settles what it can as it opens, before any new input.
    let (next, command) = input(&runtime, 19);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| state(&runtime, &next) == Some(InputState::Accepted)).await;
    assert_eq!(runtime.agent.ledger.unresolved().unwrap().len(), 2);

    let posted = record_posts(&backend);
    runtime.recover().await;
    until(|| runtime.agent.ledger.unresolved().unwrap().is_empty()).await;
    for id in [&waiting, &lost] {
        assert_eq!(state(&runtime, id), Some(InputState::Failed));
    }
    let posted = posted.lock().unwrap();
    assert_eq!(posted.containing("Fault restarted before this ran."), 1);
    assert_eq!(
        posted.containing("Fault could not confirm whether this ran"),
        1
    );
}

/// A message in the DM, as Inline has it.
fn dm_message(message_id: i64, text: &str) -> MessageRecord {
    let mut message = voice_message(message_id, 0, None);
    message.content = inline_client::MessageContent::Text { text: text.into() };
    message
}

async fn connect(runtime: &Runtime) {
    let credential = inline_client::AuthCredential::AccessToken {
        token: inline_client::AuthToken::try_new("lab").unwrap(),
    };
    let bot = &runtime.agent.bot;
    bot.connect(inline_client::ConnectRequest::new(credential))
        .await
        .unwrap();
}

/// Messages a bridge took and never sent before it stopped run after the
/// restart, in order and as Inline has them now. One that may have run
/// already is never sent again, and one deleted meanwhile does not run.
#[tokio::test]
async fn messages_waiting_at_a_restart_run() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, _cleanup) = session_fixture_on(false, false, true, backend.clone());
    let (second, _) = input(&runtime, 21);
    let (first, _) = input(&runtime, 20);
    runtime
        .agent
        .ledger
        .set(&second, InputState::Pending)
        .unwrap();
    let (maybe, _) = input(&runtime, 22);
    runtime.agent.ledger.set(&maybe, InputState::Sent).unwrap();
    let (deleted, _) = input(&runtime, 23);
    for (id, text) in [(20, "one, edited"), (21, "two"), (22, "maybe ran")] {
        backend.insert_message(dm_message(id, text));
    }

    // Inline does not answer yet: they wait for it.
    runtime.recover().await;
    tokio::time::sleep(Duration::from_millis(60)).await;
    assert_eq!(state(&runtime, &first), Some(InputState::Received));
    assert_eq!(state(&runtime, &deleted), Some(InputState::Received));

    connect(&runtime).await;
    let (chat, found) = runtime.lookup_rx.as_mut().unwrap().recv().await.unwrap();
    runtime.take_held(chat, found).await.unwrap();
    until(|| state(&runtime, &second) == Some(InputState::Accepted)).await;
    let sent = |harness: &FakeHarness| -> Vec<String> {
        let received = harness.session.received.lock().unwrap();
        received
            .iter()
            .map(|input| input.content.text.clone())
            .collect()
    };
    assert_eq!(sent(&harness), ["one, edited", "two"]);
    assert_eq!(state(&runtime, &deleted), Some(InputState::Discarded));

    // An edit, a replay or another start does not run them twice.
    runtime
        .on_message(&dm_message(20, "one, edited again"))
        .await
        .unwrap();
    runtime.recover().await;
    assert!(runtime.held.is_empty());
    assert_eq!(sent(&harness), ["one, edited", "two"]);
    assert_eq!(
        posted
            .lock()
            .unwrap()
            .containing("restarted before this ran"),
        0
    );
}

/// `/stop` before Inline answers drops them.
#[tokio::test]
async fn a_stop_drops_messages_waiting_at_a_restart() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, _cleanup) = session_fixture_on(false, false, true, backend.clone());
    let (waiting, _) = input(&runtime, 20);
    backend.insert_message(dm_message(20, "one"));
    runtime.recover().await;
    assert_eq!(runtime.cancel_held(9).await, 1);
    connect(&runtime).await;
    runtime.recover().await;
    assert!(runtime.held.is_empty());
    assert_eq!(state(&runtime, &waiting), Some(InputState::Discarded));
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
}

/// Inline never takes a reply in a chat the bot can no longer write to, so
/// the next start does not try again.
#[tokio::test]
async fn a_sender_the_bot_cannot_write_to_is_not_tried_again() {
    let backend = inline_client::InMemoryBackend::new();
    backend.handle_rpc(|_, _| {
        Box::pin(async {
            Err(inline_client::BackendError::new(
                inline_client::ClientErrorCategory::InvalidInput,
                "PEER_ID_INVALID",
            ))
        })
    });
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, false, true, backend);
    let _ = input(&runtime, 17);
    let (lost, _) = input(&runtime, 18);
    runtime.agent.ledger.set(&lost, InputState::Sent).unwrap();
    runtime.recover().await;
    let (chat, found) = runtime.lookup_rx.as_mut().unwrap().recv().await.unwrap();
    runtime.take_held(chat, found).await.unwrap();
    until(|| runtime.agent.ledger.unresolved().unwrap().is_empty()).await;
}

#[tokio::test]
async fn a_thread_permission_choice_survives_a_restart() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let reply = runtime
        .command(9, 1, Grants::OWNER, "permissions", "plan", &[])
        .await;
    assert!(reply.contains("Set for this thread"), "{reply}");
    drop(runtime);
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&restarted, 15);
    restarted.works[&9].tx.send(command).await.unwrap();
    until(|| state(&restarted, &id) == Some(InputState::Accepted)).await;
    assert_eq!(
        harness
            .opened
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .settings
            .permission_mode
            .as_deref(),
        Some("plan")
    );
    cleanup.tasks.push(restarted.works.remove(&9).unwrap().task);
}

/// A click the agent asks about, named by its ref. `lasting` offers the yes
/// that counts for the thread.
fn asked_click(harness: &FakeHarness, id: &str, lasting: bool) {
    let click = Event::Interaction(click(id, lasting));
    harness.session.hub.emit(click);
}

fn click(id: &str, lasting: bool) -> inline_agent_bridge::harness::Interaction {
    use inline_agent_bridge::harness::{
        ApprovalSubject, Decision, DecisionId, DecisionKind, Interaction, InteractionId,
        InteractionKind,
    };
    let decision = |id: &str, label: &str, kind| Decision {
        id: DecisionId::new(id).unwrap(),
        label: label.to_owned(),
        kind,
        description: None,
        accepts_message: false,
        native: Value::Null,
    };
    let mut decisions = vec![
        decision("allow", "Yes", DecisionKind::Accept),
        decision("deny", "No", DecisionKind::Decline),
    ];
    if lasting {
        let label = "Yes, and don't ask again in this thread";
        let lasting = decision("allow_in_thread", label, DecisionKind::AcceptAndRemember);
        decisions.insert(1, lasting);
    }
    Interaction {
        id: InteractionId::new(id).unwrap(),
        turn: None,
        item: None,
        parent: None,
        kind: InteractionKind::Approval {
            subject: ApprovalSubject::Tool {
                name: "mcp__computer__click".to_owned(),
                input: json!({"ref": id}),
                reason: None,
            },
            decisions,
        },
        native: Value::Null,
    }
}

/// The answers that reached the session, as (interaction, decision).
fn answers(harness: &FakeHarness) -> Vec<(String, String)> {
    harness.session.answers.lock().unwrap().clone()
}

/// Gives the lasting yes on the card about `id`.
async fn tap_lasting(runtime: &Runtime, posted: &Mutex<Posted>, actor: i64, id: &str) {
    until(|| posted.lock().unwrap().containing(id) == 1).await;
    let message_id = *posted
        .lock()
        .unwrap()
        .messages
        .iter()
        .find(|(_, text)| text.contains(id))
        .unwrap()
        .0;
    let toast = runtime
        .ask(9, |reply| Command::Action {
            message_id,
            actor,
            data: work::ActionData::Decision {
                i: id.to_owned(),
                d: "allow_in_thread".to_owned(),
            },
            reply,
        })
        .await;
    assert_eq!(toast, None);
}

/// A lasting yes to a click counts for its thread: for the clicks that wait
/// there too, for later ones and after a restart. Another thread asks, and
/// so does this one once someone picks a permission mode.
#[tokio::test]
async fn a_lasting_yes_to_a_click_counts_in_its_thread_until_a_mode_is_picked() {
    let answered = |ids: &[&str]| -> Vec<(String, String)> {
        ids.iter()
            .map(|id| ((*id).to_owned(), "allow_in_thread".to_owned()))
            .collect()
    };
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    opened_permission(&mut runtime, &harness, 9, 15).await;

    // Two agents ask at once; the yes to one card answers both.
    asked_click(&harness, "click-one", true);
    asked_click(&harness, "click-two", true);
    until(|| posted.lock().unwrap().containing("click-two") == 1).await;
    assert!(answers(&harness).is_empty());
    tap_lasting(&runtime, &posted, 1, "click-one").await;
    assert_eq!(answers(&harness), answered(&["click-one", "click-two"]));

    // The next click runs without a card. A request that offers no lasting
    // yes (a shell command, or a click in plan mode) still asks.
    asked_click(&harness, "click-three", true);
    asked_click(&harness, "click-four", false);
    until(|| posted.lock().unwrap().containing("click-four") == 1).await;
    let mut yes = answered(&["click-one", "click-two", "click-three"]);
    assert_eq!(answers(&harness), yes);
    assert_eq!(posted.lock().unwrap().containing("click-three"), 0);

    // The yes is still there after a restart.
    let work = runtime.works.remove(&9).unwrap().task;
    work.abort();
    let _ = work.await;
    drop(runtime);
    let mut runtime = runtime_on(&mut cleanup, harness.clone(), backend);
    runtime.agent.names.remember(1, "Owner".into()).await;
    opened_permission(&mut runtime, &harness, 9, 16).await;
    asked_click(&harness, "click-five", true);
    yes.extend(answered(&["click-five"]));
    until(|| answers(&harness) == yes).await;

    // A mode picked later asks again.
    let reply = runtime
        .command(9, 1, Grants::OWNER, "permissions", "plan", &[])
        .await;
    assert!(reply.contains("this thread"), "{reply}");
    asked_click(&harness, "click-six", true);
    until(|| posted.lock().unwrap().containing("click-six") == 1).await;
    assert_eq!(posted.lock().unwrap().containing("click-five"), 0);
    assert_eq!(answers(&harness), yes);

    // So does /plan.
    tap_lasting(&runtime, &posted, 1, "click-six").await;
    runtime.command(9, 1, Grants::OWNER, "plan", "", &[]).await;
    asked_click(&harness, "click-seven", true);
    until(|| posted.lock().unwrap().containing("click-seven") == 1).await;
    yes.extend(answered(&["click-six"]));
    assert_eq!(answers(&harness), yes);

    // Another thread has its own answer.
    tap_lasting(&runtime, &posted, 1, "click-seven").await;
    yes.extend(answered(&["click-seven"]));
    let work = runtime.works.remove(&9).unwrap().task;
    work.abort();
    let _ = work.await;
    opened_permission(&mut runtime, &harness, 10, 17).await;
    asked_click(&harness, "click-eight", true);
    until(|| posted.lock().unwrap().containing("click-eight") == 1).await;
    assert_eq!(answers(&harness), yes);
    cleanup.tasks.push(runtime.works.remove(&10).unwrap().task);
}

/// User 5 may approve while the flag is set; the owner always may.
struct Teammate(Arc<std::sync::atomic::AtomicBool>);

impl work::AccessSource for Teammate {
    fn known(&self, user_id: i64) -> futures_util::future::BoxFuture<'_, (Grants, bool)> {
        let grants = Grants {
            owner: user_id == 1,
            approve: user_id == 5 && self.0.load(Ordering::SeqCst),
            ..Grants::NONE
        };
        Box::pin(async move { (grants, false) })
    }
}

#[tokio::test]
async fn a_lasting_yes_ends_when_its_giver_may_no_longer_approve() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    let granted = Arc::new(std::sync::atomic::AtomicBool::new(true));
    Arc::get_mut(&mut runtime.agent).unwrap().access = Arc::new(Teammate(granted.clone()));
    runtime.agent.names.remember(5, "Teammate".into()).await;
    opened_permission(&mut runtime, &harness, 9, 15).await;
    asked_click(&harness, "click-one", true);
    tap_lasting(&runtime, &posted, 5, "click-one").await;
    asked_click(&harness, "click-two", true);
    until(|| answers(&harness).len() == 2).await;

    granted.store(false, Ordering::SeqCst);
    asked_click(&harness, "click-three", true);
    until(|| posted.lock().unwrap().containing("click-three") == 1).await;
    assert_eq!(answers(&harness).len(), 2);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn a_lasting_yes_belongs_to_the_thread_its_card_is_in() {
    let (runtime, harness, _cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    work::recovery_tests::a_lasting_yes_on_a_card_left_behind(
        runtime.agent.clone(),
        harness.session.clone() as Arc<dyn Session>,
        [click("click-one", true), click("click-two", true)],
    )
    .await;
}

/// A listing where the host's requirements forbid Full access, as a managed
/// Codex host reports it, with Plan still allowed.
fn full_access_forbidden(runtime: &mut Runtime) {
    let mode = |value: &str, disabled: bool| DriverSettingOption {
        value: value.into(),
        label: value.into(),
        description: None,
        disabled,
    };
    runtime.catalog = Some((
        tokio::time::Instant::now(),
        Catalog {
            permission_modes: vec![mode("bypassPermissions", true), mode("plan", false)],
            ..Default::default()
        },
    ));
}

async fn opened_permission(
    runtime: &mut Runtime,
    harness: &FakeHarness,
    chat_id: i64,
    message: i64,
) -> Option<String> {
    runtime.ensure_work(chat_id, None).await.unwrap();
    let (id, command) = input(runtime, message);
    runtime.works[&chat_id].tx.send(command).await.unwrap();
    until(|| state(runtime, &id) == Some(InputState::Accepted)).await;
    harness
        .opened
        .lock()
        .unwrap()
        .last()
        .unwrap()
        .settings
        .permission_mode
        .clone()
}

#[tokio::test]
async fn a_forbidden_full_access_default_is_never_pinned() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    full_access_forbidden(&mut runtime);
    // The session opens in the harness's own default, and nothing forbidden is kept.
    assert_eq!(opened_permission(&mut runtime, &harness, 9, 15).await, None);
    assert_eq!(
        runtime
            .thread_settings
            .get(&9)
            .and_then(|settings| settings.permission_mode.clone()),
        None
    );
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn a_pinned_mode_the_host_now_forbids_falls_back_to_an_allowed_default() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    full_access_forbidden(&mut runtime);
    runtime
        .agent
        .ledger
        .save_default_value(settings::DEFAULT_PERMISSION_KEY, "plan")
        .unwrap();
    // Pinned before the host's requirements changed.
    runtime
        .thread_settings
        .entry(9)
        .or_default()
        .permission_mode = Some("bypassPermissions".into());
    runtime.save_thread(9);
    assert_eq!(
        opened_permission(&mut runtime, &harness, 9, 15)
            .await
            .as_deref(),
        Some("plan")
    );
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    // The fix is saved, so a restart doesn't open in the forbidden mode again.
    drop(runtime);
    let restarted = super::faults::runtime(&mut cleanup, harness.clone());
    assert_eq!(
        restarted
            .thread_settings
            .get(&9)
            .and_then(|settings| settings.permission_mode.as_deref()),
        Some("plan")
    );
}

#[tokio::test]
async fn claudes_row_named_default_reads_as_no_pick_after_a_restart() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let level = Some("high".to_owned());
    // Chat 10 got its model with /model, its own configuration names none.
    let named_default = (Some("default".to_owned()), level.clone());
    runtime.bound_configs.insert(10, named_default.clone());
    for (chat, model) in [(9, "default"), (10, "opus")] {
        let settings = runtime.thread_settings.entry(chat).or_default();
        settings.model = Some(model.into());
        runtime.save_thread(chat);
    }
    drop(runtime);
    let mut restarted = super::faults::runtime(&mut cleanup, harness);
    let model = |chat| restarted.thread_settings[&chat].model.as_deref();
    assert_eq!((model(9), model(10)), (None, Some("opus")));
    // Nor does the thread's own configuration bring it back, or read as new.
    for chat in [9, 10] {
        let (model, level) = named_default.clone();
        restarted.bound_settings(chat, model, level).await;
    }
    let settings = &restarted.thread_settings[&9];
    assert_eq!((&settings.model, &settings.effort), (&None, &level));
    let model = restarted.thread_settings[&10].model.as_deref();
    assert_eq!(model, Some("opus"));
}

#[tokio::test]
async fn a_forbidden_saved_default_is_not_widened_to_full_access() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let mode = |value: &str, disabled: bool| DriverSettingOption {
        value: value.into(),
        label: value.into(),
        description: None,
        disabled,
    };
    runtime.catalog = Some((
        tokio::time::Instant::now(),
        Catalog {
            permission_modes: vec![mode("plan", true), mode("bypassPermissions", false)],
            ..Default::default()
        },
    ));
    runtime
        .agent
        .ledger
        .save_default_value(settings::DEFAULT_PERMISSION_KEY, "plan")
        .unwrap();
    assert_eq!(opened_permission(&mut runtime, &harness, 9, 15).await, None);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn a_forbidden_mode_cannot_be_picked() {
    let (mut runtime, _harness, _cleanup) = fixture(false);
    full_access_forbidden(&mut runtime);
    let reply = runtime
        .command(9, 1, Grants::OWNER, "permissions", "bypassPermissions", &[])
        .await;
    assert!(
        reply.contains("doesn't allow that permission mode"),
        "{reply}"
    );
    assert_eq!(
        runtime
            .thread_settings
            .get(&9)
            .and_then(|settings| settings.permission_mode.clone()),
        None
    );
    assert_eq!(
        runtime
            .agent
            .ledger
            .default_value(settings::DEFAULT_PERMISSION_KEY)
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn a_stream_gap_is_not_proof_of_non_delivery() {
    let backend = inline_client::InMemoryBackend::new();
    let _posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
    let (ran, _) = input(&runtime, 81);
    runtime.agent.ledger.set(&ran, InputState::Unknown).unwrap();
    harness.session.hub.emit(Event::Input {
        id: InputId::new(ran.clone()).unwrap(),
        fact: InputFact::Consumed {
            turn: TurnId::new("already-ran").unwrap(),
        },
    });
    // The actual bounded EventHub now reports a gap before its retained tail.
    for _ in 0..40 {
        harness.session.hub.emit(Event::State {
            state: inline_agent_bridge::harness::RunState::Idle,
        });
    }
    runtime.recover().await;
    // Its sender is told, once: the next start finds nothing to settle.
    until(|| state(&runtime, &ran) == Some(InputState::Failed)).await;
    assert!(runtime.agent.ledger.unresolved().unwrap().is_empty());
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn completed_turn_consumption_remains_consumed() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let (ran, _) = input(&runtime, 82);
    runtime.agent.ledger.set(&ran, InputState::Unknown).unwrap();
    harness.session.hub.emit(Event::Turn {
        turn: TurnId::new("already-completed").unwrap(),
        phase: inline_agent_bridge::harness::TurnPhase::Completed {
            outcome: inline_agent_bridge::TurnOutcome::Completed,
            inputs_consumed: vec![InputId::new(ran.clone()).unwrap()],
            error: None,
            duration_ms: None,
        },
    });
    runtime.recover().await;
    until(|| state(&runtime, &ran) == Some(InputState::Consumed)).await;
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn moved_work_keeps_permissions_on_restart() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let reply = runtime
        .command(9, 1, Grants::OWNER, "permissions", "plan", &[])
        .await;
    assert!(reply.contains("Set for this thread"));
    runtime.ensure_work(9, None).await.unwrap();
    runtime.moved_work(9, 10);
    cleanup.tasks.push(runtime.works.remove(&10).unwrap().task);
    drop(runtime);
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.ensure_work(10, None).await.unwrap();
    let (_, command) = input(&restarted, 83);
    restarted.works[&10].tx.send(command).await.unwrap();
    until(|| !harness.opened.lock().unwrap().is_empty()).await;
    assert_eq!(
        harness
            .opened
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .settings
            .permission_mode
            .as_deref(),
        Some("plan"),
        "the destination retains the saved permission mode"
    );
    cleanup
        .tasks
        .push(restarted.works.remove(&10).unwrap().task);
}

fn chosen_settings(folder: PathBuf) -> SettingsChange {
    SettingsChange {
        model: Some("opus".into()),
        effort: Some("high".into()),
        permission_mode: Some("plan".into()),
        folder: Some(folder),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_reply_thread_starts_from_its_parents_choices_and_keeps_them() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let folder = cleanup.dir.join("project");
    std::fs::create_dir(&folder).unwrap();
    runtime
        .thread_settings
        .insert(9, chosen_settings(folder.clone()));
    runtime.known_sessions.insert(20, false);
    runtime.adopt_from(20, 9).await;
    assert_eq!(
        runtime.thread_settings.get(&20),
        Some(&chosen_settings(folder.clone()))
    );
    drop(runtime);
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.ensure_work(20, None).await.unwrap();
    let (_, command) = input(&restarted, 84);
    restarted.works[&20].tx.send(command).await.unwrap();
    until(|| !harness.opened.lock().unwrap().is_empty()).await;
    let opened = harness.opened.lock().unwrap().last().unwrap().clone();
    assert_eq!(opened.settings.model.as_deref(), Some("opus"));
    assert_eq!(opened.settings.effort.as_deref(), Some("high"));
    assert_eq!(opened.settings.permission_mode.as_deref(), Some("plan"));
    assert_eq!(opened.folder, folder);
    cleanup
        .tasks
        .push(restarted.works.remove(&20).unwrap().task);
}

#[tokio::test]
async fn a_thread_with_its_own_settings_preset_or_session_keeps_them() {
    let (mut runtime, _harness, cleanup) = fixture(false);
    runtime
        .thread_settings
        .insert(9, chosen_settings(cleanup.dir.clone()));
    // Its own pick.
    runtime.thread_settings.insert(
        20,
        SettingsChange {
            model: Some("sonnet".into()),
            ..Default::default()
        },
    );
    runtime.known_sessions.insert(20, false);
    // A composer preset, even one that keeps every default.
    runtime.bound_configs.insert(21, (None, None));
    runtime.known_sessions.insert(21, false);
    // A session already works there, as recorded or as Inline says.
    runtime.known_sessions.insert(22, true);
    for chat_id in [20, 21, 22, 23] {
        runtime.adopt_from(chat_id, 9).await;
    }
    assert_eq!(
        runtime.thread_settings[&20].model.as_deref(),
        Some("sonnet")
    );
    assert_eq!(runtime.thread_settings[&20].effort, None);
    for chat_id in [21, 22, 23] {
        assert!(
            !runtime.thread_settings.contains_key(&chat_id),
            "chat {chat_id}"
        );
    }
    // A parent with no settings gives none.
    runtime.known_sessions.insert(24, false);
    runtime.adopt_from(24, 30).await;
    assert!(!runtime.thread_settings.contains_key(&24));
}

#[tokio::test]
async fn pending_final_and_closed_card_recover_after_actor_restart() {
    let (runtime, _, _cleanup) = fixture(false);
    work::recovery_tests::pending_output_survives_restart(runtime.agent.clone()).await;
}

#[tokio::test]
async fn mid_turn_messages_inline_does_not_take_yet_are_kept_in_order() {
    let (runtime, _, _cleanup) = fixture(false);
    work::recovery_tests::mid_turn_messages_wait_in_order(runtime.agent.clone()).await;
}

#[tokio::test]
async fn acp_migration_does_not_silently_replace_a_missing_v1_session() {
    for vocabulary in [
        Vocabulary::OpenCode,
        Vocabulary::Amp,
        Vocabulary::Antigravity,
        Vocabulary::Grok,
    ] {
        let (mut runtime, harness, _cleanup) = fixture(false);
        Arc::get_mut(&mut runtime.agent).unwrap().vocabulary = vocabulary;
        harness.missing.lock().unwrap().push("fault-session".into());
        work::recovery_tests::acp_migration_preserves_unavailable_session(runtime.agent.clone())
            .await;
        let opened = harness.opened.lock().unwrap();
        assert_eq!(opened.len(), 1);
        assert!(
            matches!(&opened[0].mode, OpenMode::Resume { session } if session.as_str() == "fault-session")
        );
    }
}

#[tokio::test]
async fn acp_unsupported_commands_offer_a_useful_next_step_without_opening_a_session() {
    for vocabulary in [
        Vocabulary::OpenCode,
        Vocabulary::Amp,
        Vocabulary::Antigravity,
        Vocabulary::Grok,
    ] {
        let (mut runtime, harness, _cleanup) = fixture(false);
        runtime.config.vocabulary = vocabulary;
        runtime.config.acp = true;
        let compact = runtime
            .command(9, 1, Grants::OWNER, "compact", "", &[])
            .await;
        assert!(compact.contains("keep chatting") && compact.contains("/new"));
        let terminal = runtime
            .command(9, 1, Grants::OWNER, "terminal", "", &[])
            .await;
        assert!(terminal.contains("/release"));
        assert!(!compact.contains("ACP") && !terminal.contains("ACP"));
        assert!(harness.opened.lock().unwrap().is_empty());
    }
}

#[tokio::test]
async fn native_opencode_keeps_the_full_command_set() {
    let (mut runtime, harness, _cleanup) = fixture(false);
    runtime.config.vocabulary = Vocabulary::OpenCode;
    runtime.config.acp = false;
    let help = runtime.command(9, 1, Grants::OWNER, "help", "", &[]).await;
    assert!(help.contains("/terminal"), "{help}");
    assert!(
        help.contains("plan agent") && help.contains("/undo"),
        "{help}"
    );
    assert!(help.contains("/queue"), "{help}");
    let terminal = runtime
        .command(9, 1, Grants::OWNER, "terminal", "", &[])
        .await;
    assert!(!terminal.contains("not available"), "{terminal}");
    assert!(harness.opened.lock().unwrap().is_empty());
}

#[tokio::test]
async fn acp_advertised_commands_use_the_threads_folder_and_preserve_inline_controls() {
    use inline_agent_bridge::{DriverCommand, DriverCommandInput};
    for vocabulary in [
        Vocabulary::OpenCode,
        Vocabulary::Amp,
        Vocabulary::Antigravity,
        Vocabulary::Grok,
    ] {
        let (mut runtime, harness, mut cleanup) = fixture(false);
        runtime.config.vocabulary = vocabulary;
        runtime.config.acp = true;
        // One that is gone would ask where to go on instead.
        let folder = cleanup.dir.join("project-with-commands");
        std::fs::create_dir_all(&folder).unwrap();
        runtime.thread_settings.entry(9).or_default().folder = Some(folder.clone());
        let advertised = if vocabulary == Vocabulary::OpenCode {
            vec!["compact", "plan", "review", "undo", "clear", "init"]
        } else if vocabulary == Vocabulary::Antigravity {
            // What agy 1.5 advertises, less its skills.
            vec![
                "goal", "compact", "schedule", "browser", "grill-me", "learn",
            ]
        } else if vocabulary == Vocabulary::Grok {
            // What grok 2.0 advertises, less its skills.
            vec![
                "compact",
                "context",
                "session-info",
                "memory",
                "deep-research",
                "workflow",
            ]
        } else {
            vec!["init", "review"]
        };
        harness.commands.lock().unwrap().insert(
            folder.clone(),
            advertised
                .iter()
                .copied()
                .chain(["stop", "model", "pause", "resume"])
                .map(|name| DriverCommand {
                    name: name.into(),
                    description: String::new(),
                    input_hint: None,
                    input: DriverCommandInput::None,
                })
                .collect(),
        );
        for name in &advertised {
            assert!(
                runtime.forwards_command(9, name, Grants::OWNER).await,
                "{name}"
            );
            assert!(
                !runtime.forwards_command(10, name, Grants::OWNER).await,
                "{name} leaked folders"
            );
        }
        for name in [
            "stop", "new", "model", "help", "terminal", "queue", "pause", "resume",
        ] {
            assert!(
                !runtime.forwards_command(9, name, Grants::OWNER).await,
                "{name}"
            );
        }
        assert!(
            !runtime
                .forwards_command(9, "not-advertised", Grants::OWNER)
                .await
        );
        let help = runtime.command(9, 1, Grants::OWNER, "help", "", &[]).await;
        assert!(help.contains("Provider commands for this thread:"));
        for name in &advertised {
            assert!(help.contains(&format!("\n/{name}")));
        }
        let elsewhere = runtime.command(10, 1, Grants::OWNER, "help", "", &[]).await;
        assert!(!elsewhere.contains("Provider commands for this thread:"));
        if vocabulary == Vocabulary::Amp {
            assert!(!runtime.forwards_command(9, "compact", Grants::OWNER).await);
        }
        assert!(
            !runtime
                .forwards_command(
                    9,
                    "review",
                    Grants {
                        invoke: true,
                        ..Grants::NONE
                    }
                )
                .await
        );
        let name = if vocabulary == Vocabulary::OpenCode {
            "compact"
        } else if vocabulary == Vocabulary::Antigravity {
            "goal"
        } else if vocabulary == Vocabulary::Grok {
            "context"
        } else {
            "init"
        };
        let text = format!("/{name}@{}", runtime.config.bot_username);
        let message = MessageRecord {
            chat_id: InlineId::new(9),
            message_id: InlineId::new(901),
            sender_id: InlineId::new(1),
            timestamp: 1,
            is_outgoing: false,
            content: inline_client::MessageContent::Text { text: text.clone() },
            reply_to_message_id: None,
            metadata: Default::default(),
            transaction: None,
        };
        let group = GroupMessage {
            chat_id: 9,
            message_id: 901,
            author: inline_agent_bridge::group::Author {
                user_id: 1,
                display_name: "Owner".into(),
                kind: inline_agent_bridge::group::AuthorKind::Human,
            },
            conversation: Conversation::Dm,
            via: Default::default(),
            text,
            entities: vec![inline_agent_bridge::group::MessageEntity::Command {
                offset: 0,
                length: 8,
                name: name.into(),
                target_user_id: Some(2),
            }],
            reply_to: None,
            sent_at: 1,
        };
        let decision = IntakeDecision::Act {
            reason: DirectReason::Command,
            join: false,
            required: Operation::StartWork,
        };
        runtime
            .act(
                &message,
                &group,
                &decision,
                Operation::StartWork,
                Grants::OWNER,
                None,
                None,
            )
            .await
            .unwrap();
        until(|| !harness.session.received.lock().unwrap().is_empty()).await;
        {
            let received = harness.session.received.lock().unwrap();
            assert_eq!(received[0].content.text, format!("/{name}"));
            assert!(received[0].content.context.is_none());
        }
        assert!(runtime.forwards_command(9, name, Grants::OWNER).await);
        let scopes = harness.catalog_scopes.lock().unwrap();
        let scope = scopes.last().unwrap();
        assert_eq!(scope.folder.as_ref(), Some(&folder));
        assert_eq!(
            scope.session.as_ref().map(|session| session.as_str()),
            Some("fault-session")
        );
        drop(scopes);
        let handle = runtime.works.remove(&9).unwrap();
        cleanup.tasks.push(handle.task);
    }
}

#[tokio::test]
async fn slash_command_runs_an_installed_skill_but_never_shadows_inline() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let catalog = super::skills::SkillCatalog {
        vocabulary: runtime.config.vocabulary,
        harness: runtime.agent.harness.clone(),
        amp_cli: None,
    };
    runtime.skills = Some(SkillPublisher {
        catalog,
        folder: runtime.config.folder.clone(),
        provider_id: "claude".into(),
        api_base_url: String::new(),
        bot_token: String::new(),
    });
    let skill = |key: &str| Skill {
        key: key.to_owned(),
        description: None,
    };
    let folder = runtime.thread_folder(9);
    runtime.listed_skills.insert(
        folder,
        (
            tokio::time::Instant::now(),
            vec![skill("gh-fix-ci"), skill("status")],
        ),
    );
    assert!(runtime.skill_for_command(9, "status").await.is_none());
    assert!(
        runtime
            .skill_for_command(9, "not-installed")
            .await
            .is_none()
    );

    let text = format!("/gh_fix_ci@{} the build", runtime.config.bot_username);
    let message = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(902),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        content: inline_client::MessageContent::Text { text: text.clone() },
        reply_to_message_id: None,
        metadata: Default::default(),
        transaction: None,
    };
    let group = GroupMessage {
        chat_id: 9,
        message_id: 902,
        author: inline_agent_bridge::group::Author {
            user_id: 1,
            display_name: "Owner".into(),
            kind: inline_agent_bridge::group::AuthorKind::Human,
        },
        conversation: Conversation::Dm,
        via: Default::default(),
        text,
        entities: vec![inline_agent_bridge::group::MessageEntity::Command {
            offset: 0,
            length: 10,
            name: "gh_fix_ci".into(),
            target_user_id: Some(2),
        }],
        reply_to: None,
        sent_at: 1,
    };
    let decision = IntakeDecision::Act {
        reason: DirectReason::Command,
        join: false,
        required: Operation::StartWork,
    };
    runtime
        .act(
            &message,
            &group,
            &decision,
            Operation::StartWork,
            Grants::OWNER,
            None,
            None,
        )
        .await
        .unwrap();
    until(|| !harness.session.received.lock().unwrap().is_empty()).await;
    assert_eq!(
        harness.session.received.lock().unwrap()[0].content.text,
        "Use the `gh-fix-ci` skill for this request.\n\nthe build"
    );
    let handle = runtime.works.remove(&9).unwrap();
    cleanup.tasks.push(handle.task);
}

#[tokio::test]
async fn a_skill_command_whose_work_cannot_be_looked_up_runs_on_redelivery() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let failures = Arc::new(AtomicUsize::new(usize::MAX));
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(FlakyOwner(failures.clone()));
    let catalog = super::skills::SkillCatalog {
        vocabulary: runtime.config.vocabulary,
        harness: runtime.agent.harness.clone(),
        amp_cli: None,
    };
    runtime.skills = Some(SkillPublisher {
        catalog,
        folder: runtime.config.folder.clone(),
        provider_id: "claude".into(),
        api_base_url: String::new(),
        bot_token: String::new(),
    });
    let folder = runtime.thread_folder(9);
    runtime.listed_skills.insert(
        folder,
        (
            tokio::time::Instant::now(),
            vec![Skill {
                key: "gh-fix-ci".to_owned(),
                description: None,
            }],
        ),
    );
    let text = format!("/gh_fix_ci@{} the build", runtime.config.bot_username);
    let message = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(903),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        content: inline_client::MessageContent::Text { text: text.clone() },
        reply_to_message_id: None,
        metadata: Default::default(),
        transaction: None,
    };
    let group = GroupMessage {
        chat_id: 9,
        message_id: 903,
        author: inline_agent_bridge::group::Author {
            user_id: 1,
            display_name: "Owner".into(),
            kind: inline_agent_bridge::group::AuthorKind::Human,
        },
        conversation: Conversation::Dm,
        via: Default::default(),
        text,
        entities: vec![inline_agent_bridge::group::MessageEntity::Command {
            offset: 0,
            length: 10,
            name: "gh_fix_ci".into(),
            target_user_id: Some(2),
        }],
        reply_to: None,
        sent_at: 1,
    };
    let decision = IntakeDecision::Act {
        reason: DirectReason::Command,
        join: false,
        required: Operation::StartWork,
    };
    // The owner connection is reconnecting: the work can't be looked up.
    let error = runtime
        .act(
            &message,
            &group,
            &decision,
            Operation::StartWork,
            Grants::OWNER,
            None,
            None,
        )
        .await
        .unwrap_err();
    assert!(
        matches!(error.downcast_ref(), Some(LookupError::Passing(_))),
        "{error}"
    );
    // It is back; the held delivery brings the same command again.
    failures.store(0, Ordering::SeqCst);
    runtime
        .act(
            &message,
            &group,
            &decision,
            Operation::StartWork,
            Grants::OWNER,
            None,
            None,
        )
        .await
        .unwrap();
    until(|| !harness.session.received.lock().unwrap().is_empty()).await;
    assert_eq!(
        harness.session.received.lock().unwrap()[0].content.text,
        "Use the `gh-fix-ci` skill for this request.\n\nthe build"
    );
    let handle = runtime.works.remove(&9).unwrap();
    cleanup.tasks.push(handle.task);
}

#[tokio::test]
async fn unknown_native_manifest_keeps_claudes_compact_control() {
    let (mut runtime, _, _cleanup) = fixture(false);
    let document = runtime.settings_document(9, &Catalog::default()).await;
    assert!(
        document
            .sections
            .iter()
            .flat_map(|section| &section.items)
            .any(|item| item.id == settings::ITEM_COMPACT)
    );
    runtime.config.vocabulary = Vocabulary::OpenCode;
    runtime.config.acp = true;
    let document = runtime.settings_document(9, &Catalog::default()).await;
    assert!(
        !document
            .sections
            .iter()
            .flat_map(|section| &section.items)
            .any(|item| item.id == settings::ITEM_COMPACT)
    );
}

struct UnreachableOwner;
impl OwnerCalls for UnreachableOwner {
    fn connect(
        &self,
        _: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        Box::pin(async { Err("owner connection unavailable".into()) })
    }
    fn lookup(
        &self,
        _: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        Box::pin(async { Err(LookupError::Passing("owner connection unavailable".into())) })
    }
}
#[tokio::test]
async fn unavailable_canonical_lookup_does_not_reopen_source_publication() {
    let (mut runtime, _, _cleanup) = fixture(false);
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(UnreachableOwner);
    work::recovery_tests::unavailable_move_lookup_keeps_publication_fenced(runtime.agent.clone())
        .await;
}

/// Fails its first lookups, as an owner connection that is reconnecting.
struct FlakyOwner(Arc<AtomicUsize>);
impl OwnerCalls for FlakyOwner {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        Owner.connect(input)
    }
    fn lookup(
        &self,
        input: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        let failing = self
            .0
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
                left.checked_sub(1)
            })
            .is_ok();
        if failing {
            return Box::pin(async { Err(LookupError::Passing("connection closed".into())) });
        }
        Owner.lookup(input)
    }
}

fn mention_from_agent(message_id: i64) -> MessageRecord {
    MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(message_id),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        reply_to_message_id: None,
        transaction: None,
        content: inline_client::MessageContent::Text {
            text: "@Fault handle this".into(),
        },
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(true),
            entities: vec![inline_client::MessageEntityRecord {
                kind: "TYPE_MENTION".into(),
                offset: 0,
                length: 6,
                user_id: Some(InlineId::new(2)),
                agent_id: None,
                group_id: None,
                chat_id: None,
                value: None,
            }],
            ..Default::default()
        },
    }
}

/// Fails chat 9's lookups until opened, as an owner connection that is
/// reconnecting, or never answers them (`hangs`); other chats' answer.
struct OwnerAwayFor9 {
    back: Arc<std::sync::atomic::AtomicBool>,
    hangs: bool,
}
impl OwnerCalls for OwnerAwayFor9 {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        Owner.connect(input)
    }
    fn lookup(
        &self,
        input: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        if input.peer_id == Some(api::chat_peer(9)) && !self.back.load(Ordering::SeqCst) {
            if self.hangs {
                return Box::pin(std::future::pending());
            }
            return Box::pin(async { Err(LookupError::Passing("connection closed".into())) });
        }
        Owner.lookup(input)
    }
}

fn typed(chat_id: i64, message_id: i64, text: &str) -> ClientEvent {
    ClientEvent::MessageStored {
        message: MessageRecord {
            chat_id: InlineId::new(chat_id),
            message_id: InlineId::new(message_id),
            sender_id: InlineId::new(1),
            timestamp: 1,
            is_outgoing: false,
            reply_to_message_id: None,
            transaction: None,
            content: inline_client::MessageContent::Text { text: text.into() },
            metadata: inline_client::MessageMetadata {
                sender_is_bot: Some(false),
                entities: text
                    .starts_with('/')
                    .then(|| inline_client::MessageEntityRecord {
                        kind: "TYPE_BOT_COMMAND".into(),
                        offset: 0,
                        length: text.len() as i64,
                        user_id: None,
                        agent_id: None,
                        group_id: None,
                        chat_id: None,
                        value: None,
                    })
                    .into_iter()
                    .collect(),
                ..Default::default()
            },
        },
    }
}

/// A runtime on its run loop with chat 9 (the DM) and thread 10, whose
/// chat 9 lookups fail until the flag is set.
async fn running_with_owner_away() -> (
    Arc<std::sync::atomic::AtomicBool>,
    inline_client::InMemoryBackend,
    Arc<FakeHarness>,
    oneshot::Sender<()>,
    Cleanup,
) {
    restarted_with_owner_away(false, |_, _| ()).await
}

/// The same, started after `before`.
async fn restarted_with_owner_away(
    hangs: bool,
    before: impl FnOnce(&Runtime, &inline_client::InMemoryBackend),
) -> (
    Arc<std::sync::atomic::AtomicBool>,
    inline_client::InMemoryBackend,
    Arc<FakeHarness>,
    oneshot::Sender<()>,
    Cleanup,
) {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    let back = Arc::new(std::sync::atomic::AtomicBool::new(false));
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(OwnerAwayFor9 {
        back: back.clone(),
        hangs,
    });
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.own_threads.insert(10, true);
    runtime
        .follows
        .insert(10, (Some(true), Some(std::time::Instant::now())));
    for chat_id in [9, 10] {
        runtime.loop_roots.insert(chat_id, chat_id);
    }
    before(&runtime, &backend);
    let stop = run_loop(runtime, &mut cleanup).await;
    (back, backend, harness, stop, cleanup)
}

/// Runs the bridge's loop on what the backend pushes, until the test ends or
/// drops what this returns.
async fn run_loop(runtime: Runtime, cleanup: &mut Cleanup) -> oneshot::Sender<()> {
    let bot = runtime.agent.bot.clone();
    let mut events = bot.take_lossless_events().unwrap();
    bot.connect(inline_client::ConnectRequest::new(
        inline_client::AuthCredential::AccessToken {
            token: inline_client::AuthToken::try_new("lab").unwrap(),
        },
    ))
    .await
    .unwrap();
    let (stop, stopped) = oneshot::channel::<()>();
    cleanup.tasks.push(tokio::spawn(async move {
        let _ = runtime
            .run(&mut events, async {
                let _ = stopped.await;
            })
            .await;
    }));
    stop
}

fn texts(harness: &FakeHarness) -> Vec<String> {
    let received = harness.session.received.lock().unwrap();
    received
        .iter()
        .map(|input| input.content.text.clone())
        .collect()
}

#[tokio::test]
async fn a_chat_whose_work_cannot_be_looked_up_waits_alone_and_in_order() {
    let (back, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    backend.push_event_batch(vec![
        typed(9, 501, "first"),
        typed(9, 502, "second"),
        typed(10, 503, "elsewhere"),
    ]);
    // The other thread's message does not wait for chat 9's lookup.
    until(|| texts(&harness) == ["elsewhere"]).await;
    back.store(true, Ordering::SeqCst);
    until(|| texts(&harness).len() == 3).await;
    assert_eq!(texts(&harness), ["elsewhere", "first", "second"]);
}

/// What a message left from before a restart waits for.
#[derive(Clone, Copy, Debug)]
enum Away {
    /// Its chat's work can't be looked up.
    Fails,
    /// The lookup never comes back.
    Hangs,
    /// The work is known, but Inline never returns the message.
    Unread,
}

/// A message left from before a restart waits beside the run loop: other
/// chats go on, its sender hears that it waits, and `/stop` drops it.
#[tokio::test(start_paused = true)]
async fn a_message_left_from_before_a_restart_holds_up_no_other_chat() {
    for away in [Away::Fails, Away::Hangs, Away::Unread] {
        let mut left = None;
        let (back, backend, harness, _stop, cleanup) =
            restarted_with_owner_away(matches!(away, Away::Hangs), |runtime, backend| {
                left = Some(input(runtime, 20).0);
                backend.insert_message(dm_message(20, "waits"));
            })
            .await;
        if matches!(away, Away::Unread) {
            backend.leave_history_unanswered(InlineId::new(9));
            back.store(true, Ordering::SeqCst);
        }
        let posted = record_posts(&backend);
        let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
        let left = left.unwrap();
        let state = || ledger.get(&left).unwrap().unwrap().state;
        let started = tokio::time::Instant::now();

        backend.push_event_batch(vec![typed(10, 503, "elsewhere")]);
        until(|| texts(&harness) == ["elsewhere"]).await;
        assert!(started.elapsed() < Duration::from_secs(1), "{away:?}");
        let waits = "Fault can't start this yet because Inline isn't answering.";
        while posted.lock().unwrap().containing(waits) == 0 {
            assert!(started.elapsed() < Duration::from_secs(60), "{away:?}");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(state(), InputState::Received);

        let asked = tokio::time::Instant::now();
        backend.push_event_batch(vec![typed(9, 504, "/stop")]);
        until(|| state() == InputState::Discarded).await;
        assert!(asked.elapsed() < Duration::from_secs(1), "{away:?}");
        assert_eq!(texts(&harness), ["elsewhere"]);
    }
}

/// A new message runs after those left from before the restart.
#[tokio::test]
async fn a_new_message_runs_after_those_left_from_before_a_restart() {
    let (back, backend, harness, _stop, _cleanup) =
        restarted_with_owner_away(false, |runtime, backend| {
            for (id, text) in [(21, "two"), (20, "one")] {
                let _ = input(runtime, id);
                backend.insert_message(dm_message(id, text));
            }
        })
        .await;
    backend.push_event_batch(vec![typed(9, 505, "three"), typed(10, 506, "elsewhere")]);
    until(|| texts(&harness) == ["elsewhere"]).await;
    back.store(true, Ordering::SeqCst);
    until(|| texts(&harness).len() == 4).await;
    assert_eq!(texts(&harness), ["elsewhere", "one", "two", "three"]);
}

/// While Inline doesn't say whether a message left from before the restart is
/// for the agent (whose thread it is, the agent's part in a shared one, what
/// its sender may do), it keeps its record and waits. Then it runs, before
/// newer ones.
#[tokio::test]
async fn a_message_left_from_before_a_restart_waits_until_inline_says_whom_it_is_for() {
    let to_agent = |message_id, sender, text: &str| {
        let mut message = mention_from_agent(message_id);
        message.chat_id = InlineId::new(21);
        message.sender_id = InlineId::new(sender);
        message.metadata.sender_is_bot = Some(false);
        message.content = inline_client::MessageContent::Text { text: text.into() };
        message
    };
    for open in ["thread", "part", "sender"] {
        let left = input_id(2, 21, 20, "direct");
        let (creator, sender) = match open {
            "thread" => (2, 1),
            "part" => (1, 1),
            _ => (1, 3),
        };
        let mut inline = None;
        let (_owner, backend, harness, _stop, cleanup) =
            restarted_with_owner_away(false, |runtime, backend| {
                runtime.agent.ledger.begin(&left, 21, 20, sender).unwrap();
                backend.insert_message(to_agent(20, sender, "@Fault left"));
                let unspecified = proto::DialogFollowMode::Unspecified;
                let unknown = threads(backend, &[(21, creator, unspecified)]);
                {
                    let mut unknown = unknown.lock().unwrap();
                    unknown.away = open == "thread";
                    unknown.guest = Some(Guest::Named);
                    unknown.guest_unread = open == "sender";
                    if open == "part" {
                        unknown.part = None;
                    }
                }
                inline = Some(unknown);
            })
            .await;
        let inline = inline.unwrap();
        backend.push_event_batch(vec![
            ClientEvent::MessageStored {
                message: to_agent(562, 1, "@Fault newer"),
            },
            typed(10, 563, "elsewhere"),
        ]);
        until(|| texts(&harness) == ["elsewhere"]).await;
        refused_for_long(&inline, 1).await;
        assert_eq!(texts(&harness), ["elsewhere"], "{open}");
        let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
        let state = ledger.get(&left).unwrap().unwrap().state;
        assert_eq!(state, InputState::Received, "{open}");

        {
            let mut inline = inline.lock().unwrap();
            inline.away = false;
            inline.guest_unread = false;
            inline.part = Some(proto::AgentParticipationMode::Active);
        }
        until(|| texts(&harness) == ["elsewhere", "@Fault left", "@Fault newer"]).await;
    }
}

/// The random IDs of the refusals ("could not take this") Inline is sent, as
/// they start and as they arrive.
#[derive(Clone, Default)]
struct Refusals {
    started: Arc<Mutex<Vec<i64>>>,
    arrived: Arc<Mutex<Vec<i64>>>,
}

/// Each refusal takes Inline `slow`. Until `answers` no reply is confirmed,
/// though it arrived.
fn record_refusals(
    backend: &inline_client::InMemoryBackend,
    slow: Duration,
    answers: Arc<std::sync::atomic::AtomicBool>,
) -> Refusals {
    let refusals = Refusals::default();
    let kept = refusals.clone();
    backend.handle_rpc(move |_, input| {
        let (kept, answers) = (kept.clone(), answers.clone());
        Box::pin(async move {
            let failed = |category| Err(inline_client::BackendError::new(category, "away"));
            let proto::rpc_call::Input::SendMessage(send) = input else {
                return failed(inline_client::ClientErrorCategory::Network);
            };
            let random_id = send.random_id.unwrap();
            if send.message.unwrap().contains("could not take this") {
                kept.started.lock().unwrap().push(random_id);
                tokio::time::sleep(slow).await;
                kept.arrived.lock().unwrap().push(random_id);
            }
            if !answers.load(Ordering::SeqCst) {
                return failed(inline_client::ClientErrorCategory::Timeout);
            }
            Ok(proto::rpc_result::Result::SendMessage(
                proto::SendMessageResult {
                    updates: vec![proto::Update {
                        update: Some(proto::update::Update::UpdateMessageId(
                            proto::UpdateMessageId {
                                message_id: 5_000,
                                random_id,
                            },
                        )),
                        ..Default::default()
                    }],
                    ..Default::default()
                },
            ))
        })
    });
    refusals
}

/// When Inline stays away, the sender hears that a message left from before
/// the restart was not taken. While not even that gets through it goes on
/// waiting, newer ones behind it: it runs once Inline is back, or its sender
/// is told, once.
#[tokio::test(start_paused = true)]
async fn a_message_left_from_before_a_restart_is_never_dropped_in_silence() {
    for runs in [true, false] {
        let mut left = None;
        let (back, backend, harness, _stop, cleanup) =
            restarted_with_owner_away(false, |runtime, backend| {
                left = Some(input(runtime, 20).0);
                backend.insert_message(dm_message(20, "left"));
            })
            .await;
        let answers = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let refusals = record_refusals(&backend, Duration::ZERO, answers.clone());
        let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
        let left = left.unwrap();
        let state = || ledger.get(&left).unwrap().unwrap().state;
        backend.push_event_batch(vec![typed(9, 505, "newer")]);

        // Given up after a minute, but nobody can be told. It is tried again
        // every minute.
        tokio::time::sleep(Duration::from_secs(150)).await;
        assert!(refusals.arrived.lock().unwrap().len() > 1);
        assert_eq!(state(), InputState::Received);
        assert!(texts(&harness).is_empty());

        if runs {
            back.store(true, Ordering::SeqCst);
        } else {
            answers.store(true, Ordering::SeqCst);
        }
        tokio::time::sleep(HELD_LOOKUP_RETRIES[199]).await;
        if runs {
            until(|| texts(&harness).len() == 2).await;
            assert_eq!(texts(&harness), ["left", "newer"]);
        } else {
            until(|| state() == InputState::Failed).await;
            assert!(texts(&harness).is_empty());
        }
        // However often it was said, Inline shows one reply for one ID. The
        // newer message has its own.
        tokio::time::sleep(Duration::from_secs(5)).await;
        let shown: HashSet<i64> = refusals.arrived.lock().unwrap().iter().copied().collect();
        assert_eq!(shown.len(), if runs { 1 } else { 2 });
    }
}

/// A refusal Inline is slow to take still arrives, once, and holds up the
/// other chats for five seconds at most.
#[tokio::test(start_paused = true)]
async fn a_slow_refusal_holds_up_no_other_chat() {
    let (_back, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let answers = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let refusals = record_refusals(&backend, Duration::from_secs(30), answers);
    backend.push_event_batch(vec![typed(9, 511, "do it")]);
    let sent = tokio::time::Instant::now();
    while refusals.started.lock().unwrap().is_empty() {
        assert!(sent.elapsed() < Duration::from_secs(120));
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let refused = tokio::time::Instant::now();
    backend.push_event_batch(vec![typed(10, 512, "elsewhere")]);
    while texts(&harness) != ["elsewhere"] {
        assert!(refused.elapsed() < Duration::from_secs(6));
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(refusals.arrived.lock().unwrap().is_empty());
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert_eq!(refusals.arrived.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn stop_drops_messages_waiting_for_their_work_lookup() {
    let (back, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    backend.push_event_batch(vec![typed(9, 511, "do it"), typed(9, 512, "/stop")]);
    // The stop was handled once a later message of another thread ran.
    backend.push_event_batch(vec![typed(10, 513, "elsewhere")]);
    until(|| texts(&harness) == ["elsewhere"]).await;
    back.store(true, Ordering::SeqCst);
    backend.push_event_batch(vec![typed(9, 514, "something new")]);
    until(|| texts(&harness).len() == 2).await;
    // Inline sends a message again when someone edits it or opens a reply
    // thread on it: what was dropped stays dropped.
    backend.push_event_batch(vec![typed(9, 511, "do it")]);
    backend.push_event_batch(vec![typed(9, 515, "and more")]);
    until(|| texts(&harness).len() == 3).await;
    assert_eq!(texts(&harness), ["elsewhere", "something new", "and more"]);
}

/// What Inline knows about threads, and whether it answers.
struct Threads {
    /// Chat → who made it (the bot is 2) and the bot's follow mode in it.
    chats: HashMap<i64, (i64, proto::DialogFollowMode)>,
    away: bool,
    /// The bot was taken out of them: Inline refuses for good.
    gone: bool,
    /// The bot's part in them; `None` when only that can't be read.
    part: Option<proto::AgentParticipationMode>,
    /// Message → who wrote it.
    written: HashMap<i64, i64>,
    /// User 3 may use the bot, by name or as a member of a group.
    guest: Option<Guest>,
    /// What user 3 may do, and whom agent 5 acts for (user 1), can't be read.
    guest_unread: bool,
    /// How often it said something about a thread.
    read: usize,
    refused: usize,
    posts: usize,
    /// The number the bot's next messages get; none of them arrives without.
    answers: Option<i64>,
    /// Whom the agent's messages ask something.
    asks: Option<i64>,
    /// The text and the quoted message of each message the bot sent.
    quotes: Vec<(String, Option<i64>)>,
    /// Reply thread → the chat it hangs off.
    above: HashMap<i64, i64>,
    /// How often the bot showed that it works.
    working: usize,
}

#[derive(Clone, Copy, PartialEq)]
enum Guest {
    Named,
    Member,
}

fn threads(
    backend: &inline_client::InMemoryBackend,
    chats: &[(i64, i64, proto::DialogFollowMode)],
) -> Arc<Mutex<Threads>> {
    let threads = Arc::new(Mutex::new(Threads {
        chats: chats
            .iter()
            .map(|(chat, creator, follow)| (*chat, (*creator, *follow)))
            .collect(),
        away: false,
        gone: false,
        part: Some(proto::AgentParticipationMode::Active),
        written: HashMap::new(),
        guest: None,
        guest_unread: false,
        read: 0,
        refused: 0,
        posts: 0,
        answers: None,
        asks: None,
        quotes: Vec::new(),
        above: HashMap::new(),
        working: 0,
    }));
    let kept = threads.clone();
    backend.handle_rpc(move |_, input| {
        let mut threads = kept.lock().unwrap();
        let known = |peer: Option<proto::InputPeer>| {
            let mut chats = threads.chats.iter();
            chats
                .find(|(chat, _)| peer == Some(api::chat_peer(**chat)))
                .map(|(_, known)| *known)
        };
        let result = match input {
            proto::rpc_call::Input::GetChat(input) if !threads.away => {
                let mut above = threads.above.iter();
                let above = above
                    .find(|(chat, _)| input.peer_id == Some(api::chat_peer(**chat)))
                    .map(|(_, above)| *above);
                let known = known(input.peer_id);
                threads.read += usize::from(known.is_some());
                known.map(|(creator, follow)| {
                    proto::rpc_result::Result::GetChat(proto::GetChatResult {
                        chat: Some(proto::Chat {
                            created_by: Some(creator),
                            parent_chat_id: above,
                            ..Default::default()
                        }),
                        dialog: Some(proto::Dialog {
                            follow_mode: Some(follow as i32),
                            ..Default::default()
                        }),
                        ..Default::default()
                    })
                })
            }
            proto::rpc_call::Input::GetAgentParticipations(_)
                if !threads.away && threads.part.is_some() =>
            {
                Some(proto::rpc_result::Result::GetAgentParticipations(
                    proto::GetAgentParticipationsResult {
                        participations: vec![proto::AgentParticipation {
                            bot_user_id: 2,
                            mode: threads.part.unwrap() as i32,
                            ..Default::default()
                        }],
                    },
                ))
            }
            proto::rpc_call::Input::GetMessages(input) if !threads.away => {
                let message = |id: &i64| {
                    threads.written.get(id).map(|from| {
                        let ask = threads.asks.filter(|_| *from == 2).map(asking);
                        proto::Message {
                            id: *id,
                            from_id: *from,
                            ..ask.unwrap_or_default()
                        }
                    })
                };
                Some(proto::rpc_result::Result::GetMessages(
                    proto::GetMessagesResult {
                        messages: input.message_ids.iter().filter_map(message).collect(),
                        ..Default::default()
                    },
                ))
            }
            proto::rpc_call::Input::ListAgentGrants(_)
                if !(threads.away
                    || threads.guest_unread && threads.guest == Some(Guest::Named)) =>
            {
                let grant = |guest| proto::AgentGrant {
                    user_id: if guest == Guest::Named { 3 } else { 0 },
                    operations: guest_operations(),
                    ..Default::default()
                };
                Some(proto::rpc_result::Result::ListAgentGrants(
                    proto::ListAgentGrantsResult {
                        grants: threads.guest.map(grant).into_iter().collect(),
                        ..Default::default()
                    },
                ))
            }
            proto::rpc_call::Input::GetAgentAccess(input)
                if !threads.away && !threads.guest_unread =>
            {
                let guest = input.user_id == 3 && threads.guest.is_some();
                Some(proto::rpc_result::Result::GetAgentAccess(
                    proto::GetAgentAccessResult {
                        operations: if guest { guest_operations() } else { vec![] },
                        ..Default::default()
                    },
                ))
            }
            proto::rpc_call::Input::GetUsers(input) if !threads.away && !threads.guest_unread => {
                let user = |id: &i64| proto::User {
                    id: *id,
                    bot: Some(*id == 5),
                    bot_info: (*id == 5).then_some(proto::BotInfo {
                        owner: Some(proto::bot_info::Owner::OwnerUserId(1)),
                    }),
                    ..Default::default()
                };
                Some(proto::rpc_result::Result::GetUsers(proto::GetUsersResult {
                    users: input.user_ids.iter().map(user).collect(),
                }))
            }
            proto::rpc_call::Input::GetChat(_)
            | proto::rpc_call::Input::GetUsers(_)
            | proto::rpc_call::Input::GetMessages(_)
            | proto::rpc_call::Input::ListAgentGrants(_)
            | proto::rpc_call::Input::GetAgentAccess(_)
            | proto::rpc_call::Input::GetAgentParticipations(_) => {
                threads.refused += 1;
                None
            }
            proto::rpc_call::Input::SendMessage(input) => {
                let known = known(input.peer_id).is_some();
                threads.posts += usize::from(known);
                let text = input.message.clone().unwrap_or_default();
                threads.quotes.push((text, input.reply_to_msg_id));
                threads.answers.map(|message_id| {
                    let sent = proto::UpdateMessageId {
                        message_id,
                        random_id: input.random_id.unwrap_or_default(),
                    };
                    let update = Some(proto::update::Update::UpdateMessageId(sent));
                    proto::rpc_result::Result::SendMessage(proto::SendMessageResult {
                        updates: vec![proto::Update {
                            update,
                            ..Default::default()
                        }],
                        ..Default::default()
                    })
                })
            }
            proto::rpc_call::Input::SendComposeAction(input) => {
                threads.working += usize::from(input.action.is_some());
                None
            }
            _ => None,
        };
        let error = match threads.gone {
            true => (inline_client::ClientErrorCategory::InvalidInput, "gone"),
            false => (inline_client::ClientErrorCategory::Network, "lost"),
        };
        let error = || inline_client::BackendError::new(error.0, error.1);
        Box::pin(std::future::ready(result.ok_or_else(error)))
    });
    threads
}

/// "Guest, which one?", written now.
fn asking(user_id: i64) -> proto::Message {
    let mention = proto::MessageEntity {
        length: 5,
        entity: Some(proto::message_entity::Entity::Mention(
            proto::message_entity::MessageEntityMention {
                user_id,
                ..Default::default()
            },
        )),
        ..Default::default()
    };
    let now = std::time::UNIX_EPOCH.elapsed().unwrap().as_secs();
    proto::Message {
        date: now as i64,
        message: Some("Guest, which one?".into()),
        entities: Some(proto::MessageEntities {
            entities: vec![mention],
        }),
        ..Default::default()
    }
}

fn guest_operations() -> Vec<i32> {
    use proto::AgentGrantOperation::{Invoke, Steer};
    vec![Invoke as i32, Steer as i32]
}

/// Past the point where a message for the agent gets a notice, with this many
/// chats waiting.
async fn refused_for_long(threads: &Mutex<Threads>, waiting: usize) {
    let enough = threads.lock().unwrap().refused + waiting * 2 * HELD_LOOKUPS_BEFORE_NOTICE;
    until(|| threads.lock().unwrap().refused > enough).await;
}

fn mention(chat_id: i64, message_id: i64) -> ClientEvent {
    let mut message = mention_from_agent(message_id);
    message.chat_id = InlineId::new(chat_id);
    message.metadata.sender_is_bot = Some(false);
    ClientEvent::MessageStored { message }
}

/// While Inline doesn't say whose thread it is, a message waits and nobody is
/// told: it may be the first of a thread started for the agent, or one between
/// other people.
#[tokio::test]
async fn a_message_waits_until_inline_says_whose_thread_it_is() {
    use inline_agent_bridge::harness::{ChildId, ChildKind, ChildRef};
    use proto::DialogFollowMode::{Following, Unfollowed, Unspecified};
    let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let threads = threads(
        &backend,
        &[
            (21, 2, Unspecified),
            (22, 2, Unfollowed),
            (23, 1, Following),
            (24, 2, Unspecified),
        ],
    );
    threads.lock().unwrap().away = true;
    backend.push_event_batch(vec![
        typed(21, 541, "first"),
        typed(22, 542, "lunch?"),
        typed(23, 543, "followed"),
        typed(24, 544, "do it"),
        typed(24, 545, "/stop"),
        typed(24, 546, "after it"),
        typed(21, 547, "second"),
        mention(22, 548),
        typed(10, 549, "elsewhere"),
    ]);
    until(|| texts(&harness) == ["elsewhere"]).await;
    refused_for_long(&threads, 4).await;
    assert_eq!(texts(&harness), ["elsewhere"]);
    assert_eq!(threads.lock().unwrap().posts, 0);

    *harness.session.children.lock().unwrap() = vec![ChildRef {
        id: ChildId::new("shell-1").unwrap(),
        kind: ChildKind::BackgroundTask,
    }];
    threads.lock().unwrap().away = false;
    until(|| texts(&harness).len() == 7).await;
    // The one /stop ran as well, in its place.
    until(|| *harness.session.stops.lock().unwrap() == ["shell-1"]).await;
    // Known now, so the next ones don't wait.
    threads.lock().unwrap().away = true;
    backend.push_event_batch(vec![
        typed(21, 550, "third"),
        typed(23, 551, "followed too"),
    ]);
    until(|| texts(&harness).len() == 9).await;
    let taken = texts(&harness);
    let of = |wanted: &[&str]| -> Vec<String> {
        let taken = taken.iter().filter(|text| wanted.contains(&text.as_str()));
        taken.cloned().collect()
    };
    assert_eq!(
        of(&["first", "second", "third"]),
        ["first", "second", "third"]
    );
    assert_eq!(
        of(&["followed", "followed too"]),
        ["followed", "followed too"]
    );
    assert_eq!(of(&["do it", "after it"]), ["do it", "after it"]);
    // Between others, up to the mention.
    assert_eq!(
        of(&["lunch?", "@Fault handle this"]),
        ["@Fault handle this"]
    );
}

/// One waiting in a thread the bot was taken out of is let go, and the thread
/// works again once the bot is back.
#[tokio::test]
async fn a_waiting_message_ends_when_the_bot_is_taken_out_of_the_thread() {
    let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let threads = threads(&backend, &[(21, 2, proto::DialogFollowMode::Unspecified)]);
    threads.lock().unwrap().away = true;
    backend.push_event_batch(vec![typed(21, 541, "first")]);
    refused_for_long(&threads, 1).await;
    assert_eq!(threads.lock().unwrap().posts, 0);
    threads.lock().unwrap().gone = true;
    // It says that it could not take it, which is refused as well.
    until(|| threads.lock().unwrap().posts == 1).await;
    {
        let mut threads = threads.lock().unwrap();
        (threads.away, threads.gone) = (false, false);
    }
    backend.push_event_batch(vec![typed(21, 542, "second")]);
    until(|| texts(&harness) == ["second"]).await;
}

/// Whose thread it is and whether the agent follows it come from one answer.
#[tokio::test]
async fn a_new_thread_is_read_once() {
    use proto::DialogFollowMode::{Following, Unfollowed, Unspecified};
    let (owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    owner.store(true, Ordering::SeqCst);
    for (chat, follow) in [(21, Unspecified), (22, Following), (24, Unfollowed)] {
        let threads = threads(&backend, &[(chat, 2, follow)]);
        let taken = texts(&harness).len();
        backend.push_event_batch(vec![
            typed(chat, 541 + chat, "first"),
            typed(10, 641 + chat, "elsewhere"),
        ]);
        let own = usize::from(chat != 24);
        until(|| texts(&harness).len() == taken + own + 1).await;
        assert_eq!(threads.lock().unwrap().read, 1, "chat {chat}");
    }
}

/// A waiting message is asked about again as soon as the connection is back,
/// however long the wait has become.
#[tokio::test]
async fn a_waiting_message_goes_on_when_the_connection_is_back() {
    let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let threads = threads(&backend, &[(21, 2, proto::DialogFollowMode::Unspecified)]);
    threads.lock().unwrap().away = true;
    backend.push_event_batch(vec![typed(21, 541, "first")]);
    // Every short wait is used up. The next one is a minute.
    let short = HELD_LOOKUP_RETRIES.len();
    for tries in (1..short).step_by(20).chain([short]) {
        until(|| threads.lock().unwrap().refused >= tries).await;
    }
    threads.lock().unwrap().away = false;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(texts(&harness).is_empty());
    backend.push_event_batch(vec![ClientEvent::StatusChanged {
        status: inline_client::ClientStatus::Connected,
        failure: None,
    }]);
    until(|| texts(&harness) == ["first"]).await;
}

/// The first mention in a shared thread waits as well when only the agent's
/// part in it can't be read, and a changed part is read again.
#[tokio::test]
async fn a_first_mention_waits_until_the_agents_part_is_known() {
    let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let threads = threads(&backend, &[(31, 1, proto::DialogFollowMode::Following)]);
    threads.lock().unwrap().part = None;
    backend.push_event_batch(vec![mention(31, 551)]);
    refused_for_long(&threads, 1).await;
    assert!(texts(&harness).is_empty());
    assert_eq!(threads.lock().unwrap().posts, 0);
    threads.lock().unwrap().part = Some(proto::AgentParticipationMode::Active);
    until(|| texts(&harness).len() == 1).await;

    threads.lock().unwrap().part = Some(proto::AgentParticipationMode::MentionsOnly);
    backend.push_event_batch(vec![
        ClientEvent::AgentAccessChanged {
            chat_id: Some(InlineId::new(31)),
            user_id: None,
        },
        typed(31, 552, "lunch?"),
        typed(10, 553, "elsewhere"),
    ]);
    until(|| texts(&harness).len() == 2).await;
    assert_eq!(texts(&harness), ["@Fault handle this", "elsewhere"]);
}

/// Whom a reply answers decides whether it is for the agent, in its own threads
/// too. While Inline doesn't say who wrote that message, the reply waits; one
/// that names the agent doesn't.
#[tokio::test]
async fn a_reply_waits_until_inline_says_whom_it_answers() {
    use proto::DialogFollowMode::Unspecified;
    let (owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    owner.store(true, Ordering::SeqCst);
    let threads = threads(&backend, &[(21, 2, Unspecified), (31, 1, Unspecified)]);
    // Before this run: 401 by the agent, 402 by the sender, 403 by someone else.
    threads.lock().unwrap().written = HashMap::from([(401, 2), (402, 1), (403, 3)]);
    let reply = |event: ClientEvent, to: i64| {
        let ClientEvent::MessageStored { mut message } = event else {
            unreachable!()
        };
        message.reply_to_message_id = Some(InlineId::new(to));
        ClientEvent::MessageStored { message }
    };
    backend.push_event_batch(vec![typed(21, 581, "first"), mention(31, 582)]);
    until(|| texts(&harness).len() == 2).await;
    threads.lock().unwrap().away = true;
    backend.push_event_batch(vec![reply(mention(21, 583), 403)]);
    until(|| texts(&harness).len() == 3).await;
    backend.push_event_batch(vec![
        reply(typed(21, 584, "about your answer"), 401),
        reply(typed(21, 585, "about mine"), 402),
        reply(typed(21, 586, "lunch?"), 403),
        typed(21, 587, "last"),
        reply(typed(31, 588, "go on"), 401),
        reply(typed(31, 589, "lunch?"), 403),
        reply(mention(31, 590), 403),
        reply(typed(21, 592, "about one that is gone"), 404),
        // In the DM nobody else can be meant.
        reply(typed(9, 591, "elsewhere"), 402),
    ]);
    until(|| texts(&harness).len() == 4).await;
    refused_for_long(&threads, 2).await;
    assert_eq!(texts(&harness)[3..], ["elsewhere"]);
    // Only the question about the message is still open here.
    threads.lock().unwrap().part = None;
    threads.lock().unwrap().away = false;
    until(|| texts(&harness).len() == 10).await;
    let answered = &texts(&harness)[4..];
    let of = |wanted: &[&str]| -> Vec<String> {
        let mut texts = answered.to_vec();
        texts.retain(|text| wanted.contains(&text.as_str()));
        texts
    };
    let own = [
        "about your answer",
        "about mine",
        "last",
        "about one that is gone",
    ];
    assert_eq!(of(&own), own);
    let shared = ["go on", "@Fault handle this"];
    assert_eq!(of(&shared), shared);

    // The agent learns which message is meant, and whose it is.
    let signed = |event: ClientEvent| {
        let ClientEvent::MessageStored { mut message } = event else {
            unreachable!()
        };
        message.metadata.via = Some(inline_client::MessageViaRecord {
            app: Some("codex".into()),
            ..Default::default()
        });
        ClientEvent::MessageStored { message }
    };
    backend.push_event_batch(vec![
        reply(typed(9, 593, "about mine here"), 402),
        signed(reply(typed(9, 594, "from another agent of mine"), 401)),
    ]);
    until(|| texts(&harness).len() == 12).await;
    let meant = |text: &str| {
        let received = harness.session.received.lock().unwrap();
        let mut received = received.iter();
        let input = received.find(|input| input.content.text == text).unwrap();
        let envelope = input.content.envelope.as_ref().unwrap();
        (envelope.reply_to_message_id, envelope.reply_to_user_id)
    };
    assert_eq!(meant("elsewhere"), (Some(402), Some(2)));
    assert_eq!(meant("about mine here"), (Some(402), Some(1)));
    assert_eq!(meant("from another agent of mine"), (Some(401), Some(2)));
}

/// Every chat numbers its messages from one, so the agent's message in one has
/// the number of someone else's in another.
#[tokio::test]
async fn a_reply_to_someone_elses_message_with_an_agent_messages_number_stays_theirs() {
    use proto::DialogFollowMode::Unspecified;
    let (owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    owner.store(true, Ordering::SeqCst);
    let threads = threads(&backend, &[(21, 2, Unspecified), (31, 1, Unspecified)]);
    threads.lock().unwrap().answers = Some(403);
    let reply = |event: ClientEvent, to: i64| {
        let ClientEvent::MessageStored { mut message } = event else {
            unreachable!()
        };
        message.reply_to_message_id = Some(InlineId::new(to));
        ClientEvent::MessageStored { message }
    };
    backend.push_event_batch(vec![typed(21, 611, "/help"), mention(31, 612)]);
    until(|| threads.lock().unwrap().posts > 0 && texts(&harness).len() == 1).await;
    // 403 is gone in this one.
    backend.push_event_batch(vec![
        reply(typed(31, 613, "lunch?"), 403),
        typed(10, 614, "elsewhere"),
    ]);
    let asked = "@Fault handle this";
    until(|| texts(&harness).contains(&"elsewhere".to_owned())).await;
    assert_eq!(texts(&harness), [asked, "elsewhere"]);
    threads.lock().unwrap().written = HashMap::from([(403, 3)]);
    threads.lock().unwrap().away = true;
    backend.push_event_batch(vec![
        reply(typed(31, 615, "dinner?"), 403),
        typed(10, 616, "there"),
    ]);
    refused_for_long(&threads, 1).await;
    until(|| texts(&harness).contains(&"there".to_owned())).await;
    assert_eq!(texts(&harness), [asked, "elsewhere", "there"]);
    threads.lock().unwrap().away = false;
    backend.push_event_batch(vec![mention(31, 617)]);
    until(|| texts(&harness).len() == 4).await;
    assert_eq!(texts(&harness), [asked, "elsewhere", "there", asked]);
}

/// While Inline doesn't say what a guest may do, their message for the agent
/// waits, and they aren't told that they have no access. What people say to
/// each other doesn't wait, nor does the owner.
#[tokio::test]
async fn a_guests_message_waits_until_inline_says_what_they_may_do() {
    use proto::DialogFollowMode::{Following, Unspecified};
    let from = |sender: i64, event: ClientEvent| {
        let ClientEvent::MessageStored { mut message } = event else {
            unreachable!()
        };
        message.sender_id = InlineId::new(sender);
        ClientEvent::MessageStored { message }
    };
    for guest in [Guest::Named, Guest::Member] {
        let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
        let chats = [
            (21, 2, Unspecified),
            (31, 1, Unspecified),
            (41, 1, Following),
        ];
        let threads = threads(&backend, &chats);
        {
            let mut threads = threads.lock().unwrap();
            threads.guest = Some(guest);
            threads.guest_unread = true;
        }
        backend.push_event_batch(vec![from(3, typed(31, 601, "lunch?")), mention(31, 602)]);
        until(|| texts(&harness).len() == 1).await;
        let posts = threads.lock().unwrap().posts;
        backend.push_event_batch(vec![
            from(3, typed(21, 603, "in the agent's own")),
            from(3, mention(31, 604)),
            from(3, typed(41, 605, "in one it follows")),
            typed(10, 606, "elsewhere"),
        ]);
        until(|| texts(&harness).len() == 2).await;
        refused_for_long(&threads, 3).await;
        assert_eq!(texts(&harness)[1..], ["elsewhere"]);
        assert_eq!(threads.lock().unwrap().posts, posts);
        threads.lock().unwrap().guest_unread = false;
        until(|| texts(&harness).len() == 5).await;
        // Someone without access is still refused.
        backend.push_event_batch(vec![
            from(4, typed(21, 607, "me too")),
            typed(21, 608, "last"),
        ]);
        until(|| texts(&harness).len() == 6).await;
        assert_eq!(texts(&harness)[5..], ["last"]);
    }
}

/// `/stop` drops every message its thread still holds while Inline doesn't
/// answer: also a guest's, when it is what they may do that isn't known.
#[tokio::test]
async fn a_stop_drops_a_guests_message_that_still_waits() {
    use proto::DialogFollowMode::Unspecified;
    let from_guest = |event: ClientEvent| {
        let ClientEvent::MessageStored { mut message } = event else {
            unreachable!()
        };
        message.sender_id = InlineId::new(3);
        ClientEvent::MessageStored { message }
    };
    let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let threads = threads(&backend, &[(21, 2, Unspecified), (31, 1, Unspecified)]);
    {
        let mut threads = threads.lock().unwrap();
        threads.guest = Some(Guest::Named);
        threads.guest_unread = true;
    }
    // In the agent's own thread and in one between people, where it works.
    backend.push_event_batch(vec![typed(21, 621, "one"), mention(31, 622)]);
    until(|| texts(&harness).len() == 2).await;
    let posts = threads.lock().unwrap().posts;
    backend.push_event_batch(vec![
        from_guest(typed(21, 623, "wait for me")),
        from_guest(mention(31, 624)),
    ]);
    refused_for_long(&threads, 2).await;
    backend.push_event_batch(vec![
        typed(21, 625, "/stop"),
        typed(31, 626, "/stop@fault_bot"),
    ]);
    // Both threads hear what it did.
    until(|| threads.lock().unwrap().posts >= posts + 2).await;
    threads.lock().unwrap().guest_unread = false;
    backend.push_event_batch(vec![
        typed(21, 627, "next"),
        from_guest(typed(21, 628, "and me")),
        mention(31, 629),
    ]);
    until(|| texts(&harness).len() == 5).await;
    let dropped = [(21, 623), (31, 624)].map(|(chat, n)| input_id(2, chat, n, "direct"));
    let received = received_ids(&harness);
    assert!(dropped.iter().all(|id| !received.contains(id)));
}

/// Another agent may do what its owner may. While Inline doesn't say whose it
/// is, its message waits as well. Once that is known, the list of grants isn't
/// needed for it.
#[tokio::test]
async fn an_agents_message_waits_until_inline_says_whose_it_is() {
    let from_agent = |message_id: i64| {
        let mut message = mention_from_agent(message_id);
        message.chat_id = InlineId::new(31);
        message.sender_id = InlineId::new(5);
        ClientEvent::MessageStored { message }
    };
    let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let threads = threads(&backend, &[(31, 1, proto::DialogFollowMode::Unspecified)]);
    threads.lock().unwrap().guest_unread = true;
    backend.push_event_batch(vec![from_agent(611), typed(10, 612, "elsewhere")]);
    until(|| texts(&harness).len() == 1).await;
    refused_for_long(&threads, 1).await;
    assert_eq!(texts(&harness), ["elsewhere"]);
    threads.lock().unwrap().guest_unread = false;
    until(|| texts(&harness).len() == 2).await;
    {
        let mut threads = threads.lock().unwrap();
        threads.guest = Some(Guest::Named);
        threads.guest_unread = true;
    }
    let changed = ClientEvent::AgentAccessChanged {
        chat_id: None,
        user_id: None,
    };
    backend.push_event_batch(vec![changed, from_agent(613)]);
    until(|| texts(&harness).len() == 3).await;
}

/// A thread between people that is made the agent's: what the bridge knew no
/// longer counts, and its first message for the agent waits.
#[tokio::test]
async fn a_thread_that_changed_while_nothing_ran_is_asked_about_again() {
    use proto::DialogFollowMode::Unspecified;
    let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let threads = threads(&backend, &[(32, 1, Unspecified)]);
    backend.push_event_batch(vec![typed(32, 561, "lunch?"), typed(10, 562, "elsewhere")]);
    until(|| texts(&harness) == ["elsewhere"]).await;
    {
        let mut threads = threads.lock().unwrap();
        threads.chats.insert(32, (2, Unspecified));
        threads.away = true;
    }
    backend.push_event_batch(vec![
        ClientEvent::ChatUpserted {
            chat_id: InlineId::new(32),
        },
        typed(32, 563, "now you"),
    ]);
    refused_for_long(&threads, 1).await;
    assert_eq!(texts(&harness), ["elsewhere"]);
    threads.lock().unwrap().away = false;
    until(|| texts(&harness).len() == 2).await;
    assert_eq!(texts(&harness), ["elsewhere", "now you"]);
}

/// Where the agent works, what the bridge last knew counts: a `/stop` in a
/// shared thread goes through while Inline answers nothing about it.
#[tokio::test]
async fn a_stop_in_a_shared_thread_never_waits_for_inline() {
    use inline_agent_bridge::harness::{ChildId, ChildKind, ChildRef};
    let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let threads = threads(&backend, &[(31, 1, proto::DialogFollowMode::Unspecified)]);
    backend.push_event_batch(vec![mention(31, 571)]);
    until(|| texts(&harness).len() == 1).await;
    threads.lock().unwrap().away = true;
    let stops = || harness.session.stops.lock().unwrap().clone();
    let works = |id: &str| {
        *harness.session.children.lock().unwrap() = vec![ChildRef {
            id: ChildId::new(id).unwrap(),
            kind: ChildKind::BackgroundTask,
        }];
    };
    works("shell-1");
    backend.push_event_batch(vec![typed(31, 572, "/stop@fault_bot")]);
    until(|| stops().len() == 1).await;
    // Nor after Inline said that who takes part here changed.
    works("shell-2");
    backend.push_event_batch(vec![
        ClientEvent::AgentAccessChanged {
            chat_id: Some(InlineId::new(31)),
            user_id: None,
        },
        typed(31, 573, "/stop@fault_bot"),
    ]);
    until(|| stops().len() == 2).await;
    assert_eq!(stops(), ["shell-1", "shell-2"]);
}

/// Nor for what someone else may do, who Inline said may stop the agent: from
/// the app's button and by `/stop`.
#[tokio::test]
async fn someone_who_may_stop_the_agent_still_can_while_inline_cant_say() {
    use inline_agent_bridge::harness::{ChildId, ChildKind, ChildRef};
    let from_guest = |event: ClientEvent| {
        let ClientEvent::MessageStored { mut message } = event else {
            unreachable!()
        };
        message.sender_id = InlineId::new(3);
        ClientEvent::MessageStored { message }
    };
    for guest in [Guest::Named, Guest::Member] {
        let (_owner, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
        let threads = threads(&backend, &[(21, 2, proto::DialogFollowMode::Unspecified)]);
        threads.lock().unwrap().guest = Some(guest);
        backend.push_event_batch(vec![from_guest(typed(21, 581, "go"))]);
        until(|| texts(&harness).len() == 1).await;
        threads.lock().unwrap().guest_unread = true;
        let stops = || harness.session.stops.lock().unwrap().clone();
        let works = |id: &str| {
            *harness.session.children.lock().unwrap() = vec![ChildRef {
                id: ChildId::new(id).unwrap(),
                kind: ChildKind::BackgroundTask,
            }];
        };
        // Who takes part here changed, so everyone's access is read again.
        let changed = ClientEvent::AgentAccessChanged {
            chat_id: Some(InlineId::new(21)),
            user_id: None,
        };
        let button = ClientEvent::AgentSessionControlRequested {
            interaction_id: InlineId::new(1),
            chat_id: InlineId::new(21),
            agent_session_id: InlineId::new(1),
            actor_user_id: InlineId::new(3),
            op: proto::AgentSessionControl::Stop as i32,
        };
        works("shell-1");
        backend.push_event_batch(vec![changed, button]);
        until(|| stops().len() == 1).await;
        works("shell-2");
        backend.push_event_batch(vec![from_guest(typed(21, 582, "/stop"))]);
        until(|| stops().len() == 2).await;
        assert_eq!(stops(), ["shell-1", "shell-2"]);
    }
}

/// The last answer counts only for stopping, only while Inline gives none, and
/// only until it says something else or that access changed.
#[tokio::test]
async fn the_last_answer_never_overrides_a_no_or_grants_more() {
    let changed = |chat_id: Option<i64>| ClientEvent::AgentAccessChanged {
        chat_id: chat_id.map(InlineId::new),
        user_id: None,
    };
    for guest in [Guest::Named, Guest::Member] {
        let backend = inline_client::InMemoryBackend::new();
        let threads = threads(&backend, &[]);
        let set = |guest: Option<Guest>, silent: bool| {
            let mut threads = threads.lock().unwrap();
            (threads.guest, threads.guest_unread) = (guest, silent);
        };
        let (mut runtime, _harness, _cleanup) = session_fixture_on(false, false, true, backend);
        let access = runtime.agent.access.clone();
        set(Some(guest), false);
        assert!(access.may_stop(3).await && !access.may_stop(4).await);
        set(Some(guest), true);
        runtime.handle(&changed(Some(9))).await.unwrap();
        assert!(access.may_stop(3).await);
        assert!(!access.may_stop(4).await && !access.may_stop(6).await);
        let others = access.grants(3).await;
        assert_eq!(others, Grants::NONE);
        // Inline says no: that is its last answer, also once it is silent.
        for silent in [false, true] {
            set(if silent { Some(guest) } else { None }, silent);
            runtime.handle(&changed(Some(9))).await.unwrap();
            assert!(!access.may_stop(3).await);
        }
        // It says yes again, and then that someone's access changed.
        set(Some(guest), false);
        runtime.handle(&changed(Some(9))).await.unwrap();
        assert!(access.may_stop(3).await);
        set(Some(guest), true);
        runtime.handle(&changed(None)).await.unwrap();
        assert!(!access.may_stop(3).await);
    }
}

/// Nor in one whose work goes on after a restart.
#[tokio::test]
async fn a_stop_after_a_restart_never_waits_for_inline() {
    use inline_agent_bridge::harness::{ChildId, ChildKind, ChildRef};
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, _cleanup) = session_fixture_on(false, false, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.loop_roots.insert(31, 31);
    let threads = threads(&backend, &[(31, 1, proto::DialogFollowMode::Unspecified)]);
    threads.lock().unwrap().answers = Some(601);
    let sent = input_id(2, 31, 571, "direct");
    runtime.agent.ledger.begin(&sent, 31, 571, 1).unwrap();
    runtime.agent.ledger.set(&sent, InputState::Sent).unwrap();
    runtime.recover().await;
    until(|| state(&runtime, &sent) == Some(InputState::Failed)).await;
    threads.lock().unwrap().away = true;
    *harness.session.children.lock().unwrap() = vec![ChildRef {
        id: ChildId::new("shell-1").unwrap(),
        kind: ChildKind::BackgroundTask,
    }];
    let stop = typed(31, 572, "/stop@fault_bot");
    runtime.handle(&stop).await.unwrap();
    until(|| *harness.session.stops.lock().unwrap() == ["shell-1"]).await;
}

/// The sender hears once that a held message still waits, not after
/// minutes of silence.
#[tokio::test]
async fn a_sender_hears_that_a_held_message_still_waits() {
    let (back, backend, harness, _stop, _cleanup) = running_with_owner_away().await;
    let posted = record_posts(&backend);
    backend.push_event_batch(vec![typed(9, 521, "first"), typed(9, 522, "second")]);
    let waits = "Fault can't start this yet because Inline isn't answering.";
    until(|| posted.lock().unwrap().containing(waits) == 1).await;
    back.store(true, Ordering::SeqCst);
    until(|| texts(&harness) == ["first", "second"]).await;
    assert_eq!(posted.lock().unwrap().containing(waits), 1);
}

/// A bridge that stopped takes no more messages: the next start gets them.
#[tokio::test]
async fn a_message_after_the_bridge_stopped_waits_for_the_next_start() {
    use inline_client::ClientBackend;
    let backend = inline_client::InMemoryBackend::new();
    let (runtime, _harness, _cleanup) = session_fixture_on(false, false, true, backend.clone());
    // `run_v2_provider` keeps this handle until after its events are gone.
    let bot = runtime.agent.bot.clone();
    let mut events = bot.take_lossless_events().unwrap();
    bot.connect(inline_client::ConnectRequest::new(
        inline_client::AuthCredential::AccessToken {
            token: inline_client::AuthToken::try_new("lab").unwrap(),
        },
    ))
    .await
    .unwrap();
    runtime
        .run(&mut events, std::future::ready(()))
        .await
        .unwrap();
    drop(events);
    backend.push_event_batch(vec![typed(10, 531, "anyone there?")]);
    // Time enough for a client that still runs to take it.
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    let waiting = tokio::time::timeout(
        std::time::Duration::from_millis(100),
        backend.receive_events(),
    )
    .await
    .expect("the stopped bridge took the message")
    .unwrap();
    assert!(matches!(
        &waiting[..],
        [ClientEvent::MessageStored { message }] if message.message_id.get() == 531
    ));
    drop(bot);
}

/// The bridge gives a stopping provider 15 seconds, and it still has to end
/// its works and close its client in them.
#[tokio::test(start_paused = true)]
async fn an_offline_report_nobody_answers_does_not_hold_up_the_stop() {
    let backend = inline_client::InMemoryBackend::new();
    let (runtime, _harness, _cleanup) = session_fixture_on(false, false, true, backend.clone());
    let asked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let seen = asked.clone();
    backend.handle_rpc(move |_, input| match input {
        proto::rpc_call::Input::ReportAgentRuntime(report)
            if report.status() == proto::AgentRuntimeStatus::Offline =>
        {
            seen.store(true, Ordering::SeqCst);
            Box::pin(std::future::pending())
        }
        _ => Box::pin(std::future::ready(Err(inline_client::BackendError::new(
            inline_client::ClientErrorCategory::Network,
            "offline",
        )))),
    });
    let bot = runtime.agent.bot.clone();
    let mut events = bot.take_lossless_events().unwrap();
    bot.connect(inline_client::ConnectRequest::new(
        inline_client::AuthCredential::AccessToken {
            token: inline_client::AuthToken::try_new("lab").unwrap(),
        },
    ))
    .await
    .unwrap();
    tokio::time::timeout(
        std::time::Duration::from_secs(10),
        runtime.run(&mut events, std::future::ready(())),
    )
    .await
    .expect("the stop waited for the report")
    .unwrap();
    assert!(asked.load(Ordering::SeqCst));
}

/// Deliveries of `events` to a connected bot, as the run loop gets them.
async fn deliveries(
    runtime: &Runtime,
    backend: &inline_client::InMemoryBackend,
    events: Vec<ClientEvent>,
) -> (LosslessEventReceiver, Vec<LosslessEventDelivery>) {
    let bot = runtime.agent.bot.clone();
    let mut receiver = bot.take_lossless_events().unwrap();
    bot.connect(inline_client::ConnectRequest::new(
        inline_client::AuthCredential::AccessToken {
            token: inline_client::AuthToken::try_new("lab").unwrap(),
        },
    ))
    .await
    .unwrap();
    let count = events.len();
    backend.push_event_batch(events);
    let mut deliveries = Vec::new();
    while deliveries.len() < count {
        let delivery = receiver.recv_delivery().await.unwrap();
        if matches!(delivery.event(), ClientEvent::MessageStored { .. }) {
            deliveries.push(delivery);
        } else {
            delivery.ack().await.unwrap();
        }
    }
    (receiver, deliveries)
}

/// Another bot's message, which is for this agent only with a mention.
fn from_agent(message_id: i64, mentioned: bool) -> ClientEvent {
    let mut message = mention_from_agent(message_id);
    if !mentioned {
        message.metadata.entities.clear();
    }
    ClientEvent::MessageStored { message }
}

/// Giving up on a held chat answers what was meant for the agent, once per
/// message, and stays out of what others said to each other meanwhile.
#[tokio::test]
async fn a_held_chat_given_up_answers_only_what_was_for_the_agent() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    let failures = Arc::new(AtomicUsize::new(usize::MAX));
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(FlakyOwner(failures.clone()));
    runtime.agent.names.remember(1, "Helper".into()).await;
    runtime.loop_roots.insert(9, 9);
    let (_events, held) = deliveries(
        &runtime,
        &backend,
        vec![
            from_agent(601, true),
            from_agent(602, false),
            // Edited while it waits.
            from_agent(601, true),
            from_agent(603, true),
        ],
    )
    .await;
    for delivery in held {
        runtime.deliver(delivery).await.unwrap();
    }
    assert_eq!(runtime.held[&9].deliveries.len(), 4);
    runtime
        .take_held(
            9,
            Some(Err(LookupError::Passing("connection closed".into()))),
        )
        .await
        .unwrap();
    assert_eq!(
        posted
            .lock()
            .unwrap()
            .containing("Fault could not take this: connection closed"),
        2
    );
    assert!(runtime.held.is_empty() && runtime.looked_up.is_empty());
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    // The next message is looked up afresh.
    failures.store(0, Ordering::SeqCst);
    runtime.on_message(&mention_from_agent(604)).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Refuses to name a thread's work, as Inline does for a chat the owner
/// cannot open.
struct RefusingOwner;
impl OwnerCalls for RefusingOwner {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        Owner.connect(input)
    }
    fn lookup(
        &self,
        _: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        Box::pin(async { Err(LookupError::Final("PEER_ID_INVALID".into())) })
    }
}

/// Asking again would not help, so the sender hears at once and the chat's
/// next messages are not held behind this one.
#[tokio::test]
async fn a_chat_the_owner_cannot_open_is_answered_at_once() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, false, true, backend.clone());
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(RefusingOwner);
    runtime.agent.names.remember(1, "Helper".into()).await;
    runtime.loop_roots.insert(9, 9);
    let (_events, taken) = deliveries(&runtime, &backend, vec![from_agent(611, true)]).await;
    for delivery in taken {
        runtime.deliver(delivery).await.unwrap();
    }
    assert!(runtime.held.is_empty());
    let posted = posted.lock().unwrap();
    assert_eq!(
        posted.containing("Fault could not take this: Inline doesn't let it work in this chat."),
        1,
        "{:?}",
        posted.messages
    );
}

/// A session that closed on Stop (a stuck Pi) opens again for a message
/// that was already on its way.
#[tokio::test]
async fn a_session_closed_by_stop_opens_again_for_the_next_message() {
    let (runtime, harness, mut cleanup) = session_fixture(false, true, true);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (_, command) = input(&runtime, 700);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    harness.session.closes_on_stop.store(true, Ordering::SeqCst);
    let (reply, answer) = oneshot::channel();
    tx.send(Command::Control {
        control: Control::Stop,
        actor: 1,
        reply,
    })
    .await
    .unwrap();
    let (next, command) = input(&runtime, 701);
    tx.send(command).await.unwrap();
    assert_eq!(answer.await.unwrap(), None);
    until(|| state(&runtime, &next) == Some(InputState::Accepted)).await;
    assert_eq!(harness.opened.lock().unwrap().len(), 2);
}

/// An agent that exits ends its turn and then says it is gone. A message
/// that waited for the turn is not sent to it: it runs first when the next
/// message starts the agent again.
#[tokio::test]
async fn a_message_held_as_its_agent_exits_is_kept() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, false, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (_, command) = input(&runtime, 705);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    let (held, command) = input(&runtime, 706);
    tx.send(command).await.unwrap();
    until(|| posted.lock().unwrap().containing("Runs after") == 1).await;
    finish(&harness, inline_agent_bridge::TurnOutcome::ConnectionLost);
    harness.session.hub.emit(Event::State {
        state: inline_agent_bridge::harness::RunState::Offline,
    });
    let gone = "Fault stopped unexpectedly. Your next message starts it again. The message that waits runs with your next one.";
    until(|| posted.lock().unwrap().containing(gone) == 1).await;
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 1);
    assert_eq!(state(&runtime, &held), Some(InputState::Pending));
    let (next, command) = input(&runtime, 707);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &held) == Some(InputState::Accepted)).await;
    assert_eq!(state(&runtime, &next), Some(InputState::Pending));
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| state(&runtime, &next) == Some(InputState::Accepted)).await;
    assert_eq!(harness.opened.lock().unwrap().len(), 2);
}

/// Codex keeps the sign-in it started with, so after a refused one the thread
/// opens again before the next message. That runs once, and nothing is said.
#[tokio::test]
async fn a_session_that_no_longer_works_reopens_before_the_next_message() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (first, command) = input(&runtime, 720);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    finish(
        &harness,
        inline_agent_bridge::TurnOutcome::AuthenticationRequired,
    );
    // It stays so, as while another thread keeps the old Codex: each message
    // tries once.
    harness.session.reopen_first.store(true, Ordering::SeqCst);
    let (second, command) = input(&runtime, 721);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &second) == Some(InputState::Accepted)).await;
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    let (third, command) = input(&runtime, 722);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &third) == Some(InputState::Accepted)).await;
    assert_eq!(received_ids(&harness), [first, second, third]);
    {
        let opened = harness.opened.lock().unwrap();
        assert_eq!(opened.len(), 3);
        assert!(matches!(opened[1].mode, OpenMode::Resume { .. }));
    }
    assert_eq!(posted.lock().unwrap().containing("stopped"), 0);
    assert_eq!(posted.lock().unwrap().containing("released"), 0);
}

/// Starts a turn that runs a command, and waits for its progress.
async fn working_turn(
    runtime: &Runtime,
    harness: &FakeHarness,
    tx: &work::CommandSender,
    posted: &Mutex<Posted>,
) {
    let (id, command) = input(runtime, 710);
    tx.send(command).await.unwrap();
    until(|| live(harness)).await;
    harness.session.hub.emit(Event::Turn {
        turn: harness.session.live.lock().unwrap().clone().unwrap(),
        phase: inline_agent_bridge::harness::TurnPhase::Started {
            inputs: vec![InputId::new(id).unwrap()],
        },
    });
    harness.session.hub.emit(runs("c1", "sleep 600"));
    until(|| posted.lock().unwrap().containing("Working") == 1).await;
}

async fn release(tx: &work::CommandSender) -> Option<String> {
    let (reply, answer) = oneshot::channel();
    tx.send(Command::Control {
        control: Control::Release(ReleaseCause::Asked),
        actor: 1,
        reply,
    })
    .await
    .unwrap();
    answer.await.unwrap()
}

/// `/release` in the middle of a turn stops it, posts what the agent wrote
/// last, and shows the command to continue once the session has closed:
/// Codex says so a moment later.
#[tokio::test]
async fn a_release_during_a_turn_stops_it_and_shows_how_to_continue() {
    for later in [false, true] {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
        let tx = spawn_work(&runtime, &mut cleanup);
        working_turn(&runtime, &harness, &tx, &posted).await;
        *harness.session.last_words.lock().unwrap() = Some("Half an answer".to_owned());
        harness.session.lets_go_later.store(later, Ordering::SeqCst);
        assert_eq!(release(&tx).await, None);
        until(|| posted.lock().unwrap().containing("Fault is released.") == 1).await;
        assert_eq!(*harness.session.stops.lock().unwrap(), ["interrupt"]);
        let posted = posted.lock().unwrap();
        let shown = &posted.messages;
        assert_eq!(posted.containing("Working"), 0, "{shown:?}");
        assert_eq!(posted.containing("Stopped after"), 1, "{shown:?}");
        assert_eq!(posted.containing("Half an answer"), 1, "{shown:?}");
        assert_eq!(posted.containing("--resume fault-session"), 1, "{shown:?}");
        assert_eq!(posted.containing("Releasing Fault."), 0, "{shown:?}");
        assert!(!posted.has_buttons(), "{shown:?}");
    }
}

/// Inline can take a minute to answer. The agent is stopped before Inline
/// hears of it, or it would work on until then.
#[tokio::test]
async fn a_stop_and_a_release_reach_the_agent_while_inline_does_not_answer() {
    for control in [Control::Stop, Control::Release(ReleaseCause::Asked)] {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (runtime, harness, mut cleanup) =
            session_fixture_on(false, true, true, backend.clone());
        let tx = spawn_work(&runtime, &mut cleanup);
        working_turn(&runtime, &harness, &tx, &posted).await;
        // What the turn's start reports is answered still.
        tokio::time::sleep(Duration::from_millis(50)).await;
        backend.handle_rpc(|_, input| {
            Box::pin(async move {
                match input {
                    proto::rpc_call::Input::UpdateAgentSessionState(_)
                    | proto::rpc_call::Input::SendMessage(_) => std::future::pending().await,
                    _ => Err(inline_client::BackendError::new(
                        inline_client::ClientErrorCategory::Network,
                        "offline",
                    )),
                }
            })
        });
        let (reply, answer) = oneshot::channel();
        tx.send(Command::Control {
            control,
            actor: 1,
            reply,
        })
        .await
        .unwrap();
        until(|| *harness.session.stops.lock().unwrap() == ["interrupt"]).await;
        // Whoever stopped it hears so at once too.
        if matches!(control, Control::Stop) {
            let answer = tokio::time::timeout(Duration::from_secs(1), answer).await;
            assert_eq!(answer.expect("no answer").unwrap(), None);
        }
    }
}

/// An agent can take a while to stop: the chat shows that it is stopping.
#[tokio::test]
async fn a_slow_stop_shows_as_stopping() {
    let backend = inline_client::InMemoryBackend::new();
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend.clone());
    let tx = spawn_work(&runtime, &mut cleanup);
    let (_, command) = input(&runtime, 711);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    let reported = Arc::new(Mutex::new(Vec::new()));
    let kept = reported.clone();
    backend.handle_rpc(move |_, input| {
        if let proto::rpc_call::Input::UpdateAgentSessionState(update) = input {
            kept.lock().unwrap().push(update.state.unwrap().run_state);
        }
        Box::pin(async {
            Ok(proto::rpc_result::Result::UpdateAgentSessionState(
                Default::default(),
            ))
        })
    });
    let end = Arc::new(tokio::sync::Semaphore::new(0));
    *harness.session.slow_stop.lock().unwrap() = Some(end.clone());
    let (reply, mut answer) = oneshot::channel();
    tx.send(Command::Control {
        control: Control::Stop,
        actor: 1,
        reply,
    })
    .await
    .unwrap();
    let stopping = proto::AgentRunState::Stopping as i32;
    until(|| reported.lock().unwrap().contains(&stopping)).await;
    assert_eq!(*harness.session.stops.lock().unwrap(), ["interrupt"]);
    assert!(answer.try_recv().is_err(), "answered before it stopped");
    end.add_permits(1);
    assert_eq!(answer.await.unwrap(), None);
}

/// A stopped turn is over for the rest of the bridge at once, not when Inline
/// has shown what it wrote: another task may start, and a fork goes on from it.
#[tokio::test]
async fn a_stopped_turn_is_over_before_inline_shows_it() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    runtime.ensure_work(9, None).await.unwrap();
    let tx = runtime.works[&9].tx.clone();
    let _ = turn_with_unread(&runtime, &harness, &tx).await;
    until(|| *runtime.works[&9].phase.borrow() == WorkPhase::Running).await;
    let turn = harness.session.live.lock().unwrap().clone();
    // What the turn's start reports is answered still.
    tokio::time::sleep(Duration::from_millis(50)).await;
    backend.handle_rpc(|_, _| Box::pin(std::future::pending()));
    let (reply, answer) = oneshot::channel();
    tx.send(Command::Control {
        control: Control::Stop,
        actor: 1,
        reply,
    })
    .await
    .unwrap();
    let answer = tokio::time::timeout(Duration::from_secs(1), answer).await;
    let next = "Stopped. The next message is running now.".to_owned();
    assert_eq!(answer.expect("no answer").unwrap(), Some(next));
    let work = &runtime.works[&9];
    assert_eq!(*work.phase.borrow(), WorkPhase::Idle);
    assert_eq!(work.fork_point().unwrap().1, turn);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// An agent whose turn goes on never closes the session, so the chat says
/// that it was not released, and the session stays open here.
#[tokio::test]
async fn a_release_whose_stop_is_refused_says_so() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    working_turn(&runtime, &harness, &tx, &posted).await;
    *harness.session.last_words.lock().unwrap() = Some("Half an answer".to_owned());
    harness.session.stop_refused.store(true, Ordering::SeqCst);
    assert_eq!(release(&tx).await, None);
    let refused =
        "Fault was not released, because its turn could not be stopped: the server is busy";
    {
        let posted = posted.lock().unwrap();
        let shown = &posted.messages;
        assert_eq!(posted.containing(refused), 1, "{shown:?}");
        assert_eq!(posted.containing("Releasing Fault."), 0, "{shown:?}");
        assert_eq!(posted.containing("--resume"), 0, "{shown:?}");
    }
    assert!(live(&harness));
    harness.session.stop_refused.store(false, Ordering::SeqCst);
    assert_eq!(release(&tx).await, None);
    until(|| posted.lock().unwrap().containing("Fault is released.") == 1).await;
}

/// Left waiting, a message would take the session back from the terminal
/// after a restart.
#[tokio::test]
async fn a_release_drops_the_messages_that_wait() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, false, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (_, command) = input(&runtime, 711);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    let (waits, command) = input(&runtime, 712);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &waits) == Some(InputState::Pending)).await;
    *harness.session.last_words.lock().unwrap() = Some("Closing".to_owned());
    assert_eq!(release(&tx).await, None);
    let dropped = "Dropped the message that was still waiting.";
    assert_eq!(posted.lock().unwrap().containing(dropped), 1);
    assert_eq!(state(&runtime, &waits), Some(InputState::Discarded));
    // The next message takes the session back.
    let (next, command) = input(&runtime, 713);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &next) == Some(InputState::Accepted)).await;
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 2);
}

/// A message that comes in while the session still closes goes on in it, so
/// nothing says to continue in a terminal.
#[tokio::test]
async fn a_message_during_a_release_goes_on_here() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    working_turn(&runtime, &harness, &tx, &posted).await;
    let session = &harness.session;
    *session.last_words.lock().unwrap() = Some("Half an answer".to_owned());
    session.lets_go_later.store(true, Ordering::SeqCst);
    session.still_closing.store(true, Ordering::SeqCst);
    assert_eq!(release(&tx).await, None);
    let (next, command) = input(&runtime, 717);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &next) == Some(InputState::Pending)).await;
    session.hub.emit(Event::State {
        state: inline_agent_bridge::harness::RunState::Released,
    });
    until(|| state(&runtime, &next) == Some(InputState::Accepted)).await;
    let posted = posted.lock().unwrap();
    let shown = &posted.messages;
    let goes_on = "Fault was not released: a new message came in, so it goes on here.";
    assert_eq!(posted.containing(goes_on), 1, "{shown:?}");
    assert_eq!(posted.containing("Releasing Fault."), 0, "{shown:?}");
    assert_eq!(posted.containing("--resume"), 0, "{shown:?}");
}

/// A session open in a terminal: the chat says so for each message, and the
/// one that finds it free runs what waited too, in order.
#[tokio::test]
async fn a_session_open_elsewhere_is_tried_again_by_the_next_message() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    harness.elsewhere.store(true, Ordering::SeqCst);
    for (message, waits) in [
        (714, "The message that waits runs with your next one."),
        (715, "The 2 messages that wait run with your next one."),
    ] {
        let (id, command) = input(&runtime, message);
        tx.send(command).await.unwrap();
        until(|| posted.lock().unwrap().containing(waits) == 1).await;
        assert_eq!(state(&runtime, &id), Some(InputState::Pending));
    }
    assert_eq!(
        posted
            .lock()
            .unwrap()
            .containing("Fault is open in a terminal."),
        2
    );
    harness.elsewhere.store(false, Ordering::SeqCst);
    let (_, command) = input(&runtime, 716);
    tx.send(command).await.unwrap();
    until(|| received_ids(&harness).len() == 3).await;
    let received = harness.session.received.lock().unwrap();
    let ran: Vec<&str> = received.iter().map(|input| input.id.as_str()).collect();
    let sent = [714, 715, 716].map(|message| input_id(2, 9, message, "direct"));
    assert_eq!(ran, sent);
    assert_eq!(harness.opened.lock().unwrap().len(), 3);
}

/// A bridge that stops in the middle of a turn ends the turn's progress
/// before it goes: nothing could edit the message after a restart.
#[tokio::test]
async fn a_stopping_bridge_ends_what_it_shows() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    let bot = runtime.agent.bot.clone();
    let mut events = bot.take_lossless_events().unwrap();
    bot.connect(inline_client::ConnectRequest::new(
        inline_client::AuthCredential::AccessToken {
            token: inline_client::AuthToken::try_new("lab").unwrap(),
        },
    ))
    .await
    .unwrap();
    runtime.ensure_work(9, None).await.unwrap();
    let tx = runtime.works[&9].tx.clone();
    working_turn(&runtime, &harness, &tx, &posted).await;
    let (stop, stopped) = oneshot::channel::<()>();
    let run = tokio::spawn(async move {
        let _ = runtime
            .run(&mut events, async {
                let _ = stopped.await;
            })
            .await;
    });
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(3), run)
        .await
        .expect("it stops")
        .unwrap();
    let posted = posted.lock().unwrap();
    assert_eq!(posted.containing("Working"), 0, "{:?}", posted.messages);
    assert_eq!(posted.containing("Stopped after"), 1);
    cleanup.tasks.clear();
}

/// The bridge waits for every chat before it exits, while the agents still
/// work: a chat that is done shows no more of it.
#[tokio::test(start_paused = true)]
async fn nothing_is_shown_after_a_chat_finished_for_the_exit() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    working_turn(&runtime, &harness, &tx, &posted).await;
    tx.finish().await;
    let shown = posted.lock().unwrap().messages.clone();
    harness.session.hub.emit(said("late", "Still writing"));
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(posted.lock().unwrap().messages, shown);
}

/// An answer finished while Inline is out of reach replaces its own first
/// half once the connection is back, instead of standing beside it.
#[tokio::test(start_paused = true)]
async fn an_answer_finished_offline_leaves_no_half_of_itself() {
    use inline_agent_bridge::harness::{DeltaStream, Item, ItemDelta, ItemId, ItemUpdate};
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (id, command) = input(&runtime, 711);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    let turn = harness.session.live.lock().unwrap().clone().unwrap();
    harness.session.hub.emit(Event::Turn {
        turn: turn.clone(),
        phase: inline_agent_bridge::harness::TurnPhase::Started {
            inputs: vec![InputId::new(id.clone()).unwrap()],
        },
    });
    harness.session.hub.emit(Event::Item(
        Item::new(
            ItemId::new("m1").unwrap(),
            None,
            ItemUpdate::Delta {
                delta: ItemDelta {
                    stream: DeltaStream::Text,
                    index: None,
                    text: "One two".to_owned(),
                },
            },
            serde_json::Value::Null,
        )
        .with_kind(inline_agent_bridge::harness::ItemKind::Message),
    ));
    until(|| posted.lock().unwrap().containing("One two") == 1).await;

    posted.lock().unwrap().offline = true;
    harness.session.hub.emit(said("m1", "One two three four"));
    harness.session.hub.emit(completed(turn.as_str(), &[&id]));
    tokio::time::sleep(Duration::from_secs(20)).await;
    posted.lock().unwrap().offline = false;
    tokio::time::sleep(Duration::from_secs(20)).await;

    let posted = posted.lock().unwrap();
    let shown: Vec<&String> = posted.messages.values().collect();
    assert_eq!(shown, ["One two three four"]);
}

/// Output that streams in while an edit waits goes out with it, as one
/// edit with everything printed so far.
#[tokio::test(start_paused = true)]
async fn streamed_output_goes_out_in_one_edit() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    working_turn(&runtime, &harness, &tx, &posted).await;
    let edits = posted.lock().unwrap().edits.len();
    for line in ["compiling a\n", "compiling b\n", "compiling c\n"] {
        harness.session.hub.emit(prints("c1", line));
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    let posted = posted.lock().unwrap();
    assert_eq!(posted.edits.len(), edits + 1, "{:?}", posted.edits);
    let last = posted.edits.last().unwrap();
    assert!(
        ["compiling a", "compiling b", "compiling c"]
            .iter()
            .all(|line| last.contains(line)),
        "{last}"
    );
}

/// An agent that never confirms its background work stopped: the asker is
/// told it is busy after 5 seconds, and the chat hears how it ended.
#[tokio::test(start_paused = true)]
async fn a_stop_that_is_never_confirmed_is_reported_to_the_chat() {
    use inline_agent_bridge::harness::{ChildId, ChildKind, ChildRef};
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (first, command) = input(&runtime, 720);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &first) == Some(InputState::Accepted)).await;
    *harness.session.children.lock().unwrap() = ["shell-1", "shell-2"]
        .map(|id| ChildRef {
            id: ChildId::new(id).unwrap(),
            kind: ChildKind::BackgroundTask,
        })
        .to_vec();
    harness.session.children_hang.store(true, Ordering::SeqCst);
    let (reply, answer) = oneshot::channel();
    tx.send(Command::Control {
        control: Control::Stop,
        actor: 1,
        reply,
    })
    .await
    .unwrap();
    assert!(
        tokio::time::timeout(WORK_ANSWER_TIMEOUT, answer)
            .await
            .is_err()
    );
    // Both are asked at once, so one limit covers them.
    tokio::time::sleep(Duration::from_secs(11)).await;
    assert_eq!(harness.session.stops.lock().unwrap().len(), 2);
    assert_eq!(
        posted
            .lock()
            .unwrap()
            .containing("Could not stop: it did not confirm that its background work stopped"),
        1
    );
}

#[tokio::test]
async fn a_message_whose_work_cannot_be_looked_up_is_taken_on_redelivery() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let failures = Arc::new(AtomicUsize::new(usize::MAX));
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(FlakyOwner(failures.clone()));
    runtime
        .agent
        .names
        .remember(1, "Allowed agent".into())
        .await;
    runtime.loop_roots.insert(9, 9);
    let message = mention_from_agent(38);
    let error = runtime.on_message(&message).await.unwrap_err();
    assert!(
        matches!(error.downcast_ref(), Some(LookupError::Passing(_))),
        "{error}"
    );
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    // The connection is back; the same delivery comes again and runs once.
    failures.store(0, Ordering::SeqCst);
    runtime.on_message(&message).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    runtime.on_message(&message).await.unwrap();
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 1);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Inline knows no session for the thread until the work opens one.
struct NoSessionYet;
impl OwnerCalls for NoSessionYet {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        Owner.connect(input)
    }
    fn lookup(
        &self,
        _: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        Box::pin(async { Ok(proto::GetAgentSessionResult::default()) })
    }
}

/// A runtime whose agent works in its own folder, and whose harness knows
/// another: (runtime, harness, cleanup, own folder, other folder).
fn folder_fixture(
    owner: Arc<dyn OwnerCalls>,
) -> (Runtime, Arc<FakeHarness>, Cleanup, PathBuf, PathBuf) {
    folder_fixture_on(owner, false, inline_client::InMemoryBackend::new())
}

/// With `turns`, as in [`FakeSession`], nothing joins a running one.
fn folder_fixture_on(
    owner: Arc<dyn OwnerCalls>,
    turns: bool,
    backend: inline_client::InMemoryBackend,
) -> (Runtime, Arc<FakeHarness>, Cleanup, PathBuf, PathBuf) {
    let (mut runtime, harness, cleanup) = session_fixture_on(false, turns, !turns, backend);
    // The bridge keeps canonical paths, the agent's own folder among them.
    let own = std::fs::canonicalize(&cleanup.dir).unwrap();
    let other = own.join("other");
    std::fs::create_dir(&other).unwrap();
    *harness.folders.lock().unwrap() = vec![CatalogFolder {
        path: other.clone(),
        label: "Other project".into(),
    }];
    runtime.config.folder = own.clone();
    let agent = Arc::get_mut(&mut runtime.agent).unwrap();
    agent.folder = own.clone();
    agent.owner = owner;
    let runtime = runtime.with_folders(super::super::folders::FolderSource::listing(
        &own.join("bridge.sqlite"),
        "faults",
        &[],
    ));
    (runtime, harness, cleanup, own, other)
}

fn folder_item(response: &BotChatSettingsResponse) -> inline_client::BotChatSettingsItem {
    let document = match response {
        BotChatSettingsResponse::Document(document) => document,
        BotChatSettingsResponse::Problem(problem) => {
            problem.current_document.as_ref().expect("a document")
        }
        other => panic!("no document: {other:?}"),
    };
    document
        .sections
        .iter()
        .flat_map(|section| &section.items)
        .find(|item| item.id == settings::ITEM_FOLDER_CHOICE)
        .cloned()
        .expect("the folder choice")
}

fn revision(response: &BotChatSettingsResponse) -> String {
    match response {
        BotChatSettingsResponse::Document(document) => document.revision.clone(),
        other => panic!("no document: {other:?}"),
    }
}

fn selected(item: &inline_client::BotChatSettingsItem) -> &str {
    match &item.control {
        inline_client::BotChatSettingsControl::Select { value, .. } => value,
        other => panic!("not a select: {other:?}"),
    }
}

#[tokio::test]
async fn a_slow_listing_never_holds_requests_that_have_an_old_one() {
    let (mut runtime, harness, _cleanup) = fixture(false);
    let first = runtime.catalog().await;
    assert_eq!(first.permission_modes.len(), 1);
    // The harness now takes as long as it likes, and the listing is old.
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *harness.catalog_gate.lock().unwrap() = Some(gate.clone());
    runtime.catalog.as_mut().unwrap().0 -= CATALOG_TTL;
    let answered = tokio::time::timeout(Duration::from_millis(500), runtime.catalog())
        .await
        .expect("an old listing is answered without waiting");
    assert_eq!(answered, first);
    let _ = runtime.catalog().await;
    assert_eq!(runtime.catalog_refreshing.len(), 1, "one listing at a time");
    // The listing arrives in the loop, and the apps hear of it from there.
    gate.add_permits(1);
    let mut catalogs = runtime.catalog_rx.take().unwrap();
    // The first listing's copy comes first and is ignored: a waiter kept it.
    while !runtime.catalog_refreshing.is_empty() {
        let refresh = catalogs.recv().await.unwrap();
        runtime.apply_catalog(refresh);
    }
    assert!(runtime.catalog.as_ref().unwrap().0.elapsed() < CATALOG_TTL);
    assert!(runtime.publish_pending);
}

#[tokio::test]
async fn with_no_listing_a_request_waits_a_bounded_time() {
    let (mut runtime, harness, _cleanup) = fixture(false);
    let gate = Arc::new(tokio::sync::Semaphore::new(0));
    *harness.catalog_gate.lock().unwrap() = Some(gate);
    let started = std::time::Instant::now();
    let catalog = runtime.catalog().await;
    let waited = started.elapsed();
    assert!(waited >= CATALOG_WAIT, "{waited:?}");
    assert!(waited < CATALOG_WAIT + Duration::from_secs(2), "{waited:?}");
    assert_eq!(catalog, Catalog::default());
    // Still in flight: a second request joins it rather than listing again.
    assert_eq!(runtime.catalog_refreshing.len(), 1);
}

#[tokio::test]
async fn a_failing_listing_backs_off_instead_of_retrying_every_request() {
    let (mut runtime, harness, _cleanup) = fixture(false);
    harness.catalog_fails.store(true, Ordering::SeqCst);
    let _ = runtime.catalog().await;
    for _ in 0..5 {
        let _ = runtime.catalog().await;
        let _ = runtime.chat_settings(9, 1, 1, None).await;
    }
    assert_eq!(harness.catalog_scopes.lock().unwrap().len(), 1);
    assert_eq!(
        runtime.catalog_failures[&CatalogKey::Installation].1,
        CATALOG_RETRY
    );
    // Once the backoff passes it is asked again, and a success clears it.
    harness.catalog_fails.store(false, Ordering::SeqCst);
    runtime
        .catalog_failures
        .get_mut(&CatalogKey::Installation)
        .unwrap()
        .0 -= CATALOG_RETRY;
    let catalog = runtime.catalog().await;
    assert_eq!(catalog.permission_modes.len(), 1);
    assert!(runtime.catalog_failures.is_empty());
}

#[tokio::test]
async fn a_busy_work_answers_with_a_toast_instead_of_holding_the_agent() {
    let (mut runtime, _harness, _cleanup) = fixture(false);
    runtime.works.insert(9, WorkHandle::silent());
    let started = std::time::Instant::now();
    let toast = runtime
        .ask(9, |reply| Command::Session {
            op: SessionOp::Mode("plan".to_owned()),
            reply,
        })
        .await;
    assert!(started.elapsed() < WORK_ANSWER_TIMEOUT + Duration::from_secs(2));
    assert!(toast.unwrap().contains("busy"));
}

/// A bridge that ended between stopping an agent and telling Inline leaves
/// the chat at "Working". The next start corrects it, but nothing that runs
/// on: a turn this start took over, a session open in a terminal, one in
/// OpenCode's own service, or another agent's. A usage limit stays too. A
/// thread an older version paused isn't paused any more.
#[tokio::test]
async fn after_a_crash_only_what_no_longer_runs_turns_idle() {
    use proto::AgentRunState::{HeldElsewhere, Idle, Paused, Waiting, Working};
    let backend = inline_client::InMemoryBackend::new();
    // What Inline shows, and since which revision. Chat 9 has session 1.
    let left = [
        (1_i64, Waiting),
        (41, Working),
        (42, Working),
        (43, HeldElsewhere),
        (44, Working),
        (45, Waiting),
        (46, Paused),
    ];
    let left = left.map(|(id, state)| (id, (state as i32, 5_i64)));
    let shown = Arc::new(Mutex::new(std::collections::BTreeMap::from(left)));
    let answered = Arc::new(tokio::sync::Semaphore::new(0));
    let opened = Arc::new(AtomicUsize::new(0));
    let (kept, gate, said) = (shown.clone(), answered.clone(), opened.clone());
    backend.handle_rpc(move |_, input| {
        let (kept, gate, said) = (kept.clone(), gate.clone(), said.clone());
        Box::pin(async move {
            match input {
                proto::rpc_call::Input::GetAgentSessionStates(_) => {
                    let sessions = kept
                        .lock()
                        .unwrap()
                        .iter()
                        .map(|(id, (run_state, _))| proto::AgentSession {
                            id: *id,
                            bot_user_id: if *id == 42 { 3 } else { 2 },
                            provider: match id {
                                44 | 46 => proto::AgentSessionProvider::OpenCode as i32,
                                _ => proto::AgentSessionProvider::Claude as i32,
                            },
                            state: Some(proto::AgentSessionState {
                                run_state: *run_state,
                                waiting_reason: match id {
                                    45 => proto::AgentWaitingReason::Limit as i32,
                                    _ => proto::AgentWaitingReason::Unspecified as i32,
                                },
                                ..Default::default()
                            }),
                            ..Default::default()
                        })
                        .collect();
                    gate.acquire().await.unwrap().forget();
                    Ok(proto::rpc_result::Result::GetAgentSessionStates(
                        proto::GetAgentSessionStatesResult { sessions },
                    ))
                }
                proto::rpc_call::Input::UpdateAgentSessionState(update) => {
                    let state = update.state.unwrap();
                    let mut kept = kept.lock().unwrap();
                    let shown = kept.entry(update.agent_session_id).or_default();
                    // As the server: only a newer report counts.
                    if state.revision > shown.1 {
                        *shown = (state.run_state, state.revision);
                    }
                    Ok(proto::rpc_result::Result::UpdateAgentSessionState(
                        Default::default(),
                    ))
                }
                other => {
                    if matches!(other, proto::rpc_call::Input::SendMessage(_)) {
                        said.fetch_add(1, Ordering::SeqCst);
                    }
                    Err(inline_client::BackendError::new(
                        inline_client::ClientErrorCategory::Network,
                        "offline",
                    ))
                }
            }
        })
    });
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    // A message that may have run: the start opens its session to see, and
    // says so once that is open.
    let (lost, _) = input(&runtime, 821);
    runtime.agent.ledger.set(&lost, InputState::Sent).unwrap();
    let _stop = run_loop(runtime, &mut cleanup).await;
    until(|| opened.load(Ordering::SeqCst) > 0).await;
    let turn = TurnId::new("goes-on").unwrap();
    *harness.session.live.lock().unwrap() = Some(turn.clone());
    harness.session.hub.emit(Event::Turn {
        turn,
        phase: inline_agent_bridge::harness::TurnPhase::Started { inputs: Vec::new() },
    });
    let state_of = |id: i64| shown.lock().unwrap()[&id].0;
    until(|| state_of(1) == Working as i32).await;
    // Only now does the start learn what was left, session 1 among it.
    answered.add_permits(1);
    until(|| state_of(41) == Idle as i32).await;
    until(|| state_of(46) == Idle as i32).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(state_of(1), Working as i32);
    assert_eq!(state_of(42), Working as i32);
    assert_eq!(state_of(43), HeldElsewhere as i32);
    assert_eq!(state_of(44), Working as i32);
    assert_eq!(state_of(45), Waiting as i32);
}

/// While one chat's agent takes its time to stop, the agent's other chats go
/// on, and whoever stopped it hears that it is busy.
#[tokio::test]
async fn a_chat_that_is_slow_to_stop_holds_up_no_other_chat() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.works.insert(9, WorkHandle::silent());
    runtime.own_threads.insert(10, true);
    runtime
        .follows
        .insert(10, (Some(true), Some(std::time::Instant::now())));
    for chat_id in [9, 10] {
        runtime.loop_roots.insert(chat_id, chat_id);
    }
    let _stop = run_loop(runtime, &mut cleanup).await;
    let asked = std::time::Instant::now();
    backend.push_event_batch(vec![typed(9, 801, "/stop"), typed(10, 802, "elsewhere")]);
    until(|| texts(&harness) == ["elsewhere"]).await;
    assert!(asked.elapsed() < WORK_ANSWER_TIMEOUT);
    let busy = "Fault is busy; this applies as soon as it's ready.";
    assert_eq!(posted.lock().unwrap().containing(busy), 0);
    tokio::time::sleep(WORK_ANSWER_TIMEOUT).await;
    until(|| posted.lock().unwrap().containing(busy) == 1).await;
}

/// A bridge that stops still tells people what it was about to.
#[tokio::test]
async fn an_answer_on_its_way_outlasts_the_loop() {
    let backend = inline_client::InMemoryBackend::new();
    let (asked, told) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (sending, sent) = (asked.clone(), told.clone());
    backend.handle_rpc(move |_, input| {
        let (sending, sent) = (sending.clone(), sent.clone());
        Box::pin(async move {
            if matches!(input, proto::rpc_call::Input::SendMessage(_)) {
                sending.fetch_add(1, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(200)).await;
                sent.fetch_add(1, Ordering::SeqCst);
            }
            Err(inline_client::BackendError::new(
                inline_client::ClientErrorCategory::Network,
                "offline",
            ))
        })
    });
    let (mut runtime, _harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.loop_roots.insert(9, 9);
    let stop = run_loop(runtime, &mut cleanup).await;
    // Nothing runs there, and the chat hears so.
    backend.push_event_batch(vec![typed(9, 805, "/stop")]);
    until(|| asked.load(Ordering::SeqCst) == 1).await;
    drop(stop);
    cleanup.tasks.pop().unwrap().await.unwrap();
    assert_eq!(told.load(Ordering::SeqCst), 1);
}

/// `/stop`, `/release` and a new message right after each other keep their
/// order: the turn ends, the session closes, and the message opens it again.
#[tokio::test]
async fn a_stop_a_release_and_a_new_message_keep_their_order() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.loop_roots.insert(9, 9);
    runtime.ensure_work(9, None).await.unwrap();
    let tx = runtime.works[&9].tx.clone();
    working_turn(&runtime, &harness, &tx, &posted).await;
    *harness.session.last_words.lock().unwrap() = Some("Half an answer".to_owned());
    let _stop = run_loop(runtime, &mut cleanup).await;
    backend.push_event_batch(vec![
        typed(9, 811, "/stop"),
        typed(9, 812, "/release"),
        typed(9, 813, "and now this"),
    ]);
    until(|| texts(&harness) == ["a task", "and now this"]).await;
    assert_eq!(*harness.session.stops.lock().unwrap(), ["interrupt"; 2]);
    assert_eq!(harness.opened.lock().unwrap().len(), 2);
    until(|| posted.lock().unwrap().containing("Fault is released.") == 1).await;
    // Time enough for anything said twice.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let posted = posted.lock().unwrap();
    let shown = &posted.messages;
    assert_eq!(posted.containing("Fault is released."), 1, "{shown:?}");
    assert_eq!(posted.containing("Half an answer"), 1, "{shown:?}");
    assert_eq!(posted.containing("busy"), 0, "{shown:?}");
    assert_eq!(posted.containing("Nothing is running"), 0, "{shown:?}");
    assert_eq!(texts(&harness).len(), 2);
}

#[tokio::test]
async fn a_folder_picked_in_settings_is_where_the_session_opens_and_stays() {
    let (mut runtime, harness, mut cleanup, own, other) = folder_fixture(Arc::new(NoSessionYet));
    let own_id = crate::bridge::workspace_id(&own).unwrap();
    let other_id = crate::bridge::workspace_id(&other).unwrap();
    // The agent publishes its folders, its own the default, the harness's
    // under the harness's name.
    let catalog = runtime.catalog().await;
    let catalog = runtime
        .folders(&catalog)
        .unwrap()
        .catalog("faults")
        .expect("folder catalog");
    assert_eq!(catalog.default_project_id.as_deref(), Some(own_id.as_str()));
    assert!(
        catalog
            .options
            .iter()
            .any(|option| option.id == other_id.as_str() && option.label == "Other project")
    );

    // Before any work, the thread's folder is a choice.
    let shown = runtime.chat_settings(9, 1, 1, None).await;
    let choice = folder_item(&shown);
    assert!(!choice.disabled);
    assert_eq!(selected(&choice), own_id.as_str());
    let value = BotSettingsValue::String(other_id.as_str().to_owned());
    let chosen = runtime
        .chat_settings(
            9,
            1,
            1,
            Some((
                settings::ITEM_FOLDER_CHOICE,
                Some(&value),
                &revision(&shown),
            )),
        )
        .await;
    assert_eq!(selected(&folder_item(&chosen)), other_id.as_str());

    // The work opens its session there.
    runtime.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&runtime, 91);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
    assert_eq!(harness.opened.lock().unwrap().last().unwrap().folder, other);
    until(|| *runtime.works[&9].phase.borrow() != WorkPhase::None).await;

    // Now the session keeps its folder: shown, disabled, and refused.
    let shown = runtime.chat_settings(9, 1, 1, None).await;
    let choice = folder_item(&shown);
    assert!(choice.disabled);
    assert_eq!(selected(&choice), other_id.as_str());
    assert!(
        choice
            .disabled_reason
            .as_deref()
            .is_some_and(|reason| reason.contains("Start a new thread"))
    );
    let back = BotSettingsValue::String(own_id.as_str().to_owned());
    let refused = runtime
        .chat_settings(
            9,
            1,
            1,
            Some((settings::ITEM_FOLDER_CHOICE, Some(&back), &revision(&shown))),
        )
        .await;
    let BotChatSettingsResponse::Problem(problem) = &refused else {
        panic!("a change after the session opened was applied: {refused:?}");
    };
    assert!(
        problem.message.contains("works in other"),
        "{}",
        problem.message
    );
    assert_eq!(runtime.thread_folder(9), other);
    assert_eq!(harness.opened.lock().unwrap().len(), 1);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn no_project_gives_a_thread_its_own_unlisted_folder() {
    use super::super::workspaces::{self, NO_PROJECT_ID};
    let (mut runtime, harness, mut cleanup, own, _other) = folder_fixture(Arc::new(NoSessionYet));
    let own_id = crate::bridge::workspace_id(&own).unwrap();
    let catalog = runtime.catalog().await;
    let published = runtime
        .folders(&catalog)
        .unwrap()
        .catalog("faults")
        .unwrap();
    assert_eq!(published.options[0].id, NO_PROJECT_ID);
    assert_eq!(published.options[0].label, "No project");
    // The default stays the agent's own folder.
    assert_eq!(
        published.default_project_id.as_deref(),
        Some(own_id.as_str())
    );

    // Choosing No project makes the thread a folder of its own and shows
    // "No project", not the folder's name.
    let shown = runtime.chat_settings(9, 1, 1, None).await;
    let none = BotSettingsValue::String(NO_PROJECT_ID.to_owned());
    let chosen = runtime
        .chat_settings(
            9,
            1,
            1,
            Some((settings::ITEM_FOLDER_CHOICE, Some(&none), &revision(&shown))),
        )
        .await;
    assert_eq!(selected(&folder_item(&chosen)), NO_PROJECT_ID);
    let folder = runtime.thread_folder(9);
    assert!(workspaces::is_managed(&folder) && folder.is_dir());
    assert!(folder.starts_with(workspaces::root().unwrap()));
    assert_eq!(super::folder_label(&folder), "No project");

    // Back to the agent's folder: the unused folder goes. No project again
    // brings the same one back.
    let own_value = BotSettingsValue::String(own_id.as_str().to_owned());
    let shown = runtime
        .chat_settings(
            9,
            1,
            1,
            Some((
                settings::ITEM_FOLDER_CHOICE,
                Some(&own_value),
                &revision(&chosen),
            )),
        )
        .await;
    assert!(!folder.exists());
    runtime
        .chat_settings(
            9,
            1,
            1,
            Some((settings::ITEM_FOLDER_CHOICE, Some(&none), &revision(&shown))),
        )
        .await;
    assert_eq!(runtime.thread_folder(9), folder);

    // The work opens there; the folder never joins the agent's folders.
    runtime.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&runtime, 94);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
    assert_eq!(
        harness.opened.lock().unwrap().last().unwrap().folder,
        folder
    );
    // The agent hears that its thread has no project.
    assert!(
        harness
            .opened
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .instructions
            .as_deref()
            .is_some_and(|guide| guide.contains("This thread has no project"))
    );
    let listed = runtime.folders(&catalog).unwrap();
    assert_eq!(listed.folder(NO_PROJECT_ID), None);
    assert!(
        listed
            .options()
            .iter()
            .all(|option| option.label != folder.file_name().unwrap().to_string_lossy())
    );

    // Another thread bound to No project gets a different folder.
    runtime
        .bound_project(10, Some(NO_PROJECT_ID.to_owned()))
        .await;
    let other = runtime.thread_folder(10);
    assert!(workspaces::is_managed(&other) && other != folder);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn a_bound_thread_runs_in_its_project_and_a_restart_keeps_it() {
    let (mut runtime, harness, mut cleanup, _own, other) = folder_fixture(Arc::new(NoSessionYet));
    let other_id = crate::bridge::workspace_id(&other).unwrap();
    runtime
        .bound_project(9, Some(other_id.as_str().to_owned()))
        .await;
    assert_eq!(runtime.thread_folder(9), other);
    runtime.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&runtime, 92);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
    assert_eq!(harness.opened.lock().unwrap().last().unwrap().folder, other);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    drop(runtime);

    // A restart resumes the session where it opened.
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&restarted, 93);
    restarted.works[&9].tx.send(command).await.unwrap();
    until(|| state(&restarted, &id) == Some(InputState::Accepted)).await;
    assert_eq!(harness.opened.lock().unwrap().last().unwrap().folder, other);
    cleanup.tasks.push(restarted.works.remove(&9).unwrap().task);
}

/// The listing can be old, not there yet, or leave out a model that works.
#[tokio::test]
async fn a_model_picked_in_the_composer_reaches_the_agent_listed_or_not() {
    let (mut runtime, harness, mut cleanup) = session_fixture(false, false, true);
    let some = |value: &str| Some(value.to_owned());
    // A composer without a pick changes nothing.
    let typed = SettingsChange {
        model: some("typed"),
        ..SettingsChange::default()
    };
    runtime.thread_settings.insert(9, typed.clone());
    runtime.bound_settings(9, None, None).await;
    assert_eq!(runtime.thread_settings[&9], typed);
    runtime
        .bound_settings(9, some("unlisted"), some("high"))
        .await;
    runtime.ensure_work(9, None).await.unwrap();
    let (_, command) = input(&runtime, 94);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| !harness.opened.lock().unwrap().is_empty()).await;
    let settings = harness.opened.lock().unwrap()[0].settings.clone();
    assert_eq!(settings.model.as_deref(), Some("unlisted"));
    assert_eq!(settings.effort.as_deref(), Some("high"));
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Two models: "sol", the agent's own at "low", and "luna".
fn two_models() -> Vec<inline_agent_bridge::DriverModelOption> {
    let model = |value: &str, level: Option<&str>| inline_agent_bridge::DriverModelOption {
        value: value.into(),
        label: value.into(),
        description: None,
        reasoning: Vec::new(),
        default_reasoning: level.map(str::to_owned),
        is_default: level.is_some(),
    };
    vec![model("sol", Some("low")), model("luna", None)]
}

/// Whether thread 9 has a model saved.
fn picked(runtime: &Runtime) -> bool {
    let model = &runtime.thread_settings[&9].model;
    model.as_deref().is_some_and(|model| !model.is_empty())
}

/// Sends message `n` to thread 9 and waits until it is taken or refused.
async fn say(runtime: &Runtime, n: i64) -> InputState {
    let (id, command) = input(runtime, n);
    runtime.works[&9].tx.send(command).await.unwrap();
    let done = || {
        state(runtime, &id)
            .filter(|state| matches!(state, InputState::Accepted | InputState::Failed))
    };
    until(|| done().is_some()).await;
    done().unwrap()
}

/// The apps send their default rows as no model and no level.
#[tokio::test]
async fn the_default_rows_put_an_open_session_back_on_the_agents_own() {
    let (mut runtime, harness, mut cleanup) = session_fixture(false, false, true);
    *harness.models.lock().unwrap() = two_models();
    let pair = |settings: &SettingsChange| (settings.model.clone(), settings.effort.clone());
    let some = |value: &str| Some(value.to_owned());
    // A new thread without a pick is on the agent's own already.
    runtime.bound_settings(9, None, None).await;
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&runtime, 95).await, InputState::Accepted);
    assert_eq!(
        pair(&harness.opened.lock().unwrap()[0].settings),
        (None, None)
    );
    assert!(harness.session.settings.lock().unwrap().is_empty());
    for (at, (tapped, sent)) in [
        ((some("luna"), some("high")), (some("luna"), some("high"))),
        // The default level of the model picked, which lists none.
        ((some("luna"), None), (some("luna"), None)),
        ((None, None), (some("sol"), some("low"))),
        // A level alone goes with the agent's own model.
        ((None, some("high")), (some("sol"), some("high"))),
        ((None, None), (some("sol"), some("low"))),
    ]
    .into_iter()
    .enumerate()
    {
        runtime.bound_settings(9, tapped.0, tapped.1).await;
        assert_eq!(say(&runtime, 101 + at as i64).await, InputState::Accepted);
        let last = harness.session.settings.lock().unwrap().last().cloned();
        assert_eq!(pair(&last.unwrap()), sent);
    }
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    drop(runtime);

    // A restart resumes the session, which would go on with its last model.
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    assert!(!picked(&restarted));
    harness.session.settings.lock().unwrap().clear();
    restarted.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&restarted, 96).await, InputState::Accepted);
    let resumed = harness.opened.lock().unwrap().last().unwrap().clone();
    assert!(matches!(resumed.mode, OpenMode::Resume { .. }));
    assert_eq!(pair(&resumed.settings), (None, None));
    let last = harness.session.settings.lock().unwrap().last().cloned();
    assert_eq!(pair(&last.unwrap()), (some("sol"), some("low")));
    cleanup.tasks.push(restarted.works.remove(&9).unwrap().task);
}

/// Codex and OpenCode need both. For the others a new thread's pick doesn't
/// wait for a list, which can start another process.
#[tokio::test]
async fn a_level_alone_brings_the_model_only_where_both_are_needed() {
    for together in [false, true] {
        let (mut runtime, harness, mut cleanup) = session_fixture(false, false, true);
        *harness.models.lock().unwrap() = two_models();
        harness.together.store(together, Ordering::SeqCst);
        runtime.bound_settings(9, None, None).await;
        runtime.bound_settings(9, None, Some("high".into())).await;
        // The runtime's own listing, for the permission mode.
        runtime.catalog().await;
        harness.catalog_scopes.lock().unwrap().clear();
        runtime.ensure_work(9, None).await.unwrap();
        assert_eq!(say(&runtime, 100).await, InputState::Accepted);
        let opened = harness.opened.lock().unwrap()[0].settings.clone();
        assert_eq!(opened.model.as_deref(), together.then_some("sol"));
        assert_eq!(opened.effort.as_deref(), Some("high"));
        assert_eq!(harness.catalog_scopes.lock().unwrap().is_empty(), !together);
        cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    }
}

/// The model picked before must not answer after a tap on the default.
/// As with a picked model: the message goes on, the chat hears once that the
/// last model still answers, and the next message tries again.
#[tokio::test]
async fn a_default_the_agent_did_not_take_is_tried_again_with_the_next_message() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let told = || {
        let posted = posted.lock().unwrap();
        posted.containing("Fault didn't take the new model or settings yet")
    };
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
    *harness.models.lock().unwrap() = two_models();
    let last = |harness: &FakeHarness| {
        let sent = harness.session.settings.lock().unwrap();
        sent.last().and_then(|change| change.model.clone())
    };
    runtime.bound_settings(9, Some("luna".into()), None).await;
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&runtime, 97).await, InputState::Accepted);
    // The tap doesn't wait for a slow list: a Stop couldn't get through.
    let slow = Arc::new(tokio::sync::Semaphore::new(0));
    *harness.catalog_gate.lock().unwrap() = Some(slow);
    let tap = runtime.bound_settings(9, None, None);
    let tap = tokio::time::timeout(std::time::Duration::from_secs(2), tap).await;
    tap.expect("the tap waited for the list");
    *harness.catalog_gate.lock().unwrap() = None;
    // Its models can't be read, then it refuses the change.
    harness.catalog_fails.store(true, Ordering::SeqCst);
    assert!(!picked(&runtime));
    assert_eq!(told(), 0);
    assert_eq!(say(&runtime, 98).await, InputState::Accepted);
    until(|| told() == 1).await;
    harness.catalog_fails.store(false, Ordering::SeqCst);
    harness.session.settings_fail.store(true, Ordering::SeqCst);
    assert_eq!(say(&runtime, 99).await, InputState::Accepted);
    assert_eq!(last(&harness).as_deref(), Some("luna"));
    harness.session.settings_fail.store(false, Ordering::SeqCst);
    assert_eq!(say(&runtime, 100).await, InputState::Accepted);
    assert_eq!(last(&harness).as_deref(), Some("sol"));
    assert_eq!(told(), 1);
    // A slow list doesn't hold a message up for long.
    runtime.bound_settings(9, Some("luna".into()), None).await;
    let slow = Arc::new(tokio::sync::Semaphore::new(0));
    *harness.catalog_gate.lock().unwrap() = Some(slow);
    runtime.bound_settings(9, None, None).await;
    assert_eq!(say(&runtime, 102).await, InputState::Accepted);
    assert_eq!(last(&harness).as_deref(), Some("luna"));
    until(|| told() == 2).await;
    *harness.catalog_gate.lock().unwrap() = None;
    assert_eq!(say(&runtime, 103).await, InputState::Accepted);
    assert_eq!(last(&harness).as_deref(), Some("sol"));
    // A pick it doesn't take is told the same way.
    harness.session.settings_fail.store(true, Ordering::SeqCst);
    runtime.bound_settings(9, Some("luna".into()), None).await;
    assert_eq!(say(&runtime, 101).await, InputState::Accepted);
    until(|| told() == 3).await;
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Asks thread 9's open session for `op`, as a pick or a command does.
async fn ask(runtime: &Runtime, op: SessionOp) -> String {
    let asked = runtime.ask(9, |reply| Command::Session { op, reply }).await;
    asked.expect("an answer")
}

/// The permission modes the open session was handed, in order.
fn handed_modes(harness: &FakeHarness) -> Vec<String> {
    let settings = harness.session.settings.lock().unwrap();
    let modes = settings.iter().map(|change| change.permission_mode.clone());
    modes.flatten().collect()
}

/// Whatever else can't be set, as Claude Code or as Codex, which takes a model
/// and its level only together.
#[tokio::test]
async fn nothing_runs_in_the_permission_mode_from_before_a_pick() {
    for together in [false, true] {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (mut runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
        *harness.models.lock().unwrap() = two_models();
        harness.together.store(together, Ordering::SeqCst);
        let pick = |mode: &str| {
            SessionOp::Settings(SettingsChange {
                permission_mode: Some(mode.into()),
                ..Default::default()
            })
        };
        runtime.bound_settings(9, Some("luna".into()), None).await;
        runtime.ensure_work(9, None).await.unwrap();
        assert_eq!(say(&runtime, 97).await, InputState::Accepted);
        // The thread is on its way back to a model nobody can name.
        harness.catalog_fails.store(true, Ordering::SeqCst);
        runtime.bound_settings(9, None, None).await;
        let answer = ask(&runtime, pick("ask")).await;
        assert!(answer.starts_with("Applies to this thread"), "{answer}");
        assert_eq!(handed_modes(&harness), ["ask"]);
        assert_eq!(say(&runtime, 98).await, InputState::Accepted);
        // The agent doesn't take the mode: no message, plan or review goes on.
        harness.session.settings_fail.store(true, Ordering::SeqCst);
        let refused = "Fault didn't take the permission mode picked for this thread (busy).";
        for op in [
            pick("plan"),
            SessionOp::Mode("plan".into()),
            SessionOp::Review(None),
        ] {
            let answer = ask(&runtime, op).await;
            assert!(answer.starts_with(refused), "{answer}");
        }
        assert!(harness.session.modes.lock().unwrap().is_empty());
        assert_eq!(say(&runtime, 99).await, InputState::Failed);
        let told = format!("This was not sent: {refused} Send it again, or pick another mode.");
        until(|| posted.lock().unwrap().containing(&told) == 1).await;
        assert_eq!(harness.session.received.lock().unwrap().len(), 2);
        // It takes it with the next message, once.
        harness.session.settings_fail.store(false, Ordering::SeqCst);
        assert_eq!(say(&runtime, 100).await, InputState::Accepted);
        assert_eq!(say(&runtime, 101).await, InputState::Accepted);
        assert_eq!(handed_modes(&harness), ["ask", "plan"]);
        cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    }
}

#[tokio::test]
async fn a_refused_permission_mode_leaves_background_work_its_answers() {
    let (runtime, harness, _cleanup) = session_fixture(false, false, true);
    harness.session.settings_fail.store(true, Ordering::SeqCst);
    let session = harness.session.clone() as Arc<dyn Session>;
    work::recovery_tests::a_refused_mode_holds_only_new_work(runtime.agent.clone(), session).await;
    let answers = harness.session.answers.lock().unwrap();
    let answers: Vec<_> = answers
        .iter()
        .map(|(id, how)| (id.as_str(), how.as_str()))
        .collect();
    assert_eq!(
        answers,
        [("71", "allow"), ("72", "(answers)"), ("73", "(cancel)")]
    );
}

/// Amp, Grok and others have a mode called "default". Elsewhere the word means
/// the agent's default, which is the mode picked last.
#[tokio::test]
async fn permissions_default_is_the_agents_own_mode_of_that_name() {
    for (own, then) in [("default", "default"), ("manual", "bypass")] {
        let (mut runtime, _harness, _cleanup) = fixture(false);
        let mode = |value: &str| DriverSettingOption {
            value: value.into(),
            label: value.into(),
            description: None,
            disabled: false,
        };
        let catalog = Catalog {
            permission_modes: vec![mode(own), mode("bypass")],
            ..Default::default()
        };
        runtime.catalog = Some((tokio::time::Instant::now(), catalog));
        for (picked, runs) in [("bypass", "bypass"), ("Default", then)] {
            runtime
                .command(9, 1, Grants::OWNER, "permissions", picked, &[])
                .await;
            let mode = &runtime.thread_settings[&9].permission_mode;
            assert_eq!(mode.as_deref(), Some(runs));
        }
    }
}

/// Claude Code has modes that only some models can run in.
#[tokio::test]
async fn a_refused_permission_mode_is_taken_with_the_model_it_needs() {
    let (mut runtime, harness, mut cleanup) = session_fixture(false, false, true);
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&runtime, 97).await, InputState::Accepted);
    *harness.session.mode_needs.lock().unwrap() = Some("luna".into());
    let name = "permissions";
    runtime
        .command(9, 1, Grants::OWNER, name, "plan", &[])
        .await;
    assert_eq!(say(&runtime, 98).await, InputState::Failed);
    runtime.bound_settings(9, Some("luna".into()), None).await;
    assert_eq!(say(&runtime, 99).await, InputState::Accepted);
    assert_eq!(handed_modes(&harness), ["plan"]);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// A session can be older than the pick: the bridge opens one ahead when
/// another program lets go of it.
#[tokio::test]
async fn a_permission_mode_picked_between_sessions_reaches_the_next_one() {
    let (mut runtime, harness, mut cleanup) = session_fixture(false, false, true);
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&runtime, 97).await, InputState::Accepted);
    let_go(&runtime, &harness).await;
    let name = "permissions";
    runtime
        .command(9, 1, Grants::OWNER, name, "plan", &[])
        .await;
    assert!(handed_modes(&harness).is_empty());
    assert_eq!(say(&runtime, 98).await, InputState::Accepted);
    assert_eq!(harness.opened.lock().unwrap().len(), 2);
    assert_eq!(handed_modes(&harness), ["plan"]);
    assert_eq!(say(&runtime, 99).await, InputState::Accepted);
    assert_eq!(handed_modes(&harness), ["plan"]);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Lets thread 9's session go, as the bridge does once it is idle.
async fn let_go(runtime: &Runtime, harness: &FakeHarness) {
    *harness.session.last_words.lock().unwrap() = Some("Bye".to_owned());
    let (reply, released) = oneshot::channel();
    let release = Command::Control {
        control: Control::Release(ReleaseCause::Asked),
        actor: 1,
        reply,
    };
    runtime.works[&9].tx.send(release).await.unwrap();
    released.await.unwrap();
}

/// Claude Code opens a session in the thread's permission mode. In a thread in
/// plan mode it goes back to that one before anything runs, until the plan is
/// approved or someone picks another mode.
#[tokio::test]
async fn a_thread_in_plan_mode_stays_in_it_when_its_session_opens_again() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
    let planned = || harness.session.modes.lock().unwrap().len();
    let sent = || harness.session.received.lock().unwrap().len();
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&runtime, 97).await, InputState::Accepted);
    ask(&runtime, SessionOp::Mode("plan".into())).await;
    let_go(&runtime, &harness).await;
    assert_eq!((planned(), sent()), (1, 1));
    // It doesn't take the mode: the message doesn't run in the other one.
    harness.session.settings_fail.store(true, Ordering::SeqCst);
    assert_eq!(say(&runtime, 98).await, InputState::Failed);
    until(|| posted.lock().unwrap().containing("This was not sent") == 1).await;
    assert_eq!((planned(), sent()), (1, 1));
    harness.session.settings_fail.store(false, Ordering::SeqCst);
    assert_eq!(say(&runtime, 99).await, InputState::Accepted);
    assert_eq!(say(&runtime, 100).await, InputState::Accepted);
    assert_eq!((planned(), sent()), (2, 3));
    // The bridge starts again.
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    drop(runtime);
    let mut runtime = super::faults::runtime(&mut cleanup, harness.clone());
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&runtime, 101).await, InputState::Accepted);
    assert_eq!(planned(), 3);
    // The plan is approved.
    harness.session.hub.emit(in_mode("acceptEdits"));
    let_go(&runtime, &harness).await;
    assert_eq!(say(&runtime, 102).await, InputState::Accepted);
    assert_eq!(planned(), 3);
    // Another mode is picked while nothing is open.
    ask(&runtime, SessionOp::Mode("plan".into())).await;
    let_go(&runtime, &harness).await;
    let name = "permissions";
    runtime
        .command(9, 1, Grants::OWNER, name, "plan", &[])
        .await;
    assert_eq!(say(&runtime, 103).await, InputState::Accepted);
    assert_eq!(planned(), 4);
    assert_eq!(handed_modes(&harness), ["plan"]);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn only_a_permission_pick_changes_an_open_sessions_permission_mode() {
    let (mut runtime, harness, mut cleanup) = session_fixture(false, false, true);
    let name = "permissions";
    runtime
        .command(9, 1, Grants::OWNER, name, "plan", &[])
        .await;
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&runtime, 97).await, InputState::Accepted);
    let opened = harness.opened.lock().unwrap()[0].settings.clone();
    assert_eq!(opened.permission_mode.as_deref(), Some("plan"));
    // Claude Code's plan mode is a permission mode: a model picked in it must
    // not bring back the thread's.
    ask(&runtime, SessionOp::Mode("plan".into())).await;
    runtime.bound_settings(9, Some("luna".into()), None).await;
    assert_eq!(say(&runtime, 98).await, InputState::Accepted);
    let handed = harness.session.settings.lock().unwrap().clone();
    assert_eq!(handed.last().unwrap().model.as_deref(), Some("luna"));
    assert!(handed_modes(&harness).is_empty(), "{handed:?}");
    // The default goes by name: the session has nothing to go back to.
    runtime
        .command(9, 1, Grants::OWNER, name, "default", &[])
        .await;
    assert_eq!(handed_modes(&harness), ["plan"]);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn a_session_inline_knows_keeps_its_folder_with_no_work_here() {
    // The default owner knows a session for every thread.
    let (mut runtime, harness, _cleanup, _own, other) = folder_fixture(Arc::new(Owner));
    let other_id = crate::bridge::workspace_id(&other).unwrap();
    let shown = runtime.chat_settings(9, 1, 1, None).await;
    assert!(folder_item(&shown).disabled);
    runtime
        .bound_project(9, Some(other_id.as_str().to_owned()))
        .await;
    assert_eq!(runtime.thread_folder(9), runtime.config.folder);
    assert!(harness.opened.lock().unwrap().is_empty());
}

/// A runtime that knows v1's session `session` for chat 9, in the harness's
/// other folder: (runtime, harness, cleanup, other folder).
fn v1_fixture(session: &str) -> (Runtime, Arc<FakeHarness>, Cleanup, PathBuf) {
    v1_fixture_on(session, inline_client::InMemoryBackend::new())
}

fn v1_fixture_on(
    session: &str,
    backend: inline_client::InMemoryBackend,
) -> (Runtime, Arc<FakeHarness>, Cleanup, PathBuf) {
    let (runtime, harness, cleanup, _own, other) =
        folder_fixture_on(Arc::new(NoSessionYet), false, backend);
    let v1 = super::super::folders::FolderSource::listing(
        &cleanup.dir.join("v1.sqlite"),
        "faults",
        &[&other],
    );
    v1.store
        .put_binding(
            &inline_agent_bridge::BindingKey {
                installation_id: v1.installation_id.clone(),
                chat_id: 9,
                workspace_id: crate::bridge::workspace_id(&other).unwrap(),
            },
            &ProviderId::new("codex").unwrap(),
            &ProviderSessionId::new(session).unwrap(),
            10,
        )
        .unwrap();
    (runtime.with_legacy_store(v1.store), harness, cleanup, other)
}

/// [`Owner`], and the folders the work names to Inline.
#[derive(Default)]
struct LabelOwner(Mutex<Vec<String>>);
impl OwnerCalls for LabelOwner {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        let label = input.workspace_label.clone().unwrap_or_default();
        self.0.lock().unwrap().push(label);
        Owner.connect(input)
    }
    fn lookup(
        &self,
        input: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        Owner.lookup(input)
    }
}

/// Thread 9, whose session worked in a worktree of `app` that is gone.
struct Gone {
    runtime: Runtime,
    harness: Arc<FakeHarness>,
    owner: Arc<LabelOwner>,
    posted: Arc<Mutex<Posted>>,
    cleanup: Cleanup,
    /// The folder that is gone.
    gone: PathBuf,
    app: PathBuf,
    other: PathBuf,
}

impl Gone {
    async fn new() -> Self {
        Self::with(false).await
    }

    /// `turns` as in [`folder_fixture_on`].
    async fn with(turns: bool) -> Self {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let owner = Arc::new(LabelOwner::default());
        let (mut runtime, harness, cleanup, own, other) =
            folder_fixture_on(owner.clone(), turns, backend);
        let app = own.join("app");
        std::fs::create_dir_all(app.join(".git")).unwrap();
        let gone = app.join(".claude/worktrees/fix");
        runtime.set_thread_folder(9, gone.clone());
        runtime.ensure_work(9, None).await.unwrap();
        Self {
            runtime,
            harness,
            owner,
            posted,
            cleanup,
            gone,
            app,
            other,
        }
    }

    /// Its session is open with a turn that runs, for the message returned.
    async fn working() -> (Self, String) {
        let thread = Self::with(true).await;
        std::fs::create_dir_all(&thread.gone).unwrap();
        let first = thread.say(91).await;
        thread.ran(&[&first]).await;
        (thread, first)
    }

    fn turn_ends(&self) {
        finish(&self.harness, inline_agent_bridge::TurnOutcome::Completed);
    }

    fn folder_goes(&self) {
        std::fs::remove_dir_all(&self.gone).unwrap();
        *self.harness.session.last_words.lock().unwrap() = Some("Closing".to_owned());
    }

    /// Someone writes in the thread.
    async fn say(&self, message: i64) -> String {
        let (id, command) = input(&self.runtime, message);
        self.runtime.works[&9].tx.send(command).await.unwrap();
        id
    }

    /// The question is up: its message and buttons.
    async fn asked(&self) -> (i64, Vec<String>) {
        until(|| self.posted.lock().unwrap().has_buttons()).await;
        self.posted.lock().unwrap().card()
    }

    /// `actor` taps the button `label` on `message`; the toast it gets.
    async fn tap(&mut self, message: i64, label: &str, actor: i64) -> Option<String> {
        let data = {
            let posted = self.posted.lock().unwrap();
            let buttons = &posted.buttons[&message];
            let button = buttons.iter().find(|(text, _)| text == label);
            button.expect("the button").1.clone()
        };
        match serde_json::from_slice(&data).unwrap() {
            work::ActionData::ContinueIn { f } => {
                self.runtime.on_continue_in(9, message, actor, &f).await
            }
            work::ActionData::OtherFolders { o } => {
                self.runtime.on_other_folders(9, message, actor, o).await
            }
            other => panic!("not on this card: {other:?}"),
        }
    }

    /// The agent gets these messages, in this order.
    async fn ran(&self, ids: &[&str]) {
        until(|| received_ids(&self.harness).len() >= ids.len()).await;
        assert_eq!(received_ids(&self.harness), ids);
    }

    /// The work has gone through everything it was sent, and a while passed
    /// for what it started besides: the agent got no more than `ids`.
    async fn only_ran(&self, ids: &[&str]) {
        let (reply, answer) = oneshot::channel();
        let command = Command::McpServers(reply);
        self.runtime.works[&9].tx.send(command).await.unwrap();
        answer.await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(received_ids(&self.harness), ids);
    }

    fn opened_in(&self) -> Vec<PathBuf> {
        let opened = self.harness.opened.lock().unwrap();
        opened.iter().map(|spec| spec.folder.clone()).collect()
    }

    fn text(&self, message: i64) -> String {
        self.posted.lock().unwrap().messages[&message].clone()
    }

    fn containing(&self, text: &str) -> usize {
        self.posted.lock().unwrap().containing(text)
    }
}

impl Drop for Gone {
    fn drop(&mut self) {
        let works = self.runtime.works.drain();
        self.cleanup.tasks.extend(works.map(|(_, work)| work.task));
    }
}

#[tokio::test]
async fn a_thread_whose_folder_is_gone_asks_and_goes_on_in_its_repository() {
    let mut thread = Gone::new().await;
    let first = thread.say(91).await;
    let (card, buttons) = thread.asked().await;
    assert_eq!(buttons, ["Continue in app", "Another folder"]);
    assert!(thread.text(card).contains(".claude/worktrees/fix`"));
    // Only someone who may set the agent up decides where it works.
    let refused = thread.tap(card, "Continue in app", 5).await;
    assert_eq!(refused.as_deref(), Some(NO_ACCESS));
    thread.only_ran(&[]).await;
    assert!(thread.opened_in().is_empty());

    assert_eq!(thread.tap(card, "Continue in app", 1).await, None);
    thread.ran(&[&first]).await;
    assert_eq!(opened_modes(&thread.harness), ["resume fault-session"]);
    assert_eq!(thread.opened_in(), [thread.app.clone()]);
    assert_eq!(thread.runtime.thread_folder(9), thread.app);
    assert!(!thread.posted.lock().unwrap().has_buttons());
    let settled = thread.text(card);
    assert!(settled.contains("Continuing in") && settled.contains("/app`."));
    // Inline shows the folder it works in now.
    assert_eq!(*thread.owner.0.lock().unwrap(), ["app"]);

    // From here on it is a thread like any other: its folder stays.
    let next = thread.say(92).await;
    thread.ran(&[&first, &next]).await;
    assert_eq!(thread.containing("is gone"), 1);
    let shown = thread.runtime.chat_settings(9, 1, 1, None).await;
    assert!(folder_item(&shown).disabled);
}

#[tokio::test]
async fn with_its_repository_gone_too_it_only_offers_the_other_folders() {
    let mut thread = Gone::new().await;
    std::fs::remove_dir_all(&thread.app).unwrap();
    let first = thread.say(91).await;
    let (card, buttons) = thread.asked().await;
    assert_eq!(buttons, ["Another folder"]);
    assert_eq!(thread.tap(card, "Another folder", 1).await, None);
    let (listed, folders) = thread.posted.lock().unwrap().card();
    assert_eq!(listed, card, "the same message");
    let own = super::super::folders::folder_name(&thread.runtime.config.folder);
    assert_eq!(folders, [own.as_str(), "Other project", "No project"]);
    thread.only_ran(&[]).await;

    assert_eq!(thread.tap(card, "Other project", 1).await, None);
    thread.ran(&[&first]).await;
    assert_eq!(thread.opened_in(), [thread.other.clone()]);
}

#[tokio::test]
async fn messages_sent_before_anyone_picks_wait_and_run_once_in_order() {
    let mut thread = Gone::new().await;
    let first = thread.say(91).await;
    let (card, _) = thread.asked().await;
    let second = thread.say(92).await;
    let third = thread.say(93).await;
    thread.only_ran(&[]).await;
    // It asked once, and nothing else was said.
    assert_eq!(thread.posted.lock().unwrap().messages.len(), 1);

    assert_eq!(thread.tap(card, "Continue in app", 1).await, None);
    thread.ran(&[&first, &second, &third]).await;
    // A second tap, sent before the card changed, moves nothing.
    let doubled = thread.runtime.on_continue_in(9, card, 1, "no-project");
    assert_eq!(doubled.await, None);
    assert_eq!(thread.runtime.thread_folder(9), thread.app);
    thread.only_ran(&[&first, &second, &third]).await;
    assert_eq!(thread.opened_in(), [thread.app.clone()]);
}

#[tokio::test]
async fn a_folder_that_comes_back_needs_no_answer() {
    let thread = Gone::new().await;
    let first = thread.say(91).await;
    let (card, _) = thread.asked().await;
    std::fs::create_dir_all(&thread.gone).unwrap();
    let second = thread.say(92).await;
    thread.ran(&[&first, &second]).await;
    assert_eq!(thread.opened_in(), std::slice::from_ref(&thread.gone));
    assert!(thread.text(card).contains("folder is back"));
    assert!(!thread.posted.lock().unwrap().has_buttons());

    // A tap finds it back as well.
    let mut thread = Gone::new().await;
    let first = thread.say(91).await;
    let (card, _) = thread.asked().await;
    std::fs::create_dir_all(&thread.gone).unwrap();
    assert_eq!(thread.tap(card, "Continue in app", 1).await, None);
    thread.ran(&[&first]).await;
    assert_eq!(thread.opened_in(), [thread.gone.clone()]);
    assert!(!thread.posted.lock().unwrap().has_buttons());
}

#[tokio::test]
async fn a_folder_picked_in_settings_answers_the_question() {
    let mut thread = Gone::new().await;
    let first = thread.say(91).await;
    let (card, _) = thread.asked().await;
    let shown = thread.runtime.chat_settings(9, 1, 1, None).await;
    assert!(!folder_item(&shown).disabled);
    let other = BotSettingsValue::String(folders::folder_id(&thread.other).unwrap());
    let revision = revision(&shown);
    let picked = (settings::ITEM_FOLDER_CHOICE, Some(&other), &*revision);
    thread.runtime.chat_settings(9, 1, 1, Some(picked)).await;
    thread.ran(&[&first]).await;
    assert_eq!(thread.opened_in(), [thread.other.clone()]);
    until(|| !thread.posted.lock().unwrap().has_buttons()).await;
    assert!(thread.text(card).contains("/other`."));
}

/// A session at rest whose folder is deleted closes with the next message,
/// which asks. Work it left in the background there ends with the pick.
#[tokio::test]
async fn a_folder_that_goes_while_its_session_is_open_is_asked_about() {
    let server = inline_agent_bridge::harness::ChildRef {
        id: inline_agent_bridge::harness::ChildId::new("server").unwrap(),
        kind: inline_agent_bridge::harness::ChildKind::BackgroundTask,
    };
    for (left, later) in [
        (vec![], false),
        (vec![server.clone()], false),
        (vec![server], true),
    ] {
        let stops = left.len();
        let (mut thread, first) = Gone::working().await;
        let session = &thread.harness.session;
        session.lets_go_later.store(later, Ordering::SeqCst);
        *thread.harness.session.children.lock().unwrap() = left;
        thread.turn_ends();
        thread.folder_goes();
        let second = thread.say(92).await;
        let (card, _) = thread.asked().await;
        thread.only_ran(&[&first]).await;
        if later {
            let harness = thread.harness.clone();
            tokio::spawn(async move {
                until(|| !harness.session.stops.lock().unwrap().is_empty()).await;
                tokio::time::sleep(Duration::from_millis(50)).await;
                let child = harness.session.children.lock().unwrap().remove(0);
                let update = ChildUpdate {
                    child,
                    status: ChildStatus::Stopped,
                    title: None,
                    accepts_direct_input: false,
                    native: serde_json::Value::Null,
                };
                harness.session.hub.emit(Event::Child { update });
            });
        }
        assert_eq!(thread.tap(card, "Continue in app", 1).await, None);
        thread.ran(&[&first, &second]).await;
        let opened = [thread.gone.clone(), thread.app.clone()];
        assert_eq!(thread.opened_in(), opened);
        assert_eq!(thread.harness.session.stops.lock().unwrap().len(), stops);
        assert_eq!(thread.containing("pending"), 0);
    }
}

/// A turn that runs as its folder goes may end there. What was sent since
/// the turn began waits for the pick, which has to wait for the turn.
#[tokio::test]
async fn a_pick_during_a_turn_in_a_folder_that_is_gone_waits_for_its_end() {
    let (mut thread, first) = Gone::working().await;
    let second = thread.say(92).await;
    until(|| thread.containing("Runs after") == 1).await;
    thread.folder_goes();
    let third = thread.say(93).await;
    let (card, _) = thread.asked().await;
    let told = thread.tap(card, "Continue in app", 1).await.unwrap();
    assert!(told.contains("still works in the folder that is gone"));
    assert_eq!(thread.runtime.thread_folder(9), thread.gone);
    thread.turn_ends();
    thread.only_ran(&[&first]).await;

    assert_eq!(thread.tap(card, "Continue in app", 1).await, None);
    thread.ran(&[&first, &second]).await;
    thread.turn_ends();
    thread.ran(&[&first, &second, &third]).await;
    assert_eq!(thread.containing("pending"), 0);
}

/// Git's list of worktrees names the repository of one that was elsewhere.
#[tokio::test]
async fn a_worktree_outside_its_repository_is_offered_it_too() {
    let mut thread = Gone::new().await;
    let gone = thread.other.join("fix");
    let kept = thread.app.join(".git/worktrees/fix");
    std::fs::create_dir_all(&kept).unwrap();
    let git = format!("{}\n", gone.join(".git").display());
    std::fs::write(kept.join("gitdir"), git).unwrap();
    thread.harness.folders.lock().unwrap().push(CatalogFolder {
        path: thread.app.clone(),
        label: "App".into(),
    });
    // The harness is listed anew.
    thread.runtime.catalog = None;
    thread.runtime.catalog_refreshing.clear();
    thread.runtime.catalog().await;
    thread.runtime.set_thread_folder(12, gone);
    thread.runtime.ensure_work(12, None).await.unwrap();
    let (_, command) = input(&thread.runtime, 91);
    thread.runtime.works[&12].tx.send(command).await.unwrap();
    let (_, buttons) = thread.asked().await;
    assert_eq!(buttons, ["Continue in app", "Another folder"]);
}

/// The project a thread is bound to is no answer: it asks all the same.
#[tokio::test]
async fn a_bound_project_does_not_answer_for_a_folder_that_is_gone() {
    let mut thread = Gone::new().await;
    let other = folders::folder_id(&thread.other).unwrap();
    thread.runtime.bound_project(9, Some(other)).await;
    assert_eq!(thread.runtime.thread_folder(9), thread.gone);
    thread.say(91).await;
    thread.asked().await;
    thread.only_ran(&[]).await;
}

/// The old bridge's threads ask too, rather than going on in the agent's
/// own folder.
#[tokio::test]
async fn a_thread_v1_served_in_a_folder_that_is_gone_asks() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup, other) = v1_fixture_on("fault-session", backend);
    std::fs::remove_dir_all(&other).unwrap();
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(runtime.thread_folder(9), other);
    let (_, command) = input(&runtime, 93);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| posted.lock().unwrap().has_buttons()).await;
    assert_eq!(posted.lock().unwrap().containing("is gone"), 1);
    assert!(harness.opened.lock().unwrap().is_empty());
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

fn opened_modes(harness: &FakeHarness) -> Vec<String> {
    harness
        .opened
        .lock()
        .unwrap()
        .iter()
        .map(|spec| match &spec.mode {
            OpenMode::Start => "start".to_owned(),
            OpenMode::Resume { session } => format!("resume {session}"),
            OpenMode::Fork { session, .. } => format!("fork {session}"),
        })
        .collect()
}

#[tokio::test]
async fn a_thread_v1_served_goes_on_in_its_session_and_folder() {
    let (mut runtime, harness, mut cleanup, other) = v1_fixture("fault-session");
    runtime.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&runtime, 93);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
    assert_eq!(opened_modes(&harness), ["resume fault-session"]);
    assert_eq!(harness.opened.lock().unwrap()[0].folder, other);
    // Inline now knows the session, so later lookups find it there.
    until(|| runtime.works[&9].agent_session_id() == Some(1)).await;
    let task = runtime.works.remove(&9).unwrap().task;
    task.abort();
    let _ = task.await;
    drop(runtime);
    // The next process sees the registered session on Inline. Its folder
    // must survive in the v2 ledger, even without the legacy store attached.
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&restarted, 95);
    restarted.works[&9].tx.send(command).await.unwrap();
    until(|| state(&restarted, &id) == Some(InputState::Accepted)).await;
    assert_eq!(harness.opened.lock().unwrap()[1].folder, other);
    cleanup.tasks.push(restarted.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn an_already_registered_legacy_session_keeps_its_folder_without_overriding_new_choices() {
    for (legacy_session, explicit_folder, use_legacy) in [
        ("fault-session", false, true),
        ("fault-session", true, false),
        ("another-session", false, false),
    ] {
        let (mut runtime, harness, mut cleanup, other) = v1_fixture(legacy_session);
        Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(Owner);
        if explicit_folder {
            runtime.thread_settings.entry(9).or_default().folder =
                Some(runtime.config.folder.clone());
        }
        runtime.ensure_work(9, None).await.unwrap();
        let (id, command) = input(&runtime, 96);
        runtime.works[&9].tx.send(command).await.unwrap();
        until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
        let expected = if use_legacy {
            &other
        } else {
            &runtime.config.folder
        };
        assert_eq!(&harness.opened.lock().unwrap()[0].folder, expected);
        cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    }
}

#[tokio::test]
async fn registered_acp_legacy_sessions_inherit_only_their_matching_folder() {
    for vocabulary in [
        Vocabulary::OpenCode,
        Vocabulary::Amp,
        Vocabulary::Antigravity,
        Vocabulary::Grok,
    ] {
        for (legacy_session, explicit_folder, use_legacy) in [
            ("fault-session", false, true),
            ("fault-session", true, false),
            ("another-session", false, false),
        ] {
            let (mut runtime, harness, mut cleanup, other) = v1_fixture(legacy_session);
            runtime.config.vocabulary = vocabulary;
            runtime.config.acp = true;
            let agent = Arc::get_mut(&mut runtime.agent).unwrap();
            agent.owner = Arc::new(Owner);
            agent.vocabulary = vocabulary;
            if explicit_folder {
                runtime.thread_settings.entry(9).or_default().folder =
                    Some(runtime.config.folder.clone());
            }
            runtime.ensure_work(9, None).await.unwrap();
            let (id, command) = input(&runtime, 96);
            runtime.works[&9].tx.send(command).await.unwrap();
            until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
            let expected = if use_legacy {
                &other
            } else {
                &runtime.config.folder
            };
            assert_eq!(&harness.opened.lock().unwrap()[0].folder, expected);
            assert_eq!(&runtime.thread_folder(9), expected);
            cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
        }
    }
}

#[tokio::test]
async fn a_v1_session_that_does_not_reopen_gives_way_to_a_fresh_one() {
    let (mut runtime, harness, mut cleanup, _other) = v1_fixture("gone-session");
    connect(&runtime).await;
    harness
        .missing
        .lock()
        .unwrap()
        .push("gone-session".to_owned());
    runtime.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&runtime, 94);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
    assert_eq!(opened_modes(&harness), ["resume gone-session", "start"]);
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 1);
    until(|| runtime.works[&9].agent_session_id() == Some(1)).await;
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Inline keeps one session per thread and agent: thread 9 has "gone-session",
/// and any other is refused there.
#[derive(Default)]
struct OneSession {
    /// The sessions thread 9 was connected with, in order.
    named: Mutex<Vec<String>>,
    /// This machine never heard that Inline has it.
    unheard: std::sync::atomic::AtomicBool,
}

impl OwnerCalls for OneSession {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        let known = input.session_ref == "gone-session";
        let result = match input.peer_id {
            // Only asks which thread has it.
            None if !known => Ok(proto::ConnectAgentSessionResult::default()),
            Some(_) if !known => Err("InvalidInput: Bad request (HTTP 400)".to_owned()),
            _ => Ok(proto::ConnectAgentSessionResult {
                agent_session: Some(proto::AgentSession {
                    id: 1,
                    peer_id: Some(blocks::chat_peer(9)),
                    ..Default::default()
                }),
                state: proto::ConnectAgentSessionState::AlreadyConnected as i32,
            }),
        };
        if input.peer_id.is_some() {
            self.named.lock().unwrap().push(input.session_ref);
        }
        Box::pin(async move { result })
    }

    fn lookup(
        &self,
        input: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        Box::pin(async move {
            let mut result = Owner.lookup(input).await?;
            if let Some(connection) = &mut result.connection {
                connection.session_ref = "gone-session".to_owned();
            }
            result
                .connection
                .take_if(|_| self.unheard.load(Ordering::SeqCst));
            Ok(result)
        })
    }
}

/// Claude Code deletes old sessions, and a person can. The next message starts
/// a new one in the same thread: the agent first gets what was said there, and
/// the message itself is answered. Later messages come without that, and after
/// a restart the thread goes on in the new session.
#[tokio::test]
async fn a_thread_whose_session_is_gone_goes_on_in_a_new_one() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    let owner = Arc::new(OneSession::default());
    Arc::get_mut(&mut runtime.agent).unwrap().owner = owner.clone();
    connect(&runtime).await;
    let said = |message_id, sender, text: &str| {
        let mut message = dm_message(message_id, text);
        message.sender_id = InlineId::new(sender);
        message
    };
    backend.insert_message(said(31, 1, "Fix the sign-in page"));
    backend.insert_message(said(32, 2, "Fixed it in login.ts"));
    backend.insert_message(said(33, 3, "Looks good to me"));
    backend.insert_message(said(40, 1, "a task"));
    harness.missing.lock().unwrap().push("gone-session".into());
    runtime
        .agent
        .ledger
        .begin_import(9, "gone-session")
        .unwrap();
    runtime.ensure_work(9, None).await.unwrap();
    let tx = runtime.works[&9].tx.clone();
    // Said to someone else, and in the thread too: the agent gets it once.
    let message = ContextMessage {
        message_id: 33,
        author_name: "Ann".into(),
        role: inline_agent_bridge::group::ContextAuthorRole::Teammate,
        reply_to: None,
        text: "Looks good to me".into(),
    };
    tx.send(Command::Passive { message }).await.unwrap();
    for message in [40, 41] {
        let (id, command) = input(&runtime, message);
        tx.send(command).await.unwrap();
        until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
    }
    assert_eq!(opened_modes(&harness), ["resume gone-session", "start"]);
    {
        let received = harness.session.received.lock().unwrap();
        assert_eq!(received[0].content.text, "a task");
        let context = received[0].content.context.as_ref().unwrap();
        assert!(context.instructions.contains("is gone"), "{context:?}");
        let conversation = &context.conversation;
        for line in ["Fix the sign-in page", "Fixed it in login.ts"] {
            assert!(conversation.contains(line), "{conversation}");
        }
        assert_eq!(conversation.matches("Looks good to me").count(), 1);
        assert!(!conversation.contains("a task"), "{conversation}");
        assert_eq!(context_of(&received[1]), "");
        let posted = posted.lock().unwrap();
        assert_eq!(posted.containing("The old session is gone"), 1);
        assert_eq!(posted.containing("could not start"), 0);
    }
    // What is typed in the new one elsewhere comes in here, as before.
    let import = runtime.agent.ledger.import_of(9).unwrap().unwrap();
    assert_eq!(import.session_ref, "fault-session");
    assert!(import.ready && import.agent_session_id == Some(1));
    // Opened by its own name, the new session is found in this thread.
    let new = ProviderSessionId::new("fault-session").unwrap();
    assert_eq!(runtime.thread_of(&new).await, Ok(Some(9)));

    // Inline still names the old session after a restart.
    let before = runtime.works.remove(&9).unwrap();
    before.task.abort();
    let _ = before.task.await;
    runtime.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&runtime, 42);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
    assert_eq!(opened_modes(&harness)[2..], ["resume fault-session"]);
    let received = harness.session.received.lock().unwrap();
    assert_eq!(context_of(&received[2]), "");
    let posted = posted.lock().unwrap();
    assert_eq!(posted.containing("The old session is gone"), 1);
    assert!(
        owner
            .named
            .lock()
            .unwrap()
            .iter()
            .all(|it| it == "gone-session")
    );
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// The new session is only the thread's once it has a message, and with it what
/// the thread said before. Until then a restart starts over.
#[tokio::test]
async fn a_new_session_that_got_no_message_is_not_kept() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(OneSession::default());
    connect(&runtime).await;
    backend.insert_message(dm_message(31, "Fix the sign-in page"));
    harness.missing.lock().unwrap().push("gone-session".into());
    for (message, refused) in [(40, true), (41, false)] {
        harness.session.refuses.store(refused, Ordering::SeqCst);
        runtime.ensure_work(9, None).await.unwrap();
        let (id, command) = input(&runtime, message);
        runtime.works[&9].tx.send(command).await.unwrap();
        let settled = match refused {
            true => InputState::Failed,
            false => InputState::Accepted,
        };
        until(|| state(&runtime, &id) == Some(settled)).await;
        let work = runtime.works.remove(&9).unwrap();
        work.task.abort();
        cleanup.tasks.push(work.task);
    }
    let again = ["resume gone-session", "start"];
    assert_eq!(opened_modes(&harness), [again, again].concat());
    let received = harness.session.received.lock().unwrap();
    let last = received.last().unwrap();
    assert!(context_of(last).contains("Fix the sign-in page"));
}

/// A new session that closes before it got a message is gone too. The next
/// message starts another, under the name Inline knows.
#[tokio::test]
async fn a_new_session_that_closes_without_a_message_is_replaced() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    let owner = Arc::new(OneSession::default());
    Arc::get_mut(&mut runtime.agent).unwrap().owner = owner.clone();
    connect(&runtime).await;
    backend.insert_message(dm_message(31, "Fix the sign-in page"));
    let gone = ["gone-session".to_owned(), "fault-session".to_owned()];
    harness.missing.lock().unwrap().extend(gone);
    let session = &harness.session;
    session.refuses.store(true, Ordering::SeqCst);
    runtime.ensure_work(9, None).await.unwrap();
    let tx = runtime.works[&9].tx.clone();
    let (first, command) = input(&runtime, 40);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &first) == Some(InputState::Failed)).await;
    session.refuses.store(false, Ordering::SeqCst);
    session.hub.emit(Event::State {
        state: inline_agent_bridge::harness::RunState::Released,
    });
    let (second, command) = input(&runtime, 41);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &second) == Some(InputState::Accepted)).await;
    assert_eq!(
        opened_modes(&harness),
        [
            "resume gone-session",
            "start",
            "resume fault-session",
            "start"
        ]
    );
    let received = session.received.lock().unwrap();
    assert!(context_of(received.last().unwrap()).contains("Fix the sign-in page"));
    let named = owner.named.lock().unwrap();
    assert!(named.iter().all(|it| it == "gone-session"), "{named:?}");
    let posted = posted.lock().unwrap();
    assert_eq!(posted.containing("could not start"), 0);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// An import Inline recorded before this machine heard its answer: Inline has
/// the session that is gone all the same.
#[tokio::test]
async fn a_gone_session_inline_recorded_unheard_is_replaced() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    let owner = Arc::new(OneSession::default());
    owner.unheard.store(true, Ordering::SeqCst);
    Arc::get_mut(&mut runtime.agent).unwrap().owner = owner.clone();
    connect(&runtime).await;
    backend.insert_message(dm_message(31, "Fix the sign-in page"));
    harness.missing.lock().unwrap().push("gone-session".into());
    runtime
        .agent
        .ledger
        .begin_import(9, "gone-session")
        .unwrap();
    runtime.ensure_work(9, None).await.unwrap();
    let (id, command) = input(&runtime, 40);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| state(&runtime, &id) == Some(InputState::Accepted)).await;
    assert_eq!(opened_modes(&harness), ["resume gone-session", "start"]);
    let named = owner.named.lock().unwrap();
    assert!(named.iter().all(|it| it == "gone-session"), "{named:?}");
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// A thread in plan mode whose session is gone stays in plan mode: the new
/// session takes it before it gets a message.
#[tokio::test]
async fn a_thread_in_plan_mode_stays_in_it_when_its_session_is_gone() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(OneSession::default());
    connect(&runtime).await;
    backend.insert_message(dm_message(31, "Fix the sign-in page"));
    harness.missing.lock().unwrap().push("gone-session".into());
    runtime.agent.ledger.save_thread_plans(9, true).unwrap();
    let session = &harness.session;
    runtime.ensure_work(9, None).await.unwrap();
    // The new one doesn't take the mode: nothing runs in the other one.
    session.settings_fail.store(true, Ordering::SeqCst);
    assert_eq!(say(&runtime, 40).await, InputState::Failed);
    assert!(session.received.lock().unwrap().is_empty());
    session.settings_fail.store(false, Ordering::SeqCst);
    assert_eq!(say(&runtime, 41).await, InputState::Accepted);
    assert_eq!(opened_modes(&harness), ["resume gone-session", "start"]);
    assert_eq!(*session.modes.lock().unwrap(), ["plan"]);
    let received = session.received.lock().unwrap();
    assert_eq!(received.len(), 1);
    assert!(context_of(&received[0]).contains("Fix the sign-in page"));
    assert!(runtime.agent.ledger.thread_plans(9).unwrap());
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Messages that waited in a thread whose session is gone don't run just
/// because the bridge starts again: their sender may have gone on elsewhere.
/// They run, in order, once someone writes there.
#[tokio::test]
async fn what_waits_for_a_gone_session_runs_once_someone_writes() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    harness.missing.lock().unwrap().push("gone-session".into());
    let said = [(31, "Fix the sign-in page"), (40, "one"), (41, "two")];
    for (id, text) in said {
        backend.insert_message(dm_message(id, text));
    }
    let waiting = [40, 41].map(|message| {
        let (id, _) = input(&runtime, message);
        runtime.agent.ledger.set(&id, InputState::Pending).unwrap();
        id
    });
    for start in 1..=2 {
        if start > 1 {
            stop_bridge(runtime, &mut cleanup);
            runtime = runtime_on(&mut cleanup, harness.clone(), backend.clone());
        }
        Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(OneSession::default());
        runtime.agent.names.remember(1, "Owner".into()).await;
        connect(&runtime).await;
        runtime.recover().await;
        let (chat, found) = runtime.lookup_rx.as_mut().unwrap().recv().await.unwrap();
        runtime.take_held(chat, found).await.unwrap();
        until(|| opened_modes(&harness).len() >= start).await;
        let told = "The next message starts a new one here";
        until(|| posted.lock().unwrap().containing(told) >= start).await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        for id in &waiting {
            assert_eq!(state(&runtime, id), Some(InputState::Pending));
        }
        assert!(!opened_modes(&harness).contains(&"start".to_owned()));
        assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    }
    let next = dm_message(42, "three");
    backend.insert_message(next.clone());
    runtime.on_message(&next).await.unwrap();
    until(|| harness.session.received.lock().unwrap().len() == 3).await;
    assert_eq!(opened_modes(&harness).last().unwrap(), "start");
    let received = harness.session.received.lock().unwrap();
    let texts: Vec<_> = received.iter().map(|it| it.content.text.as_str()).collect();
    assert_eq!(texts, ["one", "two", "three"]);
    let before = context_of(&received[0]);
    assert!(before.contains("Fix the sign-in page"), "{before}");
    assert!(!before.contains("two"), "{before}");
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Without what the thread said before, a new session would answer blindly:
/// the chat says so, and the message waits for the next one.
#[tokio::test]
async fn a_message_waits_when_the_thread_of_a_gone_session_cannot_be_read() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    // Not connected yet: Inline gives no messages.
    let (runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend.clone());
    harness.missing.lock().unwrap().push("fault-session".into());
    let tx = spawn_work(&runtime, &mut cleanup);
    let (first, command) = input(&runtime, 40);
    tx.send(command).await.unwrap();
    until(|| posted.lock().unwrap().containing("couldn't be read") == 1).await;
    assert_eq!(opened_modes(&harness), ["resume fault-session"]);
    assert_eq!(state(&runtime, &first), Some(InputState::Pending));

    connect(&runtime).await;
    backend.insert_message(dm_message(31, "Fix the sign-in page"));
    let (second, command) = input(&runtime, 41);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &second) == Some(InputState::Accepted)).await;
    assert_eq!(state(&runtime, &first), Some(InputState::Accepted));
    let received = harness.session.received.lock().unwrap();
    assert_eq!(received.len(), 2);
    assert!(context_of(&received[0]).contains("Fix the sign-in page"));
    assert_eq!(context_of(&received[1]), "");
}

fn task_report(event: &str, child: i64, text: &str) -> crate::bridge::v2::ledger::LeadEventRecord {
    crate::bridge::v2::ledger::LeadEventRecord {
        event_id: event.to_owned(),
        lead_chat_id: 9,
        child_chat_id: child,
        text: text.to_owned(),
    }
}

fn completed(turn: &str, consumed: &[&str]) -> Event {
    Event::Turn {
        turn: TurnId::new(turn).unwrap(),
        phase: inline_agent_bridge::harness::TurnPhase::Completed {
            outcome: inline_agent_bridge::TurnOutcome::Completed,
            inputs_consumed: consumed
                .iter()
                .map(|id| InputId::new(*id).unwrap())
                .collect(),
            error: None,
            duration_ms: None,
        },
    }
}

fn context_of(input: &Input) -> String {
    input
        .content
        .context
        .as_ref()
        .map(|context| context.conversation.clone())
        .unwrap_or_default()
}

#[tokio::test]
async fn a_task_report_alone_starts_no_turn_and_rides_with_the_next_input() {
    let (runtime, harness, mut cleanup) = fixture(false);
    let tx = spawn_work(&runtime, &mut cleanup);
    let reports = vec![
        task_report("e1", 10, "Task: one"),
        task_report("e2", 11, "Task: two"),
    ];
    for report in &reports {
        runtime.agent.ledger.add_lead_event(report).unwrap();
    }
    tx.send(Command::LeadReports(reports.clone()))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(
        harness.session.sends.load(Ordering::SeqCst),
        0,
        "a task report alone does not wake the lead"
    );
    // The owner's next message carries them, as context.
    let (_, command) = input(&runtime, 120);
    tx.send(command).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    let received = harness.session.received.lock().unwrap()[0].clone();
    assert_eq!(received.content.text, "a task");
    let context = context_of(&received);
    assert!(context.starts_with("2 task updates since your last turn"));
    assert!(context.contains("Task: one") && context.contains("Task: two"));
    until(|| runtime.agent.ledger.lead_events().unwrap().is_empty()).await;
    // A delivery read before they were taken adds nothing to the next one.
    tx.send(Command::LeadReports(reports)).await.unwrap();
    harness
        .session
        .hub
        .emit(completed("turn-0", &[received.id.as_str()]));
    let (_, command) = input(&runtime, 121);
    tx.send(command).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 2).await;
    let next = harness.session.received.lock().unwrap()[1].clone();
    assert!(!context_of(&next).contains("Task: one"));
}

/// The next report a task sends its lead, past what its card shows.
async fn next_report(
    lead: &mut mpsc::UnboundedReceiver<crate::bridge::v2::lead::LeadRequest>,
    within_ms: u64,
) -> Option<crate::bridge::v2::lead::TaskReport> {
    let report = async {
        loop {
            match lead.recv().await? {
                crate::bridge::v2::lead::LeadRequest::Report(report) => return Some(report),
                _ => continue,
            }
        }
    };
    tokio::time::timeout(Duration::from_millis(within_ms), report)
        .await
        .ok()
        .flatten()
}

#[tokio::test]
async fn directed_turns_report_owner_turns_leave_notes_and_stops_stay_quiet() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    let mut lead = runtime.lead.take().unwrap();
    runtime
        .agent
        .ledger
        .add_child(
            10,
            &crate::bridge::v2::ledger::ChildRecord {
                lead_chat_id: 9,
                lead_session_id: Some(1),
                title: "Fix CI".to_owned(),
                card_message_id: None,
                status: Some(crate::bridge::v2::lead::DIRECTED.to_owned()),
            },
        )
        .unwrap();
    let handle = work::spawn(
        runtime.agent.clone(),
        10,
        Known {
            agent_session_id: Some(1),
            native: Some(ProviderSessionId::new("fault-session").unwrap()),
            from_v1: false,
            fork_from: None,
            fork_at: None,
        },
        OutputMode::Detailed,
        SettingsChange::default(),
    );
    let tx = handle.tx.clone();
    cleanup.tasks.push(handle.task);
    let id = input_id(2, 10, 5, "lead");
    runtime.agent.ledger.begin(&id, 10, 5, 1).unwrap();
    let input = InputId::new(id.clone()).unwrap();
    tx.send(Command::Input {
        input: Box::new(Input {
            id: input.clone(),
            content: InputContent::text("fix it"),
            origin: Origin::Agent {
                bot: UserId(2),
                work: inline_agent_bridge::harness::WorkRef {
                    chat: inline_agent_bridge::harness::ChatId(9),
                    session: None,
                },
            },
            delivery: Delivery::Turn,
        }),
        pending: PendingInput {
            id: input,
            sender: UserId(1),
            required: Operation::StartWork,
        },
        message_id: 5,
        answer_reply: false,
        reply_to: None,
    })
    .await
    .unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    harness.session.hub.emit(completed("turn-0", &[&id]));
    let report = next_report(&mut lead, 3_000).await.expect("the lead hears");
    assert_eq!(report.child_chat_id, 10);
    assert_eq!(report.turn, "turn-0");
    assert_eq!(report.outcome, inline_agent_bridge::TurnOutcome::Completed);
    // A fresh actor (a restart) still knows a consumed input was the lead's.
    let restarted = work::spawn(
        runtime.agent.clone(),
        10,
        Known {
            agent_session_id: Some(1),
            native: Some(ProviderSessionId::new("fault-session").unwrap()),
            from_v1: false,
            fork_from: None,
            fork_at: None,
        },
        OutputMode::Detailed,
        SettingsChange::default(),
    );
    cleanup.tasks.push(restarted.task);
    tokio::time::sleep(Duration::from_millis(50)).await;
    harness
        .session
        .hub
        .emit(completed("turn-after-restart", &[&id]));
    let mut seen = Vec::new();
    while let Some(report) = next_report(&mut lead, 500).await {
        assert!(report.directed);
        seen.push(report.turn);
    }
    assert!(seen.iter().all(|turn| turn == "turn-after-restart") && !seen.is_empty());
    // The owner talking to the task in its subthread leaves the lead only a
    // note, without the answer.
    let owners = input_id(2, 10, 7, "direct");
    runtime.agent.ledger.begin(&owners, 10, 7, 1).unwrap();
    harness.session.hub.emit(completed("turn-1", &[&owners]));
    let mut notes = Vec::new();
    while let Some(report) = next_report(&mut lead, 300).await {
        notes.push(report);
    }
    assert!(!notes.is_empty());
    assert!(
        notes
            .iter()
            .all(|note| !note.directed && note.answer.is_none() && note.turn == "turn-1")
    );
    // One nobody wrote for, as after a timer, goes on with the lead's.
    harness.session.hub.emit(completed("turn-2", &[]));
    let mut own = Vec::new();
    while let Some(report) = next_report(&mut lead, 300).await {
        own.push(report);
    }
    assert!(!own.is_empty());
    assert!(
        own.iter()
            .all(|report| report.directed && report.turn == "turn-2")
    );
    // A directed turn that was stopped is not reported either.
    let stopped = input_id(2, 10, 6, "lead");
    runtime.agent.ledger.begin(&stopped, 10, 6, 1).unwrap();
    let stopped_input = InputId::new(stopped.clone()).unwrap();
    tx.send(Command::Input {
        input: Box::new(Input {
            id: stopped_input.clone(),
            content: InputContent::text("and this"),
            origin: Origin::Agent {
                bot: UserId(2),
                work: inline_agent_bridge::harness::WorkRef {
                    chat: inline_agent_bridge::harness::ChatId(9),
                    session: None,
                },
            },
            delivery: Delivery::Turn,
        }),
        pending: PendingInput {
            id: stopped_input,
            sender: UserId(1),
            required: Operation::StartWork,
        },
        message_id: 6,
        answer_reply: false,
        reply_to: None,
    })
    .await
    .unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 2).await;
    harness.session.hub.emit(Event::Turn {
        turn: TurnId::new("turn-3").unwrap(),
        phase: inline_agent_bridge::harness::TurnPhase::Completed {
            outcome: inline_agent_bridge::TurnOutcome::Interrupted,
            inputs_consumed: vec![InputId::new(stopped).unwrap()],
            error: None,
            duration_ms: None,
        },
    });
    assert!(next_report(&mut lead, 200).await.is_none());
}

#[tokio::test]
async fn task_reports_reach_the_lead_after_a_restart() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime
        .agent
        .ledger
        .add_lead_event(&task_report("e9", 10, "Task: survived"))
        .unwrap();
    runtime.recover().await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    let (_, command) = input(&runtime, 122);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    let received = harness.session.received.lock().unwrap()[0].clone();
    assert_eq!(context_of(&received), "Task: survived");
    until(|| runtime.agent.ledger.lead_events().unwrap().is_empty()).await;
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn task_reports_only_reach_the_dm_and_a_new_dm_work_takes_them() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime
        .agent
        .ledger
        .add_lead_event(&task_report("e7", 10, "Task: waiting"))
        .unwrap();
    // A work in another thread never carries the DM's reports.
    let other = work::spawn(
        runtime.agent.clone(),
        12,
        Known {
            agent_session_id: Some(1),
            native: Some(ProviderSessionId::new("fault-session").unwrap()),
            from_v1: false,
            fork_from: None,
            fork_at: None,
        },
        OutputMode::Detailed,
        SettingsChange::default(),
    );
    other
        .tx
        .send(Command::LeadReports(vec![task_report(
            "e7",
            10,
            "Task: waiting",
        )]))
        .await
        .unwrap();
    let (_, command) = input(&runtime, 130);
    other.tx.send(command).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    let received = harness.session.received.lock().unwrap()[0].clone();
    assert!(!context_of(&received).contains("Task: waiting"));
    assert_eq!(runtime.agent.ledger.lead_events().unwrap().len(), 1);
    cleanup.tasks.push(other.task);
    // The DM's work, started by an ordinary message, takes them.
    runtime.ensure_work(9, None).await.unwrap();
    let (_, command) = input(&runtime, 131);
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 2).await;
    let received = harness.session.received.lock().unwrap()[1].clone();
    assert_eq!(context_of(&received), "Task: waiting");
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

fn waited(result: &HostToolResult) -> Value {
    serde_json::from_str(&result.content).unwrap()
}

#[tokio::test]
async fn a_waiting_lead_takes_a_finished_task_in_its_turn() {
    use crate::bridge::v2::lead::{LeadRequest, TaskReport};
    use crate::bridge::v2::ledger::ChildRecord;
    let (mut runtime, _harness, _cleanup) = fixture(false);
    let child = |status: &str| ChildRecord {
        lead_chat_id: 9,
        lead_session_id: Some(1),
        title: "Fix CI".to_owned(),
        card_message_id: None,
        status: Some(status.to_owned()),
    };
    runtime
        .agent
        .ledger
        .add_child(10, &child(crate::bridge::v2::lead::DIRECTED))
        .unwrap();
    // Nothing else is running: a wait on another chat answers at once.
    let (reply, answer) = tokio::sync::oneshot::channel();
    runtime
        .lead_request(LeadRequest::Wait {
            caller: 9,
            targets: vec![11],
            reply,
        })
        .await;
    assert_eq!(waited(&answer.await.unwrap())["finished"], json!([]));
    // A task still running: the wait holds until its report.
    let (reply, mut answer) = tokio::sync::oneshot::channel();
    runtime
        .lead_request(LeadRequest::Wait {
            caller: 9,
            targets: vec![],
            reply,
        })
        .await;
    assert!(answer.try_recv().is_err());
    runtime
        .lead_request(LeadRequest::Report(TaskReport {
            child_chat_id: 10,
            turn: "t1".to_owned(),
            outcome: inline_agent_bridge::TurnOutcome::Completed,
            answer: Some("All green.".to_owned()),
            at_limit: false,
            directed: true,
            more: false,
        }))
        .await;
    let finished = waited(&answer.await.unwrap());
    assert_eq!(finished["finished"][0]["chat_id"], 10);
    assert_eq!(finished["finished"][0]["answer"], "All green.");
    // Taken in the turn: not queued for the lead's next input too.
    assert!(runtime.agent.ledger.lead_events().unwrap().is_empty());
    // Finished already: a wait on it answers at once.
    let (reply, answer) = tokio::sync::oneshot::channel();
    runtime
        .lead_request(LeadRequest::Wait {
            caller: 9,
            targets: vec![10],
            reply,
        })
        .await;
    assert_eq!(
        waited(&answer.await.unwrap())["finished"][0]["status"],
        "completed"
    );
    // Only the DM's lead waits.
    let (reply, answer) = tokio::sync::oneshot::channel();
    runtime
        .lead_request(LeadRequest::Wait {
            caller: 12,
            targets: vec![],
            reply,
        })
        .await;
    assert!(!answer.await.unwrap().success);
    if let Some(work) = runtime.works.remove(&9) {
        work.task.abort();
    }
}

/// A pending Codex plan card on message 40, as Inline holds it, in a thread
/// whose work has a session open.
async fn plan_card_fixture() -> (Runtime, Arc<FakeHarness>, Cleanup) {
    let (mut runtime, harness, cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.cards.insert(
        (9, 40),
        crate::bridge::v2::blocks::plan_proposal::card(
            "Codex",
            "# Fix the parser\n\n1. Read it",
            &[
                crate::bridge::v2::blocks::plan_proposal::APPROVE.to_owned(),
                crate::bridge::v2::blocks::plan_proposal::KEEP_PLANNING.to_owned(),
            ],
            &crate::bridge::v2::blocks::Resolution::pending(),
        ),
    );
    let handle = work::spawn(
        runtime.agent.clone(),
        9,
        Known {
            agent_session_id: Some(1),
            native: Some(ProviderSessionId::new("fault-session").unwrap()),
            from_v1: false,
            fork_from: None,
            fork_at: None,
        },
        OutputMode::Detailed,
        SettingsChange::default(),
    );
    let (_, command) = input(&runtime, 30);
    handle.tx.send(command).await.unwrap();
    runtime.works.insert(9, handle);
    until(|| harness.session.received.lock().unwrap().len() == 1).await;
    (runtime, harness, cleanup)
}

fn implement_inputs(harness: &FakeHarness) -> usize {
    harness
        .session
        .received
        .lock()
        .unwrap()
        .iter()
        .filter(|input| {
            input
                .content
                .text
                .contains(crate::bridge::v2::blocks::plan_proposal::IMPLEMENT_MESSAGE)
        })
        .count()
}

#[tokio::test]
async fn a_plan_card_is_approved_once_however_often_it_is_pressed() {
    let (mut runtime, harness, _cleanup) = plan_card_fixture().await;
    let first = tokio::time::timeout(Duration::from_secs(3), runtime.on_plan(77, 9, 40, 1, true))
        .await
        .expect("approve");
    assert_eq!(first, None);
    until(|| implement_inputs(&harness) == 1).await;
    // Inline still shows the card pending (the edit has not landed here):
    // a second Approve, or a Keep planning, is answered and does nothing.
    for (interaction, approve) in [(78, true), (79, false)] {
        let again = tokio::time::timeout(
            Duration::from_secs(3),
            runtime.on_plan(interaction, 9, 40, 1, approve),
        )
        .await
        .expect("again");
        assert_eq!(again, None);
        assert!(
            state(
                &runtime,
                &input_id(2, 9, 40, &format!("widget-{interaction}"))
            )
            .is_none()
        );
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(implement_inputs(&harness), 1);
    assert_eq!(*harness.session.modes.lock().unwrap(), ["default"]);
}

#[tokio::test]
async fn a_decided_plan_card_does_nothing() {
    let (mut runtime, harness, _cleanup) = plan_card_fixture().await;
    let card = runtime.cards.get_mut(&(9, 40)).unwrap();
    assert!(crate::bridge::v2::blocks::resolve(
        card,
        crate::bridge::v2::blocks::DecisionState::Superseded,
        None,
        None,
        Some("Replaced by a newer plan"),
    ));
    let toast = tokio::time::timeout(Duration::from_secs(3), runtime.on_plan(77, 9, 40, 1, true))
        .await
        .expect("approve");
    assert_eq!(toast, None);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(implement_inputs(&harness), 0);
    assert!(harness.session.modes.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_refused_approval_returns_the_session_to_plan_mode() {
    let (runtime, harness, cleanup) = plan_card_fixture().await;
    // v1 already took this message, so intake refuses the approval.
    let legacy = Arc::new(
        inline_agent_bridge::BridgeStore::open(cleanup.dir.join("bridge.sqlite")).unwrap(),
    );
    legacy.claim_event("inline-message-9-40", 1).unwrap();
    let mut runtime = runtime.with_legacy_store(legacy);
    let toast = tokio::time::timeout(Duration::from_secs(3), runtime.on_plan(77, 9, 40, 1, true))
        .await
        .expect("approve");
    assert!(toast.is_some(), "the press is refused with a toast");
    assert_eq!(*harness.session.modes.lock().unwrap(), ["default", "plan"]);
    assert_eq!(implement_inputs(&harness), 0);
    // The card stays open for another try.
    assert!(runtime.agent.claim_decision(9, 40));
}

#[tokio::test]
async fn a_dismissed_task_suggestion_never_starts_and_a_next_step_answers_once() {
    let (mut runtime, harness, _cleanup) = plan_card_fixture().await;
    runtime.cards.insert(
        (9, 41),
        crate::bridge::v2::blocks::task::card(
            "Profile the sidebar",
            Some("Find why it lags"),
            &crate::bridge::v2::blocks::Resolution::pending(),
            None,
        ),
    );
    assert_eq!(runtime.on_task(9, 41, 1, false).await, None);
    // Start after Dismiss: nothing to start (with no Inline server here, a
    // start would answer with a failure).
    assert_eq!(runtime.on_task(9, 41, 1, true).await, None);
    assert!(runtime.own_threads.is_empty());

    runtime.cards.insert(
        (9, 42),
        crate::bridge::v2::blocks::next_step::card(
            "Fixed the parser.",
            Some("Commit it?"),
            &["Commit".to_owned(), "Not now".to_owned()],
        ),
    );
    for interaction in [80, 81] {
        let toast = tokio::time::timeout(
            Duration::from_secs(3),
            runtime.on_next_step(interaction, 9, 42, 1, "Commit"),
        )
        .await
        .expect("answer");
        assert_eq!(toast, None);
    }
    until(|| harness.session.received.lock().unwrap().len() == 2).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(harness.session.received.lock().unwrap().len(), 2);
    assert!(state(&runtime, &input_id(2, 9, 42, "widget-81")).is_none());
}

#[tokio::test]
async fn codex_mcp_tool_cards_answer_once_and_a_withdrawn_one_reaches_nothing() {
    let (runtime, harness, _cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    work::recovery_tests::codex_mcp_tool_card_taps(
        runtime.agent.clone(),
        harness.session.clone() as Arc<dyn Session>,
    )
    .await;
    // Allow and Cancel each reached Codex once; the second Allow and the
    // tap on the withdrawn card reached nothing.
    assert_eq!(
        *harness.session.answers.lock().unwrap(),
        [
            ("51".to_owned(), "accept".to_owned()),
            ("52".to_owned(), "cancel".to_owned())
        ]
    );
}

#[tokio::test]
async fn a_question_card_can_be_cancelled_and_stop_ends_a_request_with_no_turn() {
    let (runtime, harness, _cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    work::recovery_tests::question_cancel_and_turnless_stop(
        runtime.agent.clone(),
        harness.session.clone() as Arc<dyn Session>,
    )
    .await;
    assert_eq!(
        *harness.session.answers.lock().unwrap(),
        [
            ("61".to_owned(), "(cancel)".to_owned()),
            ("62".to_owned(), "(cancel)".to_owned())
        ]
    );
}

#[tokio::test]
async fn plan_cards_are_superseded_unless_someone_decided_them() {
    let (runtime, _, _cleanup) = fixture(false);
    work::recovery_tests::plan_cards_supersede_unless_decided(runtime.agent.clone()).await;
}

#[tokio::test]
async fn a_widget_call_is_a_turn_from_its_viewer_replying_to_the_widget() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let text = widget_call_text("picker", "choose", br#"{"plan":"pro"}"#, 40);
    let toast = tokio::time::timeout(
        Duration::from_secs(2),
        runtime.on_widget_call(77, 9, 40, 1, &text),
    )
    .await
    .expect("widget call");
    assert_eq!(toast, None);
    let id = input_id(2, 9, 40, "widget-77");
    assert!(state(&runtime, &id).is_some());
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    until(|| !harness.session.received.lock().unwrap().is_empty()).await;
    let received = harness.session.received.lock().unwrap()[0].clone();
    assert!(
        received.content.text.contains(
            r#"[Widget call] choose {"plan":"pro"} (from the widget "picker" on message 40)"#
        ),
        "{}",
        received.content.text
    );
    assert_eq!(received.id.as_str(), id);
}

#[tokio::test]
async fn a_widget_call_from_someone_without_access_runs_only_if_the_agent_asked_them() {
    let backend = inline_client::InMemoryBackend::new();
    // Inline says nobody else may use the agent.
    let threads = threads(&backend, &[]);
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
    runtime.agent.names.remember(3, "Guest".into()).await;
    let text = widget_call_text("picker", "choose", b"", 40);
    let toast = tokio::time::timeout(
        Duration::from_secs(2),
        runtime.on_widget_call(78, 9, 40, 3, &text),
    )
    .await
    .expect("widget call");
    assert_eq!(
        toast.as_deref(),
        Some("You don't have access to ask this agent.")
    );
    assert!(runtime.works.is_empty());
    assert!(state(&runtime, &input_id(2, 9, 40, "widget-78")).is_none());
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    threads.lock().unwrap().written = HashMap::from([(40, 2)]);
    threads.lock().unwrap().asks = Some(3);
    assert_eq!(runtime.on_widget_call(79, 9, 40, 3, &text).await, None);
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[test]
fn widget_call_text_is_bounded_and_single_line() {
    assert_eq!(
        widget_call_text("w", "go", b"", 3),
        "[Widget call] go (from the widget \"w\" on message 3)"
    );
    let long = format!("\"{}\"", "é".repeat(4_000));
    let text = widget_call_text("w", "go\nnow", long.as_bytes(), 3);
    assert!(text.starts_with("[Widget call] go now \""));
    assert!(text.contains("…"));
    assert!(text.len() < 4 * 1024 + 100);
    assert!(!text.contains('\n'));
    assert_eq!(
        widget_call_refusal(None),
        "This widget isn't connected to the agent here."
    );
}

// ---------------------------------------------------------------
// Input held for a harness without mid-turn input (ACP)
// ---------------------------------------------------------------

fn received_ids(harness: &FakeHarness) -> Vec<String> {
    harness
        .session
        .received
        .lock()
        .unwrap()
        .iter()
        .map(|input| input.id.to_string())
        .collect()
}

/// Ends the running turn the way a harness reports it, consuming the input
/// that started it.
fn finish(harness: &FakeHarness, outcome: inline_agent_bridge::TurnOutcome) {
    let turn = harness
        .session
        .live
        .lock()
        .unwrap()
        .take()
        .expect("a turn runs");
    let started = harness
        .session
        .received
        .lock()
        .unwrap()
        .last()
        .map(|input| input.id.clone())
        .expect("an input started it");
    harness.session.hub.emit(Event::Turn {
        turn,
        phase: inline_agent_bridge::harness::TurnPhase::Completed {
            outcome,
            inputs_consumed: vec![started],
            error: None,
            duration_ms: None,
        },
    });
}

fn live(harness: &FakeHarness) -> bool {
    harness.session.live.lock().unwrap().is_some()
}

/// While `away`, Inline doesn't say who may use the agent.
struct AccessAway {
    away: std::sync::atomic::AtomicBool,
    asked: AtomicUsize,
}

impl work::AccessSource for AccessAway {
    fn known(&self, _: i64) -> futures_util::future::BoxFuture<'_, (Grants, bool)> {
        let away = self.away.load(Ordering::SeqCst);
        self.asked.fetch_add(1, Ordering::SeqCst);
        let grants = if away { Grants::NONE } else { Grants::OWNER };
        Box::pin(async move { (grants, away) })
    }
}

/// A message that waited for a turn is checked again before it runs. While
/// Inline doesn't say whether its sender still may, it waits on, and they
/// aren't told that they have no access.
#[tokio::test]
async fn a_message_that_waited_isnt_refused_while_inline_cant_say_who_may_send_it() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, true, false, backend);
    let access = Arc::new(AccessAway {
        away: std::sync::atomic::AtomicBool::new(false),
        asked: AtomicUsize::new(0),
    });
    Arc::get_mut(&mut runtime.agent).unwrap().access = access.clone();
    let tx = spawn_work(&runtime, &mut cleanup);
    let (_, command) = input(&runtime, 720);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    let (waited, command) = input(&runtime, 721);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &waited) == Some(InputState::Pending)).await;
    let asked = access.asked.load(Ordering::SeqCst);
    access.away.store(true, Ordering::SeqCst);
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| access.asked.load(Ordering::SeqCst) > asked).await;
    // It is asked again on the work's next tick.
    let asked = access.asked.load(Ordering::SeqCst);
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    let failed = || state(&runtime, &waited) == Some(InputState::Failed);
    until(|| failed() || access.asked.load(Ordering::SeqCst) > asked).await;
    assert_eq!(state(&runtime, &waited), Some(InputState::Pending));
    assert_eq!(posted.lock().unwrap().containing("no longer has access"), 0);
    access.away.store(false, Ordering::SeqCst);
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(16)).await;
    tokio::time::resume();
    until(|| live(&harness)).await;
    assert_eq!(texts(&harness).len(), 2);
    assert_eq!(posted.lock().unwrap().containing("Queued: "), 0);
}

/// Without steering a message sent during a turn neither fails nor steers:
/// it waits, and starts the next turn once this one ends, however it ended.
#[tokio::test]
async fn without_steering_a_message_waits_for_the_turn_whatever_its_end() {
    use inline_agent_bridge::TurnOutcome;
    for outcome in [
        TurnOutcome::Completed,
        TurnOutcome::Failed,
        TurnOutcome::Interrupted,
        TurnOutcome::ConnectionLost,
    ] {
        let (runtime, harness, mut cleanup) = session_fixture(false, true, false);
        let tx = spawn_work(&runtime, &mut cleanup);
        let (first, command) = input(&runtime, 200);
        tx.send(command).await.unwrap();
        until(|| live(&harness)).await;
        let (second, command) = input(&runtime, 201);
        tx.send(command).await.unwrap();
        until(|| state(&runtime, &second) == Some(InputState::Pending)).await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            received_ids(&harness),
            std::slice::from_ref(&first),
            "{outcome:?}: held"
        );
        assert_eq!(
            state(&runtime, &second),
            Some(InputState::Pending),
            "{outcome:?}: not failed"
        );

        finish(&harness, outcome);
        until(|| received_ids(&harness).len() == 2).await;
        assert_eq!(
            received_ids(&harness),
            [first, second.clone()],
            "{outcome:?}"
        );
        let delivered = harness.session.received.lock().unwrap()[1].clone();
        assert_eq!(
            delivered.delivery,
            Delivery::Turn,
            "{outcome:?}: a turn of its own"
        );
        assert_eq!(state(&runtime, &second), Some(InputState::Accepted));
    }
}

/// Held messages go out one per turn, in the order they were sent, each
/// exactly once.
#[tokio::test]
async fn held_messages_run_one_turn_each_in_order() {
    let (runtime, harness, mut cleanup) = session_fixture(false, true, false);
    let tx = spawn_work(&runtime, &mut cleanup);
    let mut ids = Vec::new();
    for message in 210..214 {
        let (id, command) = input(&runtime, message);
        tx.send(command).await.unwrap();
        if message == 210 {
            until(|| live(&harness)).await;
        } else {
            until(|| state(&runtime, &id) == Some(InputState::Pending)).await;
        }
        ids.push(id);
    }
    assert_eq!(received_ids(&harness), ids[..1]);
    for turn in 1..ids.len() {
        finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
        until(|| received_ids(&harness).len() == turn + 1).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(received_ids(&harness), ids[..=turn], "one turn at a time");
    }
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(received_ids(&harness), ids, "nothing runs twice");
    assert!(!live(&harness));
}

/// Inline has no /pause or /resume any more. Someone who still types one reads
/// what to do; the turn goes on, and the agent never sees it.
#[tokio::test]
async fn a_typed_pause_or_resume_says_what_to_do_and_stops_nothing() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.loop_roots.insert(9, 9);
    let posted = record_posts(&backend);
    owner_writes(&mut runtime, 220, "start").await;
    until(|| live(&harness)).await;
    for (message_id, command, answer) in [
        (
            221,
            "/pause",
            "There is no /pause any more. Use /stop, then send a message to go on.",
        ),
        (
            222,
            "/resume",
            "There is no /resume any more. Send a message to go on.",
        ),
    ] {
        owner_writes(&mut runtime, message_id, command).await;
        until(|| posted.lock().unwrap().containing(answer) == 1).await;
    }
    assert!(live(&harness));
    assert!(harness.session.stops.lock().unwrap().is_empty());
    owner_writes(&mut runtime, 223, "go on").await;
    until(|| received_ids(&harness).len() == 2).await;
    assert_eq!(texts(&harness), ["start", "go on"]);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Older apps show Resume where a thread was paused.
#[test]
fn an_older_apps_resume_says_to_send_a_message() {
    use proto::AgentSessionControl::{Pause, Resume, Stop};
    assert_eq!(app_control(Stop as i32), Ok(Control::Stop));
    assert_eq!(app_control(Resume as i32), Err("Send a message to go on."));
    assert_eq!(
        app_control(Pause as i32),
        Err("That control is not supported.")
    );
}

/// A message that waited behind an older version's /pause runs after the
/// update, and the next one after it.
#[tokio::test]
async fn a_message_that_waited_behind_a_pause_runs_after_the_restart() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    let (waited, _) = input(&runtime, 224);
    let ledger = &runtime.agent.ledger;
    ledger.set(&waited, InputState::Pending).unwrap();
    backend.insert_message(dm_message(224, "waited"));
    connect(&runtime).await;
    runtime.recover().await;
    let (chat, found) = runtime.lookup_rx.as_mut().unwrap().recv().await.unwrap();
    runtime.take_held(chat, found).await.unwrap();
    owner_writes(&mut runtime, 225, "go on").await;
    until(|| texts(&harness).len() == 2).await;
    assert_eq!(texts(&harness), ["waited", "go on"]);
    let told = "restarted before this ran";
    assert_eq!(posted.lock().unwrap().containing(told), 0);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// The owner writes `text` in the DM.
async fn owner_writes(runtime: &mut Runtime, message_id: i64, text: &str) {
    let ClientEvent::MessageStored { message } = typed(9, message_id, text) else {
        unreachable!()
    };
    runtime.on_message(&message).await.unwrap();
}

/// `/queue` without a native queue waits like any other message, and
/// starts a turn of its own.
#[tokio::test]
async fn queue_without_a_native_queue_runs_after_the_turn() {
    let (runtime, harness, mut cleanup) = session_fixture(false, true, false);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (first, command) = input(&runtime, 230);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    let (second, mut command) = input(&runtime, 231);
    if let Command::Input { input, .. } = &mut command {
        input.delivery = Delivery::Queue;
    }
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &second) == Some(InputState::Pending)).await;
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| received_ids(&harness).len() == 2).await;
    assert_eq!(received_ids(&harness), [first, second]);
    assert_eq!(
        harness.session.received.lock().unwrap()[1].delivery,
        Delivery::Turn
    );
}

/// A harness that steers still takes a message into the running turn.
#[tokio::test]
async fn a_steering_harness_still_steers_the_running_turn() {
    let (runtime, harness, mut cleanup) = session_fixture(false, true, true);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (_, command) = input(&runtime, 240);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    let (second, command) = input(&runtime, 241);
    tx.send(command).await.unwrap();
    until(|| received_ids(&harness).len() == 2).await;
    let steered = harness.session.received.lock().unwrap()[1].clone();
    assert_eq!(steered.id.as_str(), second);
    assert!(matches!(steered.delivery, Delivery::Steer { .. }));
    assert_eq!(state(&runtime, &second), Some(InputState::Sent), "not read");
}

/// Starts a turn and sends two more messages into it, which it never reads.
async fn turn_with_unread(
    runtime: &Runtime,
    harness: &FakeHarness,
    tx: &work::CommandSender,
) -> Vec<String> {
    let mut ids = Vec::new();
    for message in 730..733 {
        let (id, command) = input(runtime, message);
        tx.send(command).await.unwrap();
        ids.push(id);
        until(|| received_ids(harness).len() == ids.len()).await;
    }
    let unread = ids[1..].iter().map(|id| InputId::new(id.clone()).unwrap());
    *harness.session.unread.lock().unwrap() = unread.collect();
    ids
}

/// Codex drops what it took into a turn but had not read when the turn is cut
/// off ("No, and tell Codex what to do differently", or Stop). It runs next,
/// once and in order, as in Codex's own app.
#[tokio::test]
async fn messages_dropped_unread_with_their_turn_run_next() {
    let (runtime, harness, mut cleanup) = session_fixture(false, true, true);
    let tx = spawn_work(&runtime, &mut cleanup);
    let ids = turn_with_unread(&runtime, &harness, &tx).await;
    let (reply, answer) = oneshot::channel();
    tx.send(Command::Control {
        control: Control::Stop,
        actor: 1,
        reply,
    })
    .await
    .unwrap();
    let next = "Stopped. The next message is running now.".to_owned();
    assert_eq!(answer.await.unwrap(), Some(next));
    until(|| received_ids(&harness).len() == 5).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(received_ids(&harness)[3..], ids[1..]);
    assert_eq!(
        harness.session.received.lock().unwrap()[3].delivery,
        Delivery::Turn
    );
}

/// `/release` drops them too, and says so.
#[tokio::test]
async fn a_release_drops_messages_its_turn_did_not_read() {
    for later in [false, true] {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
        let tx = spawn_work(&runtime, &mut cleanup);
        let ids = turn_with_unread(&runtime, &harness, &tx).await;
        *harness.session.last_words.lock().unwrap() = Some("Closing".to_owned());
        harness.session.lets_go_later.store(later, Ordering::SeqCst);
        assert_eq!(release(&tx).await, None);
        let dropped = "Dropped the messages that were still waiting.";
        until(|| posted.lock().unwrap().containing(dropped) == 1).await;
        for id in &ids[1..] {
            assert_eq!(state(&runtime, id), Some(InputState::Discarded));
        }
        assert_eq!(received_ids(&harness).len(), 3);
    }
}

/// An agent that goes away with messages it took but never showed as read may
/// have read them: their sender is told, and they are not sent twice.
#[tokio::test]
async fn messages_unread_when_their_agent_goes_away_are_reported() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    let ids = turn_with_unread(&runtime, &harness, &tx).await;
    harness.session.live.lock().unwrap().take();
    harness.session.hub.emit(Event::State {
        state: inline_agent_bridge::harness::RunState::Offline,
    });
    until(|| posted.lock().unwrap().containing("stopped unexpectedly") == 1).await;
    let (next, command) = input(&runtime, 733);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &next) == Some(InputState::Accepted)).await;
    let told = "Fault could not confirm whether this ran.";
    assert_eq!(posted.lock().unwrap().containing(told), 2);
    for id in &ids[1..] {
        assert_eq!(state(&runtime, id), Some(InputState::Failed));
    }
    assert_eq!(received_ids(&harness)[3..], [next]);
}

/// The bridge stops with messages its agent took and had not read: whether
/// they ran is unknown, so the next start tells their sender once and never
/// sends them again.
#[tokio::test]
async fn messages_unread_when_the_bridge_stops_are_reported() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    runtime.ensure_work(9, None).await.unwrap();
    let tx = runtime.works[&9].tx.clone();
    let ids = turn_with_unread(&runtime, &harness, &tx).await;
    for id in &ids[1..] {
        assert_eq!(state(&runtime, id), Some(InputState::Sent));
    }
    for (_, work) in runtime.works.drain() {
        work.task.abort();
        cleanup.tasks.push(work.task);
    }
    drop(runtime);
    harness.session.live.lock().unwrap().take();

    let told = "Fault could not confirm whether this ran";
    for message in [733, 734] {
        let mut restarted = runtime_on(&mut cleanup, harness.clone(), backend.clone());
        restarted.recover().await;
        restarted.ensure_work(9, None).await.unwrap();
        let (next, command) = input(&restarted, message);
        restarted.works[&9].tx.send(command).await.unwrap();
        until(|| state(&restarted, &next) == Some(InputState::Accepted)).await;
        for id in &ids[1..] {
            assert_eq!(state(&restarted, id), Some(InputState::Failed));
        }
        assert_eq!(posted.lock().unwrap().containing(told), 2);
        for (_, work) in restarted.works.drain() {
            work.task.abort();
            cleanup.tasks.push(work.task);
        }
        harness.session.live.lock().unwrap().take();
    }
    assert_eq!(received_ids(&harness)[..3], ids);
    assert_eq!(received_ids(&harness).len(), 5);
}

/// An edited message that is waiting for the turn is still one message:
/// it runs once, and edits after it ran send nothing.
#[tokio::test]
async fn an_edited_held_message_runs_once() {
    let (mut runtime, harness, mut cleanup) = session_fixture(false, true, false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let message = |message_id: i64, revision: i64, text: &str| MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(message_id),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        reply_to_message_id: None,
        transaction: None,
        content: inline_client::MessageContent::Text { text: text.into() },
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(false),
            revision: Some(revision),
            ..Default::default()
        },
    };
    runtime.on_message(&message(250, 1, "start")).await.unwrap();
    until(|| live(&harness)).await;
    let held = input_id(2, 9, 251, "direct");
    runtime
        .on_message(&message(251, 1, "then this"))
        .await
        .unwrap();
    until(|| state(&runtime, &held) == Some(InputState::Pending)).await;
    for revision in 2..5 {
        runtime
            .on_message(&message(251, revision, "then this, edited"))
            .await
            .unwrap();
    }
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| received_ids(&harness).len() == 2).await;
    runtime
        .on_message(&message(251, 5, "then this, edited again"))
        .await
        .unwrap();
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        received_ids(&harness),
        [input_id(2, 9, 250, "direct"), held],
        "each message runs once"
    );
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

fn card_harness(harness: &Arc<FakeHarness>) -> work::recovery_tests::CardHarness {
    let sent = harness.session.clone();
    let open = harness.session.clone();
    let end = harness.session.clone();
    let stops = harness.session.clone();
    let answers = harness.session.clone();
    work::recovery_tests::CardHarness {
        sent: Box::new(move || sent.received.lock().unwrap().clone()),
        open: Box::new(move |ids| *open.open.lock().unwrap() = ids),
        end_turn: Box::new(move || *end.live.lock().unwrap() = None),
        stops: Box::new(move || stops.stops.lock().unwrap().clone()),
        follow_up: Box::new(move |text| {
            *answers.follow_up.lock().unwrap() = Some(text.to_owned());
        }),
    }
}

/// A message typed while an approval card waits goes to the agent at once,
/// and the card stays open.
#[tokio::test]
async fn a_message_typed_while_a_card_waits_goes_straight_in() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    work::recovery_tests::input_goes_past_an_open_card(
        runtime.agent.clone(),
        card_harness(&harness),
    )
    .await;
}

#[tokio::test]
async fn an_offline_session_is_let_go_and_reopened() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    work::recovery_tests::an_offline_session_is_let_go(
        runtime.agent.clone(),
        card_harness(&harness),
    )
    .await;
}

#[tokio::test]
async fn an_answer_dropped_unread_with_its_turn_runs_next() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    work::recovery_tests::an_answer_dropped_unread_runs_next(
        runtime.agent.clone(),
        card_harness(&harness),
    )
    .await;
}

/// A card left by a session that ended holds no runtime update, and a tap
/// on it answers instead of doing nothing.
#[tokio::test]
async fn a_card_from_an_ended_session_holds_no_update() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    work::recovery_tests::an_ended_session_holds_no_update(
        runtime.agent.clone(),
        card_harness(&harness),
    )
    .await;
}

/// A card nobody answers for a day is stopped so a waiting update can go
/// ahead, with a note under it.
#[tokio::test]
async fn a_card_left_a_day_is_stopped_for_an_update() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    work::recovery_tests::a_card_left_a_day_is_stopped_for_an_update(
        runtime.agent.clone(),
        card_harness(&harness),
    )
    .await;
}

/// `/clear` lets Claude's session go, and the next message starts one that
/// remembers nothing. A running turn is not cut short: the person stops it
/// first. What waits here is still sent.
#[tokio::test]
async fn claude_clear_starts_empty_with_the_next_message() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&runtime, 10).await, InputState::Accepted);
    let refused = ask(&runtime, SessionOp::Clear).await;
    assert!(refused.contains("Stop it first"), "{refused}");
    harness.session.hub.emit(completed("turn-0", &[]));
    until(|| *runtime.works[&9].phase.borrow() == WorkPhase::Idle).await;
    let tx = runtime.works[&9].tx.clone();
    let message = ContextMessage {
        message_id: 11,
        author_name: "Ann".into(),
        role: inline_agent_bridge::group::ContextAuthorRole::Teammate,
        reply_to: None,
        text: "The launch is on Monday".into(),
    };
    tx.send(Command::Passive { message }).await.unwrap();
    assert_eq!(ask(&runtime, SessionOp::Clear).await, work::CLEARED);
    // Twice is as good as once, and nothing opens before it is needed.
    assert_eq!(ask(&runtime, SessionOp::Clear).await, work::CLEARED);
    assert_eq!(opened_modes(&harness), ["resume fault-session"]);
    // The first one doesn't arrive: the next one starts empty all the same.
    harness.session.refuses.store(true, Ordering::SeqCst);
    assert_eq!(say(&runtime, 12).await, InputState::Failed);
    assert!(runtime.agent.ledger.starts_empty(9).unwrap());
    harness.session.refuses.store(false, Ordering::SeqCst);
    assert_eq!(say(&runtime, 13).await, InputState::Accepted);
    assert!(!runtime.agent.ledger.starts_empty(9).unwrap());
    assert_eq!(opened_modes(&harness), ["resume fault-session", "start"]);
    let received = harness.session.received.lock().unwrap();
    assert_eq!(context_of(received.last().unwrap()), "");
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// A message that waits for a session that is open elsewhere is not lost with
/// `/clear`: it goes to the new one, before what is written next.
#[tokio::test]
async fn a_message_that_waited_is_sent_after_a_clear() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
    harness.elsewhere.store(true, Ordering::SeqCst);
    runtime.ensure_work(9, None).await.unwrap();
    let (waits, mut command) = input(&runtime, 10);
    let Command::Input { input: waiting, .. } = &mut command else {
        unreachable!()
    };
    waiting.content.context = Some(inline_agent_bridge::TurnContext {
        instructions: "Work on the task.".into(),
        conversation: "Fix the sign-in page".into(),
    });
    runtime.works[&9].tx.send(command).await.unwrap();
    until(|| harness.opened.lock().unwrap().len() == 1).await;
    assert_eq!(ask(&runtime, SessionOp::Clear).await, work::CLEARED);
    let plans = ask(&runtime, SessionOp::Mode("plan".into())).await;
    assert!(plans.starts_with("Plan mode: "), "{plans}");
    assert!(runtime.agent.ledger.thread_plans(9).unwrap());
    harness.elsewhere.store(false, Ordering::SeqCst);
    assert_eq!(say(&runtime, 11).await, InputState::Accepted);
    assert_eq!(state(&runtime, &waits), Some(InputState::Accepted));
    assert_eq!(opened_modes(&harness), ["resume fault-session", "start"]);
    assert_eq!(
        received_ids(&harness),
        [waits, input_id(2, 9, 11, "direct")]
    );
    // What was said before the `/clear` stays behind, its instructions don't.
    assert_eq!(contexts(&harness), ["", ""]);
    let first = received(&harness)[0].content.context.clone();
    assert_eq!(first.unwrap().instructions, "Work on the task.");
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Inline keeps one session per thread and agent: the empty one goes on under
/// its name, also after a restart and when the `/clear` came before anything
/// ran here. What was said before it is never read to the agent again.
#[tokio::test]
async fn a_cleared_thread_goes_on_in_the_empty_session_after_a_restart() {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, false, true, backend.clone());
    let owner = Arc::new(OneSession::default());
    Arc::get_mut(&mut runtime.agent).unwrap().owner = owner.clone();
    connect(&runtime).await;
    for (message, text) in [(31, "Fix the sign-in page"), (40, "/clear"), (41, "Hello")] {
        backend.insert_message(dm_message(message, text));
    }
    let asked = input_id(2, 9, 40, "command");
    runtime.agent.ledger.begin(&asked, 9, 40, 1).unwrap();
    let answer = runtime.command(9, 1, Grants::OWNER, "clear", "", &[]).await;
    assert_eq!(answer, work::CLEARED);
    assert!(runtime.works.is_empty());
    assert!(runtime.fork_source(9).await.is_none());
    let mut modes = vec!["start"];
    for (message, opened) in [(41, None), (42, Some("resume fault-session"))] {
        runtime.ensure_work(9, None).await.unwrap();
        assert_eq!(say(&runtime, message).await, InputState::Accepted);
        modes.extend(opened);
        assert_eq!(opened_modes(&harness), modes);
        let work = runtime.works.remove(&9).unwrap();
        work.task.abort();
        let _ = work.task.await;
    }
    assert_eq!(contexts(&harness), ["", ""]);
    // The empty one is gone too: only what came after the `/clear` is read.
    harness.missing.lock().unwrap().push("fault-session".into());
    runtime.ensure_work(9, None).await.unwrap();
    assert_eq!(say(&runtime, 43).await, InputState::Accepted);
    let read = contexts(&harness).pop().unwrap();
    assert!(read.contains("Hello"), "{read}");
    assert!(!read.contains("Fix the sign-in page"), "{read}");
    let named = owner.named.lock().unwrap();
    assert!(named.iter().all(|it| it == "gone-session"), "{named:?}");
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// What the agent was told about the thread with each message.
fn contexts(harness: &FakeHarness) -> Vec<String> {
    let received = harness.session.received.lock().unwrap();
    received.iter().map(context_of).collect()
}

/// The owner's message in the DM.
fn direct(message_id: i64, text: &str) -> GroupMessage {
    GroupMessage {
        chat_id: 9,
        message_id,
        author: inline_agent_bridge::group::Author {
            user_id: 1,
            display_name: "Owner".into(),
            kind: inline_agent_bridge::group::AuthorKind::Human,
        },
        conversation: Conversation::Dm,
        via: Default::default(),
        text: text.into(),
        entities: Vec::new(),
        reply_to: None,
        sent_at: 1,
    }
}

/// `/fork` goes on in the mode of the thread it comes from; `/new` starts in
/// the default one.
#[tokio::test]
async fn a_fork_of_a_thread_in_plan_mode_starts_in_it() {
    for (text, planned, plans) in [
        ("/fork Carry on", true, true),
        ("/fork Carry on", false, false),
        ("/new Something else", true, false),
    ] {
        let backend = inline_client::InMemoryBackend::new();
        let (mut runtime, harness, mut cleanup) = session_fixture_on(false, false, true, backend);
        connect(&runtime).await;
        runtime.agent.ledger.save_thread_plans(9, planned).unwrap();
        let (fork, message) = (text.starts_with("/fork"), direct(901, text));
        let kind = match fork {
            true => NewThread::Fork,
            false => NewThread::Fresh,
        };
        runtime
            .new_thread(&message, None, Grants::OWNER, None, kind)
            .await
            .unwrap();
        until(|| harness.session.received.lock().unwrap().len() == 1).await;
        let opened = if fork { "fork fault-session" } else { "start" };
        assert_eq!(opened_modes(&harness), [opened]);
        let modes = harness.session.modes.lock().unwrap().clone();
        assert_eq!(modes == ["plan"], plans, "{text}: {modes:?}");
        let (chat, work) = runtime.works.drain().next().unwrap();
        cleanup.tasks.push(work.task);
        assert_ne!(chat, 9);
        assert_eq!(runtime.agent.ledger.thread_plans(chat).unwrap(), plans);
        assert_eq!(runtime.agent.ledger.thread_plans(9).unwrap(), planned);
    }
}

#[tokio::test]
async fn stop_ends_background_work_left_running_after_its_turn() {
    use inline_agent_bridge::harness::{ChildId, ChildKind, ChildRef};
    let (runtime, harness, mut cleanup) = fixture(false);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (first, command) = input(&runtime, 10);
    tx.send(command).await.unwrap();
    until(|| state(&runtime, &first) == Some(InputState::Accepted)).await;
    let stop = |tx: work::CommandSender| async move {
        let (reply, answer) = tokio::sync::oneshot::channel();
        tx.send(Command::Control {
            control: Control::Stop,
            actor: 1,
            reply,
        })
        .await
        .unwrap();
        answer.await.unwrap()
    };
    // The turn ended, a background shell and a sub-agent it started did not.
    *harness.session.children.lock().unwrap() = vec![
        ChildRef {
            id: ChildId::new("shell-1").unwrap(),
            kind: ChildKind::BackgroundTask,
        },
        ChildRef {
            id: ChildId::new("agent-1").unwrap(),
            kind: ChildKind::Subagent,
        },
    ];
    assert_eq!(stop(tx.clone()).await, None);
    // Claude has no turn to interrupt: each is stopped by itself.
    assert_eq!(
        *harness.session.stops.lock().unwrap(),
        ["shell-1", "agent-1"]
    );
    // Nothing is left: it says so.
    assert_eq!(
        stop(tx.clone()).await.as_deref(),
        Some("Nothing is running.")
    );
}

/// A voice message from the owner in the DM. `transcript` is the text the
/// server edits in; the audio URL is never fetched (not HTTPS).
fn voice_message(message_id: i64, duration_ms: u64, transcript: Option<&str>) -> MessageRecord {
    MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(message_id),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        reply_to_message_id: None,
        transaction: None,
        content: inline_client::MessageContent::Media {
            kind: inline_client::MediaKind::Voice,
            file_id: format!("voice-{message_id}"),
            url: Some(format!("http://127.0.0.1:9/voice-{message_id}.m4a")),
            mime_type: Some("audio/mp4".into()),
            file_name: Some("voice.m4a".into()),
            caption: transcript.map(str::to_owned),
            size_bytes: Some(2048),
            width: None,
            height: None,
            duration_ms: Some(duration_ms),
        },
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(false),
            edit_timestamp: transcript.map(|_| 2),
            ..Default::default()
        },
    }
}

fn received(harness: &FakeHarness) -> Vec<Input> {
    harness.session.received.lock().unwrap().clone()
}

fn sends(harness: &FakeHarness) -> usize {
    harness.session.sends.load(Ordering::SeqCst)
}

fn voice_holds(runtime: &Runtime) -> usize {
    runtime.agent.ledger.voice_holds().unwrap().len()
}

fn hold_states(runtime: &Runtime) -> Vec<(String, VoiceHoldState)> {
    runtime
        .agent
        .ledger
        .voice_holds()
        .unwrap()
        .into_iter()
        .map(|hold| (hold.input_id, hold.state))
        .collect()
}

/// The bridge stops: the runtime and its works end, the ledger stays.
fn stop_bridge(runtime: Runtime, cleanup: &mut Cleanup) {
    let mut runtime = runtime;
    for (_, work) in runtime.works.drain() {
        work.task.abort();
        cleanup.tasks.push(work.task);
    }
}

/// Past every voice deadline.
fn after_deadlines() -> i64 {
    super::voice::now_ms() + 100_000
}

#[tokio::test]
async fn a_voice_message_waits_for_its_transcript_and_goes_out_without_its_audio() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let id = input_id(2, 9, 300, "direct");
    runtime
        .on_message(&voice_message(300, 4_000, None))
        .await
        .unwrap();
    assert_eq!(state(&runtime, &id), Some(InputState::Pending));
    assert_eq!(voice_holds(&runtime), 1);
    // The sender sees the agent working while it waits, repeated until the
    // transcript comes.
    assert_eq!(runtime.voice_working_sent, [(9, true)]);
    runtime.voice_tick(super::voice::now_ms()).await;
    assert_eq!(runtime.voice_working_sent.len(), 1, "not yet due again");
    runtime.voice_working_due = Some(tokio::time::Instant::now());
    runtime.voice_tick(super::voice::now_ms()).await;
    assert_eq!(runtime.voice_working_sent, [(9, true), (9, true)]);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sends(&harness), 0, "held for the transcript");
    runtime
        .on_message(&voice_message(300, 4_000, Some("Ship the fix today.")))
        .await
        .unwrap();
    until(|| sends(&harness) == 1).await;
    let input = &received(&harness)[0];
    assert_eq!(input.id.as_str(), id);
    assert_eq!(
        input.content.text,
        "Voice message (0:04), transcribed by Inline:\n\nShip the fix today."
    );
    assert!(input.content.attachments.is_empty(), "no audio download");
    assert_eq!(voice_holds(&runtime), 0);
    // A replayed edit is the same message.
    runtime
        .on_message(&voice_message(300, 4_000, Some("Ship the fix today.")))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sends(&harness), 1);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn past_its_deadline_a_voice_message_goes_out_with_its_audio_and_a_late_transcript_follows() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let id = input_id(2, 9, 301, "direct");
    runtime
        .on_message(&voice_message(301, 42_000, None))
        .await
        .unwrap();
    // Not yet due: nothing goes out.
    runtime.voice_tick(super::voice::now_ms()).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sends(&harness), 0);
    runtime.voice_tick(after_deadlines()).await;
    until(|| sends(&harness) == 1).await;
    let input = &received(&harness)[0];
    assert_eq!(input.id.as_str(), id);
    assert!(
        input.content.text.starts_with(
            "Review the attached voice message (0:42). Inline hasn't transcribed it yet"
        ),
        "{}",
        input.content.text
    );
    assert_eq!(input.content.attachments.len(), 1);
    assert_eq!(
        input.content.attachments[0].kind,
        inline_agent_bridge::InputAttachmentKind::Audio
    );
    // The hold stays for a late transcript.
    assert_eq!(hold_states(&runtime), [(id.clone(), VoiceHoldState::Late)]);
    runtime
        .on_message(&voice_message(301, 42_000, Some("Late words.")))
        .await
        .unwrap();
    until(|| sends(&harness) == 2).await;
    let follow_up = &received(&harness)[1];
    assert_eq!(
        follow_up.id.as_str(),
        input_id(2, 9, 301, "voice-transcript")
    );
    assert_eq!(
        follow_up.content.text,
        "Transcript of the voice message you received earlier (message 301), transcribed by Inline:\n\nLate words."
    );
    assert!(follow_up.content.attachments.is_empty());
    assert_eq!(voice_holds(&runtime), 0);
    runtime
        .on_message(&voice_message(301, 42_000, Some("Late words.")))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sends(&harness), 2, "the follow-up goes out once");
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn a_held_voice_message_survives_a_restart_and_is_never_reported_lost() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let found = input_id(2, 9, 302, "direct");
    let waiting = input_id(2, 9, 303, "direct");
    for message_id in [302, 303] {
        runtime
            .on_message(&voice_message(message_id, 8_000, None))
            .await
            .unwrap();
    }
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    drop(runtime);
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    // Inline has the first transcript by now, not the second.
    restarted.voice_lookups.insert(
        (9, 302),
        proto::Message {
            id: 302,
            message: Some("Written while you were away.".into()),
            edit_date: Some(2),
            ..Default::default()
        },
    );
    restarted.voice_lookups.insert(
        (9, 303),
        proto::Message {
            id: 303,
            ..Default::default()
        },
    );
    restarted.recover().await;
    until(|| sends(&harness) == 1).await;
    let input = &received(&harness)[0];
    assert_eq!(input.id.as_str(), found);
    assert_eq!(
        input.content.text,
        "Voice message (0:08), transcribed by Inline:\n\nWritten while you were away."
    );
    // The other keeps waiting for its original deadline: not "restarted
    // before this ran".
    assert_eq!(state(&restarted, &waiting), Some(InputState::Pending));
    assert_eq!(voice_holds(&restarted), 1);
    restarted.voice_tick(after_deadlines()).await;
    until(|| sends(&harness) == 2).await;
    assert_eq!(received(&harness)[1].id.as_str(), waiting);
    assert_eq!(received(&harness)[1].content.attachments.len(), 1);
    cleanup.tasks.push(restarted.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn a_restart_past_the_deadline_sends_the_audio_without_asking_again() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime
        .on_message(&voice_message(304, 8_000, None))
        .await
        .unwrap();
    // The deadline passed while the bridge was down.
    {
        let mut hold = runtime.agent.ledger.voice_holds().unwrap().remove(0);
        runtime
            .agent
            .ledger
            .remove_voice_hold(&hold.input_id)
            .unwrap();
        hold.deadline_at_ms = 1;
        runtime.agent.ledger.hold_voice(&hold).unwrap();
    }
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    drop(runtime);
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.recover().await;
    until(|| sends(&harness) == 1).await;
    let input = &received(&harness)[0];
    assert_eq!(input.id.as_str(), input_id(2, 9, 304, "direct"));
    assert_eq!(input.content.attachments.len(), 1);
    assert_eq!(
        restarted.agent.ledger.voice_holds().unwrap()[0].state,
        VoiceHoldState::Late,
        "a late transcript still follows"
    );
    cleanup.tasks.push(restarted.works.remove(&9).unwrap().task);
}

/// The version that could still pause saved a voice message sent to a paused
/// thread as one that resumes it.
#[tokio::test]
async fn a_voice_message_saved_while_its_thread_was_paused_still_runs() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime
        .on_message(&voice_message(313, 8_000, None))
        .await
        .unwrap();
    {
        let ledger = &runtime.agent.ledger;
        let mut hold = ledger.voice_holds().unwrap().remove(0);
        let mut held: serde_json::Value = serde_json::from_str(&hold.held).unwrap();
        held["required"] = "resume".into();
        hold.held = held.to_string();
        ledger.remove_voice_hold(&hold.input_id).unwrap();
        ledger.hold_voice(&hold).unwrap();
    }
    stop_bridge(runtime, &mut cleanup);
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.recover().await;
    restarted.voice_tick(after_deadlines()).await;
    until(|| sends(&harness) == 1).await;
    assert_eq!(
        received(&harness)[0].id.as_str(),
        input_id(2, 9, 313, "direct")
    );
    stop_bridge(restarted, &mut cleanup);
}

#[tokio::test]
async fn voice_too_long_to_transcribe_goes_out_with_its_audio_at_once() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime
        .on_message(&voice_message(305, 601_000, None))
        .await
        .unwrap();
    until(|| sends(&harness) == 1).await;
    let input = &received(&harness)[0];
    assert_eq!(input.content.text, "Review the attached voice message.");
    assert_eq!(input.content.attachments.len(), 1);
    assert_eq!(voice_holds(&runtime), 0);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn voice_with_its_transcript_goes_out_at_once_without_its_audio() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime
        .on_message(&voice_message(306, 12_000, Some("Already transcribed.")))
        .await
        .unwrap();
    until(|| sends(&harness) == 1).await;
    let input = &received(&harness)[0];
    assert_eq!(
        input.content.text,
        "Voice message (0:12), transcribed by Inline:\n\nAlready transcribed."
    );
    assert!(input.content.attachments.is_empty());
    assert_eq!(voice_holds(&runtime), 0);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn stop_drops_a_held_voice_message() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let id = input_id(2, 9, 307, "direct");
    runtime
        .on_message(&voice_message(307, 4_000, None))
        .await
        .unwrap();
    assert_eq!(voice_holds(&runtime), 1);
    let stop = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(308),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        reply_to_message_id: None,
        transaction: None,
        content: inline_client::MessageContent::Text {
            text: "/stop".into(),
        },
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(false),
            entities: vec![inline_client::MessageEntityRecord {
                kind: "TYPE_BOT_COMMAND".into(),
                offset: 0,
                length: 5,
                user_id: None,
                agent_id: None,
                group_id: None,
                chat_id: None,
                value: None,
            }],
            ..Default::default()
        },
    };
    runtime.on_message(&stop).await.unwrap();
    assert_eq!(state(&runtime, &id), Some(InputState::Discarded));
    assert_eq!(voice_holds(&runtime), 0);
    assert_eq!(runtime.voice_working_sent.last(), Some(&(9, false)));
    // Neither the transcript nor the deadline brings it back.
    runtime
        .on_message(&voice_message(307, 4_000, Some("Never mind.")))
        .await
        .unwrap();
    runtime.voice_tick(after_deadlines()).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sends(&harness), 0);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

/// Also someone who Inline last said may stop, while it gives no answer.
#[tokio::test]
async fn the_apps_stop_drops_held_voice_only_for_someone_who_may_stop() {
    for may_stop in [1, 3] {
        let backend = inline_client::InMemoryBackend::new();
        let threads = threads(&backend, &[]);
        threads.lock().unwrap().guest = Some(Guest::Named);
        let (mut runtime, _harness, mut cleanup) = session_fixture_on(false, false, true, backend);
        runtime.agent.names.remember(1, "Owner".into()).await;
        assert!(runtime.access.may_stop(3).await);
        threads.lock().unwrap().guest_unread = true;
        runtime.access.invalidate().await;
        runtime
            .on_message(&voice_message(309, 4_000, None))
            .await
            .unwrap();
        until(|| runtime.works[&9].agent_session_id() == Some(1)).await;
        for (actor, held) in [(5, 1), (may_stop, 0)] {
            let stop = ClientEvent::AgentSessionControlRequested {
                interaction_id: InlineId::new(1),
                chat_id: InlineId::new(9),
                agent_session_id: InlineId::new(1),
                actor_user_id: InlineId::new(actor),
                op: proto::AgentSessionControl::Stop as i32,
            };
            tokio::time::timeout(Duration::from_secs(5), runtime.handle(&stop))
                .await
                .expect("handled")
                .unwrap();
            assert_eq!(voice_holds(&runtime), held, "{actor}");
        }
        assert_eq!(
            state(&runtime, &input_id(2, 9, 309, "direct")),
            Some(InputState::Discarded)
        );
        cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    }
}

#[tokio::test]
async fn a_transcript_saved_for_the_work_goes_once_after_a_restart_before_the_work_had_it() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let id = input_id(2, 9, 310, "direct");
    runtime
        .on_message(&voice_message(310, 4_000, None))
        .await
        .unwrap();
    runtime.voice_stops_before_handoff = true;
    runtime
        .on_message(&voice_message(310, 4_000, Some("Ship it.")))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sends(&harness), 0);
    assert_eq!(
        hold_states(&runtime),
        [(id.clone(), VoiceHoldState::Transcript)]
    );
    assert_eq!(state(&runtime, &id), Some(InputState::Pending));
    stop_bridge(runtime, &mut cleanup);
    // Inline is not asked again: the transcript was saved.
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.recover().await;
    until(|| sends(&harness) == 1).await;
    let input = &received(&harness)[0];
    assert_eq!(input.id.as_str(), id);
    assert_eq!(
        input.content.text,
        "Voice message (0:04), transcribed by Inline:\n\nShip it."
    );
    assert!(input.content.attachments.is_empty());
    assert_eq!(voice_holds(&restarted), 0);
    // Written once, it never goes again.
    stop_bridge(restarted, &mut cleanup);
    let mut again = super::faults::runtime(&mut cleanup, harness.clone());
    again.recover().await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(sends(&harness), 1);
    stop_bridge(again, &mut cleanup);
}

#[tokio::test]
async fn audio_saved_for_the_work_goes_once_after_a_restart_before_the_work_had_it() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let id = input_id(2, 9, 311, "direct");
    runtime
        .on_message(&voice_message(311, 8_000, None))
        .await
        .unwrap();
    runtime.voice_stops_before_handoff = true;
    runtime.voice_tick(after_deadlines()).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sends(&harness), 0);
    assert_eq!(hold_states(&runtime), [(id.clone(), VoiceHoldState::Audio)]);
    assert_eq!(state(&runtime, &id), Some(InputState::Pending));
    stop_bridge(runtime, &mut cleanup);
    // Inline still has no transcript: the audio goes again.
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.voice_lookups.insert(
        (9, 311),
        proto::Message {
            id: 311,
            ..Default::default()
        },
    );
    restarted.recover().await;
    // Its deadline passed (this test's clock only moves with the ticks).
    restarted.voice_tick(after_deadlines()).await;
    until(|| sends(&harness) == 1).await;
    let input = &received(&harness)[0];
    assert_eq!(input.id.as_str(), id);
    assert!(
        input
            .content
            .text
            .starts_with("Review the attached voice message (0:08)."),
        "{}",
        input.content.text
    );
    assert_eq!(input.content.attachments.len(), 1);
    assert_eq!(
        hold_states(&restarted),
        [(id.clone(), VoiceHoldState::Late)]
    );
    stop_bridge(restarted, &mut cleanup);
    let mut again = super::faults::runtime(&mut cleanup, harness.clone());
    again.voice_lookups.insert(
        (9, 311),
        proto::Message {
            id: 311,
            ..Default::default()
        },
    );
    again.recover().await;
    again.voice_tick(after_deadlines()).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(sends(&harness), 1);
    stop_bridge(again, &mut cleanup);
}

#[tokio::test]
async fn a_late_transcript_saved_for_the_work_goes_once_after_a_restart_before_the_work_had_it() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let follow_up = input_id(2, 9, 312, "voice-transcript");
    runtime
        .on_message(&voice_message(312, 8_000, None))
        .await
        .unwrap();
    runtime.voice_tick(after_deadlines()).await;
    until(|| sends(&harness) == 1).await;
    runtime.voice_stops_before_handoff = true;
    runtime
        .on_message(&voice_message(312, 8_000, Some("Late words.")))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sends(&harness), 1);
    assert_eq!(
        hold_states(&runtime),
        [(follow_up.clone(), VoiceHoldState::FollowUp)]
    );
    assert_eq!(state(&runtime, &follow_up), Some(InputState::Received));
    stop_bridge(runtime, &mut cleanup);
    let mut restarted = super::faults::runtime(&mut cleanup, harness.clone());
    restarted.recover().await;
    until(|| sends(&harness) == 2).await;
    let input = &received(&harness)[1];
    assert_eq!(input.id.as_str(), follow_up);
    assert_eq!(
        input.content.text,
        "Transcript of the voice message you received earlier (message 312), transcribed by Inline:\n\nLate words."
    );
    assert!(input.content.attachments.is_empty());
    assert_eq!(voice_holds(&restarted), 0);
    // A replayed edit and another restart bring nothing more.
    restarted
        .on_message(&voice_message(312, 8_000, Some("Late words.")))
        .await
        .unwrap();
    stop_bridge(restarted, &mut cleanup);
    let mut again = super::faults::runtime(&mut cleanup, harness.clone());
    again.recover().await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(sends(&harness), 2);
    stop_bridge(again, &mut cleanup);
}

/// How Inline answers the bot's `sendMessage` while its outbox retries.
#[derive(Clone, Copy, Debug)]
enum SendScript {
    /// Fails at once (offline, a refused socket).
    Fails,
    /// Rate limited, retry after this many seconds.
    RateLimited(u64),
    /// No answer until the SDK's RPC timeout (a half-open link).
    Hangs(Duration),
}

/// A turn runs, its approval card cannot be posted, and the person
/// taps Stop. Returns how long the Stop waited for its answer, and when the
/// card was tried over the next 40 s (virtual time, from the first try).
async fn stop_wait_while_a_card_is_retried(script: SendScript) -> (Duration, Vec<Duration>) {
    use inline_client::{BackendError, ClientErrorCategory};
    let backend = inline_client::InMemoryBackend::new();
    let sends = Arc::new(Mutex::new(Vec::<tokio::time::Instant>::new()));
    let counted = sends.clone();
    backend.handle_rpc(move |_, input| {
        // Only the card's posts; progress messages fail at once.
        let is_send = matches!(
            &input,
            proto::rpc_call::Input::SendMessage(send)
                if send.message.as_deref().is_some_and(|text| text.contains("Run the migration?"))
        );
        if is_send {
            counted.lock().unwrap().push(tokio::time::Instant::now());
        }
        Box::pin(async move {
            match (is_send, script) {
                (true, SendScript::RateLimited(seconds)) => Err(BackendError::new(
                    ClientErrorCategory::RateLimited,
                    "rate limited",
                )
                .with_retry_after_seconds(seconds)),
                (true, SendScript::Hangs(after)) => {
                    tokio::time::sleep(after).await;
                    Err(BackendError::new(
                        ClientErrorCategory::Timeout,
                        "rpc timed out",
                    ))
                }
                _ => Err(BackendError::new(ClientErrorCategory::Network, "offline")),
            }
        })
    });
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (_, command) = input(&runtime, 900);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    let turn = harness.session.live.lock().unwrap().clone();
    harness.session.hub.emit(Event::Interaction(
        inline_agent_bridge::harness::Interaction {
            id: inline_agent_bridge::harness::InteractionId::new("lab-approval").unwrap(),
            turn,
            item: None,
            parent: None,
            kind: inline_agent_bridge::harness::InteractionKind::Approval {
                subject: inline_agent_bridge::harness::ApprovalSubject::Other {
                    title: "Run the migration?".to_owned(),
                    detail: None,
                },
                decisions: Vec::new(),
            },
            native: serde_json::Value::Null,
        },
    ));
    tokio::time::timeout(Duration::from_secs(600), async {
        while sends.lock().unwrap().is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the card is posted");
    let started = tokio::time::Instant::now();
    let (reply, answer) = oneshot::channel();
    tx.send(Command::Control {
        control: Control::Stop,
        actor: 1,
        reply,
    })
    .await
    .unwrap();
    let _ = answer.await;
    let waited = started.elapsed();
    assert_eq!(
        harness.session.stops.lock().unwrap().as_slice(),
        ["interrupt"],
        "the stop reached the turn"
    );
    tokio::time::sleep(Duration::from_secs(40)).await;
    let sends = sends.lock().unwrap();
    let tries = sends.iter().map(|at| *at - sends[0]).collect();
    (waited, tries)
}

#[tokio::test(start_paused = true)]
async fn stop_is_answered_while_the_outbox_retries() {
    for (script, bound) in [
        (SendScript::Fails, Duration::ZERO),
        (SendScript::RateLimited(7), Duration::ZERO),
        (SendScript::RateLimited(30), Duration::ZERO),
        // One attempt in flight, cut at the publish timeout.
        (
            SendScript::Hangs(Duration::from_secs(60)),
            Duration::from_secs(20),
        ),
    ] {
        let (waited, tries) = stop_wait_while_a_card_is_retried(script).await;
        eprintln!("outbox {script:?}: stop answered after {waited:?}; card tried at {tries:?}");
        assert!(waited <= bound, "{script:?}: stop waited {waited:?}");
        assert!(tries.len() >= 2, "{script:?}: the card is still retried");
    }
}

/// A file server that takes the connection and says nothing until released,
/// so a download from it waits.
async fn stalled_file_server(cleanup: &mut Cleanup) -> (std::net::SocketAddr, oneshot::Sender<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let (release, released) = oneshot::channel::<()>();
    cleanup.tasks.push(tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let _ = released.await;
        drop(socket);
    }));
    (address, release)
}

fn spawn_dm_work(runtime: &mut Runtime) {
    let handle = work::spawn(
        runtime.agent.clone(),
        9,
        Known {
            agent_session_id: Some(1),
            native: Some(ProviderSessionId::new("fault-session").unwrap()),
            from_v1: false,
            fork_from: None,
            fork_at: None,
        },
        OutputMode::Detailed,
        SettingsChange::default(),
    );
    runtime.works.insert(9, handle);
}

/// Hands the DM's work input for `message`, with a file from `address` when
/// one is given; returns its input ID.
async fn hand_over_input(
    runtime: &mut Runtime,
    message: i64,
    file_from: Option<std::net::SocketAddr>,
) -> String {
    let (id, command) = input(runtime, message);
    let Command::Input {
        mut input,
        pending,
        message_id,
        ..
    } = command
    else {
        unreachable!()
    };
    if let Some(address) = file_from {
        input.content.attachments = vec![inline_agent_bridge::InputAttachment {
            kind: inline_agent_bridge::InputAttachmentKind::File,
            uri: format!("https://{address}/report.pdf"),
            local_uri: None,
            mime_type: Some("application/pdf".into()),
            file_name: Some("report.pdf".into()),
            size_bytes: Some(400_000_000),
            width: None,
            height: None,
            duration_ms: None,
        }];
    }
    runtime
        .hand_over(9, *input, pending, message_id, false, None)
        .await
        .unwrap();
    id
}

/// A file that takes long to download never holds up the run loop (other
/// chats, /stop), and later input in its chat still reaches the agent after
/// it, in order.
#[tokio::test]
async fn a_slow_download_waits_off_the_loop_and_keeps_its_chat_in_order() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    spawn_dm_work(&mut runtime);
    let (address, release) = stalled_file_server(&mut cleanup).await;
    let started = Instant::now();
    let file_id = hand_over_input(&mut runtime, 10, Some(address)).await;
    let text_id = hand_over_input(&mut runtime, 11, None).await;
    assert!(started.elapsed() < Duration::from_secs(1));
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    assert!(runtime.downloads[&9].busy());
    // The download fails; the file still goes, as its Inline link, then the text.
    release.send(()).unwrap();
    until(|| harness.session.sends.load(Ordering::SeqCst) == 2).await;
    let received = harness.session.received.lock().unwrap().clone();
    assert_eq!(received[0].id.as_str(), file_id);
    assert!(received[0].content.attachments[0].local_uri.is_none());
    assert_eq!(received[1].id.as_str(), text_id);
    assert!(!runtime.downloads[&9].busy());
}

/// /stop drops a file still downloading and what waits behind it; neither
/// starts a turn later.
#[tokio::test]
async fn stop_drops_input_still_downloading() {
    let (mut runtime, harness, mut cleanup) = fixture(false);
    runtime.agent.names.remember(1, "Owner".into()).await;
    spawn_dm_work(&mut runtime);
    let (address, release) = stalled_file_server(&mut cleanup).await;
    let file_id = hand_over_input(&mut runtime, 20, Some(address)).await;
    let text_id = hand_over_input(&mut runtime, 21, None).await;
    let stop = MessageRecord {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(22),
        sender_id: InlineId::new(1),
        timestamp: 1,
        is_outgoing: false,
        reply_to_message_id: None,
        transaction: None,
        content: inline_client::MessageContent::Text {
            text: "/stop".into(),
        },
        metadata: inline_client::MessageMetadata {
            sender_is_bot: Some(false),
            entities: vec![inline_client::MessageEntityRecord {
                kind: "TYPE_BOT_COMMAND".into(),
                offset: 0,
                length: 5,
                user_id: None,
                agent_id: None,
                group_id: None,
                chat_id: None,
                value: None,
            }],
            ..Default::default()
        },
    };
    runtime.on_message(&stop).await.unwrap();
    assert_eq!(state(&runtime, &file_id), Some(InputState::Discarded));
    assert_eq!(state(&runtime, &text_id), Some(InputState::Discarded));
    assert!(!runtime.downloads.contains_key(&9));
    let _ = release.send(());
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(harness.session.sends.load(Ordering::SeqCst), 0);
    // Later input goes straight to the work again.
    hand_over_input(&mut runtime, 23, None).await;
    until(|| harness.session.sends.load(Ordering::SeqCst) == 1).await;
}

/// Inline's record of which thread has an opened session, over an owner
/// connection that drops.
#[derive(Default)]
struct OpeningOwner {
    /// Connects left to fail.
    failing: AtomicUsize,
    /// A failing connect reaches Inline; only its answer is lost.
    answer_lost: bool,
    /// Another thread gets the session first.
    taken: bool,
    /// The thread Inline has the session in.
    thread: Mutex<Option<i64>>,
}

impl OwnerCalls for OpeningOwner {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        use proto::ConnectAgentSessionState as State;
        let in_thread = |chat_id, state: State| proto::ConnectAgentSessionResult {
            agent_session: Some(proto::AgentSession {
                id: 7,
                peer_id: Some(blocks::chat_peer(chat_id)),
                ..Default::default()
            }),
            state: state as i32,
        };
        let mut thread = self.thread.lock().unwrap();
        let result = match input.peer_id.and_then(|peer| peer.r#type) {
            // Only asks which thread has it.
            None => Ok(match *thread {
                Some(chat_id) => in_thread(chat_id, State::AlreadyConnected),
                None => proto::ConnectAgentSessionResult::default(),
            }),
            Some(proto::input_peer::Type::Chat(chat)) => {
                let fails = self
                    .failing
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
                        left.checked_sub(1)
                    })
                    .is_ok();
                if self.taken {
                    Ok(in_thread(77, State::ConnectedElsewhere))
                } else {
                    if !fails || self.answer_lost {
                        *thread = Some(chat.chat_id);
                    }
                    match fails {
                        true => Err("connection closed".to_owned()),
                        false => Ok(in_thread(chat.chat_id, State::Created)),
                    }
                }
            }
            Some(other) => panic!("a session opens in a thread, not {other:?}"),
        };
        Box::pin(async move { result })
    }

    fn lookup(
        &self,
        input: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        let here = self
            .thread
            .lock()
            .unwrap()
            .is_some_and(|chat_id| input.peer_id == Some(api::chat_peer(chat_id)));
        Box::pin(async move {
            Ok(proto::GetAgentSessionResult {
                connection: here.then(|| proto::AgentSessionConnection {
                    agent_session: Some(proto::AgentSession {
                        id: 7,
                        ..Default::default()
                    }),
                    session_ref: "fault-session".to_owned(),
                    ..Default::default()
                }),
            })
        })
    }
}

/// A runtime on this ledger and backend, signed in.
async fn opening_runtime(
    cleanup: &mut Cleanup,
    harness: Arc<FakeHarness>,
    backend: inline_client::InMemoryBackend,
    owner: Arc<OpeningOwner>,
) -> Runtime {
    let mut runtime = runtime_on(cleanup, harness, backend);
    Arc::get_mut(&mut runtime.agent).unwrap().owner = owner;
    let bot = runtime.agent.bot.clone();
    let events = bot.take_lossless_events().unwrap();
    cleanup.tasks.push(tokio::spawn(async move {
        let _events = events;
        std::future::pending::<()>().await;
    }));
    bot.connect(inline_client::ConnectRequest::new(
        inline_client::AuthCredential::AccessToken {
            token: inline_client::AuthToken::try_new("lab").unwrap(),
        },
    ))
    .await
    .unwrap();
    runtime
}

/// A session with a question and its answer, ready to open: (runtime,
/// harness, backend, owner, what the bot posted, cleanup).
async fn opening_fixture(
    owner: OpeningOwner,
) -> (
    Runtime,
    Arc<FakeHarness>,
    inline_client::InMemoryBackend,
    Arc<OpeningOwner>,
    Arc<Mutex<Posted>>,
    Cleanup,
) {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (_, harness, mut cleanup) = session_fixture_on(false, false, true, backend.clone());
    // Passes remember what they sent per chat for the whole process, and
    // every test's first thread has the same ID.
    let turn = uuid::Uuid::new_v4();
    let entry = |role, name: &str, text: &str| HistoryEntry {
        role,
        item_ref: format!("{turn}:{name}"),
        text: text.to_owned(),
        at: Some(1_700_000_000),
    };
    *harness.history.lock().unwrap() = Some(vec![HistoryTurn {
        id: turn.to_string(),
        entries: vec![
            entry(HistoryRole::User, "ask", "why does login fail?"),
            entry(HistoryRole::Assistant, "answer", "The token expired."),
        ],
        complete: true,
        ..Default::default()
    }]);
    let owner = Arc::new(owner);
    let runtime = opening_runtime(
        &mut cleanup,
        harness.clone(),
        backend.clone(),
        owner.clone(),
    )
    .await;
    (runtime, harness, backend, owner, posted, cleanup)
}

fn saved_session() -> SessionSummary {
    SessionSummary {
        key: SessionKey {
            provider: ProviderId::new("claude").unwrap(),
            session: ProviderSessionId::new("fault-session").unwrap(),
        },
        title: Some("Fix the login".into()),
        preview: None,
        folder: None,
        updated_at: None,
        held_by: None,
        archived: false,
    }
}

/// What was asked outlives the connection: the thread stays, and its
/// conversation comes in, once, when Inline answers again.
#[tokio::test]
async fn a_session_opened_as_the_connection_drops_still_comes_in() {
    for answer_lost in [false, true] {
        let (mut runtime, _harness, _backend, owner, posted, _cleanup) =
            opening_fixture(OpeningOwner {
                failing: AtomicUsize::new(1),
                answer_lost,
                ..Default::default()
            })
            .await;
        runtime
            .open_native("fault-session", Some(saved_session()), 40)
            .await
            .unwrap();
        until(|| posted.lock().unwrap().containing("still coming in") == 1).await;
        let kept = runtime
            .agent
            .ledger
            .import_by_session("fault-session")
            .unwrap()
            .expect("what was asked is kept");
        assert!(!kept.ready);
        assert!(posted.lock().unwrap().history.is_empty());
        // Asking again leads to the same thread.
        let again = runtime
            .open_native("fault-session", Some(saved_session()), 41)
            .await
            .unwrap_err();
        assert!(
            again.contains(&format!("chat?id={}) already has", kept.chat_id)),
            "{again}"
        );

        runtime.catch_up_idle_imports();
        until(|| {
            let import = runtime.agent.ledger.import_of(kept.chat_id).unwrap();
            import.is_some_and(|import| import.ready)
        })
        .await;
        assert_eq!(*owner.thread.lock().unwrap(), Some(kept.chat_id));
        // Its files and controls find the thread by this.
        until(|| runtime.works[&kept.chat_id].agent_session_id() == Some(7)).await;
        let posted = posted.lock().unwrap();
        let came_in = |text: &str| {
            let rows = posted.history.iter();
            rows.filter(|row| row.contains(text)).count()
        };
        assert_eq!(came_in("why does login fail?"), 1, "{:?}", posted.history);
        assert_eq!(came_in("The token expired."), 1, "{:?}", posted.history);
    }
}

/// A bridge that stopped before Inline recorded the session goes on in that
/// session, not in a new one, and its conversation still comes in.
#[tokio::test]
async fn a_restart_before_an_opened_session_is_recorded_keeps_its_session() {
    let (mut runtime, harness, backend, owner, posted, mut cleanup) =
        opening_fixture(OpeningOwner {
            failing: AtomicUsize::new(usize::MAX),
            ..Default::default()
        })
        .await;
    runtime
        .open_native("fault-session", Some(saved_session()), 40)
        .await
        .unwrap();
    until(|| posted.lock().unwrap().containing("still coming in") == 1).await;
    let import = runtime
        .agent
        .ledger
        .import_by_session("fault-session")
        .unwrap()
        .unwrap();
    let chat_id = import.chat_id;
    let task = runtime.works.remove(&chat_id).unwrap().task;
    task.abort();
    let _ = task.await;
    drop(runtime);

    owner.failing.store(0, Ordering::SeqCst);
    let mut restarted =
        opening_runtime(&mut cleanup, harness.clone(), backend, owner.clone()).await;
    restarted.own_threads.insert(chat_id, true);
    restarted.ensure_work(chat_id, None).await.unwrap();
    let (id, command) = input(&restarted, 93);
    restarted.works[&chat_id].tx.send(command).await.unwrap();
    until(|| state(&restarted, &id) == Some(InputState::Accepted)).await;
    assert_eq!(opened_modes(&harness), ["resume fault-session"]);
    assert_eq!(*owner.thread.lock().unwrap(), Some(chat_id));
    assert_eq!(restarted.works[&chat_id].agent_session_id(), Some(7));
    let import = restarted.agent.ledger.import_of(chat_id).unwrap().unwrap();
    assert!(import.ready, "its conversation came in first");
    cleanup
        .tasks
        .push(restarted.works.remove(&chat_id).unwrap().task);
}

/// Opening a session whose folder is gone brings its conversation in and
/// says that the thread will ask.
#[tokio::test]
async fn an_opened_session_whose_folder_is_gone_says_so() {
    let (mut runtime, _harness, _backend, _owner, posted, cleanup) =
        opening_fixture(OpeningOwner::default()).await;
    let gone = cleanup.dir.join("gone");
    let session = SessionSummary {
        folder: Some(gone.clone()),
        ..saved_session()
    };
    runtime
        .open_native("fault-session", Some(session), 40)
        .await
        .unwrap();
    until(|| posted.lock().unwrap().containing("Its folder is gone") == 1).await;
    let import = runtime.agent.ledger.import_by_session("fault-session");
    let import = import.unwrap().unwrap();
    assert!(import.ready);
    assert_eq!(runtime.thread_folder(import.chat_id), gone);
}

#[tokio::test]
async fn a_session_another_thread_got_first_is_not_kept() {
    let (mut runtime, _harness, _backend, _owner, posted, _cleanup) =
        opening_fixture(OpeningOwner {
            taken: true,
            ..Default::default()
        })
        .await;
    runtime
        .open_native("fault-session", Some(saved_session()), 40)
        .await
        .unwrap();
    until(|| posted.lock().unwrap().containing("Couldn't open") == 1).await;
    let import = runtime.agent.ledger.import_by_session("fault-session");
    assert!(import.unwrap().is_none());
}

/// A pasted session that could neither open nor say so is not silently
/// dropped: the next start tells its sender.
#[tokio::test]
async fn a_pasted_session_nobody_was_told_about_is_told_on_the_next_start() {
    // Not signed in: no thread can be made and no reply sent.
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, false, true, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.loop_roots.insert(9, 9);
    let pasted = "claude --resume 0b6f6f0e-6d3c-4c57-9d0f-1f6a1f0c2b11";
    let ClientEvent::MessageStored { message } = typed(9, 41, pasted) else {
        unreachable!()
    };
    runtime.on_message(&message).await.unwrap();
    until(|| runtime.agent.ledger.unresolved().unwrap().len() == 1).await;
    let posted = record_posts(&backend);
    runtime.recover().await;
    assert_eq!(posted.lock().unwrap().containing("before this ran"), 1);
    assert!(runtime.agent.ledger.unresolved().unwrap().is_empty());
}

/// Every call to Inline takes [`CALL`] and the agent's own start [`OPENS`].
const CALL: Duration = Duration::from_millis(200);
const OPENS: Duration = Duration::from_millis(1_500);

/// What a person waits for after the first message of a thread, in calls.
#[derive(Debug, Default)]
struct FirstMessage {
    working: Option<Duration>,
    status: Option<Duration>,
    read: Option<Duration>,
    calls: Vec<String>,
}

/// An owner connection as far away as the bot's.
struct FarOwner(Arc<Mutex<FirstMessage>>);

impl OwnerCalls for FarOwner {
    fn connect(
        &self,
        input: proto::ConnectAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::ConnectAgentSessionResult, String>> {
        self.0.lock().unwrap().calls.push("connect".into());
        Box::pin(async move {
            tokio::time::sleep(CALL).await;
            Owner.connect(input).await
        })
    }

    fn lookup(
        &self,
        _: proto::GetAgentSessionInput,
    ) -> futures_util::future::BoxFuture<'_, Result<proto::GetAgentSessionResult, LookupError>>
    {
        self.0.lock().unwrap().calls.push("lookup".into());
        Box::pin(async {
            tokio::time::sleep(CALL).await;
            Ok(proto::GetAgentSessionResult { connection: None })
        })
    }
}

/// Runs the first message of the agent's own thread 21, a reply thread of
/// message 5 in chat 20, and times what its sender sees.
///
/// `mentioned`: the owner @'d the agent a few seconds before, which brings it
/// into the chat only with the message.
async fn first_message(mentioned: bool) -> FirstMessage {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    let seen = Arc::new(Mutex::new(FirstMessage::default()));
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(FarOwner(seen.clone()));
    runtime.agent.names.remember(1, "Owner".into()).await;
    runtime.loop_roots.insert(21, 21);
    *harness.opens_in.lock().unwrap() = OPENS;
    let began: Arc<Mutex<Option<tokio::time::Instant>>> = Arc::default();
    let (told, since) = (seen.clone(), began.clone());
    backend.handle_rpc(move |_, input| {
        let (told, since) = (told.clone(), since.clone());
        Box::pin(async move {
            let waited = || since.lock().unwrap().map(|began| began.elapsed());
            let name = match &input {
                proto::rpc_call::Input::GetChat(_) => "chat",
                proto::rpc_call::Input::GetMessages(_) => "messages",
                proto::rpc_call::Input::SendMessage(_) => "send",
                proto::rpc_call::Input::SendComposeAction(_) => "working",
                _ => "other",
            };
            if waited().is_some() {
                told.lock().unwrap().calls.push(name.into());
            }
            tokio::time::sleep(CALL).await;
            let mut told = told.lock().unwrap();
            match input {
                proto::rpc_call::Input::GetChat(_) if mentioned && waited().is_none() => {
                    Err(not_in_chat())
                }
                proto::rpc_call::Input::GetChat(_) => {
                    Ok(proto::rpc_result::Result::GetChat(proto::GetChatResult {
                        chat: Some(proto::Chat {
                            id: 21,
                            created_by: Some(2),
                            parent_chat_id: Some(20),
                            parent_message_id: Some(5),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }))
                }
                proto::rpc_call::Input::SendComposeAction(_) => {
                    told.working = told.working.or(waited());
                    Ok(proto::rpc_result::Result::SendComposeAction(
                        Default::default(),
                    ))
                }
                proto::rpc_call::Input::SendMessage(send) => {
                    told.status = told.status.or(waited());
                    Ok(proto::rpc_result::Result::SendMessage(
                        proto::SendMessageResult {
                            updates: vec![proto::Update {
                                update: Some(proto::update::Update::UpdateMessageId(
                                    proto::UpdateMessageId {
                                        message_id: 5_000,
                                        random_id: send.random_id.unwrap_or_default(),
                                    },
                                )),
                                ..Default::default()
                            }],
                            ..Default::default()
                        },
                    ))
                }
                _ => Err(inline_client::BackendError::new(
                    inline_client::ClientErrorCategory::Unsupported,
                    "not in this lab",
                )),
            }
        })
    });
    let _stop = run_loop(runtime, &mut cleanup).await;
    if mentioned {
        backend.push_event_batch(vec![settings_asked(21)]);
    }
    tokio::time::sleep(Duration::from_secs(5)).await;
    let sent = tokio::time::Instant::now();
    *began.lock().unwrap() = Some(sent);
    seen.lock().unwrap().calls.clear();
    backend.push_event_batch(vec![typed(21, 601, "hi")]);
    while texts(&harness).is_empty() {
        assert!(sent.elapsed() < Duration::from_secs(60), "{seen:?}");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let mut seen = std::mem::take(&mut *seen.lock().unwrap());
    seen.read = Some(sent.elapsed());
    assert_eq!(harness.opened.lock().unwrap().len(), 1, "one session");
    seen
}

/// What Inline says about a chat this agent isn't in.
fn not_in_chat() -> inline_client::BackendError {
    inline_client::BackendError::new(
        inline_client::ClientErrorCategory::InvalidInput,
        "Peer ID is invalid",
    )
}

/// The owner's app asks for the agent's settings in a chat.
fn settings_asked(chat_id: i64) -> ClientEvent {
    ClientEvent::BotInteraction(inline_client::BotInteractionEvent::ChatSettingsRequested {
        request_id: 1,
        chat_id: InlineId::new(chat_id),
        actor_user_id: InlineId::new(1),
        version: crate::bridge::v2::settings::SETTINGS_VERSION,
        draft: None,
    })
}

/// The first message of a thread reaches the agent as soon as it can: nothing
/// is asked twice, and what people see of the start is sent beside it.
#[tokio::test(start_paused = true)]
async fn a_first_message_waits_for_nothing_it_does_not_need() {
    let seen = first_message(false).await;
    eprintln!("first message: {seen:?}");
    let asked = |name: &str| seen.calls.iter().filter(|call| *call == name).count();
    assert_eq!((asked("chat"), asked("lookup")), (1, 1), "{seen:?}");
    // The chat, then the sign itself.
    assert!(seen.working.unwrap() < CALL * 3, "{seen:?}");
    // The chat, its session, the message it hangs off; the agent; its
    // session in Inline.
    assert!(seen.read.unwrap() < CALL * 5 + OPENS, "{seen:?}");
}

/// The app asks a mentioned agent for its settings before the message brings
/// it in. That starts the agent, so the message doesn't wait for it.
#[tokio::test(start_paused = true)]
async fn a_settings_request_from_outside_starts_the_agent_before_the_message() {
    let seen = first_message(true).await;
    eprintln!("first message, mentioned: {seen:?}");
    // Five calls to Inline, and none of the start.
    assert!(seen.read.unwrap() < CALL * 6, "{seen:?}");
}

/// The session that waits is for the next one that opens just like it, for
/// ten minutes, as long as it lives.
#[tokio::test(start_paused = true)]
async fn a_waiting_session_is_taken_only_for_what_it_was_opened_for() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    let agent = runtime.agent.clone();
    let opened = || harness.opened.lock().unwrap().len();
    let spec = |folder: &str| {
        let folder = PathBuf::from(folder);
        let settings = SettingsChange::default();
        agent.open_spec(21, OpenMode::Start, folder, settings, OutputMode::Detailed)
    };
    let prepare = |folder: &str| {
        agent.spare.prepare(agent.harness.clone(), spec(folder));
    };
    // The same thread opened twice starts one.
    prepare("/a");
    prepare("/a");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(opened(), 1);
    assert!(agent.spare.take(&spec("/b")).await.is_none());
    assert!(agent.spare.take(&spec("/a")).await.is_some());
    assert!(agent.spare.take(&spec("/a")).await.is_none(), "taken once");
    // One for another folder takes its place.
    prepare("/a");
    prepare("/b");
    assert!(agent.spare.take(&spec("/a")).await.is_none());
    assert!(agent.spare.take(&spec("/b")).await.is_some());
    // It is closed after ten minutes, and the timers of those before it
    // don't close it sooner.
    tokio::time::sleep(Duration::from_secs(9 * 60)).await;
    prepare("/a");
    tokio::time::sleep(Duration::from_secs(9 * 60)).await;
    assert!(agent.spare.take(&spec("/a")).await.is_some());
    prepare("/a");
    tokio::time::sleep(Duration::from_secs(11 * 60)).await;
    assert!(agent.spare.take(&spec("/a")).await.is_none());
    // One that would have to open again first, as after a new sign-in, is
    // closed instead.
    prepare("/a");
    *harness.session.last_words.lock().unwrap() = Some("closed".into());
    harness.session.reopen_first.store(true, Ordering::SeqCst);
    assert!(agent.spare.take(&spec("/a")).await.is_none());
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(harness.session.last_words.lock().unwrap().is_none());
    harness.session.reopen_first.store(false, Ordering::SeqCst);
    // Nobody gets one whose process is gone.
    prepare("/a");
    harness.session.ended.store(true, Ordering::SeqCst);
    assert!(agent.spare.take(&spec("/a")).await.is_none());
}

/// Picks made one after the other leave one start running, the last. A
/// message that waited for a start that fails gets that failure, without a
/// second wait.
#[tokio::test(start_paused = true)]
async fn a_start_nobody_waits_for_ends_and_a_failed_one_is_told_once() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    let agent = runtime.agent.clone();
    *harness.opens_in.lock().unwrap() = Duration::from_secs(5);
    let spec = |folder: &str| {
        let folder = PathBuf::from(folder);
        let settings = SettingsChange::default();
        agent.open_spec(21, OpenMode::Start, folder, settings, OutputMode::Detailed)
    };
    for folder in ["/a", "/b", "/c"] {
        agent.spare.prepare(agent.harness.clone(), spec(folder));
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    assert!(agent.spare.take(&spec("/c")).await.unwrap().is_ok());
    assert_eq!(harness.opened.lock().unwrap().len(), 3);
    assert_eq!(harness.opens_done.load(Ordering::SeqCst), 1);
    harness.elsewhere.store(true, Ordering::SeqCst);
    agent.spare.prepare(agent.harness.clone(), spec("/a"));
    assert!(agent.spare.take(&spec("/a")).await.unwrap().is_err());
    agent.spare.prepare(agent.harness.clone(), spec("/a"));
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert!(agent.spare.take(&spec("/a")).await.is_none());
}

/// A start that can't be broken off is waited for and closed.
#[tokio::test(start_paused = true)]
async fn a_replaced_start_that_goes_on_is_closed_once_it_is_open() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    let agent = runtime.agent.clone();
    harness.starts_go_on.store(true, Ordering::SeqCst);
    *harness.opens_in.lock().unwrap() = Duration::from_secs(5);
    *harness.session.last_words.lock().unwrap() = Some("closed".into());
    let spec = |folder: &str| {
        let folder = PathBuf::from(folder);
        let settings = SettingsChange::default();
        agent.open_spec(21, OpenMode::Start, folder, settings, OutputMode::Detailed)
    };
    let is_open = || harness.session.last_words.lock().unwrap().is_some();
    agent.spare.prepare(agent.harness.clone(), spec("/a"));
    tokio::time::sleep(Duration::from_secs(1)).await;
    agent.spare.prepare(agent.harness.clone(), spec("/b"));
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(is_open(), "closed before it was open");
    tokio::time::sleep(Duration::from_secs(6)).await;
    assert_eq!(harness.opens_done.load(Ordering::SeqCst), 2);
    assert!(!is_open(), "the replaced one stays open");
    assert!(agent.spare.take(&spec("/b")).await.unwrap().is_ok());
}

/// Codex takes a model and a level only together. Where one is picked, the
/// session that waits is opened with both, as the message asks for it.
#[tokio::test]
async fn a_level_alone_starts_ahead_what_the_message_takes() {
    for together in [false, true] {
        let (mut runtime, harness, mut cleanup) = session_fixture(false, false, true);
        *harness.models.lock().unwrap() = two_models();
        harness.together.store(together, Ordering::SeqCst);
        // Chat 9 is a thread of the agent's here, without a session yet.
        runtime.config.dm_chat_id = 8;
        let owner = Arc::new(FarOwner(Arc::default()));
        Arc::get_mut(&mut runtime.agent).unwrap().owner = owner;
        runtime.own_threads.insert(9, true);
        runtime.known_sessions.insert(9, false);
        runtime.bound_settings(9, None, None).await;
        runtime.bound_settings(9, None, Some("high".into())).await;
        // Nothing starts before the agent listed what it has.
        runtime.start_ahead(9, None).await;
        runtime.catalog().await;
        assert!(harness.opened.lock().unwrap().is_empty());
        runtime.start_ahead(9, None).await;
        runtime.ensure_work(9, None).await.unwrap();
        assert_eq!(say(&runtime, 100).await, InputState::Accepted);
        let opened = harness.opened.lock().unwrap().clone();
        assert_eq!(opened.len(), 1, "the message opened another: {opened:?}");
        assert_eq!(
            opened[0].settings.model.as_deref(),
            together.then_some("sol")
        );
        assert_eq!(runtime.agent.spare.taken.load(Ordering::SeqCst), 1);
        cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    }
}

/// A new thread is made only when its first message is sent. The agent starts
/// for it before that, in the folder and on the model the message will ask
/// for. With No project it can't: that folder is named after the thread.
#[tokio::test]
async fn an_agent_starts_ahead_for_a_thread_not_made_yet() {
    for together in [false, true] {
        let (mut runtime, harness, mut cleanup, own, other) =
            folder_fixture(Arc::new(NoSessionYet));
        *harness.models.lock().unwrap() = two_models();
        harness.together.store(together, Ordering::SeqCst);
        // The new-thread box asks in the DM, 8. The message makes thread 9.
        runtime.config.dm_chat_id = 8;
        Arc::get_mut(&mut runtime.agent).unwrap().dm_chat_id = 8;
        runtime.catalog().await;
        let other_id = crate::bridge::workspace_id(&other).unwrap();
        let writes = |project: &str, model: Option<&str>| inline_client::BotDraft {
            new_thread: Some(inline_client::AgentThreadContext {
                bot_user_id: InlineId::new(99),
                agent_id: None,
                configuration: Some(inline_client::AgentThreadConfiguration {
                    project_id: Some(project.to_owned()),
                    model_id: model.map(str::to_owned),
                    reasoning_effort_id: None,
                }),
            }),
        };
        let opened = || harness.opened.lock().unwrap().clone();
        let none = writes(super::super::workspaces::NO_PROJECT_ID, None);
        runtime.start_ahead(8, Some(&none)).await;
        // A folder this machine doesn't have is the agent's own, as for the
        // message.
        runtime.start_ahead(8, Some(&writes("gone", None))).await;
        until(|| !opened().is_empty()).await;
        assert_eq!(opened()[0].folder, own);
        let draft = writes(other_id.as_str(), Some("luna"));
        runtime.start_ahead(8, Some(&draft)).await;
        until(|| opened().len() == 2).await;

        runtime.own_threads.insert(9, true);
        runtime.bound_settings(9, Some("luna".into()), None).await;
        let project = Some(other_id.as_str().to_owned());
        runtime.bound_project(9, project).await;
        runtime.ensure_work(9, None).await.unwrap();
        assert_eq!(say(&runtime, 100).await, InputState::Accepted);
        let opened = opened();
        assert_eq!(opened.len(), 2, "the message opened another: {opened:?}");
        assert_eq!(opened[1].folder, other);
        assert_eq!(opened[1].settings.model.as_deref(), Some("luna"));
        assert_eq!(runtime.agent.spare.taken.load(Ordering::SeqCst), 1);
        cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
    }
}

/// The owner's @ starts the agent, as does a thread they picked it for.
/// Looking at a chat doesn't, nor does one Inline didn't answer for. An app
/// that says they are writing to it leaves nothing to guess. Nothing is kept
/// for the chat: the default permissions of the moment are used.
#[tokio::test(start_paused = true)]
async fn an_agent_starts_ahead_only_where_its_owner_picked_it() {
    const PICKED: i64 = 21;
    const MENTIONED: i64 = 22;
    const MADE_BY_IT: i64 = 23;
    const MEMBER: i64 = 24;
    const UNREACHABLE: i64 = 25;
    const UNKNOWN_SESSION: i64 = 26;
    const ASKED_IN: i64 = 27;
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, true, true, backend.clone());
    backend.handle_rpc(|_, input| {
        Box::pin(async move {
            match input {
                proto::rpc_call::Input::GetChat(asked)
                    if asked.peer_id == Some(super::chat_peer(UNREACHABLE)) =>
                {
                    Err(inline_client::BackendError::new(
                        inline_client::ClientErrorCategory::Network,
                        "offline",
                    ))
                }
                _ => Err(not_in_chat()),
            }
        })
    });
    let key = crate::bridge::v2::settings::DEFAULT_PERMISSION_KEY;
    let ledger = &runtime.agent.ledger;
    ledger.save_default_value(key, "plan").unwrap();
    // The work in another chat asked something there and gets the answer.
    ledger.save_asked_in(ASKED_IN, 300, PICKED).unwrap();
    runtime.own_threads.extend([
        (PICKED, true),
        (MADE_BY_IT, true),
        (MEMBER, false),
        (ASKED_IN, false),
    ]);
    runtime.bound_configs.insert(PICKED, (None, None));
    runtime.catalog().await;
    let agent = runtime.agent.clone();
    for (chat_id, writing, starts) in [
        (PICKED, false, true),
        (MENTIONED, false, true),
        (MADE_BY_IT, false, false),
        (MADE_BY_IT, true, true),
        (MEMBER, false, false),
        (MEMBER, true, true),
        (UNREACHABLE, true, false),
        (UNKNOWN_SESSION, true, false),
        (ASKED_IN, true, false),
    ] {
        if chat_id != UNKNOWN_SESSION {
            runtime.known_sessions.insert(chat_id, false);
        }
        let draft = writing.then_some(inline_client::BotDraft { new_thread: None });
        runtime.start_ahead(chat_id, draft.as_ref()).await;
        let spec = agent.open_spec(
            chat_id,
            OpenMode::Start,
            runtime.thread_folder(chat_id),
            SettingsChange {
                permission_mode: Some("plan".into()),
                ..Default::default()
            },
            runtime.effective_mode(None),
        );
        let waits = agent.spare.take(&spec).await.is_some();
        assert_eq!(waits, starts, "chat {chat_id}, writing: {writing}");
    }
    // Signed out, with the card for it in the owner's chat.
    agent
        .ledger
        .save_default_value("sign_in_card", "700")
        .unwrap();
    let draft = inline_client::BotDraft { new_thread: None };
    runtime.start_ahead(PICKED, Some(&draft)).await;
    assert!(!agent.spare.is_waiting());
    assert!(runtime.thread_settings.is_empty());
}

/// A model picked after the @ is the one it starts with, also in a chat where
/// looking and writing can't be told apart. Nobody writing, nothing starts.
#[tokio::test(start_paused = true)]
async fn an_agent_that_waits_starts_again_with_changed_settings() {
    let (mut runtime, harness, _cleanup, _own, _other) = folder_fixture(Arc::new(NoSessionYet));
    *harness.models.lock().unwrap() = two_models();
    runtime.catalog().await;
    for chat_id in [21, 22] {
        runtime.own_threads.insert(chat_id, false);
        runtime.known_sessions.insert(chat_id, false);
    }
    let opened = || harness.opened.lock().unwrap().clone();
    let draft = inline_client::BotDraft { new_thread: None };
    runtime.start_ahead(21, Some(&draft)).await;
    until(|| opened().len() == 1).await;

    for (chat_id, model) in [(22, "sol"), (21, "luna")] {
        let change = SettingsChange {
            model: Some(model.into()),
            ..Default::default()
        };
        runtime.thread_settings.insert(chat_id, change);
        runtime.start_ahead_again(chat_id).await;
    }
    until(|| opened().len() == 2).await;
    let opened = opened();
    assert_eq!(opened[0].settings.model, None);
    assert_eq!(opened[1].settings.model.as_deref(), Some("luna"));

    // The message took it: a later change starts nothing.
    let waiting = runtime.agent.spare.take(&opened[1]).await;
    assert!(waiting.is_some_and(|session| session.is_ok()));
    runtime.start_ahead_again(21).await;
    assert!(!runtime.agent.spare.is_waiting());
}

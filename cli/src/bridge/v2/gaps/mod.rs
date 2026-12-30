//! What people see when something goes wrong, one file per case, on the
//! scripted session and recorded posts of [`super`].

#![allow(dead_code)] // Not every case uses every helper.

use super::*;

/// The DM on its run loop, with a turn already running for message 800.
async fn turn_running(
    steers: bool,
) -> (
    inline_client::InMemoryBackend,
    Arc<Mutex<Posted>>,
    Arc<FakeHarness>,
    Ledger,
    oneshot::Sender<()>,
    Cleanup,
) {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (runtime, harness, mut cleanup) = session_fixture_on(false, true, steers, backend.clone());
    runtime.agent.names.remember(1, "Owner".into()).await;
    let stop = run_loop(runtime, &mut cleanup).await;
    backend.push_event_batch(vec![typed(9, 800, "start")]);
    until(|| live(&harness)).await;
    let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
    (backend, posted, harness, ledger, stop, cleanup)
}

/// The session says that its turn started, for `input`.
fn turn_started(harness: &FakeHarness, input: &str) {
    harness.session.hub.emit(Event::Turn {
        turn: harness.session.live.lock().unwrap().clone().unwrap(),
        phase: inline_agent_bridge::harness::TurnPhase::Started {
            inputs: vec![InputId::new(input).unwrap()],
        },
    });
}

/// The same as Codex says it: first the turn, then the message it is for.
fn turn_started_as_codex(harness: &FakeHarness, input: &str) {
    let turn = harness.session.live.lock().unwrap().clone().unwrap();
    let hub = &harness.session.hub;
    let phase = inline_agent_bridge::harness::TurnPhase::Started { inputs: Vec::new() };
    let started = turn.clone();
    hub.emit(Event::Turn {
        turn: started,
        phase,
    });
    let id = InputId::new(input).unwrap();
    let fact = InputFact::Consumed { turn };
    hub.emit(Event::Input { id, fact });
}

mod codex;

fn state_of(ledger: &Ledger, message: i64) -> Option<InputState> {
    let id = input_id(2, 9, message, "direct");
    ledger.get(&id).unwrap().map(|record| record.state)
}

mod task_card;

/// `/queue` and then `text`, as an app sends it.
fn queued(message_id: i64, text: &str, revision: i64) -> ClientEvent {
    let ClientEvent::MessageStored { mut message } =
        typed(9, message_id, &format!("/queue {text}"))
    else {
        unreachable!()
    };
    message.metadata.entities[0].length = 6;
    message.metadata.revision = Some(revision);
    ClientEvent::MessageStored { message }
}

/// A command on its own, as an app sends it.
fn command(message_id: i64, text: &str) -> ClientEvent {
    let ClientEvent::MessageStored { mut message } = typed(9, message_id, text) else {
        unreachable!()
    };
    message.metadata.entities = vec![inline_client::MessageEntityRecord {
        kind: "TYPE_BOT_COMMAND".into(),
        offset: 0,
        length: text.len() as i64,
        user_id: None,
        agent_id: None,
        group_id: None,
        chat_id: None,
        value: None,
    }];
    ClientEvent::MessageStored { message }
}

mod timer;

mod behind;

mod fork;

mod undo;

mod live_undo;

fn edited(message_id: i64, text: &str) -> ClientEvent {
    let ClientEvent::MessageStored { mut message } = typed(9, message_id, text) else {
        unreachable!()
    };
    message.metadata.revision = Some(2);
    message.metadata.edit_timestamp = Some(2);
    ClientEvent::MessageStored { message }
}

fn deleted(message_id: i64) -> ClientEvent {
    ClientEvent::MessageDeleted {
        chat_id: InlineId::new(9),
        message_id: InlineId::new(message_id),
    }
}

mod waiting;

/// A photo as Inline stores it, which can't be downloaded here (not HTTPS).
fn photo(
    message_id: i64,
    caption: Option<&str>,
    reply_to: Option<i64>,
    album: Option<i64>,
) -> MessageRecord {
    let mut message = dm_message(message_id, "");
    message.reply_to_message_id = reply_to.map(InlineId::new);
    message.metadata.grouped_id = album;
    message.content = inline_client::MessageContent::Media {
        kind: inline_client::MediaKind::Photo,
        file_id: format!("photo-{message_id}"),
        url: Some(format!("http://127.0.0.1:9/photo-{message_id}.jpg")),
        mime_type: Some("image/jpeg".into()),
        file_name: Some("photo.jpg".into()),
        caption: caption.map(str::to_owned),
        size_bytes: Some(2048),
        width: Some(100),
        height: Some(100),
        duration_ms: None,
    };
    message
}

mod photo;

mod marks;

mod review;

/// Asks each of `prompts`, one after another on one card, with two choices.
fn question(id: &str, prompts: &[&str]) -> Event {
    use inline_agent_bridge::harness::{
        FieldId, FieldInput, FieldOption, FormField, Interaction, InteractionId, InteractionKind,
        QuestionForm,
    };
    let option = |label: &str| FieldOption {
        label: label.to_owned(),
        description: None,
        preview: None,
    };
    let field = |(n, prompt): (usize, &&str)| FormField {
        id: FieldId::new(format!("field-{n}")).unwrap(),
        header: None,
        prompt: (*prompt).to_owned(),
        input: FieldInput::Select {
            options: vec![option("The list"), option("The chat")],
            multiple: false,
            allow_other: true,
        },
        required: true,
    };
    Event::Interaction(Interaction {
        id: InteractionId::new(id).unwrap(),
        turn: None,
        item: None,
        parent: None,
        kind: InteractionKind::Question {
            form: QuestionForm {
                title: None,
                fields: prompts.iter().enumerate().map(field).collect(),
                asynchronous: false,
                auto_resolution_ms: None,
            },
        },
        native: Value::Null,
    })
}

mod form;

mod link;

mod two_cards;

mod show;

mod stop;

mod go_on;

mod back;

mod btw;

mod secret;

/// Someone presses the first button of `message`.
fn pressed(posted: &Mutex<Posted>, message: i64, by: i64) -> ClientEvent {
    let data = posted.lock().unwrap().buttons[&message][0].1.clone();
    ClientEvent::MessageActionInvoked {
        interaction_id: InlineId::new(91),
        chat_id: InlineId::new(9),
        message_id: InlineId::new(message),
        actor_user_id: InlineId::new(by),
        action_id: "press".to_owned(),
        data,
    }
}

mod relogin;

mod pic;

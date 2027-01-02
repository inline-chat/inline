//! The answer to what this agent asked in a reply thread goes to the work
//! that asked.

use super::*;
use inline_agent_bridge::TurnOutcome::{Completed, Interrupted};
use proto::DialogFollowMode::Unspecified;

/// Only the chat it works in, 21, has a session.
struct WorksIn21;

impl OwnerCalls for WorksIn21 {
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
        if input.peer_id == Some(api::chat_peer(21)) {
            return Owner.lookup(input);
        }
        Box::pin(async { Ok(proto::GetAgentSessionResult::default()) })
    }
}

/// The run loop with a session whose turns last until `finish`.
async fn running() -> (
    inline_client::InMemoryBackend,
    Arc<FakeHarness>,
    oneshot::Sender<()>,
    Cleanup,
) {
    let backend = inline_client::InMemoryBackend::new();
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    Arc::get_mut(&mut runtime.agent).unwrap().owner = Arc::new(WorksIn21);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let stop = run_loop(runtime, &mut cleanup).await;
    (backend, harness, stop, cleanup)
}

/// The agent works in 21. It asked agent 5 something in 31, the reply thread
/// on a message there, as its message 300.
async fn asked_in_a_reply_thread() -> (
    inline_client::InMemoryBackend,
    Arc<Mutex<Threads>>,
    Arc<FakeHarness>,
    oneshot::Sender<()>,
    Cleanup,
) {
    let (backend, harness, stop, cleanup) = running().await;
    let threads = threads(&backend, &[(21, 2, Unspecified), (31, 2, Unspecified)]);
    let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
    ledger.save_asked_in(31, 300, 21).unwrap();
    {
        let mut threads = threads.lock().unwrap();
        threads.written = HashMap::from([(300, 2)]);
        threads.asks = Some(5);
        threads.answers = Some(900);
    }
    (backend, threads, harness, stop, cleanup)
}

/// What `sender` writes in the reply thread, as a reply to message 300.
fn answer(message_id: i64, sender: i64, text: &str) -> ClientEvent {
    let ClientEvent::MessageStored { mut message } = typed(31, message_id, text) else {
        unreachable!()
    };
    message.sender_id = InlineId::new(sender);
    message.metadata.sender_is_bot = Some(sender == 5);
    message.reply_to_message_id = Some(InlineId::new(300));
    ClientEvent::MessageStored { message }
}

fn opened(harness: &FakeHarness) -> usize {
    harness.opened.lock().unwrap().len()
}

#[tokio::test]
async fn an_answer_goes_to_the_work_that_asked() {
    let (backend, _threads, harness, _stop, _cleanup) = asked_in_a_reply_thread().await;
    backend.push_event_batch(vec![typed(21, 201, "fix the sync")]);
    until(|| texts(&harness).len() == 1).await;
    finish(&harness, Completed);
    backend.push_event_batch(vec![answer(301, 5, "One problem in line 40.")]);
    until(|| texts(&harness).len() == 2).await;
    let received = received(&harness);
    assert_eq!(received[1].content.text, "One problem in line 40.");
    // It says where that was said, so the agent can answer there.
    let envelope = received[1].content.envelope.as_ref().unwrap();
    assert_eq!((envelope.chat_id, envelope.message_id), (31, Some(301)));
    assert_eq!(opened(&harness), 1);
    // A person's answer goes the same way.
    finish(&harness, Completed);
    backend.push_event_batch(vec![answer(302, 1, "Yes, ship it")]);
    until(|| texts(&harness).len() == 3).await;
    assert_eq!(opened(&harness), 1);
}

/// No work asked there: the reply thread gets one of its own, as before.
#[tokio::test]
async fn a_reply_thread_nobody_asked_in_starts_its_own() {
    let (backend, _threads, harness, _stop, cleanup) = asked_in_a_reply_thread().await;
    let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
    for asked in ["thread_asked:31", "thread_asked:31:300"] {
        ledger.forget_default_value(asked).unwrap();
    }
    backend.push_event_batch(vec![typed(21, 201, "fix the sync")]);
    until(|| texts(&harness).len() == 1).await;
    finish(&harness, Completed);
    backend.push_event_batch(vec![answer(301, 5, "One problem in line 40.")]);
    until(|| opened(&harness) == 2).await;
}

/// After Stop, the answer waits for the next message.
#[tokio::test]
async fn an_answer_does_not_start_what_someone_stopped() {
    let (backend, _threads, harness, _stop, _cleanup) = asked_in_a_reply_thread().await;
    backend.push_event_batch(vec![typed(21, 201, "fix the sync")]);
    until(|| texts(&harness).len() == 1).await;
    let ClientEvent::MessageStored { mut message } = command(202, "/stop") else {
        unreachable!()
    };
    message.chat_id = InlineId::new(21);
    backend.push_event_batch(vec![ClientEvent::MessageStored { message }]);
    until(|| harness.session.stops.lock().unwrap().len() == 1).await;
    finish(&harness, Interrupted);
    backend.push_event_batch(vec![answer(301, 5, "One problem in line 40.")]);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(texts(&harness).len(), 1);
    backend.push_event_batch(vec![typed(21, 203, "go on")]);
    until(|| texts(&harness).len() == 2).await;
    let context = received(&harness)[1].content.context.clone().unwrap();
    assert!(format!("{context:?}").contains("One problem in line 40."));
}

/// Stopped, and the bridge restarted since: the answer is only kept, so
/// nothing shows that the agent works.
#[tokio::test]
async fn an_answer_that_is_only_kept_does_not_show_working() {
    for stopped in [true, false] {
        let (backend, threads, harness, _stop, cleanup) = asked_in_a_reply_thread().await;
        let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
        ledger.set_halted(21, stopped);
        let ClientEvent::MessageStored { mut message } = answer(301, 5, "Line 40 is wrong.") else {
            unreachable!()
        };
        message.chat_id = InlineId::new(21);
        backend.push_event_batch(vec![ClientEvent::MessageStored { message }]);
        let id = input_id(2, 21, 301, "direct");
        let kept = || ledger.get(&id).unwrap().map(|it| it.state) == Some(InputState::Consumed);
        until(|| {
            if stopped {
                kept()
            } else {
                texts(&harness).len() == 1
            }
        })
        .await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(texts(&harness).len(), usize::from(!stopped));
        assert_eq!(threads.lock().unwrap().working > 0, !stopped);
    }
}

/// The one that was asked and stops before it answers says so to the one
/// that waits, as a reply to its request.
#[tokio::test]
async fn an_agent_that_does_not_answer_says_so() {
    let (backend, harness, _stop, _cleanup) = running().await;
    let threads = threads(&backend, &[(31, 5, Unspecified)]);
    threads.lock().unwrap().answers = Some(900);
    let mut request = mention_from_agent(311);
    request.chat_id = InlineId::new(31);
    request.sender_id = InlineId::new(5);
    backend.push_event_batch(vec![ClientEvent::MessageStored { message: request }]);
    until(|| texts(&harness).len() == 1).await;
    finish(&harness, Interrupted);
    let said = (
        "Fault was stopped before it answered.".to_owned(),
        Some(311),
    );
    until(|| threads.lock().unwrap().quotes.contains(&said)).await;
}

/// The thread it made for the question: an answer needs no swipe there, and
/// Stop reaches the work that asked.
#[tokio::test]
async fn its_own_thread_answers_and_stops_the_work_that_asked() {
    let (backend, _threads, harness, _stop, _cleanup) = asked_in_a_reply_thread().await;
    backend.push_event_batch(vec![typed(21, 201, "fix the sync")]);
    until(|| texts(&harness).len() == 1).await;
    finish(&harness, Completed);
    backend.push_event_batch(vec![typed(31, 302, "Use the second one")]);
    until(|| texts(&harness).len() == 2).await;
    assert_eq!(opened(&harness), 1);
    until(|| live(&harness)).await;
    let ClientEvent::MessageStored { mut message } = command(303, "/stop") else {
        unreachable!()
    };
    message.chat_id = InlineId::new(31);
    backend.push_event_batch(vec![ClientEvent::MessageStored { message }]);
    until(|| harness.session.stops.lock().unwrap().len() == 1).await;
}

/// Two works asked in the same chat, and one of them moved since.
#[tokio::test]
async fn an_answer_goes_to_the_work_that_wrote_the_question() {
    let (_backend, _harness, _stop, cleanup) = running().await;
    let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
    ledger.save_asked_in(31, 300, 21).unwrap();
    ledger.save_asked_in(31, 301, 22).unwrap();
    let asked = |message| ledger.asked_in(31, message).unwrap();
    assert_eq!((asked(Some(300)), asked(Some(301))), (Some(21), Some(22)));
    // Not a reply, or one to something else: the last that asked.
    assert_eq!((asked(None), asked(Some(9))), (Some(22), Some(22)));
    ledger.move_thread(21, 40).unwrap();
    assert_eq!((asked(Some(300)), asked(Some(301))), (Some(40), Some(22)));
}

/// It has a session of its own that only isn't open: another work that once
/// wrote there goes on.
#[tokio::test]
async fn stop_in_a_thread_with_its_own_session_stops_nothing_else() {
    let (backend, threads, harness, _stop, cleanup) = asked_in_a_reply_thread().await;
    let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
    ledger.forget_default_value("thread_asked:31").unwrap();
    ledger.save_asked_in(21, 300, 31).unwrap();
    backend.push_event_batch(vec![typed(31, 201, "fix the sync")]);
    until(|| live(&harness)).await;
    let ClientEvent::MessageStored { mut message } = command(202, "/stop") else {
        unreachable!()
    };
    message.chat_id = InlineId::new(21);
    backend.push_event_batch(vec![ClientEvent::MessageStored { message }]);
    let said = |text: &str| threads.lock().unwrap().quotes.iter().any(|it| it.0 == text);
    until(|| said("Nothing is running in this thread.")).await;
    assert!(harness.session.stops.lock().unwrap().is_empty());
}

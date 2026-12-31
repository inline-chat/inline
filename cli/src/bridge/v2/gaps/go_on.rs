//! Once all the tasks it started are over, the agent in the owner's DM goes
//! on by itself, once, with their results.

use super::*;
use crate::bridge::v2::lead::{CUT_OFF, DIRECTED, LeadRequest, TASKS_OVER, TaskReport, TaskState};
use crate::bridge::v2::ledger::{Awaited, ChildRecord};
use inline_agent_bridge::TurnOutcome::{self, *};

struct Dm {
    runtime: Runtime,
    harness: Arc<FakeHarness>,
    posted: Arc<Mutex<Posted>>,
    cleanup: Cleanup,
}

impl Dm {
    /// The DM with tasks at work in threads 10, 11 …, their cards 70, 71 …
    async fn with(tasks: i64) -> Self {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (runtime, harness, cleanup) = session_fixture_on(false, true, false, backend);
        runtime.agent.names.remember(1, "Owner".into()).await;
        let mut dm = Self {
            runtime,
            harness,
            posted,
            cleanup,
        };
        for task in 0..tasks {
            dm.task(10 + task);
        }
        dm
    }

    fn task(&mut self, chat: i64) {
        let child = ChildRecord {
            lead_chat_id: 9,
            lead_session_id: Some(1),
            title: format!("Task {chat}"),
            card_message_id: Some(60 + chat),
            status: Some(DIRECTED.to_owned()),
        };
        let ledger = &self.runtime.agent.ledger;
        ledger.add_child(chat, &child).unwrap();
        ledger.set_awaited(chat, Some(Awaited::Works));
    }

    async fn report(&mut self, chat: i64, turn: &str, change: impl FnOnce(&mut TaskReport)) {
        let mut report = TaskReport {
            child_chat_id: chat,
            turn: turn.to_owned(),
            outcome: Completed,
            answer: Some(format!("{chat} says {turn}")),
            at_limit: false,
            directed: true,
            more: false,
        };
        change(&mut report);
        let report = LeadRequest::Report(report);
        self.runtime.lead_request(report).await;
    }

    async fn ends(&mut self, chat: i64) {
        self.report(chat, "t1", |_| {}).await;
    }

    async fn state(&mut self, chat: i64, state: TaskState) {
        let child_chat_id = chat;
        let request = LeadRequest::State {
            child_chat_id,
            state,
        };
        self.runtime.lead_request(request).await;
    }

    /// What the agent in the DM was given, once it is this much.
    async fn given(&self, inputs: usize) -> Vec<Input> {
        until(|| texts(&self.harness).len() >= inputs).await;
        self.quiet(inputs).await;
        self.harness.session.received.lock().unwrap().clone()
    }

    async fn quiet(&self, inputs: usize) {
        tokio::time::sleep(Duration::from_millis(60)).await;
        let texts = texts(&self.harness);
        assert_eq!(texts.len(), inputs, "{texts:?}");
    }

    /// The turn ends, and the next one may start at once.
    async fn turn_ends(&self, outcome: TurnOutcome) {
        let given = texts(&self.harness).len();
        finish(&self.harness, outcome);
        until(|| !self.runtime.turn_runs(9) || texts(&self.harness).len() > given).await;
    }

    fn done(mut self) {
        let works = self.runtime.works.drain();
        self.cleanup.tasks.extend(works.map(|(_, work)| work.task));
    }
}

#[tokio::test]
async fn the_last_task_to_end_starts_one_turn_with_all_results() {
    let mut dm = Dm::with(3).await;
    dm.ends(10).await;
    dm.report(11, "t1", |it| it.outcome = Failed).await;
    dm.quiet(0).await;
    dm.ends(12).await;
    let given = dm.given(1).await;
    assert_eq!(given[0].content.text, TASKS_OVER);
    // Inline's words, not the owner's.
    assert_eq!(given[0].origin, Origin::Scheduled);
    let results = context_of(&given[0]);
    for part in ["10 says t1", "11 says t1", "Status: failed", "12 says t1"] {
        assert!(results.contains(part), "{part}: {results}");
    }
    assert!(dm.runtime.agent.ledger.lead_events().unwrap().is_empty());
    // The task whose owner goes on with it is no news to start a turn for.
    dm.turn_ends(Completed).await;
    dm.report(12, "t2", |it| it.directed = false).await;
    dm.quiet(1).await;
    // One it is given something new counts again.
    dm.task(12);
    dm.report(12, "t3", |_| {}).await;
    let given = dm.given(2).await;
    assert!(context_of(&given[1]).contains("12 says t3"));
    dm.done();
}

/// A task that waits for a person, reached a limit, is signed out, was cut
/// off or goes on by itself is not over.
#[tokio::test]
async fn a_task_that_is_not_over_holds_the_agent_back() {
    let mut dm = Dm::with(2).await;
    dm.ends(10).await;
    dm.state(11, TaskState::Waits("needs your approval")).await;
    dm.quiet(0).await;
    dm.report(11, "t1", |it| it.at_limit = true).await;
    dm.quiet(0).await;
    dm.report(11, "t2", |it| it.outcome = AuthenticationRequired)
        .await;
    dm.quiet(0).await;
    dm.state(11, TaskState::Running { directed: true }).await;
    dm.report(11, "t3", |it| it.more = true).await;
    dm.quiet(0).await;
    dm.state(11, TaskState::CutOff).await;
    let status = dm.runtime.agent.ledger.child(11).unwrap().unwrap().status;
    assert_eq!(status.as_deref(), Some(CUT_OFF));
    dm.quiet(0).await;
    // Its owner took it further there, in their own words.
    dm.report(11, "t4", |it| it.directed = false).await;
    let given = dm.given(1).await;
    assert!(context_of(&given[0]).contains("10 says t1"));
    dm.done();
}

#[tokio::test]
async fn what_a_task_refused_is_over_and_the_agent_hears_it() {
    let mut dm = Dm::with(2).await;
    dm.ends(10).await;
    dm.state(11, TaskState::Refused).await;
    let given = dm.given(1).await;
    let results = context_of(&given[0]);
    assert!(results.contains("Task 11") && results.contains("did not run"));
    dm.done();
}

/// Stop, by the button or typed, ends the tasks too, and nothing goes on
/// until the owner writes.
#[tokio::test]
async fn after_a_stop_nothing_goes_on_until_the_owner_writes() {
    for button in [true, false] {
        let mut dm = Dm::with(3).await;
        dm.ends(10).await;
        owner_writes(&mut dm.runtime, 800, "how is it going?").await;
        dm.given(1).await;
        until(|| dm.runtime.works[&9].agent_session_id() == Some(1)).await;
        dm.ends(11).await;
        dm.quiet(1).await;
        if button {
            let stop = ClientEvent::AgentSessionControlRequested {
                interaction_id: InlineId::new(1),
                chat_id: InlineId::new(9),
                agent_session_id: InlineId::new(1),
                actor_user_id: InlineId::new(1),
                op: proto::AgentSessionControl::Stop as i32,
            };
            dm.runtime.handle(&stop).await.unwrap();
        } else {
            let ClientEvent::MessageStored { message } = command(801, "/stop") else {
                unreachable!()
            };
            dm.runtime.on_message(&message).await.unwrap();
        }
        until(|| dm.harness.session.stops.lock().unwrap().len() == 1).await;
        dm.turn_ends(Interrupted).await;
        let ledger = &dm.runtime.agent.ledger;
        assert_eq!([10, 11, 12].map(|it| ledger.awaited(it)), [None; 3]);
        // One that was just ending.
        dm.ends(12).await;
        dm.quiet(1).await;
        owner_writes(&mut dm.runtime, 802, "go on").await;
        let given = dm.given(2).await;
        assert_eq!(given[1].content.text, "go on");
        assert!(context_of(&given[1]).contains("11 says t1"));
        assert!(context_of(&given[1]).contains("12 says t1"));
        dm.done();
    }
}

/// The app's Stop button ends the tasks that run, as `/stop` does.
#[tokio::test]
async fn the_stop_button_in_the_dm_stops_the_tasks() {
    let mut dm = Dm::with(1).await;
    owner_writes(&mut dm.runtime, 800, "hi").await;
    dm.given(1).await;
    until(|| dm.runtime.works[&9].agent_session_id() == Some(1)).await;
    // The task's own work, asked to stop.
    let (tx, mut asked) = tokio::sync::mpsc::unbounded_channel();
    dm.runtime.works.insert(10, work::WorkHandle::running(tx));
    let stop = ClientEvent::AgentSessionControlRequested {
        interaction_id: InlineId::new(1),
        chat_id: InlineId::new(9),
        agent_session_id: InlineId::new(1),
        actor_user_id: InlineId::new(1),
        op: proto::AgentSessionControl::Stop as i32,
    };
    dm.runtime.handle(&stop).await.unwrap();
    assert_eq!(asked.recv().await, Some(Control::StopTask));
    let status = dm.runtime.agent.ledger.child(10).unwrap().unwrap().status;
    assert_eq!(status.as_deref(), Some("stopped"));
    dm.done();
}

/// A person stops one task in its thread: the others still count, and when
/// it was the last one the Stop itself starts nothing.
#[tokio::test]
async fn a_task_someone_stopped_no_longer_counts() {
    let by_lead = false;
    let mut dm = Dm::with(2).await;
    dm.state(10, TaskState::Stopped { by_lead }).await;
    dm.quiet(0).await;
    dm.ends(11).await;
    let given = dm.given(1).await;
    let results = context_of(&given[0]);
    assert!(results.contains("Task 10") && results.contains("stopped by a person"));
    assert!(results.contains("11 says t1"));
    dm.done();

    let mut dm = Dm::with(2).await;
    dm.ends(10).await;
    dm.state(11, TaskState::Stopped { by_lead }).await;
    dm.quiet(0).await;
    // Nor does a restart.
    dm.runtime.recover().await;
    dm.quiet(0).await;
    owner_writes(&mut dm.runtime, 800, "and now?").await;
    let given = dm.given(1).await;
    assert!(context_of(&given[0]).contains("10 says t1"));
    dm.done();
}

/// One the agent stopped itself is no reason to wait.
#[tokio::test]
async fn a_task_the_agent_stopped_no_longer_counts() {
    let mut dm = Dm::with(2).await;
    dm.ends(10).await;
    dm.runtime.lead_stopped.insert(11);
    dm.state(11, TaskState::Stopped { by_lead: true }).await;
    let given = dm.given(1).await;
    assert!(context_of(&given[0]).contains("10 says t1"));
    dm.done();
}

/// What starts after a `/clear`, or in the DM after its work moved to a
/// thread, knows nothing of the tasks.
#[tokio::test]
async fn a_new_conversation_does_not_go_on_with_old_tasks() {
    for clears in [true, false] {
        let mut dm = Dm::with(2).await;
        dm.ends(10).await;
        match clears {
            true => dm.runtime.agent.ledger.clear_thread(9).unwrap(),
            false => dm.runtime.moved_work(9, 30),
        }
        dm.ends(11).await;
        dm.quiet(0).await;
        dm.done();
    }
}

#[tokio::test]
async fn the_owner_who_writes_first_gets_no_second_turn() {
    let mut dm = Dm::with(3).await;
    dm.ends(10).await;
    dm.report(11, "t1", |it| it.at_limit = true).await;
    owner_writes(&mut dm.runtime, 800, "what is done?").await;
    let given = dm.given(1).await;
    assert!(context_of(&given[0]).contains("10 says t1"));
    // The third one ends while that runs. It waits for the turn's end, and
    // no longer for the one that does nothing until somebody writes there.
    dm.ends(12).await;
    dm.quiet(1).await;
    dm.turn_ends(Completed).await;
    let given = dm.given(2).await;
    assert_eq!(given[1].content.text, TASKS_OVER);
    let results = context_of(&given[1]);
    assert!(results.contains("12 says t1") && !results.contains("10 says t1"));
    dm.turn_ends(Completed).await;
    dm.quiet(2).await;
    dm.done();
}

/// What `wait_tasks` answered with doesn't come again.
#[tokio::test]
async fn results_the_agent_waited_for_start_no_turn() {
    let mut dm = Dm::with(2).await;
    owner_writes(&mut dm.runtime, 800, "do both").await;
    dm.given(1).await;
    dm.ends(10).await;
    for (waits_for, ends) in [(10, false), (11, true)] {
        let (reply, answer) = tokio::sync::oneshot::channel();
        let wait = LeadRequest::Wait {
            caller: 9,
            targets: vec![waits_for],
            reply,
        };
        dm.runtime.lead_request(wait).await;
        if ends {
            dm.ends(waits_for).await;
        }
        let answer = answer.await.unwrap().content;
        assert!(answer.contains(&format!("{waits_for} says t1")), "{answer}");
    }
    assert!(dm.runtime.agent.ledger.lead_events().unwrap().is_empty());
    dm.turn_ends(Completed).await;
    dm.quiet(1).await;
    dm.done();
}

/// The bridge stops at any point: it goes on once.
#[tokio::test]
async fn a_restart_goes_on_once() {
    let mut dm = Dm::with(2).await;
    let ledger = dm.runtime.agent.ledger.clone();
    // The last one ended as the bridge stopped, with the input written down
    // and not sent.
    for chat in [10, 11] {
        let event = task_report(&format!("e{chat}"), chat, &format!("{chat} says t1"));
        ledger.add_lead_event(&event).unwrap();
        ledger.set_child_status(chat, "completed").unwrap();
        ledger.set_awaited(chat, Some(Awaited::Over));
    }
    let id = crate::bridge::v2::lead::tasks_over_id(2, &ledger.lead_events().unwrap());
    ledger.begin(&id, 9, 71, 1).unwrap();
    dm.runtime.recover().await;
    let given = dm.given(1).await;
    assert_eq!(given[0].id.as_str(), id);
    assert_eq!(dm.posted.lock().unwrap().containing("restarted"), 0);
    dm.turn_ends(Completed).await;
    dm.runtime.recover().await;
    dm.quiet(1).await;
    dm.done();
}

/// A task the restart cut off is taken further, not left out.
#[tokio::test]
async fn a_task_the_restart_cut_off_holds_the_agent_back() {
    let mut dm = Dm::with(2).await;
    dm.ends(10).await;
    dm.runtime.recover().await;
    dm.quiet(0).await;
    dm.report(11, "t2", |it| it.directed = false).await;
    dm.given(1).await;
    dm.done();
}

/// As often as agents may answer each other without a person.
#[tokio::test]
async fn it_stops_going_on_by_itself_after_many_times() {
    let mut dm = Dm::with(1).await;
    dm.runtime.loop_guards = LoopGuards::new(1);
    dm.ends(10).await;
    dm.given(1).await;
    dm.turn_ends(Completed).await;
    dm.task(10);
    dm.report(10, "t2", |_| {}).await;
    dm.quiet(1).await;
    let notice = "went on by itself 1 times in a row here. It waits for you now.";
    assert_eq!(dm.posted.lock().unwrap().containing(notice), 1);
    assert_eq!(
        dm.runtime.extend_loop(9, 1, 1).await.as_deref(),
        Some("Allowed 50 more.")
    );
    let given = dm.given(2).await;
    assert!(context_of(&given[1]).contains("10 says t2"));
    dm.done();
}

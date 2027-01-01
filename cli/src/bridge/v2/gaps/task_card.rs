//! A task's card in the DM says what the task is doing, also while it waits,
//! after someone stopped it in its thread, and after a restart.

use super::*;
use crate::bridge::v2::lead::{CUT_OFF, DIRECTED, LeadRequest, SendMode, TaskState};

const CARD: i64 = 77;

fn task(runtime: &Runtime) {
    let child = crate::bridge::v2::ledger::ChildRecord {
        lead_chat_id: 9,
        lead_session_id: Some(1),
        title: "Fix CI".to_owned(),
        card_message_id: Some(CARD),
        status: Some(DIRECTED.to_owned()),
    };
    runtime.agent.ledger.add_child(10, &child).unwrap();
}

fn status(runtime: &Runtime) -> Option<String> {
    runtime.agent.ledger.child(10).unwrap().unwrap().status
}

#[tokio::test]
async fn the_card_follows_the_task_and_its_status_waits_for_the_end() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, true, true, backend);
    task(&runtime);
    let edits = || posted.lock().unwrap().edits.len();
    let mut shown = 0;
    for (state, card, saved) in [
        // It says so already.
        (TaskState::Running { directed: true }, None, DIRECTED),
        (
            TaskState::Waits("needs your approval"),
            Some("needs your approval"),
            DIRECTED,
        ),
        (
            TaskState::Running { directed: true },
            Some(DIRECTED),
            DIRECTED,
        ),
        // Stopped by its lead to be given something else: that comes next.
        (TaskState::Stopped { by_lead: true }, None, DIRECTED),
        (
            TaskState::Stopped { by_lead: false },
            Some("stopped"),
            "stopped",
        ),
        (TaskState::Idle, None, "stopped"),
        // Its owner goes on with it there: that is no new direction.
        (
            TaskState::Running { directed: false },
            Some(DIRECTED),
            "stopped",
        ),
        (TaskState::Idle, Some("stopped"), "stopped"),
        // What the lead sent before the stop runs next.
        (
            TaskState::Running { directed: true },
            Some(DIRECTED),
            DIRECTED,
        ),
        (TaskState::Refused, Some("failed"), "failed"),
    ] {
        let child_chat_id = 10;
        runtime
            .lead_request(LeadRequest::State {
                child_chat_id,
                state,
            })
            .await;
        shown += usize::from(card.is_some());
        assert_eq!(edits(), shown, "{state:?}");
        if let Some(card) = card {
            let text = posted.lock().unwrap().messages[&CARD].clone();
            assert!(text.ends_with(&format!("Status: {card}")), "{text}");
        }
        assert_eq!(status(&runtime).as_deref(), Some(saved), "{state:?}");
    }
}

#[tokio::test]
async fn a_task_tells_when_it_waits_and_who_stopped_it() {
    use inline_agent_bridge::TurnOutcome::Interrupted;
    for lead_stops in [false, true] {
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (mut runtime, harness, mut cleanup) =
            session_fixture_on(false, true, true, backend.clone());
        let mut lead = runtime.lead.take().unwrap();
        task(&runtime);
        runtime.ensure_work(10, None).await.unwrap();
        let (id, command) = input(&runtime, 5);
        let tx = runtime.works[&10].tx.clone();
        tx.send(command).await.unwrap();
        until(|| live(&harness)).await;
        turn_started(&harness, &id);
        let mut next = async || {
            // Its card in the DM hears each change once, in order.
            let request = tokio::time::timeout(Duration::from_secs(3), lead.recv());
            match request.await.expect("the lead's side hears").unwrap() {
                LeadRequest::State {
                    child_chat_id: 10,
                    state,
                } => state,
                _ => panic!("a state"),
            }
        };
        assert!(matches!(next().await, TaskState::Running { .. }));
        asked_click(&harness, "click-one", false);
        assert_eq!(next().await, TaskState::Waits("needs your approval"));
        assert!(posted.lock().unwrap().has_buttons());
        let (reply, stopped) = oneshot::channel();
        let control = if lead_stops {
            Control::StopTask
        } else {
            Control::Stop
        };
        let stop = Command::Control {
            control,
            actor: 1,
            reply,
        };
        tx.send(stop).await.unwrap();
        assert_eq!(stopped.await.unwrap(), None);
        finish(&harness, Interrupted);
        let by_lead = lead_stops;
        assert_eq!(next().await, TaskState::Stopped { by_lead });
        assert_eq!(next().await, TaskState::Idle);
        cleanup.tasks.push(runtime.works.remove(&10).unwrap().task);
    }
}

#[tokio::test]
async fn after_a_restart_a_task_that_was_running_is_cut_off() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, true, true, backend);
    task(&runtime);
    runtime.recover().await;
    assert_eq!(status(&runtime).as_deref(), Some(CUT_OFF));
    let text = posted.lock().unwrap().messages[&CARD].clone();
    assert!(text.ends_with("Status: cut off"), "{text}");
}

/// What the task said just before its lead stopped it is read afterwards.
#[tokio::test]
async fn a_task_its_lead_stopped_stays_stopped() {
    let backend = inline_client::InMemoryBackend::new();
    let _posted = record_posts(&backend);
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, true, true, backend);
    task(&runtime);
    runtime.lead_stopped.insert(10);
    runtime.set_task_status(10, "stopped").await;
    let (reply, waited) = oneshot::channel();
    for state in [
        TaskState::Running { directed: true },
        TaskState::Stopped { by_lead: true },
        TaskState::Idle,
    ] {
        if state == (TaskState::Stopped { by_lead: true }) {
            assert_eq!(status(&runtime).as_deref(), Some(DIRECTED));
        }
        runtime.task_state(10, state).await;
    }
    assert_eq!(status(&runtime).as_deref(), Some("stopped"));
    // A lead that waits for a task hears when it is stopped.
    runtime.set_task_status(10, DIRECTED).await;
    let wait = LeadRequest::Wait {
        caller: 9,
        targets: vec![10],
        reply,
    };
    runtime.lead_request(wait).await;
    let by_lead = false;
    runtime.task_state(10, TaskState::Stopped { by_lead }).await;
    let result = serde_json::to_string(&waited.await.unwrap().content).unwrap();
    assert!(result.contains("stopped"), "{result}");
}

/// A direction no turn has taken: the card says what it waits for, and that
/// it is over once it was dropped.
#[tokio::test]
async fn a_direction_that_cannot_start_says_so() {
    let backend = inline_client::InMemoryBackend::new();
    let _posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    let mut lead = runtime.lead.take().unwrap();
    task(&runtime);
    runtime.ensure_work(10, None).await.unwrap();
    harness.elsewhere.store(true, Ordering::SeqCst);
    let id = input_id(2, 10, 5, "lead");
    runtime.agent.ledger.begin(&id, 10, 5, 2).unwrap();
    let (_, mut command) = input(&runtime, 5);
    if let Command::Input { input, pending, .. } = &mut command {
        input.id = InputId::new(id.clone()).unwrap();
        pending.id = input.id.clone();
    }
    let tx = runtime.works[&10].tx.clone();
    tx.send(command).await.unwrap();
    let mut next = async || {
        let request = tokio::time::timeout(Duration::from_secs(3), lead.recv());
        match request.await.expect("the lead's side hears").unwrap() {
            LeadRequest::State { state, .. } => state,
            _ => panic!("a state"),
        }
    };
    assert_eq!(next().await, TaskState::Waits("open elsewhere"));
    let (reply, _stopped) = oneshot::channel();
    let stop = Command::Control {
        control: Control::Stop,
        actor: 1,
        reply,
    };
    tx.send(stop).await.unwrap();
    assert_eq!(next().await, TaskState::Stopped { by_lead: false });
    assert_eq!(next().await, TaskState::Idle);
    cleanup.tasks.push(runtime.works.remove(&10).unwrap().task);
}

/// Its owner was working with a task that had finished: after a restart the
/// card says how it finished. An edit that did not get through is made again.
#[tokio::test]
async fn after_a_restart_no_card_says_that_a_task_runs() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, true, true, backend);
    task(&runtime);
    runtime.set_task_status(10, "completed").await;
    let directed = false;
    for state in [
        TaskState::Running { directed },
        TaskState::Waits("needs your approval"),
    ] {
        runtime.task_state(10, state).await;
    }
    let card = || posted.lock().unwrap().messages[&CARD].clone();
    assert!(card().ends_with("needs your approval"), "{}", card());
    posted.lock().unwrap().offline = true;
    runtime.recover().await;
    assert!(card().ends_with("needs your approval"), "{}", card());
    posted.lock().unwrap().offline = false;
    runtime.settle_task_cards().await;
    assert!(card().ends_with("Status: completed"), "{}", card());
    assert!(runtime.agent.ledger.task_cards().unwrap().is_empty());
}

#[tokio::test]
async fn a_request_that_outlives_the_turn_is_shown_after_its_end() {
    let (mut runtime, _harness, _cleanup) = session_fixture(false, true, true);
    let mut lead = runtime.lead.take().unwrap();
    task(&runtime);
    work::recovery_tests::what_still_waits_is_told_after_the_end(runtime.agent.clone());
    for _ in 0..2 {
        for state in [
            Some(TaskState::Running { directed: true }),
            Some(TaskState::Waits("needs your approval")),
            None,
            Some(TaskState::Waits("needs your approval")),
        ] {
            let told = match lead.try_recv().unwrap() {
                LeadRequest::State { state, .. } => Some(state),
                LeadRequest::Report(report) => {
                    assert_eq!(report.status(), "completed");
                    None
                }
                _ => panic!("a state or a report"),
            };
            assert_eq!(told, state);
        }
    }
    assert!(lead.try_recv().is_err());
}

/// Inline didn't answer an edit. It may have made it or not, so the card gets
/// the same text again, and later ones don't count on what it said before.
#[tokio::test]
async fn a_card_whose_edit_failed_ends_up_right() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, _harness, _cleanup) = session_fixture_on(false, true, true, backend);
    task(&runtime);
    let card = || posted.lock().unwrap().messages[&CARD].clone();
    let offline = |offline| posted.lock().unwrap().offline = offline;
    let asks = TaskState::Waits("has a question for you");
    runtime.task_state(10, asks).await;
    offline(true);
    let waits = TaskState::Waits("needs your approval");
    runtime.task_state(10, waits).await;
    runtime.settle_task_cards().await;
    assert!(card().ends_with("has a question for you"), "{}", card());
    offline(false);
    runtime.settle_task_cards().await;
    assert!(card().ends_with("needs your approval"), "{}", card());

    // Its owner goes on with a finished task, and that edit was made.
    runtime.set_task_status(10, "completed").await;
    offline(true);
    let directed = false;
    let runs = TaskState::Running { directed };
    runtime.task_state(10, runs).await;
    offline(false);
    let text = card().replace("completed", DIRECTED);
    posted.lock().unwrap().messages.insert(CARD, text);
    assert_eq!(runtime.agent.ledger.task_cards().unwrap(), [10]);
    runtime.set_task_status(10, "completed").await;
    assert!(card().ends_with("Status: completed"), "{}", card());
    assert!(runtime.agent.ledger.task_cards().unwrap().is_empty());
    assert!(runtime.unshown_tasks.is_empty());
}

#[tokio::test]
async fn a_task_that_goes_on_in_another_thread_stays_its_leads() {
    let (mut runtime, _harness, _cleanup) = session_fixture(false, true, true);
    task(&runtime);
    let ledger = runtime.agent.ledger.clone();
    ledger
        .save_task_card(10, Some("needs your approval"))
        .unwrap();
    ledger.move_child(10, 11).unwrap();
    runtime.moved.insert(10, 11);
    assert_eq!(ledger.child(10).unwrap(), None);
    assert_eq!(ledger.child(11).unwrap().unwrap().title, "Fix CI");
    assert_eq!(ledger.task_cards().unwrap(), [11]);
    assert_eq!(runtime.task_now(10), 11);
}

#[tokio::test]
async fn the_turn_after_a_stop_is_shown() {
    let (mut runtime, harness, _cleanup) = session_fixture(false, true, true);
    let mut lead = runtime.lead.take().unwrap();
    task(&runtime);
    let id = input_id(2, 10, 5, "lead");
    runtime.agent.ledger.begin(&id, 10, 5, 2).unwrap();
    let id = InputId::new(id).unwrap();
    let left = inline_agent_bridge::harness::ChildRef {
        id: inline_agent_bridge::harness::ChildId::new("server").unwrap(),
        kind: inline_agent_bridge::harness::ChildKind::BackgroundTask,
    };
    *harness.session.children.lock().unwrap() = vec![left];
    work::recovery_tests::the_turn_after_a_stop_is_shown(runtime.agent.clone(), id).await;
    let mut told = Vec::new();
    while let Ok(LeadRequest::State { state, .. }) = lead.try_recv() {
        told.push(state);
    }
    let runs = |directed| TaskState::Running { directed };
    let stopped = TaskState::Stopped { by_lead: false };
    // The next turn was the lead's from its start, or is named once it runs.
    let first = [runs(true), runs(true), stopped, runs(true)];
    let second = [stopped, runs(false), runs(true)];
    assert_eq!(told[..7], [&first[..], &second].concat(), "{told:?}");
}

/// Inline can't post the lead's message: the task's card and its status are
/// what they were. A turn stopped for it is stopped, however long that takes.
#[tokio::test]
async fn a_direction_that_was_not_sent_changes_nothing() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) = session_fixture_on(false, true, true, backend);
    task(&runtime);
    runtime.set_task_status(10, "completed").await;
    // Its owner went on with it.
    let waits = TaskState::Waits("needs your approval");
    runtime.task_state(10, waits).await;
    posted.lock().unwrap().offline = true;
    let text = "Now the docs".to_owned();
    let sent = runtime.send_to_task(9, 10, text.clone(), SendMode::Steer, false, "call-1");
    assert!(sent.await.is_err());
    posted.lock().unwrap().offline = false;
    runtime.settle_task_cards().await;
    assert_eq!(status(&runtime).as_deref(), Some("completed"));
    let card = posted.lock().unwrap().messages[&CARD].clone();
    assert!(card.ends_with("needs your approval"), "{card}");

    runtime.set_task_status(10, DIRECTED).await;
    runtime.ensure_work(10, None).await.unwrap();
    let (id, command) = input(&runtime, 5);
    runtime.works[&10].tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    turn_started(&harness, &id);
    until(|| *runtime.works[&10].phase.borrow() == WorkPhase::Running).await;
    posted.lock().unwrap().offline = true;
    let sent = runtime.send_to_task(9, 10, text, SendMode::Steer, true, "call-2");
    assert!(sent.await.is_err());
    let by_lead = true;
    runtime.task_state(10, TaskState::Stopped { by_lead }).await;
    assert_eq!(status(&runtime).as_deref(), Some("stopped"));
    cleanup.tasks.push(runtime.works.remove(&10).unwrap().task);
}

/// No turn ends when one that waits for the sign-in is stopped. Whoever waits
/// for the task still hears that it is over.
#[tokio::test]
async fn a_task_stopped_while_it_waits_for_the_sign_in_is_over() {
    use crate::bridge::v2::sign_in::Program;
    use inline_agent_bridge::TurnOutcome::AuthenticationRequired;
    let backend = inline_client::InMemoryBackend::new();
    let _posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    let program = Some((Program::Codex, "/nowhere".into()));
    *runtime.agent.sign_in.program.lock().unwrap() = program;
    let mut lead = runtime.lead.take().unwrap();
    task(&runtime);
    runtime.ensure_work(10, None).await.unwrap();
    let (id, command) = input(&runtime, 5);
    let tx = runtime.works[&10].tx.clone();
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    turn_started(&harness, &id);
    finish(&harness, AuthenticationRequired);
    let mut heard = async |state: TaskState| loop {
        let request = tokio::time::timeout(Duration::from_secs(3), lead.recv());
        let request = request.await.expect("the lead's side hears").unwrap();
        if matches!(request, LeadRequest::State { state: it, .. } if it == state) {
            break;
        }
    };
    heard(TaskState::Waits("needs sign-in")).await;
    let (reply, stopped) = oneshot::channel();
    let stop = Command::Control {
        control: Control::StopTask,
        actor: 1,
        reply,
    };
    tx.send(stop).await.unwrap();
    assert!(
        stopped
            .await
            .unwrap()
            .unwrap()
            .contains("after the sign-in")
    );
    heard(TaskState::Stopped { by_lead: true }).await;
    cleanup.tasks.push(runtime.works.remove(&10).unwrap().task);
}

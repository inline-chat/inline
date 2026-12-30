//! Prompts and Stop against a scripted `pi`.

use futures_util::StreamExt;
use inline_agent_bridge::harness::{
    FieldAnswer, FieldId, InputContent, Origin, SteerPriority, UserId,
};
use inline_agent_bridge::{ProviderId, ProviderSessionId};

use super::*;
use crate::rpc::Launch;

/// Reads commands from stdin; `$id` is the command's id.
const PI: &str = r#"
answer() { printf '{"type":"response","id":"%s","success":true,"data":%s}\n' "$1" "$2"; }
refuse() { printf '{"type":"response","id":"%s","success":false,"error":"%s"}\n' "$1" "$2"; }
while read -r line; do
  id=${line##*'"id":"'}; id=${id%%'"'*}
  case "$line" in
    *'/refused'*) refuse "$id" 'No such model' ;;
    *'"gone"'*) refuse "$id" 'Model not found: x/gone' ;;
    *'"set_model"'*) answer "$id" '{"provider":"x","id":"good"}' ;;
    *'"set_thinking_level"'*)
      level=${line##*'"level":"'}; level=${level%%'"'*}
      answer "$id" null ;;
    *'"get_state"'*) answer "$id" "{\"thinkingLevel\":\"$level\"}" ;;
    *'/exit'*) exit 1 ;;
    *'/ask'*)
      asked=$id
      echo '{"type":"extension_ui_request","id":"ask-1","method":"input","title":"Which branch?"}' ;;
    *'"ask-1"'*) sleep 0.2; answer "$asked" '{"disposition":"handled"}' ;;
    *'/stuck'*) answer "$id" '{"disposition":"started"}'; echo '{"type":"agent_start"}'; sleep 30 ;;
    *'/slow'*) slow=1; ends=1; answer "$id" '{"disposition":"started"}'; echo '{"type":"agent_start"}' ;;
    *'"queued"'*'"steer"'*) answer "$id" '{"disposition":"queued"}' ;;
    *'"clear_queue"'*)
      if [ -n "$slow" ]; then
        slow=; sleep 2.5; answer "$id" '{"steering":["queued"],"followUp":[]}'
      else answer "$id" '{"steering":[],"followUp":[]}'; fi ;;
    *'/crash'*) answer "$id" '{"disposition":"started"}'; echo '{"type":"agent_start"}'; sleep 3; exit 1 ;;
    *'/long'*) answer "$id" '{"disposition":"started"}'; echo '{"type":"agent_start"}' ;;
    *'/hook'*)
      hooked=$id
      echo '{"type":"extension_ui_request","id":"hook-1","method":"input","title":"Send this?"}' ;;
    *'"hook-1"'*) refuse "$hooked" 'Not now' ;;
    *'/busy'*)
      case "$line" in
        *'"streamingBehavior":"followUp"'*) answer "$id" '{"disposition":"queued"}' ;;
        *) refuse "$id" 'Agent is already processing' ;;
      esac ;;
    *'"compact"'*)
      compacting=$id
      echo '{"type":"compaction_start","reason":"manual"}' ;;
    *'"prompt"'*)
      echo '{"type":"agent_start"}'; answer "$id" '{"disposition":"started"}'
      echo '{"type":"agent_settled"}' ;;
    *'"abort"'*)
      if [ -n "$compacting" ]; then refuse "$compacting" 'Compaction cancelled'; compacting=; fi
      answer "$id" null
      if [ -n "$ends" ]; then echo '{"type":"agent_settled"}'; fi ;;
  esac
done
"#;

fn session() -> (PiSession, EventStream) {
    let (process, records) = PiProcess::spawn(&Launch {
        program: "/bin/sh".into(),
        args: vec!["-c".into(), PI.into()],
        cwd: std::env::temp_dir(),
        env_remove: Vec::new(),
    })
    .expect("spawn sh");
    let key = SessionKey {
        provider: ProviderId::new("pi").unwrap(),
        session: ProviderSessionId::new("session").unwrap(),
    };
    let inner = Arc::new(SessionInner::new(
        key,
        process,
        Mapper::new(None),
        None,
        None,
    ));
    pump(inner.clone(), records);
    let session = PiSession { inner };
    let events = session.events();
    (session, events)
}

fn input(text: &str) -> Input {
    let mut content = InputContent::text(text);
    content.native_command = true;
    Input {
        id: InputId::new(text).unwrap(),
        content,
        origin: Origin::Owner { user: UserId(1) },
        delivery: Delivery::Turn,
    }
}

fn steer(text: &str, turn: TurnId) -> Input {
    Input {
        delivery: Delivery::Steer {
            expected_turn: turn,
            priority: SteerPriority::Next,
        },
        ..input(text)
    }
}

fn started(receipt: InputReceipt) -> TurnId {
    match receipt.disposition {
        InputDisposition::Started { turn } => turn,
        other => panic!("expected a turn, got {other:?}"),
    }
}

/// What the bridge asks before it sends a message into a running turn.
fn takes_messages(session: &PiSession) -> bool {
    session
        .availability()
        .delivery(DeliveryKind::SteerNext)
        .is_supported()
}

async fn answer(session: &PiSession, interaction: InteractionId, value: &str) {
    session
        .control(Op::Answer {
            interaction,
            response: InteractionResponse::Answers {
                answers: vec![FieldAnswer {
                    field: FieldId::new(DIALOG_FIELD).unwrap(),
                    values: vec![value.into()],
                }],
            },
            by: UserId(1),
        })
        .await
        .expect("answered");
}

async fn reaches(events: &mut EventStream, wanted: RunState) {
    while !matches!(next(events).await, Event::State { state } if state == wanted) {}
}

async fn asked(events: &mut EventStream) -> inline_agent_bridge::harness::Interaction {
    loop {
        if let Event::Interaction(interaction) = next(events).await {
            return interaction;
        }
    }
}

async fn next(events: &mut EventStream) -> Event {
    tokio::time::timeout(Duration::from_secs(10), events.next())
        .await
        .expect("event timed out")
        .expect("stream ended")
        .event
}

async fn completed(events: &mut EventStream) -> (TurnOutcome, Vec<InputId>) {
    loop {
        if let Event::Turn {
            phase:
                TurnPhase::Completed {
                    outcome,
                    inputs_consumed,
                    ..
                },
            ..
        } = next(events).await
        {
            return (outcome, inputs_consumed);
        }
    }
}

#[tokio::test]
async fn a_command_that_asks_shows_its_question_in_its_turn_and_takes_the_answer() {
    let (session, mut events) = session();
    let receipt = session.send(input("/ask")).await.expect("accepted");
    let turn = started(receipt);
    assert!(matches!(
        next(&mut events).await,
        Event::Turn { turn: started, phase: TurnPhase::Started { inputs } }
            if started == turn && inputs == [InputId::new("/ask").unwrap()]
    ));
    let asked = asked(&mut events).await;
    assert_eq!(asked.turn, Some(turn));
    // The command runs without the agent: a message now would stay unread.
    assert!(!takes_messages(&session));
    answer(&session, asked.id, "main").await;
    assert_eq!(
        completed(&mut events).await,
        (TurnOutcome::Completed, vec![InputId::new("/ask").unwrap()])
    );
    assert!(session.live_work().is_idle());
    assert!(takes_messages(&session));
}

#[tokio::test]
async fn a_message_joins_a_command_that_runs_the_agent() {
    let (session, _events) = session();
    session.send(input("/long")).await.expect("accepted");
    assert!(takes_messages(&session));
}

#[tokio::test]
async fn a_message_hook_can_ask_and_then_refuse() {
    let (session, mut events) = session();
    let turn = started(session.send(input("/long")).await.expect("accepted"));
    let receipt = session
        .send(steer("/hook", turn.clone()))
        .await
        .expect("accepted");
    assert_eq!(receipt.disposition, InputDisposition::Steered { turn });
    let asked = asked(&mut events).await;
    answer(&session, asked.id, "no").await;
    loop {
        if let Event::Input { id, fact } = next(&mut events).await {
            assert_eq!(id, InputId::new("/hook").unwrap());
            assert_eq!(
                fact,
                InputFact::Rejected {
                    reason: "Not now".into()
                }
            );
            break;
        }
    }
}

#[tokio::test]
async fn a_prompt_waits_behind_a_run_pi_started() {
    let (session, _events) = session();
    let receipt = session.send(input("/busy")).await.expect("accepted");
    assert!(matches!(
        receipt.disposition,
        InputDisposition::Queued { entry: Some(_) }
    ));
}

#[tokio::test]
async fn a_stopped_compaction_is_not_a_failure() {
    let (session, mut events) = session();
    session.control(Op::Compact).await.expect("started");
    assert!(!takes_messages(&session));
    // Pi has begun, so Stop makes it refuse the compaction.
    while !matches!(next(&mut events).await, Event::Notice { .. }) {}
    session
        .control(Op::Interrupt {
            cancel_queued: false,
        })
        .await
        .expect("stopped");
    assert_eq!(completed(&mut events).await.0, TurnOutcome::Interrupted);
    assert!(takes_messages(&session));
    // Pi was not closed for it.
    session
        .send(input("still here"))
        .await
        .expect("Pi still runs");
}

#[tokio::test]
async fn stop_ends_a_command_that_waits_on_its_question() {
    let (session, mut events) = session();
    session.send(input("/ask")).await.expect("accepted");
    session
        .control(Op::Interrupt {
            cancel_queued: false,
        })
        .await
        .expect("stopped");
    assert!(session.live_work().is_idle());
    completed(&mut events).await;
    session
        .send(input("still here"))
        .await
        .expect("Pi still runs");
}

#[tokio::test]
async fn a_refused_prompt_shows_no_turn() {
    let (session, mut events) = session();
    assert!(matches!(
        session.send(input("/refused")).await,
        Err(SendError::Rejected(reason)) if reason == "No such model"
    ));
    assert!(session.live_work().is_idle());
    session.send(input("hello")).await.expect("accepted");
    assert!(matches!(
        next(&mut events).await,
        Event::Turn { phase: TurnPhase::Started { inputs }, .. }
            if inputs == [InputId::new("hello").unwrap()]
    ));
    assert_eq!(completed(&mut events).await.0, TurnOutcome::Completed);
}

#[tokio::test]
async fn a_message_never_runs_on_the_model_picked_before() {
    let (session, mut events) = session();
    let pick = |model: &str| {
        session.control(Op::Settings {
            change: inline_agent_bridge::harness::SettingsChange {
                model: Some(model.to_owned()),
                ..Default::default()
            },
            scope: SettingsScope::Thread,
        })
    };
    pick("x/good").await.expect("picked");
    pick("x/gone").await.expect_err("refused");
    pick("x/good").await.expect("picked");
    session.send(input("hello")).await.expect("accepted");
    completed(&mut events).await;
    pick("x/gone").await.expect_err("refused");
    assert!(matches!(
        session.send(input("hello")).await,
        Err(SendError::Rejected(reason)) if reason == "Model not found: x/gone"
    ));
    // The next message opens a new Pi, which may know the model.
    reaches(&mut events, RunState::Released).await;
}

/// Pi keeps the last level when only its model changes.
#[tokio::test]
async fn a_model_without_a_level_goes_to_its_usual_one() {
    let (session, _events) = session();
    for (effort, level) in [(Some("high"), "high"), (None, "medium")] {
        let change = inline_agent_bridge::harness::SettingsChange {
            model: Some("x/good".to_owned()),
            effort: effort.map(str::to_owned),
            ..Default::default()
        };
        let scope = SettingsScope::Thread;
        let picked = session.control(Op::Settings { change, scope }).await;
        picked.expect("picked");
        let state = session.request("get_state", json!({}), COMMAND_TIMEOUT);
        assert_eq!(state.await.expect("state")["thinkingLevel"], level);
    }
}

#[tokio::test]
async fn a_pi_that_dies_before_it_takes_a_prompt_fails_the_send_alone() {
    let (session, mut events) = session();
    // Pi is up, so a slow start can't use up the wait for the answer.
    session.send(input("hello")).await.expect("accepted");
    completed(&mut events).await;
    let started = std::time::Instant::now();
    let sent = session.send(input("/exit")).await;
    assert!(
        matches!(sent, Err(SendError::Driver(DriverError::Unavailable(_)))),
        "{sent:?} after {:?}",
        started.elapsed()
    );
    // The bridge tells the person that Pi stopped by itself.
    reaches(&mut events, RunState::Offline).await;
}

#[tokio::test]
async fn stop_closes_a_pi_that_does_not_stop() {
    let (session, mut events) = session();
    let turn = started(session.send(input("/stuck")).await.expect("accepted"));
    session
        .send(steer("are you stuck?", turn))
        .await
        .expect("accepted");
    let asked = std::time::Instant::now();
    session
        .control(Op::Interrupt {
            cancel_queued: false,
        })
        .await
        .expect("stopped");
    // Not a command's whole wait for the queue. `sleep` holds the output open
    // for some seconds after `sh` is gone.
    assert!(asked.elapsed() < Duration::from_secs(20));
    // The message Pi never read is reported, the one it ran is not.
    let mut cancelled = Vec::new();
    let outcome = loop {
        match next(&mut events).await {
            Event::Input {
                id,
                fact: InputFact::Cancelled,
            } => cancelled.push(id),
            Event::Turn {
                phase: TurnPhase::Completed { outcome, .. },
                ..
            } => break outcome,
            _ => {}
        }
    };
    assert_eq!(cancelled, [InputId::new("are you stuck?").unwrap()]);
    assert_eq!(outcome, TurnOutcome::Interrupted);
    reaches(&mut events, RunState::Released).await;
    assert!(session.live_work().is_idle());
}

/// Pi empties its queue only after Stop has gone on without its answer. A
/// message that an extension's hook still holds is not in it: given back, it
/// would run twice.
#[tokio::test]
async fn a_message_a_slow_pi_gave_back_waits_again() {
    let (session, mut events) = session();
    let turn = started(session.send(input("/slow")).await.expect("accepted"));
    for text in ["queued", "held by a hook"] {
        let sent = session.send(steer(text, turn.clone())).await;
        sent.expect("accepted");
    }
    let stop = Op::Interrupt {
        cancel_queued: false,
    };
    session.control(stop).await.expect("stopped");
    let mut facts = Vec::new();
    let quiet = Duration::from_millis(300);
    while let Ok(Some(envelope)) = tokio::time::timeout(quiet, events.next()).await {
        if let Event::Input { id, fact } = envelope.event
            && id.as_str() != "/slow"
        {
            facts.push((id.to_string(), fact));
        }
    }
    assert_eq!(facts, [("queued".to_owned(), InputFact::Unread)]);
}

/// A message Pi took but had not read when it died is lost with it, so its
/// sender hears. The turn that ran is reported by itself.
#[tokio::test]
async fn a_message_pi_never_read_is_reported_when_pi_dies() {
    let (session, mut events) = session();
    let turn = started(session.send(input("/crash")).await.expect("accepted"));
    session
        .send(steer("and this?", turn))
        .await
        .expect("accepted");
    let mut cancelled = Vec::new();
    let outcome = loop {
        match next(&mut events).await {
            Event::Input {
                id,
                fact: InputFact::Cancelled,
            } => cancelled.push(id),
            Event::Turn {
                phase: TurnPhase::Completed { outcome, .. },
                ..
            } => break outcome,
            _ => {}
        }
    };
    assert_eq!(cancelled, [InputId::new("and this?").unwrap()]);
    assert_eq!(outcome, TurnOutcome::ConnectionLost);
    reaches(&mut events, RunState::Offline).await;
}

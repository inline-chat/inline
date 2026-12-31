//! A signed-out agent is signed in from its chat with the owner, and what
//! waited goes on.

use super::*;
use crate::bridge::v2::sign_in::Program;
use inline_agent_bridge::TurnOutcome::{AuthenticationRequired, Completed, Interrupted};
use inline_client::{FormFieldValue, FormValue};

const GOES_ON: &str = "You were signed out and are signed in again.";
const OUT: &str = "Fault is signed out on faults";

/// What `claude auth login` 2.1.356 prints. It takes the code `right#one`.
const CLAUDE: &str = r#"
[ "$*" = "auth login" ] || exit 9
printf 'Opening browser to sign in\342\200\246\nIf the browser did not open, visit:\n'
printf 'https://claude.ai/oauth/authorize?code=true\nPaste code here if prompted > '
while read -r code; do
  [ "$code" = "right#one" ] && echo "Login successful." && exit 0
  echo "That doesn't look like the full code. Copy all of it."
done
exit 1"#;

/// What `codex app-server` 0.181 answers, until `$0.in` exists. It goes on
/// running after that.
const CODEX: &str = r#"
[ "$*" = "app-server" ] || exit 9
while read -r line; do case "$line" in
  *'"id":1,'*) echo '{"id":1,"result":{"userAgent":"codex"}}' ;;
  *'"chatgptDeviceCode"'*) echo '{"method":"warning","params":{"message":"no"}}'
    printf '{"id":2,"result":{"type":"chatgptDeviceCode","loginId":"one",'
    echo '"verificationUrl":"https://auth.openai.com/codex/device","userCode":"AB12-CD345"}}'
    while [ ! -e "$0.in" ]; do sleep 0.05; done
    echo '{"method":"account/login/completed","params":{"loginId":"one","success":true,"error":null}}' ;;
esac; done"#;

struct Bridge {
    backend: inline_client::InMemoryBackend,
    posted: Arc<Mutex<Posted>>,
    harness: Arc<FakeHarness>,
    ledger: Ledger,
    program: std::path::PathBuf,
    _stop: oneshot::Sender<()>,
    _cleanup: Cleanup,
}

/// The agent refused the turn for message 800: it is signed out.
async fn signed_out(kind: Program, script: &str, dm: i64) -> Bridge {
    use std::os::unix::fs::PermissionsExt as _;
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, mut cleanup) =
        session_fixture_on(false, true, true, backend.clone());
    let program = cleanup.dir.join("agent");
    std::fs::write(&program, format!("#!/bin/sh{script}\n")).unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o700)).unwrap();
    let agent = Arc::get_mut(&mut runtime.agent).unwrap();
    agent.dm_chat_id = dm;
    *agent.sign_in.program.lock().unwrap() = Some((kind, program.clone()));
    runtime.agent.names.remember(1, "Owner".into()).await;
    let ledger = Ledger::open(&cleanup.dir.join("ledger.sqlite")).unwrap();
    let stop = run_loop(runtime, &mut cleanup).await;
    backend.push_event_batch(vec![typed(9, 800, "start")]);
    until(|| live(&harness)).await;
    turn_started(&harness, &input_id(2, 9, 800, "direct"));
    // What it runs on still has the old sign-in, so it is closed after.
    *harness.session.last_words.lock().unwrap() = Some("Bye".to_owned());
    finish(&harness, AuthenticationRequired);
    Bridge {
        backend,
        posted,
        harness,
        ledger,
        program,
        _stop: stop,
        _cleanup: cleanup,
    }
}

impl Bridge {
    fn saying(&self, text: &str) -> Option<i64> {
        let posted = self.posted.lock().unwrap();
        let found = posted.messages.iter().find(|(_, it)| it.contains(text));
        found.map(|(message, _)| *message)
    }

    async fn says(&self, text: &str) -> i64 {
        until(|| self.saying(text).is_some()).await;
        self.saying(text).unwrap()
    }

    fn buttons(&self, message: i64) -> Vec<(String, String)> {
        let posted = self.posted.lock().unwrap();
        let buttons = posted.buttons.get(&message).cloned().unwrap_or_default();
        let read = |data| String::from_utf8(data).unwrap();
        buttons
            .into_iter()
            .map(|(label, data)| (label, read(data)))
            .collect()
    }

    fn form(&self, message: i64) -> Option<String> {
        let posted = self.posted.lock().unwrap();
        let shown = posted.blocks.get(&message)?.as_ref()?;
        shown.blocks.iter().find_map(|block| match &block.kind {
            Some(proto::block::Kind::Form(form)) => Some(form.form_id.clone()),
            _ => None,
        })
    }

    fn submit(&self, card: i64, actor: i64, code: &str) {
        self.backend
            .push_event_batch(vec![ClientEvent::MessageFormSubmitted {
                interaction_id: InlineId::new(1),
                chat_id: InlineId::new(9),
                message_id: InlineId::new(card),
                actor_user_id: InlineId::new(actor),
                form_id: self.form(card).unwrap_or("sign-in:0".into()),
                values: vec![FormValue {
                    field_id: "code".into(),
                    value: Some(FormFieldValue::Text(code.into())),
                }],
            }]);
    }

    fn press(&self, card: i64, actor: i64) {
        let press = pressed(&self.posted, card, actor);
        self.backend.push_event_batch(vec![press]);
    }
}

#[tokio::test]
async fn claude_takes_the_code_from_its_page_and_the_work_goes_on() {
    let bridge = signed_out(Program::Claude, CLAUDE, 9).await;
    let card = bridge.says(OUT).await;
    assert_eq!(bridge.buttons(card)[0].0, "Sign in");
    // Nobody but the owner says whose account it uses.
    bridge.press(card, 77);
    bridge.press(card, 1);
    until(|| bridge.form(card).is_some()).await;
    let open = &bridge.buttons(card)[0];
    let page = "https://claude.ai/oauth/authorize?code=true";
    assert_eq!(
        (open.0.as_str(), open.1.as_str()),
        ("Open sign-in page", page)
    );
    let first = bridge.form(card);
    bridge.submit(card, 77, "right#one");
    bridge.submit(card, 1, "right");
    bridge.says("That doesn't look like the full code.").await;
    // A form goes out once, so a wrong code gets a new one.
    assert_ne!(bridge.form(card), first);
    assert_eq!(texts(&bridge.harness), ["start"]);
    bridge.submit(card, 1, "right#one");
    until(|| texts(&bridge.harness).len() == 2).await;
    assert_eq!(bridge.saying("Signed in to Fault on faults."), Some(card));
    assert!(texts(&bridge.harness)[1].starts_with(GOES_ON));
    assert_eq!(bridge.harness.opened.lock().unwrap().len(), 2);
    assert_eq!(bridge.ledger.signed_out(9).unwrap(), None);
    // The code is nowhere in the chat.
    let posted = bridge.posted.lock().unwrap();
    assert!(!posted.edits.iter().any(|edit| edit.contains("right#one")));
}

#[tokio::test]
async fn codex_shows_a_code_and_hears_of_it_by_itself() {
    let bridge = signed_out(Program::Codex, CODEX, 9).await;
    let card = bridge.says(OUT).await;
    bridge.press(card, 1);
    bridge.says("Open the page and enter this code:").await;
    let page = "https://auth.openai.com/codex/device";
    let buttons = [("Open sign-in page", page), ("Copy code", "AB12-CD345")];
    until(|| bridge.buttons(card).len() == 2).await;
    let shown = bridge.buttons(card);
    for ((label, does), (shown, opens)) in buttons.iter().zip(&shown) {
        assert_eq!((*label, *does), (shown.as_str(), opens.as_str()));
    }
    std::fs::write(bridge.program.with_extension("in"), "").unwrap();
    until(|| texts(&bridge.harness).len() == 2).await;
    assert_eq!(bridge.saying("Signed in to Fault on faults."), Some(card));
}

/// Elsewhere the thread only says so and leads to the card.
#[tokio::test]
async fn a_thread_leads_to_the_one_card_and_goes_on_after_it() {
    let bridge = signed_out(Program::Codex, CODEX, 5).await;
    let line = bridge.says("once its owner signs in").await;
    let card = bridge.saying("Sign in here").unwrap();
    assert_eq!(
        bridge.buttons(line),
        [("Sign in".to_owned(), card.to_string())]
    );
    // Refused again: no second line, and no second card.
    bridge
        .backend
        .push_event_batch(vec![typed(9, 801, "and now?")]);
    until(|| texts(&bridge.harness).len() == 2).await;
    turn_started(&bridge.harness, &input_id(2, 9, 801, "direct"));
    finish(&bridge.harness, AuthenticationRequired);
    bridge.says("still signed out").await;
    assert_eq!(bridge.posted.lock().unwrap().containing(OUT), 2);
    std::fs::write(bridge.program.with_extension("in"), "").unwrap();
    bridge.press(card, 1);
    until(|| texts(&bridge.harness).len() == 3).await;
    assert_eq!(bridge.saying("Fault is signed in again."), Some(line));
}

#[tokio::test]
async fn a_stopped_thread_does_not_go_on_after_the_sign_in() {
    let bridge = signed_out(Program::Codex, CODEX, 9).await;
    let card = bridge.says(OUT).await;
    bridge.backend.push_event_batch(vec![command(802, "/stop")]);
    bridge.says("won't go on here by itself").await;
    std::fs::write(bridge.program.with_extension("in"), "").unwrap();
    bridge.press(card, 1);
    bridge.says("Signed in to Fault on faults.").await;
    until(|| bridge.ledger.signed_out(9).unwrap().is_none()).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(texts(&bridge.harness), ["start"]);
}

/// Signed in at the computer: the next message shows it.
#[tokio::test]
async fn a_turn_that_works_closes_the_card() {
    let bridge = signed_out(Program::Claude, CLAUDE, 9).await;
    let card = bridge.says(OUT).await;
    // The code of a page that is gone.
    bridge.submit(card, 1, "right#one");
    bridge.says("That sign-in ended.").await;
    bridge
        .backend
        .push_event_batch(vec![typed(9, 801, "again")]);
    until(|| texts(&bridge.harness).len() == 2).await;
    turn_started(&bridge.harness, &input_id(2, 9, 801, "direct"));
    finish(&bridge.harness, Completed);
    bridge.says("Signed in to Fault on faults.").await;
    assert_eq!(bridge.ledger.signed_out(9).unwrap(), None);
    assert_eq!(texts(&bridge.harness).len(), 2);
}

/// The program that can't start, or says no, is on the card in its words.
#[tokio::test]
async fn a_sign_in_that_fails_says_why_and_can_be_tried_again() {
    let script = r#"
echo '{"id":2,"error":{"code":-32600,"message":"Device sign-in is off for this account."}}'
sleep 5"#;
    let bridge = signed_out(Program::Codex, script, 9).await;
    let card = bridge.says(OUT).await;
    bridge.press(card, 1);
    let why = "That didn't work: Device sign-in is off for this account.";
    assert_eq!(bridge.says(why).await, card);
    until(|| bridge.buttons(card).len() == 1).await;
    // Typed, the card comes again at the end of the chat.
    bridge
        .backend
        .push_event_batch(vec![command(803, "/login")]);
    until(|| bridge.buttons(card).is_empty()).await;
    let posted = bridge.posted.lock().unwrap();
    assert_ne!(posted.card().0, card);
}

/// A session at work goes on with the account it began with. Once its turn is
/// over the next message opens it anew, also one that waited.
#[tokio::test]
async fn a_session_at_work_opens_anew_for_another_account() {
    for waits in [false, true] {
        let backend = inline_client::InMemoryBackend::new();
        let _posted = record_posts(&backend);
        let (runtime, harness, mut cleanup) =
            session_fixture_on(false, true, true, backend.clone());
        let agent = runtime.agent.clone();
        let _stop = run_loop(runtime, &mut cleanup).await;
        backend.push_event_batch(vec![typed(9, 800, "start")]);
        until(|| live(&harness)).await;
        turn_started(&harness, &input_id(2, 9, 800, "direct"));
        agent.sign_in.done.send_modify(|times| *times += 1);
        if waits {
            backend.push_event_batch(vec![queued(801, "again", 1)]);
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(opened_modes(&harness).len(), 1);
        *harness.session.last_words.lock().unwrap() = Some("Bye".to_owned());
        finish(&harness, Completed);
        if !waits {
            tokio::time::sleep(Duration::from_millis(50)).await;
            backend.push_event_batch(vec![typed(9, 801, "again")]);
        }
        until(|| texts(&harness).len() == 2).await;
        assert_eq!(opened_modes(&harness).len(), 2, "{waits}");
    }
}

/// A session opened ahead of its message has the last account too: the next
/// thread doesn't start in it.
#[tokio::test(start_paused = true)]
async fn a_session_opened_ahead_is_not_used_after_a_sign_in() {
    let (runtime, harness, _cleanup) = session_fixture(false, true, true);
    let agent = runtime.agent.clone();
    let spec = || {
        let (folder, settings) = ("/a".into(), SettingsChange::default());
        agent.open_spec(21, OpenMode::Start, folder, settings, OutputMode::Detailed)
    };
    agent.spare.prepare(agent.harness.clone(), spec());
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(agent.spare.is_ready());
    *harness.session.last_words.lock().unwrap() = Some("closed".into());
    crate::bridge::v2::sign_in::signed_in(&agent, 700).await;
    assert!(agent.spare.take(&spec()).await.is_none());
    until(|| harness.session.last_words.lock().unwrap().is_none()).await;
}

/// Stop while something else runs: the work that was refused stays stopped.
#[tokio::test]
async fn stop_during_another_turn_also_ends_the_wait() {
    let bridge = signed_out(Program::Codex, CODEX, 9).await;
    let card = bridge.says(OUT).await;
    let again = typed(9, 801, "try this");
    bridge.backend.push_event_batch(vec![again]);
    until(|| texts(&bridge.harness).len() == 2).await;
    turn_started(&bridge.harness, &input_id(2, 9, 801, "direct"));
    bridge.backend.push_event_batch(vec![command(802, "/stop")]);
    until(|| bridge.harness.session.stops.lock().unwrap().len() == 1).await;
    finish(&bridge.harness, AuthenticationRequired);
    until(|| {
        let kept = bridge.ledger.signed_out(9).unwrap();
        kept.is_some_and(|it| it.stopped)
    })
    .await;
    std::fs::write(bridge.program.with_extension("in"), "").unwrap();
    bridge.press(card, 1);
    until(|| bridge.ledger.signed_out(9).unwrap().is_none()).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(texts(&bridge.harness).len(), 2);
}

/// A thread that starts over, or is let go, has nothing to go on with.
#[tokio::test]
async fn a_cleared_or_released_thread_no_longer_waits_for_the_sign_in() {
    for gone in ["/clear", "/release"] {
        let bridge = signed_out(Program::Codex, CODEX, 9).await;
        bridge.says(OUT).await;
        until(|| bridge.ledger.signed_out(9).unwrap().is_some()).await;
        bridge.backend.push_event_batch(vec![command(802, gone)]);
        until(|| bridge.ledger.signed_out(9).unwrap().is_none()).await;
    }
}

/// The agent's own command, such as `/compact`, never asks its service.
#[tokio::test]
async fn a_command_of_the_agent_does_not_count_as_signed_in() {
    let bridge = signed_out(Program::Codex, CODEX, 9).await;
    let card = bridge.says(OUT).await;
    until(|| bridge.ledger.signed_out(9).unwrap().is_some()).await;
    let turn = TurnId::new("turn-local").unwrap();
    let hub = &bridge.harness.session.hub;
    let inputs = vec![InputId::new("not-ours").unwrap()];
    hub.emit(Event::Turn {
        turn: turn.clone(),
        phase: inline_agent_bridge::harness::TurnPhase::Started { inputs },
    });
    hub.emit(completed(turn.as_str(), &[]));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(bridge.ledger.signed_out(9).unwrap().is_some());
    assert_eq!(bridge.buttons(card)[0].0, "Sign in");
}

/// The program went with the bridge, so its page and code are no good.
#[tokio::test]
async fn a_restart_leaves_no_dead_page_on_the_card() {
    let mut bridge = signed_out(Program::Codex, CODEX, 9).await;
    let card = bridge.says(OUT).await;
    bridge.press(card, 1);
    bridge.says("Open the page and enter this code:").await;
    let cleanup = &mut bridge._cleanup;
    for task in cleanup.tasks.drain(..) {
        task.abort();
    }
    let backend = inline_client::InMemoryBackend::new();
    record_posts_in(&backend, bridge.posted.clone());
    let runtime = runtime_on(cleanup, bridge.harness.clone(), backend);
    runtime.agent.names.remember(1, "Owner".into()).await;
    let _stop = run_loop(runtime, cleanup).await;
    assert_eq!(bridge.says("That sign-in ended.").await, card);
    assert_eq!(bridge.buttons(card)[0].0, "Sign in");
    let left = || bridge.ledger.default_value("sign_in_started").unwrap();
    until(|| left().is_none()).await;
}

/// `/login` while it works: another account, and a late code changes nothing.
#[tokio::test]
async fn a_sign_in_nobody_waits_for_says_what_it_is_for() {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, _cleanup) = session_fixture_on(false, true, true, backend);
    connect(&runtime).await;
    let agent = Arc::get_mut(&mut runtime.agent).unwrap();
    agent.dm_chat_id = 9;
    *agent.sign_in.program.lock().unwrap() = Some((Program::Codex, "/nowhere".into()));
    assert_eq!(runtime.login(9, 1).await, None);
    let (card, text) = {
        let posted = posted.lock().unwrap();
        let (card, text) = posted.messages.iter().next().unwrap();
        (*card, text.clone())
    };
    assert!(text.starts_with("Sign in to Fault"), "{text}");
    assert!(
        text.contains("will use the account you sign in with."),
        "{text}"
    );
    let done = "Signed in to Fault on faults.";
    crate::bridge::v2::sign_in::SignIn::answers_again(&runtime.agent).await;
    // It answers with that account already: nothing it runs has to end.
    assert!(!harness.signed_in.load(std::sync::atomic::Ordering::SeqCst));
    assert_eq!(posted.lock().unwrap().messages[&card], done);
    crate::bridge::v2::sign_in::SignIn::ended(&runtime.agent, card).await;
    assert_eq!(posted.lock().unwrap().messages[&card], done);
}

/// The first sign-in was no help, such as one without access: the second goes
/// on with the same message once more.
#[tokio::test]
async fn a_second_sign_in_goes_on_too() {
    let bridge = signed_out(Program::Claude, CLAUDE, 9).await;
    let mut card = bridge.says(OUT).await;
    for goes_on in 1..=2 {
        bridge.press(card, 1);
        until(|| bridge.form(card).is_some()).await;
        bridge.submit(card, 1, "right#one");
        until(|| texts(&bridge.harness).len() == 1 + goes_on).await;
        assert!(texts(&bridge.harness)[goes_on].starts_with(GOES_ON));
        if goes_on == 2 {
            break;
        }
        turn_started(
            &bridge.harness,
            &input_id(2, 9, 800, &format!("signed-in-{card}")),
        );
        *bridge.harness.session.last_words.lock().unwrap() = Some("Bye".to_owned());
        finish(&bridge.harness, AuthenticationRequired);
        let last = card;
        card = bridge.says(OUT).await;
        assert_ne!(card, last);
    }
}

/// Signed in while a turn runs that began before: that turn is refused, and
/// goes on by itself. Nobody is asked to sign in again.
#[tokio::test]
async fn a_turn_from_before_the_sign_in_goes_on_after_it() {
    let bridge = signed_out(Program::Claude, CLAUDE, 9).await;
    let card = bridge.says(OUT).await;
    bridge.press(card, 1);
    until(|| bridge.form(card).is_some()).await;
    bridge
        .backend
        .push_event_batch(vec![typed(9, 801, "try again")]);
    until(|| texts(&bridge.harness).len() == 2).await;
    turn_started(&bridge.harness, &input_id(2, 9, 801, "direct"));
    bridge.submit(card, 1, "right#one");
    bridge.says("Signed in to Fault on faults.").await;
    until(|| bridge.ledger.signed_out(9).unwrap().is_none()).await;
    assert_eq!(texts(&bridge.harness).len(), 2);
    let opened = opened_modes(&bridge.harness).len();
    *bridge.harness.session.last_words.lock().unwrap() = Some("Bye".to_owned());
    finish(&bridge.harness, AuthenticationRequired);
    until(|| texts(&bridge.harness).len() == 3).await;
    assert!(texts(&bridge.harness)[2].starts_with(GOES_ON));
    assert_eq!(opened_modes(&bridge.harness).len(), opened + 1);
    assert_eq!(bridge.saying(OUT), None);
}

/// The same turn, with a message that waited for it. That one runs first, and
/// whoever stops it, lets the thread go or is signed out again there has the
/// refused turn stopped, let go or waiting too.
#[tokio::test]
async fn what_ends_the_next_turn_also_ends_the_refused_one() {
    for ends in ["/stop", "/release", "signed out"] {
        let bridge = signed_out(Program::Claude, CLAUDE, 9).await;
        let card = bridge.says(OUT).await;
        bridge.press(card, 1);
        until(|| bridge.form(card).is_some()).await;
        let again = typed(9, 801, "try again");
        bridge.backend.push_event_batch(vec![again]);
        until(|| texts(&bridge.harness).len() == 2).await;
        turn_started(&bridge.harness, &input_id(2, 9, 801, "direct"));
        let next = queued(802, "next", 1);
        bridge.backend.push_event_batch(vec![next]);
        until(|| state_of(&bridge.ledger, 802) == Some(InputState::Pending)).await;
        bridge.submit(card, 1, "right#one");
        until(|| bridge.ledger.signed_out(9).unwrap().is_none()).await;
        *bridge.harness.session.last_words.lock().unwrap() = Some("Bye".to_owned());
        finish(&bridge.harness, AuthenticationRequired);
        until(|| texts(&bridge.harness).len() == 3).await;
        assert_eq!(texts(&bridge.harness)[2], "next");
        turn_started(&bridge.harness, &input_id(2, 9, 802, "direct"));
        if ends == "signed out" {
            finish(&bridge.harness, AuthenticationRequired);
            until(|| bridge.ledger.signed_out(9).unwrap().is_some()).await;
        } else if ends == "/stop" {
            bridge.backend.push_event_batch(vec![command(803, ends)]);
            until(|| !bridge.harness.session.stops.lock().unwrap().is_empty()).await;
            finish(&bridge.harness, Interrupted);
        } else {
            *bridge.harness.session.last_words.lock().unwrap() = Some("Bye".to_owned());
            bridge.backend.push_event_batch(vec![command(803, ends)]);
            bridge.says("is released").await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(texts(&bridge.harness).len(), 3, "{ends}");
    }
}

/// Stopped, it doesn't go on by itself, and the next message has the new
/// sign-in.
#[tokio::test]
async fn after_the_sign_in_a_stopped_thread_opens_anew() {
    let bridge = signed_out(Program::Codex, CODEX, 9).await;
    let card = bridge.says(OUT).await;
    bridge.backend.push_event_batch(vec![command(802, "/stop")]);
    bridge.says("won't go on here by itself").await;
    std::fs::write(bridge.program.with_extension("in"), "").unwrap();
    bridge.press(card, 1);
    until(|| bridge.ledger.signed_out(9).unwrap().is_none()).await;
    bridge.backend.push_event_batch(vec![typed(9, 803, "now")]);
    until(|| texts(&bridge.harness).len() == 2).await;
    assert_eq!(opened_modes(&bridge.harness).len(), 2);
}

/// What the old session left running would keep it open.
#[tokio::test]
async fn background_work_does_not_keep_the_old_sign_in() {
    let bridge = signed_out(Program::Codex, CODEX, 9).await;
    let card = bridge.says(OUT).await;
    let left = vec!["Every hour".to_owned()];
    *bridge.harness.session.wakeups.lock().unwrap() = left;
    std::fs::write(bridge.program.with_extension("in"), "").unwrap();
    bridge.press(card, 1);
    until(|| texts(&bridge.harness).len() == 2).await;
    assert_eq!(opened_modes(&bridge.harness).len(), 2);
    assert!(texts(&bridge.harness)[1].contains("left running in the background was stopped"));
}

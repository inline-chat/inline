//! A key the agent asks for goes from a private field into a file, and
//! nowhere else.

use super::*;
use crate::bridge::v2::secrets;
use inline_client::{FormFieldValue, FormValue};
use proto::block::Kind;

const KEY: &str = "vc-7f3a-the-key";

fn wants() -> Value {
    json!({
        "label": "Vercel token",
        "reason": "To deploy the preview.",
        "url": "https://vercel.com/account/tokens",
        "fields": [{"name": "VERCEL_TOKEN", "label": "Token"}],
    })
}

fn submitted(actor: i64, value: Option<&str>) -> ClientEvent {
    ClientEvent::MessageFormSubmitted {
        interaction_id: InlineId::new(1),
        chat_id: InlineId::new(9),
        message_id: InlineId::new(42),
        actor_user_id: InlineId::new(actor),
        form_id: "secret".into(),
        values: vec![FormValue {
            field_id: "VERCEL_TOKEN".into(),
            value: value.map(|value| FormFieldValue::Text(value.into())),
        }],
    }
}

/// The DM with the card open as message 42.
async fn asked() -> (Runtime, Arc<Mutex<Posted>>, Arc<FakeHarness>, Cleanup) {
    let backend = inline_client::InMemoryBackend::new();
    let posted = record_posts(&backend);
    let (mut runtime, harness, cleanup) = session_fixture_on(false, true, true, backend);
    connect(&runtime).await;
    runtime.agent.names.remember(1, "Owner".into()).await;
    let card = secrets::card(&wants(), "Fault", false).unwrap();
    runtime.cards.insert((9, 42), card);
    (runtime, posted, harness, cleanup)
}

fn saved_files(runtime: &Runtime) -> Vec<std::path::PathBuf> {
    let files = std::fs::read_dir(runtime.secrets_dir());
    let files = files.into_iter().flatten().flatten();
    files.map(|file| file.path()).collect()
}

#[test]
fn the_card_says_who_can_read_the_key_and_only_the_owner_fills_it_in() {
    let card = secrets::card(&wants(), "Claude", false).unwrap();
    assert!(card.text.starts_with("Vercel token"), "{}", card.text);
    // Only for an app that draws no form.
    let reason = match &card.blocks[1].kind {
        Some(Kind::Paragraph(text)) => text.offset as usize,
        other => panic!("{other:?}"),
    };
    let between: String = card.text.chars().take(reason).collect();
    assert!(between.contains("Don't reply with the key."), "{between}");
    for part in ["To deploy the preview.", "Open vercel.com", "for 24 hours."] {
        assert!(card.text.contains(part), "{}", card.text);
    }
    assert!(!card.text.contains("anyone"));
    let shared = secrets::card(&wants(), "Claude", true).unwrap();
    assert!(shared.text.contains("anyone who can use Claude here"));
    let form = card.blocks.iter().find_map(|block| match &block.kind {
        Some(Kind::Form(form)) => Some(form),
        _ => None,
    });
    let form = form.unwrap();
    let owner = proto::AgentGrantRequirement::Owner as i32;
    assert_eq!(form.required_grant, owner);
    let Some(proto::block_form_field::Kind::Text(field)) = &form.fields[0].kind else {
        panic!("{form:?}");
    };
    assert_eq!(field.kind(), proto::block_form_text::Kind::Secret);
    let decline = &secrets::buttons().unwrap().rows[0].actions[0];
    assert_eq!(decline.required_grant, owner);
    // Names go into a command, and only a web page may be opened.
    for (key, wrong) in [
        ("fields", json!([{"name": "$(rm)"}])),
        ("fields", json!([])),
        ("url", json!("http://vercel.com")),
        ("url", json!("https://me@vercel.com")),
        ("label", json!(" ")),
    ] {
        let mut asks = wants();
        asks[key] = wrong;
        assert!(secrets::card(&asks, "Claude", false).is_err(), "{asks}");
    }
}

#[tokio::test]
async fn a_key_goes_into_a_private_file_and_nowhere_else() {
    let (mut runtime, posted, harness, mut cleanup) = asked().await;
    let submit = submitted(1, Some(&format!("{KEY}\r\n")));
    runtime.handle(&submit).await.unwrap();
    until(|| texts(&harness).len() == 1).await;
    let files = saved_files(&runtime);
    assert_eq!(files.len(), 1);
    assert_eq!(std::fs::read_to_string(&files[0]).unwrap(), KEY);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = |path: &std::path::Path| path.metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&files[0]), 0o600);
        assert_eq!(mode(&runtime.secrets_dir()), 0o700);
    }
    let told = texts(&harness).remove(0);
    assert!(told.contains(&files[0].display().to_string()), "{told}");
    assert!(told.contains("VERCEL_TOKEN"), "{told}");
    until(|| {
        let posted = posted.lock().unwrap();
        posted
            .edits
            .iter()
            .any(|edit| edit.contains("Saved on the computer"))
    })
    .await;
    // An agent that writes it down, or a command that prints it, shows none.
    harness
        .session
        .hub
        .emit(said("m1", &format!("I used {KEY}.")));
    finish(&harness, inline_agent_bridge::TurnOutcome::Completed);
    until(|| posted.lock().unwrap().containing("I used [redacted].") > 0).await;
    // Not in the chat, not in what the agent reads, not in the bridge's file.
    {
        let seen = posted.lock().unwrap();
        let mut said = seen.edits.iter().chain(seen.messages.values());
        assert!(!said.any(|text| text.contains(KEY)));
    }
    assert!(!format!("{:?}", received(&harness)).contains(KEY));
    for file in std::fs::read_dir(&cleanup.dir).unwrap().flatten() {
        if file.file_type().unwrap().is_file() {
            let bytes = std::fs::read(file.path()).unwrap();
            let found = bytes.windows(KEY.len()).any(|part| part == KEY.as_bytes());
            assert!(!found, "{}", file.path().display());
        }
    }
    // Sent twice: the first one counts.
    runtime.handle(&submit).await.unwrap();
    assert_eq!(saved_files(&runtime).len(), 1);
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn a_declined_key_is_not_asked_for_again() {
    let (mut runtime, posted, harness, mut cleanup) = asked().await;
    runtime.on_secret(1, 9, 42, 1, None).await;
    until(|| texts(&harness).len() == 1).await;
    assert_eq!(texts(&harness), [secrets::DECLINED]);
    let declined = |posted: &Posted| posted.edits.iter().any(|edit| edit.contains("Declined"));
    assert!(declined(&posted.lock().unwrap()));
    assert!(saved_files(&runtime).is_empty());
    cleanup.tasks.push(runtime.works.remove(&9).unwrap().task);
}

#[tokio::test]
async fn only_the_owner_answers_and_a_lost_key_is_asked_for_again() {
    let (mut runtime, posted, harness, _cleanup) = asked().await;
    runtime.handle(&submitted(3, Some(KEY))).await.unwrap();
    assert!(saved_files(&runtime).is_empty());
    assert!(posted.lock().unwrap().edits.is_empty());
    // Pressed while the bridge was away: Inline kept no copy.
    runtime.handle(&submitted(1, None)).await.unwrap();
    assert!(texts(&harness).is_empty());
    let edits = posted.lock().unwrap().edits.clone();
    assert!(edits[0].contains(secrets::NOT_RECEIVED), "{edits:?}");
    let again = secrets::asked_again(secrets::card(&wants(), "Fault", false).unwrap(), "Again.");
    assert_eq!(secrets::asked(&again), [("VERCEL_TOKEN".to_owned(), true)]);
    // It can still be answered.
    runtime.handle(&submitted(1, Some(KEY))).await.unwrap();
    until(|| texts(&harness).len() == 1).await;
}

#[test]
fn a_key_goes_after_a_day() {
    let folder = tempfile::tempdir().unwrap();
    let values = [FormValue {
        field_id: "KEY".into(),
        value: Some(FormFieldValue::Text(KEY.into())),
    }];
    let saved = secrets::save(folder.path(), &[("KEY".to_owned(), true)], &values);
    let path = saved.unwrap().unwrap().remove(0).1;
    let after = |hours: u64| std::time::SystemTime::now() + Duration::from_secs(hours * 3600);
    secrets::sweep(folder.path(), after(23));
    assert!(path.exists());
    secrets::sweep(folder.path(), after(25));
    assert!(!path.exists());
}

/// A space can belong to a password, and a passphrase can be left empty.
/// Leaving the new folder out of backups took eleven seconds, and every agent stood still for it.
#[test]
fn the_first_key_on_a_computer_is_saved_at_once() {
    let folder = tempfile::tempdir().unwrap();
    let values = [FormValue {
        field_id: "KEY".into(),
        value: Some(FormFieldValue::Text("x".into())),
    }];
    let started = std::time::Instant::now();
    let saved = secrets::save(
        &folder.path().join("new"),
        &[("KEY".to_owned(), true)],
        &values,
    );
    assert!(saved.unwrap().is_some());
    assert!(started.elapsed() < std::time::Duration::from_secs(2));
}

#[test]
fn a_value_is_kept_as_typed_and_an_optional_one_can_be_left_out() {
    let asks = json!({
        "label": "Mail server",
        "fields": [{"name": "PASSWORD"}, {"name": "PASSPHRASE", "optional": true}],
    });
    let names = secrets::asked(&secrets::card(&asks, "Claude", false).unwrap());
    let typed = |name: &str, value: &str| FormValue {
        field_id: name.into(),
        value: Some(FormFieldValue::Text(value.into())),
    };
    let folder = tempfile::tempdir().unwrap();
    let folder = folder.path().join("secrets");
    let saved = secrets::save(&folder, &names, &[typed("PASSWORD", " a b ")]);
    let saved = saved.unwrap().unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(std::fs::read_to_string(&saved[0].1).unwrap(), " a b ");
    let told = secrets::told(&names, &saved);
    assert!(told.contains("- PASSPHRASE: left empty"), "{told}");
    // With only optional ones nothing has to be typed.
    let left_empty = secrets::save(&folder, &[("PASSPHRASE".to_owned(), false)], &[]);
    let told = secrets::told(&[], &left_empty.unwrap().unwrap());
    assert_eq!(told, "I left it empty. Go on without it.");
    // Without the one that has to be there nothing stays behind.
    let half = secrets::save(&folder, &names, &[typed("PASSPHRASE", "x")]);
    assert!(half.unwrap().is_none());
    assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
}

/// Declined after Stop: the card says so, and no turn starts for it.
#[tokio::test]
async fn a_no_after_stop_starts_nothing() {
    let (mut runtime, posted, harness, _cleanup) = asked().await;
    runtime.agent.ledger.set_halted(9, true);
    runtime.on_secret(1, 9, 42, 1, None).await;
    let edits = posted.lock().unwrap().edits.clone();
    assert!(edits[0].contains("Declined"), "{edits:?}");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(texts(&harness).is_empty());
}

/// Inline was away as the card should ask again: it does once it is back.
#[tokio::test]
async fn a_card_that_could_not_be_changed_is_changed_later() {
    let (mut runtime, posted, _harness, _cleanup) = asked().await;
    posted.lock().unwrap().offline = true;
    runtime.handle(&submitted(1, None)).await.unwrap();
    assert!(posted.lock().unwrap().edits.is_empty());
    runtime.show_secrets().await;
    posted.lock().unwrap().offline = false;
    runtime.show_secrets().await;
    let edits = posted.lock().unwrap().edits.clone();
    assert_eq!(edits.len(), 1);
    assert!(edits[0].contains(secrets::NOT_RECEIVED), "{edits:?}");
    assert!(runtime.secret_cards.is_empty());
}

/// The card says when others could have the agent use the key. A thread that
/// hangs off a chat has no list of its own.
#[tokio::test]
async fn a_thread_is_the_owners_alone_only_when_its_list_says_so() {
    use crate::bridge::v2::tools::{Tools, ToolsConfig};
    let backend = inline_client::InMemoryBackend::new();
    let follow = proto::DialogFollowMode::Unspecified;
    let chats = [21, 22, 23, 24, 25].map(|chat| (chat, 2, follow));
    let threads = threads(&backend, &chats);
    // 23 hangs off the DM, 24 off a chat with others.
    threads.lock().unwrap().above = HashMap::from([(23, 9), (24, 22)]);
    let person = |user: i64| inline_client::ChatParticipantRecord {
        user_id: InlineId::new(user),
        date: None,
    };
    for (chat, people) in [(21, vec![1, 2]), (22, vec![1, 2, 3]), (24, vec![1, 2])] {
        let people = people.into_iter().map(person).collect();
        backend.set_chat_participants(InlineId::new(chat), people);
    }
    let (runtime, _harness, cleanup) = session_fixture_on(false, true, true, backend);
    connect(&runtime).await;
    let tools = Tools::new(ToolsConfig {
        bot: runtime.agent.bot.clone(),
        provider: inline_agent_bridge::ProviderId::new("fault").unwrap(),
        bot_user_id: 2,
        owner_user_id: 1,
        agent_name: "Fault".to_owned(),
        folder: cleanup.dir.clone(),
        attachments_dir: cleanup.dir.join("attachments"),
    });
    let (lead, _asks) = mpsc::unbounded_channel();
    tools.set_lead(lead, 9);
    // 25 has an empty list, and 26 can't be read.
    for (chat, shared) in [
        (9, false),
        (21, false),
        (22, true),
        (23, false),
        (24, true),
        (25, true),
        (26, true),
    ] {
        assert_eq!(tools.shared(chat).await, shared, "{chat}");
    }
}

/// It asked, and moved into a subthread for the longer work.
#[tokio::test]
async fn the_key_reaches_the_work_where_it_is_now() {
    let (mut runtime, _posted, harness, mut cleanup) = asked().await;
    runtime.moved.insert(9, 31);
    runtime.handle(&submitted(1, Some(KEY))).await.unwrap();
    until(|| texts(&harness).len() == 1).await;
    assert!(texts(&harness)[0].starts_with("Saved."));
    assert!(!runtime.works.contains_key(&9));
    assert_eq!(runtime.moved.get(&9), Some(&31));
    cleanup.tasks.push(runtime.works.remove(&31).unwrap().task);
}

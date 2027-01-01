//! `/undo` with a real OpenCode, in a Git folder and in one that isn't:
//! `INLINE_OPENCODE_UNDO=<folder that holds withgit and nogit>` and
//! `INLINE_OPENCODE_EXECUTABLE=<program>`, in a home of its own whose model
//! says "ok" and writes the file it is asked for.

use super::*;
use inline_agent_driver_opencode::{OpenCodeHarness, OpenCodeHarnessConfig};
use std::time::Instant;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs an installed OpenCode; set INLINE_OPENCODE_UNDO"]
async fn an_undo_puts_the_file_back_or_changes_nothing() {
    let home = PathBuf::from(std::env::var_os("INLINE_OPENCODE_UNDO").expect("a folder"));
    let executable = std::env::var_os("INLINE_OPENCODE_EXECUTABLE").expect("the program");
    for (name, says) in [
        (
            "withgit",
            "Undid the last message, its answer and the changes in a.txt.",
        ),
        (
            "nogit",
            "Nothing was undone: OpenCode has no copies of this folder's files.",
        ),
    ] {
        let folder = home.join(name);
        let file = folder.join("a.txt");
        let backend = inline_client::InMemoryBackend::new();
        let posted = record_posts(&backend);
        let (mut runtime, _, mut cleanup) = session_fixture_on(false, true, true, backend.clone());
        let config = OpenCodeHarnessConfig::new(PathBuf::from(&executable), "live-test");
        runtime.config.vocabulary = Vocabulary::OpenCode;
        runtime.config.agent_name = "OpenCode".into();
        runtime.config.folder = folder.clone();
        let agent = Arc::get_mut(&mut runtime.agent).unwrap();
        agent.vocabulary = Vocabulary::OpenCode;
        agent.agent_name = "OpenCode".into();
        agent.folder = folder.clone();
        agent.harness = Arc::new(OpenCodeHarness::new(config));
        // Nothing was said here yet.
        runtime.agent.ledger.clear_thread(9).unwrap();
        runtime.agent.names.remember(1, "Owner".into()).await;
        let stop = run_loop(runtime, &mut cleanup).await;
        let make = format!("make a file {}", file.display());
        for (id, text, answer, count) in [
            (800, "hello", "ok", 1),
            (801, make.as_str(), "ok", 2),
            (802, "/undo", says, 1),
        ] {
            backend.push_event_batch(vec![typed(9, id, text)]);
            let since = Instant::now();
            while posted.lock().unwrap().containing(answer) < count {
                let late = since.elapsed() > Duration::from_secs(30);
                assert!(
                    !late,
                    "{name}: {text}: {:?}",
                    posted.lock().unwrap().messages
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert_eq!(file.exists(), id == 801 || (id == 802 && name == "nogit"));
        }
        println!("{name}: {:#?}", posted.lock().unwrap().messages);
        let _ = stop.send(());
    }
}

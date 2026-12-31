//! What an undo does with a real OpenCode, in a Git folder and in one that
//! isn't: `INLINE_OPENCODE_UNDO=<folder that holds withgit and nogit>`, in a
//! home of its own whose model writes the file it is asked for.

use std::path::PathBuf;
use std::time::Duration;

use futures_util::StreamExt;
use inline_agent_bridge::harness::*;
use inline_agent_driver_opencode::{OpenCodeHarness, OpenCodeHarnessConfig};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "needs an installed OpenCode; set INLINE_OPENCODE_UNDO"]
async fn an_undo_puts_the_file_back_or_changes_nothing() {
    let home = PathBuf::from(std::env::var_os("INLINE_OPENCODE_UNDO").expect("a folder"));
    let executable = std::env::var_os("INLINE_OPENCODE_EXECUTABLE").expect("the program");
    let harness = OpenCodeHarness::new(OpenCodeHarnessConfig::new(
        PathBuf::from(executable),
        "live-test",
    ));
    for (name, copies) in [("withgit", true), ("nogit", false)] {
        let folder = home.join(name);
        let file = folder.join("a.txt");
        let session = harness
            .open(OpenSpec {
                mode: OpenMode::Start,
                folder: folder.clone(),
                settings: Default::default(),
                instructions: None,
                title: None,
                after: None,
                output_mode: Default::default(),
            })
            .await
            .expect("open");
        let mut events = session.events();
        let mut asked = None;
        for (id, text) in [
            ("one", "hello".to_owned()),
            ("two", format!("make a file {}", file.display())),
        ] {
            let receipt = session
                .send(Input {
                    id: InputId::new(format!("{name}-{id}")).unwrap(),
                    content: InputContent::text(text),
                    origin: Origin::Owner { user: UserId(1) },
                    delivery: Delivery::Turn,
                })
                .await
                .expect("sent");
            let InputDisposition::Started { turn } = receipt.disposition else {
                panic!("a turn");
            };
            tokio::time::timeout(Duration::from_secs(30), async {
                while let Some(envelope) = events.next().await {
                    if let Event::Turn {
                        phase: TurnPhase::Completed { .. },
                        ..
                    } = envelope.event
                    {
                        break;
                    }
                }
            })
            .await
            .expect("the turn ends");
            asked = Some(turn);
        }
        assert!(file.exists(), "{name}: the agent made its file");
        let to = RewindPoint::Turn {
            turn: asked.unwrap(),
        };
        let undone = session.control(Op::RewindFiles { to }).await;
        println!("{name}: {undone:?}, file there: {}", file.exists());
        assert_eq!(undone.is_ok(), copies, "{name}");
        assert_eq!(file.exists(), !copies, "{name}");
    }
}

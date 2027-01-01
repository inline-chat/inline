//! `/review` with words after it.

use super::*;
use inline_agent_bridge::harness::ReviewTarget;

/// A branch is what to compare with; anything else says what to look at.
#[tokio::test]
async fn words_after_review_are_a_branch_only_when_there_is_one() {
    let (runtime, harness, mut cleanup) = session_fixture(false, true, true);
    let folder = cleanup.dir.clone();
    let git = |args: &[&str]| {
        let mut git = std::process::Command::new("git");
        git.arg("-C").arg(&folder).args(args);
        assert!(git.output().unwrap().status.success(), "{args:?}");
    };
    git(&["init", "-q", "-b", "trunk"]);
    let author = ["-c", "user.name=a", "-c", "user.email=a@example.com"];
    let commit = ["commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "x"];
    git(&[&author[..], &commit[..]].concat());
    git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
    let tx = spawn_work(&runtime, &mut cleanup);
    let (_, command) = input(&runtime, 830);
    tx.send(command).await.unwrap();
    until(|| live(&harness)).await;
    for words in [
        None,
        Some("trunk"),
        Some("main"),
        Some("focus on the login"),
        Some("--all"),
    ] {
        let (reply, answer) = oneshot::channel();
        let op = SessionOp::Review(words.map(str::to_owned));
        tx.send(Command::Session { op, reply }).await.unwrap();
        answer.await.unwrap();
    }
    let custom = |words: &str| ReviewTarget::Custom {
        instructions: words.into(),
    };
    assert_eq!(
        *harness.session.reviews.lock().unwrap(),
        [
            ReviewTarget::UncommittedChanges,
            ReviewTarget::BaseBranch {
                branch: "trunk".into()
            },
            // Only where it was cloned from.
            ReviewTarget::BaseBranch {
                branch: "origin/main".into()
            },
            custom("focus on the login"),
            custom("--all"),
        ]
    );
}

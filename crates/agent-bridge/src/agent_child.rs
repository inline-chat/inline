use std::ops::{Deref, DerefMut};
use std::time::{Duration, Instant};

use tokio::process::Child;

/// How long a dropped agent has to end by itself.
const END_GRACE: Duration = Duration::from_secs(1);

/// An agent's process, asked to end before it is killed. Agents run commands
/// outside their own process group, so when the bridge exits with one at work
/// only the agent can end them. Spawn it with `kill_on_drop`, which ends an
/// agent that does not go in time.
pub struct AgentChild(Child);

impl From<Child> for AgentChild {
    fn from(child: Child) -> Self {
        Self(child)
    }
}

impl Deref for AgentChild {
    type Target = Child;

    fn deref(&self) -> &Child {
        &self.0
    }
}

impl DerefMut for AgentChild {
    fn deref_mut(&mut self) -> &mut Child {
        &mut self.0
    }
}

#[cfg(unix)]
impl Drop for AgentChild {
    fn drop(&mut self) {
        // No id: it has exited and been reaped.
        let Some(pid) = self.0.id().and_then(|pid| i32::try_from(pid).ok()) else {
            return;
        };
        unsafe {
            let leads_its_group = libc::getpgid(pid) == pid;
            libc::kill(if leads_its_group { -pid } else { pid }, libc::SIGTERM);
        }
        let deadline = Instant::now() + END_GRACE;
        while Instant::now() < deadline && matches!(self.0.try_wait(), Ok(None)) {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::process::Command;

    async fn dropped(script: &str) -> (String, Duration) {
        let dir = tempfile::tempdir().unwrap();
        let ready = dir.path().join("ready");
        let child = Command::new("/bin/sh")
            .arg("-c")
            .arg(script)
            .current_dir(dir.path())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        while !ready.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let started = Instant::now();
        drop(AgentChild::from(child));
        let left = std::fs::read_to_string(dir.path().join("ended")).unwrap_or_default();
        (left, started.elapsed())
    }

    #[tokio::test]
    async fn a_dropped_agent_ends_its_own_work_first() {
        let script = "trap 'echo cleaned > ended; exit' TERM; touch ready; \
                      while :; do sleep 0.02; done";
        let (left, took) = dropped(script).await;
        assert_eq!(left, "cleaned\n");
        assert!(took < END_GRACE, "it was waited for longer than it took");
    }

    #[tokio::test]
    async fn a_dropped_agent_that_does_not_end_is_not_waited_for() {
        let (_, took) = dropped("trap '' TERM; touch ready; while :; do sleep 0.02; done").await;
        assert!(took >= END_GRACE && took < END_GRACE * 3);
    }
}

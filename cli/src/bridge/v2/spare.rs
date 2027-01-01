//! One new session, opened ahead of its first message.
//!
//! Claude Code takes seconds to start. The apps ask for an agent's settings
//! when one of its threads opens on the owner's screen, so a thread without a
//! session gets one then, and its first message finds it running. The next
//! new session takes it if it would open exactly the same way; anything else
//! starts as if it weren't there.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use inline_agent_bridge::harness::{HarnessDriver, OpenError, OpenMode, OpenSpec, Session};
use tokio::task::JoinHandle;

/// How long it waits for a message before it is closed.
pub(crate) const SPARE_WAITS: Duration = Duration::from_secs(10 * 60);

struct Waiting {
    spec: OpenSpec,
    opening: JoinHandle<Result<Arc<dyn Session>, OpenError>>,
}

/// At most one waits per agent: it costs as much memory as one at work.
#[derive(Default)]
pub(crate) struct Spare(Mutex<Option<Waiting>>);

impl Spare {
    fn slot(&self) -> MutexGuard<'_, Option<Waiting>> {
        self.0.lock().unwrap_or_else(|error| error.into_inner())
    }

    /// Opens one for `spec`, in place of one that waits for another.
    pub(crate) fn prepare(self: &Arc<Self>, harness: Arc<dyn HarnessDriver>, spec: OpenSpec) {
        let mut slot = self.slot();
        if spec.mode != OpenMode::Start || slot.as_ref().is_some_and(|one| one.spec == spec) {
            return;
        }
        let wanted = spec.clone();
        let opening = tokio::spawn(async move { harness.open(wanted).await });
        let (id, spare) = (opening.id(), Arc::downgrade(self));
        let before = slot.replace(Waiting { spec, opening });
        drop(slot);
        tokio::spawn(async move {
            close(before).await;
            tokio::time::sleep(SPARE_WAITS).await;
            if let Some(spare) = spare.upgrade() {
                let late = spare.slot().take_if(|one| one.opening.id() == id);
                close(late).await;
            }
        });
    }

    /// The one that waits, if `spec` would open the same. One that is still
    /// starting is waited for: it is ahead of a new one.
    pub(crate) async fn take(&self, spec: &OpenSpec) -> Option<Arc<dyn Session>> {
        let one = self.slot().take_if(|one| one.spec == *spec)?;
        let session = one.opening.await.ok()?.ok()?;
        (!session.has_ended()).then_some(session)
    }
}

async fn close(one: Option<Waiting>) {
    if let Some(one) = one
        && let Ok(Ok(session)) = one.opening.await
        && let Err(error) = session.release().await
    {
        log::warn!(target: "inline::bridge::v2", "an unused session did not close: {error:?}");
    }
}

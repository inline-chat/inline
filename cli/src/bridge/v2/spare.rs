//! One new session, opened ahead of its first message.
//!
//! An agent can take seconds to start. The apps ask for its settings as soon
//! as the owner @'s it, so one starts then, and the message finds it running.
//! The next new session takes it if it would open exactly the same way;
//! anything else starts as if it weren't there.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use inline_agent_bridge::harness::{HarnessDriver, OpenError, OpenMode, OpenSpec, Session};
use tokio::task::JoinHandle;

/// How long it waits for a message before it is closed.
pub(crate) const SPARE_WAITS: Duration = Duration::from_secs(10 * 60);

struct Waiting {
    spec: OpenSpec,
    opening: JoinHandle<Result<Arc<dyn Session>, OpenError>>,
    /// Giving up on the start ends it.
    ends_when_dropped: bool,
}

/// At most one waits per agent: it costs as much memory as one at work.
#[derive(Default)]
pub(crate) struct Spare {
    waiting: Mutex<Option<Waiting>>,
    /// How many were taken, running.
    #[cfg(test)]
    pub(crate) taken: std::sync::atomic::AtomicUsize,
}

impl Spare {
    fn slot(&self) -> MutexGuard<'_, Option<Waiting>> {
        self.waiting
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// Opens one for `spec`, in place of one that waits for another.
    pub(crate) fn prepare(self: &Arc<Self>, harness: Arc<dyn HarnessDriver>, spec: OpenSpec) {
        let mut slot = self.slot();
        if spec.mode != OpenMode::Start || slot.as_ref().is_some_and(|one| one.spec == spec) {
            return;
        }
        let wanted = spec.clone();
        let ends_when_dropped = harness.open_ends_when_dropped();
        let opening = tokio::spawn(async move { harness.open(wanted).await });
        let (id, spare) = (opening.id(), Arc::downgrade(self));
        let before = slot.replace(Waiting {
            spec,
            opening,
            ends_when_dropped,
        });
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

    /// Closes the one that waits: what it was opened with no longer counts.
    pub(crate) fn discard(&self) {
        if let Some(one) = self.slot().take() {
            tokio::spawn(close(Some(one)));
        }
    }

    /// Whether one waits, open or still starting.
    pub(crate) fn is_waiting(&self) -> bool {
        self.slot().is_some()
    }

    /// Whether one is open and waits.
    #[cfg(test)]
    pub(crate) fn is_ready(&self) -> bool {
        self.slot()
            .as_ref()
            .is_some_and(|one| one.opening.is_finished())
    }

    /// The one that waits, if `spec` would open the same. One that is still
    /// starting is waited for, as it is ahead of a new one, and its failure
    /// is the answer. One that failed or ended before is no reason not to try.
    pub(crate) async fn take(
        &self,
        spec: &OpenSpec,
    ) -> Option<Result<Arc<dyn Session>, OpenError>> {
        let one = self.slot().take_if(|one| one.spec == *spec)?;
        let starting = !one.opening.is_finished();
        match one.opening.await.ok()? {
            Ok(session) if session.has_ended() => None,
            // What it runs on stopped working while it waited.
            Ok(session) if session.reopen_first() => {
                tokio::spawn(let_go(session));
                None
            }
            Ok(session) => {
                #[cfg(test)]
                self.taken.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Some(Ok(session))
            }
            Err(error) => starting.then_some(Err(error)),
        }
    }
}

async fn close(one: Option<Waiting>) {
    if let Some(one) = &one
        && one.ends_when_dropped
        && !one.opening.is_finished()
    {
        one.opening.abort();
    }
    if let Some(one) = one
        && let Ok(Ok(session)) = one.opening.await
    {
        let_go(session).await;
    }
}

async fn let_go(session: Arc<dyn Session>) {
    if let Err(error) = session.release().await {
        log::warn!(target: "inline::bridge::v2", "an unused session did not close: {error:?}");
    }
}

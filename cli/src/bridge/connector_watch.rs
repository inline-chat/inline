//! Reports a connector (Muse, Grok Bot, Dot) that stays down.
//!
//! Its owner sees messages wait; without this, nobody else would know. A
//! sign-in that ended and a changed web page both look like this, and a short
//! network drop doesn't last this long.

use std::time::Duration;

use inline_relay::ConnectorHealth;
use tokio::time::Instant;

/// Time asleep doesn't count: the clock stands still then.
const REPORT_AFTER: Duration = Duration::from_secs(30 * 60);

#[derive(Default)]
pub(super) struct ConnectorWatch {
    down: Option<Down>,
}

struct Down {
    since: Instant,
    reported: bool,
    kind: &'static str,
    reason: String,
}

impl ConnectorWatch {
    /// Follows the connector's health.
    pub(super) fn observe(&mut self, health: Option<&ConnectorHealth>) {
        let (kind, reason) = match health {
            Some(ConnectorHealth::Ready) => {
                self.down = None;
                return;
            }
            // The owner paused it.
            Some(ConnectorHealth::Degraded(reason)) if reason == inline_dots::connector::PAUSED => {
                self.down = None;
                return;
            }
            // About Inline, and stays until the connector reconnects.
            Some(ConnectorHealth::Degraded(reason)) if reason == ConnectorHealth::INLINE_BEHIND => {
                return;
            }
            Some(ConnectorHealth::Degraded(reason)) => ("not_connected", reason.clone()),
            Some(ConnectorHealth::NeedsLogin(reason)) => ("signed_out", reason.clone()),
            None => ("not_connected", "not connected yet".to_owned()),
        };
        let down = self.down.get_or_insert_with(|| Down {
            since: Instant::now(),
            reported: false,
            kind,
            reason: String::new(),
        });
        (down.kind, down.reason) = (kind, reason);
    }

    /// Waits until the connector has been down for long, once per time it
    /// goes down. Returns what it is and the connector's own words for it,
    /// which hold no message text or credentials.
    pub(super) async fn overdue(&mut self) -> (&'static str, String) {
        match &mut self.down {
            Some(down) if !down.reported => {
                tokio::time::sleep_until(down.since + REPORT_AFTER).await;
                down.reported = true;
                (down.kind, down.reason.clone())
            }
            _ => std::future::pending().await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn overdue_within(
        watch: &mut ConnectorWatch,
        minutes: u64,
    ) -> Option<(&'static str, String)> {
        tokio::time::timeout(Duration::from_secs(minutes * 60), watch.overdue())
            .await
            .ok()
    }

    #[tokio::test(start_paused = true)]
    async fn a_lasting_stop_is_reported_once_with_its_latest_reason() {
        let mut watch = ConnectorWatch::default();
        watch.observe(None);
        assert_eq!(overdue_within(&mut watch, 20).await, None);
        // Retries change the reason, not when it went down.
        watch.observe(Some(&ConnectorHealth::NeedsLogin("signed out".into())));
        assert_eq!(
            overdue_within(&mut watch, 11).await,
            Some(("signed_out", "signed out".into()))
        );
        watch.observe(Some(&ConnectorHealth::NeedsLogin("signed out".into())));
        assert_eq!(overdue_within(&mut watch, 600).await, None);
        // Up and down again counts from the start.
        watch.observe(Some(&ConnectorHealth::Ready));
        assert_eq!(overdue_within(&mut watch, 600).await, None);
        watch.observe(Some(&ConnectorHealth::Degraded("no answer".into())));
        assert_eq!(overdue_within(&mut watch, 29).await, None);
        assert_eq!(
            overdue_within(&mut watch, 2).await,
            Some(("not_connected", "no answer".into()))
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_dot_its_owner_paused_is_not_down() {
        let mut watch = ConnectorWatch::default();
        watch.observe(Some(&ConnectorHealth::Degraded(
            inline_dots::connector::PAUSED.into(),
        )));
        assert_eq!(overdue_within(&mut watch, 600).await, None);
    }

    #[tokio::test(start_paused = true)]
    async fn a_connector_that_works_is_not_down_while_inline_is_behind() {
        let behind = ConnectorHealth::Degraded(ConnectorHealth::INLINE_BEHIND.into());
        let mut watch = ConnectorWatch::default();
        watch.observe(Some(&ConnectorHealth::Ready));
        watch.observe(Some(&behind));
        assert_eq!(overdue_within(&mut watch, 600).await, None);
        // One that was down before stays down.
        watch.observe(Some(&ConnectorHealth::NeedsLogin("signed out".into())));
        watch.observe(Some(&behind));
        assert_eq!(
            overdue_within(&mut watch, 31).await,
            Some(("signed_out", "signed out".into()))
        );
    }
}

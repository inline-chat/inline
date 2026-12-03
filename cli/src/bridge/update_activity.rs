//! One account process's admission boundary, shared with the update control socket.
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

#[derive(Clone)]
pub(crate) struct Activity(Arc<Mutex<State>>);
struct State {
    active: usize,
    busy: HashMap<u64, Busy>,
    draining: bool,
    /// When an update last asked to drain. While recent, status names what
    /// holds it.
    asked: Option<Instant>,
}
/// Why one key holds an update, and since when it has without a break.
struct Busy {
    label: Option<String>,
    reason: &'static str,
    since: Instant,
}
pub(crate) struct Lease {
    activity: Activity,
}
pub(crate) struct BusyKey {
    activity: Activity,
    id: u64,
    label: Option<String>,
}
static NEXT_KEY: AtomicU64 = AtomicU64::new(1);
static GLOBAL: OnceLock<Activity> = OnceLock::new();
pub(crate) fn global() -> &'static Activity {
    GLOBAL.get_or_init(Activity::new)
}
/// The supervisor asks every few seconds while an update waits; a quiet
/// minute means it stopped asking.
const ASKED_RECENTLY: Duration = Duration::from_secs(60);

impl Activity {
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(State {
            active: 0,
            busy: HashMap::new(),
            draining: false,
            asked: None,
        })))
    }
    pub fn enter(&self) -> Option<Lease> {
        self.reserve()
    }
    pub fn maintenance(&self) -> Option<Lease> {
        self.reserve()
    }
    fn reserve(&self) -> Option<Lease> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if state.draining {
            return None;
        }
        state.active += 1;
        Some(Lease {
            activity: self.clone(),
        })
    }
    pub fn key(&self) -> BusyKey {
        self.key_with(None)
    }
    /// A key that status names, like "chat 13416", when it holds an update.
    pub fn labeled_key(&self, label: String) -> BusyKey {
        self.key_with(Some(label))
    }
    fn key_with(&self, label: Option<String>) -> BusyKey {
        BusyKey {
            activity: self.clone(),
            id: NEXT_KEY.fetch_add(1, Ordering::Relaxed),
            label,
        }
    }
    pub fn draining(&self) -> bool {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).draining
    }
    pub fn cancel(&self) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.draining = false;
        state.asked = None;
    }
    pub fn prepare(&self) -> bool {
        self.prepare_at(Instant::now())
    }
    fn prepare_at(&self, now: Instant) -> bool {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.asked = Some(now);
        // The admission lock and the work leases provide the handoff boundary.
        // A time window also counts unrelated bot events as work, so an idle
        // bridge could otherwise wait indefinitely on its own traffic.
        if state.active == 0 && state.busy.is_empty() {
            state.draining = true;
        }
        state.draining
    }
    /// What holds a waiting update, longest first, for status: "chat 13416
    /// waiting on an answer for 4d 2h". `None` while no update waits.
    pub fn blocker(&self) -> Option<String> {
        self.blocker_at(Instant::now())
    }
    fn blocker_at(&self, now: Instant) -> Option<String> {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let asked = state.asked?;
        if state.draining || now.saturating_duration_since(asked) > ASKED_RECENTLY {
            return None;
        }
        let longest = state.busy.values().min_by_key(|busy| busy.since)?;
        let mut text = match &longest.label {
            Some(label) => format!("{label} {}", longest.reason),
            None => longest.reason.to_owned(),
        };
        text.push_str(&format!(
            " for {}",
            age(now.saturating_duration_since(longest.since))
        ));
        let more = state.busy.len() - 1;
        if more > 0 {
            text.push_str(&format!(" (and {more} more)"));
        }
        Some(text)
    }
}
fn age(elapsed: Duration) -> String {
    let minutes = elapsed.as_secs() / 60;
    let (days, hours, minutes) = (minutes / (24 * 60), minutes / 60 % 24, minutes % 60);
    match (days, hours) {
        (0, 0) => format!("{}m", minutes.max(1)),
        (0, _) => format!("{hours}h {minutes}m"),
        _ => format!("{days}d {hours}h"),
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        let mut state = self.activity.0.lock().unwrap_or_else(|e| e.into_inner());
        state.active = state.active.saturating_sub(1);
    }
}
impl BusyKey {
    pub fn set(&self, busy: bool) {
        self.set_reason(busy.then_some("has work in progress"));
    }
    /// Holds the update for `reason`, or releases it with `None`. The time
    /// it is held counts from the first reason and runs until released.
    pub fn set_reason(&self, reason: Option<&'static str>) {
        let mut state = self.activity.0.lock().unwrap_or_else(|e| e.into_inner());
        match reason {
            Some(reason) => {
                state
                    .busy
                    .entry(self.id)
                    .and_modify(|busy| busy.reason = reason)
                    .or_insert_with(|| Busy {
                        label: self.label.clone(),
                        reason,
                        since: Instant::now(),
                    });
            }
            None => {
                state.busy.remove(&self.id);
            }
        }
    }
}
impl Drop for BusyKey {
    fn drop(&mut self) {
        self.set(false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finished_deliveries_and_housekeeping_do_not_delay_an_idle_handoff() {
        let activity = Activity::new();
        for _ in 0..10 {
            drop(activity.enter().unwrap());
            drop(activity.maintenance().unwrap());
        }
        assert!(activity.prepare());
        assert!(activity.enter().is_none());
    }

    #[test]
    fn queued_work_and_questions_close_the_admission_race() {
        let activity = Activity::new();
        let queued = activity.enter().unwrap();
        assert!(!activity.prepare());
        let question = activity.key();
        question.set(true);
        drop(queued);
        assert!(!activity.prepare());
        question.set(false);
        assert!(activity.prepare());
        assert!(activity.enter().is_none());
        activity.cancel();
        assert!(activity.enter().is_some());
    }

    /// A waiting update names the thread that has held it longest, and for
    /// how long, so the owner can go answer it.
    #[test]
    fn a_waiting_update_names_the_longest_held_thread() {
        let activity = Activity::new();
        let card = activity.labeled_key("chat 13416".into());
        card.set_reason(Some("running a turn"));
        card.set_reason(Some("waiting on an answer"));
        // Status says nothing until an update asks.
        assert_eq!(activity.blocker(), None);
        assert!(!activity.prepare());

        let later = Instant::now() + Duration::from_secs(4 * 86_400 + 2 * 3_600 + 59);
        let newer = activity.labeled_key("chat 7".into());
        newer.set_reason(Some("running a turn"));
        assert!(!activity.prepare_at(later));
        assert_eq!(
            activity.blocker_at(later).as_deref(),
            Some("chat 13416 waiting on an answer for 4d 2h (and 1 more)"),
            "the reason changed, the clock did not restart"
        );

        drop(newer);
        assert_eq!(
            activity.blocker_at(later).as_deref(),
            Some("chat 13416 waiting on an answer for 4d 2h")
        );
        // The supervisor stopped asking, or gave the update up.
        assert_eq!(
            activity.blocker_at(later + ASKED_RECENTLY + Duration::from_secs(1)),
            None
        );
        activity.cancel();
        assert_eq!(activity.blocker_at(later), None);

        // Released and held again: the clock starts over.
        card.set_reason(None);
        card.set_reason(Some("running a turn"));
        assert!(!activity.prepare());
        assert_eq!(
            activity.blocker().as_deref(),
            Some("chat 13416 running a turn for 1m")
        );
        card.set_reason(None);
        assert!(activity.prepare());
        assert_eq!(activity.blocker(), None, "draining: nothing holds it");
    }

    #[test]
    fn ages_read_in_the_largest_two_units() {
        assert_eq!(age(Duration::from_secs(5)), "1m");
        assert_eq!(age(Duration::from_secs(61 * 60)), "1h 1m");
        assert_eq!(age(Duration::from_secs(25 * 3_600)), "1d 1h");
    }
}

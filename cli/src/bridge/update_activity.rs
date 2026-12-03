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
    /// Admitted work by lease, with when it was admitted.
    leases: HashMap<u64, Instant>,
    busy: HashMap<u64, Busy>,
    draining: bool,
    /// When an update last asked to drain. While recent, status names what
    /// holds it.
    asked: Option<Instant>,
    /// When a waiting update asked threads that held it a day to wrap up.
    wrap_up: Option<Instant>,
}
/// Why one key holds an update, and since when it has without progress:
/// since it became busy, or since its last turn started or card changed.
struct Busy {
    label: Option<String>,
    reason: &'static str,
    since: Instant,
}
pub(crate) struct Lease {
    activity: Activity,
    id: u64,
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
/// A thread that holds an update this long with nothing moving (a card
/// nobody answers, a turn gone quiet) is asked to wrap up.
const OVERDUE: Duration = Duration::from_secs(24 * 60 * 60);
/// How long threads get to wrap up before the update goes ahead anyway. A
/// work that cannot even stop its turn in that time is stuck. Work admitted
/// longer ago than this is stuck behind it, so it does not hold it either.
const WRAP_UP_GRACE: Duration = Duration::from_secs(5 * 60);

impl Activity {
    pub fn new() -> Self {
        Self(Arc::new(Mutex::new(State {
            leases: HashMap::new(),
            busy: HashMap::new(),
            draining: false,
            asked: None,
            wrap_up: None,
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
        let id = NEXT_KEY.fetch_add(1, Ordering::Relaxed);
        state.leases.insert(id, Instant::now());
        Some(Lease {
            activity: self.clone(),
            id,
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
        state.wrap_up = None;
    }
    pub fn prepare(&self) -> bool {
        self.prepare_at(Instant::now())
    }
    fn prepare_at(&self, now: Instant) -> bool {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.asked = Some(now);
        if state.draining {
            return true;
        }
        // The admission lock and the work leases provide the handoff boundary.
        // A time window also counts unrelated bot events as work, so an idle
        // bridge could otherwise wait indefinitely on its own traffic.
        if state.leases.is_empty() && state.busy.is_empty() {
            state.draining = true;
        } else if !state.busy.is_empty()
            && state
                .busy
                .values()
                .all(|busy| now.saturating_duration_since(busy.since) >= OVERDUE)
        {
            // Every thread holding the update has waited a day with nothing
            // moving. They stop their turns and say why; one too stuck to do
            // even that must not hold the bridge on an old runtime for days.
            let asked = *state.wrap_up.get_or_insert(now);
            let fresh = state
                .leases
                .values()
                .any(|at| now.saturating_duration_since(*at) < WRAP_UP_GRACE);
            if !fresh && now.saturating_duration_since(asked) >= WRAP_UP_GRACE {
                log::warn!(
                    target: "inline::bridge",
                    "update goes ahead past {} thread(s) stuck for over a day",
                    state.busy.len()
                );
                state.draining = true;
            }
        } else {
            state.wrap_up = None;
        }
        if state.draining {
            state.wrap_up = None;
        }
        state.draining
    }
    /// Whether a waiting update asks threads that held it a day to wrap up.
    fn wrap_up_requested_at(&self, now: Instant) -> bool {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        state.wrap_up.is_some()
            && !state.draining
            && state
                .asked
                .is_some_and(|asked| now.saturating_duration_since(asked) <= ASKED_RECENTLY)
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
        state.leases.remove(&self.id);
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
    /// The thread moved (a turn started, a card went up or was answered):
    /// its time without progress starts over.
    pub fn progressed(&self) {
        let mut state = self.activity.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(busy) = state.busy.get_mut(&self.id) {
            busy.since = Instant::now();
        }
    }
    /// A waiting update asks this thread to wrap up: it has held the update
    /// a day with nothing moving.
    pub fn wrap_up_requested(&self) -> bool {
        let now = Instant::now();
        self.activity.wrap_up_requested_at(now) && self.overdue_at(now)
    }
    fn overdue_at(&self, now: Instant) -> bool {
        let state = self.activity.0.lock().unwrap_or_else(|e| e.into_inner());
        state
            .busy
            .get(&self.id)
            .is_some_and(|busy| now.saturating_duration_since(busy.since) >= OVERDUE)
    }
    /// Moves the key's clock back, as if it had been busy `by` longer.
    #[cfg(test)]
    pub fn backdate(&self, by: Duration) {
        let mut state = self.activity.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(busy) = state.busy.get_mut(&self.id) {
            busy.since = busy.since.checked_sub(by).expect("backdate");
        }
    }
    #[cfg(test)]
    pub fn activity(&self) -> Activity {
        self.activity.clone()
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

    /// A card nobody answers (or a thread stuck busy) holds an update for a
    /// day at most: then threads are asked to wrap up, and a few minutes
    /// later the update goes ahead whether they could or not.
    #[test]
    fn a_thread_stuck_a_day_holds_an_update_a_day_and_a_grace() {
        let activity = Activity::new();
        let card = activity.labeled_key("chat 13416".into());
        card.set_reason(Some("waiting on an answer"));
        let start = Instant::now();
        assert!(!activity.prepare_at(start + OVERDUE - Duration::from_secs(1)));
        assert!(!activity.wrap_up_requested_at(start));

        let day = start + OVERDUE;
        assert!(!activity.prepare_at(day), "the thread gets to wrap up");
        assert!(activity.wrap_up_requested_at(day));
        assert!(card.overdue_at(day));

        // Fresh work coming in waits; work stuck behind a stuck thread does not.
        let stuck_behind = activity.enter().unwrap();
        let grace = day + WRAP_UP_GRACE;
        let incoming = {
            let mut state = activity.0.lock().unwrap();
            let id = NEXT_KEY.fetch_add(1, Ordering::Relaxed);
            state.leases.insert(id, grace);
            id
        };
        assert!(!activity.prepare_at(grace));
        activity.0.lock().unwrap().leases.remove(&incoming);
        assert!(
            activity.prepare_at(grace),
            "the card still holds it, but only a grace longer"
        );
        assert!(activity.enter().is_none());
        assert!(!activity.wrap_up_requested_at(grace));
        drop(stuck_behind);
    }

    /// Only a thread with nothing moving is cut off: one that progressed,
    /// or any other thread busy for less than a day, keeps the normal wait.
    #[test]
    fn a_thread_that_moves_or_a_fresh_one_keeps_the_normal_wait() {
        let activity = Activity::new();
        let card = activity.labeled_key("chat 13416".into());
        card.set_reason(Some("waiting on an answer"));
        card.backdate(OVERDUE);
        let now = Instant::now();
        assert!(!activity.prepare_at(now));
        assert!(card.wrap_up_requested());

        let fresh = activity.labeled_key("chat 7".into());
        fresh.set_reason(Some("running a turn"));
        assert!(!activity.prepare_at(now));
        assert!(
            !activity.wrap_up_requested_at(now),
            "another thread is working"
        );
        assert!(!activity.prepare_at(now + WRAP_UP_GRACE));
        drop(fresh);

        // The card was answered: its clock starts over.
        assert!(!activity.prepare_at(now));
        assert!(card.wrap_up_requested());
        card.progressed();
        assert!(!card.wrap_up_requested());
        assert!(!activity.prepare_at(now + WRAP_UP_GRACE));
        assert!(!activity.wrap_up_requested_at(now));

        // An update given up asks nothing.
        card.backdate(OVERDUE + Duration::from_secs(60));
        assert!(!activity.prepare_at(now));
        assert!(card.wrap_up_requested());
        activity.cancel();
        assert!(!card.wrap_up_requested());
    }

    #[test]
    fn ages_read_in_the_largest_two_units() {
        assert_eq!(age(Duration::from_secs(5)), "1m");
        assert_eq!(age(Duration::from_secs(61 * 60)), "1h 1m");
        assert_eq!(age(Duration::from_secs(25 * 3_600)), "1d 1h");
    }
}

//! Hold, release and acquire for one native session (spec §4.6).
//!
//! - **Hold** while the session works, and through an idle window after it, so
//!   follow-ups find it warm. The window is Inline's, not the harness's (Inline
//!   opens every Codex thread with `thread_unload_delay_secs = 0`), so handing
//!   a session back never waits on a native timer. The timer never lets go of
//!   live work ([`LiveWork::is_idle`]).
//! - **Release is confirmed, not assumed.** The session counts as released only
//!   when the harness says so: Codex `thread/closed`, or the Claude process
//!   exiting. Before that, continuing it elsewhere fails. The shared Codex
//!   app-server is never killed.
//! - **Acquire** on direct input. A session another client holds is shown as
//!   open there, and the next message tries again.
//!
//! The input that waits is the runtime's; the machine says when it can run.
//!
//! The machine is pure: the runtime feeds [`HoldEvent`]s with the current
//! time and executes the returned [`HoldEffect`]s.

use std::time::Duration;

use super::permissions::Operation;
use crate::harness::{HeldBy, InputId, LiveWork, ReleaseOutcome, Released, RunState, UserId};

/// Claude's idle window: Inline-chosen, tunable. A Claude process costs more
/// to restart than a Codex thread, so it stays longer.
pub const CLAUDE_IDLE_WINDOW: Duration = Duration::from_secs(1_800);
/// Codex's idle window: how long an idle thread stays subscribed, and so
/// loaded, before Inline lets it go. Matches Codex's own default
/// `thread_unload_delay_secs`, which Inline replaced with zero.
pub const CODEX_IDLE_WINDOW: Duration = Duration::from_secs(60);
/// How long the Claude process this bridge owns may take to exit after stdin
/// closes before it is killed.
pub const CLAUDE_EXIT_GRACE: Duration = Duration::from_secs(10);

fn millis(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// When a held session is let go.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct IdleRelease {
    idle_window_ms: u64,
    /// Claude: kill the process this long after stdin closed. Codex only says
    /// when it has unloaded the thread.
    exit_grace_ms: Option<u64>,
}

impl IdleRelease {
    pub fn codex(idle_window: Duration) -> Self {
        Self {
            idle_window_ms: millis(idle_window),
            exit_grace_ms: None,
        }
    }

    pub fn claude(idle_window: Duration) -> Self {
        Self {
            idle_window_ms: millis(idle_window),
            exit_grace_ms: Some(millis(CLAUDE_EXIT_GRACE)),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReleaseCause {
    /// `/release` or `/terminal`: whatever runs ends, and the chat says how to
    /// continue.
    Asked,
    /// The idle rule; silent, never with live work.
    Idle,
    /// The native session changed in another client; silent, never with live
    /// work. The next input reopens it from what the harness stored, so the
    /// agent sees those turns.
    Stale,
    /// The agent signed in again after it was refused: this session keeps the
    /// old sign-in, so it closes with whatever it left running. Silent, never
    /// with a turn.
    SignedIn,
}

/// Direct input waiting to run, with its sender and the operation it needs,
/// so both can be rechecked before it does.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingInput {
    pub id: InputId,
    pub sender: UserId,
    pub required: Operation,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HoldState {
    Released,
    Acquiring,
    Held {
        last_activity_ms: u64,
        live: LiveWork,
    },
    /// Asked to close; released once the harness confirms.
    Closing {
        cause: ReleaseCause,
        kill_at_ms: Option<u64>,
        /// Someone wrote meanwhile: open it again.
        reopen: bool,
    },
    HeldElsewhere {
        by: HeldBy,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HoldEvent {
    /// Direct input wants the session.
    AcquireRequested,
    Acquired,
    /// Another client holds it: Codex `Conflict` ("already has a live local
    /// writer"), Claude `session_held_by_background`, or a live entry in
    /// `claude agents --json`.
    AcquireConflict {
        by: HeldBy,
    },
    /// The session's current [`LiveWork`] (`Session::live_work`).
    Activity {
        live: LiveWork,
    },
    Tick,
    ReleaseRequested {
        cause: ReleaseCause,
    },
    /// The connection ended: the Claude process exited, or the Codex
    /// app-server went away.
    Detached,
    /// The harness released native ownership: `Released { outcome:
    /// NativeReleased }`, or `RunState::Released` on the stream (Codex
    /// `thread/closed`). `Unsubscribed` is not this; see [`release_event`].
    NativeReleased,
    ForkHere,
    /// Continue here: end the other client's idle hold, then resume the
    /// same session (Claude's desktop app starts its copy again later).
    TakeOver,
}

/// The hold event for a contract release receipt. `Unsubscribed` means the
/// harness still owns the session, so it is no event at all; only
/// `NativeReleased` confirms and lets the handoff instruction post.
pub fn release_event(released: &Released) -> Option<HoldEvent> {
    match released.outcome {
        ReleaseOutcome::NativeReleased => Some(HoldEvent::NativeReleased),
        ReleaseOutcome::Unsubscribed => None,
    }
}

/// The hold event for a run state from the session stream.
pub fn run_state_event(state: &RunState) -> Option<HoldEvent> {
    match state {
        RunState::Released => Some(HoldEvent::NativeReleased),
        // The process exited or the app-server connection closed.
        RunState::Offline => Some(HoldEvent::Detached),
        _ => None,
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HoldEffect {
    /// Codex: `thread/resume` and subscribe. Claude: spawn with `--resume`.
    Acquire,
    /// The session is open: run what waits.
    Ready,
    /// Show "Active in terminal / app: continue there, or Fork here".
    ShowHeldElsewhere { by: HeldBy },
    /// `Session::release`: Codex unsubscribes, Claude closes stdin.
    Close,
    /// Claude only: the process this bridge owns did not exit.
    Kill,
    /// The harness confirmed the session is free. One that was asked for posts
    /// how to continue.
    Released { cause: ReleaseCause },
    /// Fork the session here; what waits runs in the fork.
    Fork,
    /// End the other client's hold ([`HarnessDriver::take_over`]), then
    /// acquire as [`HoldEffect::Acquire`]. A refusal answers
    /// [`HoldEvent::AcquireConflict`].
    ///
    /// [`HarnessDriver::take_over`]: crate::harness::HarnessDriver::take_over
    TakeOver,
    /// The connection dropped while held.
    Lost,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HoldMachine {
    policy: IdleRelease,
    state: HoldState,
}

impl HoldMachine {
    pub fn new(policy: IdleRelease) -> Self {
        Self {
            policy,
            state: HoldState::Released,
        }
    }

    pub fn state(&self) -> &HoldState {
        &self.state
    }

    pub fn handle(&mut self, event: HoldEvent, now_ms: u64) -> Vec<HoldEffect> {
        let state = std::mem::replace(&mut self.state, HoldState::Released);
        let mut effects = Vec::new();
        self.state = self.transition(state, event, now_ms, &mut effects);
        effects
    }

    fn transition(
        &self,
        state: HoldState,
        event: HoldEvent,
        now: u64,
        effects: &mut Vec<HoldEffect>,
    ) -> HoldState {
        use HoldEvent as E;
        use HoldState as S;
        use ReleaseCause::{Asked, SignedIn};
        match (state, event) {
            (S::Released | S::HeldElsewhere { .. }, E::AcquireRequested) => {
                effects.push(HoldEffect::Acquire);
                S::Acquiring
            }
            (S::HeldElsewhere { .. }, E::TakeOver) => {
                effects.push(HoldEffect::TakeOver);
                S::Acquiring
            }
            (S::HeldElsewhere { .. }, E::ForkHere) => {
                effects.push(HoldEffect::Fork);
                S::Acquiring
            }
            // Nothing of ours to let go: say how to continue.
            (S::Released | S::HeldElsewhere { .. }, E::ReleaseRequested { cause: Asked }) => {
                effects.push(HoldEffect::Released { cause: Asked });
                S::Released
            }

            (S::Acquiring, E::Acquired) => {
                effects.push(HoldEffect::Ready);
                S::Held {
                    last_activity_ms: now,
                    live: LiveWork::default(),
                }
            }
            (S::Acquiring, E::AcquireConflict { by }) => {
                effects.push(HoldEffect::ShowHeldElsewhere { by: by.clone() });
                S::HeldElsewhere { by }
            }
            (S::Acquiring, E::Detached) => S::Released,

            (S::Held { .. }, E::Activity { live }) => S::Held {
                last_activity_ms: now,
                live,
            },
            (
                S::Held {
                    last_activity_ms,
                    live,
                },
                E::Tick,
            ) if live.is_idle()
                && now.saturating_sub(last_activity_ms) >= self.policy.idle_window_ms =>
            {
                self.close(ReleaseCause::Idle, now, effects)
            }
            // One that changed elsewhere is let go only between turns.
            (S::Held { live, .. }, E::ReleaseRequested { cause })
                if cause == Asked || cause == SignedIn && live.turn.is_none() || live.is_idle() =>
            {
                self.close(cause, now, effects)
            }
            (S::Held { .. }, E::Detached) => {
                effects.push(HoldEffect::Lost);
                S::Released
            }
            // The harness let go by itself (Stop closed a stuck process):
            // the next message acquires again.
            (S::Held { .. }, E::NativeReleased) => {
                effects.push(HoldEffect::Released {
                    cause: ReleaseCause::Idle,
                });
                S::Released
            }

            // A quiet Codex unsubscribe: the app-server still has the thread
            // loaded, so subscribing again takes it back.
            (
                S::Closing {
                    cause: ReleaseCause::Idle | ReleaseCause::Stale | SignedIn,
                    kill_at_ms: None,
                    ..
                },
                E::AcquireRequested,
            ) => {
                effects.push(HoldEffect::Acquire);
                S::Acquiring
            }
            (
                S::Closing {
                    cause, kill_at_ms, ..
                },
                E::AcquireRequested,
            ) => S::Closing {
                cause,
                kill_at_ms,
                reopen: true,
            },
            // Asked while it closes already. A Codex unsubscribe that failed
            // left nothing to wait for, so it is asked again; a second one is
            // harmless.
            (S::Closing { kill_at_ms, .. }, E::ReleaseRequested { cause: Asked }) => {
                if kill_at_ms.is_none() {
                    effects.push(HoldEffect::Close);
                }
                S::Closing {
                    cause: Asked,
                    kill_at_ms,
                    reopen: false,
                }
            }
            (
                state @ S::Closing {
                    kill_at_ms: Some(at),
                    ..
                },
                E::Tick,
            ) if now >= at => {
                effects.push(HoldEffect::Kill);
                state
            }
            // The harness's own confirmation, or the process exiting.
            (
                S::Closing {
                    cause,
                    reopen: false,
                    ..
                },
                E::NativeReleased | E::Detached,
            ) => {
                effects.push(HoldEffect::Released { cause });
                S::Released
            }
            // It goes on here for a newer message, whatever it closed for.
            (S::Closing { reopen: true, .. }, E::NativeReleased | E::Detached) => {
                effects.push(HoldEffect::Released {
                    cause: ReleaseCause::Stale,
                });
                effects.push(HoldEffect::Acquire);
                S::Acquiring
            }

            (state, _) => state,
        }
    }

    /// Asks the harness to let the session go; [`HoldEffect::Released`]
    /// follows only its confirmation.
    fn close(&self, cause: ReleaseCause, now: u64, effects: &mut Vec<HoldEffect>) -> HoldState {
        effects.push(HoldEffect::Close);
        HoldState::Closing {
            cause,
            kill_at_ms: self
                .policy
                .exit_grace_ms
                .map(|grace| now.saturating_add(grace)),
            reopen: false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::TurnId;
    use crate::harness::HeldSurface;

    const MIN: u64 = 60_000;

    fn held(policy: IdleRelease) -> HoldMachine {
        let mut machine = HoldMachine::new(policy);
        let acquire = machine.handle(HoldEvent::AcquireRequested, 0);
        assert_eq!(acquire, [HoldEffect::Acquire]);
        assert_eq!(machine.handle(HoldEvent::Acquired, 0), [HoldEffect::Ready]);
        machine
    }

    fn codex() -> HoldMachine {
        held(IdleRelease::codex(CODEX_IDLE_WINDOW))
    }

    fn claude() -> HoldMachine {
        held(IdleRelease::claude(CLAUDE_IDLE_WINDOW))
    }

    fn working() -> HoldEvent {
        HoldEvent::Activity {
            live: LiveWork {
                turn: Some(TurnId::new("turn-1").unwrap()),
                ..LiveWork::default()
            },
        }
    }

    fn idle() -> HoldEvent {
        HoldEvent::Activity {
            live: LiveWork::default(),
        }
    }

    fn release(cause: ReleaseCause) -> HoldEvent {
        HoldEvent::ReleaseRequested { cause }
    }

    fn released(cause: ReleaseCause) -> HoldEffect {
        HoldEffect::Released { cause }
    }

    fn terminal() -> HeldBy {
        HeldBy {
            surface: HeldSurface::Terminal,
            detail: None,
        }
    }

    #[test]
    fn only_native_release_confirms() {
        let key = crate::harness::SessionKey {
            provider: crate::ProviderId::new("codex").unwrap(),
            session: crate::ProviderSessionId::new("thr").unwrap(),
        };
        let receipt = |outcome| Released {
            key: key.clone(),
            outcome,
        };
        assert_eq!(release_event(&receipt(ReleaseOutcome::Unsubscribed)), None);
        assert_eq!(
            release_event(&receipt(ReleaseOutcome::NativeReleased)),
            Some(HoldEvent::NativeReleased)
        );
        assert_eq!(run_state_event(&RunState::Releasing), None);
        assert_eq!(
            run_state_event(&RunState::Released),
            Some(HoldEvent::NativeReleased)
        );
        // A lost app-server connection (or a Claude exit) lets the session go
        // instead of leaving the thread stuck on a dead one.
        assert_eq!(
            run_state_event(&RunState::Offline),
            Some(HoldEvent::Detached)
        );
    }

    #[test]
    fn a_session_is_let_go_after_inlines_own_window_and_never_with_live_work() {
        for (mut machine, window) in [(codex(), MIN), (claude(), 30 * MIN)] {
            machine.handle(working(), 1_000);
            assert!(
                machine
                    .handle(HoldEvent::Tick, 1_000 + 10 * window)
                    .is_empty()
            );
            machine.handle(idle(), 2_000);
            assert!(
                machine
                    .handle(HoldEvent::Tick, 2_000 + window - 1)
                    .is_empty()
            );
            assert_eq!(
                machine.handle(HoldEvent::Tick, 2_000 + window),
                [HoldEffect::Close]
            );
            assert_eq!(
                machine.handle(HoldEvent::NativeReleased, 2_001 + window),
                [released(ReleaseCause::Idle)]
            );
            assert_eq!(machine.state(), &HoldState::Released);
        }
    }

    #[test]
    fn a_session_changed_elsewhere_is_let_go_only_between_turns() {
        let mut machine = codex();
        machine.handle(working(), 0);
        assert!(machine.handle(release(ReleaseCause::Stale), 1).is_empty());
        machine.handle(idle(), 2);
        assert_eq!(
            machine.handle(release(ReleaseCause::Stale), 3),
            [HoldEffect::Close]
        );
    }

    #[test]
    fn a_session_with_the_old_sign_in_closes_whatever_it_left_running() {
        let mut machine = codex();
        machine.handle(working(), 0);
        let signed_in = release(ReleaseCause::SignedIn);
        assert!(machine.handle(signed_in.clone(), 1).is_empty());
        let mut left = working();
        if let HoldEvent::Activity { live } = &mut left {
            live.turn = None;
            live.wakeups = vec!["Every hour".to_owned()];
        }
        machine.handle(left, 2);
        assert!(machine.handle(release(ReleaseCause::Stale), 3).is_empty());
        assert_eq!(machine.handle(signed_in, 4), [HoldEffect::Close]);
    }

    /// Continuing in a terminal fails until Codex has closed the thread, so
    /// nothing is said before that, however long it takes.
    #[test]
    fn a_handed_back_codex_session_waits_for_codex_to_close_it() {
        let mut machine = codex();
        machine.handle(working(), 0);
        assert_eq!(
            machine.handle(release(ReleaseCause::Asked), 1),
            [HoldEffect::Close]
        );
        assert!(machine.handle(HoldEvent::Tick, 60 * MIN).is_empty());
        // Asked again: the first try may have failed.
        assert_eq!(
            machine.handle(release(ReleaseCause::Asked), 60 * MIN),
            [HoldEffect::Close]
        );
        assert_eq!(
            machine.handle(HoldEvent::NativeReleased, 61 * MIN),
            [released(ReleaseCause::Asked)]
        );
        assert_eq!(machine.state(), &HoldState::Released);
    }

    #[test]
    fn a_message_while_a_handed_back_session_closes_opens_it_again() {
        for mut machine in [codex(), claude()] {
            machine.handle(release(ReleaseCause::Asked), 0);
            assert!(machine.handle(HoldEvent::AcquireRequested, 1).is_empty());
            assert_eq!(
                machine.handle(HoldEvent::NativeReleased, 2),
                [released(ReleaseCause::Stale), HoldEffect::Acquire]
            );
        }
    }

    #[test]
    fn a_message_takes_an_idle_codex_thread_back_and_waits_out_a_claude_exit() {
        let mut machine = codex();
        machine.handle(HoldEvent::Tick, MIN);
        assert_eq!(
            machine.handle(HoldEvent::AcquireRequested, MIN + 1),
            [HoldEffect::Acquire]
        );
        let mut machine = claude();
        machine.handle(HoldEvent::Tick, 30 * MIN);
        assert!(
            machine
                .handle(HoldEvent::AcquireRequested, 30 * MIN + 1)
                .is_empty()
        );
        assert_eq!(
            machine.handle(HoldEvent::Detached, 30 * MIN + 2),
            [released(ReleaseCause::Stale), HoldEffect::Acquire]
        );
    }

    #[test]
    fn asking_during_an_idle_close_ends_with_how_to_continue() {
        let mut machine = codex();
        machine.handle(HoldEvent::Tick, MIN);
        machine.handle(release(ReleaseCause::Asked), MIN + 1);
        assert_eq!(
            machine.handle(HoldEvent::NativeReleased, MIN + 2),
            [released(ReleaseCause::Asked)]
        );
    }

    #[test]
    fn a_claude_process_that_does_not_exit_is_killed() {
        let mut machine = claude();
        machine.handle(release(ReleaseCause::Asked), 0);
        assert!(machine.handle(HoldEvent::Tick, 9_999).is_empty());
        assert_eq!(machine.handle(HoldEvent::Tick, 10_000), [HoldEffect::Kill]);
        assert_eq!(
            machine.handle(HoldEvent::Detached, 10_001),
            [released(ReleaseCause::Asked)]
        );
    }

    #[test]
    fn a_session_open_elsewhere_is_tried_again_only_when_asked() {
        let mut machine = HoldMachine::new(IdleRelease::codex(CODEX_IDLE_WINDOW));
        for (ask, effect) in [
            (HoldEvent::AcquireRequested, HoldEffect::Acquire),
            (HoldEvent::AcquireRequested, HoldEffect::Acquire),
            (HoldEvent::TakeOver, HoldEffect::TakeOver),
            (HoldEvent::ForkHere, HoldEffect::Fork),
        ] {
            assert_eq!(machine.handle(ask, 0), [effect]);
            assert_eq!(
                machine.handle(HoldEvent::AcquireConflict { by: terminal() }, 0),
                [HoldEffect::ShowHeldElsewhere { by: terminal() }]
            );
            assert!(machine.handle(HoldEvent::Tick, 60 * MIN).is_empty());
        }
        // Its command still helps whoever wants to continue there.
        assert_eq!(
            machine.handle(release(ReleaseCause::Asked), 0),
            [released(ReleaseCause::Asked)]
        );
    }

    #[test]
    fn a_session_that_ends_by_itself_is_acquired_again() {
        for (end, effect) in [
            (HoldEvent::Detached, HoldEffect::Lost),
            (HoldEvent::NativeReleased, released(ReleaseCause::Idle)),
        ] {
            let mut machine = codex();
            machine.handle(working(), 0);
            assert_eq!(machine.handle(end, 1), [effect]);
            assert_eq!(
                machine.handle(HoldEvent::AcquireRequested, 2),
                [HoldEffect::Acquire]
            );
        }
        // One that never opened leaves nothing to report here.
        let mut machine = HoldMachine::new(IdleRelease::claude(CLAUDE_IDLE_WINDOW));
        machine.handle(HoldEvent::AcquireRequested, 0);
        assert!(machine.handle(HoldEvent::Detached, 0).is_empty());
        assert_eq!(machine.state(), &HoldState::Released);
    }
}

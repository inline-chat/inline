//! Time as data. The session never reads a clock; hosts pass [`Now`] in.

use std::time::Duration;

/// A point on the host's monotonic timeline, in milliseconds from an
/// arbitrary origin the host chooses (for example, process start).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Instant(u64);

impl Instant {
    /// The origin of the timeline.
    pub const ZERO: Self = Self(0);

    /// Creates an instant `millis` after the origin.
    pub const fn from_millis(millis: u64) -> Self {
        Self(millis)
    }

    /// Milliseconds since the origin.
    pub const fn as_millis(self) -> u64 {
        self.0
    }

    /// Returns `self + duration`, saturating at the end of the timeline.
    pub fn saturating_add(self, duration: Duration) -> Self {
        Self(self.0.saturating_add(duration.as_millis() as u64))
    }

    /// Returns the time elapsed from `earlier` to `self`, or zero.
    pub fn saturating_duration_since(self, earlier: Self) -> Duration {
        Duration::from_millis(self.0.saturating_sub(earlier.0))
    }
}

/// Both clocks at one moment: monotonic for deadlines, wall for message IDs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Now {
    /// Monotonic time; never goes backwards across inputs.
    pub mono: Instant,
    /// Host wall clock in Unix milliseconds; may jump.
    pub unix_ms: i64,
}

impl Now {
    /// Creates a moment from both clocks.
    pub const fn new(mono: Instant, unix_ms: i64) -> Self {
        Self { mono, unix_ms }
    }

    /// Returns this moment advanced by `duration` on both clocks.
    pub fn advanced(self, duration: Duration) -> Self {
        Self {
            mono: self.mono.saturating_add(duration),
            unix_ms: self.unix_ms.saturating_add(duration.as_millis() as i64),
        }
    }
}

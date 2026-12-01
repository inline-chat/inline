//! Server clock and outgoing message identity.

use crate::rng::Rng;
use crate::time::{Instant, Now};

/// Server time learned from authenticated server message IDs, anchored on the
/// host's monotonic clock so a wall-clock jump on the device does not move it.
#[derive(Clone, Debug)]
pub(crate) struct ServerClock {
    server_ms: i64,
    anchor: Instant,
    unix_at_anchor: i64,
    sampled: bool,
}

impl ServerClock {
    /// Starts from the device clock plus a previously learned offset, if any.
    pub(crate) fn seeded(now: Now, offset_ms: Option<i64>) -> Self {
        Self {
            server_ms: now.unix_ms.saturating_add(offset_ms.unwrap_or(0)),
            anchor: now.mono,
            unix_at_anchor: now.unix_ms,
            sampled: false,
        }
    }

    pub(crate) fn now_ms(&self, now: Now) -> i64 {
        self.server_ms
            .saturating_add(now.mono.saturating_duration_since(self.anchor).as_millis() as i64)
    }

    /// Records authenticated server time.
    pub(crate) fn sample(&mut self, server_ms: i64, now: Now) {
        self.server_ms = server_ms;
        self.anchor = now.mono;
        self.unix_at_anchor = now.unix_ms;
        self.sampled = true;
    }

    /// Server time minus device wall time, once sampled.
    pub(crate) fn offset_ms(&self) -> Option<i64> {
        self.sampled
            .then(|| self.server_ms.saturating_sub(self.unix_at_anchor))
    }
}

/// Monotonic MTProto client message IDs: time in the high 32 bits, random
/// low bits, divisible by four.
#[derive(Clone, Debug, Default)]
pub(crate) struct MessageIds {
    last: i64,
}

impl MessageIds {
    pub(crate) fn reset(&mut self) {
        self.last = 0;
    }

    pub(crate) fn next_at(&mut self, millis: i64, rng: &mut dyn Rng) -> i64 {
        let low = i64::from(rng.next_u32() & 0x3fff_ffff) << 2;
        let mut candidate = ((millis / 1_000) << 32) | (((millis % 1_000) << 32) / 1_000) | low;
        candidate &= !3;
        if candidate <= self.last {
            candidate = (self.last + 4) & !3;
        }
        if candidate as u32 == 0 {
            candidate += 4;
        }
        self.last = candidate;
        candidate
    }

    /// After a 17 this clock ran ahead, and the server stored none of the IDs
    /// it rejected. If the last ID is past the server window (server time +
    /// 30 s), fall back to the start of the window's last second: new IDs then
    /// stay inside it and above anything it could have accepted. Without this a
    /// clock that ran ahead would loop on 17 forever. A 16 needs no fallback:
    /// the corrected clock is later than every ID already sent.
    pub(crate) fn recover_time_rejection(&mut self, code: i32, server_message_id: i64) {
        if code == 17 {
            let edge = ((server_message_id >> 32) + 30) << 32;
            if self.last >= edge + (1 << 32) {
                self.last = edge;
            }
        }
    }
}

/// MTProto sequence numbers: odd for content messages, even otherwise.
#[derive(Clone, Debug, Default)]
pub(crate) struct SequenceNumbers {
    content_count: i32,
}

impl SequenceNumbers {
    pub(crate) fn next(&mut self, content: bool) -> i32 {
        let value = self.content_count * 2 + i32::from(content);
        if content {
            self.content_count += 1;
        }
        value
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::SeededRng;

    #[test]
    fn message_ids_are_monotonic_and_divisible_by_four() {
        let mut rng = SeededRng::new(1);
        let mut ids = MessageIds::default();
        let mut previous = 0;
        for millis in [5_000, 5_000, 4_000, 5_001] {
            let id = ids.next_at(millis, &mut rng);
            assert!(id > previous);
            assert_eq!(id & 3, 0);
            previous = id;
        }
    }

    #[test]
    fn a_17_pulls_a_runaway_clock_back_inside_the_server_window() {
        let mut rng = SeededRng::new(2);
        let mut ids = MessageIds::default();
        let ahead = ids.next_at(10_000_000, &mut rng);
        let server_message_id = (1_000_i64 << 32) | 1;
        ids.recover_time_rejection(17, server_message_id);
        let next = ids.next_at(1_000_000, &mut rng);
        assert!(next < ahead);
        assert!(next >> 32 <= 1_030);
    }

    #[test]
    fn server_clock_follows_monotonic_time_not_the_wall_clock() {
        let start = Now::new(Instant::from_millis(0), 1_000_000);
        let mut clock = ServerClock::seeded(start, None);
        assert_eq!(clock.offset_ms(), None);
        clock.sample(2_000_000, start);
        assert_eq!(clock.offset_ms(), Some(1_000_000));
        let later = Now::new(Instant::from_millis(500), 0);
        assert_eq!(clock.now_ms(later), 2_000_500);
    }
}

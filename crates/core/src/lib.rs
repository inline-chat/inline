//! Sans-IO Inline client core.
//!
//! Pure state machines a host runtime drives: structs in, structs out. Nothing
//! here opens a socket, reads a clock, touches a database, or spawns a task.
//!
//! - [`client`]: the whole client as one state machine, made of the parts below.
//! - [`link`]: connection policy: when to open, when a link is dead, backoff.
//! - [`calls`]: every RPC in one ledger, each with exactly one outcome.
//! - [`outbox`]: queued application work: lanes, retries, one settlement each.
//! - [`sync`]: update discovery, bucket catch-up, live ordering, and snapshot
//!   repair, with the store contract it writes through.
//!
//! The `json` feature adds the same core as JSON in and JSON out, for hosts in
//! other languages. The `testing` feature adds an in-process bucket server, an in-memory store,
//! and a deterministic driver with virtual time.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod calls;
pub mod client;
#[cfg(feature = "json")]
pub mod json;
pub mod link;
pub mod outbox;
pub mod sync;

#[cfg(feature = "testing")]
pub mod testing;

use inline_session::Rng;
use std::time::Duration;

/// `base` varied by up to `permille` thousandths both ways. Whole milliseconds
/// and one 32-bit draw, so every implementation of this core gets the same
/// delay from the same seed.
pub(crate) fn jitter(base: Duration, permille: u32, rng: &mut dyn Rng) -> Duration {
    let spread = u64::from(rng.next_u32()) % (2 * u64::from(permille) + 1);
    let factor = 1_000 - u64::from(permille) + spread;
    Duration::from_millis(base.as_millis() as u64 * factor / 1_000)
}

/// A uniform delay in `low..=high`, with the same guarantee as [`jitter`].
pub(crate) fn uniform(low: Duration, high: Duration, rng: &mut dyn Rng) -> Duration {
    let span = high.saturating_sub(low).as_millis() as u64;
    low + Duration::from_millis(u64::from(rng.next_u32()) % (span + 1))
}

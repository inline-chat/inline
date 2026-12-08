//! Sans-IO Inline client core.
//!
//! Pure state machines a host runtime drives: structs in, structs out. Nothing
//! here opens a socket, reads a clock, touches a database, or spawns a task.
//!
//! - [`link`]: connection policy: when to open, when a link is dead, backoff.
//! - [`sync`]: update discovery, bucket catch-up, live ordering, and snapshot
//!   repair, with the store contract it writes through.
//!
//! The `testing` feature adds an in-process bucket server, an in-memory store,
//! and a deterministic driver with virtual time.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod link;
pub mod sync;

#[cfg(feature = "testing")]
pub mod testing;

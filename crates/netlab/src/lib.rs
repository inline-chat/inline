//! Deterministic network lab for Inline's client networking, sync and realtime
//! policies.
//!
//! A [`world::World`] runs one client against a model of the V3 server over a
//! simulated network with a fault script, in virtual time, from one seed. The
//! client composes the real `inline-core` connection policy and sync engine
//! with a configurable session ledger, so today's behaviour and candidates run
//! the same code. An oracle checks the end state (store equals the server's
//! journal, no write ran twice, every intent ended) and the report carries
//! latencies and costs.

#![forbid(unsafe_code)]

pub mod campaign;
pub mod client;
pub mod herd;
pub mod server;
pub mod sim;
pub mod wire;
pub mod world;

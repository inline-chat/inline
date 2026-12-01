//! Sans-IO Inline Protocol V3 session.
//!
//! [`Session`] is the record layer and request lifecycle of an Inline Protocol
//! connection as a plain state machine: structs in, structs out. It never opens
//! a socket, reads a clock, spawns a task, or draws randomness from anywhere but
//! the [`Rng`] it was given. A host runtime owns the WebSocket and drives it:
//!
//! ```ignore
//! let mut session = Session::new(SessionConfig::default(), start, now(), rng)?;
//! loop {
//!     // Drain after every input and every command.
//!     let deadline = loop {
//!         match session.poll_output() {
//!             Output::Transmit(transmit) => socket.send(transmit.bytes),
//!             Output::Event(event) => handle(event),
//!             Output::Timeout(deadline) => break deadline,
//!         }
//!     };
//!     select! {
//!         frame = socket.next() => session.handle_input(Input::Frame(now(), &frame)),
//!         _ = sleep_until(deadline) => session.handle_input(Input::Timeout(now())),
//!         closed = socket.closed() => session.handle_input(Input::LinkClosed(now())),
//!     }
//! }
//! ```
//!
//! Every request that is not cancelled gets exactly one terminal event: [`Event::Result`],
//! [`Event::MalformedResult`], or [`Event::Released`] when the session closes
//! first. `Released { transmitted: true }` means the server may have executed
//! it.
//!
//! The `testing` feature adds [`testing::FakeServer`], an in-process server
//! peer for deterministic tests without sockets or timers.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

mod clock;
mod rng;
mod session;
mod time;
mod wire;

#[cfg(feature = "testing")]
pub mod testing;

#[cfg(feature = "os-rng")]
pub use rng::OsRng;
pub use rng::{Rng, SeededRng};
pub use session::{
    Authorization, CloseReason, Event, Heartbeat, Input, Output, RequestId, SendError, Session,
    SessionConfig, Start, StartError, Transmit, is_bool_true,
};
pub use time::{Instant, Now};
pub use wire::{InvalidGzip, unpack_gzip};

#[cfg(test)]
mod assertions {
    fn send_sync<T: Send + Sync>() {}

    #[test]
    fn a_session_can_cross_threads_and_awaits() {
        send_sync::<crate::Session>();
    }
}

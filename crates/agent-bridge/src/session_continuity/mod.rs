//! Provider-neutral contracts for agent sessions.
//!
//! Drivers that implement [`harness`] own input, steering, interruption,
//! approvals and questions through one session stream.

pub mod harness;
mod types;

pub use types::{
    MAX_SESSION_PREVIEW_CHARS, MAX_SESSION_TITLE_CHARS, ProviderInstanceRef, ProviderSessionRef,
    SessionAvailability, SessionCheckpoint, SessionContractError, SessionPageCursor,
    SessionSummary,
};

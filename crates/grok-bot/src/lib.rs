//! Experimental, unofficial Grok Bot client and relay connector.
//!
//! Talks to Grok Bot (grok.com/bot) the way its web app does: one
//! WebSocket to `wss://grok.com/ws/bot/` authenticated with the owner's
//! grok.com session cookie, JSON-RPC requests and pushed events. Every one
//! of the owner's bots shares that socket and is mirrored to its own Inline
//! bot. The session comes from a one-time sign-in in the bridge's own
//! Chrome profile; no browser runs after that. Cookies and message text are
//! never logged.
//!
//! Not affiliated with or endorsed by xAI. Grok Bot can change this
//! interface at any time.

// Denied except for the fd setup between fork and exec in `browser`.
#![deny(unsafe_code)]

pub mod avatar;
pub mod browser;
pub mod connector;
pub mod error;
pub mod hub;
pub mod session;
pub mod wire;

pub use connector::{GrokAgentConnector, GrokSettings};
pub use error::{GrokError, GrokResult};
pub use hub::{Hub, HubEvent, SharedHub};
pub use session::Session;
pub use wire::{Agent, Entry};

pub(crate) fn ensure_crypto_provider() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

/// First six characters of an id, for logs.
pub fn redact_id(id: &str) -> String {
    let prefix: String = id.chars().take(6).collect();
    format!("{prefix}…")
}

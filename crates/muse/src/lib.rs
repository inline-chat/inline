//! Meta Muse link client and relay connector.
//!
//! Talks to the owner's Muse VM the way the Muse web client does: a
//! WebSocket to the Muse gateway, Noise `XX_25519_AESGCM_SHA256`, then
//! HTTP-like request streams (`/chat/stream`, `/chat/subscribe`, …). The
//! framing follows Meta's Muse Gadget SDK (Apache-2.0). Credentials come
//! from a signed-in web session held by the bridge's own headless browser
//! profile; this crate never sees cookies and never logs tokens.

// Denied except for the fd setup between fork and exec in `browser`.
#![deny(unsafe_code)]

pub mod browser;
pub mod client;
pub mod connector;
pub mod error;
pub mod link;
pub mod wire;

pub use browser::{BrowserConfig, BrowserCredentials};
pub use client::{ChatAck, ChatEvent, ChatImage, MAX_IMAGE_BYTES, MuseClient, SendChat};
pub use connector::{CredentialSource, FileCredentials, MuseConnector, MuseSettings};
pub use error::{MuseError, MuseResult};
pub use link::{Credentials, Link, LinkOptions, LinkStream, Response};

pub(crate) fn ensure_crypto_provider() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

/// First six characters of an id, for logs.
pub fn redact_id(id: &str) -> String {
    let prefix: String = id.chars().take(6).collect();
    format!("{prefix}…")
}

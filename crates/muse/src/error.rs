//! Errors. Messages never contain tokens, message text, or full ids.

/// Result alias.
pub type MuseResult<T> = Result<T, MuseError>;

/// Failures talking to a Muse VM.
#[derive(Debug, Clone, thiserror::Error)]
#[non_exhaustive]
pub enum MuseError {
    /// Could not reach the gateway (DNS, TCP, TLS, proxy).
    #[error("could not reach Muse: {0}")]
    Connect(String),
    /// The gateway refused the WebSocket upgrade with this HTTP status
    /// (401/403: credentials rejected or expired).
    #[error("Muse refused the connection (HTTP {0})")]
    Upgrade(u16),
    /// Noise handshake or transport failure.
    #[error("Muse link failed: {0}")]
    Noise(String),
    /// Malformed frame from the VM.
    #[error("{0}")]
    Wire(#[from] crate::wire::WireError),
    /// The link closed.
    #[error("Muse link closed{}", .0.as_deref().map(|r| format!(": {r}")).unwrap_or_default())]
    Closed(Option<String>),
    /// No answer in time.
    #[error("Muse did not answer {0} in time")]
    Timeout(&'static str),
    /// The VM answered with a non-success status.
    #[error("Muse returned HTTP {status} for {endpoint}")]
    Http {
        /// Status.
        status: i32,
        /// Endpoint template, without ids.
        endpoint: &'static str,
    },
    /// The VM reset the stream.
    #[error("Muse reset {endpoint} ({code})")]
    Reset {
        /// Endpoint template.
        endpoint: &'static str,
        /// Reset code.
        code: i32,
    },
    /// A response did not match the expected shape.
    #[error("unexpected Muse response from {0}")]
    Shape(&'static str),
    /// Credentials could not be obtained or refreshed.
    #[error("Muse sign-in needed: {0}")]
    NeedsLogin(String),
    /// Muse is not served from this network location.
    #[error("Muse isn't available from this network location: {0}")]
    Unavailable(String),
}

impl MuseError {
    /// Whether new credentials could fix this.
    pub fn is_auth(&self) -> bool {
        matches!(
            self,
            MuseError::Upgrade(401 | 403) | MuseError::NeedsLogin(_)
        )
    }
}

//! Errors. Messages never contain the session cookie or message text.

/// Result alias.
pub type GrokResult<T> = Result<T, GrokError>;

/// Failures talking to Grok Bot.
#[derive(Debug, Clone, thiserror::Error)]
#[non_exhaustive]
pub enum GrokError {
    /// Could not reach grok.com (DNS, TCP, TLS).
    #[error("could not reach Grok Bot: {0}")]
    Connect(String),
    /// grok.com refused the WebSocket upgrade with this HTTP status.
    #[error("Grok Bot refused the connection (HTTP {0})")]
    Upgrade(u16),
    /// grok.com refused this network rather than the session (a Cloudflare
    /// challenge or block, or a captive portal), with this HTTP status.
    #[error(
        "grok.com blocked the connection from this network (HTTP {0}); a VPN or proxy location may be flagged"
    )]
    Blocked(u16),
    /// The connection closed.
    #[error("Grok Bot connection closed")]
    Closed,
    /// No answer in time.
    #[error("Grok Bot did not answer {0} in time")]
    Timeout(&'static str),
    /// A JSON-RPC error. `retryable` comes from the server's error data.
    #[error("Grok Bot rejected {method}: {reason}")]
    Rpc {
        /// RPC or command name.
        method: String,
        /// Server reason code (no user content).
        reason: String,
        /// The server marked it retryable.
        retryable: bool,
    },
    /// A response did not match the expected shape.
    #[error("unexpected Grok Bot response from {0}")]
    Shape(&'static str),
    /// No usable session; the owner must sign in.
    #[error("Grok Bot sign-in needed: {0}")]
    NeedsLogin(String),
    /// Something else is using what this needs right now; try again later.
    #[error("{0}")]
    Busy(&'static str),
}

impl GrokError {
    /// Whether signing in again could fix this.
    pub fn is_auth(&self) -> bool {
        matches!(
            self,
            GrokError::Upgrade(401 | 403) | GrokError::NeedsLogin(_)
        )
    }

    /// Whether the same request may succeed later.
    pub fn is_retryable(&self) -> bool {
        match self {
            GrokError::Rpc { retryable, .. } => *retryable,
            GrokError::Connect(_)
            | GrokError::Closed
            | GrokError::Timeout(_)
            | GrokError::Busy(_)
            | GrokError::Blocked(_) => true,
            GrokError::Upgrade(status) => *status >= 500 || matches!(status, 408 | 429),
            GrokError::Shape(_) | GrokError::NeedsLogin(_) => false,
        }
    }
}

/// Shortens a transport error for logs.
pub(crate) fn short(text: &str) -> String {
    let mut out: String = text.chars().take(160).collect();
    if out.len() < text.len() {
        out.push('…');
    }
    out
}

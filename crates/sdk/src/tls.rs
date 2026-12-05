//! TLS setup shared by every SDK connection.
//!
//! The SDK uses one rustls crypto provider, aws-lc-rs, which offers the hybrid
//! post-quantum key exchange `X25519MLKEM768` first and still completes a
//! classical handshake with servers that do not support it.

/// Installs aws-lc-rs as the process-wide rustls crypto provider, unless the
/// process already installed one (the first install wins).
///
/// Idempotent and cheap. The SDK calls it before it builds an HTTP client or
/// opens a WebSocket, so most callers never need to. Call it yourself before
/// building your own `reqwest::Client` (for example for
/// [`ApiClient::try_with_http_client`](crate::ApiClient::try_with_http_client)):
/// this crate's `reqwest` is built without a provider of its own and panics
/// when none is installed.
pub fn ensure_crypto_provider() {
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

#[cfg(test)]
mod tests {
    use super::*;
    use rustls::NamedGroup;
    use rustls::crypto::CryptoProvider;

    #[test]
    fn installed_provider_prefers_hybrid_key_exchange() {
        ensure_crypto_provider();
        ensure_crypto_provider();
        let provider = CryptoProvider::get_default().expect("provider installed");
        assert_eq!(provider.kx_groups[0].name(), NamedGroup::X25519MLKEM768);
        assert!(
            provider
                .kx_groups
                .iter()
                .any(|group| group.name() == NamedGroup::X25519),
            "classical fallback stays available"
        );
    }
}

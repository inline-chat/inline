//! Its own test binary, so no other test can install the crypto provider first.

use inline_sdk::client_info;
use rustls::NamedGroup;
use rustls::crypto::CryptoProvider;

#[test]
fn http_client_builder_installs_the_hybrid_provider() {
    assert!(CryptoProvider::get_default().is_none());
    assert!(client_info::http_client_builder().build().is_ok());
    let provider = CryptoProvider::get_default().expect("builder installs the provider");
    assert_eq!(provider.kx_groups[0].name(), NamedGroup::X25519MLKEM768);
}

/// Handshake against a real TLS server, for example
/// `openssl s_server -accept 8443 -cert cert.pem -key key.pem -tls1_3 -groups X25519MLKEM768 -www`
/// with `INLINE_SDK_TLS_PROBE_URL=https://localhost:8443/`.
#[tokio::test]
#[ignore = "requires a local TLS server named by INLINE_SDK_TLS_PROBE_URL"]
async fn handshake_with_local_tls_server() {
    let url = std::env::var("INLINE_SDK_TLS_PROBE_URL").expect("INLINE_SDK_TLS_PROBE_URL");
    let client = client_info::http_client_builder()
        .danger_accept_invalid_certs(true)
        .build()
        .unwrap();
    let response = client.get(&url).send().await.expect("TLS handshake");
    let status = response.status();
    let body = response.text().await.unwrap();
    println!("status {status}");
    for line in body.lines().filter(|line| {
        line.contains("group") || line.starts_with("Protocol") || line.contains("Cipher is")
    }) {
        println!("{line}");
    }
    assert!(status.is_success());
}

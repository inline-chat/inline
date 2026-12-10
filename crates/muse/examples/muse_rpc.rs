//! Raw VM requests for probing: reads `METHOD PATH [JSON]` lines from stdin,
//! prints status and the first bytes of each body. Prints no tokens.
//!
//! `MUSE_PROFILE=dir [MUSE_SOCKS5=host:port] [MUSE_MAX=4000] muse_rpc < requests.txt`

use std::io::BufRead;
use std::time::Duration;

use inline_muse::connector::CredentialSource;
use inline_muse::{BrowserConfig, BrowserCredentials, LinkOptions, MuseClient};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = BrowserConfig {
        chrome: BrowserConfig::find_chrome().ok_or("no Chrome found")?,
        profile_dir: std::env::var("MUSE_PROFILE")?.into(),
        socks5: std::env::var("MUSE_SOCKS5").ok(),
        reuse_for: Duration::from_secs(600),
    };
    let max: usize = std::env::var("MUSE_MAX")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(4000);
    let source = BrowserCredentials::new(config.clone());
    let creds = source.credentials(true).await?;
    source.shutdown().await;
    let client = MuseClient::connect(
        &creds,
        &LinkOptions {
            socks5: config.socks5.clone(),
        },
    )
    .await?;
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.splitn(3, ' ');
        let method = parts.next().unwrap_or("GET");
        let path = parts.next().unwrap_or("/");
        let body = parts
            .next()
            .map(serde_json::from_str::<serde_json::Value>)
            .transpose()?;
        match client.link().request(method, path, body.as_ref()).await {
            Ok(r) => {
                let text = String::from_utf8_lossy(&r.body);
                let text: String = text.chars().take(max).collect();
                println!("== {method} {path} -> {}\n{text}\n", r.status);
            }
            Err(e) => println!("== {method} {path} -> error {e}\n"),
        }
    }
    Ok(())
}

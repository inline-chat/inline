//! Live check of the headless-Chrome credential source.
//!
//! `MUSE_PROFILE=dir [MUSE_SOCKS5=host:port] [MUSE_IMPORT_COOKIES=cookies.json] browser_check`
//! Imports cookies when given, gets fresh credentials, connects, reads identity.

use std::time::{Duration, Instant};

use inline_muse::connector::CredentialSource;
use inline_muse::{BrowserConfig, BrowserCredentials, MuseClient};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = BrowserConfig {
        chrome: BrowserConfig::find_chrome().ok_or("no Chrome found")?,
        profile_dir: std::env::var("MUSE_PROFILE")?.into(),
        socks5: std::env::var("MUSE_SOCKS5").ok(),
        reuse_for: Duration::from_secs(600),
    };
    if let Ok(path) = std::env::var("MUSE_IMPORT_COOKIES") {
        let n = inline_muse::browser::import_cookies(&config, path.as_ref()).await?;
        println!("imported {n} cookies");
    }
    let source = BrowserCredentials::new(config.clone());
    let t0 = Instant::now();
    let creds = source.credentials(true).await?;
    println!("credentials in {} ms: {creds:?}", t0.elapsed().as_millis());
    let client = MuseClient::connect(
        &creds,
        &inline_muse::LinkOptions {
            socks5: config.socks5.clone(),
        },
    )
    .await?;
    let identity = client.identity().await?;
    println!("identity ok: name set = {}", identity.get("name").is_some());
    let t1 = Instant::now();
    let again = source.credentials(false).await?;
    println!(
        "cached credentials in {} ms (same vm: {})",
        t1.elapsed().as_millis(),
        again.vm_id == creds.vm_id
    );
    source.shutdown().await;
    Ok(())
}

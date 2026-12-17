//! Live check of the terminal sign-in, driven from a file instead of a TTY.
//!
//! `MUSE_PROFILE=dir MUSE_ANSWERS=fifo [MUSE_SOCKS5=host:port] terminal_sign_in_check`
//! Prints each question muse.ai asks, reads the answer as the next line of
//! `MUSE_ANSWERS` (a named pipe works), then connects and reads identity.

use std::sync::Arc;
use std::time::Duration;

use inline_muse::browser::{SignInAsk, sign_in_in_terminal};
use inline_muse::connector::CredentialSource;
use inline_muse::{BrowserConfig, BrowserCredentials, MuseClient, MuseError};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::Mutex;

/// Prints the bridge's log lines to stderr.
struct Stderr;
impl log::Log for Stderr {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }
    fn log(&self, record: &log::Record) {
        if record.target().contains("muse") {
            eprintln!("LOG {} {}", record.level(), record.args());
        }
    }
    fn flush(&self) {}
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let _ = log::set_logger(&Stderr).map(|()| log::set_max_level(log::LevelFilter::Debug));
    let config = BrowserConfig {
        chrome: BrowserConfig::find_chrome().ok_or("no Chrome found")?,
        profile_dir: std::env::var("MUSE_PROFILE")?.into(),
        socks5: std::env::var("MUSE_SOCKS5").ok(),
        reuse_for: Duration::from_secs(600),
    };
    let answers = std::env::var("MUSE_ANSWERS")?;
    let lines = Arc::new(Mutex::new(None));
    let ask = |ask: SignInAsk| {
        let lines = lines.clone();
        let answers = answers.clone();
        async move {
            println!(
                "ASK {:?} retry={} page_says={:?}",
                ask.field, ask.retry, ask.page_says
            );
            let mut lines = lines.lock().await;
            if lines.is_none() {
                let file = tokio::fs::File::open(&answers)
                    .await
                    .map_err(|e| MuseError::NeedsLogin(format!("answers: {e}")))?;
                *lines = Some(BufReader::new(file).lines());
            }
            let line = lines
                .as_mut()
                .unwrap()
                .next_line()
                .await
                .map_err(|e| MuseError::NeedsLogin(format!("answers: {e}")))?
                .unwrap_or_default();
            println!("ANSWERED ({} chars)", line.trim().len());
            Ok(line)
        }
    };
    sign_in_in_terminal(&config, ask).await?;
    println!("signed in");
    let source = BrowserCredentials::new(config.clone());
    let creds = source.credentials(true).await?;
    let client = MuseClient::connect(
        &creds,
        &inline_muse::LinkOptions {
            socks5: config.socks5.clone(),
        },
    )
    .await?;
    let identity = client.identity().await?;
    println!("identity ok: name set = {}", identity.get("name").is_some());
    source.shutdown().await;
    Ok(())
}

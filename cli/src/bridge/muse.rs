//! Meta Muse bridge (personal alpha, hidden): an Inline bot that stands in
//! for the owner's Muse main chat.
//!
//! Like the Dots bridge it runs as one provider installation of the owner's
//! bridge service and hands the bot DM to [`inline_relay::Relay`], here with
//! the Muse connector. Muse issues VM credentials only to its web client, so
//! the bridge keeps its own Chrome profile (signed in once, then used
//! headless) and an optional SOCKS5 proxy for regions Muse does not serve.

use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use inline_client::{ClientEvent, InlineClient, InlineId, LosslessEventReceiver, SqliteStore};
use inline_muse::browser::{self, BrowserConfig, BrowserCredentials};
use inline_muse::connector::CredentialSource;
use inline_muse::{LinkOptions, MuseClient, MuseConnector, MuseSettings};
use inline_relay::{Relay, RelayConfig, RelayHealth, RelayStore};

use super::account::ProviderInstallationConfig;
use super::dots::{BotDm, relay_event};
use super::supervisor::{ProviderConnectionLease, ProviderReadiness};

/// Provider id of the Muse bridge.
pub(crate) const MUSE_PROVIDER_ID: &str = "muse";
/// Display name.
pub(crate) const MUSE_DISPLAY_NAME: &str = "Muse";

const LOG: &str = "inline::bridge::muse";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(600);

/// Per-user Muse settings, kept beside the bridge's Chrome profile.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub(crate) struct MuseLocalSettings {
    /// SOCKS5 proxy (`host:port`) for both the browser and the link.
    #[serde(default)]
    pub(crate) socks5: Option<String>,
    /// Chrome executable; found automatically when unset.
    #[serde(default)]
    pub(crate) chrome: Option<PathBuf>,
}

fn muse_home() -> io::Result<PathBuf> {
    if let Some(data_dir) = std::env::var_os("INLINE_DATA_DIR") {
        return Ok(PathBuf::from(data_dir).join("muse"));
    }
    let home = std::env::var_os("HOME").ok_or_else(|| io::Error::other("HOME is not set"))?;
    Ok(PathBuf::from(home).join(".local/share/inline/muse"))
}

fn settings_path() -> io::Result<PathBuf> {
    Ok(muse_home()?.join("settings.json"))
}

pub(crate) fn load_settings() -> MuseLocalSettings {
    settings_path()
        .ok()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub(crate) fn save_settings(settings: &MuseLocalSettings) -> io::Result<()> {
    let home = muse_home()?;
    std::fs::create_dir_all(&home)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&home, std::fs::Permissions::from_mode(0o700))?;
    }
    std::fs::write(settings_path()?, serde_json::to_vec_pretty(settings)?)
}

pub(crate) fn browser_config(settings: &MuseLocalSettings) -> Result<BrowserConfig, String> {
    let chrome = settings
        .chrome
        .clone()
        .or_else(BrowserConfig::find_chrome)
        .ok_or("Google Chrome or Chromium is required for the Muse bridge; install it or pass --chrome")?;
    Ok(BrowserConfig {
        chrome,
        profile_dir: muse_home()
            .map_err(|e| e.to_string())?
            .join("chrome-profile"),
        socks5: settings.socks5.clone(),
        reuse_for: Duration::from_secs(10 * 60),
    })
}

/// The Chrome executable the bridge will drive, for the provider probe.
pub(crate) fn runtime_executable() -> Result<PathBuf, String> {
    browser_config(&load_settings()).map(|config| config.chrome)
}

/// Signs the bridge profile in (imported cookies, an existing session, or a
/// visible sign-in window) and returns the Muse's name.
pub(crate) async fn prepare(
    settings: &MuseLocalSettings,
    import_cookies: Option<&Path>,
    allow_window: bool,
) -> Result<String, String> {
    save_settings(settings).map_err(|e| format!("could not save Muse settings: {e}"))?;
    let config = browser_config(settings)?;
    if let Some(path) = import_cookies {
        let count = browser::import_cookies(&config, path)
            .await
            .map_err(|e| e.to_string())?;
        log::info!(target: LOG, "imported {count} muse.ai cookies");
    }
    let source = BrowserCredentials::new(config.clone());
    let mut creds = source.credentials(true).await;
    if let Err(error) = &creds
        && error.is_auth()
        && allow_window
    {
        source.shutdown().await;
        eprintln!("Sign in to Muse in the Chrome window that opened (waiting up to 10 minutes)…");
        browser::login(&config, SIGN_IN_TIMEOUT)
            .await
            .map_err(|e| e.to_string())?;
        creds = source.credentials(true).await;
    }
    let result = async {
        let creds = creds.map_err(|e| e.to_string())?;
        let client = MuseClient::connect(
            &creds,
            &LinkOptions {
                socks5: settings.socks5.clone(),
            },
        )
        .await
        .map_err(|e| e.to_string())?;
        let identity = client.identity().await.map_err(|e| e.to_string())?;
        Ok(identity
            .get("name")
            .and_then(|n| n.as_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(MUSE_DISPLAY_NAME)
            .to_string())
    }
    .await;
    source.shutdown().await;
    result
}

pub(crate) struct MuseLaunch<'a> {
    pub(crate) installation: &'a ProviderInstallationConfig,
    pub(crate) owner_user_id: i64,
    pub(crate) dm_chat_id: InlineId,
    pub(crate) bot: InlineClient,
    pub(crate) bot_store: SqliteStore,
    pub(crate) inline_events: LosslessEventReceiver,
    pub(crate) connection_lease: &'a ProviderConnectionLease,
    pub(crate) readiness: Option<&'a ProviderReadiness>,
    pub(crate) external_shutdown: Option<tokio::sync::watch::Receiver<bool>>,
    pub(crate) standalone_runtime: bool,
    pub(crate) owner_control: Option<Arc<super::owner_control::OwnerControl>>,
    pub(crate) profile: Option<super::dots::ProfileSync>,
}

/// Serves the Muse relay until shutdown.
pub(crate) async fn run_muse_relay(
    launch: MuseLaunch<'_>,
) -> Result<(), Box<dyn std::error::Error>> {
    let MuseLaunch {
        installation,
        owner_user_id,
        dm_chat_id,
        bot,
        bot_store,
        mut inline_events,
        connection_lease,
        readiness,
        mut external_shutdown,
        standalone_runtime,
        owner_control,
        profile,
    } = launch;
    let mut best_effort = bot.subscribe();
    let settings = load_settings();
    let browser = Arc::new(BrowserCredentials::new(browser_config(&settings)?));
    let connector = Arc::new(MuseConnector::new(
        browser.clone() as Arc<dyn CredentialSource>,
        MuseSettings {
            link: LinkOptions {
                socks5: settings.socks5.clone(),
            },
            ..MuseSettings::default()
        },
    ));
    let store = Arc::new(RelayStore::open(
        &installation.state_dir.join("muse-relay.sqlite"),
    )?);
    let side = Arc::new(
        BotDm::new(
            bot.clone(),
            bot_store.clone(),
            dm_chat_id,
            profile,
            owner_control,
        )?
        .with_network("Muse"),
    );
    let relay = Arc::new(
        Relay::new(
            connector,
            side,
            store,
            RelayConfig {
                owner_user_id,
                agent_name: "Muse".into(),
                network_name: "Muse".into(),
                request_salt: format!("bot-{}", installation.bot_user_id),
                mirror_owner_default: true,
            },
        )
        .with_sign_out_notice("Run `inline setup muse` on this machine to sign in."),
    );
    relay.recover().await?;

    let (stop, stopped) = tokio::sync::watch::channel(false);
    let mut remote = {
        let relay = relay.clone();
        tokio::spawn(async move { relay.run_remote(stopped).await })
    };
    let mut health = relay.health();
    let installation_id = installation.installation_id.clone();
    let report = |health: &RelayHealth| {
        let Some(readiness) = readiness else { return };
        match &health.connector {
            Some(inline_relay::ConnectorHealth::NeedsLogin(detail)) => {
                readiness.mark_needs_setup(&installation_id, &format!("Muse: {detail}"))
            }
            Some(inline_relay::ConnectorHealth::Degraded(detail)) => {
                readiness.mark_restarting_with_detail(&installation_id, detail)
            }
            Some(inline_relay::ConnectorHealth::Ready) => readiness.mark_ready(&installation_id),
            None => readiness.mark_restarting(&installation_id),
        }
    };
    report(&health.borrow());
    eprintln!("Muse bridge ready for @{}.", installation.bot_username);

    let mut remote_delay = Duration::from_secs(3);
    let result: Result<(), Box<dyn std::error::Error>> = loop {
        tokio::select! {
            _ = super::wait_for_standalone_termination(standalone_runtime) => break Ok(()),
            _ = super::setup::wait_for_control_shutdown(&mut external_shutdown) => break Ok(()),
            outcome = &mut remote => {
                match outcome {
                    Ok(Ok(())) => log::warn!(target: LOG, "remote worker ended unexpectedly"),
                    Ok(Err(error)) => log::warn!(target: LOG, "remote worker failed: {error}"),
                    Err(error) => log::warn!(target: LOG, "remote worker task failed: {error}"),
                }
                // Keep a sign-in problem visible; anything else is a reconnect.
                if !matches!(health.borrow().connector, Some(inline_relay::ConnectorHealth::NeedsLogin(_))) {
                    relay.set_connector_health(inline_relay::ConnectorHealth::Degraded("reconnecting to Muse".into()));
                }
                report(&health.borrow());
                let relay = relay.clone();
                let mut stopped = stop.subscribe();
                let delay = remote_delay;
                remote = tokio::spawn(async move {
                    tokio::select! {
                        _ = tokio::time::sleep(delay) => {}
                        _ = stopped.changed() => return Ok(()),
                    }
                    relay.run_remote(stopped).await
                });
                remote_delay = (remote_delay * 2).min(Duration::from_secs(120));
            }
            changed = health.changed() => {
                if changed.is_ok() {
                    if matches!(health.borrow().connector, Some(inline_relay::ConnectorHealth::Ready)) {
                        remote_delay = Duration::from_secs(3);
                    }
                    report(&health.borrow());
                }
            }
            event = best_effort.recv() => {
                if let Ok(event @ ClientEvent::Typing { .. }) = event
                    && let Some(event) = relay_event(&event, dm_chat_id)
                    && let Err(error) = relay.handle_inline(event).await
                {
                    log::debug!(target: LOG, "typing not applied: {error}");
                }
            }
            delivery = inline_events.recv_delivery() => {
                let Some(delivery) = delivery else {
                    break Err(io::Error::other("Inline event stream ended").into());
                };
                connection_lease.observe(delivery.event(), &bot);
                // Muse is personal: only the owner's DM traffic is relayed.
                if let Some(event) = relay_event(delivery.event(), dm_chat_id)
                    && let Err(error) = relay.handle_inline(event).await
                {
                    log::warn!(target: LOG, "inline event not applied: {error}");
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    continue;
                }
                if let Err(error) = delivery.ack().await { break Err(error.into()); }
            }
        }
    };
    let _ = stop.send(true);
    match tokio::time::timeout(Duration::from_secs(10), &mut remote).await {
        Ok(Ok(Err(error))) => log::warn!(target: LOG, "relay stopped: {error}"),
        Ok(Err(error)) => log::warn!(target: LOG, "relay task failed: {error}"),
        Err(_) => {
            remote.abort();
            let _ = remote.await;
        }
        _ => {}
    }
    browser.shutdown().await;
    bot.shutdown().await?;
    result
}

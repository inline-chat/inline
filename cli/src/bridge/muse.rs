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
use super::dots::{
    BotDm, RelayHost, admit_guest, guest_candidate, relay_event, report_readiness, serve_relay,
};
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
    if allow_window {
        eprintln!("Checking for a Muse session in the bridge's browser profile…");
    }
    let mut creds = source.credentials(true).await;
    if let Err(error) = &creds
        && error.is_auth()
        && allow_window
    {
        source.shutdown().await;
        eprintln!("{}", sign_in_instructions(SIGN_IN_TIMEOUT));
        sign_in_with_progress(&config).await?;
        eprintln!("Signed in. Connecting to your Muse…");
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

fn sign_in_instructions(timeout: Duration) -> String {
    format!(
        "Sign in to Muse in the new Chrome window. It is a separate Chrome with its own \
         Dock icon, so it may open behind this one.\n\
         Keep \"Remember this device\" checked: Muse sessions last about a week, and the \
         bridge renews them with that remembered sign-in.\n\
         Waiting up to {} minutes; closing the window or Ctrl-C cancels.",
        timeout.as_secs() / 60
    )
}

/// Runs the visible sign-in, printing how long is left every two minutes.
async fn sign_in_with_progress(config: &BrowserConfig) -> Result<(), String> {
    let started = std::time::Instant::now();
    let login = browser::login(config, SIGN_IN_TIMEOUT);
    tokio::pin!(login);
    let mut ticker = tokio::time::interval(Duration::from_secs(120));
    ticker.tick().await;
    loop {
        tokio::select! {
            result = &mut login => {
                return result.map_err(|e| e.to_string());
            }
            _ = ticker.tick() => {
                let left = SIGN_IN_TIMEOUT.saturating_sub(started.elapsed());
                eprintln!(
                    "Still waiting for Muse sign-in ({} min left)…",
                    left.as_secs().div_ceil(60)
                );
            }
        }
    }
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
    let installation_id = installation.installation_id.clone();
    let report = |health: &RelayHealth| {
        report_readiness(readiness, &installation_id, health, &|detail| {
            format!("Muse: {detail}")
        })
    };
    eprintln!("Muse bridge ready for @{}.", installation.bot_username);
    let stop = async {
        tokio::select! {
            _ = super::wait_for_standalone_termination(standalone_runtime) => {}
            _ = super::setup::wait_for_control_shutdown(&mut external_shutdown) => {}
        }
    };
    // The owner's DM, plus mentions elsewhere by the owner or people it's
    // shared with; each chat gets its own Muse side chat.
    let result = serve_relay(
        RelayHost {
            label: "",
            log_target: LOG,
            network: "Muse",
            relay,
            bot: &bot,
            inline_events: &mut inline_events,
            dm_chat_id,
            connection_lease: Some(connection_lease),
            report: &report,
        },
        stop,
        async |event: &ClientEvent| match guest_candidate(event, dm_chat_id, owner_user_id) {
            Some(candidate) => admit_guest(&bot, &bot_store, dm_chat_id, candidate).await,
            None => relay_event(event, dm_chat_id),
        },
    )
    .await
    .map_err(io::Error::other);
    browser.shutdown().await;
    bot.shutdown().await?;
    Ok(result?)
}

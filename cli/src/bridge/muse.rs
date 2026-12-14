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

use inline_client::{InlineClient, InlineId, LosslessEventReceiver, SqliteStore};
use inline_muse::browser::{self, BrowserConfig, BrowserCredentials};
use inline_muse::connector::CredentialSource;
use inline_muse::{LinkOptions, MuseClient, MuseConnector, MuseSettings};
use inline_relay::{Relay, RelayConfig, RelayHealth, RelayStore};

use super::account::ProviderInstallationConfig;
use super::dots::{BotDm, RelayHost, report_readiness, serve_relay};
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
        .ok_or_else(missing_chrome_hint)?;
    if let Some(reason) = unusable_chrome(&chrome) {
        return Err(reason);
    }
    Ok(BrowserConfig {
        chrome,
        profile_dir: muse_home()
            .map_err(|e| e.to_string())?
            .join("chrome-profile"),
        socks5: settings.socks5.clone(),
        reuse_for: Duration::from_secs(10 * 60),
    })
}

fn missing_chrome_hint() -> String {
    if cfg!(target_os = "linux") {
        "Google Chrome is required for the Muse bridge. On Debian or Ubuntu: \
         `curl -fsSLO https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
         && sudo apt install ./google-chrome-stable_current_amd64.deb`, then run this again \
         (or pass --chrome with its path)"
            .into()
    } else {
        "Google Chrome is required for the Muse bridge; install it from google.com/chrome \
         or pass --chrome"
            .into()
    }
}

/// Chromium from snap can't use the bridge's profile folder: snaps may not
/// write hidden folders in the home directory (~/.local/share/inline).
fn unusable_chrome(chrome: &Path) -> Option<String> {
    let resolved = std::fs::canonicalize(chrome).unwrap_or_else(|_| chrome.to_path_buf());
    let snap = resolved.starts_with("/snap") || is_snap_wrapper(&resolved);
    snap.then(|| {
        format!(
            "{} is the snap Chromium, which can't use the bridge's profile folder. {}",
            chrome.display(),
            missing_chrome_hint()
        )
    })
}

/// Ubuntu's /usr/bin/chromium-browser is a small script that runs the snap.
fn is_snap_wrapper(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.len() < 16 * 1024)
        && std::fs::read_to_string(path).is_ok_and(|text| text.contains("/snap/bin/chromium"))
}

/// The Chrome executable the bridge will drive, for the provider probe.
pub(crate) fn runtime_executable() -> Result<PathBuf, String> {
    browser_config(&load_settings()).map(|config| config.chrome)
}

/// How `inline setup muse` may sign the bridge profile in when it has no
/// muse.ai session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MuseSignIn {
    /// Not at all (JSON output, no terminal): report that a sign-in is needed.
    None,
    /// In a visible Chrome window on this computer's screen.
    Window,
    /// Questions in this terminal, typed into a headless Chrome. For SSH
    /// sessions and machines with no display.
    Terminal,
}

impl MuseSignIn {
    /// Terminal over SSH or when no window can open (Linux without a
    /// display), a window otherwise. Both need someone at the terminal.
    pub(crate) fn choose(interactive: bool, force_terminal: bool, remote: bool) -> Self {
        Self::choose_with(interactive, force_terminal, remote, has_display())
    }

    fn choose_with(interactive: bool, force_terminal: bool, remote: bool, display: bool) -> Self {
        if !interactive {
            MuseSignIn::None
        } else if force_terminal || remote || !display {
            MuseSignIn::Terminal
        } else {
            MuseSignIn::Window
        }
    }
}

/// Whether a Chrome window can open on this machine's screen.
fn has_display() -> bool {
    if cfg!(target_os = "macos") {
        return true;
    }
    ["DISPLAY", "WAYLAND_DISPLAY"]
        .iter()
        .any(|key| std::env::var_os(key).is_some_and(|v| !v.is_empty()))
}

/// Signs the bridge profile in (imported cookies, an existing session, a
/// visible sign-in window or questions in the terminal) and returns the
/// Muse's name.
pub(crate) async fn prepare(
    settings: &MuseLocalSettings,
    import_cookies: Option<&Path>,
    sign_in: MuseSignIn,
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
    if sign_in != MuseSignIn::None {
        eprintln!("Checking for a Muse session in the bridge's browser profile…");
    }
    let mut creds = source.credentials(true).await;
    if let Err(error) = &creds
        && error.is_auth()
        && sign_in != MuseSignIn::None
    {
        source.shutdown().await;
        match sign_in {
            MuseSignIn::Window => {
                eprintln!("{}", sign_in_instructions(SIGN_IN_TIMEOUT));
                sign_in_with_progress(&config).await?;
            }
            MuseSignIn::Terminal => {
                eprintln!(
                    "Sign in to Muse here. Your answers go only to muse.ai, typed into the \
                     bridge's own headless Chrome. Leave an answer empty to cancel."
                );
                browser::sign_in_in_terminal(&config, ask_in_terminal)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            MuseSignIn::None => unreachable!(),
        }
        eprintln!("Signed in. Connecting to your Muse…");
        creds = source.credentials(true).await;
    }
    if sign_in == MuseSignIn::None
        && let Err(error) = &creds
        && error.is_auth()
    {
        source.shutdown().await;
        return Err(format!(
            "{error}. Run `inline setup muse` in a terminal to sign in, or pass \
             --import-cookies"
        ));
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
        "Sign in to Muse in the new Chrome window. It is a separate Chrome, so it may \
         open behind this one.\n\
         Keep \"Remember this device\" checked: Muse sessions last about a week, and the \
         bridge renews them with that remembered sign-in.\n\
         Waiting up to {} minutes; closing the window or Ctrl-C cancels.",
        timeout.as_secs() / 60
    )
}

/// Asks the person at the terminal what muse.ai wants next.
async fn ask_in_terminal(ask: browser::SignInAsk) -> inline_muse::MuseResult<String> {
    tokio::task::spawn_blocking(move || prompt_sign_in(&ask))
        .await
        .map_err(|_| inline_muse::MuseError::NeedsLogin("sign-in prompt failed".into()))?
        .map_err(|_| inline_muse::MuseError::NeedsLogin("sign-in cancelled".into()))
}

fn prompt_sign_in(ask: &browser::SignInAsk) -> dialoguer::Result<String> {
    use browser::SignInField;
    if let Some(line) = &ask.page_says {
        eprintln!("muse.ai: {line}");
    } else if ask.retry {
        eprintln!("muse.ai didn't take that. Try again.");
    }
    match ask.field {
        SignInField::Contact => dialoguer::Input::<String>::new()
            .with_prompt("Muse account email or mobile number")
            .allow_empty(true)
            .interact_text(),
        SignInField::Code => {
            if !ask.retry && ask.page_says.is_none() {
                eprintln!("Muse sent you a code by email or text.");
            }
            eprintln!("Keeping \"Remember this device\" on, so the bridge can renew its session.");
            dialoguer::Input::<String>::new()
                .with_prompt("Code from Muse")
                .allow_empty(true)
                .interact_text()
        }
        SignInField::Password => dialoguer::Password::new()
            .with_prompt("Muse account password")
            .allow_empty_password(true)
            .interact(),
    }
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
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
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
        &bot_store,
        owner_user_id,
    )
    .await
    .map_err(io::Error::other);
    browser.shutdown().await;
    bot.shutdown().await?;
    Ok(result?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signs_in_from_the_terminal_where_no_window_can_be_seen() {
        // At a Mac or a Linux desktop: a window.
        assert_eq!(
            MuseSignIn::choose_with(true, false, false, true),
            MuseSignIn::Window
        );
        // Over SSH, with no display, or when asked: the terminal.
        assert_eq!(
            MuseSignIn::choose_with(true, false, true, true),
            MuseSignIn::Terminal
        );
        assert_eq!(
            MuseSignIn::choose_with(true, false, false, false),
            MuseSignIn::Terminal
        );
        assert_eq!(
            MuseSignIn::choose_with(true, true, false, true),
            MuseSignIn::Terminal
        );
        // Nobody at a terminal: no sign-in at all.
        assert_eq!(
            MuseSignIn::choose_with(false, true, true, false),
            MuseSignIn::None
        );
    }

    #[test]
    fn spots_the_snap_chromium_wrapper() {
        let dir = std::env::temp_dir().join(format!("inline-muse-snap-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let wrapper = dir.join("chromium-browser");
        std::fs::write(&wrapper, "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n").unwrap();
        let real = dir.join("google-chrome");
        std::fs::write(&real, "\x7fELF").unwrap();
        assert!(unusable_chrome(&wrapper).is_some());
        assert!(unusable_chrome(&real).is_none());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

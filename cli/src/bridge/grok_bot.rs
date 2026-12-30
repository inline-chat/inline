//! Grok Bot bridge (experimental, hidden): every one of the owner's Grok
//! Bots becomes its own Inline bot.
//!
//! The installation's bot stands in for the owner's main Grok bot. Each of
//! the owner's other bots gets an extra Inline bot that this installation
//! creates and keeps (token and DM in its state dir, owner-only), so the
//! account gains no new provider entries. All of them share one Grok Bot
//! socket; each has its own relay, DM and profile sync.
//!
//! The roster stays in step while the bridge runs: a bot added in Grok gets
//! an Inline bot (or a notice in the main DM saying why it couldn't), and a
//! bot deleted in Grok has its Inline bot deleted once two fresh listings
//! agree it is gone. An extra Inline bot the owner deletes in Inline stops
//! that Grok bot's mirror until `inline setup grok-bot` runs again.
//!
//! Avatars are Grok's own shapes and colors, read from Grok's avatar
//! picker in the bridge's Chrome profile (see `inline_grok_bot::avatar`).
//!
//! Unofficial: it speaks the private protocol of Grok Bot's web app with
//! the owner's grok.com session, saved once from a sign-in in the bridge's
//! own Chrome profile. Grok can change or block it at any time.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use futures_util::stream::FuturesUnordered;
use inline_client::{
    AuthCredential, AuthToken, ClientIdentity, ConnectRequest, InlineClient, InlineId,
    LosslessEventReceiver, SdkBackend, SqliteStore,
};
use inline_grok_bot::avatar::Avatars;
use inline_grok_bot::browser::{self, CaptureConfig};
use inline_grok_bot::{Agent, GrokAgentConnector, GrokSettings, HubEvent, SharedHub};
use inline_protocol::proto;
use inline_relay::{
    ConnectorHealth, InlinePost, InlineSide, Relay, RelayConfig, RelayHealth, RelayStore,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, watch};
use tokio::time::Instant;

use super::account::ProviderInstallationConfig;
use super::dots::{BotDm, ProfileSync, RelayHost, report_readiness, serve_relay};
use super::supervisor::{ProviderConnectionLease, ProviderReadiness};

/// Provider id of the Grok Bot bridge.
pub(crate) const GROKBOT_PROVIDER_ID: &str = "grokbot";
/// Display name.
pub(crate) const GROKBOT_DISPLAY_NAME: &str = "Grok Bot";

const LOG: &str = "inline::bridge::grokbot";
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(600);
const BOTS_FILE: &str = "grokbot-bots.json";
const SETUP_GENERATION_FILE: &str = "setup-generation";
const SIGN_IN_AGAIN: &str = "sign in again with `inline setup grok-bot`";
/// How often the Grok roster is read even without a roster event.
const ROSTER_POLL: Duration = Duration::from_secs(60);
/// How often the extra Inline bots are checked against the owner's bots.
const INLINE_BOTS_CHECK: Duration = Duration::from_secs(10 * 60);
/// How soon a bot found missing in Inline is checked again.
const INLINE_BOTS_CONFIRM: Duration = Duration::from_secs(60);
/// Fresh listings that must agree a bot is gone before it is removed.
const GONE_CONFIRMATIONS: u32 = 2;
/// And for at least this long, so one bad stretch of Grok answers can't
/// delete a bot.
const GONE_FOR: Duration = Duration::from_secs(5 * 60);
const ADD_RETRY_FIRST: Duration = Duration::from_secs(5 * 60);
const ADD_RETRY_MAX: Duration = Duration::from_secs(6 * 60 * 60);

/// Per-user settings, beside the bridge's Chrome profile and session.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct GrokBotLocalSettings {
    /// Chrome executable for sign-in; found automatically when unset.
    #[serde(default)]
    pub(crate) chrome: Option<PathBuf>,
}

fn grokbot_home() -> io::Result<PathBuf> {
    if let Some(data_dir) = std::env::var_os("INLINE_DATA_DIR") {
        return Ok(PathBuf::from(data_dir).join("grokbot"));
    }
    let home = std::env::var_os("HOME").ok_or_else(|| io::Error::other("HOME is not set"))?;
    Ok(PathBuf::from(home).join(".local/share/inline/grokbot"))
}

fn save_settings(settings: &GrokBotLocalSettings) -> io::Result<()> {
    let home = grokbot_home()?;
    super::ensure_private_dir(&home)?;
    std::fs::write(
        home.join("settings.json"),
        serde_json::to_vec_pretty(settings)?,
    )
}

fn load_settings(home: &Path) -> GrokBotLocalSettings {
    std::fs::read_to_string(home.join("settings.json"))
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// Chrome and profile for reading Grok's avatar picker, when Chrome exists.
fn capture_config(home: &Path) -> Option<CaptureConfig> {
    let chrome = load_settings(home).chrome.or_else(browser::find_chrome)?;
    Some(CaptureConfig {
        chrome,
        profile_dir: home.join("chrome-profile"),
        session_path: home.join("session.json"),
    })
}

fn avatars(home: &Path) -> Avatars {
    let avatars = Avatars::new(home.join("avatar-kit.json"), capture_config(home));
    // Shown when a bot has no Grok look or its look can't be drawn.
    match super::provider::provider_profile_asset("grokbot") {
        Some(asset) => avatars.with_default(asset.bytes.to_vec()),
        None => avatars,
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/// When setup last ran; exclusions older than that are lifted.
fn setup_generation(home: &Path) -> i64 {
    std::fs::read_to_string(home.join(SETUP_GENERATION_FILE))
        .ok()
        .and_then(|text| text.trim().parse().ok())
        .unwrap_or(0)
}

/// The executable recorded for the provider. Grok Bot needs no local
/// runtime once signed in, so it is the bridge itself.
pub(crate) fn runtime_executable() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|error| error.to_string())
}

/// Signs in (imported cookies, the saved session, or a visible Chrome
/// window), reads the avatar shapes, and returns the main Grok bot's name.
/// Running setup again brings back bots whose Inline bot was deleted.
pub(crate) async fn prepare(
    settings: &GrokBotLocalSettings,
    import_cookies: Option<&Path>,
    allow_window: bool,
) -> Result<String, String> {
    save_settings(settings).map_err(|e| format!("could not save Grok Bot settings: {e}"))?;
    let home = grokbot_home().map_err(|e| e.to_string())?;
    let session = home.join("session.json");
    if let Some(path) = import_cookies {
        browser::import_cookies(path, &session)
            .await
            .map_err(|e| e.to_string())?;
    }
    let shared = SharedHub::new(session.clone());
    let hub = match shared.get().await {
        Ok(hub) => hub,
        Err(error) if error.is_auth() && allow_window => {
            let chrome = settings
                .chrome
                .clone()
                .or_else(browser::find_chrome)
                .ok_or("Google Chrome or another Chromium browser is needed to sign in (not the snap Chromium); install it, pass --chrome, or use --import-cookies")?;
            eprintln!(
                "Sign in to Grok in the Chrome window that opened (waiting up to 10 minutes)…"
            );
            crate::telemetry::report_sign_in_trouble_here();
            browser::login(
                &chrome,
                &home.join("chrome-profile"),
                &session,
                SIGN_IN_TIMEOUT,
            )
            .await
            .map_err(|e| e.to_string())?;
            shared.get().await.map_err(|e| e.to_string())?
        }
        Err(error) => return Err(error.to_string()),
    };
    let main = hub.main_agent_id().await.map_err(|e| e.to_string())?;
    let agents = hub.list_agents().await.map_err(|e| e.to_string())?;
    std::fs::write(home.join(SETUP_GENERATION_FILE), now_ms().to_string())
        .map_err(|e| format!("could not save Grok Bot settings: {e}"))?;
    if let (Some(capture), Some(main)) = (capture_config(&home), main.as_deref()) {
        eprintln!("Reading your bots' avatars from Grok…");
        match browser::capture_avatar_kit(&capture, main).await {
            Ok(kit) => kit
                .save(&home.join("avatar-kit.json"))
                .map_err(|e| format!("could not save the avatars: {e}"))?,
            Err(error) => eprintln!(
                "Couldn't read the avatars from Grok ({error}); the bridge draws them approximately and tries again later."
            ),
        }
    }
    let mirrored: Vec<&Agent> = agents.iter().filter(|a| a.is_mirrorable()).collect();
    let main_name = mirrored
        .iter()
        .find(|a| Some(&a.id) == main.as_ref())
        .map(|a| a.name.clone())
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| GROKBOT_DISPLAY_NAME.to_string());
    let others: Vec<&str> = mirrored
        .iter()
        .filter(|a| Some(&a.id) != main.as_ref())
        .map(|a| a.name.as_str())
        .collect();
    if !others.is_empty() {
        eprintln!(
            "Your other Grok bots ({}) get their own Inline bots when the bridge starts.",
            others.join(", ")
        );
    }
    Ok(main_name)
}

/// The installation's record of the bots it manages.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct ManagedBots {
    /// The Grok agent the installation's own bot stands in for.
    #[serde(default)]
    main_agent_id: Option<String>,
    /// Extra Inline bots, one per other Grok bot.
    #[serde(default)]
    satellites: Vec<Satellite>,
    /// Grok bots not mirrored because the owner deleted their Inline bot.
    #[serde(default)]
    excluded: Vec<Exclusion>,
    /// Notices already posted in the main DM.
    #[serde(default)]
    notices: BTreeSet<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Satellite {
    agent_id: String,
    /// The Grok bot's name when last seen, for notices.
    #[serde(default)]
    name: String,
    bot_user_id: i64,
    bot_username: String,
    bot_token: String,
    dm_chat_id: i64,
    #[serde(default)]
    cursor_seeded: bool,
    /// The bridge was signed in to another Grok account after this bot was
    /// added. Its Inline bot is kept, unserved, until Grok lists it again.
    #[serde(default)]
    other_account: bool,
}

impl std::fmt::Debug for Satellite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Satellite")
            .field("bot_user_id", &self.bot_user_id)
            .finish_non_exhaustive()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Exclusion {
    agent_id: String,
    /// Milliseconds since the epoch.
    at: i64,
}

/// The Inline bots kept for the owner's other Grok bots, beside the
/// installation's own.
pub(crate) fn extra_bot_user_ids(state_dir: &Path) -> Vec<i64> {
    ManagedBots::load(state_dir)
        .satellites
        .iter()
        .map(|satellite| satellite.bot_user_id)
        .collect()
}

impl ManagedBots {
    fn load(state_dir: &Path) -> Self {
        std::fs::read_to_string(state_dir.join(BOTS_FILE))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn save(&self, state_dir: &Path) -> Result<(), String> {
        super::write_private_json(&state_dir.join(BOTS_FILE), self).map_err(|e| e.to_string())
    }

    /// Takes in Grok's main bot and list; returns whether anything changed.
    /// A new main bot in a list without the old one is another account: the
    /// bots it doesn't list were not deleted, so they are set aside.
    fn follow(&mut self, main: Option<&String>, list: &[Agent]) -> bool {
        let listed = |id: &str| list.iter().any(|agent| agent.id == id);
        let mut changed = false;
        if let Some(main) = main
            && self.main_agent_id.as_ref() != Some(main)
        {
            let another = self
                .main_agent_id
                .as_deref()
                .is_some_and(|old| !listed(old));
            for satellite in &mut self.satellites {
                satellite.other_account |= another && !listed(&satellite.agent_id);
            }
            self.main_agent_id = Some(main.clone());
            changed = true;
        }
        for satellite in &mut self.satellites {
            if satellite.other_account && listed(&satellite.agent_id) {
                satellite.other_account = false;
                changed = true;
            }
        }
        changed
    }

    fn is_excluded(&self, agent_id: &str) -> bool {
        self.excluded.iter().any(|e| e.agent_id == agent_id)
    }
}

fn bot_name(agent: &Agent) -> String {
    if agent.name.trim().is_empty() {
        GROKBOT_DISPLAY_NAME.to_string()
    } else {
        agent.name.clone()
    }
}

/// `inline_grokbot_<owner>_<host>_bot` → `inline_grokbot_<owner>_<host>_<agent>_bot`.
fn satellite_username(primary: &str, agent_id: &str) -> String {
    let stem = primary.trim_start_matches('@');
    let stem = stem.strip_suffix("_bot").unwrap_or(stem);
    let agent: String = agent_id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(8)
        .collect::<String>()
        .to_ascii_lowercase();
    format!("{stem}_{agent}_bot")
}

pub(crate) struct GrokBotLaunch<'a> {
    pub(crate) config: &'a crate::config::Config,
    pub(crate) owner_auth: AuthCredential,
    pub(crate) installation: &'a ProviderInstallationConfig,
    pub(crate) owner_user_id: i64,
    pub(crate) dm_chat_id: InlineId,
    pub(crate) bot: InlineClient,
    pub(crate) bot_store: SqliteStore,
    pub(crate) inline_events: LosslessEventReceiver,
    pub(crate) connection_lease: &'a ProviderConnectionLease,
    pub(crate) readiness: Option<&'a ProviderReadiness>,
    pub(crate) external_shutdown: Option<watch::Receiver<bool>>,
    pub(crate) standalone_runtime: bool,
    pub(crate) owner_control: Option<Arc<super::owner_control::OwnerControl>>,
}

/// Serves every mirrored Grok bot until shutdown, following the roster.
pub(crate) async fn run_grokbot_relay(
    launch: GrokBotLaunch<'_>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let GrokBotLaunch {
        config,
        owner_auth,
        installation,
        owner_user_id,
        dm_chat_id,
        bot,
        bot_store,
        inline_events,
        connection_lease,
        readiness,
        mut external_shutdown,
        standalone_runtime,
        owner_control,
    } = launch;
    let state_dir = installation.state_dir.clone();
    let installation_id = installation.installation_id.clone();
    let home = grokbot_home()?;
    let shared = Arc::new(SharedHub::new(home.join("session.json")));
    let avatars = Arc::new(avatars(&home));
    let (stop, stopped) = watch::channel(false);

    // Which Grok bot is whose. Without Grok (signed out, offline) the saved
    // mapping is used; with nothing saved, wait for Grok.
    let mut managed = ManagedBots::load(&state_dir);
    let generation = setup_generation(&home);
    let excluded = managed.excluded.len();
    managed.excluded.retain(|e| e.at >= generation);
    if managed.excluded.len() != excluded {
        managed.save(&state_dir)?;
    }
    let mut initial: Option<(Option<String>, Vec<Agent>)> = None;
    loop {
        match roster(&shared).await {
            Ok((main, list)) => {
                if managed.follow(main.as_ref(), &list) {
                    managed.save(&state_dir)?;
                }
                initial = Some((main, list));
                break;
            }
            Err(error) => {
                log::warn!(target: LOG, "Grok Bot unavailable at start: {error}");
                if let Some(readiness) = readiness {
                    if error.is_auth() {
                        readiness.mark_needs_setup(
                            &installation_id,
                            &format!("Grok Bot: {SIGN_IN_AGAIN}"),
                        );
                    } else {
                        readiness.mark_restarting_with_detail(&installation_id, &error.to_string());
                    }
                }
                if managed.main_agent_id.is_some() {
                    break;
                }
            }
        }
        tokio::select! {
            _ = super::wait_for_standalone_termination(standalone_runtime) => return Ok(()),
            _ = super::setup::wait_for_control_shutdown(&mut external_shutdown) => return Ok(()),
            _ = tokio::time::sleep(Duration::from_secs(60)) => {}
        }
    }
    let main_agent_id = managed
        .main_agent_id
        .clone()
        .ok_or_else(|| io::Error::other("Grok Bot has no main bot"))?;
    adopt_legacy_relay_store(&state_dir, &main_agent_id);
    let (main_tx, main_rx) = watch::channel(main_agent_id);
    // Notices go to the main bot's DM.
    let notices = BotDm::new(bot.clone(), bot_store.clone(), dm_chat_id, None, None)?;

    let report = |health: &RelayHealth| {
        report_readiness(readiness, &installation_id, health, &|_| {
            format!("Grok Bot: {SIGN_IN_AGAIN}")
        })
    };
    eprintln!(
        "Grok Bot bridge ready for @{} and the rest of your Grok bots.",
        installation.bot_username
    );

    // The installation's bot, rebound if Grok's main bot changes.
    let primary = async {
        let mut inline_events = inline_events;
        let mut main_rx = main_rx;
        let mut stopped = stopped.clone();
        let result: Result<(), String> = loop {
            let agent_id = main_rx.borrow_and_update().clone();
            let agent_name = agent_name(&shared, &agent_id).await;
            let relay = match build_relay(
                &shared,
                &avatars,
                &agent_id,
                agent_name,
                bot.clone(),
                bot_store.clone(),
                dm_chat_id,
                &main_relay_store(&state_dir, &agent_id),
                Some(ProfileSync {
                    config: config.clone(),
                    owner_auth: owner_auth.clone(),
                    bot_user_id: installation.bot_user_id,
                    state_dir: state_dir.clone(),
                    bundled_avatar_id: installation.managed_avatar_file_unique_id.clone(),
                    make_private_once: false,
                }),
                owner_control.clone(),
                owner_user_id,
                installation.bot_user_id,
            )
            .await
            {
                Ok(relay) => relay,
                Err(error) => break Err(error),
            };
            let (stop_this, this_stopped) = watch::channel(false);
            let serve = serve_relay(
                RelayHost {
                    label: "main",
                    log_target: LOG,
                    network: "Grok Bot",
                    relay,
                    bot: &bot,
                    inline_events: &mut inline_events,
                    dm_chat_id,
                    accept_messages_after: installation.accept_messages_after,
                    connection_lease: Some(connection_lease),
                    report: &report,
                },
                until_stopped(this_stopped),
                &bot_store,
                owner_user_id,
            );
            tokio::pin!(serve);
            tokio::select! {
                result = &mut serve => break result,
                _ = async { let _ = stopped.wait_for(|stop| *stop).await; } => {
                    stop_this.send_replace(true);
                    break serve.await;
                }
                changed = main_rx.changed() => {
                    stop_this.send_replace(true);
                    let result = serve.await;
                    if changed.is_err() {
                        break result;
                    }
                    log::info!(target: LOG, "Grok's main bot changed; the main Inline bot follows it");
                    if let Err(error) = result {
                        break Err(error);
                    }
                }
            }
        };
        stop.send_replace(true);
        result
    };
    let roster_task = run_roster(
        Roster {
            config,
            owner_auth: &owner_auth,
            installation,
            shared: &shared,
            avatars: &avatars,
            owner_control: owner_control.clone(),
            owner_user_id,
            notices: &notices,
            main: &main_tx,
            managed,
            running: BTreeMap::new(),
            leaving: BTreeMap::new(),
            gone: BTreeMap::new(),
            missing_in_inline: BTreeMap::new(),
            starting: Vec::new(),
            add_retry: BTreeMap::new(),
        },
        initial,
        stopped.clone(),
    );
    let control = async {
        let mut ended = stopped.clone();
        tokio::select! {
            _ = super::wait_for_standalone_termination(standalone_runtime) => {}
            _ = super::setup::wait_for_control_shutdown(&mut external_shutdown) => {}
            _ = async { let _ = ended.wait_for(|stop| *stop).await; } => {}
        }
        stop.send_replace(true);
    };
    let (result, _, _) = tokio::join!(primary, roster_task, control);
    bot.shutdown().await?;
    result.map_err(Into::into)
}

/// Relay store of the main bot, per Grok agent so a rebind starts clean.
fn main_relay_store(state_dir: &Path, agent_id: &str) -> PathBuf {
    state_dir.join(format!("grokbot-relay-{}.sqlite", safe_id(agent_id)))
}

/// Moves the store from before stores were per agent to the current main
/// agent's name.
fn adopt_legacy_relay_store(state_dir: &Path, main_agent_id: &str) {
    let legacy = state_dir.join("grokbot-relay.sqlite");
    let current = main_relay_store(state_dir, main_agent_id);
    if !legacy.exists() || current.exists() {
        return;
    }
    for suffix in ["", "-wal", "-shm"] {
        let from = PathBuf::from(format!("{}{suffix}", legacy.display()));
        if from.exists()
            && let Err(error) = std::fs::rename(&from, format!("{}{suffix}", current.display()))
        {
            log::warn!(target: LOG, "relay store not moved: {error}");
            return;
        }
    }
}

/// An id that names its own state files and username as is: anything else
/// could share or empty a satellite's folder, so it isn't mirrored.
fn usable_id(agent_id: &str) -> bool {
    !agent_id.is_empty() && safe_id(agent_id) == agent_id
}

fn safe_id(agent_id: &str) -> String {
    agent_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .collect()
}

/// Why an extra bot is being stopped for good.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Leaving {
    /// Its Grok bot is gone: delete the Inline bot too.
    DeletedInGrok,
    /// Its Grok bot became Grok's main bot, which the installation's own
    /// bot serves: delete the extra one.
    BecameMain,
    /// Its Grok bot is no longer one of the owner's own bots.
    NotMirrored,
    /// The owner deleted its Inline bot: stop mirroring that Grok bot.
    DeletedInInline,
}

type SatelliteTask<'a> = Pin<Box<dyn Future<Output = String> + Send + 'a>>;

/// Keeps the extra Inline bots in step with the owner's Grok bots.
struct Roster<'a> {
    config: &'a crate::config::Config,
    owner_auth: &'a AuthCredential,
    installation: &'a ProviderInstallationConfig,
    shared: &'a Arc<SharedHub>,
    avatars: &'a Arc<Avatars>,
    owner_control: Option<Arc<super::owner_control::OwnerControl>>,
    owner_user_id: i64,
    notices: &'a BotDm,
    main: &'a watch::Sender<String>,
    managed: ManagedBots,
    /// Serving: agent id → stop.
    running: BTreeMap<String, watch::Sender<bool>>,
    /// Stopping for good: agent id → why.
    leaving: BTreeMap<String, Leaving>,
    /// Listings in a row without the Grok bot.
    gone: BTreeMap<String, (u32, Instant)>,
    /// Checks in a row without the Inline bot.
    missing_in_inline: BTreeMap<i64, u32>,
    /// Extra bots started by the last piece of roster work, to be served.
    starting: Vec<SatelliteTask<'a>>,
    /// Grok bots whose Inline bot couldn't be created: next try, delay.
    add_retry: BTreeMap<String, (Instant, Duration)>,
}

async fn run_roster<'a>(
    mut roster: Roster<'a>,
    initial: Option<(Option<String>, Vec<Agent>)>,
    mut stopped: watch::Receiver<bool>,
) {
    let mut tasks: FuturesUnordered<SatelliteTask<'a>> = FuturesUnordered::new();
    let mut ended: Vec<String> = Vec::new();
    match initial {
        Some((main, list)) => {
            serving(&mut tasks, &mut ended, roster.reconcile(main, &list)).await;
        }
        None => {
            // Grok is unreachable: serve the saved bots until it answers.
            for satellite in roster.managed.satellites.clone() {
                let task = roster.start(satellite);
                roster.starting.push(task);
            }
        }
    }
    settle(&mut roster, &mut tasks, &mut ended).await;
    let mut poll = tokio::time::interval_at(Instant::now() + ROSTER_POLL, ROSTER_POLL);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut inline_check = tokio::time::interval(INLINE_BOTS_CHECK);
    inline_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut hub_events: Option<(Arc<inline_grok_bot::Hub>, broadcast::Receiver<HubEvent>)> = None;
    let mut soon: Option<Instant> = None;
    loop {
        let soon_at = soon.unwrap_or_else(|| Instant::now() + Duration::from_secs(3600));
        // Roster work runs while the extra bots keep being served.
        tokio::select! {
            _ = async { let _ = stopped.wait_for(|stop| *stop).await; } => break,
            _ = poll.tick() => {
                serving(&mut tasks, &mut ended, roster.refresh(&mut hub_events)).await;
            }
            _ = tokio::time::sleep_until(soon_at), if soon.is_some() => {
                soon = None;
                serving(&mut tasks, &mut ended, roster.refresh(&mut hub_events)).await;
            }
            _ = inline_check.tick() => {
                // A bot just found missing is confirmed in a minute, not ten.
                if serving(&mut tasks, &mut ended, roster.check_inline_bots()).await {
                    inline_check.reset_after(INLINE_BOTS_CONFIRM);
                }
            }
            event = async { hub_events.as_mut().expect("guarded").1.recv().await }, if hub_events.is_some() => {
                match event {
                    Ok(event) => {
                        let unknown = event.channel == "agent-upserted"
                            && !roster.knows(&event.agent_id);
                        if matches!(event.channel.as_str(), "agents" | "server-roster-changed")
                            || unknown
                        {
                            // Let a burst settle, then read the roster.
                            soon.get_or_insert_with(|| Instant::now() + Duration::from_secs(2));
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        soon.get_or_insert_with(|| Instant::now() + Duration::from_secs(2));
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        hub_events = None;
                        soon.get_or_insert_with(|| Instant::now() + Duration::from_secs(5));
                    }
                }
            }
            Some(agent_id) = tasks.next(), if !tasks.is_empty() => ended.push(agent_id),
        }
        settle(&mut roster, &mut tasks, &mut ended).await;
    }
    for stop in roster.running.values() {
        stop.send_replace(true);
    }
    while tasks.next().await.is_some() {}
}

/// Awaits roster work while still serving every extra bot; bots that end
/// meanwhile are noted in `ended`.
async fn serving<'a, T>(
    tasks: &mut FuturesUnordered<SatelliteTask<'a>>,
    ended: &mut Vec<String>,
    work: impl Future<Output = T>,
) -> T {
    tokio::pin!(work);
    loop {
        tokio::select! {
            out = &mut work => return out,
            Some(agent_id) = tasks.next(), if !tasks.is_empty() => ended.push(agent_id),
        }
    }
}

/// Starts the bots roster work queued and handles the ones that ended.
async fn settle<'a>(
    roster: &mut Roster<'a>,
    tasks: &mut FuturesUnordered<SatelliteTask<'a>>,
    ended: &mut Vec<String>,
) {
    loop {
        tasks.extend(roster.starting.drain(..));
        let Some(agent_id) = ended.pop() else {
            return;
        };
        serving(tasks, ended, roster.ended(agent_id)).await;
    }
}

impl<'a> Roster<'a> {
    fn state_dir(&self) -> &'a Path {
        &self.installation.state_dir
    }

    fn save(&mut self) {
        // A satellite marks its cursor seeded on disk once it first
        // connects; keep that rather than writing back an older copy.
        let saved = ManagedBots::load(self.state_dir());
        for satellite in &mut self.managed.satellites {
            if saved
                .satellites
                .iter()
                .any(|s| s.agent_id == satellite.agent_id && s.cursor_seeded)
            {
                satellite.cursor_seeded = true;
            }
        }
        if let Err(error) = self.managed.save(self.state_dir()) {
            log::warn!(target: LOG, "bot list not saved: {}", super::safe_diagnostic(&error));
        }
    }

    fn knows(&self, agent_id: &str) -> bool {
        self.main.borrow().as_str() == agent_id
            || self.running.contains_key(agent_id)
            || self.managed.is_excluded(agent_id)
    }

    /// Starts serving one extra bot.
    fn start(&mut self, satellite: Satellite) -> SatelliteTask<'a> {
        let (stop, stopped) = watch::channel(false);
        self.running.insert(satellite.agent_id.clone(), stop);
        let agent_id = satellite.agent_id.clone();
        let (config, owner_auth, shared, avatars, state_dir) = (
            self.config,
            self.owner_auth,
            self.shared,
            self.avatars,
            self.state_dir(),
        );
        let owner_control = self.owner_control.clone();
        let owner_user_id = self.owner_user_id;
        // An extra bot the bridge takes over again has older messages too.
        let accept_messages_after = self.installation.accept_messages_after;
        Box::pin(async move {
            run_satellite(
                config,
                owner_auth,
                shared,
                avatars,
                state_dir,
                owner_control,
                owner_user_id,
                accept_messages_after,
                satellite,
                stopped,
            )
            .await;
            agent_id
        })
    }

    /// Reads the roster and applies it.
    async fn refresh(
        &mut self,
        hub_events: &mut Option<(Arc<inline_grok_bot::Hub>, broadcast::Receiver<HubEvent>)>,
    ) {
        let hub = match self.shared.get().await {
            Ok(hub) => hub,
            Err(error) => {
                log::info!(target: LOG, "roster not read: {error}");
                self.signed_out(&error).await;
                return;
            }
        };
        if hub_events
            .as_ref()
            .is_none_or(|(current, _)| !Arc::ptr_eq(current, &hub))
        {
            *hub_events = Some((hub.clone(), hub.events()));
        }
        match roster(self.shared).await {
            Ok((main, list)) => self.reconcile(main, &list).await,
            Err(error) => {
                log::info!(target: LOG, "roster not read: {error}");
                self.signed_out(&error).await;
            }
        }
    }

    /// Tells the owner, once per setup, that Grok signed them out and how
    /// to sign in again; until then messages wait in Inline.
    async fn signed_out(&mut self, error: &inline_grok_bot::GrokError) {
        if !error.is_auth() {
            return;
        }
        let generation = grokbot_home().map_or(0, |home| setup_generation(&home));
        self.notice(
            format!("signed-out:{generation}"),
            "Grok signed this bridge out, so your Grok bots can't get your messages. They'll wait here until you sign in again with `inline setup grok-bot`.".into(),
        )
        .await;
    }

    /// Stops serving bots of a Grok account this bridge is no longer signed
    /// in to, and says so once.
    async fn pause_other_account(&mut self) {
        let paused: Vec<Satellite> = self
            .managed
            .satellites
            .iter()
            .filter(|satellite| satellite.other_account)
            .cloned()
            .collect();
        for satellite in &paused {
            if let Some(stop) = self.running.get(&satellite.agent_id) {
                stop.send_replace(true);
            }
            self.notice(
                format!("other-account:{}", satellite.agent_id),
                format!(
                    "This bridge is now signed in to a different Grok account, so @{} can't answer. The bot and its chat are kept: sign in to the first account with `inline setup grok-bot` to use it again, or delete it in Inline.",
                    satellite.bot_username
                ),
            )
            .await;
        }
    }

    /// Applies a fresh roster: follows a new main bot, adds bots that are
    /// new, and removes bots that are gone.
    async fn reconcile(&mut self, main: Option<String>, list: &[Agent]) {
        let moved = main.is_some() && main != self.managed.main_agent_id;
        if self.managed.follow(main.as_ref(), list) {
            self.save();
        }
        if let Some(main) = main.filter(|_| moved) {
            self.main.send_replace(main);
        }
        self.pause_other_account().await;
        let main = self.main.borrow().clone();
        let wanted: Vec<&Agent> = list
            .iter()
            .filter(|a| a.is_mirrorable() && a.id != main && usable_id(&a.id))
            .collect();

        // Added (or not yet served).
        for agent in &wanted {
            self.gone.remove(&agent.id);
            if let Some(saved) = self
                .managed
                .satellites
                .iter_mut()
                .find(|s| s.agent_id == agent.id)
                && saved.name != bot_name(agent)
            {
                saved.name = bot_name(agent);
                self.save();
            }
            if self.managed.is_excluded(&agent.id)
                || self.running.contains_key(&agent.id)
                || self.leaving.contains_key(&agent.id)
            {
                continue;
            }
            if let Some(saved) = self
                .managed
                .satellites
                .iter()
                .find(|s| s.agent_id == agent.id)
                .cloned()
            {
                let task = self.start(saved);
                self.starting.push(task);
                continue;
            }
            if self
                .add_retry
                .get(&agent.id)
                .is_some_and(|(at, _)| Instant::now() < *at)
            {
                continue;
            }
            match provision_satellite(self.config, self.owner_auth, self.installation, agent).await
            {
                Ok(satellite) => {
                    log::info!(
                        target: LOG,
                        "created an Inline bot for Grok bot {}",
                        inline_grok_bot::redact_id(&agent.id)
                    );
                    self.add_retry.remove(&agent.id);
                    let username = satellite.bot_username.clone();
                    self.managed.satellites.push(satellite.clone());
                    self.save();
                    let task = self.start(satellite);
                    self.starting.push(task);
                    self.notice(
                        format!("added:{}", agent.id),
                        format!(
                            "Your Grok bot “{}” is now in Inline as @{username}.",
                            bot_name(agent)
                        ),
                    )
                    .await;
                }
                Err(failure) => {
                    log::warn!(
                        target: LOG,
                        "could not create an Inline bot for Grok bot {}: {}",
                        inline_grok_bot::redact_id(&agent.id),
                        super::safe_diagnostic(&failure.detail)
                    );
                    // At the limit, a slot can free up any time: look often.
                    let delay = if failure.at_bot_limit {
                        INLINE_BOTS_CHECK
                    } else {
                        self.add_retry
                            .get(&agent.id)
                            .map_or(ADD_RETRY_FIRST, |(_, d)| (*d * 2).min(ADD_RETRY_MAX))
                    };
                    self.add_retry
                        .insert(agent.id.clone(), (Instant::now() + delay, delay));
                    let (kind, text) = if failure.at_bot_limit {
                        (
                            "limit",
                            format!(
                                "Your Grok bot “{}” isn't in Inline yet: Inline didn't accept another bot, most likely because your account has as many bots as it allows. Delete a bot you don't use and it is added on its own.",
                                bot_name(agent)
                            ),
                        )
                    } else {
                        (
                            "failed",
                            format!(
                                "Couldn't add your Grok bot “{}” to Inline yet; the bridge keeps trying.",
                                bot_name(agent)
                            ),
                        )
                    };
                    self.notice(format!("add-{kind}:{}", agent.id), text).await;
                }
            }
        }

        // Gone from Grok. Only a listing that has the main bot, as one of
        // the owner's own, is trusted to say a bot is gone, and only when
        // listings keep saying so for a while.
        if !list.iter().any(|a| a.id == main && a.is_mirrorable()) {
            return;
        }
        let gone: Vec<String> = self
            .managed
            .satellites
            .iter()
            .filter(|s| !s.other_account)
            .map(|s| s.agent_id.clone())
            .filter(|id| !wanted.iter().any(|a| &a.id == id))
            .collect();
        // `listAgents` isn't paged today. If it ever returns only part of
        // the bots, or flags change shape, those it no longer offers mustn't
        // be deleted: a listing that loses most of the extra bots at once is
        // only trusted for a bot that became the main one.
        let missing = |id: &String| *id != main;
        let missing_count = gone.iter().filter(|id| missing(id)).count();
        let partial = listing_looks_partial(missing_count, self.managed.satellites.len());
        if partial {
            log::warn!(
                target: LOG,
                "Grok's bot listing left out {missing_count} of {} mirrored bots at once; not removing them",
                self.managed.satellites.len()
            );
            self.notice(
                format!("partial:{missing_count}"),
                format!(
                    "Grok's list of your bots left out {missing_count} of them at once, so their Inline bots are kept. If you deleted them in Grok, delete them in Inline too."
                ),
            )
            .await;
        }
        for agent_id in gone {
            if partial && missing(&agent_id) {
                continue;
            }
            let (count, since) = self
                .gone
                .entry(agent_id.clone())
                .or_insert((0, Instant::now()));
            *count += 1;
            if *count >= GONE_CONFIRMATIONS && since.elapsed() >= GONE_FOR {
                let why = if agent_id == main {
                    Leaving::BecameMain
                } else if list.iter().any(|a| a.id == agent_id) {
                    Leaving::NotMirrored
                } else {
                    Leaving::DeletedInGrok
                };
                self.leave(agent_id, why).await;
            }
        }
    }

    /// Checks that every extra Inline bot still exists; the owner may have
    /// deleted one in Inline. Returns whether a missing bot awaits
    /// confirmation.
    async fn check_inline_bots(&mut self) -> bool {
        if self.managed.satellites.is_empty() {
            return false;
        }
        let bots = async {
            let mut owner =
                crate::owner_session::OwnerSession::connect(self.config, self.owner_auth.clone())
                    .await?;
            owner
                .call(proto::ListBotsInput {
                    include_managed: None,
                })
                .await
        }
        .await;
        let ids: BTreeSet<i64> = match bots {
            Ok(result) => result.bots.iter().map(|b| b.id).collect(),
            Err(error) => {
                log::info!(target: LOG, "Inline bots not checked: {error}");
                return false;
            }
        };
        let mut unconfirmed = false;
        for satellite in self.managed.satellites.clone() {
            if ids.contains(&satellite.bot_user_id) {
                self.missing_in_inline.remove(&satellite.bot_user_id);
                continue;
            }
            let count = self
                .missing_in_inline
                .entry(satellite.bot_user_id)
                .or_default();
            *count += 1;
            if *count >= GONE_CONFIRMATIONS {
                self.leave(satellite.agent_id, Leaving::DeletedInInline)
                    .await;
            } else {
                unconfirmed = true;
            }
        }
        unconfirmed
    }

    /// Stops an extra bot for good; finishes once it has stopped.
    async fn leave(&mut self, agent_id: String, why: Leaving) {
        if self.leaving.contains_key(&agent_id) {
            return;
        }
        self.leaving.insert(agent_id.clone(), why);
        match self.running.get(&agent_id) {
            Some(stop) => {
                stop.send_replace(true);
            }
            None => self.finish_leaving(agent_id).await,
        }
    }

    /// An extra bot's task ended.
    async fn ended(&mut self, agent_id: String) {
        self.running.remove(&agent_id);
        if self.leaving.contains_key(&agent_id) {
            self.finish_leaving(agent_id).await;
        }
    }

    async fn finish_leaving(&mut self, agent_id: String) {
        let Some(why) = self.leaving.get(&agent_id).copied() else {
            return;
        };
        let Some(satellite) = self
            .managed
            .satellites
            .iter()
            .find(|s| s.agent_id == agent_id)
            .cloned()
        else {
            self.leaving.remove(&agent_id);
            return;
        };
        let mut owner =
            crate::owner_session::OwnerSession::connect(self.config, self.owner_auth.clone()).await;
        if why != Leaving::DeletedInInline {
            let deleted = match owner.as_mut() {
                Ok(owner) => owner
                    .call(proto::DeleteBotInput {
                        bot_user_id: satellite.bot_user_id,
                    })
                    .await
                    .map(|_| ())
                    .map_err(|e| e.to_string()),
                Err(error) => Err(error.to_string()),
            };
            let deleted = match deleted {
                // Already gone (deleted in Inline too): nothing to delete.
                Err(_)
                    if matches!(
                        inline_bot_exists(owner.as_mut().ok(), satellite.bot_user_id).await,
                        Some(false)
                    ) =>
                {
                    Ok(())
                }
                other => other,
            };
            if let Err(error) = deleted {
                // Kept on record; the next listing that still lacks the
                // Grok bot tries again.
                log::warn!(
                    target: LOG,
                    "Inline bot of a removed Grok bot not deleted yet: {}",
                    super::safe_diagnostic(&error)
                );
                self.leaving.remove(&agent_id);
                self.gone.insert(
                    agent_id,
                    (GONE_CONFIRMATIONS - 1, Instant::now() - GONE_FOR),
                );
                return;
            }
        }
        // The bot's chat can't be used anymore: take it out of the sidebar.
        // Its history stays and the chat can be reopened.
        if let Ok(owner) = owner.as_mut()
            && let Err(error) = owner.call(dm_open(satellite.bot_user_id, false)).await
        {
            log::info!(target: LOG, "removed bot's chat not closed: {error}");
        }
        let dir = satellite_dir(self.state_dir(), &agent_id);
        if let Err(error) = std::fs::remove_dir_all(&dir)
            && error.kind() != io::ErrorKind::NotFound
        {
            log::warn!(target: LOG, "state of a removed bot not deleted: {error}");
        }
        self.managed.satellites.retain(|s| s.agent_id != agent_id);
        self.leaving.remove(&agent_id);
        self.gone.remove(&agent_id);
        self.missing_in_inline.remove(&satellite.bot_user_id);
        let name = if satellite.name.trim().is_empty() {
            GROKBOT_DISPLAY_NAME.to_string()
        } else {
            satellite.name.clone()
        };
        let (key, text) = match why {
            Leaving::DeletedInGrok => (
                format!("removed:{agent_id}:{}", satellite.bot_user_id),
                format!(
                    "Your Grok bot “{name}” was deleted in Grok, so @{} was deleted in Inline.",
                    satellite.bot_username
                ),
            ),
            Leaving::BecameMain => (
                format!("became-main:{agent_id}:{}", satellite.bot_user_id),
                format!(
                    "Your Grok bot “{name}” is now Grok's main bot, so this chat serves it and @{} was deleted in Inline.",
                    satellite.bot_username
                ),
            ),
            Leaving::NotMirrored => (
                format!("not-mirrored:{agent_id}:{}", satellite.bot_user_id),
                format!(
                    "“{name}” is no longer one of your own Grok bots, so @{} was deleted in Inline.",
                    satellite.bot_username
                ),
            ),
            Leaving::DeletedInInline => {
                self.managed.excluded.retain(|e| e.agent_id != agent_id);
                self.managed.excluded.push(Exclusion {
                    agent_id: agent_id.clone(),
                    at: now_ms(),
                });
                (
                    format!("excluded:{agent_id}:{}", satellite.bot_user_id),
                    format!(
                        "@{} was deleted in Inline, so your Grok bot “{name}” isn't mirrored anymore and its old chat was closed. Run `inline setup grok-bot` to bring it back as a new bot.",
                        satellite.bot_username
                    ),
                )
            }
        };
        self.save();
        self.notice(key, text).await;
    }

    /// Posts a notice in the main bot's DM, once per key.
    async fn notice(&mut self, key: String, text: String) {
        if self.managed.notices.contains(&key) {
            return;
        }
        let post = InlinePost {
            text,
            reply_to: None,
            key: format!("grokbot-notice:{key}"),
            file: None,
            buttons: Vec::new(),
            silent: false,
            as_owner: false,
        };
        match self.notices.post(&post).await {
            Ok(_) => {
                self.managed.notices.insert(key);
                self.save();
            }
            Err(error) => log::warn!(target: LOG, "notice not posted: {error}"),
        }
    }
}

/// Whether the owner still has this Inline bot; `None` when unknown.
async fn inline_bot_exists(
    owner: Option<&mut crate::owner_session::OwnerSession>,
    bot_user_id: i64,
) -> Option<bool> {
    let bots = owner?
        .call(proto::ListBotsInput {
            include_managed: None,
        })
        .await
        .ok()?;
    Some(bots.bots.iter().any(|b| b.id == bot_user_id))
}

async fn roster(
    shared: &SharedHub,
) -> Result<(Option<String>, Vec<Agent>), inline_grok_bot::GrokError> {
    let hub = shared.get().await?;
    Ok((hub.main_agent_id().await?, hub.list_agents().await?))
}

/// Why an extra Inline bot couldn't be created.
struct AddFailure {
    detail: String,
    /// The owner has as many bots as Inline allows.
    at_bot_limit: bool,
}

impl<E: std::fmt::Display> From<E> for AddFailure {
    fn from(error: E) -> Self {
        Self {
            detail: error.to_string(),
            at_bot_limit: false,
        }
    }
}

/// Whether a Grok listing that leaves out `missing` of the `mirrored` extra
/// bots looks cut short rather than like the owner deleting them.
fn listing_looks_partial(missing: usize, mirrored: usize) -> bool {
    missing > 1 && missing * 2 > mirrored
}

/// The server refuses a bot past the owner's limit (50, or more on Pro) with
/// a plain BAD_REQUEST. The name and username sent are always valid and the
/// username is the owner's own, so a refusal is taken as the limit.
fn refused_as_bad_request(error: &(dyn std::error::Error + 'static)) -> bool {
    let bad_request = proto::rpc_error::Code::BadRequest as i32;
    let mut current = Some(error);
    while let Some(error) = current {
        if let Some(inline_sdk::realtime::RealtimeError::RpcError { error_code, .. }) =
            error.downcast_ref::<inline_sdk::realtime::RealtimeError>()
        {
            return *error_code == bad_request;
        }
        if let Some(inline_sdk::InlineProtocolV3Error::Rpc { error_code, .. }) =
            error.downcast_ref::<inline_sdk::InlineProtocolV3Error>()
        {
            return *error_code == bad_request;
        }
        current = error.source();
    }
    false
}

/// Creates (or adopts, after a crash) the Inline bot for one Grok bot.
async fn provision_satellite(
    config: &crate::config::Config,
    owner_auth: &AuthCredential,
    installation: &ProviderInstallationConfig,
    agent: &Agent,
) -> Result<Satellite, AddFailure> {
    let mut owner = crate::owner_session::OwnerSession::connect(config, owner_auth.clone()).await?;
    let username = satellite_username(&installation.bot_username, &agent.id);
    let name = bot_name(agent);
    let bots = owner
        .call(proto::ListBotsInput {
            include_managed: None,
        })
        .await?
        .bots;
    let existing = bots
        .into_iter()
        .find(|bot| bot.username.as_deref() == Some(username.as_str()));
    let (bot, token) = match existing {
        Some(bot) => (bot, None),
        None => {
            let result = owner
                .call(proto::CreateBotInput {
                    name: name.clone(),
                    username: username.clone(),
                    add_to_space: None,
                })
                .await
                .map_err(|error| AddFailure {
                    detail: error.to_string(),
                    at_bot_limit: refused_as_bad_request(error.as_ref()),
                })?;
            (
                result.bot.ok_or("CreateBot returned no bot")?,
                Some(result.token),
            )
        }
    };
    // A bot made just now has an empty DM: read it from the start, so a
    // message the owner sends before its first connect isn't skipped.
    let created_now = token.is_some();
    let token = match token.filter(|t| !t.trim().is_empty()) {
        Some(token) => token,
        None => {
            owner
                .call(proto::RevealBotTokenInput {
                    bot_user_id: bot.id,
                })
                .await?
                .token
        }
    };
    if token.trim().is_empty() {
        return Err("Inline returned an empty bot token".into());
    }
    // Like the main bot: only the owner (and people it's shared with).
    let _ = owner
        .call(proto::UpdateAgentSettingsInput {
            bot_user_id: bot.id,
            default_output_mode: None,
            open_to_everyone: Some(false),
        })
        .await;
    let _ = owner
        .call(proto::SetBotCommandsInput {
            bot_user_id: bot.id,
            commands: super::setup::agent_command_catalog(GROKBOT_PROVIDER_ID),
        })
        .await;
    let dm = owner
        .call(proto::GetChatInput {
            peer_id: Some(proto::InputPeer {
                r#type: Some(proto::input_peer::Type::User(proto::InputPeerUser {
                    user_id: bot.id,
                })),
            }),
            include_recent_messages: false,
        })
        .await?;
    let dm_chat_id = super::setup::canonical_owner_dm_chat_id(&dm, bot.id)?;
    // Put the new chat in the owner's sidebar; an empty DM isn't listed.
    if let Err(error) = owner.call(dm_open(bot.id, true)).await {
        log::warn!(target: LOG, "new bot's chat not opened: {error}");
    }
    // The bot's name follows the Grok bot's until the owner renames it.
    let dir = satellite_dir(&installation.state_dir, &agent.id);
    super::ensure_private_dir(&dir)?;
    std::fs::write(dir.join(super::dots::MANAGED_NAME_FILE), &name)?;
    Ok(Satellite {
        agent_id: agent.id.clone(),
        name,
        bot_user_id: bot.id,
        bot_username: bot.username.unwrap_or(username),
        bot_token: token,
        dm_chat_id,
        cursor_seeded: created_now,
        other_account: false,
    })
}

/// Opens or closes the owner's chat with a bot in the sidebar.
fn dm_open(bot_user_id: i64, open: bool) -> proto::UpdateDialogOpenInput {
    proto::UpdateDialogOpenInput {
        peer_id: Some(proto::InputPeer {
            r#type: Some(proto::input_peer::Type::User(proto::InputPeerUser {
                user_id: bot_user_id,
            })),
        }),
        open,
        order: None,
        folder_id: None,
    }
}

fn satellite_dir(state_dir: &Path, agent_id: &str) -> PathBuf {
    let id = safe_id(agent_id);
    // Never the shared `grokbot` folder itself.
    state_dir
        .join("grokbot")
        .join(if id.is_empty() { "-" } else { id.as_str() })
}

/// The Grok bot's name, for the relay's notices and `/help`.
async fn agent_name(shared: &SharedHub, agent_id: &str) -> String {
    let lookup = async {
        let hub = shared.get().await.ok()?;
        let agents = hub.list_agents().await.ok()?;
        agents
            .into_iter()
            .find(|a| a.id == agent_id)
            .map(|a| a.name)
            .filter(|name| !name.trim().is_empty())
    };
    tokio::time::timeout(Duration::from_secs(15), lookup)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| "Grok bot".into())
}

#[allow(clippy::too_many_arguments)]
async fn build_relay(
    shared: &Arc<SharedHub>,
    avatars: &Arc<Avatars>,
    agent_id: &str,
    agent_name: String,
    bot: InlineClient,
    bot_store: SqliteStore,
    dm_chat_id: InlineId,
    store_path: &Path,
    profile: Option<ProfileSync>,
    owner_control: Option<Arc<super::owner_control::OwnerControl>>,
    owner_user_id: i64,
    bot_user_id: i64,
) -> Result<Arc<Relay>, String> {
    let connector = Arc::new(GrokAgentConnector::new(
        shared.clone(),
        agent_id.to_string(),
        GrokSettings::default(),
        avatars.clone(),
    ));
    let store = Arc::new(RelayStore::open(store_path).map_err(|e| e.to_string())?);
    let side = Arc::new(
        BotDm::new(bot, bot_store, dm_chat_id, profile, owner_control)
            .map_err(|e| e.to_string())?
            .with_network("Grok"),
    );
    let relay = Arc::new(Relay::new(
        connector,
        side,
        store,
        RelayConfig {
            owner_user_id,
            agent_name,
            network_name: "Grok".into(),
            request_salt: format!("bot-{bot_user_id}"),
            mirror_owner_default: true,
        },
    ));
    relay.recover().await.map_err(|e| e.to_string())?;
    Ok(relay)
}

/// Runs one extra bot, reconnecting with backoff until shutdown.
#[allow(clippy::too_many_arguments)]
async fn run_satellite(
    config: &crate::config::Config,
    owner_auth: &AuthCredential,
    shared: &Arc<SharedHub>,
    avatars: &Arc<Avatars>,
    state_dir: &Path,
    owner_control: Option<Arc<super::owner_control::OwnerControl>>,
    owner_user_id: i64,
    accept_messages_after: i64,
    mut satellite: Satellite,
    mut stopped: watch::Receiver<bool>,
) {
    let label = format!("@{}", satellite.bot_username);
    let dir = satellite_dir(state_dir, &satellite.agent_id);
    let mut delay = Duration::from_secs(3);
    while !*stopped.borrow() {
        let started = Instant::now();
        let result: Result<(), String> = async {
            super::ensure_private_dir(&dir).map_err(|e| e.to_string())?;
            let store =
                SqliteStore::open(dir.join("bot-client.sqlite")).map_err(|e| e.to_string())?;
            let backend = SdkBackend::builder()
                .api_base_url(config.api_base_url.clone())
                .realtime_url(config.realtime_url.clone())
                .identity(ClientIdentity::new(
                    "agent-bridge",
                    env!("CARGO_PKG_VERSION"),
                ))
                .store(store.clone())
                .build()
                .map_err(|e| e.to_string())?;
            let bot = InlineClient::builder().backend(backend).build().spawn();
            let mut events = bot
                .take_lossless_events()
                .ok_or("bot event stream already claimed")?;
            let mut request = ConnectRequest::new(AuthCredential::AccessToken {
                token: AuthToken::try_new(&satellite.bot_token).map_err(|e| e.to_string())?,
            })
            .with_account_namespace(format!("bridge-bot-{}", satellite.bot_user_id));
            if !satellite.cursor_seeded {
                request = request.start_after_current();
            }
            // A connect that hangs (Inline unreachable) mustn't hold up
            // the bridge stopping.
            let mut stopping = stopped.clone();
            tokio::select! {
                connected = bot.connect(request) => {
                    connected.map_err(|e| e.to_string())?;
                }
                _ = async { let _ = stopping.wait_for(|stop| *stop).await; } => return Ok(()),
            }
            if !satellite.cursor_seeded {
                satellite.cursor_seeded = true;
                let mut managed = ManagedBots::load(state_dir);
                if let Some(saved) = managed
                    .satellites
                    .iter_mut()
                    .find(|s| s.agent_id == satellite.agent_id)
                {
                    saved.cursor_seeded = true;
                    managed.save(state_dir)?;
                }
            }
            let dm_chat_id = InlineId::new(satellite.dm_chat_id);
            let relay = build_relay(
                shared,
                avatars,
                &satellite.agent_id,
                if satellite.name.trim().is_empty() {
                    "Grok bot".into()
                } else {
                    satellite.name.clone()
                },
                bot.clone(),
                store.clone(),
                dm_chat_id,
                &dir.join("grokbot-relay.sqlite"),
                Some(ProfileSync {
                    config: config.clone(),
                    owner_auth: owner_auth.clone(),
                    bot_user_id: satellite.bot_user_id,
                    state_dir: dir.clone(),
                    bundled_avatar_id: None,
                    make_private_once: false,
                }),
                owner_control.clone(),
                owner_user_id,
                satellite.bot_user_id,
            )
            .await?;
            let guest_store = store;
            // Health also changes with the pending count; log the connector
            // only when it changes, in words.
            let last_logged = std::sync::Mutex::new(None::<Option<ConnectorHealth>>);
            let report = |health: &RelayHealth| {
                let mut last = last_logged.lock().unwrap_or_else(|e| e.into_inner());
                if last.as_ref() != Some(&health.connector) {
                    log::info!(target: LOG, "{label}: {}", describe_health(health.connector.as_ref()));
                    *last = Some(health.connector.clone());
                }
            };
            let result = serve_relay(
                RelayHost {
                    label: &label,
                    log_target: LOG,
                    network: "Grok Bot",
                    relay,
                    bot: &bot,
                    inline_events: &mut events,
                    dm_chat_id,
                    accept_messages_after,
                    connection_lease: None,
                    report: &report,
                },
                until_stopped(stopped.clone()),
                &guest_store,
                owner_user_id,
            )
            .await;
            let _ = bot.shutdown().await;
            result
        }
        .await;
        if let Err(error) = result {
            log::warn!(target: LOG, "{label} stopped: {}", super::safe_diagnostic(&error));
        }
        // A run that lasted a while was healthy: start over from a short wait.
        if started.elapsed() >= Duration::from_secs(600) {
            delay = Duration::from_secs(3);
        }
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = async { let _ = stopped.wait_for(|stop| *stop).await; } => {}
        }
        delay = (delay * 2).min(Duration::from_secs(120));
    }
}

/// Completes once `stopped` turns true (or its sender is gone).
async fn until_stopped(mut stopped: watch::Receiver<bool>) {
    let _ = stopped.wait_for(|stop| *stop).await;
}

/// A connector's health in words, for the log.
fn describe_health(health: Option<&ConnectorHealth>) -> String {
    match health {
        None => "starting".into(),
        Some(ConnectorHealth::Ready) => "ready".into(),
        Some(ConnectorHealth::Degraded(reason)) => format!("not ready: {reason}"),
        Some(ConnectorHealth::NeedsLogin(reason)) => format!("sign-in needed: {reason}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_relay_store_moves_to_the_main_agent_once() {
        let dir = std::env::temp_dir().join(format!("grokbot-store-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("grokbot-relay.sqlite"), b"db").unwrap();
        std::fs::write(dir.join("grokbot-relay.sqlite-wal"), b"wal").unwrap();
        adopt_legacy_relay_store(&dir, "0f1e2d-ab/../x");
        let moved = main_relay_store(&dir, "0f1e2d-ab/../x");
        assert_eq!(moved, dir.join("grokbot-relay-0f1e2d-abx.sqlite"));
        assert_eq!(std::fs::read(&moved).unwrap(), b"db");
        assert_eq!(
            std::fs::read(format!("{}-wal", moved.display())).unwrap(),
            b"wal"
        );
        assert!(!dir.join("grokbot-relay.sqlite").exists());
        // An existing per-agent store is never overwritten.
        std::fs::write(dir.join("grokbot-relay.sqlite"), b"other").unwrap();
        adopt_legacy_relay_store(&dir, "0f1e2d-ab/../x");
        assert_eq!(std::fs::read(&moved).unwrap(), b"db");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_listing_missing_most_bots_at_once_is_not_trusted_for_removal() {
        assert!(!listing_looks_partial(0, 5));
        assert!(!listing_looks_partial(1, 1));
        assert!(!listing_looks_partial(1, 5));
        assert!(!listing_looks_partial(2, 4));
        assert!(listing_looks_partial(2, 3));
        assert!(listing_looks_partial(5, 5));
    }

    #[test]
    fn another_grok_account_sets_the_first_ones_bots_aside() {
        let agents = |ids: &[&str]| -> Vec<Agent> {
            ids.iter()
                .map(|id| Agent {
                    id: (*id).to_owned(),
                    viewer_is_owner: true,
                    ..Agent::default()
                })
                .collect()
        };
        let satellite = |id: &str| -> Satellite {
            serde_json::from_value(serde_json::json!({
                "agent_id": id, "bot_user_id": 1, "bot_username": "b",
                "bot_token": "", "dm_chat_id": 1,
            }))
            .unwrap()
        };
        let aside = |managed: &ManagedBots| -> Vec<String> {
            let aside = managed.satellites.iter().filter(|s| s.other_account);
            aside.map(|s| s.agent_id.clone()).collect()
        };
        let main = |id: &str| Some(id.to_owned());
        let mut managed = ManagedBots {
            main_agent_id: main("a"),
            satellites: vec![satellite("a1")],
            ..ManagedBots::default()
        };
        // Deleted in Grok, or another main bot in the same account: not set
        // aside, so the usual checks decide.
        assert!(!managed.follow(main("a").as_ref(), &agents(&["a"])));
        assert!(managed.follow(main("a1").as_ref(), &agents(&["a", "a1"])));
        assert!(managed.follow(main("a").as_ref(), &agents(&["a", "a1"])));
        assert!(aside(&managed).is_empty());
        // Another account, whose listing keeps coming.
        assert!(managed.follow(main("b").as_ref(), &agents(&["b", "b1"])));
        managed.satellites.push(satellite("b1"));
        assert!(!managed.follow(main("b").as_ref(), &agents(&["b", "b1"])));
        assert_eq!(aside(&managed), ["a1"]);
        // And back.
        assert!(managed.follow(main("a").as_ref(), &agents(&["a", "a1"])));
        assert_eq!(aside(&managed), ["b1"]);
    }

    #[test]
    fn satellite_usernames_extend_the_main_bot_username() {
        let name = satellite_username(
            "inline_grokbot_42_0a1b2c3d4e5f_bot",
            "a1b2c3d4-0000-4000-8000-000000000001",
        );
        assert_eq!(name, "inline_grokbot_42_0a1b2c3d4e5f_a1b2c3d4_bot");
        assert!(name.len() <= 64);
        assert!(
            name.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        );
    }
}

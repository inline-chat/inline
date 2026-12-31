use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use inline_agent_bridge::{
    ActivityDetail, ActivityDetailStyle, ActivitySemanticKind, ActivityStatus, AgentMessagePhase,
    ApprovalRecord, BridgeStore, HostToolResult, InboundRecord, InboundState, InstallationId,
    InstallationRecord, MAX_SESSION_PICKER_ITEMS, OperatorPolicy, OutputAttachment,
    OutputAttachmentKind, PlanStepStatus, ProviderId, ReplyThreadMode, SESSION_PICKER_PAGE_SIZE,
    SessionPickerRecord, SessionPickerState, VisibilityMode, WorkspaceChoice, WorkspaceId,
    reap_stale_process_host,
};
#[cfg(test)]
use inline_agent_bridge::{BindingKey, Direction, DirectionId, WORKING_STATUS};
#[cfg(test)]
use inline_client::ClientErrorCategory;
use inline_client::{
    AuthCredential, AuthToken, ClientEvent, ClientIdentity, ClientRequestError, ConnectRequest,
    EditInteractiveMessageRequest, EditMessageRequest, ExternalId, InlineClient, InlineId,
    MediaKind, MessageActionButton, MessageActionKind, MessageActionRow, MessageActions,
    MessageContent, PeerRef, RandomId, SdkBackend, SendInteractiveTextRequest,
    SendNotificationMode, SendTextRequest, SqliteStore, UploadRequest, UploadThumbnail,
};
use inline_protocol::proto;
use rand::{RngCore, rngs::OsRng};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::auth::AuthStore;
use crate::config::Config;
use crate::errors::{BridgeAlreadyRunning, BridgeSetupRequired, CliError, ReportedCliFailure};
use crate::identity::connect_realtime;
use crate::output::{self, JsonFormat};
use crate::state::LocalDb;

mod adapter;
mod approval_ui;
mod copy;
#[cfg(test)]
use copy::BridgeNotice;
mod connector_watch;
mod dots;
#[cfg(feature = "grokbot")]
mod grok_bot;
#[cfg(not(feature = "grokbot"))]
#[path = "bridge/grok_bot_unavailable.rs"]
mod grok_bot;
mod inline_tools;
mod login_path;
mod machine_setup;
#[cfg(feature = "muse")]
mod muse;
#[cfg(not(feature = "muse"))]
#[path = "bridge/muse_unavailable.rs"]
mod muse;
mod provider;
mod question_ui;
mod service;
mod stream_ui;
mod supervisor;
mod update_activity;
mod update_supervisor;
// Bridge v2 runtime pieces; wired in behind the per-provider flag.
#[allow(dead_code)]
mod v2;
use approval_ui::*;
pub(crate) use dots::{DOTS_DISPLAY_NAME, DOTS_PROVIDER_ID, available as dots_available};
pub(crate) use grok_bot::{GROKBOT_PROVIDER_ID, GrokBotLocalSettings, prepare as grokbot_prepare};
pub(crate) use machine_setup::{MachineSetupCandidate, setup_machine};
pub(crate) use muse::{
    MUSE_PROVIDER_ID, MuseLocalSettings, MuseSignIn, load_settings as muse_load_settings,
    normalize_socks5 as muse_normalize_socks5, prepare as muse_prepare,
};
pub(crate) use provider::bridge_provider_setup_descriptors;
pub(crate) use provider::opencode_startup_version;
pub(crate) use provider::opencode_version;
use provider::*;
use question_ui::*;
use stream_ui::*;
use supervisor::{
    ProviderConnectionLease, ProviderReadiness, ProviderSupervisor, shutdown_requested,
};
mod recovery;
use recovery::*;
mod user_config;
pub(crate) use user_config::{
    AgentSetupInstallation, agent_bot_user_ids, agent_setup_installation, forget_operator,
    upsert_agent_setup_installation,
};
use user_config::{
    ensure_operator_user_config, operator_policy_for_provider, set_provider_operator_ids,
};

const INSTALLATION_ID: &str = "codex";
const PROVIDER_ID: &str = "codex";
const LEGACY_CONFIG_VERSION: u32 = 3;
const ACCOUNT_CONFIG_VERSION: u32 = 4;
const ACCOUNT_SECRETS_VERSION: u32 = 2;
/// A file of this name in the account folder makes the service log trace
/// detail (scrubbed metadata only) without a flag.
const TRACE_MARKER: &str = "trace";

mod account;
use account::*;
mod session_browser;
use session_browser::*;
mod filesystem;
mod owner_control;
mod projects;
use owner_control::{
    OwnerConnectionEnd, OwnerControl, owner_control_error_invalidates_authentication,
};
mod routing;
mod text_links;
use text_links::*;

mod workspace_rpc;
use workspace_rpc::*;
mod dev;
pub use dev::{DebugSettingsRequest, debug_observe_typing, debug_request_settings, run_codex_dev};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SetupOutput {
    status: &'static str,
    provider: &'static str,
    provider_version: String,
    display_name: String,
    bot_username: String,
    workspace: String,
    background_service: String,
}

pub(crate) struct ProviderSetupOutcome {
    pub(crate) provider: &'static str,
    pub(crate) provider_version: String,
    pub(crate) installation_id: String,
    pub(crate) bot_user_id: i64,
    pub(crate) bot_username: String,
    pub(crate) display_name: String,
    pub(crate) workspace: PathBuf,
    pub(crate) background_service: String,
    pub(crate) config_path: PathBuf,
}

pub(crate) struct ProviderSetupOptions {
    pub(crate) quiet_adapter_install: bool,
    pub(crate) allow_adapter_install: bool,
    pub(crate) manage_service: bool,
    pub(crate) operator_user_ids: Option<Vec<i64>>,
    /// People, spaces and admins to share the bot with as part of setup.
    pub(crate) sharing: crate::bot_sharing::BotSharingArgs,
}

pub(crate) enum ProviderSetupProgress {
    Started(&'static str),
    Completed(&'static str, &'static str),
}

#[allow(clippy::too_many_arguments)]
pub async fn setup_provider(
    config: &Config,
    owner_auth: AuthCredential,
    provider_id: &str,
    folder: Option<PathBuf>,
    name: Option<String>,
    sharing: crate::bot_sharing::BotSharingArgs,
    manage_service: bool,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let outcome = setup_provider_core(
        config,
        owner_auth,
        provider_id,
        folder,
        name,
        ProviderSetupOptions {
            quiet_adapter_install: json,
            allow_adapter_install: true,
            manage_service,
            operator_user_ids: None,
            sharing: sharing.clone(),
        },
    )
    .await?;
    let result = SetupOutput {
        status: "ready",
        provider: outcome.provider,
        provider_version: outcome.provider_version,
        display_name: outcome.display_name,
        bot_username: outcome.bot_username,
        workspace: outcome.workspace.display().to_string(),
        background_service: outcome.background_service,
    };
    if json {
        output::print_json(&result, json_format)?;
    } else {
        println!("{} is ready in Inline.", result.display_name);
        // People new to agents often assume their team can reach the bot. Say who can.
        for line in crate::bot_sharing::access_summary_lines(outcome.bot_user_id, &sharing, false) {
            println!("{line}");
        }
        if let Some(note) = owner_only_setup_note(result.provider) {
            println!("{note}");
        }
        println!(
            "Provider: {} ({})",
            result.provider, result.provider_version
        );
        if result.provider != dots::DOTS_PROVIDER_ID
            && result.provider != muse::MUSE_PROVIDER_ID
            && result.provider != grok_bot::GROKBOT_PROVIDER_ID
        {
            println!("Workspace: {}", workspace_label(&outcome.workspace));
        }
        println!("Background service: {}", result.background_service);
        if result.background_service == "restart_required" {
            println!(
                "No service was installed. Start the bridge with: inline bridge run --config {}",
                crate::intro::quote_argument(&outcome.config_path.display().to_string())
            );
        } else if let Some(hint) = service::setup_lifecycle_hint() {
            println!("{hint}");
        }
    }
    Ok(())
}

pub(crate) async fn setup_provider_core(
    config: &Config,
    owner_auth: AuthCredential,
    provider_id: &str,
    folder: Option<PathBuf>,
    name: Option<String>,
    options: ProviderSetupOptions,
) -> Result<ProviderSetupOutcome, Box<dyn std::error::Error + Send + Sync>> {
    setup_provider_core_with_progress(
        config,
        owner_auth,
        provider_id,
        folder,
        name,
        options,
        |_| {},
    )
    .await
}

/// Why `inline setup` can't install the bridge service here, if it can't.
pub(crate) fn service_unavailable_reason() -> Option<String> {
    service::service_unavailable_reason()
}

pub(crate) fn preflight_claude_setup() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    provider::preflight_claude_setup()
        .map_err(|error| CliError::provider_integration_failed(error).into())
}

pub(crate) async fn setup_provider_core_with_progress<F>(
    config: &Config,
    owner_auth: AuthCredential,
    provider_id: &str,
    folder: Option<PathBuf>,
    name: Option<String>,
    options: ProviderSetupOptions,
    mut progress: F,
) -> Result<ProviderSetupOutcome, Box<dyn std::error::Error + Send + Sync>>
where
    F: FnMut(ProviderSetupProgress),
{
    progress(ProviderSetupProgress::Started("preflight"));
    let workspace = resolve_setup_workspace(folder)?;
    let mut owner = crate::owner_session::OwnerSession::connect(config, owner_auth).await?;
    let me = owner
        .call(proto::GetMeInput {})
        .await?
        .user
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "GetMe returned no user"))?;
    if me.id <= 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "owner id is invalid").into());
    }
    let account_paths = BridgePaths::for_owner(config, me.id);
    progress(ProviderSetupProgress::Completed("preflight", "ready"));

    progress(ProviderSetupProgress::Started("integration"));
    let provider = prepare_setup_provider(
        &account_paths,
        provider_id,
        options.quiet_adapter_install,
        options.allow_adapter_install,
    )
    .await
    .map_err(CliError::provider_integration_failed)?;
    // The Dot must exist and Codex must hold a ChatGPT login before a bot is
    // created; the bot takes the Dot's name unless one was given.
    let dots_name_follows_dot = provider.provider_id == dots::DOTS_PROVIDER_ID && name.is_none();
    let name = if provider.provider_id == dots::DOTS_PROVIDER_ID {
        let room = dots::preflight(&provider.executable)
            .await
            .map_err(CliError::provider_integration_failed)?;
        name.or(Some(room.name))
    } else {
        name
    };
    progress(ProviderSetupProgress::Completed("integration", "ready"));

    progress(ProviderSetupProgress::Started("bot"));
    let provisioned = provision_dev_bot(
        config,
        &mut owner,
        me,
        &provider,
        &workspace,
        name.as_deref(),
    )
    .await?;
    if dots_name_follows_dot {
        // The bot follows the Dot's name until the owner renames it.
        fs::write(
            provisioned
                .installation
                .state_dir
                .join(dots::MANAGED_NAME_FILE),
            &provisioned.installation.display_name,
        )?;
    }
    progress(ProviderSetupProgress::Completed("bot", "configured"));

    progress(ProviderSetupProgress::Started("access"));
    validate_account(&provisioned.account, &provisioned.secrets)?;
    if let Some(operator_user_ids) = options.operator_user_ids.as_deref() {
        set_provider_operator_ids(&provisioned.account, provider_id, operator_user_ids)?;
    }
    let bot_user_id = provisioned.installation.bot_user_id;
    let sharing = sharing_with_operators(
        options.sharing,
        options.operator_user_ids.unwrap_or_default(),
        provisioned.account.owner_user_id,
    );
    for grant in sharing.grants(bot_user_id)? {
        owner.call(grant).await?;
    }
    if is_relay_bot(provider_id) {
        // A Dot answers only its owner and the people it is shared with, so
        // nobody else should see a composer for it. Other bridges report a
        // runtime, which makes them private on its own; the Dots relay doesn't.
        // Best effort: an older server has no such setting.
        let _ = owner
            .call(proto::UpdateAgentSettingsInput {
                bot_user_id,
                default_output_mode: None,
                open_to_everyone: Some(false),
            })
            .await;
    }
    progress(ProviderSetupProgress::Completed("access", "configured"));

    progress(ProviderSetupProgress::Started("service"));
    let background_service = if options.manage_service {
        service::install_service(&provisioned.paths, &provisioned.account)?;
        service::start_service(
            &provisioned.paths,
            &provisioned.account,
            &provisioned.secrets,
        )
        .await?;
        progress(ProviderSetupProgress::Completed("service", "started"));
        progress(ProviderSetupProgress::Started("verification"));
        let status = service::wait_for_provider_ready(
            &provisioned.paths,
            &provisioned.account,
            &provisioned.installation,
            &provisioned.secrets,
        )
        .await?
        .status;
        progress(ProviderSetupProgress::Completed("verification", "ready"));
        status
    } else {
        progress(ProviderSetupProgress::Completed("service", "skipped"));
        progress(ProviderSetupProgress::Started("verification"));
        progress(ProviderSetupProgress::Completed(
            "verification",
            "action_required",
        ));
        "restart_required".to_string()
    };
    Ok(ProviderSetupOutcome {
        provider: provider.provider_id,
        provider_version: provider.version,
        installation_id: provisioned.installation.installation_id.clone(),
        bot_user_id: provisioned.installation.bot_user_id,
        bot_username: provisioned.installation.bot_username.clone(),
        display_name: provisioned.installation.display_name.clone(),
        workspace: provisioned.installation.workspace.clone(),
        background_service,
        config_path: provisioned.paths.config.clone(),
    })
}

/// The bridge imports the allowed people from its config only into a bot that
/// never had a grant, so setup shares the bot with them itself. The server takes
/// no grant for the owner.
fn sharing_with_operators(
    mut sharing: crate::bot_sharing::BotSharingArgs,
    operator_user_ids: Vec<i64>,
    owner_user_id: i64,
) -> crate::bot_sharing::BotSharingArgs {
    sharing.share_users.extend(
        operator_user_ids
            .into_iter()
            .filter(|user_id| *user_id != owner_user_id),
    );
    sharing
}

fn install_bridge_logger(trace: bool) {
    let level = if trace {
        log::LevelFilter::Trace
    } else {
        log::LevelFilter::Warn
    };
    let mut logger = env_logger::Builder::new();
    logger
        // Never inherit an ambient broad filter: dependency traces can contain
        // request URLs or payload details. Only bridge-owned metadata targets
        // participate in this diagnostic stream.
        .filter_level(log::LevelFilter::Off)
        .filter_module("inline::bridge", level)
        .filter_module("inline_agent_bridge", level)
        .filter_module("inline_agent_driver_codex", level)
        .filter_module("inline_agent_driver_acp", level)
        .filter_module("inline_agent_driver_claude", level)
        .filter_module("inline_agent_driver_opencode", level)
        .filter_module("inline::claude", level)
        .filter_module("inline::opencode", level)
        .filter_module("inline_client", level)
        // Raw Claude stderr can echo prompts or tokens: keep it out of this
        // file (`-v` diagnostics scrub each line instead).
        .filter_module("inline_agent_driver_claude::stderr", log::LevelFilter::Off)
        .write_style(env_logger::WriteStyle::Never)
        .format(|buf, record| {
            use std::io::Write as _;
            let message = record.args().to_string();
            // Errors, and warnings that report a failed step (a send, reply,
            // publish or ledger write), are how a bridge goes quietly silent.
            if !crate::telemetry::report_bridge_sign_in(record)
                && (record.level() == log::Level::Error
                    || (record.level() == log::Level::Warn
                        && (message.contains("failed") || message.contains("refused"))))
            {
                crate::telemetry::report_bridge_log_error(record.target(), &message);
            }
            writeln!(
                buf,
                "[{} {:<5} {}] {}",
                buf.timestamp_millis(),
                record.level(),
                record.target(),
                message
            )
        });
    let _ = logger.try_init();
}

/// How often a standby service retries the account lock held by another process.
const INSTANCE_LOCK_STANDBY_POLL: Duration = Duration::from_secs(2);

/// Runs the account service under launchd/systemd. Both restart a failed exit
/// every ten seconds, so failures that a restart cannot fix end successfully:
/// a duplicate waits on standby for the lock, and missing setup is recorded for
/// `inline bridge status`/`doctor` before a clean exit.
pub async fn run_service(
    config_path: PathBuf,
    trace: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let config_path = match fs::canonicalize(&config_path) {
        Ok(config_path) => config_path,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            stop_service_for_setup(
                None,
                &BridgeSetupRequired::new(
                    "config_missing",
                    "the bridge configuration was removed; run Inline agent setup again",
                ),
            );
            return Ok(());
        }
        Err(error) => return Err(error.into()),
    };
    let paths = BridgePaths::for_config_path(&config_path)?;
    // Own the account before reading its files or touching shared logs.
    let Some(_instance_lock) = wait_for_instance_lock(&paths.instance_lock).await? else {
        return Ok(());
    };
    // Installs from before linger repair, and runtimes the updater activated,
    // never ran setup's repair; check it whenever systemd starts the service.
    #[cfg(target_os = "linux")]
    if std::env::var_os("INVOCATION_ID").is_some() {
        service::ensure_linux_linger();
    }
    // The service manager restarts a failed exit every ten seconds; keep the
    // persisted backoff for repeated failures it cannot see.
    let service_ledger = FailureLedger::service(&paths);
    let pending_delay = service_ledger
        .load()
        .map(|record| record.retry_delay(unix_now()))
        .unwrap_or_default();
    if !pending_delay.is_zero() {
        eprintln!(
            "The bridge service failed repeatedly; waiting {} before starting again.",
            describe_delay(pending_delay)
        );
        let mut termination = Box::pin(wait_for_termination());
        tokio::select! {
            _ = tokio::time::sleep(pending_delay) => {}
            _ = &mut termination => return Ok(()),
        }
    }
    // The service manager starts `bridge run` without flags, so a `trace`
    // file in the account folder turns on trace detail across restarts.
    let trace = trace || paths.root.join(TRACE_MARKER).is_file();
    let parent = parent_process();
    loop {
        let error = match run_owned_service(&paths, trace).await {
            Ok(()) => {
                service_ledger.clear();
                return Ok(());
            }
            Err(error) => error,
        };
        let setup = match error.downcast_ref::<BridgeSetupRequired>() {
            Some(setup) => Some(BridgeSetupRequired::new(
                setup.reason,
                setup.message.clone(),
            )),
            None => match classify_failure(error.as_ref()) {
                // An explicit revocation that surfaced from an owner request.
                FailureClass::NeedsSetup => owner_sign_in_expired(&paths),
                // A bare 401/403 from an owner request: verify the session
                // before stopping; otherwise restart with backoff.
                FailureClass::AuthSuspect
                    if probe_owner_session(&paths).await == SessionProbe::Revoked =>
                {
                    owner_sign_in_expired(&paths)
                }
                _ => None,
            },
        };
        if let Some(setup) = setup {
            stop_service_for_setup(Some(&paths), &setup);
            return Ok(());
        }
        // Transient or unclassified: exit for the service manager to
        // restart, then wait out the persisted, jittered backoff.
        let failure = crate::errors::json_cli_error_from_error(error.as_ref()).code;
        service_ledger.record_error(&failure, error.as_ref(), unix_now());
        if !is_typed_transient(error.as_ref()) {
            return Err(error);
        }
        if started_by_update_supervisor() {
            // A proven network or server outage is not a bad build: exit 75
            // so the update supervisor does not count it toward rollback.
            eprintln!(
                "The bridge could not reach Inline and will restart: {}",
                safe_diagnostic(&error.to_string())
            );
            return Err(crate::errors::ReportedExit(SERVICE_RETRY_EXIT).into());
        }
        // A supervisor from before exit 75 (self-update never replaces it)
        // counts every failed exit toward rolling this build back, and a
        // bridge run without a supervisor has nobody to restart it. Retry
        // here instead.
        let delay = service_ledger
            .load()
            .map(|record| record.retry_delay(unix_now()))
            .unwrap_or_default()
            .max(SERVICE_RETRY_IN_PROCESS_MIN);
        eprintln!(
            "The bridge could not reach Inline; retrying in {}: {}",
            describe_delay(delay),
            safe_diagnostic(&error.to_string())
        );
        let mut termination = Box::pin(wait_for_termination());
        tokio::select! {
            _ = tokio::time::sleep(delay) => {}
            _ = &mut termination => return Ok(()),
        }
        if parent_process() != parent {
            eprintln!("The process that started the bridge is gone; not retrying.");
            return Ok(());
        }
    }
}

/// The shortest wait before an in-process retry, matching the ten seconds a
/// supervisor or service manager waits before restarting a failed exit.
const SERVICE_RETRY_IN_PROCESS_MIN: Duration = Duration::from_secs(10);

/// Whether an update supervisor that understands exit 75 started this
/// process: only those set their pid in the environment, and only on the
/// process they start (an agent's shell inherits the variable, not the parent).
fn started_by_update_supervisor() -> bool {
    let supervisor = std::env::var(setup::SUPERVISOR_PID_ENV)
        .ok()
        .and_then(|value| value.parse::<u32>().ok());
    #[cfg(unix)]
    return supervisor.is_some_and(|supervisor| std::os::unix::process::parent_id() == supervisor);
    #[cfg(not(unix))]
    return supervisor.is_some();
}

/// This process's parent, to notice an old supervisor that went away while
/// the service waited to retry (it can't reach a service with no control
/// socket, and the service manager may kill it before it gives up).
fn parent_process() -> Option<u32> {
    #[cfg(unix)]
    return Some(std::os::unix::process::parent_id());
    #[cfg(not(unix))]
    return None;
}

pub async fn supervise_service(
    config_path: PathBuf,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    update_supervisor::run(config_path).await
}

/// Explains why an agent is parked, and whether a re-probe can heal it.
fn provider_park_reason(
    installation: &ProviderInstallationConfig,
    error: &(dyn std::error::Error + 'static),
) -> (&'static str, String) {
    match error.downcast_ref::<BridgeSetupRequired>() {
        Some(setup) => (setup.reason, setup.message.clone()),
        None => (
            PROVIDER_CREDENTIAL_SETUP,
            format!(
                "Inline signed out the bot for this agent; run `inline setup {}` again",
                installation.provider_id
            ),
        ),
    }
}

/// Holds a parked agent until shutdown (false) or, for a missing runtime,
/// until a periodic re-probe finds it launchable again (true).
async fn park_until_runtime_recovers(
    paths: &BridgePaths,
    installation: &ProviderInstallationConfig,
    reason: &str,
    reprobe_interval: Duration,
    shutdown: &mut Option<tokio::sync::watch::Receiver<bool>>,
) -> bool {
    loop {
        tokio::select! {
            _ = wait_for_control_shutdown(shutdown) => return false,
            _ = tokio::time::sleep(reprobe_interval) => {
                if reason == PROVIDER_RUNTIME_SETUP
                    && let Ok(route) = check_provider_route(paths, installation, false).await
                    && provider_runtime_recovered(&route)
                {
                    return true;
                }
            }
        }
    }
}

/// Waits quietly while another bridge process serves this account, then takes
/// over. Returns `None` when the service is asked to stop while waiting.
async fn wait_for_instance_lock(path: &Path) -> io::Result<Option<fs::File>> {
    if let Some(lock) = try_acquire_instance_lock(path)? {
        return Ok(Some(lock));
    }
    eprintln!(
        "Another Inline bridge process already serves this account; waiting on standby until it stops."
    );
    let mut termination = Box::pin(wait_for_termination());
    loop {
        tokio::select! {
            _ = tokio::time::sleep(INSTANCE_LOCK_STANDBY_POLL) => {}
            _ = &mut termination => return Ok(None),
        }
        if let Some(lock) = try_acquire_instance_lock(path)? {
            eprintln!("The other bridge process stopped; this service now serves the account.");
            return Ok(Some(lock));
        }
    }
}

fn stop_service_for_setup(paths: Option<&BridgePaths>, setup: &BridgeSetupRequired) {
    if let Some(paths) = paths {
        FailureLedger::service(paths).record_needs_setup(setup.reason, &setup.message, unix_now());
    }
    eprintln!(
        "Inline bridge stopped until setup runs again: {}",
        safe_diagnostic(&setup.message)
    );
    crate::telemetry::report_bridge_setup_required("service", setup.reason);
}

fn service_setup_required(
    reason: &'static str,
    message: &str,
    error: Box<dyn std::error::Error + Send + Sync>,
) -> Box<dyn std::error::Error + Send + Sync> {
    BridgeSetupRequired::new(
        reason,
        format!("{message}: {}", safe_diagnostic(&error.to_string())),
    )
    .into()
}

const OWNER_SIGN_IN_EXPIRED: &str =
    "the Inline sign-in used by this bridge expired; run Inline agent setup again";

/// Runtime configuration for the account, independent of the CLI's own.
fn account_runtime_config(paths: &BridgePaths, account: &AccountBridgeConfig) -> Config {
    Config {
        api_base_url: account.api_base_url.clone(),
        realtime_url: account.realtime_url.clone(),
        secrets_path: paths.root.join("owner-secrets-unused.json"),
        state_path: paths.root.join("owner-state-unused.json"),
        data_dir: paths.root.clone(),
        release_manifest_url: None,
        release_install_url: None,
    }
}

/// Probes the bridge's stored owner sign-in; inconclusive when unreadable.
async fn probe_owner_session(paths: &BridgePaths) -> SessionProbe {
    let Ok((account, secrets)) = load_account_files(paths) else {
        return SessionProbe::Inconclusive;
    };
    let Ok(owner_auth) = owner_credential(&secrets) else {
        return SessionProbe::Inconclusive;
    };
    probe_session(&account_runtime_config(paths, &account), &owner_auth).await
}

/// Clears the revoked owner sign-in so `inline login` can replace it.
fn owner_sign_in_expired(paths: &BridgePaths) -> Option<BridgeSetupRequired> {
    if let Ok((_, secrets)) = load_account_files(paths)
        && let Ok(owner_auth) = owner_credential(&secrets)
        && let Err(error) = clear_bridge_owner_authority(paths, &owner_auth)
    {
        eprintln!(
            "Could not clear the revoked bridge sign-in: {}",
            safe_diagnostic(&error.to_string())
        );
    }
    Some(BridgeSetupRequired::new(
        "owner_credential_expired",
        OWNER_SIGN_IN_EXPIRED,
    ))
}

/// The owner client stops listening once it reports an authentication
/// failure. A probe decides whether the session is gone; in every other case
/// the connection must be rebuilt from the bridge's own secrets, exactly like
/// a lost connection. Continuing would leave a healthy-looking service whose
/// owner connection never receives anything again.
fn owner_end_after_probe(probe: SessionProbe) -> OwnerConnectionEnd {
    match probe {
        SessionProbe::Revoked => OwnerConnectionEnd::Revoked,
        SessionProbe::Valid | SessionProbe::Inconclusive => OwnerConnectionEnd::Lost,
    }
}

/// Exit status contract for `bridge run`: 0 stopped or parked for setup, this
/// one (EX_TEMPFAIL) for a failure a restart is expected to heal, anything
/// else a crash. Both service managers restart it, and the update supervisor
/// does not count it toward crash-loop rollback.
pub(crate) const SERVICE_RETRY_EXIT: i32 = 75;

type OwnerReconnect = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<(), Box<dyn std::error::Error + Send + Sync>>>>,
>;

/// Rebuilds the owner connection in place, as a service restart would, while
/// the agents keep running. Retries with the service backoff, starting after
/// `unstable_ends` connections that ended soon after they were rebuilt;
/// returns an error only when the sign-in is proven revoked.
async fn reconnect_owner_control(
    control: Arc<OwnerControl>,
    config: Config,
    paths: BridgePaths,
    owner_user_id: i64,
    owner_auth: AuthCredential,
    unstable_ends: u32,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if unstable_ends > 0 {
        tokio::time::sleep(SERVICE_BACKOFF.jittered(unstable_ends)).await;
    }
    let mut failures = unstable_ends;
    loop {
        let error = match control
            .reconnect(&config, &paths, owner_user_id, &owner_auth)
            .await
        {
            Ok(()) => return Ok(()),
            Err(error) => error,
        };
        let class = match classify_failure(error.as_ref()) {
            FailureClass::AuthSuspect => {
                settle_auth_suspect(probe_session(&config, &owner_auth).await)
            }
            class => class,
        };
        if class == FailureClass::NeedsSetup {
            return Err(error);
        }
        failures = failures.saturating_add(1);
        crate::telemetry::report_bridge_owner_connection_error(
            "owner_reconnect",
            error.as_ref(),
            Some(failures),
            is_typed_transient(error.as_ref()),
        );
        let delay = match class {
            FailureClass::ServerWait(wait) => wait,
            _ => SERVICE_BACKOFF.jittered(failures),
        };
        eprintln!(
            "Owner connection unavailable; agents keep running, retrying in {}: {}",
            describe_delay(delay),
            safe_diagnostic(&error.to_string())
        );
        tokio::time::sleep(delay).await;
    }
}

async fn finish_owner_reconnect(
    reconnect: &mut Option<OwnerReconnect>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    match reconnect {
        Some(reconnect) => reconnect.await,
        None => std::future::pending().await,
    }
}

async fn run_owned_service(
    paths: &BridgePaths,
    trace: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let paths = paths.clone();
    let (mut account, secrets) = load_account_files(&paths).map_err(|error| {
        service_setup_required(
            "account_unreadable",
            "the bridge account files could not be read",
            error,
        )
    })?;
    validate_account_allowing_signed_out(&account, &secrets).map_err(|error| {
        service_setup_required("account_invalid", "the bridge account is incomplete", error)
    })?;
    let runtime_config = account_runtime_config(&paths, &account);
    // Once per process: the service retries this function in place after an
    // outage when no update supervisor restarts it.
    static RUNTIME_LOGGING: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    if !RUNTIME_LOGGING.load(std::sync::atomic::Ordering::SeqCst) {
        service::install_runtime_logging(&paths)?;
        RUNTIME_LOGGING.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    install_bridge_logger(trace);
    eprintln!(
        "Inline bridge service starting version={} os={} arch={}",
        env!("CARGO_PKG_VERSION"),
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    log::info!(
        target: "inline::bridge::trace",
        "trace_schema=1 phase=service_start metadata_only=true"
    );
    for installation in &account.providers {
        ensure_private_dir(&installation.state_dir)?;
        BridgeStore::open(paths.provider_paths(installation).bridge_db)?;
        if !is_relay_bot(&installation.provider_id) {
            v2::ledger::Ledger::open(&installation.state_dir.join("v2-ledger.sqlite"))?;
        }
    }
    let health = service::RuntimeHealth::starting(
        account
            .providers
            .iter()
            .map(|provider| provider.installation_id.clone()),
    );
    let provider_readiness = ProviderReadiness::new(health.clone());
    let control_server = service::ControlServer::bind(
        &paths.control_socket,
        secrets.control_token.clone(),
        health.clone(),
    )
    .await?;
    let mut control_shutdown = Some(control_server.shutdown_receiver());
    let mut termination = Box::pin(wait_for_termination());
    let owner_control_seed_required = !account.owner_control_cursor_seeded;
    let owner_auth = owner_credential(&secrets).map_err(|_| {
        BridgeSetupRequired::new(
            "owner_credential_missing",
            "this bridge has no usable Inline sign-in; run Inline agent setup again",
        )
    })?;
    let mut owner_connection_failures = 0_u32;
    let owner_control = loop {
        let connection = OwnerControl::connect(
            &runtime_config,
            &paths,
            account.owner_user_id,
            &owner_auth,
            owner_control_seed_required,
        );
        tokio::pin!(connection);
        let connected = tokio::select! {
            result = &mut connection => result,
            _ = wait_for_control_shutdown(&mut control_shutdown) => return Ok(()),
            _ = &mut termination => return Ok(()),
        };
        match connected {
            Ok(control) => {
                if owner_control_seed_required {
                    account.owner_control_cursor_seeded = true;
                    let _account_mutation_lock = acquire_account_mutation_lock(&paths)?;
                    let mut latest: AccountBridgeConfig = read_required_json(&paths.config)?;
                    latest.owner_control_cursor_seeded = true;
                    write_private_json(&paths.config, &latest)?;
                }
                break Some(Arc::new(control));
            }
            Err(error) => {
                let class = match classify_failure(error.as_ref()) {
                    FailureClass::AuthSuspect => {
                        settle_auth_suspect(probe_session(&runtime_config, &owner_auth).await)
                    }
                    class => class,
                };
                if class == FailureClass::NeedsSetup {
                    let _ = clear_bridge_owner_authority(&paths, &owner_auth)?;
                    return Err(BridgeSetupRequired::new(
                        "owner_credential_expired",
                        OWNER_SIGN_IN_EXPIRED,
                    )
                    .into());
                }
                // Anything short of an explicit revocation keeps retrying here.
                owner_connection_failures = owner_connection_failures.saturating_add(1);
                crate::telemetry::report_bridge_owner_connection_error(
                    "owner_startup",
                    error.as_ref(),
                    Some(owner_connection_failures),
                    is_typed_transient(error.as_ref()),
                );
                let delay = match class {
                    FailureClass::ServerWait(wait) => wait,
                    _ => SERVICE_BACKOFF.jittered(owner_connection_failures),
                };
                eprintln!(
                    "Owner connection unavailable; bridge will retry in {}: {}",
                    describe_delay(delay),
                    safe_diagnostic(&error.to_string())
                );
                tokio::select! {
                    _ = tokio::time::sleep(delay) => {},
                    _ = wait_for_control_shutdown(&mut control_shutdown) => return Ok(()),
                    _ = &mut termination => return Ok(()),
                }
            }
        }
    };
    // The service owns a working sign-in again; forget any earlier setup stop.
    // Other failures are forgiven only after the service stays up.
    let service_ledger = FailureLedger::service(&paths);
    let mut service_recovery_pending = match service_ledger.load() {
        Some(record) if record.needs_setup => {
            service_ledger.clear();
            false
        }
        record => record.is_some(),
    };
    let mut service_stable = Box::pin(tokio::time::sleep(STABLE_AFTER));
    let mut owner_connection_end = owner_control
        .as_ref()
        .and_then(|control| control.take_connection_end_receiver());
    reconcile_owner_dm_chat_ids(
        &paths,
        &mut account,
        &secrets,
        owner_control
            .as_deref()
            .expect("connected service owner control"),
    )
    .await?;
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let manifest_write = Arc::new(tokio::sync::Mutex::new(()));
    let mut providers = futures_util::stream::FuturesUnordered::new();
    let mut supervisor = ProviderSupervisor::new(
        account
            .providers
            .iter()
            .map(|provider| provider.installation_id.clone()),
    );

    for installation in account.providers.iter().cloned() {
        let credentials = provider_credentials(&secrets, &installation)?.clone();
        let provider_config = runtime_config.clone();
        let provider_paths = paths.clone();
        let provider_account = account.clone();
        let provider_shutdown = shutdown_rx.clone();
        let provider_owner_control = owner_control.clone();
        let provider_manifest_write = manifest_write.clone();
        let provider_readiness = provider_readiness.clone();
        let installation_id = installation.installation_id.clone();
        let provider_name = installation.display_name.clone();
        // Each provider runs as its own task, so a provider that blocks or
        // stalls cannot hold up its siblings or the owner connection.
        let task_installation = installation.clone();
        let provider_task = tokio::spawn(async move {
            let installation = task_installation;
            let mut failures = 0_u32;
            let result: Result<(), Box<dyn std::error::Error + Send + Sync>> = loop {
                if *provider_shutdown.borrow() {
                    break Ok(());
                }
                let cycle_started = tokio::time::Instant::now();
                // A panic inside the cycle is that cycle's failure: back off
                // and start the provider again rather than leave it dead while
                // its siblings keep the process (and the supervisor) happy.
                let result = catch_provider_cycle_panic(run_provider_installation(
                    &provider_config,
                    installation.clone(),
                    ProviderRuntimeContext {
                        paths: provider_paths.clone(),
                        account: provider_account.clone(),
                        credentials: credentials.clone(),
                        external_shutdown: Some(provider_shutdown.clone()),
                        shared_owner_control: provider_owner_control.clone(),
                        owner_control_managed: true,
                        shared_manifest_write: Some(provider_manifest_write.clone()),
                        shared_provider_readiness: Some(provider_readiness.clone()),
                    },
                ))
                .await;
                let error = match result {
                    Ok(()) => break Ok(()),
                    Err(error) => error,
                };
                // A panic is never "stable": a site that panics after a long
                // cycle would otherwise retry at once, every time.
                if cycle_started.elapsed() >= STABLE_AFTER
                    && error.downcast_ref::<ProviderPanicked>().is_none()
                {
                    failures = 0;
                }
                let mut retry_shutdown = Some(provider_shutdown.clone());
                let class = match classify_failure(error.as_ref()) {
                    // A bare 401/403 may deny one bot request; reconnecting the
                    // bot is the probe that decides.
                    FailureClass::AuthSuspect => match AuthToken::try_new(&credentials.bot_token) {
                        Ok(token) => settle_auth_suspect(
                            probe_session(&provider_config, &AuthCredential::AccessToken { token })
                                .await,
                        ),
                        Err(_) => FailureClass::Transient,
                    },
                    class => class,
                };
                match class {
                    FailureClass::NeedsSetup => {
                        // Retrying cannot help. Park this agent; siblings keep
                        // running. A missing runtime re-probes on its own; a
                        // revoked bot waits for setup, which restarts the service.
                        let (reason, message) = provider_park_reason(&installation, error.as_ref());
                        let ledger = FailureLedger::provider(&installation);
                        ledger.record_needs_setup(reason, &message, unix_now());
                        provider_readiness.mark_needs_setup(&installation_id, &message);
                        crate::telemetry::report_bridge_setup_required(
                            &installation.provider_id,
                            reason,
                        );
                        eprintln!(
                            "{provider_name} needs setup and is parked: {}",
                            safe_diagnostic(&message)
                        );
                        let recovered = park_until_runtime_recovers(
                            &provider_paths,
                            &installation,
                            reason,
                            PARKED_REPROBE_INTERVAL,
                            &mut retry_shutdown,
                        )
                        .await;
                        if !recovered {
                            break Ok(());
                        }
                        ledger.clear();
                        failures = 0;
                        provider_readiness.mark_restarting(&installation_id);
                        eprintln!("{provider_name} runtime is available again; starting it.");
                    }
                    class => {
                        failures = failures.saturating_add(1);
                        provider_readiness.mark_restarting(&installation_id);
                        crate::telemetry::report_bridge_runtime_error(
                            &installation.provider_id,
                            "provider_cycle",
                            error.as_ref(),
                            Some(failures),
                        );
                        let delay = match class {
                            FailureClass::ServerWait(wait) => wait,
                            _ => SERVICE_BACKOFF.jittered(failures),
                        };
                        eprintln!(
                            "{provider_name} bridge cycle failed; reconnecting in {} without affecting other agents: {}",
                            describe_delay(delay),
                            safe_diagnostic(&error.to_string())
                        );
                        tokio::select! {
                            _ = tokio::time::sleep(delay) => {}
                            _ = wait_for_control_shutdown(&mut retry_shutdown) => break Ok(()),
                        }
                    }
                }
            };
            (
                installation_id,
                provider_name,
                result.map_err(|error| error.to_string()),
            )
        });
        providers.push(join_provider_task(
            installation.installation_id.clone(),
            installation.display_name.clone(),
            provider_task,
        ));
    }

    let mut owner_reconnect: Option<OwnerReconnect> = None;
    let mut owner_restored_at: Option<tokio::time::Instant> = None;
    let mut owner_unstable_ends = 0_u32;
    let run_result: Result<(), Box<dyn std::error::Error + Send + Sync>> = loop {
        tokio::select! {
            completed = providers.next(), if !providers.is_empty() => {
                let Some((installation_id, provider_name, result)) = completed else {
                    continue;
                };
                if shutdown_requested(&control_shutdown) {
                    break Ok(());
                }
                match result {
                    Ok(()) => eprintln!("{provider_name} bridge stopped."),
                    Err(error) => eprintln!(
                        "Provider {installation_id} stopped; other agent bridges remain available: {}",
                        safe_diagnostic(&error.to_string())
                    ),
                }
                if !supervisor.provider_stopped(&installation_id) {
                    if shutdown_requested(&control_shutdown) {
                        break Ok(());
                    }
                    health.mark_provider_unavailable();
                    break Err(io::Error::new(
                        io::ErrorKind::ConnectionAborted,
                        "all configured agent providers stopped",
                    ).into());
                }
            }
            end = wait_for_owner_connection_end(&mut owner_connection_end),
                if owner_reconnect.is_none() =>
            {
                let end = match end {
                    // Park only on an explicit revocation; otherwise rebuild
                    // the connection, since the owner client stopped listening.
                    OwnerConnectionEnd::Suspect => {
                        owner_end_after_probe(probe_session(&runtime_config, &owner_auth).await)
                    }
                    end => end,
                };
                match end {
                    OwnerConnectionEnd::Revoked => {
                        break Err(owner_sign_in_revoked(&paths, &owner_auth));
                    }
                    OwnerConnectionEnd::Suspect | OwnerConnectionEnd::Lost => {
                        // A connection that ends right after a rebuild backs
                        // off like the restart it replaces.
                        owner_unstable_ends = match owner_restored_at {
                            Some(at) if at.elapsed() < STABLE_AFTER => {
                                owner_unstable_ends.saturating_add(1)
                            }
                            _ => 0,
                        };
                        eprintln!(
                            "The owner connection stopped receiving; reconnecting it without stopping agents."
                        );
                        let control = owner_control
                            .clone()
                            .expect("connected service owner control");
                        owner_reconnect = Some(Box::pin(reconnect_owner_control(
                            control,
                            runtime_config.clone(),
                            paths.clone(),
                            account.owner_user_id,
                            owner_auth.clone(),
                            owner_unstable_ends,
                        )));
                    }
                }
            }
            reconnected = finish_owner_reconnect(&mut owner_reconnect) => {
                owner_reconnect = None;
                match reconnected {
                    Ok(()) => {
                        owner_restored_at = Some(tokio::time::Instant::now());
                        eprintln!("Owner connection restored.");
                    }
                    Err(_) => break Err(owner_sign_in_revoked(&paths, &owner_auth)),
                }
            }
            _ = &mut service_stable, if service_recovery_pending => {
                service_ledger.clear();
                service_recovery_pending = false;
            }
            _ = wait_for_control_shutdown(&mut control_shutdown) => break Ok(()),
            _ = &mut termination => break Ok(()),
        }
    };

    // An unfinished reconnect must not leave a half-built owner client.
    drop(owner_reconnect);
    let _ = shutdown_tx.send(true);
    let provider_shutdown_timed_out = tokio::time::timeout(Duration::from_secs(15), async {
        while let Some((installation_id, _, result)) = providers.next().await {
            if let Err(error) = result {
                eprintln!(
                    "Provider {installation_id} shutdown failed: {}",
                    safe_diagnostic(&error.to_string())
                );
            }
        }
    })
    .await
    .is_err();
    let mut providers_left_behind = false;
    if provider_shutdown_timed_out {
        eprintln!("Timed out while stopping agent providers.");
        drop(providers);
        for installation in &account.providers {
            let lock_file = installation.state_dir.join("provider.process.lock");
            match reap_stale_process_host(&lock_file).await {
                Ok(true) => eprintln!(
                    "Stopped the remaining {} provider process group.",
                    installation.display_name
                ),
                Ok(false) => {}
                Err(error) => {
                    eprintln!(
                        "Could not stop the remaining {} provider process group: {}",
                        installation.display_name,
                        safe_diagnostic(&error.to_string())
                    );
                    providers_left_behind = true;
                }
            }
        }
    }
    health.mark_stopped();
    control_server.close().await;
    if let Some(owner_control) = owner_control
        && let Err(error) = owner_control.shutdown().await
    {
        eprintln!(
            "The owner connection did not stop cleanly: {}",
            safe_diagnostic(&error.to_string())
        );
    }
    // The loop ends `Ok` only on a requested stop (a signal or a control
    // shutdown). A teardown that then times out must not read as an outage:
    // the service would retry in place and come back up after being told to
    // stop. Teardown errors are logged above; the run's own error wins.
    run_result?;
    if providers_left_behind {
        eprintln!("Stopped with provider processes left behind; see above.");
    }
    Ok(())
}

fn replace_owner_dm_chat_id(
    account: &mut AccountBridgeConfig,
    installation_id: &str,
    bot_user_id: i64,
    dm_chat_id: i64,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    if dm_chat_id <= 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Inline returned an invalid owner direct message",
        )
        .into());
    }
    let installation = account
        .providers
        .iter_mut()
        .find(|installation| installation.installation_id == installation_id)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "provider installation vanished while repairing its owner direct message",
            )
        })?;
    if installation.bot_user_id != bot_user_id {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "provider bot identity changed while repairing its owner direct message",
        )
        .into());
    }
    if installation.dm_chat_id == Some(dm_chat_id) {
        return Ok(false);
    }
    installation.dm_chat_id = Some(dm_chat_id);
    installation.greeting_sent = false;
    Ok(true)
}

async fn reconcile_owner_dm_chat_ids(
    paths: &BridgePaths,
    account: &mut AccountBridgeConfig,
    secrets: &AccountBridgeSecrets,
    owner_control: &OwnerControl,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let _account_mutation_lock = acquire_account_mutation_lock(paths)?;
    let mut latest: AccountBridgeConfig = read_required_json(&paths.config)?;
    let mut repaired_providers = Vec::new();
    let installations = latest.providers.clone();
    for installation in &installations {
        let dm_chat_id = match owner_control
            .resolve_owner_dm_chat_id(installation.bot_user_id)
            .await
        {
            Ok(dm_chat_id) => dm_chat_id,
            Err(error) => {
                crate::telemetry::report_bridge_owner_dm_event(
                    &installation.provider_id,
                    "owner_dm_startup",
                    "owner_dm_resolution_failed",
                );
                return Err(error);
            }
        };
        if replace_owner_dm_chat_id(
            &mut latest,
            &installation.installation_id,
            installation.bot_user_id,
            dm_chat_id,
        )? {
            repaired_providers.push(installation.provider_id.clone());
        }
    }
    if repaired_providers.is_empty() {
        *account = latest;
        return Ok(());
    }
    if let Err(error) =
        validate_account(&latest, secrets).and_then(|_| write_private_json(&paths.config, &latest))
    {
        for provider_id in &repaired_providers {
            crate::telemetry::report_bridge_owner_dm_event(
                provider_id,
                "owner_dm_startup",
                "owner_dm_persistence_failed",
            );
        }
        return Err(error);
    }
    *account = latest;
    for provider_id in repaired_providers {
        crate::telemetry::report_bridge_owner_dm_event(
            &provider_id,
            "owner_dm_startup",
            "owner_dm_repaired",
        );
        log::warn!(
            target: "inline::bridge::trace",
            "phase=owner_dm_repaired provider_id={provider_id:?} source=service_startup",
        );
    }
    Ok(())
}

type ProviderTaskEnd = (String, String, Result<(), String>);

/// Awaits a provider task, aborting it if the service drops it unfinished,
/// and reports a panic as that provider's failure.
fn join_provider_task(
    installation_id: String,
    provider_name: String,
    task: tokio::task::JoinHandle<ProviderTaskEnd>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = ProviderTaskEnd> + Send>> {
    struct AbortOnDrop(tokio::task::JoinHandle<ProviderTaskEnd>);
    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let mut task = AbortOnDrop(task);
    Box::pin(async move {
        match (&mut task.0).await {
            Ok(end) => end,
            Err(error) => (
                installation_id,
                provider_name,
                Err(format!("the provider task ended unexpectedly: {error}")),
            ),
        }
    })
}

/// A provider cycle panicked. Its text is fixed: the payload can quote the
/// user's messages, so it goes to the local log only, never to Sentry.
#[derive(Debug)]
pub(crate) struct ProviderPanicked;

impl std::fmt::Display for ProviderPanicked {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("the provider panicked")
    }
}

impl std::error::Error for ProviderPanicked {}

/// Runs one provider cycle and turns a panic inside it into that cycle's
/// error, so the provider backs off and starts again like any failed cycle.
async fn catch_provider_cycle_panic<F>(
    cycle: F,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>>
where
    F: std::future::Future<Output = Result<(), Box<dyn std::error::Error + Send + Sync>>>,
{
    use futures_util::FutureExt;
    let mut cycle = Box::pin(cycle);
    let caught = std::panic::AssertUnwindSafe(cycle.as_mut())
        .catch_unwind()
        .await;
    // Drop the cycle under the same guard: a destructor that panics on state
    // the first panic poisoned must not escape and end the provider task.
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || drop(cycle))).is_err() {
        eprintln!("A provider's cleanup panicked after its cycle ended.");
    }
    match caught {
        Ok(result) => result,
        Err(panic) => {
            let detail = panic
                .downcast_ref::<&str>()
                .map(|message| (*message).to_string())
                .or_else(|| panic.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "no message".to_string());
            eprintln!(
                "A provider panicked; restarting it: {}",
                safe_diagnostic(&detail)
            );
            Err(ProviderPanicked.into())
        }
    }
}

/// Clears the revoked owner sign-in and parks the service for setup.
fn owner_sign_in_revoked(
    paths: &BridgePaths,
    owner_auth: &AuthCredential,
) -> Box<dyn std::error::Error + Send + Sync> {
    match clear_bridge_owner_authority(paths, owner_auth) {
        Ok(_) => BridgeSetupRequired::new("owner_credential_expired", OWNER_SIGN_IN_EXPIRED).into(),
        Err(error) => error,
    }
}

async fn wait_for_owner_connection_end(
    receiver: &mut Option<tokio::sync::mpsc::UnboundedReceiver<OwnerConnectionEnd>>,
) -> OwnerConnectionEnd {
    let Some(receiver) = receiver else {
        return std::future::pending().await;
    };
    match receiver.recv().await {
        Some(end) => end,
        None => std::future::pending().await,
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BridgeUpdateStatus {
    pub version: Option<String>,
    pub candidate_version: Option<String>,
    pub phase: String,
}

pub(crate) fn is_service_entry_point(data: &Path, executable: &Path) -> bool {
    if executable.starts_with(data.join("bridge")) {
        return true;
    }
    // Older installations share this private path with their service. Keep
    // that guard fixed after enrollment; a side-by-side CLI without a legacy
    // service at this path can still be explicitly managed.
    executable == data.join("bin/inline")
        && data
            .join("bridge")
            .join(INSTALLATION_ID)
            .join("config.json")
            .is_file()
}

/// After an explicit `inline update`, asks every bridge behind the staged
/// runtime to adopt it at its next idle moment. Returns how many will.
pub(crate) fn request_update_activation(
    config: &Config,
    staged: &crate::update::Artifact,
) -> usize {
    bridge_roots(config)
        .into_iter()
        .filter(|root| root.join("activation.json").is_file())
        .filter(|root| update_supervisor::request_activation(root, staged).unwrap_or(false))
        .count()
}

fn bridge_roots(config: &Config) -> Vec<PathBuf> {
    let root = config.data_dir.join("bridge");
    let mut roots = vec![BridgePaths::legacy(config).root];
    if let Ok(entries) = fs::read_dir(root.join("accounts")) {
        roots.extend(
            entries
                .flatten()
                .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                .map(|entry| entry.path()),
        );
    }
    roots
}

/// The bot this machine's bridge runs `provider_id` as, for the signed-in
/// owner: `None` when that agent isn't set up here.
pub(crate) fn provider_bot_user_id(
    config: &Config,
    provider_id: &str,
) -> Result<Option<i64>, Box<dyn std::error::Error + Send + Sync>> {
    let Some(loaded) = load_installed_account(config)? else {
        return Ok(None);
    };
    Ok(loaded
        .account
        .providers
        .iter()
        .find(|provider| provider.provider_id == provider_id)
        .map(|provider| provider.bot_user_id))
}

pub(crate) fn update_statuses(config: &Config) -> Vec<BridgeUpdateStatus> {
    bridge_roots(config)
        .into_iter()
        .filter_map(|root| {
            if let Ok(state) = crate::update::store::read_json::<update_supervisor::Activation>(
                &root.join("activation.json"),
            ) && state.schema_version == 1
            {
                Some(BridgeUpdateStatus {
                    version: Some(state.current.version),
                    candidate_version: state.candidate.map(|a| a.version),
                    phase: state.phase,
                })
            } else if root.join("config.json").is_file() {
                Some(BridgeUpdateStatus {
                    version: None,
                    candidate_version: None,
                    phase: "migration_required".into(),
                })
            } else {
                None
            }
        })
        .collect()
}

/// Repeated-failure state of each configured agent, read from local files so
/// `inline doctor` works even while the service is stopped.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BridgeRecoverySummary {
    pub(crate) provider: String,
    pub(crate) ok: bool,
    pub(crate) detail: String,
}

pub(crate) fn recovery_summaries(config: &Config) -> Vec<BridgeRecoverySummary> {
    let Ok(Some(loaded)) = load_installed_account(config) else {
        return Vec::new();
    };
    loaded
        .account
        .providers
        .iter()
        .map(|installation| {
            let check = service::recovery_check(&loaded.paths, installation);
            BridgeRecoverySummary {
                provider: installation.provider_id.clone(),
                ok: check.ok,
                detail: check.detail,
            }
        })
        .collect()
}

pub async fn status(
    config: &Config,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let Some(loaded) = load_installed_account(config)? else {
        let result = service::not_installed_status();
        print_status(&result, json, json_format)?;
        return Err(ReportedCliFailure.into());
    };
    let results = provider_statuses(&loaded).await;
    print_provider_statuses(&results, json, json_format)?;
    ensure_provider_statuses_healthy(&results)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceOutput {
    provider: String,
    workspace_id: String,
    display_name: String,
    parent_hint: Option<String>,
    default_for_new_chats: bool,
}

pub fn workspace_add(
    config: &Config,
    provider_id: Option<&str>,
    path: PathBuf,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let loaded = load_installation(config)?;
    let provider = select_workspace_provider(&loaded.account, provider_id)?;
    let record = register_workspace(
        &loaded.paths,
        &loaded.account,
        &loaded.account.host_installation_id,
        provider.bot_user_id,
        path,
    )?;
    let output = WorkspaceOutput {
        provider: provider.provider_id.clone(),
        workspace_id: record.workspace_id.to_string(),
        display_name: record.display_name,
        parent_hint: record.parent_hint,
        default_for_new_chats: true,
    };
    if json {
        output::print_json(&output, json_format)?;
    } else {
        println!(
            "Registered {} for {} ({}). It is now the default for new chats; existing chats keep their selected folder.",
            output.display_name, output.provider, output.workspace_id
        );
    }
    Ok(())
}

pub fn workspace_list(
    config: &Config,
    provider_id: Option<&str>,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let loaded = load_installation(config)?;
    let provider = select_workspace_provider(&loaded.account, provider_id)?;
    let installation_id = InstallationId::new(provider.installation_id.clone())?;
    let store = BridgeStore::open(loaded.paths.provider_paths(provider).bridge_db)?;
    let default_workspace_id = store
        .default_workspace(&installation_id)?
        .map(|workspace| workspace.workspace_id);
    let choices = projects::project_choices(
        &store,
        &installation_id,
        default_workspace_id.as_ref(),
        projects::codex_projects_path(&provider.provider_id).as_deref(),
    )?;
    let output = choices
        .into_iter()
        .map(|choice| WorkspaceOutput {
            provider: provider.provider_id.clone(),
            workspace_id: choice.workspace_id.to_string(),
            display_name: choice.display_name,
            parent_hint: choice.parent_hint,
            default_for_new_chats: choice.selected,
        })
        .collect::<Vec<_>>();
    if json {
        output::print_json(&output, json_format)?;
    } else if output.is_empty() {
        println!(
            "No project folders are registered for {}.",
            provider.provider_id
        );
    } else {
        for workspace in output {
            println!(
                "{}{} ({})",
                workspace.display_name,
                workspace
                    .parent_hint
                    .as_deref()
                    .map(|hint| format!(" · {hint}"))
                    .unwrap_or_default(),
                workspace.workspace_id
            );
        }
    }
    Ok(())
}

fn select_workspace_provider<'a>(
    account: &'a AccountBridgeConfig,
    requested_provider_id: Option<&str>,
) -> Result<&'a ProviderInstallationConfig, Box<dyn std::error::Error + Send + Sync>> {
    match requested_provider_id {
        Some(provider_id) => account
            .providers
            .iter()
            .find(|provider| provider.provider_id == provider_id)
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("{provider_id} is not configured for this bridge"),
                )
                .into()
            }),
        None if account.providers.len() == 1 => Ok(&account.providers[0]),
        None => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "several agents are set up; choose one with --provider <{}>",
                account
                    .providers
                    .iter()
                    .map(|provider| provider.provider_id.as_str())
                    .collect::<Vec<_>>()
                    .join("|")
            ),
        )
        .into()),
    }
}

pub async fn start(
    config: &Config,
    auth_store: &AuthStore,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut loaded = load_installation(config)?;
    restore_owner_sign_in(config, auth_store, &mut loaded).await?;
    service::start_service(&loaded.paths, &loaded.account, &loaded.secrets).await?;
    service::wait_for_all_providers_ready(&loaded.paths, &loaded.account, &loaded.secrets).await?;
    let results = provider_statuses(&loaded).await;
    print_provider_statuses(&results, json, json_format)?;
    ensure_provider_statuses_healthy(&results)
}

pub async fn stop(
    config: &Config,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let loaded = load_installation(config)?;
    let installation = primary_installation(&loaded.account)?;
    service::stop_service(
        &loaded.paths,
        &loaded.account,
        &loaded.secrets,
        installation,
    )
    .await?;
    let results = provider_statuses(&loaded).await;
    print_provider_statuses(&results, json, json_format)
}

pub fn rollback(
    config: &Config,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let loaded = load_installation(config)?;
    let version = update_supervisor::request_rollback(
        &loaded.paths,
        &crate::update::Store::new(&config.data_dir),
    )?;
    if json {
        output::print_json(
            &serde_json::json!({"status":"rollback_requested", "version":version}),
            json_format,
        )?;
    } else {
        println!("Bridge rollback to {version} queued. Active work will finish first.");
    }
    Ok(())
}

pub async fn restart(
    config: &Config,
    auth_store: &AuthStore,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut loaded = load_installation(config)?;
    restore_owner_sign_in(config, auth_store, &mut loaded).await?;
    // A manual archive install may have updated only the invoking CLI. An
    // explicit restart must also run that binary in the installed service.
    service::restart_service(&loaded.paths, &loaded.account, &loaded.secrets).await?;
    service::wait_for_all_providers_ready(&loaded.paths, &loaded.account, &loaded.secrets).await?;
    let results = provider_statuses(&loaded).await;
    print_provider_statuses(&results, json, json_format)?;
    ensure_provider_statuses_healthy(&results)
}

pub async fn refresh(
    config: &Config,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let loaded = load_installation(config)?;
    let status =
        service::refresh_supervisor(&loaded.paths, &loaded.account, &loaded.secrets).await?;
    if json {
        output::print_json(&serde_json::json!({"status":status}), json_format)?;
    } else {
        println!(
            "Bridge supervisor: {status}. Busy bridges are left running; retry after work finishes."
        );
    }
    Ok(())
}

/// Gives the bridge this sign-in when it belongs to the bridge's owner.
/// Returns the persisted secrets, or `None` for a different account.
async fn adopt_owner_sign_in(
    config: &Config,
    owner_auth: AuthCredential,
    loaded: &LoadedAccount,
) -> Result<Option<AccountBridgeSecrets>, Box<dyn std::error::Error + Send + Sync>> {
    let mut owner = crate::owner_session::OwnerSession::connect(config, owner_auth).await?;
    let me = owner
        .call(proto::GetMeInput {})
        .await?
        .user
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "GetMe returned no user"))?;
    if me.id != loaded.account.owner_user_id {
        return Ok(None);
    }
    let credential = owner.credential()?;
    let _account_mutation_lock = acquire_account_mutation_lock(&loaded.paths)?;
    let mut secrets: AccountBridgeSecrets = read_required_json(&loaded.paths.secrets)?;
    secrets.version = ACCOUNT_SECRETS_VERSION;
    secrets.owner_auth = Some(credential);
    secrets.owner_token.clear();
    validate_account(&loaded.account, &secrets)?;
    write_private_json(&loaded.paths.secrets, &secrets)?;
    Ok(Some(secrets))
}

/// Starting a signed-out bridge could only stop again, so repair it from the
/// CLI's sign-in first, or say what to run.
async fn restore_owner_sign_in(
    config: &Config,
    auth_store: &AuthStore,
    loaded: &mut LoadedAccount,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if !owner_signed_out(&loaded.secrets) {
        return Ok(());
    }
    let restored = match crate::owner_session::resolve_owner_credential(auth_store)? {
        Some(owner_auth) => adopt_owner_sign_in(config, owner_auth, loaded).await?,
        None => None,
    };
    loaded.secrets = restored.ok_or_else(|| {
        BridgeSetupRequired::new(
            "owner_credential_missing",
            format!(
                "this bridge lost its Inline sign-in; run `inline login` as user {}",
                loaded.account.owner_user_id
            ),
        )
    })?;
    Ok(())
}

#[derive(Debug, Eq, PartialEq)]
enum LoginHeal {
    Nothing,
    Restart,
    RefreshOwnerSignIn,
}

fn login_heal_plan(
    paths: &BridgePaths,
    account: &AccountBridgeConfig,
    secrets: &AccountBridgeSecrets,
) -> LoginHeal {
    let owner_sign_in_needed = owner_credential(secrets).is_err()
        || FailureLedger::service(paths)
            .load()
            .is_some_and(|record| record.needs_setup && record.failure.starts_with("owner_"));
    if owner_sign_in_needed {
        LoginHeal::RefreshOwnerSignIn
    } else if account_has_failure_records(paths, account) {
        LoginHeal::Restart
    } else {
        LoginHeal::Nothing
    }
}

/// After a successful `inline login`: if the installed bridge for this account
/// lost its owner sign-in, give it the new one; if the bridge recorded any
/// failures, restart it so everything retries now. A healthy bridge is left
/// alone. Returns a one-line note for the user when something changed.
pub(crate) async fn heal_after_login(
    config: &Config,
    owner_auth: AuthCredential,
) -> Result<Option<&'static str>, Box<dyn std::error::Error + Send + Sync>> {
    let Some(loaded) = load_installed_account(config)? else {
        return Ok(None);
    };
    let owner_sign_in_needed =
        match login_heal_plan(&loaded.paths, &loaded.account, &loaded.secrets) {
            LoginHeal::Nothing => return Ok(None),
            LoginHeal::Restart => false,
            LoginHeal::RefreshOwnerSignIn => true,
        };
    if owner_sign_in_needed
        && adopt_owner_sign_in(config, owner_auth, &loaded)
            .await?
            .is_none()
    {
        return Ok(None);
    }
    if !service::kick_service(&loaded.paths, &loaded.account, &loaded.secrets).await? {
        return Ok(None);
    }
    Ok(Some(if owner_sign_in_needed {
        "Reconnected the agent bridge with this sign-in and restarted it."
    } else {
        "Restarted the agent bridge so it retries now."
    }))
}

pub async fn doctor(
    config: &Config,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let loaded = load_installation(config)?;
    let mut results = Vec::with_capacity(loaded.account.providers.len());
    for installation in &loaded.account.providers {
        results.push(
            service::doctor(
                &loaded.paths,
                &loaded.account,
                &loaded.secrets,
                installation,
            )
            .await,
        );
    }
    let healthy = results.iter().all(|result| result.status == "healthy");
    if json {
        output::print_json(&results, json_format)?;
    } else {
        for result in &results {
            println!(
                "{}: {}",
                result
                    .runtime
                    .display_name
                    .as_deref()
                    .unwrap_or(&result.runtime.provider),
                result.status
            );
            for (label, check) in [
                ("Config", &result.config),
                ("Credentials", &result.secrets),
                ("Installed CLI", &result.installed_binary),
                ("Provider", &result.provider),
                ("Service", &result.service_definition),
                ("Recovery", &result.recovery),
            ] {
                println!(
                    "  {label}: {} — {}",
                    if check.ok { "ok" } else { "needs attention" },
                    check.detail
                );
            }
            println!("  Runtime: {}", result.runtime.status);
            #[cfg(target_os = "linux")]
            if let Some(detail) = &result.runtime.detail
                && !detail.is_empty()
            {
                println!("  Runtime detail: {detail}");
            }
        }
    }
    if healthy {
        Ok(())
    } else {
        Err(ReportedCliFailure.into())
    }
}

pub async fn uninstall(
    config: &Config,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let loaded = load_installation(config)?;
    let installation = primary_installation(&loaded.account)?;
    let definition = service::uninstall_service(
        &loaded.paths,
        &loaded.account,
        &loaded.secrets,
        installation,
    )
    .await?;
    let result = serde_json::json!({
        "status": "uninstalled",
        "serviceDefinition": definition,
        "preservedState": loaded.paths.root.display().to_string(),
        "providers": loaded.account.providers.iter().map(|provider| provider.provider_id.as_str()).collect::<Vec<_>>(),
    });
    if json {
        output::print_json(&result, json_format)?;
    } else {
        println!("Background bridge service uninstalled.");
        println!("Bots, credentials, configuration, and local state were preserved.");
        println!("State: {}", loaded.paths.root.display());
    }
    Ok(())
}

async fn provider_statuses(loaded: &LoadedAccount) -> Vec<service::BridgeStatus> {
    let mut results = Vec::with_capacity(loaded.account.providers.len());
    for installation in &loaded.account.providers {
        results.push(
            service::status(
                &loaded.paths,
                &loaded.account,
                &loaded.secrets,
                installation,
            )
            .await,
        );
    }
    results
}

fn print_provider_statuses(
    results: &[service::BridgeStatus],
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if json {
        output::print_json(results, json_format)?;
        return Ok(());
    }
    for (index, result) in results.iter().enumerate() {
        if index > 0 {
            println!();
        }
        print_status(result, false, json_format)?;
        println!("Provider: {}", result.provider);
    }
    Ok(())
}

fn ensure_provider_statuses_healthy(
    results: &[service::BridgeStatus],
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    if results.iter().all(|result| result.healthy) {
        Ok(())
    } else {
        Err(ReportedCliFailure.into())
    }
}

pub fn logs(
    config: &Config,
    maximum_lines: usize,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let loaded = load_installed_account(config)?;
    let (paths, account) = match loaded {
        Some(loaded) => (loaded.paths, Some(loaded.account)),
        None => (BridgePaths::legacy(config), None),
    };
    let result = service::logs(&paths, account.as_ref(), maximum_lines);
    if json {
        output::print_json(&result, json_format)?;
    } else {
        if !result.providers.is_empty() {
            println!("Providers: {}", result.providers.join(", "));
        }
        if result.lines.is_empty() {
            println!("No bridge logs yet.");
        } else {
            for line in result.lines {
                println!("{line}");
            }
        }
    }
    Ok(())
}

async fn persist_provider_update(
    paths: &BridgePaths,
    installation: &ProviderInstallationConfig,
    manifest_write: &tokio::sync::Mutex<()>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let _guard = manifest_write.lock().await;
    let _account_mutation_lock = acquire_account_mutation_lock(paths)?;
    let mut latest: AccountBridgeConfig = read_required_json(&paths.config)?;
    replace_provider(&mut latest, installation.clone())?;
    write_private_json(&paths.config, &latest)?;
    Ok(())
}

async fn wait_for_standalone_termination(enabled: bool) {
    if enabled {
        wait_for_termination().await;
    } else {
        std::future::pending::<()>().await;
    }
}

struct ProviderRuntimeContext {
    paths: BridgePaths,
    account: AccountBridgeConfig,
    credentials: ProviderCredentials,
    external_shutdown: Option<tokio::sync::watch::Receiver<bool>>,
    shared_owner_control: Option<Arc<OwnerControl>>,
    owner_control_managed: bool,
    shared_manifest_write: Option<Arc<tokio::sync::Mutex<()>>>,
    shared_provider_readiness: Option<ProviderReadiness>,
}

async fn run_provider_installation(
    config: &Config,
    mut installation: ProviderInstallationConfig,
    context: ProviderRuntimeContext,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let startup_activity = update_activity::global()
        .enter()
        .ok_or_else(|| io::Error::other("update handoff in progress"))?;
    let ProviderRuntimeContext {
        paths,
        mut account,
        credentials,
        external_shutdown,
        shared_owner_control,
        owner_control_managed,
        shared_manifest_write,
        shared_provider_readiness,
    } = context;
    let configured_workspace = PathBuf::from(&installation.workspace);
    let standalone_runtime = external_shutdown.is_none();
    let _instance_lock = if standalone_runtime {
        Some(acquire_instance_lock(&paths.instance_lock)?)
    } else {
        None
    };
    let manifest_write =
        shared_manifest_write.unwrap_or_else(|| Arc::new(tokio::sync::Mutex::new(())));
    let secrets: AccountBridgeSecrets = read_required_json(&paths.secrets)?;
    validate_account(&account, &secrets)?;
    let policy = operator_policy_for_provider(&account, &installation.provider_id)?;
    let saved_credentials = provider_credentials(&secrets, &installation)?;
    if saved_credentials.bot_user_id != credentials.bot_user_id
        || saved_credentials.bot_token != credentials.bot_token
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "provider credentials changed before the bridge started",
        )
        .into());
    }
    ensure_private_dir(&installation.state_dir)?;
    let provider_paths = paths.provider_paths(&installation);

    let bot_store = SqliteStore::open(&provider_paths.bot_client_db)?;
    let backend = SdkBackend::builder()
        .api_base_url(config.api_base_url.clone())
        .realtime_url(config.realtime_url.clone())
        .identity(ClientIdentity::new(
            "agent-bridge",
            env!("CARGO_PKG_VERSION"),
        ))
        .store(bot_store.clone())
        .build()?;
    let bot = InlineClient::builder().backend(backend).build().spawn();
    let inline_events = bot.take_lossless_events().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::AlreadyExists,
            "bridge lossless event stream was already claimed",
        )
    })?;
    let mut connect_request = ConnectRequest::new(AuthCredential::AccessToken {
        token: AuthToken::try_new(&credentials.bot_token)?,
    })
    .with_account_namespace(format!("bridge-bot-{}", installation.bot_user_id));
    if !installation.initial_cursor_seeded {
        connect_request = connect_request.start_after_current();
    }
    bot.connect(connect_request).await?;
    let connection_lease = ProviderConnectionLease::new(
        shared_provider_readiness.as_ref(),
        &installation.installation_id,
    );
    if !installation.initial_cursor_seeded {
        installation.initial_cursor_seeded = true;
        replace_provider(&mut account, installation.clone())?;
        persist_provider_update(&paths, &installation, &manifest_write).await?;
    }
    let owner_control = if owner_control_managed {
        Some(shared_owner_control.ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotConnected,
                "shared owner authorization must be connected before starting agents",
            )
        })?)
    } else {
        let owner_control_seed_required = !account.owner_control_cursor_seeded;
        let owner_auth = owner_credential(&secrets)?;
        match OwnerControl::connect(
            config,
            &paths,
            account.owner_user_id,
            &owner_auth,
            owner_control_seed_required,
        )
        .await
        {
            Ok(control) => {
                if owner_control_seed_required {
                    account.owner_control_cursor_seeded = true;
                    let _account_mutation_lock = acquire_account_mutation_lock(&paths)?;
                    let mut latest: AccountBridgeConfig = read_required_json(&paths.config)?;
                    latest.owner_control_cursor_seeded = true;
                    write_private_json(&paths.config, &latest)?;
                }
                Some(Arc::new(control))
            }
            Err(error) => {
                if owner_control_error_invalidates_authentication(error.as_ref()) {
                    let _ = clear_bridge_owner_authority(&paths, &owner_auth)?;
                    return Err(io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "bridge owner authorization expired; run Inline agent setup again",
                    )
                    .into());
                }
                return Err(error);
            }
        }
    };

    let dm_chat_id = InlineId::new(installation.dm_chat_id.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "bridge installation does not contain an owner DM",
        )
    })?);
    if let Some(owner_control) = owner_control.as_ref()
        && let Err(error) = owner_control.follow_mode(dm_chat_id.get()).await
    {
        eprintln!(
            "Owner dialog state is unavailable: {}",
            safe_diagnostic(&error.to_string())
        );
    }
    #[cfg(not(feature = "muse"))]
    if installation.provider_id == muse::MUSE_PROVIDER_ID {
        return Err(muse::UNAVAILABLE.into());
    }
    #[cfg(feature = "muse")]
    if installation.provider_id == muse::MUSE_PROVIDER_ID {
        // Like Dots: the relay owns the DM; no coding turns.
        drop(startup_activity);
        return muse::run_muse_relay(muse::MuseLaunch {
            installation: &installation,
            owner_user_id: account.owner_user_id,
            dm_chat_id,
            bot,
            bot_store: bot_store.clone(),
            inline_events,
            connection_lease: &connection_lease,
            readiness: shared_provider_readiness.as_ref(),
            external_shutdown,
            standalone_runtime,
            owner_control: owner_control.clone(),
            // Muse's portrait (or the stock character) becomes the bot photo.
            profile: Some(dots::ProfileSync {
                config: config.clone(),
                owner_auth: owner_credential(&secrets)?,
                bot_user_id: installation.bot_user_id,
                state_dir: installation.state_dir.clone(),
                bundled_avatar_id: installation.managed_avatar_file_unique_id.clone(),
                make_private_once: false,
            }),
        })
        .await;
    }
    #[cfg(not(feature = "grokbot"))]
    if installation.provider_id == grok_bot::GROKBOT_PROVIDER_ID {
        return Err(grok_bot::UNAVAILABLE.into());
    }
    #[cfg(feature = "grokbot")]
    if installation.provider_id == grok_bot::GROKBOT_PROVIDER_ID {
        // Like Muse: relays own the DMs, one per Grok bot; no coding turns.
        drop(startup_activity);
        return Box::pin(grok_bot::run_grokbot_relay(grok_bot::GrokBotLaunch {
            config,
            owner_auth: owner_credential(&secrets)?,
            installation: &installation,
            owner_user_id: account.owner_user_id,
            dm_chat_id,
            bot,
            bot_store: bot_store.clone(),
            inline_events,
            connection_lease: &connection_lease,
            readiness: shared_provider_readiness.as_ref(),
            external_shutdown,
            standalone_runtime,
            owner_control: owner_control.clone(),
        }))
        .await;
    }
    if installation.provider_id == dots::DOTS_PROVIDER_ID {
        // A Dot has no coding turns: the relay owns the DM instead of a
        // driver, sharing this service's bot, owner control, and health.
        drop(startup_activity);
        return dots::run_dots_relay(dots::DotsLaunch {
            installation: &installation,
            owner_user_id: account.owner_user_id,
            dm_chat_id,
            bot,
            bot_store: bot_store.clone(),
            inline_events,
            connection_lease: &connection_lease,
            readiness: shared_provider_readiness.as_ref(),
            external_shutdown,
            standalone_runtime,
            owner_control: owner_control.clone(),
            profile: Some(dots::ProfileSync {
                config: config.clone(),
                owner_auth: owner_credential(&secrets)?,
                bot_user_id: installation.bot_user_id,
                state_dir: installation.state_dir.clone(),
                bundled_avatar_id: installation.managed_avatar_file_unique_id.clone(),
                make_private_once: true,
            }),
        })
        .await;
    }
    let bridge_store = Arc::new(BridgeStore::open(&provider_paths.bridge_db)?);
    let installation_id = InstallationId::new(installation.installation_id.clone())?;
    let provider_id = ProviderId::new(installation.provider_id.clone())?;
    let registered_at = now_seconds();
    bridge_store.put_installation(&InstallationRecord {
        installation_id: installation_id.clone(),
        provider_id: provider_id.clone(),
        display_name: installation.display_name.clone(),
        created_at: registered_at,
        updated_at: registered_at,
    })?;
    let missing = bridge_store.refresh_workspace_availability(&installation_id, registered_at)?;
    if !missing.is_empty() {
        eprintln!(
            "Removed {} unavailable project folder(s) from bridge recents.",
            missing.len()
        );
    }
    let workspace = match bridge_store.bound_chat_workspace(&installation_id, dm_chat_id.get())? {
        Some(workspace) => workspace,
        None => match bridge_store.default_workspace(&installation_id)? {
            Some(workspace) => {
                bridge_store.bind_chat_workspace(
                    &installation_id,
                    dm_chat_id.get(),
                    &workspace.workspace_id,
                    registered_at,
                )?;
                workspace
            }
            None => {
                let workspace_id = workspace_id(&configured_workspace)?;
                match bridge_store.workspace(&installation_id, &workspace_id)? {
                    Some(workspace) => workspace,
                    None => {
                        let workspace = bridge_store.select_workspace(
                            &installation_id,
                            &workspace_id,
                            &configured_workspace,
                            registered_at,
                        )?;
                        bridge_store.bind_chat_workspace(
                            &installation_id,
                            dm_chat_id.get(),
                            &workspace_id,
                            registered_at,
                        )?;
                        workspace
                    }
                }
            }
        },
    };
    let _current_workspace_id = workspace.workspace_id.clone();
    let workspace = workspace.path;

    let installation = match check_provider_route(&paths, &installation, true).await {
        Ok(installation) => installation,
        Err(error) => {
            // A provider that needs setup parks; close what v1 left open,
            // saying why, so nobody waits on a turn that will not run. A
            // transient failure retries, and v2 settles it once it starts.
            if let Some(setup) = error.downcast_ref::<BridgeSetupRequired>() {
                let notice = format!(
                    "This didn't finish before the bridge was updated. {} needs setup before it can answer: {}.",
                    installation.display_name, setup.message
                );
                settle_v1_leftovers(&bot, &bridge_store, &installation.installation_id, &notice)
                    .await;
            }
            return Err(error);
        }
    };
    run_v2_provider(V2Launch {
        installation: &installation,
        legacy_store: bridge_store.clone(),
        owner_user_id: account.owner_user_id,
        dm_chat_id: dm_chat_id.get(),
        workspace,
        machine_label: if account.host_label.trim().is_empty() {
            local_host_label()
        } else {
            account.host_label.clone()
        },
        allowlist: policy.allowed_user_ids().collect(),
        owner_control: owner_control.clone(),
        bot,
        bot_store,
        bot_agent_resolver: BotAgentResolver::new(
            config.realtime_url.clone(),
            credentials.bot_token.clone(),
        ),
        bot_token: credentials.bot_token.clone(),
        api_base_url: config.api_base_url.clone(),
        inline_events,
        readiness: shared_provider_readiness.as_ref(),
        external_shutdown,
        standalone_runtime,
        startup_activity,
    })
    .await
}

/// Every provider runs on the v2 session contract. Returns the installation
/// to run: Amp gets the adapter this CLI pins (see `current_amp_adapter`).
/// OpenCode before v2, or an Amp adapter that cannot be prepared, needs setup
/// again; that parks only their provider. `install` lets a provider start
/// install a missing Amp adapter (a failed install retries); re-probes only
/// look.
async fn check_provider_route(
    paths: &BridgePaths,
    installation: &ProviderInstallationConfig,
    install: bool,
) -> Result<ProviderInstallationConfig, Box<dyn std::error::Error + Send + Sync>> {
    let mut installation = installation.clone();
    match installation.provider_id.as_str() {
        "amp" => {
            let stale = !adapter::targets_current_pinned_adapter("amp", &installation.executable);
            installation.executable = match current_amp_adapter(paths, &installation, install).await
            {
                Ok(executable) => executable,
                // An install that failed (npm, the network) retries with the
                // provider's backoff; setup could not do better meanwhile.
                Err(error) if install && stale => return Err(io::Error::other(error).into()),
                Err(error) => return Err(provider_setup_required(error).into()),
            };
        }
        "opencode" => {
            let executable = installation.executable.clone();
            let version =
                tokio::task::spawn_blocking(move || opencode_startup_version(&executable))
                    .await??;
            inline_agent_driver_acp::require_opencode_v2(&version)
                .map_err(provider_setup_required)?;
            eprintln!(
                "OpenCode {version}: transport={}",
                if opencode_native_for(&version) {
                    "native"
                } else {
                    "acp"
                }
            );
        }
        _ => {}
    }
    Ok(installation)
}

/// The Amp adapter this CLI runs. The configured one when it is the current
/// pin; otherwise the current pin's managed copy, installed here with setup's
/// own verified `npm ci` when `install` allows. A CLI update that bumps the
/// pin then needs no rerun of `inline setup amp`.
async fn current_amp_adapter(
    paths: &BridgePaths,
    installation: &ProviderInstallationConfig,
    install: bool,
) -> Result<PathBuf, String> {
    if adapter::targets_current_pinned_adapter("amp", &installation.executable) {
        adapter::verify_pinned_adapter_executable("amp", &installation.executable)?;
        return Ok(installation.executable.clone());
    }
    let paths = paths.clone();
    let prepared = tokio::task::spawn_blocking(move || {
        let support = inline_agent_driver_acp::provider_support("amp")
            .ok_or_else(|| "Amp has no curated ACP adapter".to_string())?;
        adapter::prepare_pinned_adapter(&paths, support, install)
    })
    .await
    .map_err(|error| error.to_string())?;
    match prepared {
        Ok(Some(adapter)) => Ok(adapter.executable),
        Ok(None) => Err("Amp has no pinned adapter".to_string()),
        Err(error) if install => Err(format!(
            "the Amp adapter this Inline version runs could not be installed yet ({error}); the bridge keeps trying, or rerun `inline setup amp`"
        )),
        Err(_) => Err(
            "the Amp adapter this Inline version runs is not installed yet; the bridge installs it when it starts, or rerun `inline setup amp`".to_string(),
        ),
    }
}

struct V2Launch<'a> {
    installation: &'a ProviderInstallationConfig,
    legacy_store: Arc<BridgeStore>,
    owner_user_id: i64,
    dm_chat_id: i64,
    workspace: PathBuf,
    machine_label: String,
    allowlist: Vec<i64>,
    owner_control: Option<Arc<OwnerControl>>,
    bot: InlineClient,
    bot_store: SqliteStore,
    bot_agent_resolver: BotAgentResolver,
    bot_token: String,
    api_base_url: String,
    inline_events: inline_client::LosslessEventReceiver,
    readiness: Option<&'a ProviderReadiness>,
    external_shutdown: Option<tokio::sync::watch::Receiver<bool>>,
    standalone_runtime: bool,
    startup_activity: update_activity::Lease,
}

/// Serves one provider on the v2 session contract instead of the v1 driver.
async fn run_v2_provider(
    launch: V2Launch<'_>,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use inline_agent_bridge::harness::{ExecutableSource, HarnessDriver};
    let V2Launch {
        installation,
        legacy_store,
        owner_user_id,
        dm_chat_id,
        workspace,
        machine_label,
        allowlist,
        owner_control,
        bot,
        bot_store,
        bot_agent_resolver,
        bot_token,
        api_base_url,
        mut inline_events,
        readiness,
        mut external_shutdown,
        standalone_runtime,
        startup_activity,
    } = launch;
    let agent_name = if installation.display_name.trim().is_empty() {
        installation.provider_id.clone()
    } else {
        installation.display_name.clone()
    };
    let attachments_dir = installation.state_dir.join("attachments");
    // Inline tools, bound to the agent and its works (spec §4.8).
    let tools = v2::tools::Tools::new(v2::tools::ToolsConfig {
        bot: bot.clone(),
        provider: inline_agent_bridge::ProviderId::new(installation.provider_id.as_str())?,
        bot_user_id: installation.bot_user_id,
        owner_user_id,
        agent_name: agent_name.clone(),
        folder: workspace.clone(),
        attachments_dir: attachments_dir.clone(),
    });
    // The version probe runs a process; keep it off the async workers.
    let opencode_native = if installation.provider_id == "opencode" {
        let executable = installation.executable.clone();
        tokio::task::spawn_blocking(move || opencode_native_route(&executable))
            .await
            .unwrap_or(false)
    } else {
        false
    };
    let mut owned_acp = None;
    let mut owned_opencode: Option<Arc<inline_agent_driver_opencode::OpenCodeHarness>> = None;
    let mut acp_route = false;
    let mut amp_cli = None;
    let (harness, vocabulary, executable): (Arc<dyn HarnessDriver>, _, PathBuf) = match installation
        .provider_id
        .as_str()
    {
        "codex" => {
            let ProviderLaunch::Codex(launch) =
                ProviderLaunch::from_installation(installation).map_err(provider_setup_required)?
            else {
                return Err(io::Error::other("codex launch was not a Codex launch").into());
            };
            let executable = launch.executable.clone();
            let harness = inline_agent_driver_codex::harness::CodexHarness::new(
                inline_agent_driver_codex::harness::CodexHarnessConfig {
                    launch,
                    source: ExecutableSource::Path,
                    pinned_sha256: None,
                    bridge_version: env!("CARGO_PKG_VERSION").to_owned(),
                    cache_root: installation.state_dir.join("v2"),
                },
            );
            harness.configure_host_tools(tools.configuration());
            (Arc::new(harness), v2::render::Vocabulary::Codex, executable)
        }
        "claude" => {
            let executable = provider::native_claude_executable(Some(&installation.executable))
                .map_err(io::Error::other)?;
            let mut config = inline_agent_driver_claude::harness::ClaudeHarnessConfig::new(
                executable.clone(),
                env!("CARGO_PKG_VERSION"),
            );
            config.host_tools = Some(tools.configuration());
            config.stdio_mcp_servers = computer_use_servers();
            // Claude's desktop app gives every session Claude in Chrome.
            config.chrome = true;
            let harness = inline_agent_driver_claude::harness::ClaudeHarness::new(config);
            (
                Arc::new(harness),
                v2::render::Vocabulary::Claude,
                executable,
            )
        }
        "opencode" if opencode_native => {
            let ProviderLaunch::Acp(descriptor) =
                ProviderLaunch::from_installation(installation).map_err(provider_setup_required)?
            else {
                return Err(io::Error::other("provider launch was not ACP").into());
            };
            let executable = descriptor.program.clone();
            let mut config = inline_agent_driver_opencode::OpenCodeHarnessConfig::new(
                executable.clone(),
                env!("CARGO_PKG_VERSION"),
            );
            config.host_tools = Some(tools.configuration());
            config.stdio_mcp_servers = computer_use_servers();
            // A service Inline starts never inherits Inline's secrets.
            config.scrub_env = std::env::vars_os()
                .map(|(name, _)| name)
                .filter(|name| {
                    inline_agent_driver_acp::should_scrub_acp_environment_name(name, "opencode")
                })
                .collect();
            let harness = Arc::new(inline_agent_driver_opencode::OpenCodeHarness::new(config));
            owned_opencode = Some(harness.clone());
            (harness, v2::render::Vocabulary::OpenCode, executable)
        }
        "pi" => {
            let executable = installation.executable.clone();
            let probe = executable.clone();
            let version = tokio::task::spawn_blocking(move || provider::pi_version(&probe))
                .await?
                .map_err(provider_setup_required)?;
            let mut config = inline_agent_driver_pi::PiHarnessConfig::new(
                executable.clone(),
                env!("CARGO_PKG_VERSION"),
            );
            config.version = Some(version);
            config.host_tools = Some(tools.configuration());
            config.stdio_mcp_servers = computer_use_servers();
            config.scratch_root = Some(installation.state_dir.join("pi"));
            // Pi and the commands it runs never inherit Inline's secrets.
            config.scrub_env = std::env::vars_os()
                .map(|(name, _)| name)
                .filter(|name| {
                    inline_agent_driver_acp::should_scrub_acp_environment_name(name, "pi")
                })
                .collect();
            (
                Arc::new(inline_agent_driver_pi::PiHarness::new(config)),
                v2::render::Vocabulary::Pi,
                executable,
            )
        }
        "opencode" | "amp" | "antigravity" | "grok" => {
            acp_route = true;
            let ProviderLaunch::Acp(descriptor) =
                ProviderLaunch::from_installation(installation).map_err(provider_setup_required)?
            else {
                return Err(io::Error::other("provider launch was not ACP").into());
            };
            let executable = descriptor.program.clone();
            amp_cli = descriptor.provider_runtime.clone();
            let harness = Arc::new(
                inline_agent_driver_acp::IsolatedAcpHarness::connect(
                    descriptor,
                    env!("CARGO_PKG_VERSION"),
                    Some(tools.configuration()),
                )
                .await?
                .with_stdio_mcp_servers(computer_use_servers()),
            );
            owned_acp = Some(harness.clone());
            (
                harness,
                match installation.provider_id.as_str() {
                    "amp" => v2::render::Vocabulary::Amp,
                    "antigravity" => v2::render::Vocabulary::Antigravity,
                    "grok" => v2::render::Vocabulary::Grok,
                    _ => v2::render::Vocabulary::OpenCode,
                },
                executable,
            )
        }
        other => {
            return Err(io::Error::other(format!(
                "bridge v2 does not support the {other} provider yet"
            ))
            .into());
        }
    };
    settle_v1_leftovers(
        &bot,
        &legacy_store,
        &installation.installation_id,
        V1_LEFTOVER_MESSAGE,
    )
    .await;
    let skill_publisher = v2::skills::SkillPublisher {
        catalog: v2::skills::SkillCatalog {
            vocabulary,
            harness: harness.clone(),
            amp_cli,
        },
        folder: workspace.clone(),
        provider_id: installation.provider_id.clone(),
        api_base_url,
        bot_token,
    };
    let agent_name_for_health = agent_name.clone();
    let runtime = v2::runtime::Runtime::new(
        v2::runtime::V2Config {
            vocabulary,
            acp: acp_route,
            agent_name,
            installation_id: installation.installation_id.clone(),
            owner_user_id,
            bot_user_id: installation.bot_user_id,
            bot_username: installation.bot_username.clone(),
            dm_chat_id,
            folder: workspace,
            machine_label,
            executable_path: Some(executable.display().to_string()),
            accept_messages_after: installation.accept_messages_after,
            allowlist,
            ledger_path: installation.state_dir.join("v2-ledger.sqlite"),
            attachments_dir,
        },
        bot.clone(),
        Arc::new(v2::runtime::OwnerConnection(owner_control.ok_or_else(
            || {
                io::Error::new(
                    io::ErrorKind::NotConnected,
                    "bridge v2 needs the owner connection to record its work",
                )
            },
        )?)),
        harness,
        Some(tools),
    )?
    .with_folders(v2::folders::FolderSource {
        store: legacy_store.clone(),
        installation_id: InstallationId::new(installation.installation_id.clone())?,
    })
    .with_legacy_store(legacy_store)
    .with_startup_activity(startup_activity)
    .with_skills(skill_publisher)
    .with_agent_profiles(bot_agent_resolver, bot_store);
    let runtime = match readiness {
        Some(readiness) => {
            readiness.mark_ready(&installation.installation_id);
            let readiness = readiness.clone();
            let installation_id = installation.installation_id.clone();
            let agent_name = agent_name_for_health.clone();
            // `inline bridge status` follows the harness: a Claude sign-in
            // that expired after startup shows as needing setup, not ready.
            // Other setup states already stop startup or show in the apps.
            runtime.with_health_observer(move |health| {
                if v2::runtime::needs_sign_in(health) {
                    let text = v2::runtime::setup_text(health, &agent_name).unwrap_or_default();
                    readiness.mark_needs_setup(&installation_id, &text);
                } else {
                    readiness.mark_ready(&installation_id);
                }
            })
        }
        None => runtime,
    };
    eprintln!(
        "{} bridge v2 ready for @{}.",
        installation.provider_id, installation.bot_username
    );
    let shutdown = async move {
        tokio::select! {
            _ = wait_for_standalone_termination(standalone_runtime) => {}
            _ = wait_for_control_shutdown(&mut external_shutdown) => {}
        }
    };
    let result = runtime.run(&mut inline_events, shutdown).await;
    if let Some(harness) = owned_acp {
        harness.shutdown().await?;
    }
    if let Some(harness) = owned_opencode {
        // Sessions stay in OpenCode's shared service for other clients.
        harness.shutdown().await;
    }
    result?;
    Ok(())
}

/// OpenCode v2 runs natively against its shared service from
/// [`inline_agent_driver_opencode::CORE_FLOOR`] on. Older v2 releases, and
/// `INLINE_OPENCODE_DRIVER=acp`, keep the ACP route.
fn opencode_native_route(executable: &std::path::Path) -> bool {
    opencode_startup_version(executable)
        .ok()
        .is_some_and(|version| opencode_native_for(&version))
}

/// Whether this OpenCode version takes the native route in this environment.
fn opencode_native_for(version: &str) -> bool {
    if std::env::var("INLINE_OPENCODE_DRIVER").is_ok_and(|value| value.eq_ignore_ascii_case("acp"))
    {
        return false;
    }
    inline_agent_driver_opencode::version::parse(version)
        .is_some_and(|version| inline_agent_driver_opencode::native_supported(&version))
}

/// Inline's computer use, for agents without their own: this executable's
/// `computer-use mcp` (Codex brings its own computer use).
fn computer_use_servers() -> Vec<inline_agent_bridge::StdioMcpServer> {
    if !inline_computer_use::is_supported() {
        return Vec::new();
    }
    let Ok(command) = std::env::current_exe() else {
        return Vec::new();
    };
    vec![inline_agent_bridge::StdioMcpServer {
        name: inline_computer_use::SERVER_NAME.to_owned(),
        command,
        args: vec!["computer-use".to_owned(), "mcp".to_owned()],
        tools: computer_use_tools(),
    }]
}

fn computer_use_tools() -> Vec<inline_agent_bridge::StdioMcpTool> {
    inline_computer_use::tools::TOOLS
        .iter()
        .map(|tool| inline_agent_bridge::StdioMcpTool::new(tool.name, tool.read_only))
        .collect()
}

/// v2 never runs what v1 accepted, so v1's open work is closed the way a v1
/// restart would: queued and interrupted turns get a "send it again" answer,
/// open approval and question cards expire, and staged answers go out. Once
/// done, later starts find nothing left. A failure here never stops v2.
async fn settle_v1_leftovers(
    bot: &InlineClient,
    store: &BridgeStore,
    installation_id: &str,
    notice: &str,
) {
    let result: Result<(), Box<dyn std::error::Error + Send + Sync>> = async {
        let installation_id = InstallationId::new(installation_id.to_owned())?;
        store.expire_session_pickers_for_installation(&installation_id, now_seconds())?;
        store.stage_unfinished_inbound_for_installation(
            &installation_id,
            V1_LEFTOVER_FAILURE,
            notice,
        )?;
        recover_provider_inbox(bot, store, &installation_id, notice).await
    }
    .await;
    if let Err(error) = result {
        eprintln!(
            "Could not close work left from before bridge v2: {}",
            safe_diagnostic(&error.to_string())
        );
    }
}

/// What `inline bots access` adds for each of `bot_user_ids` that is a relayed
/// bot of this machine's bridge.
pub(crate) fn owner_only_notes(config: &Config, bot_user_ids: &[i64]) -> Vec<String> {
    let installed = load_installed_account(config).ok().flatten();
    let providers = installed.map_or_else(Vec::new, |loaded| loaded.account.providers);
    providers
        .iter()
        .filter_map(|provider| {
            let (name, extra) = match provider.provider_id.as_str() {
                dots::DOTS_PROVIDER_ID => ("your ChatGPT Dot", Vec::new()),
                muse::MUSE_PROVIDER_ID => ("Muse", Vec::new()),
                grok_bot::GROKBOT_PROVIDER_ID => (
                    "Grok Bot",
                    grok_bot::extra_bot_user_ids(&provider.state_dir),
                ),
                _ => return None,
            };
            let mut bots = extra.iter().chain([&provider.bot_user_id]);
            bots.any(|bot| bot_user_ids.contains(bot))
                .then(|| dots::owner_only_note(name))
        })
        .collect()
}

/// What setup adds for a relayed bot that was just connected.
pub(crate) fn owner_only_setup_note(provider_id: &str) -> Option<String> {
    is_relay_bot(provider_id).then(|| dots::owner_only_note("it"))
}

fn is_relay_bot(provider_id: &str) -> bool {
    provider_id == dots::DOTS_PROVIDER_ID
        || provider_id == muse::MUSE_PROVIDER_ID
        || provider_id == grok_bot::GROKBOT_PROVIDER_ID
}

mod setup;
use setup::*;
mod runtime;
use runtime::*;
mod helpers;
use helpers::*;
mod backoff;
use backoff::*;
mod session_probe;
use session_probe::*;

#[cfg(test)]
#[path = "bridge/tests.rs"]
mod tests;

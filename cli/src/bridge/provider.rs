//! Provider-neutral launch, driver, and process-status boundary.

use std::io::Read;
use std::process::Stdio;
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

#[cfg(unix)]
use std::os::unix::process::CommandExt;

use super::ProviderInstallationConfig;
use super::{
    AccountBridgeConfig, BridgePaths, adapter::prepare_pinned_adapter, read_optional_json,
};
use inline_agent_bridge::{
    AgentDriver, ApprovalDecision, DirectionId, DriverCapabilities, DriverFuture, DriverResult,
    DriverSettingsCatalog, ProcessHostConfig, ProviderSessionId, QuestionAnswer, ResumeSessionSpec,
    SessionInputCorrelation, SessionSpec, StartedTurn, TurnId, TurnInput, TurnOptions,
};
use inline_agent_driver_acp::{
    AcpDistribution, AcpDriver, AcpLaunchDescriptor, AcpProcessStatus, AcpProviderSupport,
    VersionDiscovery, provider_support, provider_support_catalog,
    should_scrub_acp_environment_name, spawn_acp_driver,
};
#[cfg(test)]
use inline_agent_driver_codex::CodexVersionPolicy;
use inline_agent_driver_codex::{
    CodexAppServerDriver, CodexAppServerTransport, CodexDriverWriter, CodexLaunchConfig,
    CodexProcessStatus, CodexRuntimeDiscoveryConfig, RedactedStderrTail,
    discover_codex_turn_runtime, discover_codex_turn_runtime_in_paths, is_compatible_codex_version,
    parse_codex_version, should_scrub_codex_environment_name, spawn_codex_driver,
};
use sha2::{Digest, Sha256};

const PROVIDER_PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const PROVIDER_PROBE_OUTPUT_BYTES: usize = 64 * 1024;
const PROVIDER_PROBE_DRAIN_TIMEOUT: Duration = Duration::from_secs(1);
const GROK_WHOAMI_TIMEOUT: Duration = Duration::from_secs(10);
const AMP_ADAPTER_INCOMPATIBLE_MESSAGE: &str = "the pinned Amp ACP adapter is incompatible with the installed Amp CLI; update Amp or Inline, then rerun setup";

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct ProviderProbe {
    pub(super) provider_id: &'static str,
    pub(super) display_name: &'static str,
    pub(super) executable: std::path::PathBuf,
    pub(super) provider_runtime: Option<std::path::PathBuf>,
    pub(super) version: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ProbeCommandOutput {
    stdout: String,
    value: String,
    success: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BridgeProviderSetupDescriptor {
    pub(crate) provider_id: &'static str,
    pub(crate) display_name: &'static str,
    pub(crate) runtime_executable: &'static str,
}

pub(crate) fn bridge_provider_setup_descriptors() -> Vec<BridgeProviderSetupDescriptor> {
    let mut descriptors = vec![BridgeProviderSetupDescriptor {
        provider_id: "codex",
        display_name: "Codex",
        runtime_executable: "codex",
    }];
    descriptors.extend(provider_support_catalog().iter().map(|support| {
        BridgeProviderSetupDescriptor {
            provider_id: support.provider_id,
            display_name: support.display_name,
            runtime_executable: support.login_program,
        }
    }));
    // Pi has no ACP route; its native driver is listed after them.
    descriptors.push(BridgeProviderSetupDescriptor {
        provider_id: "pi",
        display_name: "Pi",
        runtime_executable: "pi",
    });
    descriptors
}

#[derive(Clone, Copy, Debug)]
pub(super) struct ProviderProfileAsset {
    pub(super) provider_id: &'static str,
    pub(super) file_name: &'static str,
    pub(super) mime_type: &'static str,
    pub(super) bytes: &'static [u8],
}

pub(super) fn provider_profile_asset(provider_id: &str) -> Option<ProviderProfileAsset> {
    let (file_name, bytes): (&str, &[u8]) = match provider_id {
        "codex" => (
            "inline-codex-avatar.png",
            include_bytes!("../../assets/provider-avatars/codex.png"),
        ),
        "claude" => (
            "inline-claude-avatar.png",
            include_bytes!("../../assets/provider-avatars/claude.png"),
        ),
        "opencode" => (
            "inline-opencode-avatar.png",
            include_bytes!("../../assets/provider-avatars/opencode.png"),
        ),
        "amp" => (
            "inline-amp-avatar.png",
            include_bytes!("../../assets/provider-avatars/amp.png"),
        ),
        "antigravity" => (
            "inline-antigravity-avatar.png",
            include_bytes!("../../assets/provider-avatars/antigravity.png"),
        ),
        "pi" => (
            "inline-pi-avatar.png",
            include_bytes!("../../assets/provider-avatars/pi.png"),
        ),
        "grok" => (
            "inline-grok-avatar.png",
            include_bytes!("../../assets/provider-avatars/grok.png"),
        ),
        "dots" => (
            "inline-dots-avatar.png",
            include_bytes!("../../assets/provider-avatars/dots.png"),
        ),
        "muse" => (
            "inline-muse-avatar.png",
            include_bytes!("../../assets/provider-avatars/muse.png"),
        ),
        "grokbot" => (
            "inline-grokbot-avatar.png",
            include_bytes!("../../assets/provider-avatars/grokbot.png"),
        ),
        _ => return None,
    };
    Some(ProviderProfileAsset {
        provider_id: match provider_id {
            "codex" => "codex",
            "claude" => "claude",
            "opencode" => "opencode",
            "amp" => "amp",
            "antigravity" => "antigravity",
            "pi" => "pi",
            "grok" => "grok",
            "dots" => "dots",
            "muse" => "muse",
            "grokbot" => "grokbot",
            _ => unreachable!(),
        },
        file_name,
        mime_type: "image/png",
        bytes,
    })
}

pub(super) fn validate_provider_profile_asset(asset: ProviderProfileAsset) -> Result<(), String> {
    const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
    if asset.bytes.len() < 24 || asset.bytes.len() > 512 * 1024 {
        return Err(format!(
            "{} avatar has an invalid byte size",
            asset.provider_id
        ));
    }
    if &asset.bytes[..8] != PNG_SIGNATURE || &asset.bytes[12..16] != b"IHDR" {
        return Err(format!("{} avatar is not a valid PNG", asset.provider_id));
    }
    let width = u32::from_be_bytes(asset.bytes[16..20].try_into().expect("PNG width"));
    let height = u32::from_be_bytes(asset.bytes[20..24].try_into().expect("PNG height"));
    if width != 512 || height != 512 {
        return Err(format!(
            "{} avatar must be a 512 x 512 PNG",
            asset.provider_id
        ));
    }
    Ok(())
}

pub(super) fn provider_profile_asset_digest(asset: ProviderProfileAsset) -> String {
    let digest = Sha256::digest(asset.bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(super) fn provider_display_name(provider_id: &str) -> Option<&'static str> {
    match provider_id {
        "codex" => Some("Codex"),
        "pi" => Some("Pi"),
        super::dots::DOTS_PROVIDER_ID => Some(super::dots::DOTS_DISPLAY_NAME),
        super::muse::MUSE_PROVIDER_ID => Some(super::muse::MUSE_DISPLAY_NAME),
        super::grok_bot::GROKBOT_PROVIDER_ID => Some(super::grok_bot::GROKBOT_DISPLAY_NAME),
        provider_id => provider_support(provider_id).map(|support| support.display_name),
    }
}

/// Validates the local prerequisites that Claude setup will need without
/// installing an adapter or changing the bridge account.
pub(super) fn preflight_claude_setup(allow_install: bool) -> Result<(), String> {
    if super::v2_enabled_for("claude") {
        return probe_native_claude(None).map(|_| ());
    }
    let support = verified_acp_support("claude")?;
    let AcpDistribution::NpmAdapter(adapter) = support.distribution else {
        return Err("Claude has no verified npm adapter installation plan".to_string());
    };
    if !adapter.is_verified_install_pin() {
        return Err("Claude's curated ACP adapter is missing an integrity pin".to_string());
    }
    if allow_install {
        super::resolve_executable(std::path::Path::new("npm"))
            .map_err(|_| "npm is required to install the curated Claude ACP adapter".to_string())?;
    }
    probe_claude_host_requirements(support)
}

/// Verifies the exact executable setup will persist, its version surface, and
/// the provider-owned login state without reading provider credential files.
pub(super) fn probe_provider(provider_id: &str) -> Result<ProviderProbe, String> {
    if provider_id == "opencode" {
        let installations = crate::agents::opencode::installations();
        let selected = crate::agents::opencode::select_for_setup(&installations)?;
        // Discovery and setup agree on the exact executable, including older
        // opencode2 installs and GUI/service environments with a reduced PATH.
        return probe_opencode_setup_candidate(&selected.executable, selected.version.as_deref());
    }
    let (display_name, executable, aliases) = if provider_id == "codex" {
        ("Codex", "codex", &[][..])
    } else if provider_id == "pi" {
        ("Pi", "pi", &[][..])
    } else {
        let support = verified_acp_support(provider_id)?;
        (
            support.display_name,
            support.executable,
            support.executable_aliases,
        )
    };
    let candidates = super::find_named_executables(executable, aliases);
    if candidates.is_empty() {
        let names = std::iter::once(executable)
            .chain(aliases.iter().copied())
            .collect::<Vec<_>>()
            .join(" or ");
        return Err(format!(
            "could not find {display_name} ({names}) on PATH; install and authenticate {display_name}, then rerun setup"
        ));
    }
    let mut last_error = None;
    for candidate in candidates {
        match probe_configured_provider(provider_id, &candidate) {
            Ok(probe) => return Ok(probe),
            Err(error) => last_error = Some(error),
        }
    }
    Err(last_error.unwrap_or_else(|| {
        format!("no working authenticated {display_name} installation was found on PATH")
    }))
}

fn probe_opencode_setup_candidate(
    executable: &std::path::Path,
    inventory_version: Option<&str>,
) -> Result<ProviderProbe, String> {
    // A short inventory timeout does not establish an incompatible version.
    // Recheck the same selected executable with the full provider budget before
    // applying setup's strict v2 gate or attempting authentication.
    let version = match inventory_version {
        Some(version) => version.to_owned(),
        None => opencode_startup_version(executable).map_err(|error| error.to_string())?,
    };
    inline_agent_driver_acp::require_opencode_v2(&version)?;
    let probe = probe_configured_provider("opencode", executable)?;
    inline_agent_driver_acp::require_opencode_v2(&probe.version)?;
    Ok(probe)
}

pub(super) async fn prepare_setup_provider(
    paths: &BridgePaths,
    provider_id: &str,
    json: bool,
    allow_install: bool,
) -> Result<ProviderProbe, String> {
    if provider_id == "codex" {
        let runtime = discover_codex_turn_runtime_in_paths(
            &CodexRuntimeDiscoveryConfig {
                configured_executable: configured_provider_executable(paths, provider_id)?,
                ..CodexRuntimeDiscoveryConfig::default()
            },
            crate::agents::harness_search_directories(),
        )
        .await
        .map_err(|error| {
            format!("{error}; install or update Codex/ChatGPT or Inline, sign in there, then retry")
        })?;
        debug_assert!(runtime.capabilities().existing_turn_driver);
        return probe_configured_provider_async(provider_id, runtime.executable()).await;
    }
    if provider_id == super::grok_bot::GROKBOT_PROVIDER_ID {
        // Grok Bot needs no local runtime once signed in; Grok itself is
        // checked live by the relays and shown in `/status`.
        return Ok(ProviderProbe {
            provider_id: super::grok_bot::GROKBOT_PROVIDER_ID,
            display_name: super::grok_bot::GROKBOT_DISPLAY_NAME,
            executable: super::grok_bot::runtime_executable()?,
            provider_runtime: None,
            version: "web".to_string(),
        });
    }
    if provider_id == super::muse::MUSE_PROVIDER_ID {
        // The Muse bridge drives the owner's own Chrome profile; Muse itself
        // is checked live by the relay and shown in `/status`.
        let executable = super::muse::runtime_executable()?;
        return Ok(ProviderProbe {
            provider_id: super::muse::MUSE_PROVIDER_ID,
            display_name: super::muse::MUSE_DISPLAY_NAME,
            executable,
            provider_runtime: None,
            version: "web".to_string(),
        });
    }
    if provider_id == super::dots::DOTS_PROVIDER_ID {
        // The Dots bridge reuses the ChatGPT login held by the Codex
        // app-server; it needs any Codex that answers `getAuthStatus`.
        let runtime = discover_codex_turn_runtime_in_paths(
            &CodexRuntimeDiscoveryConfig {
                configured_executable: configured_provider_executable(paths, provider_id)?,
                ..CodexRuntimeDiscoveryConfig::default()
            },
            crate::agents::harness_search_directories(),
        )
        .await
        .map_err(|error| {
            format!("{error}; install Codex or the ChatGPT app, run `codex login`, then retry")
        })?;
        return Ok(ProviderProbe {
            provider_id: super::dots::DOTS_PROVIDER_ID,
            display_name: super::dots::DOTS_DISPLAY_NAME,
            executable: runtime.executable().to_path_buf(),
            provider_runtime: None,
            version: runtime.version().to_string(),
        });
    }
    if provider_id == "claude" && super::v2_enabled_for(provider_id) {
        return probe_native_claude(None);
    }
    let Some(support) = provider_support(provider_id) else {
        return probe_provider(provider_id);
    };
    let Some(adapter) = prepare_pinned_adapter(paths, support, allow_install)? else {
        return probe_provider(provider_id);
    };
    if adapter.installed_now && !json {
        println!(
            "Installed verified {} ACP adapter {}.",
            support.display_name, adapter.version
        );
    }
    probe_configured_provider(provider_id, &adapter.executable)
}

fn configured_provider_executable(
    paths: &BridgePaths,
    provider_id: &str,
) -> Result<Option<std::path::PathBuf>, String> {
    let account = read_optional_json::<AccountBridgeConfig>(&paths.config)
        .map_err(|error| format!("could not read the existing bridge configuration: {error}"))?;
    Ok(account.and_then(|account| {
        account
            .providers
            .into_iter()
            .find(|provider| provider.provider_id == provider_id)
            .map(|provider| provider.executable)
            .filter(|executable| !executable.as_os_str().is_empty())
    }))
}

pub(super) fn probe_configured_provider(
    provider_id: &str,
    executable: &std::path::Path,
) -> Result<ProviderProbe, String> {
    probe_configured_provider_with_runtime(provider_id, executable, None)
}

fn probe_configured_provider_with_runtime(
    provider_id: &str,
    executable: &std::path::Path,
    configured_runtime: Option<&std::path::Path>,
) -> Result<ProviderProbe, String> {
    if provider_id == "claude" && super::v2_enabled_for(provider_id) {
        return probe_native_claude(Some(executable));
    }
    if provider_id == "pi" {
        return probe_pi(executable);
    }
    if provider_id == "codex" {
        let version = probe_command(provider_id, executable, &["--version"], "Codex version")?;
        if !version.starts_with("codex-cli ") {
            return Err(format!(
                "the executable at {} did not identify itself as Codex",
                executable.display()
            ));
        }
        let parsed_version = parse_codex_version(&version)
            .map_err(|error| format!("Codex version is invalid: {error}"))?;
        if !is_compatible_codex_version(&parsed_version) {
            return Err(format!(
                "Codex {parsed_version} is too old for this Inline bridge; update Codex/ChatGPT, then retry"
            ));
        }
        let auth = probe_command(
            provider_id,
            executable,
            &["login", "status"],
            "Codex authentication",
        )?;
        if !auth.to_ascii_lowercase().contains("logged in") {
            return Err("Codex is not authenticated; run `codex login` and retry".to_string());
        }
        return Ok(ProviderProbe {
            provider_id: "codex",
            display_name: "Codex",
            executable: executable.to_path_buf(),
            provider_runtime: None,
            version,
        });
    }

    let support = verified_acp_support(provider_id)?;
    let version = match support.version_discovery {
        VersionDiscovery::Command(arguments) => probe_command(
            provider_id,
            executable,
            arguments,
            &format!("{} version", support.display_name),
        )?,
        VersionDiscovery::InitializeAgentInfo => match support.distribution {
            AcpDistribution::NpmAdapter(adapter) if adapter.is_verified_install_pin() => {
                if !super::is_executable_file(executable) {
                    return Err(format!(
                        "the configured {} adapter is unavailable; rerun setup",
                        support.display_name
                    ));
                }
                match super::adapter::verify_pinned_adapter_executable(provider_id, executable) {
                    Ok(_) => adapter.registry_version.to_string(),
                    Err(error)
                        if super::adapter::targets_current_pinned_adapter(
                            provider_id,
                            executable,
                        ) =>
                    {
                        return Err(format!(
                            "the configured {} adapter failed current-pin verification: {error}; rerun setup",
                            support.display_name
                        ));
                    }
                    Err(_) => "configured legacy adapter".to_string(),
                }
            }
            AcpDistribution::EmbeddedAdapter(adapter) => adapter.version.to_string(),
            _ => {
                return Err(format!(
                    "{} has no verified version source",
                    support.display_name
                ));
            }
        },
    };
    if provider_id == "opencode" {
        // This probe also serves existing accounts and doctor. New setup is
        // gated separately in probe_provider before reaching authentication.
        inline_agent_driver_acp::require_supported_opencode_version(&version)?;
    }
    if provider_id == "antigravity" {
        // `agy acp` and `session/resume` arrived together in 1.5.0.
        inline_agent_driver_acp::require_antigravity_acp(&version)?;
    }
    if provider_id == "grok" {
        inline_agent_driver_acp::require_grok_acp(&version)?;
        // `grok whoami` exits 0 when signed out; an API key needs no sign-in.
        // Only an explicit "Not logged in" fails: the service repeats this
        // probe at start, and an offline `whoami` must not block it.
        if std::env::var_os("XAI_API_KEY").is_none_or(|key| key.is_empty())
            && let Ok(whoami) = probe_command_output_with_timeout(
                provider_id,
                executable,
                &["whoami"],
                "Grok Build authentication",
                GROK_WHOAMI_TIMEOUT,
            )
            && inline_agent_driver_acp::grok_signed_out(&strip_ansi(&whoami.value))
        {
            return Err(
                "Grok Build is signed out on this computer; run `grok login`, then rerun `inline setup grok`"
                    .to_string(),
            );
        }
    }
    let mut provider_runtime = None;
    if provider_id == "opencode" {
        let auth = probe_command(
            provider_id,
            executable,
            &["auth", "list"],
            "OpenCode authentication",
        )?;
        let normalized = strip_ansi(&auth).to_ascii_lowercase();
        if normalized.contains("0 credentials") && !normalized.contains("environment variable") {
            let models = probe_command(
                provider_id,
                executable,
                &["models"],
                "OpenCode model availability",
            )?;
            if !has_opencode_model(&models) {
                return Err(
                "OpenCode has no configured credentials or available anonymous models; run `opencode auth login` and retry"
                    .to_string(),
                );
            }
        }
    } else if let Some(auth_probe) = support.auth_probe {
        if provider_id == "claude" {
            probe_claude_host_requirements(support)?;
        } else {
            let auth_executable = super::resolve_executable(std::path::Path::new(
                auth_probe.program,
            ))
            .map_err(|_| {
                format!(
                    "{} requires the {} CLI; install it and run its login flow first",
                    support.display_name, auth_probe.program
                )
            })?;
            let auth_label = format!("{} authentication", support.display_name);
            probe_command(
                provider_id,
                &auth_executable,
                auth_probe.arguments,
                &auth_label,
            )?;
        }
    } else if provider_id == "amp" {
        let amp = if let Some(runtime) = configured_runtime {
            if !super::is_executable_file(runtime) {
                return Err(format!(
                    "the configured Amp CLI at {} is unavailable; rerun setup",
                    runtime.display()
                ));
            }
            runtime.to_path_buf()
        } else {
            super::resolve_executable(std::path::Path::new("amp")).map_err(|_| {
                "Amp requires the installed `amp` CLI on PATH; install and authenticate Amp, then rerun setup"
                    .to_string()
            })?
        };
        let _ = probe_command(provider_id, &amp, &["--version"], "Amp CLI version")?;
        // Root help grows with Amp's command catalog and can be truncated by
        // the bounded probe before it reaches the execute-mode flags. The
        // continuation command has the same global flags the adapter uses and
        // keeps the relevant contract in a small, stable help surface.
        let help = probe_command(
            provider_id,
            &amp,
            &["threads", "continue", "--help"],
            "Amp CLI compatibility",
        )?;
        validate_amp_adapter_cli_contract(&help)?;
        probe_command_allow_empty(
            provider_id,
            &amp,
            &[
                "threads",
                "search",
                "__inline_bridge_auth_probe_no_match__",
                "--limit",
                "1",
            ],
            "Amp authentication and compatibility",
        )?;
        provider_runtime = Some(amp);
    }
    Ok(ProviderProbe {
        provider_id: support.provider_id,
        display_name: support.display_name,
        executable: executable.to_path_buf(),
        provider_runtime,
        version,
    })
}

/// Pi's version, checked against the oldest release the driver supports.
pub(super) fn pi_version(executable: &std::path::Path) -> Result<String, String> {
    let version = probe_command("pi", executable, &["--version"], "Pi version")?;
    let parsed = inline_agent_driver_pi::version::parse(&version).ok_or_else(|| {
        format!(
            "the executable at {} did not report a Pi version",
            executable.display()
        )
    })?;
    if !inline_agent_driver_pi::version::supported(&parsed) {
        return Err(format!(
            "Pi {parsed} is too old for this Inline bridge; update Pi to {} or later (`npm install -g @earendil-works/pi-coding-agent`), then retry",
            inline_agent_driver_pi::CORE_FLOOR
        ));
    }
    Ok(parsed.to_string())
}

/// Pi has no login status command: it can work once it lists a model.
fn probe_pi(executable: &std::path::Path) -> Result<ProviderProbe, String> {
    let version = pi_version(executable)?;
    let models = probe_command_allow_empty("pi", executable, &["--list-models"], "Pi models")?;
    if models.trim().is_empty() || models.contains("No models available") {
        return Err(
            "Pi has no models it can use; run `pi`, sign in with /login (or set a provider API key), then rerun setup"
                .to_string(),
        );
    }
    Ok(ProviderProbe {
        provider_id: "pi",
        display_name: "Pi",
        executable: executable.to_path_buf(),
        provider_runtime: None,
        version,
    })
}

/// The user's own `claude`, which bridge v2 runs directly: the newest of every
/// install found. The path saved at setup, the service's PATH (Homebrew and
/// `/usr/local/bin` first) and the native installer's `~/.local/bin` can name
/// different installs, and `claude update` refreshes only one of them, so
/// trusting the first would keep the bridge on a CLI without the latest
/// models. An installation from before v2 still names its ACP adapter, so that
/// path is ignored here.
pub(super) fn native_claude_executable(
    configured: Option<&std::path::Path>,
) -> Result<std::path::PathBuf, String> {
    newest_claude(native_claude_candidates(configured), |path| {
        probe_command("claude", path, &["--version"], "Claude version")
            .ok()
            .and_then(|version| inline_agent_driver_claude::ClaudeVersion::parse(&version))
    })
    .ok_or_else(|| {
        "could not find the `claude` CLI; install Claude Code and sign in, then retry".to_string()
    })
}

/// Every distinct `claude` on this machine, the saved one first. Paths are
/// kept as found (the native install's symlink survives updates; its target
/// does not), and deduplicated by where they lead.
fn native_claude_candidates(configured: Option<&std::path::Path>) -> Vec<std::path::PathBuf> {
    let mut seen = std::collections::HashSet::new();
    configured
        .filter(|path| is_native_claude_path(path))
        .map(std::path::Path::to_path_buf)
        .into_iter()
        .chain(super::resolve_executable(std::path::Path::new("claude")).ok())
        .chain(
            crate::agents::harness_search_directories()
                .into_iter()
                .map(|directory| directory.join("claude")),
        )
        .filter(|candidate| super::is_executable_file(candidate))
        .filter(|candidate| {
            seen.insert(std::fs::canonicalize(candidate).unwrap_or_else(|_| candidate.clone()))
        })
        .collect()
}

/// The candidate with the highest version; the earlier one wins a tie, and
/// the first stands in when no version can be read.
fn newest_claude(
    candidates: Vec<std::path::PathBuf>,
    version: impl Fn(&std::path::Path) -> Option<inline_agent_driver_claude::ClaudeVersion>,
) -> Option<std::path::PathBuf> {
    let mut newest: Option<(
        Option<inline_agent_driver_claude::ClaudeVersion>,
        std::path::PathBuf,
    )> = None;
    for candidate in candidates {
        let found = version(&candidate);
        if newest.as_ref().is_none_or(|(best, _)| found > *best) {
            newest = Some((found, candidate));
        }
    }
    newest.map(|(_, path)| path)
}

fn is_native_claude_path(path: &std::path::Path) -> bool {
    path.file_name().is_some_and(|name| name == "claude")
}

/// Bridge v2 needs only a signed-in `claude`, not Node.js, npm, or the adapter.
fn probe_native_claude(configured: Option<&std::path::Path>) -> Result<ProviderProbe, String> {
    use inline_agent_driver_claude::{ClaudeVersion, harness::CORE_FLOOR};

    let executable = native_claude_executable(configured)?;
    let version = probe_command("claude", &executable, &["--version"], "Claude version")?;
    let parsed = ClaudeVersion::parse(&version)
        .ok_or_else(|| format!("could not read the Claude version from `{version}`"))?;
    if !parsed.at_least(CORE_FLOOR) {
        return Err(format!(
            "Claude {version} is too old for this Inline bridge; update Claude Code, then retry"
        ));
    }
    let label = "Claude authentication";
    let auth = probe_command_capture_status("claude", &executable, &["auth", "status"], label)?;
    validate_claude_auth_status(&auth, label)?;
    Ok(ProviderProbe {
        provider_id: "claude",
        display_name: "Claude",
        executable,
        provider_runtime: None,
        version,
    })
}

fn probe_claude_host_requirements(support: &AcpProviderSupport) -> Result<(), String> {
    let node = super::resolve_executable(std::path::Path::new("node")).map_err(|_| {
        "Claude bridge requires Node.js 22 or newer; install or update Node.js, then retry"
            .to_string()
    })?;
    let node_version = probe_command(
        "claude",
        &node,
        &["--version"],
        "Claude bridge Node.js version",
    )?;
    if !supported_claude_node_version(&node_version) {
        return Err(format!(
            "Claude bridge requires Node.js 22 or newer; found {}",
            node_version.trim()
        ));
    }
    let auth_probe = support
        .auth_probe
        .ok_or_else(|| "Claude has no authentication probe".to_string())?;
    let auth_executable = super::resolve_executable(std::path::Path::new(auth_probe.program))
        .map_err(|_| {
            format!(
                "{} requires the {} CLI; install it and run its login flow first",
                support.display_name, auth_probe.program
            )
        })?;
    let auth_label = format!("{} authentication", support.display_name);
    let auth = probe_command_capture_status(
        "claude",
        &auth_executable,
        auth_probe.arguments,
        &auth_label,
    )?;
    validate_claude_auth_status(&auth, &auth_label)
}

fn claude_auth_is_logged_in(output: &str) -> Option<bool> {
    serde_json::from_str::<serde_json::Value>(output)
        .ok()
        .and_then(|value| value.get("loggedIn").and_then(serde_json::Value::as_bool))
}

/// Claude keeps its sign-in in the macOS login keychain, which an SSH session
/// usually can't read, so `claude auth status` there reports signed out even
/// when the bridge (in the owner's login session) is signed in.
const CLAUDE_UNREADABLE_OVER_SSH: &str = "Claude looks signed out from this SSH session, which usually can't read the login keychain; \
     check on the Mac itself, or see `inline bridge status` for what the running bridge reports";

fn over_ssh_on_macos() -> bool {
    cfg!(target_os = "macos")
        && (std::env::var_os("SSH_CONNECTION").is_some() || std::env::var_os("SSH_TTY").is_some())
}

fn validate_claude_auth_status(output: &ProbeCommandOutput, label: &str) -> Result<(), String> {
    let mut logged_in = claude_auth_is_logged_in(&output.stdout);
    if logged_in.is_none() && output.stdout.is_empty() {
        // Older Claude builds may write their status to stderr. Accept that
        // only when stdout is empty so benign warnings cannot corrupt JSON.
        logged_in = claude_auth_is_logged_in(&output.value);
    }
    match (output.success, logged_in) {
        (true, Some(true)) => Ok(()),
        (_, Some(false)) if over_ssh_on_macos() => Err(CLAUDE_UNREADABLE_OVER_SSH.to_string()),
        (_, Some(false)) => {
            Err("Claude is not authenticated; run `claude` and `/login`, then retry".to_string())
        }
        (false, _) => Err(format!("{label} probe failed")),
        (true, None) => Err(format!("{label} probe returned an invalid result")),
    }
}

fn supported_claude_node_version(output: &str) -> bool {
    output
        .trim()
        .strip_prefix('v')
        .unwrap_or(output.trim())
        .split('.')
        .next()
        .and_then(|major| major.parse::<u64>().ok())
        .is_some_and(|major| major >= 22)
}

pub(super) async fn probe_configured_provider_async(
    provider_id: &str,
    executable: &std::path::Path,
) -> Result<ProviderProbe, String> {
    probe_configured_provider_async_with_runtime(provider_id, executable, None).await
}

/// Revalidates the exact persisted runtime immediately before the background
/// service launches it. Codex discovery checks the version floor and, for a
/// ChatGPT-bundled executable, OpenAI signature verification. The selected
/// app-server validates its read-only contract at launch; discovery must not
/// silently fall through to another installation.
pub(super) async fn probe_service_provider_async(
    provider_id: &str,
    executable: &std::path::Path,
) -> Result<ProviderProbe, String> {
    if provider_id == "codex" {
        discover_codex_turn_runtime(&CodexRuntimeDiscoveryConfig {
            configured_executable: Some(executable.to_path_buf()),
            search_path: false,
            search_chatgpt_app: false,
        })
        .await
        .map_err(|error| {
            format!(
                "the configured Codex runtime failed validation: {error}; rerun Inline agent setup"
            )
        })?;
    }
    probe_configured_provider_async(provider_id, executable).await
}

pub(super) async fn probe_configured_provider_async_with_runtime(
    provider_id: &str,
    executable: &std::path::Path,
    configured_runtime: Option<std::path::PathBuf>,
) -> Result<ProviderProbe, String> {
    if provider_id == super::grok_bot::GROKBOT_PROVIDER_ID {
        return Ok(ProviderProbe {
            provider_id: super::grok_bot::GROKBOT_PROVIDER_ID,
            display_name: super::grok_bot::GROKBOT_DISPLAY_NAME,
            executable: executable.to_path_buf(),
            provider_runtime: None,
            version: "web".to_string(),
        });
    }
    if provider_id == super::muse::MUSE_PROVIDER_ID {
        // The Muse bridge drives the owner's own Chrome profile; Muse itself
        // is checked live by the relay and shown in `/status`.
        let executable = executable.to_path_buf();
        return Ok(ProviderProbe {
            provider_id: super::muse::MUSE_PROVIDER_ID,
            display_name: super::muse::MUSE_DISPLAY_NAME,
            executable,
            provider_runtime: None,
            version: "web".to_string(),
        });
    }
    if provider_id == super::dots::DOTS_PROVIDER_ID {
        // Validates the Codex runtime only; the ChatGPT side is checked live
        // by the running relay and shown in `/status`.
        let runtime = discover_codex_turn_runtime(&CodexRuntimeDiscoveryConfig {
            configured_executable: Some(executable.to_path_buf()),
            search_path: false,
            search_chatgpt_app: false,
        })
        .await
        .map_err(|error| {
            format!(
                "the configured Codex runtime failed validation: {error}; rerun `inline setup dots`"
            )
        })?;
        return Ok(ProviderProbe {
            provider_id: super::dots::DOTS_PROVIDER_ID,
            display_name: super::dots::DOTS_DISPLAY_NAME,
            executable: runtime.executable().to_path_buf(),
            provider_runtime: None,
            version: runtime.version().to_string(),
        });
    }
    let provider_id = provider_id.to_string();
    let executable = executable.to_path_buf();
    tokio::task::spawn_blocking(move || {
        probe_configured_provider_with_runtime(
            &provider_id,
            &executable,
            configured_runtime.as_deref(),
        )
    })
    .await
    .map_err(|error| format!("provider probe task failed: {error}"))?
}

/// Whether the long-lived service should repeat setup's provider probe before
/// starting ACP. Amp is already verified during setup, and current Amp builds
/// can leave informational commands such as `--version` blocked indefinitely
/// when launched by a background service. The ACP adapter itself is the
/// authoritative runtime check and reports turn failures normally.
pub(super) fn requires_service_prelaunch_probe(provider_id: &str) -> bool {
    provider_id != "amp"
}

fn validate_amp_adapter_cli_contract(help: &str) -> Result<(), String> {
    let help = strip_ansi(help);
    let supports_archive_flag = help.contains("--no-archive-after-execute");
    let supports_modes = ["low", "medium", "high", "ultra"]
        .iter()
        .all(|mode| help.contains(mode));
    if supports_archive_flag && supports_modes {
        Ok(())
    } else {
        Err(AMP_ADAPTER_INCOMPATIBLE_MESSAGE.to_string())
    }
}

pub(super) fn provider_probe_requires_bridge_update(provider_id: &str, error: &str) -> bool {
    provider_id == "amp" && error == AMP_ADAPTER_INCOMPATIBLE_MESSAGE
}

fn verified_acp_support(
    provider_id: &str,
) -> Result<&'static inline_agent_driver_acp::AcpProviderSupport, String> {
    let support = provider_support(provider_id)
        .ok_or_else(|| format!("unsupported agent provider: {provider_id}"))?;
    if let AcpDistribution::NpmAdapter(adapter) = support.distribution
        && !adapter.is_verified_install_pin()
    {
        return Err(format!(
            "{} setup is unavailable because adapter {}@{} has no verified integrity pin; Inline will not install or trust it unattended",
            support.display_name, adapter.package, adapter.registry_version
        ));
    }
    if let AcpDistribution::EmbeddedAdapter(adapter) = support.distribution
        && (!adapter.checksum.starts_with("sha256-") || adapter.source_revision.len() != 40)
    {
        return Err(format!(
            "{} setup is unavailable because its embedded adapter pin is incomplete",
            support.display_name
        ));
    }
    Ok(support)
}

fn probe_command(
    provider_id: &str,
    executable: &std::path::Path,
    arguments: &[&str],
    label: &str,
) -> Result<String, String> {
    probe_command_inner(provider_id, executable, arguments, label, false)
}

fn probe_command_allow_empty(
    provider_id: &str,
    executable: &std::path::Path,
    arguments: &[&str],
    label: &str,
) -> Result<String, String> {
    probe_command_inner(provider_id, executable, arguments, label, true)
}

fn probe_command_capture_status(
    provider_id: &str,
    executable: &std::path::Path,
    arguments: &[&str],
    label: &str,
) -> Result<ProbeCommandOutput, String> {
    probe_command_output_with_timeout(
        provider_id,
        executable,
        arguments,
        label,
        PROVIDER_PROBE_TIMEOUT,
    )
}

fn probe_command_inner(
    provider_id: &str,
    executable: &std::path::Path,
    arguments: &[&str],
    label: &str,
    allow_empty: bool,
) -> Result<String, String> {
    probe_command_inner_with_timeout(
        provider_id,
        executable,
        arguments,
        label,
        allow_empty,
        PROVIDER_PROBE_TIMEOUT,
    )
}

fn probe_command_inner_with_timeout(
    provider_id: &str,
    executable: &std::path::Path,
    arguments: &[&str],
    label: &str,
    allow_empty: bool,
    timeout: Duration,
) -> Result<String, String> {
    let output =
        probe_command_output_with_timeout(provider_id, executable, arguments, label, timeout)?;
    if !output.success {
        return Err(format!(
            "{label} probe failed: {}",
            super::safe_diagnostic(&output.value)
        ));
    }
    if output.value.is_empty() && !allow_empty {
        return Err(format!("{label} probe returned no result"));
    }
    Ok(output.value)
}

fn probe_command_output_with_timeout(
    provider_id: &str,
    executable: &std::path::Path,
    arguments: &[&str],
    label: &str,
    timeout: Duration,
) -> Result<ProbeCommandOutput, String> {
    let mut command = std::process::Command::new(executable);
    command
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(unix)]
    // A separate process group still inherits the controlling terminal. A
    // provider/helper reading /dev/tty can then stop on SIGTTIN indefinitely.
    // Probes are noninteractive: detach the terminal as well as the group.
    unsafe {
        command.pre_exec(|| {
            // setsid is async-signal-safe; do not allocate or lock after fork.
            if libc::setsid() == -1 {
                Err(std::io::Error::last_os_error())
            } else {
                Ok(())
            }
        });
    }
    for (name, _) in std::env::vars_os() {
        let should_scrub = if provider_id == "codex" {
            should_scrub_codex_environment_name(&name)
        } else {
            should_scrub_acp_environment_name(&name, provider_id)
        };
        if should_scrub {
            command.env_remove(name);
        }
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("{label} probe could not start: {error}"))?;
    let process_id = child.id();
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("{label} probe stdout was unavailable"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| format!("{label} probe stderr was unavailable"))?;
    let stdout = read_probe_stream(stdout);
    let stderr = read_probe_stream(stderr);
    let deadline = Instant::now() + timeout;
    let status = loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|error| format!("{label} probe status failed: {error}"))?
        {
            break status;
        }
        if Instant::now() >= deadline {
            terminate_probe_process(&mut child, process_id);
            let stdout = receive_probe_stream(&stdout, &mut child, process_id);
            let stderr = receive_probe_stream(&stderr, &mut child, process_id);
            let detail = probe_timeout_detail(provider_id, arguments, &stdout, &stderr);
            // Keep provider diagnostics in the local verbose report, separate
            // from the error text copied into Sentry. Auth stdout contains PII.
            log::debug!("{label} probe timed out: {detail}");
            return Err(format!(
                "{label} probe timed out after {} seconds",
                timeout.as_secs_f64()
            ));
        }
        thread::sleep(Duration::from_millis(20));
    };
    let stdout = receive_probe_stream(&stdout, &mut child, process_id);
    let stderr = receive_probe_stream(&stderr, &mut child, process_id);
    let stdout_value = String::from_utf8_lossy(&stdout.0).trim().to_string();
    let value = format_probe_output(stdout, stderr);
    Ok(ProbeCommandOutput {
        stdout: stdout_value,
        value,
        success: status.success(),
    })
}

fn probe_timeout_detail(
    provider_id: &str,
    arguments: &[&str],
    stdout: &(Vec<u8>, bool),
    stderr: &(Vec<u8>, bool),
) -> String {
    let mut detail = format!(
        "stdout_bytes={} stderr_bytes={} output_truncated={}",
        stdout.0.len(),
        stderr.0.len(),
        stdout.1 || stderr.1,
    );
    let claude_auth = provider_id == "claude" && arguments == ["auth", "status"];
    let stderr_text = String::from_utf8_lossy(&stderr.0);
    if claude_auth {
        let logged_in = claude_auth_is_logged_in(&String::from_utf8_lossy(&stdout.0))
            .or_else(|| claude_auth_is_logged_in(&stderr_text));
        detail.push_str(&format!(" logged_in={logged_in:?}"));
    }
    // Older Claude builds can put their account JSON on stderr instead.
    if !(stderr.0.is_empty() || claude_auth && stderr_text.contains("\"loggedIn\"")) {
        let stderr = crate::diagnostics::safe_text(&stderr_text);
        detail.push_str(&format!(" stderr={}", super::safe_diagnostic(&stderr)));
    }
    detail
}

fn read_probe_stream<R: Read + Send + 'static>(mut reader: R) -> mpsc::Receiver<(Vec<u8>, bool)> {
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut output = Vec::new();
        let mut truncated = false;
        let mut chunk = [0_u8; 8 * 1024];
        loop {
            match reader.read(&mut chunk) {
                Ok(0) => break,
                Ok(count) => {
                    let remaining = PROVIDER_PROBE_OUTPUT_BYTES.saturating_sub(output.len());
                    let retained = remaining.min(count);
                    output.extend_from_slice(&chunk[..retained]);
                    truncated |= retained < count;
                }
                Err(_) => break,
            }
        }
        let _ = sender.send((output, truncated));
    });
    receiver
}

fn receive_probe_stream(
    receiver: &mpsc::Receiver<(Vec<u8>, bool)>,
    child: &mut std::process::Child,
    process_id: u32,
) -> (Vec<u8>, bool) {
    if let Ok(output) = receiver.recv_timeout(PROVIDER_PROBE_DRAIN_TIMEOUT) {
        return output;
    }
    terminate_probe_process(child, process_id);
    receiver
        .recv_timeout(PROVIDER_PROBE_DRAIN_TIMEOUT)
        .unwrap_or_else(|_| (Vec::new(), true))
}

fn format_probe_output(stdout: (Vec<u8>, bool), stderr: (Vec<u8>, bool)) -> String {
    let (stdout, stdout_truncated) = stdout;
    let (stderr, stderr_truncated) = stderr;
    let stdout = String::from_utf8_lossy(&stdout);
    let stderr = String::from_utf8_lossy(&stderr);
    let mut value = format!("{stdout}\n{stderr}").trim().to_string();
    if stdout_truncated || stderr_truncated {
        value.push_str("\n[additional provider probe output omitted]");
    }
    value
}

fn terminate_probe_process(child: &mut std::process::Child, process_id: u32) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(process_id as i32), libc::SIGTERM);
    }
    let _ = child.kill();
    let _ = child.wait();
    #[cfg(unix)]
    unsafe {
        libc::kill(-(process_id as i32), libc::SIGKILL);
    }
}

/// Bounded, credential-scrubbed inventory probe; never runs login or a model.
pub(crate) fn opencode_version(executable: &std::path::Path) -> Option<String> {
    opencode_version_with_timeout(executable, Duration::from_secs(2)).ok()
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum OpenCodeVersionProbeError {
    #[error(
        "could not verify the configured OpenCode version: {0}; retry or run `opencode --version`"
    )]
    Unavailable(String),
    #[error("OpenCode returned an unrecognized version; run `opencode --version` and retry")]
    Unrecognized,
}

/// Startup uses the normal provider budget. A temporary failure must retry,
/// rather than permanently parking a previously configured installation.
pub(crate) fn opencode_startup_version(
    executable: &std::path::Path,
) -> Result<String, OpenCodeVersionProbeError> {
    opencode_version_with_timeout(executable, PROVIDER_PROBE_TIMEOUT)
}

fn opencode_version_with_timeout(
    executable: &std::path::Path,
    timeout: Duration,
) -> Result<String, OpenCodeVersionProbeError> {
    let output = probe_command_output_with_timeout(
        "opencode",
        executable,
        &["--version"],
        "OpenCode version",
        timeout,
    )
    .map_err(OpenCodeVersionProbeError::Unavailable)?;
    if !output.success {
        return Err(OpenCodeVersionProbeError::Unavailable(
            "version command failed".to_string(),
        ));
    }
    inline_agent_driver_acp::parse_opencode_version(&output.stdout)
        .map(|version| version.to_string())
        .ok_or(OpenCodeVersionProbeError::Unrecognized)
}

fn has_opencode_model(value: &str) -> bool {
    strip_ansi(value).lines().any(|line| {
        line.trim()
            .split_once('/')
            .is_some_and(|(provider, model)| {
                !provider.trim().is_empty() && !model.trim().is_empty()
            })
    })
}

fn strip_ansi(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        if byte == 0x1b {
            if bytes.next() == Some(b'[') {
                for byte in bytes.by_ref() {
                    if (0x40..=0x7e).contains(&byte) {
                        break;
                    }
                }
            }
        } else {
            output.push(char::from(byte));
        }
    }
    output
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum ProviderLaunch {
    Codex(CodexLaunchConfig),
    Acp(AcpLaunchDescriptor),
}

impl ProviderLaunch {
    pub(super) fn from_installation(
        installation: &ProviderInstallationConfig,
    ) -> Result<Self, String> {
        let process_host = ProcessHostConfig {
            executable: std::env::current_exe().map_err(|error| {
                format!("could not locate the Inline bridge executable: {error}")
            })?,
            lock_file: installation.state_dir.join("provider.process.lock"),
            provider_id: installation.provider_id.clone(),
        };
        match installation.provider_id.as_str() {
            "codex" => {
                // Codex continuity deliberately uses one private provider
                // epoch as the exclusive session writer. Its ambiguous-send
                // safety and `/close` handoff both depend on shutdown ending
                // that epoch. SharedLocal remains dark until simultaneous
                // observation/control can reconcile all external traffic.
                let mut config = CodexLaunchConfig {
                    transport: CodexAppServerTransport::PrivateStdio,
                    ..CodexLaunchConfig::default()
                };
                if installation.executable.as_os_str().is_empty() {
                    config.executable = super::resolve_executable(&config.executable)
                        .map_err(|error| error.to_string())?;
                } else {
                    config.executable = installation.executable.clone();
                }
                config.process_host = Some(process_host);
                Ok(Self::Codex(config))
            }
            provider_id => {
                let support = provider_support(provider_id)
                    .ok_or_else(|| format!("unsupported agent provider: {provider_id}"))?;
                let executable = (!installation.executable.as_os_str().is_empty())
                    .then(|| installation.executable.clone());
                let mut descriptor = support.launch_descriptor(executable);
                if matches!(provider_id, "claude" | "amp") {
                    if provider_id == "claude"
                        && !super::v2_enabled_for(provider_id)
                        && is_native_claude_path(&installation.executable)
                    {
                        return Err(
                            "this Claude setup has no ACP adapter for the previous bridge; rerun setup with INLINE_BRIDGE_V2=off"
                                .to_string(),
                        );
                    }
                    match super::adapter::verify_pinned_adapter_executable(
                        provider_id,
                        &descriptor.program,
                    ) {
                        Ok(_) => {}
                        Err(error)
                            if super::adapter::targets_current_pinned_adapter(
                                provider_id,
                                &descriptor.program,
                            ) =>
                        {
                            return Err(format!(
                                "the configured {provider_id} adapter failed current-pin verification: {error}; rerun setup"
                            ));
                        }
                        Err(_) => {
                            // Keep older configured adapters runnable for compatibility,
                            // but never describe their identity as the current verified pin.
                            descriptor.adapter_version = None;
                            descriptor.adapter_checksum = None;
                        }
                    }
                }
                if provider_id == "amp" {
                    descriptor.provider_runtime = Some(
                        if let Some(runtime) = installation
                            .provider_runtime
                            .as_ref()
                            .filter(|runtime| super::is_executable_file(runtime))
                        {
                            runtime.clone()
                        } else {
                            let search_path = if installation.provider_path.trim().is_empty() {
                                std::env::var_os("PATH")
                                    .ok_or_else(|| "Amp provider PATH is unavailable".to_string())?
                            } else {
                                std::ffi::OsString::from(&installation.provider_path)
                            };
                            super::resolve_executable_in_search_path(
                                std::path::Path::new("amp"),
                                &search_path,
                            )
                            .map_err(|_| {
                                "the installed Amp CLI is unavailable; rerun setup".to_string()
                            })?
                        },
                    );
                }
                descriptor.process_host = Some(process_host);
                Ok(Self::Acp(descriptor))
            }
        }
    }

    pub(super) fn provider_name(&self) -> &'static str {
        match self {
            Self::Codex(_) => "Codex",
            Self::Acp(descriptor) => {
                provider_display_name(descriptor.provider_id.as_str()).unwrap_or("Agent")
            }
        }
    }

    pub(super) async fn spawn(
        &self,
        bridge_version: &str,
    ) -> Result<SpawnedProvider, Box<dyn std::error::Error + Send + Sync>> {
        match self {
            Self::Codex(config) => {
                let spawned = spawn_codex_driver(config.clone(), bridge_version).await?;
                Ok(SpawnedProvider {
                    driver: ProviderDriver::Codex(
                        spawned.driver.with_application_instructions(
                            super::context::INLINE_DELIVERY_GUIDANCE,
                        ),
                    ),
                    process_status: ProviderProcessStatus::Codex {
                        status: spawned.process_status,
                        stderr_tail: spawned.stderr_tail,
                    },
                })
            }
            Self::Acp(descriptor) => {
                let spawned = spawn_acp_driver(descriptor.clone(), bridge_version)
                    .await
                    .map_err(|error| -> Box<dyn std::error::Error + Send + Sync> {
                        match error {
                            inline_agent_driver_acp::AcpLaunchError::UnsupportedOpenCodeVersion(
                                message,
                            ) => Box::new(crate::errors::BridgeSetupRequired::new(
                                "opencode_version_unsupported",
                                message,
                            )),
                            other => Box::new(other),
                        }
                    })?;
                Ok(SpawnedProvider {
                    driver: ProviderDriver::Acp(Box::new(spawned.driver)),
                    process_status: ProviderProcessStatus::Acp(spawned.process_status),
                })
            }
        }
    }
}

#[derive(Clone, Debug)]
pub(super) enum ProviderProcessStatus {
    Codex {
        status: CodexProcessStatus,
        stderr_tail: RedactedStderrTail,
    },
    Acp(AcpProcessStatus),
}

impl ProviderProcessStatus {
    pub(super) fn exit_description(&self) -> Option<String> {
        match self {
            Self::Codex {
                status,
                stderr_tail,
            } => status.exit_description().map(|exit| {
                let detail = crate::diagnostics::safe_text(&stderr_tail.snapshot().join("\n"));
                if detail.is_empty() {
                    exit
                } else {
                    format!("{exit}: {detail}")
                }
            }),
            Self::Acp(status) => status.exit_description(),
        }
    }

    pub(super) async fn wait_for_exit(self) -> String {
        loop {
            if let Some(description) = self.exit_description() {
                return description;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    }
}

#[derive(Debug)]
pub(super) struct SpawnedProvider {
    pub(super) driver: ProviderDriver,
    pub(super) process_status: ProviderProcessStatus,
}

#[derive(Debug)]
pub(super) enum ProviderDriver {
    Codex(CodexAppServerDriver<CodexDriverWriter>),
    Acp(Box<AcpDriver>),
}

impl AgentDriver for ProviderDriver {
    fn migration_guidance(&self) -> Option<&str> {
        match self {
            Self::Codex(driver) => driver.migration_guidance(),
            Self::Acp(driver) => driver.migration_guidance(),
        }
    }

    fn capabilities(&self) -> DriverCapabilities {
        match self {
            Self::Codex(driver) => driver.capabilities(),
            Self::Acp(driver) => driver.capabilities(),
        }
    }

    fn session_input_correlation(
        &self,
        direction_id: &DirectionId,
    ) -> Option<SessionInputCorrelation> {
        match self {
            Self::Codex(driver) => driver.session_input_correlation(direction_id),
            Self::Acp(driver) => driver.session_input_correlation(direction_id),
        }
    }

    fn configure_host_tools(
        &self,
        configuration: inline_agent_bridge::HostToolConfiguration,
    ) -> DriverResult<()> {
        match self {
            Self::Codex(driver) => driver.configure_host_tools(configuration),
            Self::Acp(driver) => driver.configure_host_tools(configuration),
        }
    }

    fn settings_catalog<'a>(
        &'a self,
        cwd: &'a std::path::Path,
    ) -> DriverFuture<'a, DriverSettingsCatalog> {
        match self {
            Self::Codex(driver) => driver.settings_catalog(cwd),
            Self::Acp(driver) => driver.settings_catalog(cwd),
        }
    }

    fn session_commands<'a>(
        &'a self,
        session_id: &'a ProviderSessionId,
    ) -> DriverFuture<'a, Vec<inline_agent_bridge::DriverCommand>> {
        match self {
            Self::Codex(driver) => driver.session_commands(session_id),
            Self::Acp(driver) => driver.session_commands(session_id),
        }
    }

    fn start_session<'a>(&'a self, spec: SessionSpec) -> DriverFuture<'a, ProviderSessionId> {
        match self {
            Self::Codex(driver) => driver.start_session(spec),
            Self::Acp(driver) => driver.start_session(spec),
        }
    }

    fn resume_session<'a>(&'a self, spec: ResumeSessionSpec) -> DriverFuture<'a, ()> {
        match self {
            Self::Codex(driver) => driver.resume_session(spec),
            Self::Acp(driver) => driver.resume_session(spec),
        }
    }

    fn start_turn<'a>(
        &'a self,
        session_id: &'a ProviderSessionId,
        input: TurnInput,
        options: TurnOptions,
    ) -> DriverFuture<'a, StartedTurn> {
        match self {
            Self::Codex(driver) => driver.start_turn(session_id, input, options),
            Self::Acp(driver) => driver.start_turn(session_id, input, options),
        }
    }

    fn set_session_permissions<'a>(
        &'a self,
        session_id: &'a ProviderSessionId,
        mode: &'a str,
    ) -> DriverFuture<'a, ()> {
        match self {
            Self::Codex(driver) => driver.set_session_permissions(session_id, mode),
            Self::Acp(driver) => driver.set_session_permissions(session_id, mode),
        }
    }

    fn steer_turn<'a>(
        &'a self,
        session_id: &'a ProviderSessionId,
        turn_id: &'a TurnId,
        input: TurnInput,
    ) -> DriverFuture<'a, ()> {
        match self {
            Self::Codex(driver) => driver.steer_turn(session_id, turn_id, input),
            Self::Acp(driver) => driver.steer_turn(session_id, turn_id, input),
        }
    }

    fn cancel_turn<'a>(
        &'a self,
        session_id: &'a ProviderSessionId,
        turn_id: &'a TurnId,
    ) -> DriverFuture<'a, ()> {
        match self {
            Self::Codex(driver) => driver.cancel_turn(session_id, turn_id),
            Self::Acp(driver) => driver.cancel_turn(session_id, turn_id),
        }
    }

    fn compact_session<'a>(
        &'a self,
        session_id: &'a ProviderSessionId,
    ) -> DriverFuture<'a, inline_agent_bridge::StartedTurn> {
        match self {
            Self::Codex(driver) => driver.compact_session(session_id),
            Self::Acp(driver) => driver.compact_session(session_id),
        }
    }

    fn usage_limits(&self) -> DriverFuture<'_, Vec<inline_agent_bridge::DriverUsageWindow>> {
        match self {
            Self::Codex(driver) => driver.usage_limits(),
            Self::Acp(driver) => driver.usage_limits(),
        }
    }

    fn resolve_approval<'a>(
        &'a self,
        approval_id: &'a str,
        decision: ApprovalDecision,
    ) -> DriverFuture<'a, ()> {
        match self {
            Self::Codex(driver) => driver.resolve_approval(approval_id, decision),
            Self::Acp(driver) => driver.resolve_approval(approval_id, decision),
        }
    }

    fn resolve_question<'a>(
        &'a self,
        request_id: &'a str,
        answers: Vec<QuestionAnswer>,
    ) -> DriverFuture<'a, ()> {
        match self {
            Self::Codex(driver) => driver.resolve_question(request_id, answers),
            Self::Acp(driver) => driver.resolve_question(request_id, answers),
        }
    }

    fn shutdown<'a>(&'a self) -> DriverFuture<'a, ()> {
        match self {
            Self::Codex(driver) => driver.shutdown(),
            Self::Acp(driver) => driver.shutdown(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;
    use std::path::PathBuf;

    use super::*;
    use inline_agent_driver_codex::CodexPeer;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    #[test]
    fn the_newest_claude_wins_over_the_saved_or_first_found() {
        use inline_agent_driver_claude::ClaudeVersion;
        let homebrew = PathBuf::from("/opt/homebrew/bin/claude");
        let native = PathBuf::from("/Users/a/.local/bin/claude");
        let broken = PathBuf::from("/usr/local/bin/claude");
        let version = |path: &std::path::Path| match path.to_str() {
            Some("/opt/homebrew/bin/claude") => Some(ClaudeVersion::new(2, 1, 290)),
            Some("/Users/a/.local/bin/claude") => Some(ClaudeVersion::new(2, 1, 322)),
            _ => None,
        };
        assert_eq!(
            newest_claude(
                vec![broken.clone(), homebrew.clone(), native.clone()],
                version
            ),
            Some(native.clone())
        );
        // A tie keeps the saved (first) install; unreadable versions fall back to it.
        let same = |_: &std::path::Path| Some(ClaudeVersion::new(2, 1, 322));
        assert_eq!(
            newest_claude(vec![homebrew.clone(), native], same),
            Some(homebrew)
        );
        assert_eq!(newest_claude(vec![broken.clone()], |_| None), Some(broken));
        assert_eq!(newest_claude(Vec::new(), version), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn amp_v2_requires_verified_current_pin_and_preserves_old_installs() {
        use std::os::unix::fs::PermissionsExt;
        let old = installation(
            "amp",
            "/bridge/adapters/amp/0.8.1+e4ccce1.inline1/dist/index.js",
        );
        assert!(!super::super::installation_uses_v2(&old).await.unwrap());
        let AcpDistribution::EmbeddedAdapter(pin) = provider_support("amp").unwrap().distribution
        else {
            unreachable!()
        };
        let root = tempfile::tempdir().unwrap();
        let install = root.path().join("adapters/amp").join(pin.version);
        std::fs::create_dir_all(install.join("dist")).unwrap();
        for (file, bytes) in [
            (
                "package.json",
                include_bytes!("adapter_locks/amp/package.json").as_slice(),
            ),
            (
                "package-lock.json",
                include_bytes!("adapter_locks/amp/package-lock.json").as_slice(),
            ),
            (
                "LICENSE",
                include_bytes!("adapter_locks/amp/LICENSE").as_slice(),
            ),
            (
                "dist/index.js",
                include_bytes!("adapter_locks/amp/dist/index.js").as_slice(),
            ),
        ] {
            std::fs::write(install.join(file), bytes).unwrap();
        }
        let executable = install.join("dist/index.js");
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let current = installation("amp", executable.to_str().unwrap());
        assert_eq!(
            super::super::installation_uses_v2(&current).await.unwrap(),
            super::super::v2_enabled_for("amp")
        );
        std::fs::write(&executable, "tampered").unwrap();
        assert!(super::super::installation_uses_v2(&current).await.is_err());
    }

    #[cfg(unix)]
    #[test]
    fn setup_rechecks_an_unknown_inventory_version_with_the_full_probe_budget() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("opencode");
        std::fs::write(&executable, "#!/bin/sh\ncase \"$1\" in\n--version) sleep 2.1; echo 'opencode v2.0.32';;\nauth) echo '1 credential';;\n*) exit 1;;\nesac\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(
            opencode_version(&executable).is_none(),
            "inventory is bounded at two seconds"
        );
        let probe = probe_opencode_setup_candidate(&executable, None)
            .expect("setup must retry an inconclusive inventory probe");
        assert_eq!(probe.executable, executable);
        assert_eq!(probe.version, "opencode v2.0.32");
    }

    #[cfg(unix)]
    #[test]
    fn opencode_startup_allows_a_version_probe_slower_than_inventory_budget() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("opencode");
        std::fs::write(
            &executable,
            "#!/bin/sh\nsleep 2.2\necho 'opencode v2.0.32'\n",
        )
        .unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let started = Instant::now();
        assert_eq!(opencode_startup_version(&executable).unwrap(), "2.0.32");
        assert!(started.elapsed() > Duration::from_secs(2));
    }

    #[cfg(unix)]
    #[test]
    fn opencode_version_timeout_remains_transient() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("opencode");
        std::fs::write(&executable, "#!/bin/sh\nsleep 30\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let started = Instant::now();
        let error = opencode_version_with_timeout(&executable, Duration::from_millis(100))
            .expect_err("version probe must time out");
        assert!(matches!(&error, OpenCodeVersionProbeError::Unavailable(_)));
        assert!(error.to_string().contains("timed out"));
        assert_eq!(
            super::super::classify_failure(&error),
            super::super::FailureClass::Transient,
        );
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unrecognized_opencode_startup_version_fails_without_parking_or_fallback() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("opencode");
        std::fs::write(&executable, "#!/bin/sh\necho unknown\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let installation = installation("opencode", executable.to_str().unwrap());
        let error = super::super::installation_uses_v2(&installation)
            .await
            .expect_err("an unrecognized version must not pick a bridge route");
        assert!(matches!(
            error.downcast_ref::<OpenCodeVersionProbeError>(),
            Some(OpenCodeVersionProbeError::Unrecognized),
        ));
        assert_eq!(
            super::super::classify_failure(error.as_ref()),
            super::super::FailureClass::Transient,
        );
    }

    #[cfg(unix)]
    #[test]
    fn existing_opencode_v1_remains_usable_even_under_the_v2_alias() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("opencode2");
        std::fs::write(&executable, "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 1.19.4; else echo '1 credential'; fi\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(opencode_version(&executable).as_deref(), Some("1.19.4"));
        let probe = probe_configured_provider("opencode", &executable).unwrap();
        assert_eq!(probe.version, "1.19.4");
        assert!(inline_agent_driver_acp::require_opencode_v2(&probe.version).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn opencode_v2_probe_accepts_prefixed_version_and_keeps_exact_executable() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let executable = temp.path().join("opencode");
        std::fs::write(&executable, "#!/bin/sh\ncase \"$1\" in\n--version) echo 'opencode v2.0.32';;\nauth) echo '0 credentials';;\nmodels) echo 'opencode/example-free';;\n*) exit 1;;\nesac\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(opencode_version(&executable).as_deref(), Some("2.0.32"));
        let probe = probe_configured_provider("opencode", &executable).unwrap();
        assert_eq!(probe.executable, executable);
        assert_eq!(probe.version, "opencode v2.0.32");
    }

    #[tokio::test]
    async fn codex_wrapper_preserves_provider_history_correlation() {
        let (client, mut server) = tokio::io::duplex(16 * 1024);
        let (reader, writer) = tokio::io::split(client);
        let peer = CodexPeer::new(reader, Box::new(writer) as CodexDriverWriter, 16);
        let server_task = tokio::spawn(async move {
            let (reader, mut writer) = tokio::io::split(&mut server);
            let mut lines = BufReader::new(reader).lines();
            let initialize = lines
                .next_line()
                .await
                .expect("read initialize")
                .expect("initialize frame");
            assert!(initialize.contains("\"method\":\"initialize\""));
            writer
                .write_all(b"{\"id\":1,\"result\":{\"userAgent\":\"codex\"}}\n")
                .await
                .expect("initialize response");
            let initialized = lines
                .next_line()
                .await
                .expect("read initialized")
                .expect("initialized frame");
            assert!(initialized.contains("\"method\":\"initialized\""));
        });
        let driver = ProviderDriver::Codex(
            CodexAppServerDriver::initialize(peer, "0.7.4")
                .await
                .expect("initialize driver"),
        );
        let direction_id = DirectionId::new("inline-message-881-7").expect("direction");

        assert_eq!(
            driver
                .session_input_correlation(&direction_id)
                .map(|correlation| correlation.as_str().to_owned()),
            Some("inline-agent-bridge:v1:inline-message-881-7".to_string())
        );
        server_task.await.expect("server task");
    }

    #[test]
    fn probe_output_is_bounded_and_marks_omission() {
        let output = format_probe_output(
            (vec![b'x'; PROVIDER_PROBE_OUTPUT_BYTES], true),
            (Vec::new(), false),
        );
        assert!(output.len() <= PROVIDER_PROBE_OUTPUT_BYTES + 64);
        assert!(output.ends_with("[additional provider probe output omitted]"));
    }

    #[cfg(unix)]
    #[test]
    fn provider_probe_timeout_is_bounded() {
        let started = Instant::now();
        let error = probe_command_inner_with_timeout(
            "opencode",
            std::path::Path::new("/bin/sh"),
            &["-c", "sleep 30"],
            "test provider",
            false,
            Duration::from_millis(100),
        )
        .expect_err("probe must time out");
        assert!(error.contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[cfg(unix)]
    #[test]
    fn provider_probe_drains_stderr_past_the_retention_limit() {
        let output = probe_command_output_with_timeout(
            "claude",
            std::path::Path::new("/bin/sh"),
            &[
                "-c",
                "(head -c 131072 /dev/zero >&2) & printf '{\"loggedIn\":true}'; wait",
            ],
            "Claude authentication",
            Duration::from_secs(3),
        )
        .expect("large stderr must not block the auth probe");
        assert_eq!(
            validate_claude_auth_status(&output, "Claude authentication"),
            Ok(())
        );
        assert!(
            output
                .value
                .ends_with("[additional provider probe output omitted]")
        );
    }

    #[cfg(unix)]
    #[test]
    fn claude_auth_json_does_not_bypass_a_process_timeout() {
        let error = probe_command_output_with_timeout(
            "claude",
            std::path::Path::new("/bin/sh"),
            &["-c", "printf '{\"loggedIn\":true}'; sleep 30"],
            "Claude authentication",
            Duration::from_millis(100),
        )
        .expect_err("auth JSON alone does not establish a successful exit");
        assert!(error.contains("timed out"));
        assert!(!error.contains("loggedIn"));
    }

    #[test]
    fn timeout_diagnostics_keep_auth_state_without_account_output() {
        let stdout = (
            br#"{"loggedIn":true,"email":"private@example.com","organization":"private-org"}"#
                .to_vec(),
            false,
        );
        let stderr = (b"credential helper is waiting".to_vec(), false);
        let detail = probe_timeout_detail("claude", &["auth", "status"], &stdout, &stderr);
        assert!(detail.contains("logged_in=Some(true)"));
        assert!(detail.contains("credential helper is waiting"));
        assert!(!detail.contains("private"));

        let detail =
            probe_timeout_detail("claude", &["auth", "status"], &(Vec::new(), false), &stdout);
        assert!(detail.contains("logged_in=Some(true)"));
        assert!(!detail.contains("private"));

        let secret_stderr = (b"Authorization: Bearer private-token".to_vec(), true);
        let detail = probe_timeout_detail("claude", &["auth", "status"], &stdout, &secret_stderr);
        assert!(detail.contains("output_truncated=true"));
        assert!(!detail.contains("private"));
    }

    #[cfg(unix)]
    #[test]
    fn provider_probe_can_parse_a_bounded_nonzero_status_result() {
        let output = probe_command_output_with_timeout(
            "claude",
            std::path::Path::new("/bin/sh"),
            &["-c", "printf '{\"loggedIn\":false}'; exit 1"],
            "Claude authentication",
            Duration::from_secs(1),
        )
        .expect("capture nonzero result");
        assert!(!output.success);
        assert_eq!(claude_auth_is_logged_in(&output.stdout), Some(false));
        assert!(validate_claude_auth_status(&output, "Claude authentication").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn claude_auth_probe_ignores_benign_stderr_when_stdout_is_valid_json() {
        let output = probe_command_output_with_timeout(
            "claude",
            std::path::Path::new("/bin/sh"),
            &[
                "-c",
                "printf '{\"loggedIn\":true}'; printf 'update warning' >&2",
            ],
            "Claude authentication",
            Duration::from_secs(1),
        )
        .expect("capture status with warning");
        assert!(output.success);
        assert!(output.value.contains("update warning"));
        assert_eq!(
            validate_claude_auth_status(&output, "Claude authentication"),
            Ok(())
        );
    }

    fn installation(provider_id: &str, executable: &str) -> ProviderInstallationConfig {
        ProviderInstallationConfig {
            installation_id: provider_id.to_string(),
            provider_id: provider_id.to_string(),
            bot_user_id: 42,
            bot_username: format!("inline_{provider_id}_bot"),
            dm_chat_id: Some(7),
            workspace: PathBuf::from("/tmp/project"),
            greeting_sent: true,
            accept_messages_after: 0,
            initial_cursor_seeded: true,
            display_name: provider_id.to_string(),
            managed_avatar_digest: None,
            managed_avatar_file_unique_id: None,
            executable: PathBuf::from(executable),
            provider_runtime: None,
            provider_path: "/usr/bin:/bin".to_string(),
            state_dir: PathBuf::from(format!("/tmp/providers/{provider_id}")),
        }
    }

    #[test]
    fn codex_exclusive_continuity_uses_a_private_turn_epoch() {
        let launch = ProviderLaunch::from_installation(&installation("codex", "/opt/codex"))
            .expect("codex launch");
        let ProviderLaunch::Codex(config) = launch else {
            panic!("expected Codex launch");
        };
        assert_eq!(config.executable, PathBuf::from("/opt/codex"));
        assert_eq!(config.transport, CodexAppServerTransport::PrivateStdio);
        assert_eq!(config.version_policy, CodexVersionPolicy::Compatible);
        assert_eq!(
            config.process_host.expect("process host").lock_file,
            PathBuf::from("/tmp/providers/codex/provider.process.lock")
        );
    }

    #[test]
    fn codex_setup_reuses_the_existing_configured_runtime_before_discovery() {
        let directory = tempfile::tempdir().expect("temporary bridge directory");
        let paths = BridgePaths::from_root(
            directory.path().to_path_buf(),
            directory.path().join("bin/inline"),
        );
        let account = AccountBridgeConfig {
            version: 5,
            owner_user_id: 42,
            host_installation_id: "host".to_string(),
            host_label: "Mac".to_string(),
            api_base_url: "https://api.inline.chat".to_string(),
            realtime_url: "wss://api.inline.chat/realtime".to_string(),
            service_label: "chat.inline.bridge".to_string(),
            service_binary: paths.installed_binary.clone(),
            provider_path: String::new(),
            superseded_service_labels: Vec::new(),
            operator_user_ids: Vec::new(),
            owner_control_cursor_seeded: true,
            providers: vec![installation("codex", "/Applications/ChatGPT.app/codex")],
        };
        std::fs::write(
            &paths.config,
            serde_json::to_vec(&account).expect("serialize account"),
        )
        .expect("write account");

        assert_eq!(
            configured_provider_executable(&paths, "codex").expect("configured executable"),
            Some(PathBuf::from("/Applications/ChatGPT.app/codex"))
        );
        assert_eq!(
            configured_provider_executable(&paths, "claude").expect("missing provider"),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn all_acp_providers_share_one_launch_path() {
        for (provider_id, executable, expected_argument) in [
            ("opencode", "/opt/opencode", Some("acp")),
            ("claude", "/opt/claude", None),
        ] {
            let launch = ProviderLaunch::from_installation(&installation(provider_id, executable))
                .expect("ACP launch");
            let ProviderLaunch::Acp(descriptor) = launch else {
                panic!("expected shared ACP launch for {provider_id}");
            };
            assert_eq!(descriptor.provider_id.as_str(), provider_id);
            assert_eq!(
                descriptor.arguments.first().map(String::as_str),
                expected_argument
            );
            assert!(descriptor.provider_runtime.is_none());
            if provider_id == "claude" {
                assert_eq!(descriptor.adapter_version, None);
                assert_eq!(descriptor.adapter_checksum, None);
            }
            assert_eq!(
                descriptor.process_host.expect("process host").lock_file,
                PathBuf::from(format!(
                    "/tmp/providers/{provider_id}/provider.process.lock"
                ))
            );
        }

        use std::os::unix::fs::PermissionsExt;
        let runtime = tempfile::tempdir().expect("runtime directory");
        let amp = runtime.path().join("amp");
        std::fs::write(&amp, "#!/bin/sh\n").expect("Amp fixture");
        let mut permissions = std::fs::metadata(&amp).expect("metadata").permissions();
        permissions.set_mode(0o700);
        std::fs::set_permissions(&amp, permissions).expect("executable fixture");
        let mut amp_installation = installation("amp", "/bridge/adapters/amp/0.8.1/dist/index.js");
        amp_installation.provider_runtime = Some(amp.clone());
        amp_installation.provider_path = "/path/that/must/not/be/searched".to_string();
        let ProviderLaunch::Acp(descriptor) =
            ProviderLaunch::from_installation(&amp_installation).expect("Amp ACP launch")
        else {
            panic!("expected shared ACP launch for Amp");
        };
        assert_eq!(descriptor.provider_runtime, Some(amp));
    }

    #[test]
    fn unknown_provider_fails_closed() {
        let error = ProviderLaunch::from_installation(&installation("unknown", "/opt/unknown"))
            .expect_err("unknown provider must fail");
        assert_eq!(error, "unsupported agent provider: unknown");
    }

    #[test]
    fn current_claude_adapter_integrity_failure_is_not_treated_as_legacy() {
        let installation = installation(
            "claude",
            "/private/bridge/adapters/claude/0.73.0/node_modules/.bin/claude-agent-acp",
        );
        let error = ProviderLaunch::from_installation(&installation)
            .expect_err("current managed adapter must verify before launch");
        assert!(error.contains("failed current-pin verification"));
    }

    #[test]
    fn curated_adapters_have_verified_install_pins() {
        let claude = verified_acp_support("claude").expect("verified Claude support");
        let AcpDistribution::NpmAdapter(adapter) = claude.distribution else {
            panic!("expected npm adapter provider");
        };
        assert!(adapter.is_verified_install_pin());

        let amp = verified_acp_support("amp").expect("verified Amp support");
        let AcpDistribution::EmbeddedAdapter(adapter) = amp.distribution else {
            panic!("expected embedded adapter provider");
        };
        assert!(adapter.checksum.starts_with("sha256-"));
    }

    #[test]
    fn provider_names_are_not_codex_fallbacks() {
        assert_eq!(provider_display_name("codex"), Some("Codex"));
        assert_eq!(provider_display_name("opencode"), Some("OpenCode"));
        assert_eq!(provider_display_name("claude"), Some("Claude"));
        assert_eq!(provider_display_name("amp"), Some("Amp"));
        assert_eq!(provider_display_name("unknown"), None);
    }

    #[test]
    fn every_provider_has_a_distinct_valid_512_profile_asset() {
        let mut digests = HashSet::new();
        for provider_id in [
            "codex",
            "claude",
            "opencode",
            "amp",
            "antigravity",
            "pi",
            "grok",
        ] {
            let asset = provider_profile_asset(provider_id).expect("profile asset");
            validate_provider_profile_asset(asset).expect("valid profile asset");
            assert_eq!(asset.provider_id, provider_id);
            assert!(digests.insert(provider_profile_asset_digest(asset)));
        }
        assert!(provider_profile_asset("unknown").is_none());
    }

    #[test]
    fn anonymous_opencode_models_are_a_usable_auth_path() {
        assert!(has_opencode_model(
            "\u{1b}[32mopencode/deepseek-v4-flash-free\u{1b}[0m\n"
        ));
        assert!(!has_opencode_model("Credentials\n0 credentials\n"));
    }

    #[test]
    fn claude_auth_probe_requires_explicit_valid_logged_in_json() {
        assert_eq!(
            claude_auth_is_logged_in(r#"{"loggedIn":true,"authMethod":"claude.ai"}"#),
            Some(true)
        );
        for output in [
            r#"{"loggedIn":"true"}"#,
            r#"{"authenticated":true}"#,
            "not json",
            "",
        ] {
            assert_eq!(
                claude_auth_is_logged_in(output),
                None,
                "accepted {output:?}"
            );
        }
        assert_eq!(
            claude_auth_is_logged_in(r#"{"loggedIn":false}"#),
            Some(false)
        );
    }

    #[test]
    fn claude_logged_out_status_is_actionable_even_when_the_cli_exits_nonzero() {
        let logged_out = ProbeCommandOutput {
            stdout: r#"{"loggedIn":false}"#.to_string(),
            value: r#"{"loggedIn":false}"#.to_string(),
            success: false,
        };
        let error = validate_claude_auth_status(&logged_out, "Claude authentication")
            .expect_err("logged-out status must reject setup");
        assert_eq!(
            error,
            "Claude is not authenticated; run `claude` and `/login`, then retry"
        );

        let malformed = ProbeCommandOutput {
            stdout: "unknown failure".to_string(),
            value: "unknown failure".to_string(),
            success: false,
        };
        assert_eq!(
            validate_claude_auth_status(&malformed, "Claude authentication"),
            Err("Claude authentication probe failed".to_string())
        );
    }

    #[test]
    fn claude_adapter_node_version_gate_matches_its_engine_contract() {
        for version in ["v22.0.0", "22.12.1", "v26.4.0\n"] {
            assert!(supported_claude_node_version(version));
        }
        for version in ["v21.9.0", "18.20.8", "node 22", "", "vnext"] {
            assert!(!supported_claude_node_version(version));
        }
    }

    #[test]
    fn amp_adapter_cli_contract_rejects_drifted_flags_and_modes() {
        let compatible = "--no-archive-after-execute --mode <low|medium|high|ultra>";
        assert_eq!(validate_amp_adapter_cli_contract(compatible), Ok(()));

        let current_incompatible = "--archive --mode <deep|large|rush|smart>";
        let error = validate_amp_adapter_cli_contract(current_incompatible)
            .expect_err("drifted Amp CLI must fail closed");
        assert!(error.contains("incompatible"));
        assert!(!error.contains(current_incompatible));
        assert!(provider_probe_requires_bridge_update("amp", &error));
        assert!(!provider_probe_requires_bridge_update("claude", &error));
        assert!(!requires_service_prelaunch_probe("amp"));
        assert!(requires_service_prelaunch_probe("claude"));
    }

    #[cfg(unix)]
    #[test]
    fn amp_probe_checks_the_configured_runtime_instead_of_searching_path() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().expect("runtime directory");
        let runtime = directory.path().join("verified-amp");
        std::fs::write(
            &runtime,
            "#!/bin/sh\ncase \"$1 $2 $3\" in\n  '--version  ') echo 'amp 1' ;;\n  'threads continue --help') echo '--no-archive-after-execute low medium high ultra' ;;\n  'threads search __inline_bridge_auth_probe_no_match__') exit 0 ;;\n  *) exit 2 ;;\nesac\n",
        )
        .expect("runtime fixture");
        let mut permissions = std::fs::metadata(&runtime).expect("metadata").permissions();
        permissions.set_mode(0o700);
        std::fs::set_permissions(&runtime, permissions).expect("executable fixture");

        let probe = probe_configured_provider_with_runtime(
            "amp",
            std::path::Path::new("/unused/embedded-adapter"),
            Some(&runtime),
        )
        .expect("configured Amp runtime probe");
        assert_eq!(probe.provider_runtime, Some(runtime));

        let missing = directory.path().join("missing-amp");
        let error = probe_configured_provider_with_runtime(
            "amp",
            std::path::Path::new("/unused/embedded-adapter"),
            Some(&missing),
        )
        .expect_err("missing configured runtime must not fall back to PATH");
        assert!(error.contains("configured Amp CLI"));
        assert!(error.contains("rerun setup"));
    }

    #[test]
    #[ignore = "requires an installed OpenCode CLI"]
    fn installed_opencode_probe_accepts_available_anonymous_models() {
        let executable = std::env::var_os("INLINE_ACP_OPENCODE_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("opencode"));
        let probe = probe_configured_provider("opencode", &executable)
            .expect("installed OpenCode should pass its native probes");
        assert_eq!(probe.provider_id, "opencode");
        assert!(!probe.version.is_empty());
    }
}

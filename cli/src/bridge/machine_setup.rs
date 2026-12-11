//! `inline setup` with no target: make this computer ready in one run.
//!
//! Every coding agent that is installed and signed in here gets its bot and
//! configuration, then the account's background service is (re)started once
//! and each agent is checked for readiness against one shared budget. Agents
//! that are missing or signed out are reported with their fix and skipped; they
//! never stop the others.

use std::cell::Cell;
use std::fs;
use std::io;
use std::path::PathBuf;

use inline_client::AuthCredential;
use inline_protocol::proto;
use serde::Serialize;

use super::account::{BridgePaths, load_account_at};
use super::service;
use super::setup::workspace_label;
use super::{ProviderSetupOptions, ProviderSetupProgress, setup_provider_core_with_progress};
use crate::config::Config;
use crate::output::{self, JsonFormat};

/// A coding agent `inline setup` considers, in the order it reports them.
pub(crate) struct MachineSetupCandidate {
    pub(crate) provider_id: &'static str,
    pub(crate) display_name: &'static str,
    pub(crate) installed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MachineSetupProvider {
    provider: &'static str,
    display_name: &'static str,
    /// `ready`, `needs_attention` (configured, not answering yet),
    /// `needs_setup` (install or sign in first), `not_installed`, or `failed`.
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bot_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bot_username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MachineSetupOutput {
    /// `ready` when every configured agent answered, `partial` when some did,
    /// `not_ready` when none did, `no_agents` when nothing could be configured.
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    workspace: Option<String>,
    /// `restarted` (new configuration loaded), `running` (already running this
    /// configuration, left alone), or `not_started`.
    background_service: &'static str,
    /// Why the background service itself isn't answering, when that is what
    /// keeps every configured agent from being ready.
    #[serde(skip_serializing_if = "Option::is_none")]
    background_service_detail: Option<String>,
    providers: Vec<MachineSetupProvider>,
}

pub(crate) async fn setup_machine(
    config: &Config,
    owner_auth: AuthCredential,
    candidates: Vec<MachineSetupCandidate>,
    folder: Option<PathBuf>,
    json: bool,
    json_format: JsonFormat,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let human = !json;
    // One account check up front: a network or sign-in failure is the same for
    // every agent, so it stops setup instead of being repeated per agent.
    let me = {
        let mut owner =
            crate::owner_session::OwnerSession::connect(config, owner_auth.clone()).await?;
        owner
            .call(proto::GetMeInput {})
            .await?
            .user
            .filter(|user| user.id > 0)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "GetMe returned no user"))?
    };
    let paths = BridgePaths::for_owner(config, me.id);
    let before = account_files_snapshot(&paths);

    if human {
        println!("Setting up this computer for Inline.");
    }
    let mut providers = Vec::new();
    let mut configured = Vec::new();
    let mut workspace = None;
    for candidate in candidates {
        if !candidate.installed {
            providers.push(MachineSetupProvider {
                provider: candidate.provider_id,
                display_name: candidate.display_name,
                status: "not_installed",
                provider_version: None,
                bot_name: None,
                bot_username: None,
                detail: None,
            });
            continue;
        }
        let phase = Cell::new("preflight");
        let result = setup_provider_core_with_progress(
            config,
            owner_auth.clone(),
            candidate.provider_id,
            folder.clone(),
            None,
            ProviderSetupOptions {
                quiet_adapter_install: json,
                allow_adapter_install: true,
                // The service starts once, below, after every agent is configured.
                manage_service: false,
                operator_user_ids: None,
                sharing: Default::default(),
            },
            |progress| {
                if let ProviderSetupProgress::Started(name) = progress {
                    phase.set(name);
                }
            },
        )
        .await;
        let entry = match result {
            Ok(outcome) => {
                workspace.get_or_insert(outcome.workspace.clone());
                configured.push((providers.len(), outcome.installation_id));
                if human {
                    println!(
                        "{}: set up as {}.",
                        candidate.display_name, outcome.display_name
                    );
                }
                MachineSetupProvider {
                    provider: candidate.provider_id,
                    display_name: candidate.display_name,
                    status: "configured",
                    provider_version: Some(outcome.provider_version),
                    bot_name: Some(outcome.display_name),
                    bot_username: Some(outcome.bot_username),
                    detail: None,
                }
            }
            Err(error) => {
                // The integration phase is the provider's own install and
                // sign-in check; anything later is an Inline-side failure.
                let status = if phase.get() == "integration" {
                    "needs_setup"
                } else {
                    "failed"
                };
                let detail = reason(&*error);
                if human {
                    println!("{}: skipped. {detail}", candidate.display_name);
                }
                MachineSetupProvider {
                    provider: candidate.provider_id,
                    display_name: candidate.display_name,
                    status,
                    provider_version: None,
                    bot_name: None,
                    bot_username: None,
                    detail: Some(detail),
                }
            }
        };
        providers.push(entry);
    }

    let mut background_service = "not_started";
    let mut background_service_detail = None;
    if !configured.is_empty() {
        let loaded = load_account_at(paths.clone())?;
        let unchanged = before.is_some() && before == account_files_snapshot(&paths);
        let started = async {
            if unchanged && service::account_running_now(&loaded.paths, &loaded.secrets).await {
                // Nothing changed: leave running sessions alone. Start still
                // asks parked agents to retry now, without a restart.
                service::start_service(&loaded.paths, &loaded.account, &loaded.secrets).await?;
                Ok::<_, Box<dyn std::error::Error + Send + Sync>>("running")
            } else {
                if human {
                    println!("Starting the background bridge...");
                }
                service::install_service(&loaded.paths, &loaded.account)?;
                service::start_service(&loaded.paths, &loaded.account, &loaded.secrets).await?;
                Ok("restarted")
            }
        }
        .await;
        match started {
            Ok(state) => background_service = state,
            // The agents are configured; report the service problem with the
            // summary instead of ending setup on a bare error.
            Err(error) => {
                let detail = reason(&*error);
                for (index, _) in &configured {
                    providers[*index].status = "needs_attention";
                    providers[*index].detail = Some(detail.clone());
                }
                background_service_detail = Some(detail);
            }
        }
        // Agents start in parallel inside the service, so they are awaited
        // in parallel, each with the full budget.
        let installations = if background_service_detail.is_some() {
            Vec::new()
        } else {
            configured
                .iter()
                .map(|(index, installation_id)| {
                    let installation = loaded
                        .account
                        .providers
                        .iter()
                        .find(|installation| &installation.installation_id == installation_id);
                    (*index, installation)
                })
                .collect::<Vec<_>>()
        };
        let results =
            futures_util::future::join_all(installations.iter().map(|(_, installation)| async {
                let Some(installation) = installation else {
                    return Err(None);
                };
                service::wait_for_provider_ready_with_timeout(
                    &loaded.paths,
                    &loaded.account,
                    installation,
                    &loaded.secrets,
                    service::READY_TIMEOUT,
                )
                .await
                .map(|_| ())
                .map_err(|error| Some(reason(&*error)))
            }))
            .await;
        let mut any_ready = false;
        for ((index, _), result) in installations.iter().zip(results) {
            let entry = &mut providers[*index];
            match result {
                Ok(()) => {
                    entry.status = "ready";
                    any_ready = true;
                }
                Err(None) => {
                    entry.status = "failed";
                    entry.detail = Some("its configuration was not saved".to_string());
                }
                Err(Some(detail)) => {
                    entry.status = "needs_attention";
                    entry.detail = Some(detail);
                }
            }
        }
        // One service problem reads better once than once per agent.
        if !installations.is_empty()
            && !any_ready
            && !service::account_running_now(&loaded.paths, &loaded.secrets).await
        {
            background_service_detail = providers
                .iter()
                .find(|provider| provider.status == "needs_attention")
                .and_then(|provider| provider.detail.clone());
        }
    }

    let ready = providers
        .iter()
        .filter(|provider| provider.status == "ready")
        .count();
    let status = match (ready, configured.len()) {
        (_, 0) => "no_agents",
        (0, _) => "not_ready",
        (ready, configured) if ready == configured => "ready",
        _ => "partial",
    };
    let result = MachineSetupOutput {
        status,
        workspace: workspace.as_ref().map(|path| path.display().to_string()),
        background_service,
        background_service_detail,
        providers,
    };
    if json {
        output::print_json(&result, json_format)?;
    } else {
        print_summary(&result, workspace.as_deref());
    }
    // The summary already says what to do; exit non-zero so the installer
    // and scripts see that this computer isn't ready.
    if matches!(result.status, "no_agents" | "not_ready") {
        return Err(crate::errors::ReportedCliFailure.into());
    }
    Ok(())
}

fn print_summary(result: &MachineSetupOutput, workspace: Option<&std::path::Path>) {
    println!();
    let names_with = |status: &str| {
        result
            .providers
            .iter()
            .filter(|provider| provider.status == status)
            .map(|provider| provider.display_name)
            .collect::<Vec<_>>()
    };
    if result.status == "no_agents" {
        let all = result
            .providers
            .iter()
            .map(|provider| provider.display_name)
            .collect::<Vec<_>>();
        println!(
            "No coding agent is ready to connect here. Install and sign in to {}, then run `inline setup` again.",
            join_names(&all)
        );
        return;
    }
    if let Some(detail) = &result.background_service_detail {
        println!("The background bridge isn't answering: {detail}");
        println!("Check it with `inline bridge doctor`, then run `inline setup` again.");
    } else {
        for provider in &result.providers {
            if provider.status == "needs_attention" {
                println!(
                    "{} is set up but not answering yet: {}",
                    provider.display_name,
                    provider
                        .detail
                        .as_deref()
                        .unwrap_or("check `inline bridge doctor`")
                );
            }
        }
    }
    let ready = names_with("ready");
    if !ready.is_empty() {
        println!("Ready. Message {} in Inline.", join_names(&ready));
        println!("Only you can message them. Share one with: inline bots access grant");
    }
    let not_installed = names_with("not_installed");
    if !not_installed.is_empty() {
        println!(
            "Not installed here: {}. Install and sign in, then run `inline setup` again.",
            join_names(&not_installed)
        );
    }
    if let Some(workspace) = workspace {
        let label = if std::env::var_os("HOME").is_some_and(|home| workspace == home) {
            "your home folder".to_string()
        } else {
            workspace_label(workspace)
        };
        println!("Workspace: {label} (change with `inline setup --folder PATH`)");
    }
    if let Some(hint) = service::setup_lifecycle_hint() {
        println!("{hint}");
    }
}

/// An error's own message without the hint paragraph CLI errors append, so it
/// fits on the agent's line.
fn reason(error: &(dyn std::error::Error + 'static)) -> String {
    let text = error.to_string();
    let first = text.split("\n\n").next().unwrap_or_default().trim();
    crate::diagnostics::safe_text(first)
}

fn join_names(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [only] => (*only).to_string(),
        [first, second] => format!("{first} or {second}"),
        [rest @ .., last] => format!("{}, or {last}", rest.join(", ")),
    }
}

/// The account's saved configuration and credentials, to tell whether setup
/// changed anything the running service would need to reload.
fn account_files_snapshot(paths: &BridgePaths) -> Option<(Vec<u8>, Vec<u8>)> {
    Some((
        fs::read(&paths.config).ok()?,
        fs::read(&paths.secrets).ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::{join_names, reason};

    #[test]
    fn reasons_drop_the_hint_paragraph() {
        let error = crate::errors::CliError::provider_integration_failed(
            "OpenCode authentication probe failed: plugins did not finish activating",
        );
        assert_eq!(
            reason(&error),
            "OpenCode authentication probe failed: plugins did not finish activating"
        );
    }

    #[test]
    fn names_read_as_a_list() {
        assert_eq!(join_names(&["Codex"]), "Codex");
        assert_eq!(
            join_names(&["Codex", "Claude Code"]),
            "Codex or Claude Code"
        );
        assert_eq!(
            join_names(&["Codex", "Claude Code", "Amp"]),
            "Codex, Claude Code, or Amp"
        );
    }
}

//! Project selection and durable provider-bot provisioning.

use super::*;

pub(super) fn resolve_setup_workspace(
    explicit: Option<PathBuf>,
) -> Result<PathBuf, Box<dyn std::error::Error + Send + Sync>> {
    if let Some(path) = explicit {
        return validate_workspace_choice(canonical_workspace(&path)?);
    }

    let home = env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .or_else(|| env::var_os("USERPROFILE").filter(|value| !value.is_empty()))
        .map(PathBuf::from)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "user home directory not found; pass --folder /absolute/path",
            )
        })?;
    validate_workspace_choice(canonical_workspace(&home)?)
}

pub(super) fn validate_workspace_choice(
    path: PathBuf,
) -> Result<PathBuf, Box<dyn std::error::Error + Send + Sync>> {
    if path.parent().is_none() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "the filesystem root cannot be used as a bridge workspace",
        )
        .into());
    }
    Ok(path)
}

pub(super) fn workspace_label(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("project")
        .to_string()
}

/// "Mo's Codex · MacBook Pro" from the owner, the provider and the machine
/// ("Mo's MacBook Pro" names the owner once). An owner without a first name,
/// as after signing up in the terminal, gets "My Codex".
fn default_bot_name(first_name: Option<&str>, provider: &str, machine: &str) -> String {
    let machine = machine.trim();
    let machine = first_name
        .and_then(|first_name| {
            [
                format!("{first_name}'s "),
                format!("{first_name}\u{2019}s "),
            ]
            .iter()
            .find_map(|prefix| machine.strip_prefix(prefix.as_str()))
        })
        .unwrap_or(machine)
        .trim();
    let owner = first_name.map_or_else(|| "My".to_string(), |name| format!("{name}'s"));
    let name = if machine.is_empty() {
        format!("{owner} {provider}")
    } else {
        format!("{owner} {provider} \u{b7} {machine}")
    };
    name.chars().take(64).collect()
}

#[cfg(test)]
mod working_directory_tests {}

pub(super) async fn wait_for_control_shutdown(
    shutdown_rx: &mut Option<tokio::sync::watch::Receiver<bool>>,
) {
    let Some(shutdown_rx) = shutdown_rx else {
        std::future::pending::<()>().await;
        return;
    };
    loop {
        if *shutdown_rx.borrow() {
            return;
        }
        if shutdown_rx.changed().await.is_err() {
            return;
        }
    }
}

pub(super) async fn wait_for_termination() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let terminate = signal(SignalKind::terminate());
        match terminate {
            Ok(mut terminate) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = terminate.recv() => {}
                    _ = supervisor_gone() => {}
                }
            }
            Err(_) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = supervisor_gone() => {}
                }
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Set by the update supervisor on the `bridge run` it starts: its own pid.
pub(super) const SUPERVISOR_PID_ENV: &str = "INLINE_BRIDGE_SUPERVISOR_PID";
const SUPERVISOR_WATCH_INTERVAL: std::time::Duration = std::time::Duration::from_secs(2);

/// Completes when the supervisor that started this process is gone. A
/// supervisor killed outright can't stop its bridge, which would keep serving
/// unsupervised (no updates, no rollback) while the restarted supervisor's
/// bridge waits on standby. Exiting hands the account to that one. Never
/// completes for a process the supervisor didn't start directly.
#[cfg(unix)]
async fn supervisor_gone() {
    let supervisor = std::env::var(SUPERVISOR_PID_ENV)
        .ok()
        .and_then(|value| value.parse::<u32>().ok());
    match supervisor {
        Some(supervisor) if std::os::unix::process::parent_id() == supervisor => loop {
            tokio::time::sleep(SUPERVISOR_WATCH_INTERVAL).await;
            if std::os::unix::process::parent_id() != supervisor {
                eprintln!("The bridge supervisor stopped; handing the account to its replacement.");
                return;
            }
        },
        _ => std::future::pending().await,
    }
}

pub(super) struct ProvisionedBridge {
    pub(super) paths: BridgePaths,
    pub(super) account: AccountBridgeConfig,
    pub(super) secrets: AccountBridgeSecrets,
    pub(super) installation: ProviderInstallationConfig,
    pub(super) credentials: ProviderCredentials,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SetupAccountFile {
    Config,
    Secrets,
}

pub(super) fn setup_account_write_order(account_preexisted: bool) -> [SetupAccountFile; 2] {
    if account_preexisted {
        // A missing new credential is intentionally repairable by setup. An
        // extra credential for a config that was not committed is not.
        [SetupAccountFile::Config, SetupAccountFile::Secrets]
    } else {
        // On first install the config is the commit marker. An orphaned
        // secrets file is ignored when setup retries without a config.
        [SetupAccountFile::Secrets, SetupAccountFile::Config]
    }
}

pub(super) fn persist_setup_account_files(
    paths: &BridgePaths,
    account: &AccountBridgeConfig,
    secrets: &AccountBridgeSecrets,
    account_preexisted: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    for file in setup_account_write_order(account_preexisted) {
        match file {
            SetupAccountFile::Config => write_private_json(&paths.config, account)?,
            SetupAccountFile::Secrets => write_private_json(&paths.secrets, secrets)?,
        }
    }
    Ok(())
}

fn select_bridge_bot(
    bots: &[proto::User],
    saved_bot_user_id: Option<i64>,
    bot_username: &str,
) -> (Option<proto::User>, bool) {
    let selected = saved_bot_user_id
        .and_then(|saved_bot_user_id| bots.iter().find(|bot| bot.id == saved_bot_user_id))
        .or_else(|| {
            bots.iter()
                .find(|bot| bot.username.as_deref() == Some(bot_username))
        })
        .cloned();
    let replaces_saved_bot = saved_bot_user_id.is_some_and(|saved_bot_user_id| {
        selected
            .as_ref()
            .is_none_or(|bot| bot.id != saved_bot_user_id)
    });
    (selected, replaces_saved_bot)
}

pub(super) fn canonical_owner_dm_chat_id(
    result: &proto::GetChatResult,
    bot_user_id: i64,
) -> Result<i64, Box<dyn std::error::Error + Send + Sync>> {
    let chat = result.chat.as_ref().ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "GetChat returned no owner direct message",
        )
    })?;
    let chat_is_expected_dm = matches!(
        chat.peer_id.as_ref().and_then(|peer| peer.r#type.as_ref()),
        Some(proto::peer::Type::User(user)) if user.user_id == bot_user_id
    );
    let dialog_is_expected_dm = result.dialog.as_ref().is_some_and(|dialog| {
        dialog.chat_id == Some(chat.id)
            && matches!(
                dialog.peer.as_ref().and_then(|peer| peer.r#type.as_ref()),
                Some(proto::peer::Type::User(user)) if user.user_id == bot_user_id
            )
    });
    if chat.id <= 0 || !chat_is_expected_dm || !dialog_is_expected_dm {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "GetChat returned an invalid owner direct message",
        )
        .into());
    }
    Ok(chat.id)
}

/// How far a message's own date may trail the server's time (the server's
/// `CLIENT_SEND_DATE_MAX_PAST_MS`): it is the sender's clock, which may be slow.
const CLIENT_SEND_DATE_MAX_PAST_SECONDS: i64 = 2 * 60;

pub(super) async fn provision_dev_bot(
    config: &Config,
    owner: &mut crate::owner_session::OwnerSession,
    me: proto::User,
    provider: &ProviderProbe,
    workspace: &Path,
    requested_name: Option<&str>,
) -> Result<ProvisionedBridge, Box<dyn std::error::Error + Send + Sync>> {
    if me.id <= 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "owner id is invalid").into());
    }

    let requested_paths = BridgePaths::for_owner(config, me.id);
    ensure_private_dir(&requested_paths.root)?;
    let account_root = fs::canonicalize(&requested_paths.root)?;
    let paths = BridgePaths::from_root(
        account_root.clone(),
        account_root.join("bin").join("inline"),
    );
    // Setup performs a read/modify/write across both account files. Keep the
    // whole mutation serialized with the running bridge and other setup calls.
    let _account_mutation_lock = acquire_account_mutation_lock(&paths)?;
    let account_preexisted = paths.config.is_file();
    let (mut account, mut account_secrets) = if account_preexisted {
        let loaded = load_account_files(&paths)?;
        validate_account_for_setup(&loaded.0, &loaded.1)?;
        loaded
    } else {
        let legacy_paths = BridgePaths::legacy(config);
        if legacy_paths.config.is_file() {
            let (mut migrated, secrets) = load_account_files(&legacy_paths)?;
            if migrated.owner_user_id != me.id {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "the legacy bridge installation belongs to a different Inline user",
                )
                .into());
            }
            migrated.service_binary = paths.installed_binary.clone();
            (migrated, secrets)
        } else {
            let provider_path = default_provider_path();
            (
                AccountBridgeConfig {
                    version: ACCOUNT_CONFIG_VERSION,
                    owner_user_id: me.id,
                    host_installation_id: generate_host_installation_id(),
                    host_label: local_host_label(),
                    api_base_url: config.api_base_url.clone(),
                    realtime_url: config.realtime_url.clone(),
                    service_label: service::service_label(me.id, &config.data_dir),
                    service_binary: paths.installed_binary.clone(),
                    provider_path,
                    superseded_service_labels: Vec::new(),
                    operator_user_ids: vec![me.id],
                    owner_control_cursor_seeded: false,
                    providers: Vec::new(),
                },
                AccountBridgeSecrets {
                    version: ACCOUNT_SECRETS_VERSION,
                    owner_user_id: me.id,
                    control_token: generate_control_token(),
                    owner_auth: Some(owner.credential()?),
                    owner_token: String::new(),
                    providers: Vec::new(),
                },
            )
        }
    };
    if account.owner_user_id != me.id || account_secrets.owner_user_id != me.id {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "this bridge service belongs to a different Inline user",
        )
        .into());
    }
    if account.host_installation_id.trim().is_empty() {
        account.host_installation_id = generate_host_installation_id();
    }
    if account.host_label.trim().is_empty() {
        account.host_label = local_host_label();
    }
    account.version = ACCOUNT_CONFIG_VERSION;
    account.api_base_url = config.api_base_url.clone();
    account.realtime_url = config.realtime_url.clone();
    account.operator_user_ids.retain(|user_id| *user_id > 0);
    account.operator_user_ids.push(me.id);
    account.operator_user_ids.sort_unstable();
    account.operator_user_ids.dedup();
    adopt_service_identity(
        &mut account,
        service::service_label(me.id, &config.data_dir),
        paths.installed_binary.clone(),
    );
    account.provider_path = default_provider_path();
    account_secrets.version = ACCOUNT_SECRETS_VERSION;
    account_secrets.owner_auth = Some(owner.credential()?);
    account_secrets.owner_token.clear();
    if account_secrets.control_token.trim().is_empty() {
        account_secrets.control_token = generate_control_token();
    }

    let saved = account
        .providers
        .iter()
        .find(|installation| installation.provider_id == provider.provider_id)
        .cloned();
    let new_installation_id =
        provider_installation_id(provider.provider_id, &account.host_installation_id);
    let bot_username = saved
        .as_ref()
        .map(|saved| saved.bot_username.clone())
        .unwrap_or_else(|| {
            provider_bot_username(provider.provider_id, me.id, &account.host_installation_id)
        });
    // Taken before the bot is looked up or created: it can be written to from
    // then on, and setup still has several calls to make.
    let setup_started_at = inline_sdk::inline_protocol_estimated_server_unix_seconds();
    let bots = owner
        .call(proto::ListBotsInput {
            include_managed: None,
        })
        .await?
        .bots;
    let (bot, replaces_saved_bot) = select_bridge_bot(
        &bots,
        saved.as_ref().map(|saved| saved.bot_user_id),
        &bot_username,
    );

    let requested_name = requested_name
        .map(str::trim)
        .filter(|name| !name.is_empty());
    // A new bot is this machine's (one bot per machine per provider), so its
    // default name carries the machine.
    let default_name = || {
        let first_name = me
            .first_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty());
        default_bot_name(first_name, provider.display_name, &account.host_label)
    };
    let create_name = requested_name
        .map(str::to_owned)
        .or_else(|| {
            saved
                .as_ref()
                .map(|saved| saved.display_name.clone())
                .filter(|name| !name.is_empty())
        })
        .unwrap_or_else(default_name);

    let (mut bot, created_token) = match bot {
        Some(bot) => (bot, None),
        None => {
            let result = owner
                .call(proto::CreateBotInput {
                    name: create_name.clone(),
                    username: bot_username.clone(),
                    add_to_space: None,
                })
                .await?;
            let bot = result.bot.ok_or_else(|| {
                io::Error::new(io::ErrorKind::InvalidData, "CreateBot returned no bot")
            })?;
            (bot, Some(result.token))
        }
    };
    let created_now = created_token.is_some();
    // A bot made just now has no earlier messages to leave out.
    let accept_messages_after = if created_now {
        setup_started_at - CLIENT_SEND_DATE_MAX_PAST_SECONDS
    } else {
        setup_started_at
    };
    // Keep provider/workspace/session state under the same installation, but a
    // replacement bot must start with a new DM and a fresh realtime cursor.
    let retained_bot_state = saved.as_ref().filter(|_| !replaces_saved_bot);

    let legacy_complete_name = bot
        .last_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(|last_name| {
            let first_name = bot.first_name.as_deref().unwrap_or_default().trim();
            format!("{first_name} {last_name}").trim().to_string()
        });
    let normalized_name = requested_name
        .map(str::to_string)
        .or(legacy_complete_name)
        .or_else(|| created_token.is_some().then(|| create_name.clone()));
    if let Some(name) = normalized_name.as_deref()
        && (bot.first_name.as_deref().unwrap_or_default().trim() != name
            || bot
                .last_name
                .as_deref()
                .is_some_and(|last_name| !last_name.trim().is_empty()))
    {
        bot = owner
            .call(proto::UpdateBotProfileInput {
                bot_user_id: bot.id,
                name: Some(name.to_string()),
                photo_file_unique_id: None,
                username: None,
            })
            .await?
            .bot
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "UpdateBotProfile returned no bot",
                )
            })?;
    }
    let profile_asset = provider_profile_asset(provider.provider_id).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{} has no bundled profile asset", provider.provider_id),
        )
    })?;
    validate_provider_profile_asset(profile_asset)
        .map_err(|message| io::Error::new(io::ErrorKind::InvalidData, message))?;
    let profile_digest = provider_profile_asset_digest(profile_asset);
    let current_photo_file_unique_id = bot
        .profile_photo
        .as_ref()
        .and_then(|photo| photo.file_unique_id.as_deref())
        .map(str::to_string);
    let current_avatar_is_managed = saved.as_ref().is_some_and(|saved| {
        saved.managed_avatar_file_unique_id.as_deref() == current_photo_file_unique_id.as_deref()
            && saved.managed_avatar_file_unique_id.is_some()
    });
    let should_apply_default_avatar = current_photo_file_unique_id.is_none()
        || (current_avatar_is_managed
            && saved
                .as_ref()
                .and_then(|saved| saved.managed_avatar_digest.as_deref())
                != Some(profile_digest.as_str()));
    let (managed_avatar_digest, managed_avatar_file_unique_id) = if should_apply_default_avatar {
        let source_path = std::env::temp_dir().join(format!(
            "inline-bridge-avatar-{}-{}",
            std::process::id(),
            provider.provider_id,
        ));
        tokio::fs::write(&source_path, profile_asset.bytes).await?;
        let upload = owner
            .upload(inline_sdk::NativeUploadInput::new(
                &source_path,
                profile_asset.file_name,
                profile_asset.mime_type,
                proto::UploadKind::Photo,
            ))
            .await;
        let _ = tokio::fs::remove_file(source_path).await;
        let upload = upload?;
        bot = owner
            .call(proto::UpdateBotProfileInput {
                bot_user_id: bot.id,
                name: None,
                photo_file_unique_id: Some(upload.file_unique_id.clone()),
                username: None,
            })
            .await?
            .bot
            .ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "UpdateBotProfile returned no bot after avatar upload",
                )
            })?;
        (Some(profile_digest), Some(upload.file_unique_id))
    } else if current_avatar_is_managed {
        (
            saved
                .as_ref()
                .and_then(|saved| saved.managed_avatar_digest.clone()),
            current_photo_file_unique_id.clone(),
        )
    } else {
        (None, None)
    };
    sync_agent_command_catalog(owner, bot.id, provider.provider_id).await?;

    let stored_secret = saved.as_ref().and_then(|saved| {
        account_secrets
            .providers
            .iter()
            .find(|secret| secret.installation_id == saved.installation_id)
            .cloned()
    });
    let needs_bot_token = stored_secret
        .as_ref()
        .is_none_or(|secret| secret.bot_user_id != bot.id || secret.bot_token.trim().is_empty());
    let bot_token = if needs_bot_token {
        match created_token {
            Some(token) if !token.trim().is_empty() => token,
            _ => {
                owner
                    .call(proto::RevealBotTokenInput {
                        bot_user_id: bot.id,
                    })
                    .await?
                    .token
            }
        }
    } else {
        stored_secret
            .as_ref()
            .expect("validated stored bridge secret")
            .bot_token
            .clone()
    };
    if bot_token.trim().is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Inline returned an empty bridge bot token",
        )
        .into());
    }
    let credentials = ProviderCredentials {
        installation_id: saved
            .as_ref()
            .map(|saved| saved.installation_id.clone())
            .unwrap_or_else(|| new_installation_id.clone()),
        bot_user_id: bot.id,
        bot_token,
    };

    let saved_dm_chat_id = retained_bot_state.and_then(|saved| saved.dm_chat_id);
    let dm_result = owner
        .call(proto::GetChatInput {
            peer_id: Some(proto::InputPeer {
                r#type: Some(proto::input_peer::Type::User(proto::InputPeerUser {
                    user_id: bot.id,
                })),
            }),
            include_recent_messages: false,
        })
        .await?;
    let dm_chat_id = canonical_owner_dm_chat_id(&dm_result, bot.id)?;
    let owner_dm_repaired =
        saved_dm_chat_id.is_some_and(|saved_dm_chat_id| saved_dm_chat_id != dm_chat_id);

    let provider_path = default_provider_path();
    let installation = ProviderInstallationConfig {
        installation_id: saved
            .as_ref()
            .map(|saved| saved.installation_id.clone())
            .unwrap_or_else(|| new_installation_id.clone()),
        provider_id: provider.provider_id.to_string(),
        bot_user_id: bot.id,
        bot_username: bot
            .username
            .unwrap_or_else(|| bot_username.trim_start_matches('@').to_string()),
        dm_chat_id: Some(dm_chat_id),
        workspace: workspace.to_path_buf(),
        greeting_sent: retained_bot_state.is_some_and(|saved| saved.greeting_sent)
            && !owner_dm_repaired,
        accept_messages_after: retained_bot_state
            .map(|saved| saved.accept_messages_after)
            .filter(|timestamp| *timestamp > 0)
            .unwrap_or(accept_messages_after),
        // Nothing a bot made just now finds at its first start is history.
        initial_cursor_seeded: created_now
            || retained_bot_state.is_some_and(|saved| saved.initial_cursor_seeded),
        display_name: bot
            .first_name
            .as_deref()
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .unwrap_or(create_name),
        managed_avatar_digest,
        managed_avatar_file_unique_id,
        executable: provider.executable.clone(),
        provider_runtime: provider.provider_runtime.clone(),
        provider_path,
        state_dir: saved
            .as_ref()
            .map(|saved| saved.state_dir.clone())
            .unwrap_or_else(|| paths.root.join("providers").join(&new_installation_id)),
    };
    upsert_provider_identity(
        &mut account,
        &mut account_secrets,
        installation.clone(),
        credentials.clone(),
    )?;
    account_secrets.owner_auth = Some(owner.credential()?);
    account_secrets.owner_token.clear();
    account.provider_path = merged_provider_path(&account.providers, &default_provider_path());
    validate_account(&account, &account_secrets)?;
    ensure_private_dir(&installation.state_dir)?;
    let bridge_store = BridgeStore::open(&paths.provider_paths(&installation).bridge_db)?;
    let installation_id = InstallationId::new(installation.installation_id.clone())?;
    let selected_at = now_seconds();
    bridge_store.put_installation(&InstallationRecord {
        installation_id: installation_id.clone(),
        provider_id: ProviderId::new(installation.provider_id.clone())?,
        display_name: installation.display_name.clone(),
        created_at: selected_at,
        updated_at: selected_at,
    })?;
    let selected_workspace_id = workspace_id(workspace)?;
    bridge_store.select_workspace(
        &installation_id,
        &selected_workspace_id,
        workspace,
        selected_at,
    )?;
    bridge_store.bind_chat_workspace(
        &installation_id,
        dm_chat_id,
        &selected_workspace_id,
        selected_at,
    )?;
    persist_setup_account_files(&paths, &account, &account_secrets, account_preexisted)?;
    if owner_dm_repaired {
        crate::telemetry::report_bridge_owner_dm_event(
            provider.provider_id,
            "owner_dm_setup",
            "owner_dm_repaired",
        );
        log::warn!(
            target: "inline::bridge::trace",
            "phase=owner_dm_repaired provider_id={:?} source=setup",
            provider.provider_id,
        );
    }
    ensure_operator_user_config(&account)?;
    Ok(ProvisionedBridge {
        paths,
        account,
        secrets: account_secrets,
        installation,
        credentials,
    })
}

pub(super) fn agent_command_catalog(provider_id: &str) -> Vec<proto::BotCommand> {
    if provider_id == super::grok_bot::GROKBOT_PROVIDER_ID {
        return [
            ("help", "What this bridge does"),
            ("status", "Show the Grok Bot connection"),
            ("mirror", "Show messages you type in Grok here (on/off)"),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, (command, description))| proto::BotCommand {
            command: command.to_string(),
            description: description.to_string(),
            sort_order: i32::try_from(index).ok(),
            args_hint: None,
        })
        .collect();
    }
    if provider_id == super::muse::MUSE_PROVIDER_ID {
        return [
            ("help", "What this bridge does"),
            ("status", "Show the Muse connection"),
            ("mirror", "Show messages you type in Muse here (on/off)"),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, (command, description))| proto::BotCommand {
            command: command.to_string(),
            description: description.to_string(),
            sort_order: i32::try_from(index).ok(),
            args_hint: None,
        })
        .collect();
    }
    if provider_id == super::dots::DOTS_PROVIDER_ID {
        return [
            ("help", "What this bridge does"),
            ("status", "Show the ChatGPT connection"),
            ("mirror", "Show messages you type in ChatGPT here (on/off)"),
            ("share", "Share your Dot; for now it only answers you"),
        ]
        .into_iter()
        .enumerate()
        .map(|(index, (command, description))| proto::BotCommand {
            command: command.to_string(),
            description: description.to_string(),
            sort_order: i32::try_from(index).ok(),
            args_hint: None,
        })
        .collect();
    }
    // Only what the bridge answers (`help_text` in `v2/runtime.rs`); the
    // agent's own commands work as typed, and its skills are added after.
    let native = matches!(provider_id, "codex" | "claude" | "opencode");
    let mut commands = vec![
        ("help", "Show what I answer to"),
        ("status", "Show what I'm doing, my model and folder"),
    ];
    if matches!(provider_id, "codex" | "claude") {
        commands.push((
            "sessions",
            if provider_id == "codex" {
                "Open a Codex session from this computer here"
            } else {
                "Open a Claude session from this computer here"
            },
        ));
    }
    commands.push(("new", "Start a new thread with a fresh session"));
    if native {
        commands.push(("fork", "Continue this conversation in a new thread"));
        commands.push(("btw", "Ask a side question in a new thread"));
    }
    commands.extend([
        ("stop", "Stop the current turn"),
        ("queue", "Run a message after the current turn"),
        ("model", "Show or choose the model"),
        ("reasoning", "Show or choose reasoning effort"),
        ("permissions", "Show or choose the permission mode"),
        ("compact", "Shrink this session's context"),
    ]);
    // Only Claude can; typed to another, the bridge says what does it there.
    if provider_id == "claude" {
        commands.push(("clear", "Start fresh here without reverting files"));
    }
    match provider_id {
        "codex" => commands.extend([
            ("plan", "Codex plan mode; /plan off to leave"),
            ("review", "Have Codex review your changes"),
        ]),
        "claude" => commands.extend([
            ("plan", "Claude plan mode"),
            ("undo", "Undo the last turn's file changes"),
        ]),
        "opencode" => commands.extend([
            ("plan", "OpenCode's plan agent; /plan off to leave"),
            ("undo", "Undo the last turn, files and conversation"),
        ]),
        _ => {}
    }
    commands.extend([
        ("follow", "Answer every message in this thread"),
        ("unfollow", "Answer only mentions and replies here"),
        ("share", "Let someone else use this agent"),
        ("unshare", "Stop sharing this agent with someone"),
    ]);
    if matches!(provider_id, "codex" | "claude") {
        commands.push(("login", "Sign this agent in on its computer"));
    }
    commands.push(("release", "Close this session, keeping its history"));
    if native {
        commands.push(("terminal", "Continue this session in a terminal"));
    }
    commands
        .into_iter()
        .enumerate()
        .map(|(index, (command, description))| proto::BotCommand {
            command: command.to_string(),
            description: description.to_string(),
            sort_order: i32::try_from(index).ok(),
            args_hint: agent_command_args_hint(command).map(str::to_owned),
        })
        .collect()
}

/// The placeholder apps show after a command. `<…>` is required, so apps insert the command
/// rather than sending it bare; `[…]` is optional. Commands without one send on selection.
fn agent_command_args_hint(command: &str) -> Option<&'static str> {
    Some(match command {
        "sessions" => "[words in its title]",
        "new" => "[task]",
        "fork" => "[message]",
        "btw" => "<question>",
        "queue" => "<instruction>",
        "model" => "[model]",
        "reasoning" => "[effort]",
        "permissions" => "[mode]",
        "plan" => "[off]",
        "review" => "[branch or what to look at]",
        "share" | "unshare" => "[@person]",
        _ => return None,
    })
}

async fn sync_agent_command_catalog(
    owner: &mut crate::owner_session::OwnerSession,
    bot_user_id: i64,
    provider_id: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let commands = agent_command_catalog(provider_id);
    let result = owner
        .call(proto::SetBotCommandsInput {
            bot_user_id,
            commands: commands.clone(),
        })
        .await?;
    if result.commands != commands {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Inline returned a different coding-agent command catalog",
        )
        .into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicI64, Ordering};

    use futures_util::{SinkExt, StreamExt};
    use prost::Message as _;
    use tokio_tungstenite::tungstenite::Message as WsMessage;

    #[test]
    fn new_bots_are_named_for_their_machine() {
        assert_eq!(
            default_bot_name(Some("Mo"), "Codex", "Mo's MacBook Pro"),
            "Mo's Codex \u{b7} MacBook Pro"
        );
        assert_eq!(
            default_bot_name(Some("Mo"), "Claude", "Mo\u{2019}s Mac mini"),
            "Mo's Claude \u{b7} Mac mini"
        );
        assert_eq!(
            default_bot_name(Some("Mo"), "Codex", "devbox"),
            "Mo's Codex \u{b7} devbox"
        );
        assert_eq!(default_bot_name(Some("Mo"), "Codex", "  "), "Mo's Codex");
        assert_eq!(
            default_bot_name(None, "Codex", "Mo's MacBook Air"),
            "My Codex \u{b7} Mo's MacBook Air"
        );
        assert_eq!(default_bot_name(None, "Claude", ""), "My Claude");
    }

    fn bot(id: i64, username: &str) -> proto::User {
        proto::User {
            id,
            username: Some(username.to_string()),
            ..Default::default()
        }
    }

    #[test]
    fn bridge_bot_selection_reuses_the_saved_identity() {
        let bots = vec![bot(42, "saved_bot"), bot(84, "other_bot")];

        let (selected, replaces_saved_bot) = select_bridge_bot(&bots, Some(42), "saved_bot");

        assert_eq!(selected.map(|bot| bot.id), Some(42));
        assert!(!replaces_saved_bot);
    }

    #[test]
    fn bridge_bot_selection_adopts_an_owner_recreated_bot_by_username() {
        let bots = vec![bot(84, "saved_bot")];

        let (selected, replaces_saved_bot) = select_bridge_bot(&bots, Some(42), "saved_bot");

        assert_eq!(selected.map(|bot| bot.id), Some(84));
        assert!(replaces_saved_bot);
    }

    #[test]
    fn bridge_bot_selection_allows_setup_to_recreate_a_deleted_bot() {
        let (selected, replaces_saved_bot) = select_bridge_bot(&[], Some(42), "saved_bot");

        assert!(selected.is_none());
        assert!(replaces_saved_bot);
    }

    fn inline_time() -> i64 {
        inline_sdk::inline_protocol_estimated_server_unix_seconds()
    }

    /// Stands in for Inline while setup runs. Someone writes to the bot as
    /// soon as it is there, at the time noted in `written_at`, and the last
    /// call is answered at least a second after that.
    async fn inline_with_someone_waiting(
        listener: tokio::net::TcpListener,
        written_at: Arc<AtomicI64>,
    ) {
        use proto::{client_message, rpc_call, rpc_result, server_protocol_message as server};

        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        let mut made: Option<proto::User> = None;
        let mut answers = 0;
        while let Some(Ok(frame)) = socket.next().await {
            let WsMessage::Binary(bytes) = frame else {
                continue;
            };
            let request = proto::ClientMessage::decode(&*bytes).unwrap();
            let body = match request.body {
                Some(client_message::Body::ConnectionInit(_)) => {
                    server::Body::ConnectionOpen(proto::ConnectionOpen::default())
                }
                Some(client_message::Body::RpcCall(call)) => {
                    let result = match call.input.unwrap() {
                        rpc_call::Input::ListBots(_) => {
                            if made.is_some() {
                                written_at.store(inline_time(), Ordering::SeqCst);
                            }
                            rpc_result::Result::ListBots(proto::ListBotsResult {
                                bots: made.iter().cloned().collect(),
                            })
                        }
                        rpc_call::Input::CreateBot(input) => {
                            made = Some(proto::User {
                                first_name: Some(input.name),
                                // It has a picture, so setup uploads none.
                                profile_photo: Some(proto::UserProfilePhoto {
                                    file_unique_id: Some("picture".to_owned()),
                                    ..Default::default()
                                }),
                                ..bot(42, &input.username)
                            });
                            written_at.store(inline_time(), Ordering::SeqCst);
                            rpc_result::Result::CreateBot(proto::CreateBotResult {
                                bot: made.clone(),
                                token: "bot-token".to_owned(),
                            })
                        }
                        rpc_call::Input::SetBotCommands(input) => {
                            rpc_result::Result::SetBotCommands(proto::SetBotCommandsResult {
                                commands: input.commands,
                            })
                        }
                        rpc_call::Input::RevealBotToken(_) => {
                            rpc_result::Result::RevealBotToken(proto::RevealBotTokenResult {
                                token: "bot-token".to_owned(),
                            })
                        }
                        rpc_call::Input::GetChat(_) => {
                            while inline_time() <= written_at.load(Ordering::SeqCst) {
                                tokio::time::sleep(Duration::from_millis(20)).await;
                            }
                            let peer = Some(proto::Peer {
                                r#type: Some(proto::peer::Type::User(proto::PeerUser {
                                    user_id: 42,
                                })),
                            });
                            rpc_result::Result::GetChat(proto::GetChatResult {
                                chat: Some(proto::Chat {
                                    id: 706,
                                    peer_id: peer.clone(),
                                    ..Default::default()
                                }),
                                dialog: Some(proto::Dialog {
                                    chat_id: Some(706),
                                    peer,
                                    ..Default::default()
                                }),
                                ..Default::default()
                            })
                        }
                        other => panic!("setup made a call this test doesn't answer: {other:?}"),
                    };
                    server::Body::RpcResult(proto::RpcResult {
                        req_msg_id: request.id,
                        result: Some(result),
                    })
                }
                _ => continue,
            };
            answers += 1;
            let answer = proto::ServerProtocolMessage {
                id: answers,
                body: Some(body),
            };
            socket
                .send(WsMessage::Binary(answer.encode_to_vec().into()))
                .await
                .unwrap();
        }
    }

    /// Stands in for Inline when a bot connects. Its one chat holds messages
    /// with these `dates`. The chat is named right after the sign-in, before
    /// the bot's first question is answered, and the answer names none.
    async fn inline_with_a_chat(listener: tokio::net::TcpListener, dates: Vec<i64>) {
        use proto::{client_message, rpc_call, rpc_result, server_protocol_message as server};

        let peer = Some(proto::Peer {
            r#type: Some(proto::peer::Type::Chat(proto::PeerChat { chat_id: 706 })),
        });
        let written: Vec<proto::Update> = (1_i32..)
            .zip(dates)
            .map(|(seq, date)| proto::Update {
                seq: Some(seq),
                date: Some(date),
                update: Some(proto::update::Update::NewMessage(proto::UpdateNewMessage {
                    message: Some(proto::Message {
                        id: i64::from(seq),
                        from_id: 7,
                        chat_id: 706,
                        peer_id: peer.clone(),
                        message: Some("hi".to_owned()),
                        date,
                        ..Default::default()
                    }),
                })),
            })
            .collect();
        let named = proto::Update {
            update: Some(proto::update::Update::ChatHasNewUpdates(
                proto::UpdateChatHasNewUpdates {
                    chat_id: 706,
                    update_seq: written.len() as i32,
                    peer_id: peer,
                },
            )),
            ..Default::default()
        };

        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        let mut answers = 0;
        while let Some(Ok(frame)) = socket.next().await {
            let WsMessage::Binary(bytes) = frame else {
                continue;
            };
            let request = proto::ClientMessage::decode(&*bytes).unwrap();
            let bodies = match request.body {
                Some(client_message::Body::ConnectionInit(_)) => vec![
                    server::Body::ConnectionOpen(proto::ConnectionOpen::default()),
                    server::Body::Message(proto::ServerMessage {
                        payload: Some(proto::server_message::Payload::Update(
                            proto::UpdatesPayload {
                                updates: vec![named.clone()],
                            },
                        )),
                    }),
                ],
                Some(client_message::Body::RpcCall(call)) => {
                    let result = match call.input.unwrap() {
                        rpc_call::Input::GetUpdatesState(_) => {
                            rpc_result::Result::GetUpdatesState(proto::GetUpdatesStateResult {
                                date: inline_time(),
                                updates_found: Some(false),
                                seq: Some(0),
                            })
                        }
                        rpc_call::Input::GetUpdates(input) => {
                            let start = input.start_seq as usize;
                            let of_the_chat = matches!(
                                input.bucket.and_then(|bucket| bucket.r#type),
                                Some(proto::update_bucket::Type::Chat(_))
                            );
                            let (updates, seq) = if of_the_chat {
                                (written[start..].to_vec(), written.len() as i64)
                            } else {
                                (Vec::new(), 0)
                            };
                            let result_type = if updates.is_empty() {
                                proto::get_updates_result::ResultType::Empty
                            } else {
                                proto::get_updates_result::ResultType::Slice
                            };
                            rpc_result::Result::GetUpdates(proto::GetUpdatesResult {
                                updates,
                                seq,
                                date: inline_time(),
                                r#final: Some(true),
                                result_type: result_type as i32,
                                ..Default::default()
                            })
                        }
                        _ => rpc_result::Result::GetMe(proto::GetMeResult::default()),
                    };
                    vec![server::Body::RpcResult(proto::RpcResult {
                        req_msg_id: request.id,
                        result: Some(result),
                    })]
                }
                _ => continue,
            };
            for body in bodies {
                answers += 1;
                let answer = proto::ServerProtocolMessage {
                    id: answers,
                    body: Some(body),
                };
                socket
                    .send(WsMessage::Binary(answer.encode_to_vec().into()))
                    .await
                    .unwrap();
            }
        }
    }

    /// The dates of the messages the agent is handed at this bot's first
    /// start, out of those in its chat. Nobody writes again. It connects and
    /// leaves out older messages as the bridge does.
    async fn handed_on_at_first_start(
        installation: &ProviderInstallationConfig,
        dates: Vec<i64>,
    ) -> Vec<i64> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let backend = SdkBackend::builder()
            .api_base_url("http://127.0.0.1:1/v1")
            .realtime_url(format!("ws://{}/realtime", listener.local_addr().unwrap()))
            .store(SqliteStore::open_in_memory().unwrap())
            .build()
            .unwrap();
        let inline = tokio::spawn(inline_with_a_chat(listener, dates));
        let bot = InlineClient::builder().backend(backend).build().spawn();
        let mut events = bot.take_lossless_events().unwrap();
        let mut request = ConnectRequest::new(AuthCredential::AccessToken {
            token: AuthToken::try_new("bot-token").unwrap(),
        })
        .with_account_namespace("bot");
        if !installation.initial_cursor_seeded {
            request = request.start_after_current();
        }
        bot.connect(request).await.unwrap();

        let mut handed_on = Vec::new();
        while let Ok(Some(delivery)) =
            tokio::time::timeout(Duration::from_secs(2), events.recv_delivery()).await
        {
            if let ClientEvent::MessageStored { message } = delivery.event()
                && message.timestamp >= installation.accept_messages_after
            {
                handed_on.push(message.timestamp);
            }
            delivery.ack().await.unwrap();
        }
        bot.shutdown().await.unwrap();
        inline.abort();
        handed_on
    }

    #[tokio::test]
    async fn a_message_written_while_setup_runs_is_accepted() {
        // Setup also writes the person's own settings, in their home folder.
        // So the test runs itself again with an empty folder as the home.
        const OWN_HOME: &str = "INLINE_SETUP_TEST_HOME";
        let Some(home) = env::var_os(OWN_HOME) else {
            let home = tempfile::tempdir().unwrap();
            let run = Command::new(env::current_exe().unwrap())
                .arg("a_message_written_while_setup_runs_is_accepted")
                .env("HOME", home.path())
                .env(OWN_HOME, home.path())
                .output()
                .unwrap();
            let said = String::from_utf8_lossy(&run.stdout);
            assert!(run.status.success(), "{said}");
            assert!(said.contains("1 passed"), "{said}");
            assert!(home.path().join(".inline/config.toml").is_file());
            return;
        };

        // This computer's clock is ten minutes ahead of Inline's.
        inline_sdk::set_inline_protocol_server_time_offset_millis(Some(-10 * 60 * 1000));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let workspace = fs::canonicalize(home).unwrap();
        let config = Config {
            api_base_url: "http://127.0.0.1:1/v1".to_owned(),
            realtime_url: format!("ws://{}/realtime", listener.local_addr().unwrap()),
            data_dir: workspace.join("data"),
            secrets_path: workspace.join("secrets.json"),
            state_path: workspace.join("state.json"),
            release_manifest_url: None,
            release_install_url: None,
        };
        let provider = ProviderProbe {
            provider_id: "claude",
            display_name: "Claude",
            executable: workspace.join("claude"),
            provider_runtime: None,
            version: "1".to_owned(),
        };
        let written_at = Arc::new(AtomicI64::new(0));
        let inline = tokio::spawn(inline_with_someone_waiting(listener, written_at.clone()));
        let mut owner = crate::owner_session::OwnerSession::connect(
            &config,
            AuthCredential::AccessToken {
                token: AuthToken::try_new("person-token").unwrap(),
            },
        )
        .await
        .unwrap();
        let mut set_up = async || {
            let me = proto::User {
                id: 7,
                ..Default::default()
            };
            provision_dev_bot(&config, &mut owner, me, &provider, &workspace, None)
                .await
                .unwrap()
        };

        // A bot setup makes. Its first message may come from a phone whose
        // clock is a minute slow.
        let started_at = inline_time();
        let made = set_up().await;
        let accepted_from = made.installation.accept_messages_after;
        assert!(accepted_from <= written_at.load(Ordering::SeqCst));
        assert!(accepted_from <= started_at - 60);
        assert!(accepted_from >= started_at - 120);
        let hi = written_at.load(Ordering::SeqCst);
        assert_eq!(
            handed_on_at_first_start(&made.installation, vec![hi]).await,
            [hi]
        );

        // A bot that was there already, with no time saved for it. What was
        // written to it before setup stays out.
        let mut account = made.account;
        account.providers[0].accept_messages_after = 0;
        write_private_json(&made.paths.config, &account).unwrap();
        let started_at = inline_time();
        let found = set_up().await;
        let accepted_from = found.installation.accept_messages_after;
        assert_eq!(found.installation.bot_user_id, 42);
        assert!(accepted_from <= written_at.load(Ordering::SeqCst));
        assert!(accepted_from >= started_at);
        assert!(found.installation.initial_cursor_seeded);

        // A saved time stays as it is.
        let again = set_up().await;
        assert_eq!(again.installation.accept_messages_after, accepted_from);

        // A bot found by its name after the saved one is gone. What was
        // written to it before setup isn't handed on.
        let (mut account, mut secrets) = (again.account, again.secrets);
        account.providers[0].bot_user_id = 41;
        secrets.providers[0].bot_user_id = 41;
        write_private_json(&again.paths.config, &account).unwrap();
        write_private_json(&again.paths.secrets, &secrets).unwrap();
        let earlier = inline_time() - 60;
        let found = set_up().await;
        assert_eq!(found.installation.bot_user_id, 42);
        assert!(!found.installation.initial_cursor_seeded);
        let handed_on = handed_on_at_first_start(&found.installation, vec![earlier]).await;
        assert!(handed_on.is_empty(), "{handed_on:?}");
        let again = set_up().await;
        assert!(!again.installation.initial_cursor_seeded);

        drop(owner);
        inline.await.unwrap();
    }

    #[test]
    fn canonical_owner_dm_requires_the_requested_user_peer() {
        let expected_peer = proto::Peer {
            r#type: Some(proto::peer::Type::User(proto::PeerUser { user_id: 42 })),
        };
        let valid = proto::GetChatResult {
            chat: Some(proto::Chat {
                id: 706,
                peer_id: Some(expected_peer.clone()),
                ..Default::default()
            }),
            dialog: Some(proto::Dialog {
                chat_id: Some(706),
                peer: Some(expected_peer),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(canonical_owner_dm_chat_id(&valid, 42).unwrap(), 706);

        let thread_peer = proto::Peer {
            r#type: Some(proto::peer::Type::Chat(proto::PeerChat { chat_id: 6865 })),
        };
        let thread = proto::GetChatResult {
            chat: Some(proto::Chat {
                id: 6865,
                peer_id: Some(thread_peer.clone()),
                ..Default::default()
            }),
            dialog: Some(proto::Dialog {
                chat_id: Some(6865),
                peer: Some(thread_peer),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(canonical_owner_dm_chat_id(&thread, 42).is_err());
    }

    #[test]
    fn command_catalog_hints_arguments() {
        let catalog = agent_command_catalog("claude");
        let hint = |name: &str| {
            catalog
                .iter()
                .find(|command| command.command == name)
                .and_then(|command| command.args_hint.clone())
        };
        assert_eq!(hint("queue").as_deref(), Some("<instruction>"));
        assert_eq!(hint("model").as_deref(), Some("[model]"));
        assert_eq!(hint("status"), None);
        assert!(
            catalog
                .iter()
                .filter_map(|command| command.args_hint.as_deref())
                .all(|hint| hint.len() <= 64)
        );
    }

    #[test]
    fn the_menu_offers_only_commands_the_bridge_answers() {
        for provider in [
            "codex",
            "claude",
            "opencode",
            "amp",
            "antigravity",
            "pi",
            "grok",
        ] {
            let names = agent_command_catalog(provider)
                .into_iter()
                .map(|command| command.command)
                .collect::<Vec<_>>();
            for name in &names {
                assert!(
                    super::super::v2::runtime::INLINE_COMMANDS.contains(&name.as_str()),
                    "{provider} offers /{name}"
                );
            }
            assert_eq!(
                names.iter().any(|name| name == "sessions"),
                matches!(provider, "codex" | "claude"),
                "{provider}"
            );
        }
    }
}

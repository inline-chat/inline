//! Folder registration for `inline bridge workspace add`.

use super::*;

/// Registers a workspace without a running endpoint. This powers the local
/// CLI escape hatch and deliberately uses the same validation/registration
/// path as the macOS endpoint.
pub(super) fn register_workspace(
    paths: &BridgePaths,
    account: &AccountBridgeConfig,
    host_installation_id: &str,
    bot_user_id: i64,
    path: PathBuf,
) -> Result<inline_agent_bridge::WorkspaceRecord, Box<dyn std::error::Error + Send + Sync>> {
    if account.host_installation_id != host_installation_id {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "workspace request is for a different bridge host",
        )
        .into());
    }
    let provider = account
        .providers
        .iter()
        .find(|candidate| candidate.bot_user_id == bot_user_id)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "workspace request does not match a configured agent bot",
            )
        })?;
    let canonical = validate_workspace_choice(canonical_workspace(&path)?)?;
    let installation_id = InstallationId::new(provider.installation_id.clone())?;
    let workspace_id = workspace_id(&canonical)?;
    let store = BridgeStore::open(paths.provider_paths(provider).bridge_db)?;
    let now = now_seconds();
    store.put_installation(&InstallationRecord {
        installation_id: installation_id.clone(),
        provider_id: ProviderId::new(provider.provider_id.clone())?,
        display_name: provider.display_name.clone(),
        created_at: now,
        updated_at: now,
    })?;
    Ok(store.select_workspace(&installation_id, &workspace_id, &canonical, now_seconds())?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn account() -> AccountBridgeConfig {
        AccountBridgeConfig {
            version: ACCOUNT_CONFIG_VERSION,
            owner_user_id: 7,
            host_installation_id: "host-123".to_string(),
            host_label: "Mo's Mac".to_string(),
            api_base_url: "https://api.inline.chat".to_string(),
            realtime_url: "wss://api.inline.chat".to_string(),
            service_label: "test".to_string(),
            service_binary: PathBuf::from("/tmp/inline"),
            provider_path: String::new(),
            superseded_service_labels: Vec::new(),
            operator_user_ids: vec![7],
            owner_control_cursor_seeded: true,
            providers: vec![ProviderInstallationConfig {
                installation_id: "codex-7".to_string(),
                provider_id: "codex".to_string(),
                bot_user_id: 17,
                bot_username: "mo_codex".to_string(),
                dm_chat_id: Some(1),
                workspace: PathBuf::from("/tmp"),
                greeting_sent: true,
                accept_messages_after: 0,
                initial_cursor_seeded: true,
                display_name: "Mo's Codex".to_string(),
                managed_avatar_digest: None,
                managed_avatar_file_unique_id: None,
                executable: PathBuf::from("/bin/true"),
                provider_runtime: None,
                provider_path: String::new(),
                state_dir: PathBuf::from("unused"),
            }],
        }
    }

    #[test]
    fn registration_requires_exact_host_bot_and_provider_mapping() {
        let directory = tempdir().expect("tempdir");
        let root = directory.path().join("bridge");
        let paths = BridgePaths::from_root(root.clone(), root.join("bin/inline"));
        let mut account = account();
        account.providers[0].state_dir = root.join("providers/codex");
        ensure_private_dir(&account.providers[0].state_dir).expect("state dir");
        let project = directory.path().join("project");
        fs::create_dir(&project).expect("project");

        let registered = register_workspace(&paths, &account, "host-123", 17, project)
            .expect("exact mapping registers");
        assert!(registered.workspace_id.as_str().starts_with("workspace-"));
        assert!(
            register_workspace(
                &paths,
                &account,
                "other-host",
                17,
                directory.path().to_path_buf(),
            )
            .is_err()
        );
        assert!(
            register_workspace(
                &paths,
                &account,
                "host-123",
                18,
                directory.path().to_path_buf(),
            )
            .is_err()
        );
    }

    #[test]
    fn root_is_not_valid_but_home_is_a_valid_workspace_choice() {
        assert!(validate_workspace_choice(PathBuf::from("/")).is_err());
        if let Some(home) = env::var_os("HOME")
            && let Ok(home) = fs::canonicalize(home)
        {
            assert_eq!(validate_workspace_choice(home.clone()).unwrap(), home);
        }
    }
}

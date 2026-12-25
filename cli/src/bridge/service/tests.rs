use super::super::{BridgeNotice, FailureClass};
use super::*;

#[cfg(unix)]
#[tokio::test]
async fn control_reads_complete_responses_from_fast_closing_peers() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let root = tempfile::tempdir().unwrap();
    let paths = BridgePaths::from_root(root.path().to_path_buf(), root.path().join("inline"));
    let secrets = AccountBridgeSecrets {
        version: 2,
        owner_user_id: 42,
        control_token: "test-control".into(),
        owner_auth: None,
        owner_token: String::new(),
        providers: vec![],
    };
    let listener = tokio::net::UnixListener::bind(&paths.control_socket).unwrap();
    let server = tokio::spawn(async move {
        for _ in 0..100 {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut request = String::new();
            BufReader::new(read).read_line(&mut request).await.unwrap();
            write.write_all(b"{\"version\":1,\"status\":\"running\",\"processId\":42,\"inlineConnected\":true,\"providerReady\":true,\"detail\":null}\n").await.unwrap();
            // Drop immediately after writing, as the real control handler does.
        }
    });
    for _ in 0..100 {
        let response = control_request(&paths, &secrets, ControlCommand::Status)
            .await
            .unwrap();
        assert_eq!(response.process_id, 42);
        assert_eq!(response.status, "running");
    }
    server.await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn refresh_busy_and_lost_response_cancel_drain_without_shutdown() {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    for first_response in [Some("waiting_for_idle"), None] {
        let root = tempfile::tempdir().unwrap();
        let paths = BridgePaths::from_root(root.path().to_path_buf(), root.path().join("inline"));
        let secrets = AccountBridgeSecrets {
            version: 2,
            owner_user_id: 42,
            control_token: "test-control".into(),
            owner_auth: None,
            owner_token: String::new(),
            providers: vec![],
        };
        let listener = tokio::net::UnixListener::bind(&paths.control_socket).unwrap();
        let server = tokio::spawn(async move {
            let mut commands = vec![];
            for response in [first_response, Some("running")] {
                let (stream, _) = listener.accept().await.unwrap();
                let (read, mut write) = stream.into_split();
                let mut request = String::new();
                BufReader::new(read).read_line(&mut request).await.unwrap();
                let request: serde_json::Value = serde_json::from_str(&request).unwrap();
                assert_eq!(request["token"], "test-control");
                commands.push(request["command"].as_str().unwrap().to_string());
                if let Some(status) = response {
                    let response = serde_json::json!({"version":1,"status":status,"processId":42,"inlineConnected":true,"providerReady":true,"detail":null,"cliVersion":"0.7.19-alpha.9"});
                    let mut bytes = serde_json::to_vec(&response).unwrap();
                    bytes.push(b'\n');
                    write.write_all(&bytes).await.unwrap();
                }
            }
            commands
        });
        let result = prepare_idle_refresh(&paths, &secrets).await;
        if first_response.is_some() {
            assert!(result.unwrap().is_none());
        } else {
            assert!(result.is_err());
        }
        assert_eq!(server.await.unwrap(), ["prepare_update", "cancel_update"]);
        assert!(!paths.installed_binary.exists());
    }
}

fn fixture() -> (AccountBridgeConfig, ProviderInstallationConfig, BridgePaths) {
    let root = PathBuf::from("/tmp/Inline & Bridge/accounts/42");
    let provider = ProviderInstallationConfig {
        installation_id: "codex".to_string(),
        provider_id: "codex".to_string(),
        bot_user_id: 84,
        bot_username: "mo_codex_bot".to_string(),
        dm_chat_id: Some(12),
        workspace: PathBuf::from("/tmp/A <Project>"),
        greeting_sent: false,
        accept_messages_after: 1,
        initial_cursor_seeded: true,
        display_name: "Mo's Codex".to_string(),
        managed_avatar_digest: None,
        managed_avatar_file_unique_id: None,
        executable: PathBuf::from("/opt/homebrew/bin/codex"),
        provider_runtime: None,
        provider_path: "/opt/homebrew/bin:/usr/bin:/bin".to_string(),
        state_dir: root.join("providers/codex"),
    };
    (
        AccountBridgeConfig {
            version: 4,
            owner_user_id: 42,
            host_installation_id: "host-test".to_string(),
            host_label: "Test Mac".to_string(),
            api_base_url: "http://localhost:8000/v1".to_string(),
            realtime_url: "ws://localhost:8000/realtime".to_string(),
            service_label: service_label(
                42,
                &crate::config::default_data_dir(cfg!(debug_assertions)),
            ),
            service_binary: PathBuf::from("/tmp/Inline & Bridge/bin/inline"),
            provider_path: "/opt/homebrew/bin:/usr/bin:/bin".to_string(),
            superseded_service_labels: Vec::new(),
            operator_user_ids: vec![42],
            owner_control_cursor_seeded: true,
            providers: vec![provider.clone()],
        },
        provider,
        BridgePaths {
            root: root.clone(),
            config: root.join("config.json"),
            secrets: root.join("secrets.json"),
            instance_lock: root.join("bridge.lock"),
            control_socket: root.join("control.sock"),
            owner_client_db: root.join("owner-client.sqlite"),
            logs_dir: root.join("logs"),
            stdout_log: root.join("logs/bridge.log"),
            stderr_log: root.join("logs/bridge.error.log"),
            installed_binary: PathBuf::from("/tmp/Inline & Bridge/bin/inline"),
        },
    )
}

#[test]
fn launch_agent_uses_single_absolute_arguments_and_escapes_xml() {
    let (account, _, paths) = fixture();
    let plist = render_launch_agent_plist(&account, &paths, false).unwrap();
    assert!(plist.contains("/tmp/Inline &amp; Bridge/bin/inline"));
    assert!(plist.contains("/tmp/Inline &amp; Bridge/accounts/42"));
    assert!(plist.contains("<string>bridge</string>"));
    assert!(plist.contains("<string>run</string>"));
    assert!(plist.contains("<key>ProcessType</key>\n  <string>Standard</string>"));
    assert!(!plist.contains("sh -c"));
    assert!(!plist.contains("bot_token"));
    assert!(!plist.contains("control_token"));
    assert!(!plist.contains("localhost:8000"));
}

#[test]
fn error_reporting_turned_off_counts_for_the_service_until_turned_on_again() {
    let (account, _, paths) = fixture();
    let directory = tempfile::tempdir().unwrap();
    let definition = directory.path().join("bridge.service");
    for render in [render_launch_agent_plist, render_systemd_user_unit] {
        let write = |told: Option<bool>| {
            let text = render(&account, &paths, telemetry_off(told, &definition)).unwrap();
            fs::write(&definition, &text).unwrap();
            text.contains("INLINE_CLI_TELEMETRY")
        };
        assert!(!write(None));
        assert!(write(Some(true)));
        assert!(write(None), "a shell that says nothing keeps it off");
        assert!(!write(Some(false)));
    }
    let unit = render_systemd_user_unit(&account, &paths, true).unwrap();
    assert!(unit.contains("\nEnvironment=INLINE_CLI_TELEMETRY=off\nRestart="));
    let plist = render_launch_agent_plist(&account, &paths, true).unwrap();
    assert!(plist.contains("<key>INLINE_CLI_TELEMETRY</key>\n    <string>off</string>\n  </dict>"));
}

#[test]
fn launch_agent_refresh_replaces_the_old_background_policy() {
    let (account, _, paths) = fixture();
    let directory = tempfile::tempdir().unwrap();
    let definition = directory.path().join("bridge.plist");
    let off = crate::telemetry::turned_off() == Some(true);
    let expected = render_launch_agent_plist(&account, &paths, off).unwrap();
    let old = expected.replace("<string>Standard</string>", "<string>Background</string>");
    assert_ne!(old, expected);
    fs::write(&definition, old).unwrap();

    refresh_launch_agent_plist(&definition, &paths, &account).unwrap();

    assert_eq!(fs::read_to_string(&definition).unwrap(), expected);
    assert!(!definition.with_extension("service.tmp").exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&definition).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}

#[test]
fn systemd_unit_uses_absolute_args_restart_bounds_and_no_secrets() {
    let (mut account, _, mut paths) = fixture();
    paths.root = PathBuf::from("/tmp/A Project/%work");
    account.provider_path = "/opt/bin:/home/alice/A $PATH/bin".to_string();
    let unit = render_systemd_user_unit(&account, &paths, false).unwrap();
    assert!(unit.contains("ExecStart=\"/tmp/Inline & Bridge/bin/inline\" \"bridge\" \"run\""));
    assert!(unit.contains("WorkingDirectory=/tmp/A Project/%%work"));
    assert!(!unit.contains("WorkingDirectory=\""));
    assert!(unit.contains("Environment=\"PATH=/opt/bin:/home/alice/A $PATH/bin\""));
    assert!(unit.contains("Restart=on-failure"));
    assert!(unit.contains("RestartPreventExitStatus=78"));
    assert!(unit.contains("StartLimitIntervalSec=0"));
    assert!(unit.contains("RestartSec=10s"));
    // Only the bridge is asked to stop. It stops its agents itself; asked at
    // the same time, they'd look like they had crashed.
    assert!(unit.contains("KillMode=mixed"));
    assert!(unit.contains("UMask=0077"));
    assert!(unit.contains("NoNewPrivileges=true"));
    assert!(!unit.contains("bot-secret"));
    assert!(!unit.contains("control-secret"));
    assert!(!unit.contains("localhost:8000"));
}

#[test]
fn account_running_is_provider_neutral() {
    let response = ControlResponse {
        cli_version: env!("CARGO_PKG_VERSION").into(),
        version: CONTROL_VERSION,
        status: "running".to_string(),
        process_id: 42,
        inline_connected: false,
        provider_ready: false,
        detail: Some("all providers are restarting".to_string()),
        providers: vec![
            ProviderRuntimeStatus {
                installation_id: "codex".to_string(),
                state: ProviderRuntimeState::Unavailable,
                inline_connected: Some(false),
                detail: None,
            },
            ProviderRuntimeStatus {
                installation_id: "opencode".to_string(),
                state: ProviderRuntimeState::Restarting,
                inline_connected: Some(false),
                detail: None,
            },
        ],
    };
    assert!(account_is_running(&response));

    let stopping = ControlResponse {
        status: "stopping".to_string(),
        ..response
    };
    assert!(!account_is_running(&stopping));
}

#[test]
fn systemd_exec_and_directive_quoting_apply_distinct_dollar_rules() {
    assert_eq!(systemd_path("/tmp/A $agent/%i"), "/tmp/A $agent/%%i");
    assert_eq!(systemd_quote("/tmp/$agent/%i"), "\"/tmp/$$agent/%%i\"");
    assert_eq!(
        systemd_directive_quote("PATH=/tmp/$agent/%i"),
        "\"PATH=/tmp/$agent/%%i\""
    );
}

#[cfg(target_os = "linux")]
#[test]
fn generated_systemd_unit_passes_the_real_systemd_parser() {
    let (mut account, _, mut paths) = fixture();
    let root = tempfile::tempdir().unwrap();
    let account_root = root.path().join("Inline & Bridge").join("%account");
    fs::create_dir_all(&account_root).unwrap();
    paths.root = account_root.clone();
    paths.config = account_root.join("config.json");
    fs::write(&paths.config, b"{}").unwrap();
    paths.installed_binary = std::env::current_exe().unwrap();
    account.service_binary = paths.installed_binary.clone();

    let unit_path = root.path().join("chat.inline.agent-bridge.test.service");
    fs::write(
        &unit_path,
        render_systemd_user_unit(&account, &paths, false).unwrap(),
    )
    .unwrap();
    let output = match Command::new("systemd-analyze")
        .arg("verify")
        .arg(&unit_path)
        .output()
    {
        Ok(output) => output,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            eprintln!("skipping real systemd parser check: systemd-analyze is unavailable");
            return;
        }
        Err(error) => panic!("failed to run systemd-analyze: {error}"),
    };
    assert!(
        output.status.success(),
        "systemd rejected generated unit:\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn linux_linger_reporting_is_explicit_and_fails_open_for_discovery() {
    assert_eq!(parse_linux_linger_enabled("yes\n"), Some(true));
    assert_eq!(parse_linux_linger_enabled("false"), Some(false));
    assert_eq!(parse_linux_linger_enabled("unknown"), None);
    assert_eq!(
        linux_service_lifecycle_detail(Some(true)),
        "Linux systemd user service starts after login; linger is enabled, so the user manager may remain active without an active login."
    );
    assert_eq!(
        linux_service_lifecycle_detail(Some(false)),
        "Linux systemd user service starts after login; linger is disabled."
    );
    assert_eq!(
        linux_service_lifecycle_detail(None),
        "Linux systemd user service starts after login; linger status could not be determined."
    );
}

#[test]
fn service_lifecycle_detail_preserves_existing_runtime_detail() {
    let lifecycle = "Linux systemd user service starts after login; linger is disabled.";
    assert_eq!(
        merge_service_lifecycle_detail(
            Some("Claude is restarting".to_string()),
            Some(lifecycle.to_string())
        ),
        Some(format!("Claude is restarting {lifecycle}"))
    );
    assert_eq!(
        merge_service_lifecycle_detail(None, Some(lifecycle.to_string())),
        Some(lifecycle.to_string())
    );
    assert_eq!(
        merge_service_lifecycle_detail(Some("ready".to_string()), None),
        Some("ready".to_string())
    );
}

#[test]
fn service_start_failure_keeps_lifecycle_and_scrubbed_recent_logs() {
    let recent_logs = [
        scrubbed_service_log_line(
            "stderr",
            "owner connection failed in /Users/alice/private: network timed out",
        ),
        scrubbed_service_log_line("stderr", "TOKEN=private-value"),
    ]
    .join(" | ");
    let detail = compose_service_start_failure_detail(
        Some("No such file or directory (os error 2)"),
        true,
        false,
        Some(&recent_logs),
    );
    assert!(detail.contains("control socket unavailable"));
    assert!(detail.contains("loaded but its process is not running"));
    assert!(detail.contains("owner connection failed"));
    assert!(detail.contains("network timed out"));
    assert!(!detail.contains("/Users/alice"));
    assert!(!detail.contains("private-value"));
}

#[cfg(not(target_os = "linux"))]
#[test]
fn non_linux_status_does_not_add_a_service_scope_detail() {
    assert_eq!(service_lifecycle_detail(), None);
    assert_eq!(with_service_lifecycle_detail(None), None);
}

#[test]
fn service_rendering_rejects_provider_path_directive_injection() {
    let (mut account, _, paths) = fixture();
    account.provider_path = "/usr/bin\nExecStart=/tmp/other".to_string();
    assert!(render_systemd_user_unit(&account, &paths, false).is_err());
}

#[test]
fn service_installation_paths_must_match_and_be_absolute() {
    let (mut account, _, mut paths) = fixture();
    validate_service_paths(&paths, &account).unwrap();

    account.service_binary = PathBuf::from("/tmp/a-different-inline");
    assert!(validate_service_paths(&paths, &account).is_err());

    account.service_binary = paths.installed_binary.clone();
    paths.config = PathBuf::from("relative/config.json");
    assert!(validate_service_paths(&paths, &account).is_err());
}

#[test]
fn service_definition_removal_is_idempotent_and_file_scoped() {
    let root = tempfile::tempdir().unwrap();
    let definition = root.path().join("bridge.service");
    fs::write(&definition, b"service definition").unwrap();

    remove_service_definition(&definition).unwrap();
    assert!(!definition.exists());
    assert!(root.path().is_dir());
    remove_service_definition(&definition).unwrap();
}

#[cfg(unix)]
#[test]
fn service_definition_removal_refuses_symlinks() {
    use std::os::unix::fs::symlink;

    let root = tempfile::tempdir().unwrap();
    let target = root.path().join("unrelated.txt");
    let definition = root.path().join("bridge.service");
    fs::write(&target, b"keep me").unwrap();
    symlink(&target, &definition).unwrap();

    assert!(remove_service_definition(&definition).is_err());
    assert_eq!(fs::read(&target).unwrap(), b"keep me");
}

#[test]
fn log_tail_reader_bounds_input_and_drops_partial_first_line() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = PathBuf::from("/tmp").join(format!("inline-log-tail-{unique}.log"));
    let mut content = vec![b'x'; MAX_LOG_READ_BYTES as usize + 100];
    content.push(b'\n');
    content.extend_from_slice(b"last line\n");
    fs::write(&path, content).unwrap();
    let tail = read_log_tail(&path).unwrap();
    assert!(tail.len() <= MAX_LOG_READ_BYTES as usize);
    assert!(tail.ends_with("last line\n"));
    assert!(!tail.starts_with('x'));
}

#[test]
fn oversized_launchd_log_is_capped_before_runtime_start() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let path = PathBuf::from("/tmp").join(format!("inline-log-cap-{unique}.log"));
    let file = fs::File::create(&path).unwrap();
    file.set_len(MAX_LOG_FILE_BYTES + 1).unwrap();
    cap_log_file(&path).unwrap();
    assert_eq!(path.metadata().unwrap().len(), 0);
    let rotated = rotated_log_path(&path);
    assert_eq!(rotated.metadata().unwrap().len(), MAX_LOG_FILE_BYTES + 1);
    let _ = fs::remove_file(rotated);
    let _ = fs::remove_file(path);
}

#[test]
fn a_handle_held_across_rotations_keeps_writing_to_the_live_log() {
    use std::io::Write;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("bridge.error.log");
    // launchd's handle for the supervisor's stderr: opened once, appending.
    let mut held = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .unwrap();
    for generation in ["first", "second", "third"] {
        held.write_all(generation.as_bytes()).unwrap();
        rotate_log_file(&path).unwrap();
        assert_eq!(
            fs::read(rotated_log_path(&path)).unwrap(),
            generation.as_bytes()
        );
        assert!(fs::read(&path).unwrap().is_empty());
    }
    held.write_all(b"after").unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"after");
}

#[test]
fn stable_binary_refresh_atomically_replaces_the_service_copy() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = PathBuf::from("/tmp").join(format!("inline-update-handoff-{unique}"));
    ensure_private_dir(&root).unwrap();
    let source = root.join("updated-inline");
    let destination = root.join("bin").join("inline");
    fs::write(&source, b"new bridge binary").unwrap();
    set_file_mode(&source, 0o755).unwrap();
    install_stable_binary_from(&source, &destination).unwrap();
    assert_eq!(fs::read(&destination).unwrap(), b"new bridge binary");
    assert!(super::super::is_executable_file(&destination));
    assert!(!destination.with_extension("next").exists());
}

#[test]
fn service_label_is_stable_and_separates_debug() {
    let default = crate::config::default_data_dir(cfg!(debug_assertions));
    let label = service_label(1_600, &default);
    assert!(label.starts_with("chat.inline.agent-bridge"));
    assert!(label.ends_with(".1600"));
    let flavor = if cfg!(debug_assertions) { ".dev" } else { "" };
    assert_eq!(label, format!("chat.inline.agent-bridge{flavor}.1600"));
}

#[test]
fn another_data_folder_gets_its_own_stable_label() {
    let default = crate::config::default_data_dir(cfg!(debug_assertions));
    let alpha = PathBuf::from("/Users/someone/.local/share/inline-muse-alpha");
    let label = service_label(1_600, &alpha);
    assert_ne!(label, service_label(1_600, &default));
    assert_eq!(label, service_label(1_600, &alpha));
    assert_ne!(label, service_label(1_600, Path::new("/tmp/other")));
    assert!(super::super::account::is_safe_identifier(&label), "{label}");
    assert!(label.ends_with(".1600"));
}

#[test]
fn a_definition_running_another_config_is_left_alone() {
    let temp = tempfile::tempdir().unwrap();
    let (account, _, paths) = fixture();
    let definition = temp.path().join("label.plist");
    // Nothing installed yet.
    ensure_definition_is_ours(&definition, &paths).unwrap();
    let ours = render_launch_agent_plist(&account, &paths, false).unwrap();
    assert_eq!(definition_config(&ours).as_deref(), paths.config.to_str());
    fs::write(&definition, &ours).unwrap();
    ensure_definition_is_ours(&definition, &paths).unwrap();
    // Another data folder's live config: refused.
    let other_config = temp.path().join("other & alpha/config.json");
    fs::create_dir_all(other_config.parent().unwrap()).unwrap();
    fs::write(&other_config, "{}").unwrap();
    let other = ours.replace(
        &xml_escape(paths.config.to_str().unwrap()),
        &xml_escape(other_config.to_str().unwrap()),
    );
    assert_eq!(definition_config(&other).as_deref(), other_config.to_str());
    fs::write(&definition, &other).unwrap();
    let error = ensure_definition_is_ours(&definition, &paths).unwrap_err();
    assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
    // A config that no longer exists doesn't hold the label.
    fs::remove_file(&other_config).unwrap();
    ensure_definition_is_ours(&definition, &paths).unwrap();
}

#[test]
fn a_systemd_unit_names_its_config() {
    let (account, _, paths) = fixture();
    let unit = render_systemd_user_unit(&account, &paths, false).unwrap();
    assert_eq!(definition_config(&unit).as_deref(), paths.config.to_str());
}

#[test]
fn token_comparison_requires_exact_bytes() {
    assert!(constant_time_eq(b"same", b"same"));
    assert!(!constant_time_eq(b"same", b"diff"));
    assert!(!constant_time_eq(b"short", b"longer"));
}

#[test]
fn control_request_debug_redacts_the_capability() {
    let request = ControlRequest {
        version: CONTROL_VERSION,
        token: "control-secret".to_string(),
        command: ControlCommand::Status,
    };
    let debug = format!("{request:?}");
    assert!(debug.contains("<redacted>"));
    assert!(!debug.contains("control-secret"));
}

#[test]
fn status_resolves_readiness_for_the_requested_provider() {
    let response = ControlResponse {
        cli_version: env!("CARGO_PKG_VERSION").into(),
        version: CONTROL_VERSION,
        status: "running".to_string(),
        process_id: 42,
        inline_connected: true,
        provider_ready: true,
        detail: None,
        providers: vec![
            ProviderRuntimeStatus {
                installation_id: "codex".to_string(),
                state: ProviderRuntimeState::Restarting,
                inline_connected: Some(false),
                detail: Some(BridgeNotice::InlineReconnecting.message().to_string()),
            },
            ProviderRuntimeStatus {
                installation_id: "opencode".to_string(),
                state: ProviderRuntimeState::Ready,
                inline_connected: Some(true),
                detail: None,
            },
        ],
    };
    assert_eq!(
        provider_state(&response, "codex"),
        ProviderRuntimeState::Restarting
    );
    assert_eq!(
        provider_state(&response, "opencode"),
        ProviderRuntimeState::Ready
    );
    assert_eq!(
        provider_state(&response, "missing"),
        ProviderRuntimeState::Unavailable
    );
    assert!(!provider_inline_connected(&response, "codex"));
    assert!(provider_inline_connected(&response, "opencode"));
    assert_eq!(
        provider_detail(&response, "codex").as_deref(),
        Some(BridgeNotice::InlineReconnecting.message())
    );
}

#[test]
fn legacy_control_response_uses_aggregate_readiness_as_fallback() {
    let response: ControlResponse = serde_json::from_value(serde_json::json!({
        "version": CONTROL_VERSION,
        "status": "running",
        "processId": 42,
        "inlineConnected": true,
        "providerReady": true,
        "detail": null
    }))
    .unwrap();
    assert_eq!(
        provider_state(&response, "codex"),
        ProviderRuntimeState::Ready
    );
    assert!(provider_inline_connected(&response, "codex"));
}

#[test]
fn launchd_state_distinguishes_loaded_stopped_from_running() {
    assert!(launchd_output_indicates_running(
        "job = {\n\tstate = running\n\tjob state = running\n}"
    ));
    assert!(!launchd_output_indicates_running(
        "job = {\n\tstate = not running\n\tjob state = exited\n}"
    ));
    assert!(launchd_output_indicates_disabled(
        "disabled services = {\n\t\"chat.inline.legacy.42\" => true\n}",
        "chat.inline.legacy.42"
    ));
    assert!(launchd_output_indicates_disabled(
        "disabled services = {\n\t\"chat.inline.legacy.42\" => disabled\n}",
        "chat.inline.legacy.42"
    ));
    assert!(!launchd_output_indicates_disabled(
        "disabled services = {\n\t\"chat.inline.legacy.42\" => false\n}",
        "chat.inline.legacy.42"
    ));
    assert!(!launchd_output_indicates_disabled(
        "disabled services = {\n\t\"chat.inline.legacy.42\" => enabled\n}",
        "chat.inline.legacy.42"
    ));
    assert!(!launchd_output_indicates_disabled(
        "disabled services = {\n\t\"chat.inline.legacy.420\" => disabled\n}",
        "chat.inline.legacy.42"
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn lifecycle_waits_for_every_provider_and_its_inline_connection() {
    let root = tempfile::Builder::new()
        .prefix("ib-ready-")
        .tempdir_in("/tmp")
        .unwrap();
    let (mut account, mut second, mut paths) = fixture();
    second.installation_id = "claude".to_string();
    second.provider_id = "claude".to_string();
    account.providers.push(second);
    paths.control_socket = root.path().join("control.sock");
    let secrets = AccountBridgeSecrets {
        version: 1,
        owner_user_id: 42,
        control_token: "test-control".to_string(),
        owner_auth: None,
        owner_token: "test-owner".to_string(),
        providers: vec![],
    };
    let health = RuntimeHealth::starting(["codex".to_string(), "claude".to_string()]);
    let server = ControlServer::bind(
        &paths.control_socket,
        secrets.control_token.clone(),
        health.clone(),
    )
    .await
    .unwrap();
    let wait = wait_for_all_providers_ready(&paths, &account, &secrets);
    tokio::pin!(wait);
    assert!(
        tokio::time::timeout(Duration::from_millis(30), &mut wait)
            .await
            .is_err()
    );
    health.mark_provider_state("codex", ProviderRuntimeState::Ready);
    health.mark_inline_connected("codex");
    health.mark_provider_state("claude", ProviderRuntimeState::Ready);
    assert!(
        tokio::time::timeout(Duration::from_millis(250), &mut wait)
            .await
            .is_err()
    );
    health.mark_inline_connected("claude");
    tokio::time::timeout(Duration::from_secs(2), &mut wait)
        .await
        .unwrap()
        .unwrap();
    server.close().await;
}

#[cfg(unix)]
#[tokio::test]
async fn control_socket_authenticates_status_and_shutdown() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = PathBuf::from("/tmp").join(format!("ibc-{}-{unique}", std::process::id()));
    ensure_private_dir(&root).unwrap();
    let (_, _, mut paths) = fixture();
    paths.root = root.clone();
    paths.control_socket = root.join("control.sock");
    let secrets = AccountBridgeSecrets {
        version: 1,
        owner_user_id: 42,
        control_token: "control-secret".to_string(),
        owner_auth: None,
        owner_token: "owner-secret".to_string(),
        providers: vec![super::super::ProviderCredentials {
            installation_id: "codex".to_string(),
            bot_user_id: 84,
            bot_token: "bot-secret".to_string(),
        }],
    };
    let health = RuntimeHealth::ready();
    let server = ControlServer::bind(
        &paths.control_socket,
        secrets.control_token.clone(),
        health.clone(),
    )
    .await
    .unwrap();
    let mut shutdown = server.shutdown_receiver();

    let status = control_request(&paths, &secrets, ControlCommand::Status)
        .await
        .unwrap();
    assert_eq!(status.status, "running");
    assert!(status.inline_connected);
    assert!(status.provider_ready);

    health.mark_provider_unavailable();
    let status = control_request(&paths, &secrets, ControlCommand::Status)
        .await
        .unwrap();
    assert!(status.inline_connected);
    assert!(!status.provider_ready);

    let invalid = AccountBridgeSecrets {
        control_token: "wrong".to_string(),
        ..secrets.clone()
    };
    assert!(
        control_request(&paths, &invalid, ControlCommand::Status)
            .await
            .is_err()
    );

    let response = control_request(&paths, &secrets, ControlCommand::Shutdown)
        .await
        .unwrap();
    assert_eq!(response.status, "stopping");
    shutdown.changed().await.unwrap();
    assert!(*shutdown.borrow());
    server.close().await;
    assert!(!paths.control_socket.exists());
}

#[cfg(unix)]
fn open_descriptor_count() -> usize {
    let limit = unsafe { libc::getdtablesize() };
    (0..limit)
        .filter(|descriptor| unsafe { libc::fcntl(*descriptor, libc::F_GETFD) } >= 0)
        .count()
}

#[cfg(unix)]
async fn assert_control_server_epochs_release_descriptors() {
    let root = tempfile::tempdir().expect("control fixture");
    let (_, _, mut paths) = fixture();
    paths.root = root.path().to_path_buf();
    let secrets = AccountBridgeSecrets {
        version: 1,
        owner_user_id: 42,
        control_token: "control-secret".to_string(),
        owner_auth: None,
        owner_token: "owner-secret".to_string(),
        providers: vec![],
    };
    let before = open_descriptor_count();

    for epoch in 0..64 {
        paths.control_socket = root.path().join(format!("control-{epoch}.sock"));
        let server = ControlServer::bind(
            &paths.control_socket,
            secrets.control_token.clone(),
            RuntimeHealth::ready(),
        )
        .await
        .expect("bind control epoch");
        let response = control_request(&paths, &secrets, ControlCommand::Status)
            .await
            .expect("query control epoch");
        assert_eq!(response.status, "running");
        server.close().await;
        assert!(!paths.control_socket.exists());
    }

    tokio::task::yield_now().await;
    let after = open_descriptor_count();
    assert!(
        after <= before + 4,
        "control epochs leaked descriptors: before={before}, after={after}"
    );
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "subprocess helper for isolated process-wide descriptor accounting"]
async fn control_server_descriptor_subprocess() {
    assert_control_server_epochs_release_descriptors().await;
}

#[cfg(unix)]
#[test]
fn repeated_control_server_epochs_release_listener_and_connection_descriptors() {
    let output = std::process::Command::new(std::env::current_exe().expect("current test binary"))
        .args([
            "--ignored",
            "--exact",
            "bridge::service::tests::control_server_descriptor_subprocess",
        ])
        .output()
        .expect("run isolated descriptor-accounting subprocess");
    assert!(
        output.status.success(),
        "isolated descriptor-accounting subprocess failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn temporary_fixture(
    directory: &Path,
) -> (AccountBridgeConfig, ProviderInstallationConfig, BridgePaths) {
    let (mut account, mut provider, mut paths) = fixture();
    paths.root = directory.to_path_buf();
    provider.state_dir = directory.join("providers/codex");
    account.providers = vec![provider.clone()];
    (account, provider, paths)
}

#[test]
fn a_service_stopped_for_setup_reports_needs_setup_until_cleared() {
    let directory = tempfile::tempdir().unwrap();
    let (account, provider, paths) = temporary_fixture(directory.path());
    assert!(setup_required_detail(&paths, &provider).is_none());
    assert!(recovery_check(&paths, &provider).ok);

    FailureLedger::service(&paths).record_needs_setup(
        "owner_credential_missing",
        "this bridge has no usable Inline sign-in; run Inline agent setup again",
        10,
    );
    assert_eq!(
        setup_required_detail(&paths, &provider).as_deref(),
        Some("this bridge has no usable Inline sign-in; run Inline agent setup again")
    );
    let check = recovery_check(&paths, &provider);
    assert!(!check.ok);
    assert!(
        check
            .detail
            .contains("needs setup (owner_credential_missing)")
    );

    clear_account_failure_ledgers(&paths, &account);
    assert!(setup_required_detail(&paths, &provider).is_none());
    assert!(recovery_check(&paths, &provider).ok);
}

#[test]
fn provider_backoff_and_setup_state_reach_doctor() {
    let directory = tempfile::tempdir().unwrap();
    let (account, provider, paths) = temporary_fixture(directory.path());
    let ledger = FailureLedger::provider(&provider);
    let now = unix_now();
    ledger.record(
        "provider_exited",
        Some("exit status: 1"),
        FailureClass::Transient,
        now,
    );
    ledger.record("provider_exited", None, FailureClass::Transient, now);
    let check = recovery_check(&paths, &provider);
    assert!(!check.ok);
    assert!(
        check
            .detail
            .starts_with("2 consecutive failures (provider_exited)")
    );
    // Backoff alone is not a setup problem; status keeps reporting `stopped`.
    assert!(setup_required_detail(&paths, &provider).is_none());

    ledger.record_needs_setup(
        "provider_configuration",
        "the configured Codex runtime is missing or no longer executable",
        now,
    );
    assert_eq!(
        setup_required_detail(&paths, &provider).as_deref(),
        Some("the configured Codex runtime is missing or no longer executable")
    );
    clear_account_failure_ledgers(&paths, &account);
    assert!(recovery_check(&paths, &provider).ok);
}

#[test]
fn needs_setup_is_a_distinct_runtime_state() {
    assert_eq!(ProviderRuntimeState::NeedsSetup.status(), "needs_setup");
    let health = RuntimeHealth::starting(["codex".to_string()]);
    health.mark_provider_state_with_detail(
        "codex",
        ProviderRuntimeState::NeedsSetup,
        Some("the configured Codex runtime is missing"),
    );
    let snapshot = health.provider_snapshot();
    assert_eq!(snapshot[0].state, ProviderRuntimeState::NeedsSetup);
    assert_eq!(
        serde_json::to_value(&snapshot[0]).unwrap()["state"],
        "needs_setup"
    );
    assert!(!health.snapshot().1);
}

#[test]
fn service_restart_backoff_is_visible_without_claiming_setup() {
    let directory = tempfile::tempdir().unwrap();
    let (account, provider, paths) = temporary_fixture(directory.path());
    let ledger = FailureLedger::service(&paths);
    let now = unix_now();
    for _ in 0..4 {
        ledger.record_error(
            "network_error",
            &io::Error::other("realtime connection closed"),
            now,
        );
    }
    let record = ledger.load().unwrap();
    let delay = record.retry_delay(now);
    // Fourth failure: full jitter within 1 s..=8 s.
    assert!(delay >= Duration::from_secs(1) && delay <= Duration::from_secs(8));
    let check = recovery_check(&paths, &provider);
    assert!(!check.ok);
    assert!(
        check
            .detail
            .starts_with("bridge service 4 consecutive failures (network_error)")
    );
    assert!(setup_required_detail(&paths, &provider).is_none());
    clear_account_failure_ledgers(&paths, &account);
    assert!(recovery_check(&paths, &provider).ok);
}

#[test]
fn setup_warns_only_when_linger_is_disabled() {
    assert!(
        linux_setup_lifecycle_hint(Some(false))
            .unwrap()
            .contains("loginctl enable-linger")
    );
    assert_eq!(linux_setup_lifecycle_hint(Some(true)), None);
    assert_eq!(linux_setup_lifecycle_hint(None), None);
}

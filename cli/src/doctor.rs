use serde::Serialize;
use std::env;
use std::time::{Duration, Instant};

use crate::auth::AuthStore;
use crate::config::Config;
use crate::errors::json_cli_error_from_error;
use crate::identity as client_info;
use crate::output;
use crate::state::LocalDb;
use crate::user_display_name;
use inline_protocol::proto;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DoctorOutput {
    system: DoctorSystem,
    client: DoctorClient,
    config: DoctorConfig,
    paths: DoctorPaths,
    auth: DoctorAuth,
    /// Whether the saved sign-in still works; absent when there is none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) connection: Option<DoctorConnection>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    bridge: Vec<crate::bridge::BridgeRecoverySummary>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DoctorSystem {
    version: String,
    debug: bool,
    os: String,
    arch: String,
    executable: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DoctorClient {
    client_type: String,
    client_version: String,
    user_agent: String,
    os_version: Option<String>,
    device_name: Option<String>,
    client_type_header: String,
    client_version_header: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DoctorConfig {
    api_base_url: String,
    realtime_url: String,
    release_manifest_url: Option<String>,
    release_install_url: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DoctorPaths {
    data_dir: String,
    data_dir_exists: bool,
    secrets_path: String,
    secrets_exists: bool,
    state_path: String,
    state_exists: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DoctorAuth {
    authority: Option<String>,
    transport: Option<String>,
    token_present: bool,
    token_source: Option<String>,
    environment_bearer_present: bool,
    saved_bearer_present: bool,
    inline_protocol_present: bool,
    token_error: Option<String>,
    current_user: Option<proto::User>,
    state_error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DoctorConnection {
    ok: bool,
    duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

const CONNECTION_CHECK_TIMEOUT: Duration = Duration::from_secs(8);

/// Signs in with the saved credentials, as every other command starts.
pub(crate) async fn check_connection<T>(
    connect: impl Future<Output = Result<T, Box<dyn std::error::Error>>>,
) -> DoctorConnection {
    let started = Instant::now();
    let failure = match tokio::time::timeout(CONNECTION_CHECK_TIMEOUT, connect).await {
        Ok(Ok(_)) => None,
        Ok(Err(error)) => {
            let error = json_cli_error_from_error(error.as_ref());
            Some((error.code, error.message))
        }
        Err(_) => Some((
            "timeout".to_string(),
            format!(
                "The server didn't answer within {} seconds.",
                CONNECTION_CHECK_TIMEOUT.as_secs()
            ),
        )),
    };
    let (error_code, error) = failure.unzip();
    DoctorConnection {
        ok: error.is_none(),
        duration_ms: started.elapsed().as_millis() as u64,
        error_code,
        error,
    }
}

impl DoctorOutput {
    pub(crate) fn signed_in(&self) -> bool {
        self.auth.authority.is_some()
    }
}

pub(crate) fn build_doctor_output(
    config: &Config,
    auth_store: &AuthStore,
    local_db: &LocalDb,
) -> DoctorOutput {
    let debug = cfg!(debug_assertions);
    let executable = env::current_exe()
        .ok()
        .map(|path| path.display().to_string());

    let env_token = env::var("INLINE_TOKEN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let mut authority_errors = Vec::new();
    let saved_bearer_present = match auth_store.load_saved_token() {
        Ok(token) => token.is_some(),
        Err(err) => {
            authority_errors.push(err.to_string());
            false
        }
    };
    let inline_protocol_present = match auth_store.load_inline_protocol_authorizations() {
        Ok(authorizations) => authorizations.is_some(),
        Err(err) => {
            authority_errors.push(err.to_string());
            false
        }
    };
    let environment_bearer_present = env_token.is_some();
    let token_present = environment_bearer_present || saved_bearer_present;
    let (authority, transport, token_source) = if environment_bearer_present {
        (
            Some("bearer_environment".to_string()),
            Some("realtime_v2".to_string()),
            Some("INLINE_TOKEN".to_string()),
        )
    } else if inline_protocol_present {
        (
            Some("inline_protocol_v3".to_string()),
            Some("realtime_v3".to_string()),
            None,
        )
    } else if saved_bearer_present {
        (
            Some("bearer_saved".to_string()),
            Some("realtime_v2".to_string()),
            Some("secrets_file".to_string()),
        )
    } else {
        (None, None, None)
    };
    let token_error = (!authority_errors.is_empty()).then(|| authority_errors.join("; "));

    let (current_user, state_error) = match local_db.load() {
        Ok(state) => (state.current_user, None),
        Err(err) => (None, Some(err.to_string())),
    };

    DoctorOutput {
        system: DoctorSystem {
            version: env!("CARGO_PKG_VERSION").to_string(),
            debug,
            os: env::consts::OS.to_string(),
            arch: env::consts::ARCH.to_string(),
            executable,
        },
        client: build_doctor_client(),
        config: DoctorConfig {
            api_base_url: config.api_base_url.clone(),
            realtime_url: config.realtime_url.clone(),
            release_manifest_url: config.release_manifest_url.clone(),
            release_install_url: config.release_install_url.clone(),
        },
        paths: DoctorPaths {
            data_dir: config.data_dir.display().to_string(),
            data_dir_exists: config.data_dir.exists(),
            secrets_path: config.secrets_path.display().to_string(),
            secrets_exists: config.secrets_path.exists(),
            state_path: config.state_path.display().to_string(),
            state_exists: config.state_path.exists(),
        },
        auth: DoctorAuth {
            authority,
            transport,
            token_present,
            token_source,
            environment_bearer_present,
            saved_bearer_present,
            inline_protocol_present,
            token_error,
            current_user,
            state_error,
        },
        connection: None,
        bridge: crate::bridge::recovery_summaries(config),
    }
}

pub(crate) fn print_doctor(output: &DoctorOutput) {
    print_section("System");
    println!("  version: {}", output.system.version);
    println!(
        "  debug build: {}",
        if output.system.debug { "yes" } else { "no" }
    );
    println!("  os: {}", output.system.os);
    println!("  arch: {}", output.system.arch);
    println!(
        "  executable: {}",
        output.system.executable.as_deref().unwrap_or("-")
    );

    print_section_after_break("Client");
    println!("  type: {}", output.client.client_type);
    println!("  version: {}", output.client.client_version);
    println!("  user agent: {}", output.client.user_agent);
    println!(
        "  os version: {}",
        output.client.os_version.as_deref().unwrap_or("-")
    );
    println!(
        "  device name: {}",
        output.client.device_name.as_deref().unwrap_or("-")
    );
    println!(
        "  metadata headers: {}, {}",
        output.client.client_type_header, output.client.client_version_header
    );

    print_section_after_break("Config");
    println!("  api base url: {}", output.config.api_base_url);
    println!("  realtime url: {}", output.config.realtime_url);
    println!(
        "  release manifest url: {}",
        output.config.release_manifest_url.as_deref().unwrap_or("-")
    );
    println!(
        "  release install url: {}",
        output.config.release_install_url.as_deref().unwrap_or("-")
    );

    print_section_after_break("Paths");
    println!(
        "  data dir: {} ({})",
        output.paths.data_dir,
        if output.paths.data_dir_exists {
            "exists"
        } else {
            "missing"
        }
    );
    println!(
        "  secrets file: {} ({})",
        output.paths.secrets_path,
        if output.paths.secrets_exists {
            "exists"
        } else {
            "missing"
        }
    );
    println!(
        "  state file: {} ({})",
        output.paths.state_path,
        if output.paths.state_exists {
            "exists"
        } else {
            "missing"
        }
    );

    print_section_after_break("Auth");
    println!(
        "  authority: {}",
        output.auth.authority.as_deref().unwrap_or("none")
    );
    println!(
        "  selected transport: {}",
        output.auth.transport.as_deref().unwrap_or("none")
    );
    if output.auth.token_present {
        if let Some(source) = &output.auth.token_source {
            println!("  token: present ({source})");
        } else {
            println!("  token: present");
        }
    } else {
        println!("  token: absent");
    }
    println!(
        "  environment bearer: {}",
        if output.auth.environment_bearer_present {
            "present"
        } else {
            "absent"
        }
    );
    println!(
        "  saved bearer: {}",
        if output.auth.saved_bearer_present {
            "present"
        } else {
            "absent"
        }
    );
    println!(
        "  Inline Protocol V3 credentials: {}",
        if output.auth.inline_protocol_present {
            "present"
        } else {
            "absent"
        }
    );

    if let Some(user) = &output.auth.current_user {
        println!(
            "  current user: {} (id {})",
            user_display_name(user),
            user.id
        );
    } else {
        println!("  current user: -");
    }

    if let Some(error) = &output.auth.token_error {
        println!("  token error: {}", error);
    }
    if let Some(error) = &output.auth.state_error {
        println!("  state error: {}", error);
    }

    if let Some(connection) = &output.connection {
        println!(
            "  server: {}",
            match (&connection.error, &connection.error_code) {
                (Some(error), Some(code)) => format!("{error} ({code})"),
                _ => format!("signed in ({} ms)", connection.duration_ms),
            }
        );
    }

    if !output.bridge.is_empty() {
        print_section_after_break("Agent bridge");
        for provider in &output.bridge {
            println!(
                "  {}: {} — {}",
                provider.provider,
                if provider.ok { "ok" } else { "needs attention" },
                provider.detail
            );
        }
        println!("  details: inline bridge doctor");
    }
}

fn print_section(title: &str) {
    println!("{}", output::style_heading(title));
}

fn print_section_after_break(title: &str) {
    println!();
    print_section(title);
}

fn build_doctor_client() -> DoctorClient {
    DoctorClient {
        client_type: client_info::client_type().to_string(),
        client_version: client_info::client_version().to_string(),
        user_agent: client_info::user_agent(),
        os_version: client_info::current_os_version(),
        device_name: client_info::device_name(),
        client_type_header: client_info::CLIENT_TYPE_HEADER.to_string(),
        client_version_header: client_info::CLIENT_VERSION_HEADER.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doctor_client_diagnostics_match_client_metadata() {
        let output = build_doctor_client();

        assert_eq!(output.client_type, client_info::client_type());
        assert_eq!(output.client_version, client_info::client_version());
        assert_eq!(output.user_agent, client_info::user_agent());
        assert_eq!(output.client_type_header, client_info::CLIENT_TYPE_HEADER);
        assert_eq!(
            output.client_version_header,
            client_info::CLIENT_VERSION_HEADER
        );
        assert!(
            output
                .device_name
                .as_deref()
                .map(|name| !name.is_empty())
                .unwrap_or(true)
        );
    }
}

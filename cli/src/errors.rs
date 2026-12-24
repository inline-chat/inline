use serde::Serialize;
use std::fmt::Write as _;
use std::io::{self, IsTerminal};

use inline_agent_bridge::ProcessHostError;
use inline_sdk::InlineProtocolV3Error;
use inline_sdk::api::ApiError;
use inline_sdk::proto;
use inline_sdk::realtime::RealtimeError;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JsonErrorEnvelope {
    pub(crate) error: JsonCliError,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JsonCliError {
    pub(crate) code: String,
    pub(crate) message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) api_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) api_error_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) hint: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) examples: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) diagnostic_report_path: Option<String>,
}

/// Signals a non-success command result that has already been rendered.
///
/// Health and diagnostic commands print their complete result before deciding
/// whether the process should exit successfully. The top-level error handler
/// must not append a second human or JSON error document in that case.
#[derive(Debug)]
pub(crate) struct ReportedCliFailure;

impl std::fmt::Display for ReportedCliFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("command reported an unhealthy result")
    }
}

impl std::error::Error for ReportedCliFailure {}

/// Ends the command with a specific exit status after its result was printed,
/// e.g. `messages wait` exits 124 on timeout.
#[derive(Debug)]
pub(crate) struct ReportedExit(pub(crate) i32);

impl std::fmt::Display for ReportedExit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "command exited with status {}", self.0)
    }
}

impl std::error::Error for ReportedExit {}

/// Widens a thread-safe error into the CLI's general error type.
pub(crate) fn widen(error: Box<dyn std::error::Error + Send + Sync>) -> Box<dyn std::error::Error> {
    error
}

pub(crate) fn reported_exit_code(error: &(dyn std::error::Error + 'static)) -> Option<i32> {
    find_error_in_chain::<ReportedExit>(error).map(|exit| exit.0)
}

pub(crate) fn is_reported_cli_failure(error: &(dyn std::error::Error + 'static)) -> bool {
    find_error_in_chain::<ReportedCliFailure>(error).is_some()
}

/// Another process holds the account's bridge instance lock.
#[derive(Debug)]
pub(crate) struct BridgeAlreadyRunning;

impl std::fmt::Display for BridgeAlreadyRunning {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("another Inline bridge process is already running for this account")
    }
}

impl std::error::Error for BridgeAlreadyRunning {}

/// The bridge, or one of its agents, cannot run again until the owner repeats
/// setup. Restarting the same configuration would fail the same way.
#[derive(Debug)]
pub(crate) struct BridgeSetupRequired {
    /// Fixed, allowlist-safe failure class for telemetry and status.
    pub(crate) reason: &'static str,
    pub(crate) message: String,
}

impl BridgeSetupRequired {
    pub(crate) fn new(reason: &'static str, message: impl Into<String>) -> Self {
        Self {
            reason,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for BridgeSetupRequired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for BridgeSetupRequired {}

impl JsonCliError {
    pub(crate) fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            status: None,
            api_error: None,
            api_error_code: None,
            body: None,
            hint: None,
            examples: Vec::new(),
            diagnostic_report_path: None,
        }
    }

    pub(crate) fn invalid_args(message: impl Into<String>) -> Self {
        let mut payload = Self::new("invalid_args", message);
        payload.hint = Some("Run with --help to see valid usage.".to_string());
        payload
    }
}

#[derive(Debug)]
pub(crate) struct CliError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
    pub(crate) hint: Option<String>,
    pub(crate) examples: Vec<String>,
}

impl CliError {
    pub(crate) fn provider_integration_failed(message: impl Into<String>) -> Self {
        Self {
            code: "provider_integration_failed",
            message: message.into(),
            hint: Some(
                "Repair or update the selected local agent installation, verify that it is signed in, then retry setup."
                    .to_string(),
            ),
            examples: Vec::new(),
        }
    }

    pub(crate) fn invalid_args(message: impl Into<String>) -> Self {
        Self {
            code: "invalid_args",
            message: message.into(),
            hint: Some("Run with --help to see valid usage.".to_string()),
            examples: Vec::new(),
        }
    }

    pub(crate) fn missing_peer() -> Self {
        Self {
            code: "missing_peer",
            message: "Missing required argument: provide --chat-id or --user-id".to_string(),
            hint: Some(
                "Use `inline chats list` to find chat IDs, or `inline users list` for DM user IDs."
                    .to_string(),
            ),
            examples: vec![
                "inline messages list --chat-id 123".to_string(),
                "inline messages list --user-id 42".to_string(),
            ],
        }
    }

    pub(crate) fn missing_forward_source() -> Self {
        Self {
            code: "missing_forward_source",
            message: "Missing required argument: provide --from-chat-id or --from-user-id"
                .to_string(),
            hint: Some(
                "Use `inline chats list` to find chat IDs, or `inline users list --filter ... --id` for DM user IDs."
                    .to_string(),
            ),
            examples: vec![
                "inline messages forward --from-chat-id 123 --message-id 456 --to-chat-id 789"
                    .to_string(),
                "inline messages forward --from-user-id 42 --message-id 456 --to-chat-id 789"
                    .to_string(),
            ],
        }
    }

    pub(crate) fn missing_forward_destination() -> Self {
        Self {
            code: "missing_forward_destination",
            message: "Missing required argument: provide --to-chat-id or --to-user-id".to_string(),
            hint: Some(
                "Use `inline chats list` to find chat IDs, or `inline users list --filter ... --id` for DM user IDs."
                    .to_string(),
            ),
            examples: vec![
                "inline messages forward --from-chat-id 123 --message-id 456 --to-chat-id 789"
                    .to_string(),
                "inline messages forward --from-chat-id 123 --message-id 456 --to-user-id 42"
                    .to_string(),
            ],
        }
    }

    pub(crate) fn missing_message_ids() -> Self {
        Self {
            code: "missing_message_ids",
            message: "Missing required argument: provide one or more --message-id values"
                .to_string(),
            hint: Some("Repeat --message-id to act on multiple messages.".to_string()),
            examples: vec![
                "inline messages delete --chat-id 123 --message-id 456".to_string(),
                "inline messages forward --from-chat-id 123 --message-id 456 --message-id 789 --to-chat-id 321"
                    .to_string(),
            ],
        }
    }

    pub(crate) fn confirmation_required() -> Self {
        Self {
            code: "confirmation_required",
            message: "Confirmation required: re-run with --yes or -y to proceed".to_string(),
            hint: Some(
                "This command is destructive. In --json mode, the CLI never prompts; pass --yes or -y explicitly."
                    .to_string(),
            ),
            examples: vec![
                "inline chats delete --chat-id 123 -y --json".to_string(),
                "inline messages delete --chat-id 123 --message-id 456 --yes --json".to_string(),
                "inline spaces delete-member --space-id 31 --user-id 42 -y --json".to_string(),
            ],
        }
    }

    pub(crate) fn missing_text_or_stdin() -> Self {
        Self {
            code: "missing_text",
            message: "Missing required argument: provide --text/--message/--msg or --stdin"
                .to_string(),
            hint: Some(
                "Use --text (or its aliases) for inline content, or --stdin to read from standard input."
                    .to_string(),
            ),
            examples: vec![
                "inline messages edit --chat-id 123 --message-id 456 --text \"updated\"".to_string(),
                "echo \"updated\" | inline messages edit --chat-id 123 --message-id 456 --stdin"
                    .to_string(),
            ],
        }
    }

    pub(crate) fn stdin_not_piped() -> Self {
        Self {
            code: "stdin_not_piped",
            message: "--stdin was provided, but stdin is a terminal".to_string(),
            hint: Some(
                "Pipe message content into the command, redirect a file, or use --text/--message/--msg."
                    .to_string(),
            ),
            examples: vec![
                "echo \"hello\" | inline messages send --chat-id 123 --stdin".to_string(),
                "inline messages send --chat-id 123 --text \"hello\"".to_string(),
            ],
        }
    }

    pub(crate) fn mentions_require_text() -> Self {
        Self {
            code: "invalid_mentions",
            message:
                "Invalid usage: --mention requires message text via --text/--message/--msg or --stdin"
                    .to_string(),
            hint: Some(
                "Mentions are UTF-16 offsets into the message text; provide the same text you calculated offsets against."
                    .to_string(),
            ),
            examples: vec![
                "inline messages send --chat-id 123 --text \"@Sam hello\" --mention 42:0:4"
                    .to_string(),
            ],
        }
    }

    pub(crate) fn missing_query() -> Self {
        Self {
            code: "missing_query",
            message: "Missing required argument: provide --query with search terms".to_string(),
            hint: Some("--query is repeatable; pass one or more queries to search.".to_string()),
            examples: vec![
                "inline messages search --chat-id 123 --query \"onboarding\"".to_string(),
                "inline search --user-id 42 --query \"bug\" --query \"broken\"".to_string(),
            ],
        }
    }

    pub(crate) fn invalid_time_range() -> Self {
        Self {
            code: "invalid_time_range",
            message: "Invalid time range: --until must be on or after --since".to_string(),
            hint: Some(
                "Time flows from --since to --until (e.g. --since \"2d ago\" --until \"1d ago\")."
                    .to_string(),
            ),
            examples: vec![
                "inline messages list --chat-id 123 --since \"2d ago\" --until \"1d ago\""
                    .to_string(),
            ],
        }
    }

    pub(crate) fn missing_translate_language() -> Self {
        Self {
            code: "missing_translate_language",
            message: "Missing value: --translate requires a language code".to_string(),
            hint: Some("Use a language code like en, es, de.".to_string()),
            examples: vec!["inline messages list --chat-id 123 --translate en".to_string()],
        }
    }

    pub(crate) fn not_found_user_id(user_id: i64) -> Self {
        Self {
            code: "not_found",
            message: format!("Not found: no user with id {user_id} that you can see"),
            hint: Some("Run `inline users list` to see available user IDs.".to_string()),
            examples: vec!["inline users list".to_string()],
        }
    }

    pub(crate) fn not_found_message(message_id: i64) -> Self {
        Self {
            code: "invalid_args",
            message: format!("Message {message_id} was not found in that chat."),
            hint: Some("Message ids are per chat; check --chat-id or --user-id.".to_string()),
            examples: Vec::new(),
        }
    }

    /// The bot exists; only its access is missing. Creating it again would fail
    /// on a taken username.
    pub(crate) fn bot_not_shared(
        name: &str,
        bot_user_id: i64,
        error: &(dyn std::error::Error + 'static),
    ) -> Self {
        Self {
            code: "bot_not_shared",
            message: format!(
                "Created bot {name} (id {bot_user_id}), but sharing it failed: {}",
                json_cli_error_from_error(error).message
            ),
            hint: Some(format!(
                "The bot is ready and private. Share it with `inline bots access grant --bot-user-id {bot_user_id}`."
            )),
            examples: Vec::new(),
        }
    }

    /// Some of several files were sent before one failed. Sending them all
    /// again would post the first ones twice, and so would sending the failed
    /// one again when only the server's answer was lost.
    pub(crate) fn partly_sent(
        sent: &[&str],
        failed: &str,
        not_tried: &[&str],
        error: &(dyn std::error::Error + 'static),
    ) -> Self {
        let error = json_cli_error_from_error(error);
        let sent = sent.join(", ");
        let (message, hint) = if error.code == "commit_outcome_unknown" {
            let mut message = format!("Sent {sent}. {failed} may or may not have been sent.");
            let mut hint = format!("Check the chat for {failed} before sending it again.");
            if !not_tried.is_empty() {
                message.push_str(&format!(" Not sent: {}.", not_tried.join(", ")));
                hint.push_str(" Then send only the files that are missing.");
            }
            (message, hint)
        } else {
            let not_sent = [&[failed], not_tried].concat().join(", ");
            (
                format!("Sent {sent}. Not sent: {not_sent}. {}", error.message),
                "Send only the files that are missing.".to_string(),
            )
        };
        Self {
            code: "partly_sent",
            message,
            hint: Some(hint),
            examples: Vec::new(),
        }
    }

    pub(crate) fn interactive_required(action: impl Into<String>, examples: Vec<String>) -> Self {
        let action = action.into();
        Self {
            code: "interactive_required",
            message: format!("Interactive terminal required: {action}"),
            hint: Some(
                "This command needs a terminal prompt. For automation, use an existing token via INLINE_TOKEN or run an explicit non-interactive command."
                    .to_string(),
            ),
            examples,
        }
    }

    pub(crate) fn search_needs_sign_in(uses_env_token: bool) -> Self {
        let (message, hint) = if uses_env_token {
            (
                "Search across chats doesn't work with INLINE_TOKEN.",
                "Unset it and run `inline login --browser`, or search one chat with --chat-id or --user-id.",
            )
        } else {
            (
                "Search across chats needs a browser sign-in.",
                "Run `inline login --browser`, or search one chat with --chat-id or --user-id.",
            )
        };
        Self {
            code: "sign_in_required",
            message: message.to_string(),
            hint: Some(hint.to_string()),
            examples: vec!["inline search \"release checklist\" --chat-id 123".to_string()],
        }
    }

    pub(crate) fn not_authenticated() -> Self {
        Self {
            code: "not_authenticated",
            message: "No token found. Run `inline auth login` first.".to_string(),
            hint: Some(
                "Agents and CI can pass a token with the INLINE_TOKEN environment variable."
                    .to_string(),
            ),
            examples: vec![
                "inline auth login".to_string(),
                "INLINE_TOKEN=... inline auth me --json".to_string(),
            ],
        }
    }

    pub(crate) fn mac_app_auth_cancelled(detail: Option<String>) -> Self {
        Self {
            code: "mac_app_auth_cancelled",
            message: detail.unwrap_or_else(|| "Inline for Mac cancelled CLI sign-in.".to_string()),
            hint: Some("Try again from Inline for Mac or use email/phone login.".to_string()),
            examples: vec!["inline login".to_string()],
        }
    }

    pub(crate) fn mac_app_auth_user_mismatch() -> Self {
        Self {
            code: "mac_app_auth_user_mismatch",
            message: "Inline for Mac returned credentials for a different Inline account."
                .to_string(),
            hint: Some("Keep the same Inline account active in the app and try again.".to_string()),
            examples: Vec::new(),
        }
    }

    pub(crate) fn unexpected_api_response(
        context: impl Into<String>,
        detail: impl Into<String>,
    ) -> Self {
        let context = context.into();
        let detail = detail.into();
        Self {
            code: "unexpected_api_response",
            message: format!("Unexpected API response for {context}: {detail}"),
            hint: Some(
                "The server returned a success response that is missing required data. This usually means the CLI and server API versions are out of sync."
                    .to_string(),
            ),
            examples: vec![
                "inline update".to_string(),
                "inline doctor --json".to_string(),
            ],
        }
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        writeln!(f, "{}", self.message)?;
        if let Some(hint) = &self.hint {
            writeln!(f)?;
            writeln!(f, "Hint: {hint}")?;
        }
        if !self.examples.is_empty() {
            writeln!(f)?;
            writeln!(f, "Examples:")?;
            for example in &self.examples {
                writeln!(f, "  {example}")?;
            }
        }
        Ok(())
    }
}

impl std::error::Error for CliError {}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(crate) struct ForwardAttemptFailed(#[source] pub(crate) Box<dyn std::error::Error>);

#[derive(Debug)]
pub(crate) struct HttpStatusCliError {
    pub(crate) code: &'static str,
    pub(crate) message: String,
    pub(crate) status: u16,
    pub(crate) body: Option<String>,
    pub(crate) hint: Option<String>,
}

impl HttpStatusCliError {
    pub(crate) fn download_failed(status: u16, body: Option<String>) -> Self {
        Self {
            code: "download_http_status",
            message: format!("Download failed with HTTP {status}"),
            status,
            body,
            hint: Some(
                "The attachment URL was reachable but returned a non-success HTTP status. The file may have expired or access may be denied."
                    .to_string(),
            ),
        }
    }
}

impl std::fmt::Display for HttpStatusCliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        writeln!(f, "{}", self.message)?;
        if let Some(body) = &self.body {
            writeln!(f)?;
            writeln!(f, "Response body: {body}")?;
        }
        if let Some(hint) = &self.hint {
            writeln!(f)?;
            writeln!(f, "Hint: {hint}")?;
        }
        Ok(())
    }
}

impl std::error::Error for HttpStatusCliError {}

pub(crate) fn json_cli_error_from_error(error: &(dyn std::error::Error + 'static)) -> JsonCliError {
    if let Some(error) = error.downcast_ref::<ForwardAttemptFailed>() {
        let mut payload = json_cli_error_from_error(error.0.as_ref());
        let warning = "Forwarding may have delivered some or all messages. Inspect the destination before retrying; forwarding is not idempotent.";
        payload.hint = Some(match payload.hint {
            Some(hint) => format!("{hint} {warning}"),
            None => warning.into(),
        });
        return payload;
    }
    if let Some(cli_error) = error.downcast_ref::<CliError>() {
        let mut payload = JsonCliError::new(cli_error.code, cli_error.message.clone());
        payload.hint = cli_error.hint.clone();
        payload.examples = cli_error.examples.clone();
        return payload;
    }

    if let Some(status_error) = error.downcast_ref::<HttpStatusCliError>() {
        let mut payload = JsonCliError::new(status_error.code, status_error.message.clone());
        payload.status = Some(status_error.status);
        payload.body = status_error.body.clone();
        payload.hint = status_error.hint.clone();
        return payload;
    }

    if find_error_in_chain::<BridgeAlreadyRunning>(error).is_some() {
        let mut payload =
            JsonCliError::new("bridge_already_running", BridgeAlreadyRunning.to_string());
        payload.hint = Some(
            "Only one bridge process can serve an account. Check it with `inline bridge status`, or stop it with `inline bridge stop` before starting another."
                .to_string(),
        );
        return payload;
    }

    if let Some(setup) = find_error_in_chain::<BridgeSetupRequired>(error) {
        let mut payload = JsonCliError::new("bridge_setup_required", setup.message.clone());
        payload.hint = Some(
            "Run Inline agent setup again for this agent (for example `inline setup codex`), then check `inline bridge status`."
                .to_string(),
        );
        return payload;
    }

    if let Some(host_error) = error.downcast_ref::<ProcessHostError>() {
        let (code, hint) = match host_error {
            ProcessHostError::ProviderExited(_) => (
                "provider_child_exit",
                "The local agent process exited unsuccessfully. Inspect the bridge logs for the provider's startup or shutdown reason.",
            ),
            ProcessHostError::Io(_) => (
                "provider_host_io",
                "The provider supervisor encountered a local I/O error. Inspect the bridge logs and local process state.",
            ),
        };
        let mut payload = JsonCliError::new(code, host_error.to_string());
        payload.hint = Some(hint.into());
        return payload;
    }

    if let Some(api_error) = error.downcast_ref::<ApiError>() {
        return json_cli_error_from_api_error(api_error);
    }

    if let Some(realtime_error) = error.downcast_ref::<RealtimeError>() {
        return json_cli_error_from_realtime_error(realtime_error);
    }

    if let Some(realtime_error) = error.downcast_ref::<InlineProtocolV3Error>() {
        return json_cli_error_from_v3_error(realtime_error);
    }

    if let Some(http_error) = error.downcast_ref::<reqwest::Error>() {
        return json_cli_error_from_http_error(http_error);
    }

    if let Some(io_error) = error.downcast_ref::<std::io::Error>() {
        return json_cli_error_from_io_error(io_error);
    }

    if let Some(json_error) = find_error_in_chain::<serde_json::Error>(error) {
        return json_cli_error_from_json_error(json_error);
    }

    if let Some(io_error) = find_error_in_chain::<std::io::Error>(error) {
        return json_cli_error_from_io_error(io_error);
    }

    JsonCliError::new("error", error.to_string())
}

pub(crate) fn human_cli_error_from_error(error: &(dyn std::error::Error + 'static)) -> String {
    let payload = crate::diagnostics::error_payload(error);
    human_cli_error(&payload)
}

pub(crate) fn human_cli_error(payload: &JsonCliError) -> String {
    format_human_cli_error(payload, &style_error_label("Error"))
}

fn format_human_cli_error(payload: &JsonCliError, error_label: &str) -> String {
    let mut output = String::new();
    writeln!(&mut output, "{error_label}: {}", payload.message).expect("write string");
    writeln!(&mut output, "Code: {}", payload.code).expect("write string");

    if let Some(status) = payload.status {
        writeln!(&mut output, "Status: {status}").expect("write string");
    }

    if let Some(api_error) = &payload.api_error {
        match payload.api_error_code {
            Some(code) => {
                writeln!(&mut output, "API error: {api_error} ({code})").expect("write string")
            }
            None => writeln!(&mut output, "API error: {api_error}").expect("write string"),
        }
    }

    if let Some(body) = &payload.body {
        writeln!(&mut output).expect("write string");
        writeln!(&mut output, "Response: {body}").expect("write string");
    }

    if let Some(hint) = &payload.hint {
        writeln!(&mut output).expect("write string");
        writeln!(&mut output, "Hint: {hint}").expect("write string");
    }

    if !payload.examples.is_empty() {
        writeln!(&mut output).expect("write string");
        writeln!(&mut output, "Examples:").expect("write string");
        for example in &payload.examples {
            writeln!(&mut output, "  {example}").expect("write string");
        }
    }

    if let Some(path) = &payload.diagnostic_report_path {
        writeln!(&mut output).expect("write string");
        writeln!(&mut output, "Diagnostic report: {path}").expect("write string");
        writeln!(
            &mut output,
            "Review this report, then attach it when contacting Inline support."
        )
        .expect("write string");
    }

    output.trim_end_matches('\n').to_string()
}

fn style_error_label(value: &str) -> String {
    if should_use_stderr_color() {
        format!("\x1b[1;31m{value}\x1b[0m")
    } else {
        value.to_string()
    }
}

fn should_use_stderr_color() -> bool {
    crate::output::color_enabled(io::stderr().is_terminal())
}

fn find_error_in_chain<'a, T: std::error::Error + 'static>(
    mut error: &'a (dyn std::error::Error + 'static),
) -> Option<&'a T> {
    loop {
        if let Some(found) = error.downcast_ref::<T>() {
            return Some(found);
        }
        error = error.source()?;
    }
}

fn json_cli_error_from_http_error(error: &reqwest::Error) -> JsonCliError {
    let mut payload = JsonCliError::new("network_error", error.to_string());
    payload.status = error.status().map(|status| status.as_u16());
    payload.hint = Some(
        "Check network connectivity, configured Inline URLs, and attachment URLs.".to_string(),
    );
    payload
}

fn json_cli_error_from_io_error(error: &std::io::Error) -> JsonCliError {
    use std::io::ErrorKind;
    // Our own message, not the system's: it already says what is wrong, and
    // the disk has nothing to do with it.
    if error.get_ref().is_some() {
        match error.kind() {
            ErrorKind::InvalidInput => return JsonCliError::invalid_args(error.to_string()),
            ErrorKind::NotFound => return JsonCliError::new("not_found", error.to_string()),
            _ => {}
        }
    }
    let timed_out = error.kind() == std::io::ErrorKind::TimedOut;
    let mut payload = JsonCliError::new(
        if timed_out { "timeout" } else { "io_error" },
        error.to_string(),
    );
    payload.hint = Some(if timed_out {
        "The operation did not finish before its deadline. Inspect the command's diagnostics before retrying."
            .to_string()
    } else {
        "Check file paths, directory permissions, and available disk space.".to_string()
    });
    payload
}

fn json_cli_error_from_json_error(error: &serde_json::Error) -> JsonCliError {
    let mut payload = JsonCliError::new("json_error", error.to_string());
    payload.hint =
        Some("The CLI could not encode or decode JSON in the expected shape.".to_string());
    payload
}

fn json_cli_error_from_api_error(error: &ApiError) -> JsonCliError {
    match error {
        ApiError::InvalidBaseUrl { message, .. } => {
            let mut payload = JsonCliError::new("invalid_api_base_url", message.clone());
            payload.hint = Some("Set INLINE_API_BASE_URL to an http(s) API base URL.".to_string());
            payload
        }
        ApiError::Api {
            status,
            error,
            error_code,
            description,
        } => {
            let mut payload = JsonCliError::new("api_error", description.clone());
            payload.status = *status;
            payload.api_error = Some(error.clone());
            payload.api_error_code = *error_code;
            payload.hint = Some("The Inline API rejected the request.".to_string());
            payload
        }
        ApiError::Status {
            status,
            message,
            body,
        } => {
            let mut payload = JsonCliError::new(
                "api_http_status",
                format!("Inline API returned HTTP {status}: {message}"),
            );
            payload.status = Some(*status);
            payload.body = body.clone();
            payload.hint =
                Some("The server did not return a standard Inline API error envelope.".to_string());
            payload
        }
        ApiError::Http(err) => {
            let mut payload = json_cli_error_from_http_error(err);
            payload.hint = Some("Check network connectivity and INLINE_API_BASE_URL.".to_string());
            payload
        }
        ApiError::Io(err) => json_cli_error_from_io_error(err),
        ApiError::Json(err) => {
            let mut payload = JsonCliError::new("api_decode_error", err.to_string());
            payload.hint =
                Some("The server response was not in the expected JSON shape.".to_string());
            payload
        }
        ApiError::InvalidInput { message } => {
            let mut payload = JsonCliError::new("invalid_api_input", message.clone());
            payload.hint =
                Some("Check command arguments and generated attachment metadata.".to_string());
            payload
        }
        _ => {
            let mut payload = JsonCliError::new("api_error", error.to_string());
            payload.hint = Some("The Inline API request failed.".to_string());
            payload
        }
    }
}

/// Inline does not know the chat or person, or no direct chat exists yet.
pub(crate) fn is_invalid_peer(error: &(dyn std::error::Error + 'static)) -> bool {
    let invalid = proto::rpc_error::Code::PeerIdInvalid as i32;
    matches!(
        error.downcast_ref::<RealtimeError>(),
        Some(RealtimeError::RpcError { error_code, .. }) if *error_code == invalid
    ) || matches!(
        error.downcast_ref::<InlineProtocolV3Error>(),
        Some(InlineProtocolV3Error::Rpc { error_code, .. }) if *error_code == invalid
    )
}

/// What to try next, for server errors that name a wrong or missing chat.
fn rpc_error_hint(api_error: &str) -> Option<String> {
    let hint = match api_error {
        "PEER_ID_INVALID" => {
            "Check the id. `inline chats list` and `inline users list` show the ones you can use. For a person you have no direct chat with yet, open one with `inline chats create-dm`."
        }
        "CHAT_ID_INVALID" => {
            "Check the id. `inline chats list` and `inline users list` show the ones you can use."
        }
        _ => return None,
    };
    Some(hint.to_string())
}

fn json_cli_error_from_v3_error(error: &InlineProtocolV3Error) -> JsonCliError {
    use InlineProtocolV3Error as V3;
    if let V3::Rpc {
        status,
        error_code,
        message,
    } = error
    {
        let mut payload = JsonCliError::new("rpc_error", message.clone());
        payload.status = (100..=599).contains(status).then_some(*status as u16);
        payload.api_error_code = Some(*error_code);
        payload.api_error = inline_protocol::proto::rpc_error::Code::try_from(*error_code)
            .ok()
            .map(|code| code.as_str_name().to_string());
        payload.hint = payload.api_error.as_deref().and_then(rpc_error_hint);
        return payload;
    }
    let (code, hint) = match error {
        V3::AuthorizationInvalidated => (
            "authentication_invalidated",
            Some("Sign in again to refresh the revoked Inline session."),
        ),
        V3::CommitOutcomeUnknown => (
            "commit_outcome_unknown",
            Some("Refresh authoritative state before retrying this action."),
        ),
        V3::Closed => (
            "realtime_connection_closed",
            Some("Check network connectivity and INLINE_REALTIME_URL."),
        ),
        V3::Timeout => (
            "realtime_timeout",
            Some("Check network connectivity and INLINE_REALTIME_URL."),
        ),
        V3::WebSocket(_) => (
            "websocket_error",
            Some("Check network connectivity and INLINE_REALTIME_URL."),
        ),
        V3::UnexpectedResponse => (
            "unexpected_rpc_result",
            Some(
                "The realtime server returned a result shape that does not match the requested method.",
            ),
        ),
        V3::Schema(_) | V3::Protocol => ("protocol_decode_error", None),
        V3::InvalidKey => ("invalid_realtime_key", None),
        V3::UpdateBufferOverflow => (
            "realtime_update_buffer_overflow",
            Some("Reconnect and refresh authoritative state before continuing."),
        ),
        V3::Rpc { .. } => unreachable!("RPC error handled above"),
        _ => (
            "realtime_error",
            Some("Refresh authoritative state and check network connectivity before continuing."),
        ),
    };
    let mut payload = JsonCliError::new(code, error.to_string());
    payload.hint = hint.map(str::to_string);
    payload
}

fn json_cli_error_from_realtime_error(error: &RealtimeError) -> JsonCliError {
    match error {
        RealtimeError::InvalidUrl { message, .. } => {
            let mut payload = JsonCliError::new("invalid_realtime_url", message.clone());
            payload.hint = Some("Set INLINE_REALTIME_URL to a ws(s) realtime URL.".to_string());
            payload
        }
        RealtimeError::InvalidHeaderValue { field } => {
            let mut payload = JsonCliError::new(
                "invalid_realtime_client_identity",
                format!("{field} contains characters that are invalid in realtime headers"),
            );
            payload.hint =
                Some("Use a valid Inline client identity for realtime connections.".to_string());
            payload
        }
        RealtimeError::RpcError {
            code,
            error_code,
            error_name,
            message,
            friendly,
            ..
        } => {
            let mut payload = JsonCliError::new("rpc_error", friendly.clone());
            if (100..=599).contains(code) {
                payload.status = Some(*code as u16);
            }
            payload.api_error = Some(error_name.clone());
            payload.hint = rpc_error_hint(error_name);
            payload.api_error_code = Some(*error_code);
            if !message.trim().is_empty() {
                payload.body = Some(message.clone());
            }
            payload
        }
        RealtimeError::ConnectionError {
            reason,
            reason_name,
            friendly,
        } => {
            let mut payload = JsonCliError::new("realtime_connection_error", friendly.clone());
            payload.api_error = Some(reason_name.clone());
            payload.api_error_code = Some(*reason);
            payload.hint = Some(realtime_connection_error_hint(reason_name).to_string());
            payload
        }
        RealtimeError::ConnectionClosed => {
            let mut payload = JsonCliError::new("realtime_connection_closed", error.to_string());
            payload.hint = Some("Check network connectivity and INLINE_REALTIME_URL.".to_string());
            payload
        }
        RealtimeError::AuthenticationInvalidated => {
            let mut payload = JsonCliError::new("authentication_invalidated", error.to_string());
            payload.hint = Some("Sign in again to refresh the revoked Inline session.".to_string());
            payload
        }
        RealtimeError::Timeout { .. } => {
            let mut payload = JsonCliError::new("realtime_timeout", error.to_string());
            payload.hint = Some("Check network connectivity and INLINE_REALTIME_URL.".to_string());
            payload
        }
        RealtimeError::CommitOutcomeUnknown => {
            let mut payload = JsonCliError::new("commit_outcome_unknown", error.to_string());
            payload.hint =
                Some("Refresh authoritative state before retrying this action.".to_string());
            payload
        }
        RealtimeError::WebSocket(err) => {
            let mut payload = JsonCliError::new("websocket_error", err.to_string());
            payload.hint = Some("Check network connectivity and INLINE_REALTIME_URL.".to_string());
            payload
        }
        RealtimeError::Protocol(err) => JsonCliError::new("protocol_decode_error", err.to_string()),
        RealtimeError::MissingResult => JsonCliError::new("missing_rpc_result", error.to_string()),
        RealtimeError::UnexpectedResult { .. } => {
            let mut payload = JsonCliError::new("unexpected_rpc_result", error.to_string());
            payload.hint = Some(
                "The realtime server returned a result shape that does not match the requested method."
                    .to_string(),
            );
            payload
        }
        _ => {
            let mut payload = JsonCliError::new("realtime_error", error.to_string());
            payload.hint = Some("Check network connectivity and INLINE_REALTIME_URL.".to_string());
            payload
        }
    }
}

fn realtime_connection_error_hint(reason_name: &str) -> &'static str {
    match reason_name {
        "UNAUTHORIZED" | "INVALID_AUTH" | "SESSION_REVOKED" => {
            "The realtime server rejected the current token. Run `inline auth login` again or pass a fresh token with INLINE_TOKEN."
        }
        _ => {
            "The realtime server rejected the connection. Check INLINE_REALTIME_URL and authentication."
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug)]
    struct SourceWrapper<E: std::error::Error + 'static> {
        source: E,
    }

    impl<E: std::error::Error + 'static> std::fmt::Display for SourceWrapper<E> {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "wrapped error")
        }
    }

    impl<E: std::error::Error + 'static> std::error::Error for SourceWrapper<E> {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            Some(&self.source)
        }
    }

    #[test]
    fn a_partly_sent_album_says_which_file_is_in_doubt() {
        let lost = inline_sdk::RealtimeError::CommitOutcomeUnknown;
        let error = CliError::partly_sent(&["a.png"], "b.png", &["c.png"], &lost);
        assert_eq!(
            error.message,
            "Sent a.png. b.png may or may not have been sent. Not sent: c.png."
        );
        assert_eq!(
            error.hint.as_deref(),
            Some(
                "Check the chat for b.png before sending it again. Then send only the files that are missing."
            )
        );
        let error = CliError::partly_sent(&["a.png"], "b.png", &[], &lost);
        assert_eq!(
            error.message,
            "Sent a.png. b.png may or may not have been sent."
        );

        let refused = CliError::invalid_args("Too large.");
        let error = CliError::partly_sent(&["a.png"], "b.png", &["c.png"], &refused);
        assert_eq!(
            error.message,
            "Sent a.png. Not sent: b.png, c.png. Too large."
        );
    }

    #[test]
    fn our_own_messages_are_not_reported_as_disk_errors() {
        use std::io::{Error, ErrorKind};
        let ours = json_cli_error_from_error(&Error::new(ErrorKind::InvalidInput, "no such agent"));
        assert_eq!(ours.code, "invalid_args");
        assert_eq!(ours.message, "no such agent");
        let missing = json_cli_error_from_error(&Error::new(ErrorKind::NotFound, "no such bot"));
        assert_eq!(missing.code, "not_found");
        let system = json_cli_error_from_error(&Error::from_raw_os_error(2));
        assert_eq!(system.code, "io_error");
    }

    #[test]
    fn v3_errors_keep_machine_readable_rpc_auth_and_uncertain_commit_details() {
        let payload = json_cli_error_from_error(&InlineProtocolV3Error::Rpc {
            status: 403,
            error_code: 1,
            message: "access denied".into(),
        });
        assert_eq!(payload.code, "rpc_error");
        assert_eq!(payload.status, Some(403));
        assert_eq!(payload.api_error_code, Some(1));
        for (error, code, recovery) in [
            (
                InlineProtocolV3Error::AuthorizationInvalidated,
                "authentication_invalidated",
                "Sign in again",
            ),
            (
                InlineProtocolV3Error::CommitOutcomeUnknown,
                "commit_outcome_unknown",
                "Refresh authoritative state",
            ),
        ] {
            let payload = json_cli_error_from_error(&ForwardAttemptFailed(Box::new(error)));
            assert_eq!(payload.code, code);
            let hint = payload.hint.unwrap();
            assert!(hint.contains(recovery));
            assert!(hint.contains("Inspect the destination before retrying"));
        }
    }

    #[test]
    fn failed_forward_keeps_auth_recovery_and_adds_delivery_guidance() {
        let error = ForwardAttemptFailed(Box::new(RealtimeError::AuthenticationInvalidated));
        let payload = json_cli_error_from_error(&error);
        assert_eq!(payload.code, "authentication_invalidated");
        let hint = payload.hint.unwrap();
        assert!(hint.contains("Sign in again"));
        assert!(hint.contains("Inspect the destination before retrying"));
    }

    #[test]
    fn already_reported_failures_are_detected_through_error_sources() {
        assert!(is_reported_cli_failure(&ReportedCliFailure));
        assert!(is_reported_cli_failure(&SourceWrapper {
            source: ReportedCliFailure,
        }));
        assert!(!is_reported_cli_failure(&io::Error::other("unreported")));
    }

    #[test]
    fn destructive_confirmation_errors_are_structured() {
        let err = CliError::confirmation_required();
        assert_eq!(err.code, "confirmation_required");
        assert!(err.message.contains("--yes"));
        assert!(err.message.contains("-y"));
        assert!(err.hint.as_deref().unwrap_or("").contains("--yes"));
        assert!(err.hint.as_deref().unwrap_or("").contains("-y"));
        assert!(!err.examples.is_empty());
    }

    #[test]
    fn human_errors_surface_a_saved_diagnostic_report() {
        let mut payload = JsonCliError::new("timeout", "bridge start timed out");
        payload.diagnostic_report_path = Some("/tmp/inline-diagnostics.log".to_string());

        let rendered = format_human_cli_error(&payload, "Error");
        assert!(rendered.contains("Diagnostic report: /tmp/inline-diagnostics.log"));
        assert!(rendered.contains("attach it when contacting Inline support"));
    }

    #[test]
    fn api_errors_map_to_agent_json_fields() {
        let err = ApiError::Api {
            status: Some(400),
            error: "INVALID_CODE".to_string(),
            error_code: Some(123),
            description: "Code is invalid".to_string(),
        };

        let payload = json_cli_error_from_error(&err);
        assert_eq!(payload.code, "api_error");
        assert_eq!(payload.message, "Code is invalid");
        assert_eq!(payload.status, Some(400));
        assert_eq!(payload.api_error.as_deref(), Some("INVALID_CODE"));
        assert_eq!(payload.api_error_code, Some(123));
    }

    #[test]
    fn api_http_errors_reuse_network_error_mapping() {
        inline_sdk::tls::ensure_crypto_provider();
        let http_error = reqwest::Client::new().get("http://").build().unwrap_err();
        let err = ApiError::Http(http_error);
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "network_error");
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("INLINE_API_BASE_URL")
        );
    }

    #[test]
    fn io_timeouts_have_a_machine_readable_timeout_code() {
        let error = io::Error::new(io::ErrorKind::TimedOut, "operation exceeded 90 seconds");
        let payload = json_cli_error_from_error(&error);

        assert_eq!(payload.code, "timeout");
        assert!(payload.message.contains("90 seconds"));
        assert!(
            payload
                .hint
                .as_deref()
                .is_some_and(|hint| hint.contains("deadline"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn provider_child_exit_is_not_reported_as_file_io() {
        use std::os::unix::process::ExitStatusExt;

        let child = ProcessHostError::ProviderExited(std::process::ExitStatus::from_raw(1 << 8));
        let payload = json_cli_error_from_error(&child);
        assert_eq!(payload.code, "provider_child_exit");
        assert!(payload.message.contains("exit status: 1"));
        assert!(payload.hint.unwrap().contains("bridge logs"));

        let host = ProcessHostError::Io(io::Error::other("lock failed"));
        let payload = json_cli_error_from_error(&host);
        assert_eq!(payload.code, "provider_host_io");
    }

    #[test]
    fn bridge_lock_contention_is_not_reported_as_file_io() {
        let error: Box<dyn std::error::Error> = BridgeAlreadyRunning.into();
        let payload = json_cli_error_from_error(error.as_ref());
        assert_eq!(payload.code, "bridge_already_running");
        assert!(payload.message.contains("already running"));
        let hint = payload.hint.expect("lock contention hint");
        assert!(hint.contains("inline bridge status"));
        assert!(!hint.contains("disk space"));
    }

    #[test]
    fn bridge_setup_requirements_keep_their_own_code() {
        let error: Box<dyn std::error::Error> = BridgeSetupRequired::new(
            "owner_credential_missing",
            "the Inline sign-in for this bridge is missing",
        )
        .into();
        let payload = json_cli_error_from_error(error.as_ref());
        assert_eq!(payload.code, "bridge_setup_required");
        assert_eq!(
            payload.message,
            "the Inline sign-in for this bridge is missing"
        );
        let hint = payload.hint.expect("setup hint");
        assert!(hint.contains("inline setup"));
        assert!(!hint.contains("disk space"));
    }

    #[test]
    fn provider_integration_failures_do_not_collapse_into_generic_io_errors() {
        let error = CliError::provider_integration_failed(
            "Codex authentication probe failed: executable unavailable",
        );
        let payload = json_cli_error_from_error(&error);

        assert_eq!(payload.code, "provider_integration_failed");
        assert!(
            payload
                .message
                .contains("Codex authentication probe failed")
        );
        assert!(
            payload
                .hint
                .as_deref()
                .is_some_and(|hint| hint.contains("signed in"))
        );
    }

    #[test]
    fn invalid_api_base_urls_are_structured() {
        let err = ApiError::InvalidBaseUrl {
            url: "inline.test".to_string(),
            message: "relative URL without a base".to_string(),
        };
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "invalid_api_base_url");
        assert_eq!(payload.message, "relative URL without a base");
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("INLINE_API_BASE_URL")
        );
    }

    #[test]
    fn invalid_realtime_urls_are_structured() {
        let err = RealtimeError::InvalidUrl {
            url: "inline.test".to_string(),
            message: "relative URL without a base".to_string(),
        };
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "invalid_realtime_url");
        assert_eq!(payload.message, "relative URL without a base");
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("INLINE_REALTIME_URL")
        );
    }

    #[test]
    fn invalid_realtime_client_identity_is_structured() {
        let err = RealtimeError::InvalidHeaderValue {
            field: "client_type",
        };
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "invalid_realtime_client_identity");
        assert!(payload.message.contains("client_type"));
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("client identity")
        );
    }

    #[test]
    fn realtime_timeouts_are_structured() {
        let err = RealtimeError::Timeout {
            operation: "rpc",
            timeout: std::time::Duration::from_secs(60),
        };
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "realtime_timeout");
        assert!(payload.message.contains("rpc"));
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("INLINE_REALTIME_URL")
        );
    }

    #[test]
    fn typed_realtime_result_mismatches_are_structured() {
        let err = RealtimeError::UnexpectedResult {
            method: "GET_CHATS",
            expected: "GetChats",
            actual: "GetMe",
        };
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "unexpected_rpc_result");
        assert!(payload.message.contains("GET_CHATS"));
        assert!(payload.message.contains("GetChats"));
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("result shape")
        );
    }

    #[test]
    fn api_io_errors_reuse_io_error_mapping() {
        let err = ApiError::Io(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "upload unreadable",
        ));
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "io_error");
        assert!(payload.message.contains("upload unreadable"));
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("directory permissions")
        );
    }

    #[test]
    fn auth_missing_token_errors_are_structured() {
        let err = CliError::not_authenticated();
        assert_eq!(err.code, "not_authenticated");
        assert!(err.hint.as_deref().unwrap_or("").contains("INLINE_TOKEN"));
        assert!(!err.examples.is_empty());
    }

    #[test]
    fn human_errors_include_code_hint_and_examples() {
        let err = CliError::not_authenticated();
        let payload = json_cli_error_from_error(&err);
        let text = format_human_cli_error(&payload, "Error");

        assert!(text.starts_with("Error: No token found."));
        assert!(text.contains("\nCode: not_authenticated\n"));
        assert!(text.contains("\nHint: Agents and CI can pass a token"));
        assert!(text.contains("\nExamples:\n  inline auth login"));
    }

    #[test]
    fn invalid_args_errors_map_to_agent_json_fields() {
        let err = CliError::invalid_args("Provide --public or --private");
        let payload = json_cli_error_from_error(&err);
        assert_eq!(payload.code, "invalid_args");
        assert_eq!(payload.message, "Provide --public or --private");
        assert!(payload.hint.as_deref().unwrap_or("").contains("--help"));
    }

    #[test]
    fn stdin_not_piped_errors_are_structured() {
        let err = CliError::stdin_not_piped();
        assert_eq!(err.code, "stdin_not_piped");
        assert!(err.hint.as_deref().unwrap_or("").contains("Pipe"));
        assert!(!err.examples.is_empty());

        let payload = json_cli_error_from_error(&err);
        assert_eq!(payload.code, "stdin_not_piped");
        assert!(payload.message.contains("terminal"));
        assert!(payload.hint.as_deref().unwrap_or("").contains("--text"));
    }

    #[test]
    fn http_status_errors_map_to_agent_json_fields() {
        let err = HttpStatusCliError::download_failed(403, Some("forbidden".to_string()));
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "download_http_status");
        assert_eq!(payload.message, "Download failed with HTTP 403");
        assert_eq!(payload.status, Some(403));
        assert_eq!(payload.body.as_deref(), Some("forbidden"));
        assert!(payload.hint.as_deref().unwrap_or("").contains("attachment"));
    }

    #[test]
    fn human_errors_include_status_api_error_and_response_body() {
        let err = ApiError::Api {
            status: Some(400),
            error: "USERNAME_INVALID".to_string(),
            error_code: Some(5),
            description: "Username is invalid".to_string(),
        };
        let payload = json_cli_error_from_error(&err);
        let text = format_human_cli_error(&payload, "Error");

        assert!(text.contains("Error: Username is invalid"));
        assert!(text.contains("Code: api_error"));
        assert!(text.contains("Status: 400"));
        assert!(text.contains("API error: USERNAME_INVALID (5)"));

        let download_err = HttpStatusCliError::download_failed(403, Some("forbidden".to_string()));
        let payload = json_cli_error_from_error(&download_err);
        let text = format_human_cli_error(&payload, "Error");

        assert!(text.contains("Code: download_http_status"));
        assert!(text.contains("Status: 403"));
        assert!(text.contains("Response: forbidden"));
    }

    #[test]
    fn direct_reqwest_errors_map_to_agent_json_fields() {
        inline_sdk::tls::ensure_crypto_provider();
        let err = reqwest::Client::new().get("http://").build().unwrap_err();
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "network_error");
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("network connectivity")
        );
    }

    #[test]
    fn direct_io_errors_map_to_agent_json_fields() {
        let err = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "no access");
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "io_error");
        assert!(payload.message.contains("no access"));
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("file paths")
        );
    }

    #[test]
    fn direct_json_errors_map_to_agent_json_fields() {
        let err = serde_json::from_str::<serde_json::Value>("{").unwrap_err();
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "json_error");
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or_default()
                .contains("encode or decode JSON")
        );
    }

    #[test]
    fn source_io_errors_map_to_agent_json_fields() {
        let err = SourceWrapper {
            source: std::io::Error::new(std::io::ErrorKind::PermissionDenied, "wrapped no access"),
        };
        let payload = json_cli_error_from_error(&err);

        assert_eq!(payload.code, "io_error");
        assert!(payload.message.contains("wrapped no access"));
    }

    #[test]
    fn unexpected_api_response_errors_are_structured() {
        let err = CliError::unexpected_api_response("uploadFile", "missing media id");
        assert_eq!(err.code, "unexpected_api_response");
        assert!(err.message.contains("uploadFile"));
        assert!(
            err.hint
                .as_deref()
                .unwrap_or("")
                .contains("missing required data")
        );
        assert!(!err.examples.is_empty());

        let payload = json_cli_error_from_error(&err);
        assert_eq!(payload.code, "unexpected_api_response");
        assert!(payload.message.contains("missing media id"));
        assert!(payload.hint.as_deref().unwrap_or("").contains("server"));
    }

    #[test]
    fn nonterminal_realtime_connection_errors_map_reason_to_agent_json_fields() {
        let err = RealtimeError::ConnectionError {
            reason: 1,
            reason_name: "UNAUTHORIZED".to_string(),
            friendly: "Realtime connection unauthorized".to_string(),
        };

        let payload = json_cli_error_from_error(&err);
        assert_eq!(payload.code, "realtime_connection_error");
        assert_eq!(payload.message, "Realtime connection unauthorized");
        assert_eq!(payload.api_error.as_deref(), Some("UNAUTHORIZED"));
        assert_eq!(payload.api_error_code, Some(1));
        assert!(
            payload
                .hint
                .as_deref()
                .unwrap_or("")
                .contains("INLINE_TOKEN")
        );
    }

    #[test]
    fn authenticated_transport_revocation_has_a_distinct_agent_error() {
        let payload = json_cli_error_from_realtime_error(&RealtimeError::AuthenticationInvalidated);
        assert_eq!(payload.code, "authentication_invalidated");
        assert!(
            payload
                .hint
                .as_deref()
                .is_some_and(|hint| hint.contains("Sign in again"))
        );
    }

    #[test]
    fn an_invalid_peer_is_known_on_both_transports() {
        let v3 = |error_code| InlineProtocolV3Error::Rpc {
            status: 400,
            error_code,
            message: String::new(),
        };
        let v2 = RealtimeError::RpcError {
            code: 400,
            error_code: 5,
            error_name: "PEER_ID_INVALID".to_string(),
            message: String::new(),
            friendly: String::new(),
            retry_after_seconds: None,
        };
        assert!(is_invalid_peer(&v2));
        assert!(is_invalid_peer(&v3(5)));
        assert!(!is_invalid_peer(&v3(4)));
    }

    #[test]
    fn realtime_rpc_errors_map_proto_code_name_to_agent_json_fields() {
        let err = RealtimeError::RpcError {
            code: 400,
            error_code: 5,
            error_name: "PEER_ID_INVALID".to_string(),
            message: "chat id is invalid".to_string(),
            friendly: "Invalid peer (chat/user id): chat id is invalid (HTTP 400)".to_string(),
            retry_after_seconds: None,
        };

        let payload = json_cli_error_from_error(&err);
        assert_eq!(payload.code, "rpc_error");
        assert_eq!(payload.status, Some(400));
        assert_eq!(payload.api_error.as_deref(), Some("PEER_ID_INVALID"));
        assert_eq!(payload.api_error_code, Some(5));
        assert_eq!(payload.body.as_deref(), Some("chat id is invalid"));
    }

    #[test]
    fn realtime_connection_closed_has_distinct_agent_code() {
        let payload = json_cli_error_from_error(&RealtimeError::ConnectionClosed);
        assert_eq!(payload.code, "realtime_connection_closed");
        assert_eq!(payload.message, "realtime connection closed");
    }
}

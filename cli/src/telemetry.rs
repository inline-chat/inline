//! Optional allowlisted error reporting with bounded, scrubbed failure text.
use std::collections::{BTreeMap, HashSet};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Once, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::errors::JsonCliError;
use inline_agent_bridge::{ProcessHostError, StoreError};

const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const BRIDGE_RUNTIME_MESSAGE: &str = "Inline CLI bridge runtime failed";
/// The coarse failure of a forwarded log line; its wording is the `detail` tag.
const LOG_ERROR_FAILURE: &str = "error_log";
const COMMAND_FAILURE_MESSAGE: &str = "Inline CLI command failed";
const PANIC_MESSAGE: &str = "Inline CLI process panicked";
static PANIC_HOOK: Once = Once::new();
/// A failure class is reported at most once per window per install, across
/// every CLI process (service restarts, provider hosts, commands).
const REPORT_WINDOW_SECONDS: u64 = 24 * 60 * 60;
const MAX_REPORT_LEDGER_ENTRIES: usize = 256;
const REPORT_LEDGER_FILE: &str = "telemetry-reports.json";
static REPORT_LEDGER: OnceLock<PathBuf> = OnceLock::new();
static REPORTED_IN_PROCESS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

pub(crate) struct TelemetryGuard(Option<sentry::ClientInitGuard>);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct BridgeRuntimeLimit {
    actual: u64,
    maximum: u64,
    unit: &'static str,
}

impl Drop for TelemetryGuard {
    fn drop(&mut self) {
        let Some(guard) = self.0.take() else { return };
        // The SDK's transport destructor joins its worker even after flush
        // times out. Keep that join off the command's exit path. If spawning
        // fails, leave SDK teardown to process exit rather than blocking here.
        let guard = std::mem::ManuallyDrop::new(guard);
        let (done, completion) = std::sync::mpsc::sync_channel(1);
        if std::thread::Builder::new()
            .name("inline-telemetry-shutdown".into())
            .spawn(move || {
                drop(std::mem::ManuallyDrop::into_inner(guard));
                let _ = done.send(());
            })
            .is_ok()
        {
            let _ = completion.recv_timeout(SHUTDOWN_TIMEOUT);
        }
    }
}

pub(crate) fn init() -> Option<TelemetryGuard> {
    if turned_off() == Some(true) {
        return None;
    }
    let dsn = std::env::var("INLINE_CLI_SENTRY_DSN")
        .ok()
        .or_else(|| option_env!("INLINE_CLI_SENTRY_DSN").map(str::to_owned))?;
    if dsn.trim().is_empty() {
        return None;
    }
    let Ok(dsn) = dsn.parse::<sentry::types::Dsn>() else {
        log::warn!("CLI error reporting disabled: invalid INLINE_CLI_SENTRY_DSN.");
        return None;
    };
    // Sentry's reqwest 0.13 no-provider feature does not auto-select a provider.
    // Initialize it before Sentry, independently of API client startup order.
    inline_sdk::tls::ensure_crypto_provider();
    let mut options = sentry::ClientOptions::default();
    options.dsn = Some(dsn);
    options.release = Some(format!("inline-cli@{}", env!("CARGO_PKG_VERSION")).into());
    options.default_integrations = false;
    options.send_default_pii = false;
    options.auto_session_tracking = false;
    options.max_breadcrumbs = 0;
    options.shutdown_timeout = SHUTDOWN_TIMEOUT;
    options.before_send = Some(Arc::new(|event| Some(allowlisted_event(event))));
    let guard = TelemetryGuard(Some(sentry::init(options)));
    let _ = REPORT_LEDGER.set(
        crate::config::Config::load()
            .data_dir
            .join(REPORT_LEDGER_FILE),
    );
    install_panic_hook();
    Some(guard)
}

/// What this process was told about error reporting, if anything.
pub(crate) fn turned_off() -> Option<bool> {
    let value = std::env::var("INLINE_CLI_TELEMETRY").ok()?;
    Some(telemetry_disabled(&value))
}

fn telemetry_disabled(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "off" | "0" | "false"
    )
}

pub(crate) fn report(
    error: &JsonCliError,
    target: Option<&str>,
    phase: Option<&str>,
    command: Option<&str>,
    failure: Option<&str>,
) {
    if !command_failure_is_reportable(error) {
        return;
    }
    let mut event = sentry::protocol::Event {
        message: Some(COMMAND_FAILURE_MESSAGE.into()),
        level: sentry::Level::Error,
        ..Default::default()
    };
    event
        .tags
        .insert("error_code".into(), safe_code(&error.code));
    if let Some(target) = target {
        event.tags.insert("target".into(), safe_code(target));
    }
    if let Some(phase) = phase {
        event.tags.insert("phase".into(), safe_code(phase));
    }
    if let Some(command) = command {
        event.tags.insert("command".into(), safe_code(command));
    }
    if let Some(failure) = failure.or_else(|| command_failure_kind(error)) {
        event.tags.insert("failure".into(), safe_code(failure));
    }
    event
        .extra
        .insert("failure_text".into(), command_failure_text(error).into());
    let key = report_key(&event);
    capture_once_per_window(key, event);
}

pub(crate) fn provider_host_target(provider_id: &str) -> &'static str {
    match provider_id {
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
        _ => "unknown",
    }
}

pub(crate) fn process_host_failure_code(error: &ProcessHostError) -> String {
    match error {
        ProcessHostError::Io(_) => "host_io".into(),
        ProcessHostError::ProviderExited(status) => {
            if let Some(code) = status.code().filter(|code| (0..=255).contains(code)) {
                return format!("exit_{code}");
            }
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt;
                if let Some(signal) = status.signal().filter(|signal| (1..=64).contains(signal)) {
                    return format!("signal_{signal}");
                }
            }
            "exit_unknown".into()
        }
    }
}

/// Usage mistakes and the user's own network or disk are not CLI defects; an
/// HTTP failure with a status still reports, since the server answered.
/// `missing_peer` stays reported (deduped daily): it is the offline failure
/// the telemetry contract tests exercise end to end.
fn command_failure_is_reportable(error: &JsonCliError) -> bool {
    let code = error.code.as_str();
    if matches!(
        code,
        "invalid_args"
            | "not_authenticated"
            | "sign_in_required"
            | "setup_cancelled"
            | "confirmation_required"
            | "websocket_error"
            | "realtime_connection_closed"
            | "realtime_timeout"
    ) {
        return false;
    }
    if code == "network_error" && error.status.is_none() {
        return false;
    }
    !is_disk_full_text(&error.message)
}

fn is_disk_full_text(text: &str) -> bool {
    text.contains("No space left on device") || text.contains("os error 28")
}

/// Transport trouble between this machine and Inline or a provider: the
/// client's `Network:`/`Timeout:`/`CommitOutcomeUnknown:` errors and raw
/// socket failures. The bridge reconnects on its own, so these are not bugs.
fn is_transient_network_text(text: &str) -> bool {
    const MARKERS: &[&str] = &[
        "Network: ",
        "Timeout: ",
        "CommitOutcomeUnknown: ",
        "network error",
        "websocket error",
        "tls handshake",
        "Connection reset by peer",
        "Network is unreachable",
        "failed to lookup address",
        "error sending request",
    ];
    MARKERS.iter().any(|marker| text.contains(marker))
}

fn command_failure_kind(error: &JsonCliError) -> Option<&'static str> {
    // Setup retains its existing public error code. Fixed metadata remains
    // useful when Sentry's privacy rules filter the accompanying failure text.
    (error.code == "provider_integration_failed"
        && error
            .message
            .starts_with("Claude authentication probe timed out after "))
    .then_some("provider_auth_timeout")
}

fn command_failure_text(error: &JsonCliError) -> String {
    // These name the person's own bot or files.
    if matches!(error.code.as_str(), "bot_not_shared" | "partly_sent") {
        return String::new();
    }
    let mut text = error.message.clone();
    if let Some(status) = error.status {
        text.push_str(&format!(" Status: {status}."));
    }
    if let Some(hint) = &error.hint {
        text.push_str(&format!(" Hint: {hint}"));
    }
    crate::diagnostics::safe_text(&text)
}

/// Reports a recovered bridge failure using fixed grouping metadata plus the
/// bounded, scrubbed display text. Source chains, backtraces, and surrounding
/// runtime state are not attached. Repeated restart loops are sampled at attempts
/// 1, 2, 3 and powers of two so one poisoned delivery cannot flood Sentry.
pub(crate) fn report_bridge_runtime_error(
    target: &str,
    phase: &str,
    error: &(dyn std::error::Error + 'static),
    attempt: Option<u32>,
) {
    if attempt.is_some_and(|attempt| !should_report_bridge_attempt(attempt)) {
        return;
    }
    let failure = classify_bridge_runtime_failure(error);
    capture_bridge_runtime_event(
        target,
        phase,
        failure,
        attempt,
        Some(&error.to_string()),
        bridge_runtime_limit(error),
    );
}

/// Attempts after which an owner connection that still looks like the
/// user's network reports anyway (about 10–15 minutes of backoff).
const OWNER_NOISE_QUIET_ATTEMPTS: u32 = 8;

/// `report_bridge_runtime_error` for the owner connection, minus the user's
/// own network: a service that starts or reconnects while DNS, Wi-Fi or a VPN
/// is down, or whose connect times out, is not a bridge failure at first.
/// One that keeps failing that way reports from attempt 8 under the fixed
/// `owner_unreachable_persistent` tag, so a server-side break still shows.
/// The caller passes whether the bridge's typed check found it transient.
pub(crate) fn report_bridge_owner_connection_error(
    phase: &str,
    error: &(dyn std::error::Error + 'static),
    attempt: Option<u32>,
    typed_transient: bool,
) {
    match owner_connection_report(error, attempt, typed_transient) {
        OwnerReport::Skip => {}
        OwnerReport::AsIs => report_bridge_runtime_error("owner", phase, error, attempt),
        OwnerReport::Persistent => capture_bridge_runtime_event(
            "owner",
            phase,
            "owner_unreachable_persistent",
            attempt,
            Some(&error.to_string()),
            None,
        ),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum OwnerReport {
    Skip,
    AsIs,
    Persistent,
}

fn owner_connection_report(
    error: &(dyn std::error::Error + 'static),
    attempt: Option<u32>,
    typed_transient: bool,
) -> OwnerReport {
    if !is_owner_connection_noise(error, typed_transient) {
        return OwnerReport::AsIs;
    }
    match attempt {
        Some(attempt)
            if attempt >= OWNER_NOISE_QUIET_ATTEMPTS && should_report_bridge_attempt(attempt) =>
        {
            OwnerReport::Persistent
        }
        _ => OwnerReport::Skip,
    }
}

fn is_owner_connection_noise(
    error: &(dyn std::error::Error + 'static),
    typed_transient: bool,
) -> bool {
    typed_transient
        || is_transient_network_text(&error.to_string())
        || matches!(
            classify_bridge_runtime_failure(error),
            "inline_network" | "timeout"
        )
}

/// A terminal needs-setup stop of the account service or of one agent.
pub(crate) fn report_bridge_setup_required(target: &str, failure: &'static str) {
    // A missing or unsupported runtime on the user's machine (or a Dot that
    // ChatGPT doesn't serve there) is their setup, not a bridge defect.
    // Matches `bridge::backoff::PROVIDER_RUNTIME_SETUP`.
    if failure == "provider_configuration" {
        return;
    }
    capture_bridge_runtime_event(target, "setup_required", failure, None, None, None);
}

/// Inline refused a bridge v2 message or edit (`kind`: answer, card, edit).
/// Sampled like restart loops, since an open message may be refused on every
/// edit until it ends.
pub(crate) fn report_bridge_output_refused(kind: &'static str) {
    static REFUSALS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let count = REFUSALS.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    if !should_report_bridge_attempt(count) {
        return;
    }
    capture_bridge_runtime_event(
        "inline::bridge::v2",
        "output_refused",
        kind,
        Some(count),
        None,
        None,
    );
}

/// Linux setup could not enable systemd linger, so the bridge stops at logout.
#[cfg(target_os = "linux")]
pub(crate) fn report_bridge_linger_refused() {
    capture_bridge_runtime_event(
        "systemd",
        "service_install",
        "linger_refused",
        None,
        None,
        None,
    );
}

/// Forwards a bridge `error!` log line, so a failure that is only logged on
/// the user's machine still reaches Sentry. Grouped by the log target alone
/// (one issue per target, not one per wording); the message's leading words
/// ride along as the `detail` tag and admit separately, so distinct lines from
/// one target each still report.
pub(crate) fn report_bridge_log_error(target: &str, message: &str) {
    thread_local! {
        static REPORTING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }
    if is_transient_network_text(message) || is_disk_full_text(message) {
        return;
    }
    if REPORTING.with(|reporting| reporting.replace(true)) {
        return;
    }
    capture_bridge_event(
        &log_target_code(target),
        "log_error",
        LOG_ERROR_FAILURE,
        Some(&log_message_code(message)),
        None,
        Some(message),
        None,
    );
    REPORTING.with(|reporting| reporting.set(false));
}

/// Targets that [`inline_relay::SignInTrouble`] logs on.
const SIGN_IN_TARGET: &str = "::sign_in";

/// Reports a warning that a bridge's sign-in has trouble: a page that
/// changed, a renewal that failed. Each kind is its own issue. False when
/// the line is about something else.
pub(crate) fn report_bridge_sign_in(record: &log::Record<'_>) -> bool {
    let Some(event) = sign_in_event(record) else {
        return false;
    };
    capture_once_per_window(report_key(&event), event);
    true
}

fn sign_in_event(record: &log::Record<'_>) -> Option<sentry::protocol::Event<'static>> {
    let bridge = record.target().strip_suffix(SIGN_IN_TARGET)?;
    if record.level() > log::Level::Warn {
        return None;
    }
    let message = record.args().to_string();
    Some(bridge_event(
        &log_target_code(bridge),
        "sign_in",
        &log_message_code(&message),
        None,
        None,
        Some(&message),
        None,
    ))
}

/// Reports sign-in trouble from a command, which logs nothing unless `-v` is
/// given.
#[cfg(any(feature = "muse", feature = "grokbot"))]
pub(crate) fn report_sign_in_trouble_here() {
    struct SignInOnly;
    impl log::Log for SignInOnly {
        fn enabled(&self, metadata: &log::Metadata<'_>) -> bool {
            metadata.level() <= log::Level::Warn && metadata.target().ends_with(SIGN_IN_TARGET)
        }
        fn log(&self, record: &log::Record<'_>) {
            report_bridge_sign_in(record);
        }
        fn flush(&self) {}
    }
    if log::set_logger(&SignInOnly).is_ok() {
        log::set_max_level(log::LevelFilter::Warn);
    }
}

/// A connector (Muse, Grok Bot, Dot) has been down for half an hour.
/// `reason` is its own words for it, as the service log has them.
pub(crate) fn report_bridge_connector_down(target: &str, kind: &'static str, reason: &str) {
    let event = connector_down_event(target, kind, reason);
    capture_once_per_window(report_key(&event), event);
}

fn connector_down_event(
    target: &str,
    kind: &'static str,
    reason: &str,
) -> sentry::protocol::Event<'static> {
    bridge_event(
        &log_target_code(target),
        "connector_down",
        kind,
        Some(&log_message_code(reason)),
        None,
        Some(reason),
        None,
    )
}

/// `inline::bridge::v2` → `inline_bridge_v2`.
fn log_target_code(target: &str) -> String {
    let code: String = target
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    let code = code
        .split('_')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("_");
    code.chars().take(80).collect()
}

/// The words before the first variable part of a log message: "cannot retain
/// output: disk full" → `cannot_retain_output`. Ids, paths and values follow a
/// colon, `=` or digit in bridge logs, so they never reach the group key.
fn log_message_code(message: &str) -> String {
    let mut words = Vec::new();
    for token in message.split_whitespace() {
        // Leading `chat=12`-style context carries ids, not the failure.
        if words.is_empty() && token.contains('=') {
            continue;
        }
        let (word, ends) = match token.strip_suffix(':') {
            Some(word) => (word, true),
            None => (token, false),
        };
        if word.is_empty()
            || !word
                .chars()
                .all(|character| character.is_ascii_alphabetic() || matches!(character, '-' | '_'))
        {
            break;
        }
        words.push(word.to_ascii_lowercase().replace('-', "_"));
        if ends || words.len() == 6 {
            break;
        }
    }
    let code = words.join("_");
    if code.is_empty() {
        "unclassified".to_owned()
    } else {
        code.chars().take(80).collect()
    }
}

pub(crate) fn report_bridge_owner_dm_event(
    target: &str,
    phase: &'static str,
    failure: &'static str,
) {
    capture_bridge_runtime_event(target, phase, failure, None, None, None);
}

fn capture_bridge_runtime_event(
    target: &str,
    phase: &str,
    failure: &str,
    attempt: Option<u32>,
    failure_text: Option<&str>,
    limit: Option<BridgeRuntimeLimit>,
) {
    capture_bridge_event(target, phase, failure, None, attempt, failure_text, limit);
}

#[allow(clippy::too_many_arguments)]
fn capture_bridge_event(
    target: &str,
    phase: &str,
    failure: &str,
    detail: Option<&str>,
    attempt: Option<u32>,
    failure_text: Option<&str>,
    limit: Option<BridgeRuntimeLimit>,
) {
    let event = bridge_event(target, phase, failure, detail, attempt, failure_text, limit);
    capture_once_per_window(report_key(&event), event);
}

#[allow(clippy::too_many_arguments)]
fn bridge_event(
    target: &str,
    phase: &str,
    failure: &str,
    detail: Option<&str>,
    attempt: Option<u32>,
    failure_text: Option<&str>,
    limit: Option<BridgeRuntimeLimit>,
) -> sentry::protocol::Event<'static> {
    let mut event = sentry::protocol::Event {
        message: Some(BRIDGE_RUNTIME_MESSAGE.into()),
        level: sentry::Level::Error,
        ..Default::default()
    };
    event.tags.insert("surface".into(), "bridge".into());
    event
        .tags
        .insert("error_code".into(), "bridge_runtime_failure".into());
    event.tags.insert("target".into(), safe_code(target));
    event.tags.insert("phase".into(), safe_code(phase));
    event.tags.insert("failure".into(), safe_code(failure));
    if let Some(detail) = detail {
        event.tags.insert("detail".into(), safe_code(detail));
    }
    if let Some(attempt) = attempt {
        event.tags.insert("attempt".into(), attempt.to_string());
    }
    if let Some(failure_text) = failure_text {
        event.extra.insert(
            "failure_text".into(),
            crate::diagnostics::safe_text(failure_text).into(),
        );
    }
    if let Some(limit) = limit {
        event.tags.insert("limit_unit".into(), limit.unit.into());
        event
            .extra
            .insert("limit_actual".into(), limit.actual.into());
        event
            .extra
            .insert("limit_maximum".into(), limit.maximum.into());
    }
    event
}

/// Groups by the same fields as the Sentry fingerprint plus the detail tag
/// and the release, so a restart loop yields a few events per day instead of
/// one per attempt.
fn report_key(event: &sentry::protocol::Event<'static>) -> String {
    let mut key = format!("inline-cli@{}", env!("CARGO_PKG_VERSION"));
    for name in [
        "surface",
        "command",
        "error_code",
        "target",
        "phase",
        "failure",
        "detail",
    ] {
        key.push('|');
        if let Some(value) = event.tags.get(name) {
            key.push_str(&safe_code(value));
        }
    }
    key
}

fn capture_once_per_window(key: String, mut event: sentry::protocol::Event<'static>) {
    if sentry::Hub::current().client().is_none() {
        return;
    }
    let admission = match REPORT_LEDGER.get() {
        Some(path) => match admit_report(path, &key, unix_now()) {
            Ok(admission) => admission,
            // A full disk fails the ledger in every process, so the in-process
            // fallback would report each run; the disk is the user's problem.
            Err(error) if error.kind() == io::ErrorKind::StorageFull => Admission::Suppress,
            Err(_) if admit_in_process(&key) => Admission::Report { suppressed: 0 },
            Err(_) => Admission::Suppress,
        },
        None if admit_in_process(&key) => Admission::Report { suppressed: 0 },
        None => Admission::Suppress,
    };
    if let Admission::Report { suppressed } = admission {
        if suppressed > 0 {
            event
                .extra
                .insert(SUPPRESSED_COUNT_EXTRA.into(), suppressed.into());
        }
        sentry::capture_event(event);
    }
}

/// Repeats of one key not sent since its last report.
const SUPPRESSED_COUNT_EXTRA: &str = "suppressed_count";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Admission {
    /// Send it, with how many repeats were held back since the last report.
    Report { suppressed: u64 },
    /// Counted in the ledger; reported with the next admitted event.
    Suppress,
}

/// One key in the shared report ledger.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
struct LedgerEntry {
    /// When the current window began (the first report in it).
    at: u64,
    /// Occurrences in the current window, reported or not.
    #[serde(default)]
    seen: u64,
    /// Occurrences held back since the last report.
    #[serde(default)]
    dropped: u64,
}

/// Ledgers written before suppressed counts stored the window start alone.
#[derive(serde::Deserialize)]
#[serde(untagged)]
enum StoredLedgerEntry {
    Entry(LedgerEntry),
    Legacy(u64),
}

impl From<StoredLedgerEntry> for LedgerEntry {
    fn from(stored: StoredLedgerEntry) -> Self {
        match stored {
            StoredLedgerEntry::Entry(entry) => entry,
            StoredLedgerEntry::Legacy(at) => LedgerEntry {
                at,
                seen: 1,
                dropped: 0,
            },
        }
    }
}

/// Repeats within a window that report anyway, carrying the count: 10, 100,
/// 1000… so a hot loop shows its scale in a handful of events.
fn is_repeat_report_threshold(repeats: u64) -> bool {
    repeats >= 10 && 10u64.pow(repeats.ilog10()) == repeats
}

/// Fallback when the shared ledger is unavailable: once per process.
fn admit_in_process(key: &str) -> bool {
    REPORTED_IN_PROCESS
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(key.to_string())
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Records one occurrence of `key`. The first in a window reports, carrying
/// any repeats held back before it; later ones are counted and report only at
/// [`is_repeat_report_threshold`]. An exclusive lock serializes concurrent CLI
/// processes.
fn admit_report(path: &Path, key: &str, now: u64) -> io::Result<Admission> {
    let lock = open_private(&path.with_extension("lock"), false)?;
    lock.lock()?;
    let mut reported: BTreeMap<String, LedgerEntry> = std::fs::read(path)
        .ok()
        .and_then(|bytes| {
            serde_json::from_slice::<BTreeMap<String, StoredLedgerEntry>>(&bytes).ok()
        })
        .unwrap_or_default()
        .into_iter()
        .map(|(key, stored)| (key, stored.into()))
        .collect();
    // Entries from the future mean the clock moved back; let them report again.
    let live = |entry: &LedgerEntry| entry.at <= now && now - entry.at < REPORT_WINDOW_SECONDS;
    let admission = match reported.get_mut(key) {
        Some(entry) if live(entry) => {
            entry.seen = entry.seen.saturating_add(1);
            if is_repeat_report_threshold(entry.seen - 1) {
                let suppressed = std::mem::take(&mut entry.dropped);
                Admission::Report { suppressed }
            } else {
                entry.dropped = entry.dropped.saturating_add(1);
                Admission::Suppress
            }
        }
        // A new window: report, with what the last one held back.
        previous => {
            let suppressed = previous.map_or(0, |entry| entry.dropped);
            reported.remove(key);
            Admission::Report { suppressed }
        }
    };
    // Expired entries go, except those still holding back a count to report.
    reported.retain(|_, entry| live(entry) || entry.dropped > 0);
    if matches!(admission, Admission::Report { .. }) && !reported.contains_key(key) {
        while reported.len() >= MAX_REPORT_LEDGER_ENTRIES {
            let Some(oldest) = reported
                .iter()
                .min_by_key(|(_, entry)| entry.at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            reported.remove(&oldest);
        }
        reported.insert(
            key.to_string(),
            LedgerEntry {
                at: now,
                seen: 1,
                dropped: 0,
            },
        );
    }
    let temporary = path.with_extension("json.tmp");
    let mut file = open_private(&temporary, true)?;
    file.write_all(&serde_json::to_vec(&reported)?)?;
    file.sync_all()?;
    std::fs::rename(&temporary, path)?;
    Ok(admission)
}

fn open_private(path: &Path, truncate: bool) -> io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options
        .read(true)
        .write(true)
        .create(true)
        .truncate(truncate);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn should_report_bridge_attempt(attempt: u32) -> bool {
    attempt <= 3 || attempt.is_power_of_two()
}

fn classify_bridge_runtime_failure(error: &(dyn std::error::Error + 'static)) -> &'static str {
    if error
        .downcast_ref::<crate::bridge::ProviderPanicked>()
        .is_some()
    {
        return "provider_panic";
    }
    if error
        .downcast_ref::<std::io::Error>()
        .is_some_and(|error| error.kind() == std::io::ErrorKind::ConnectionAborted)
    {
        return "provider_epoch_ended";
    }
    if let Some(error) = error.downcast_ref::<StoreError>() {
        return match error {
            StoreError::ProgressLedgerBytesExceeded { .. } => "progress_ledger_size_limit",
            StoreError::InboundFinalTextBytesExceeded { .. } => "terminal_text_byte_limit",
            StoreError::InboundFinalTextUtf16Exceeded { .. } => "terminal_text_utf16_limit",
            StoreError::InboundOutputAttachmentCountExceeded { .. } => {
                "terminal_attachment_count_limit"
            }
            StoreError::InboundOutputAttachmentBytesExceeded { .. } => {
                "terminal_attachment_metadata_limit"
            }
            StoreError::InvalidProgressLedger => "progress_ledger_invalid",
            StoreError::InvalidInboundFinalText => "terminal_text_invalid",
            _ => "local_store",
        };
    }
    let message = error.to_string().to_ascii_lowercase();
    if message.contains("agent configuration is unavailable") {
        "agent_configuration_catalog_unavailable"
    } else if message.contains("project selection is no longer available") {
        "agent_project_unavailable"
    } else if message.contains("model selection is no longer available") {
        "agent_model_unavailable"
    } else if message.contains("reasoning selection is no longer available") {
        "agent_reasoning_unavailable"
    } else if message.contains("bound to a different agent provider")
        || message.contains("belongs to provider")
    {
        "provider_mismatch"
    } else if message.contains("timed out with an unknown provider outcome") {
        "ambiguous_provider_timeout"
    } else if message.contains("authentication") && message.contains("failed") {
        "provider_authentication_failed"
    } else if message.contains("authentication is required") {
        "provider_authentication_required"
    } else if message.contains("active elsewhere") || message.contains("active writer") {
        "provider_session_busy"
    } else if message.contains("bad request") && message.contains("http 400") {
        "remote_bad_request"
    } else if message.contains("epoch ended") {
        "provider_epoch_ended"
    } else if message.contains("app-server disconnected")
        || message.contains("process exited")
        || message.contains("exited during")
    {
        "provider_process_exited"
    } else if message.contains("timed out") || message.contains("timeout") {
        "timeout"
    } else if message.contains("websocket")
        || message.contains("realtime connection")
        || message.contains("event stream closed")
        || message.contains("no route to host")
        || message.contains("lookup address")
    {
        "inline_network"
    } else if message.contains("protocol") || message.contains("malformed") {
        "provider_protocol"
    } else if message.contains("database") || message.contains("sqlite") {
        "local_store"
    } else {
        "unknown"
    }
}

fn bridge_runtime_limit(error: &(dyn std::error::Error + 'static)) -> Option<BridgeRuntimeLimit> {
    let error = error.downcast_ref::<StoreError>()?;
    let (actual, maximum, unit) = match error {
        StoreError::ProgressLedgerBytesExceeded {
            actual_bytes,
            limit_bytes,
        }
        | StoreError::InboundFinalTextBytesExceeded {
            actual_bytes,
            limit_bytes,
        }
        | StoreError::InboundOutputAttachmentBytesExceeded {
            actual_bytes,
            limit_bytes,
        } => (*actual_bytes, *limit_bytes, "bytes"),
        StoreError::InboundFinalTextUtf16Exceeded {
            actual_utf16,
            limit_utf16,
        } => (*actual_utf16, *limit_utf16, "utf16_units"),
        StoreError::InboundOutputAttachmentCountExceeded {
            actual_count,
            limit_count,
        } => (*actual_count, *limit_count, "attachments"),
        _ => return None,
    };
    Some(BridgeRuntimeLimit {
        actual: u64::try_from(actual).unwrap_or(u64::MAX),
        maximum: u64::try_from(maximum).unwrap_or(u64::MAX),
        unit,
    })
}

fn install_panic_hook() {
    PANIC_HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |panic| {
            // `inline … | head`: the reader went away. main's hook exits quietly.
            if is_broken_pipe_panic(&panic.to_string()) {
                previous(panic);
                return;
            }
            let mut event = sentry::protocol::Event {
                message: Some(PANIC_MESSAGE.into()),
                level: sentry::Level::Fatal,
                ..Default::default()
            };
            event.tags.insert("surface".into(), "process".into());
            event.tags.insert("error_code".into(), "panic".into());
            event.tags.insert("phase".into(), "panic".into());
            let location = panic
                .location()
                .map(|location| panic_location_code(location.file(), location.line()));
            if let Some(location) = &location {
                event.tags.insert("panic_location".into(), location.clone());
            }
            // A bridge provider restarts after a panic, so one site can panic
            // every cycle: report each site once per process, in memory only.
            let key = format!("panic:{}", location.as_deref().unwrap_or("unknown"));
            if admit_in_process(&key) {
                sentry::capture_event(event);
            }
            previous(panic);
        }));
    });
}

pub(crate) fn is_broken_pipe_panic(message: &str) -> bool {
    message.contains("failed printing to stdout")
        && (message.contains("Broken pipe") || message.contains("broken pipe"))
}

/// Names a panic site without the payload or the path above the crate: the
/// crate directory, its `src` path and the line, e.g. `cli_src_main_rs_42`.
/// Checkout and registry prefixes can name the user, so they are dropped.
fn panic_location_code(file: &str, line: u32) -> String {
    let parts: Vec<&str> = file
        .split(['/', '\\'])
        .filter(|part| !part.is_empty())
        .collect();
    let tail = match parts.iter().rposition(|part| *part == "src") {
        Some(index) => &parts[index.saturating_sub(1)..],
        None => &parts[parts.len().saturating_sub(1)..],
    };
    let mut code = String::new();
    for ch in format!("{}_{line}", tail.join("_")).chars() {
        let ch = ch.to_ascii_lowercase();
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            code.push(ch);
        } else if !code.is_empty() && !code.ends_with('_') {
            code.push('_');
        }
    }
    // Deep paths keep their most specific end within the tag limit.
    code[code.len().saturating_sub(80)..]
        .trim_start_matches('_')
        .to_owned()
}

fn safe_code(value: &str) -> String {
    if !value.is_empty()
        && value.len() <= 80
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
    {
        value.to_owned()
    } else {
        "unknown".to_owned()
    }
}

const QUALIFICATION_VERSION_PREFIX: &str = "0.0.0-qualification.";
const QUALIFICATION_ENVIRONMENT: &str = "qualification";

fn update_event(
    outcome: &str,
    channel: &str,
    from: &str,
    to: &str,
    stage: &str,
) -> sentry::protocol::Event<'static> {
    let mut event = sentry::protocol::Event {
        level: if matches!(outcome, "failed" | "rolled_back" | "repair_required") {
            sentry::Level::Error
        } else {
            sentry::Level::Info
        },
        ..Default::default()
    };
    for (name, value) in [
        ("surface", "update"),
        ("outcome", outcome),
        ("channel", channel),
        ("stage", stage),
        ("from_version", from),
        ("to_version", to),
    ] {
        event.tags.insert(name.into(), value.into());
    }
    event.tags.insert(
        "target".into(),
        format!("{}_{}", std::env::consts::ARCH, std::env::consts::OS),
    );
    // CI's update qualification sends real outcomes for a synthetic version;
    // keep them out of the production issue stream.
    if [from, to]
        .iter()
        .any(|version| version.starts_with(QUALIFICATION_VERSION_PREFIX))
    {
        event.environment = Some(QUALIFICATION_ENVIRONMENT.into());
    }
    event
}

pub(crate) fn report_update(outcome: &str, channel: &str, from: &str, to: &str, stage: &str) {
    let event = update_event(outcome, channel, from, to, stage);
    let key = format!(
        "update_{}_{}_{}_{}",
        safe_code(outcome),
        safe_code(stage),
        safe_code(channel),
        to
    );
    capture_once_per_window(key, event);
}

/// What started this process: a background service or a person's terminal.
/// A foreground bridge stops when its terminal or SSH session closes, so this
/// separates "the agent went silent" reports by how the bridge was run.
fn service_manager() -> &'static str {
    let set = |name: &str| std::env::var_os(name).is_some_and(|value| !value.is_empty());
    if set("INVOCATION_ID") {
        "systemd"
    } else if std::env::var("XPC_SERVICE_NAME").is_ok_and(|name| !name.is_empty() && name != "0") {
        "launchd"
    } else if set("TMUX") || set("STY") {
        "multiplexer"
    } else {
        "terminal"
    }
}

/// `Inline CLI bridge runtime failed: provider_cycle: provider_process_exited (codex)`.
fn bridge_title(tags: &BTreeMap<String, String>) -> String {
    let tag = |name: &str| tags.get(name).map_or("unknown", String::as_str);
    format!(
        "{BRIDGE_RUNTIME_MESSAGE}: {}: {} ({})",
        tag("phase"),
        tag("failure"),
        tag("target")
    )
}

fn allowlisted_event(event: sentry::protocol::Event<'static>) -> sentry::protocol::Event<'static> {
    // Reconstruct instead of blacklisting: future integrations/scope changes
    // cannot silently add usernames, request bodies, breadcrumbs, or stacks.
    let surface = event
        .tags
        .get("surface")
        .map(String::as_str)
        .filter(|surface| matches!(*surface, "bridge" | "process" | "update"));
    let message = match surface {
        Some("bridge") => BRIDGE_RUNTIME_MESSAGE,
        Some("process") => PANIC_MESSAGE,
        Some("update") => "Inline CLI update",
        _ => COMMAND_FAILURE_MESSAGE,
    };
    let mut safe = sentry::protocol::Event {
        event_id: event.event_id,
        timestamp: event.timestamp,
        message: Some(message.into()),
        level: if surface == Some("process") {
            sentry::Level::Fatal
        } else if surface == Some("update") && event.level == sentry::Level::Info {
            sentry::Level::Info
        } else {
            sentry::Level::Error
        },
        release: Some(format!("inline-cli@{}", env!("CARGO_PKG_VERSION")).into()),
        environment: event
            .environment
            .filter(|environment| environment == QUALIFICATION_ENVIRONMENT),
        ..Default::default()
    };
    for name in [
        "surface",
        "error_code",
        "target",
        "phase",
        "failure",
        "detail",
        "attempt",
        "command",
        "limit_unit",
        "panic_location",
        "outcome",
        "channel",
        "stage",
    ] {
        if let Some(value) = event.tags.get(name) {
            safe.tags.insert(name.into(), safe_code(value));
        }
    }
    if surface == Some("update") {
        for name in ["from_version", "to_version"] {
            if let Some(value) = event
                .tags
                .get(name)
                .filter(|value| value.len() <= 64 && semver::Version::parse(value).is_ok())
            {
                safe.tags.insert(name.into(), value.clone());
            }
        }
    }
    if let Some(failure_text) = event
        .extra
        .get("failure_text")
        .and_then(|value| value.as_str())
    {
        let failure_text = crate::diagnostics::safe_text(failure_text);
        if !failure_text.is_empty() {
            safe.extra
                .insert("failure_text".into(), failure_text.into());
        }
    }
    for name in ["limit_actual", "limit_maximum", SUPPRESSED_COUNT_EXTRA] {
        if let Some(value) = event.extra.get(name).and_then(|value| value.as_u64()) {
            safe.extra.insert(name.into(), value.into());
        }
    }
    // Sentry titles an issue by its message: give each bridge group its own,
    // built only from allowlisted codes, so issues are told apart at a glance.
    if surface == Some("bridge") {
        safe.message = Some(bridge_title(&safe.tags));
    }
    safe.tags.insert("os".into(), std::env::consts::OS.into());
    safe.tags
        .insert("service_manager".into(), service_manager().into());
    safe.tags
        .insert("arch".into(), std::env::consts::ARCH.into());
    safe.fingerprint = if surface == Some("update") {
        vec![
            "inline_cli_update".into(),
            safe.tags.get("outcome").cloned().unwrap_or_default().into(),
            safe.tags.get("stage").cloned().unwrap_or_default().into(),
        ]
        .into()
    } else if surface.is_some() {
        let mut fingerprint = vec![
            "inline-cli".into(),
            safe.tags.get("surface").cloned().unwrap_or_default().into(),
            safe.tags
                .get("error_code")
                .cloned()
                .unwrap_or_default()
                .into(),
            safe.tags.get("target").cloned().unwrap_or_default().into(),
            safe.tags.get("phase").cloned().unwrap_or_default().into(),
            safe.tags.get("failure").cloned().unwrap_or_default().into(),
        ];
        if let Some(location) = safe.tags.get("panic_location") {
            fingerprint.push(location.clone().into());
        }
        fingerprint.into()
    } else {
        let mut fingerprint = vec![
            "inline-cli".into(),
            safe.tags.get("command").cloned().unwrap_or_default().into(),
            safe.tags
                .get("error_code")
                .cloned()
                .unwrap_or_default()
                .into(),
            safe.tags.get("target").cloned().unwrap_or_default().into(),
            safe.tags.get("phase").cloned().unwrap_or_default().into(),
        ];
        if safe
            .tags
            .get("command")
            .is_some_and(|command| command == "bridge_provider_host")
        {
            fingerprint.push(safe.tags.get("failure").cloned().unwrap_or_default().into());
        }
        fingerprint.into()
    };
    safe
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_events_keep_success_levels_and_semver_but_strip_private_scope() {
        for (outcome, level) in [
            ("staged", sentry::Level::Info),
            ("activated", sentry::Level::Info),
            ("rolled_back", sentry::Level::Error),
        ] {
            let mut event = update_event(
                outcome,
                "alpha",
                "0.7.19-alpha.7",
                "0.7.19-alpha.8+build.1",
                "committed",
            );
            event.message = Some("private chat and /Users/someone/path".into());
            event
                .tags
                .insert("private_path".into(), "/Users/someone/path".into());
            event.extra.insert("auth_token".into(), "secret".into());
            let safe = allowlisted_event(event);
            assert_eq!(safe.level, level);
            assert_eq!(safe.tags["to_version"], "0.7.19-alpha.8+build.1");
            assert_eq!(safe.tags["from_version"], "0.7.19-alpha.7");
            let encoded = serde_json::to_string(&safe).unwrap();
            assert!(!encoded.contains("private"));
            assert!(!encoded.contains("secret"));
            assert_eq!(safe.message.as_deref(), Some("Inline CLI update"));
        }
    }

    #[test]
    fn qualification_updates_get_their_own_environment() {
        let qualification = allowlisted_event(update_event(
            "rolled_back",
            "stable",
            "0.7.25",
            "0.0.0-qualification.1700000000",
            "committed",
        ));
        assert_eq!(qualification.environment.as_deref(), Some("qualification"));
        let real = allowlisted_event(update_event(
            "rolled_back",
            "stable",
            "0.7.25",
            "0.7.26",
            "committed",
        ));
        assert_eq!(real.environment, None);
        let mut injected = update_event("staged", "stable", "0.7.25", "0.7.26", "committed");
        injected.environment = Some("private-host".into());
        assert_eq!(allowlisted_event(injected).environment, None);
    }

    #[test]
    fn a_failure_that_names_a_bot_or_files_is_reported_by_code_alone() {
        let failed = std::io::Error::other("Peer ID is invalid");
        for error in [
            crate::errors::CliError::bot_not_shared("Acme Payroll", 42, &failed),
            crate::errors::CliError::partly_sent(&["a.pdf"], "Layoffs.pdf", &[], &failed),
        ] {
            let error = crate::diagnostics::error_payload(&error);
            assert!(command_failure_is_reportable(&error));
            assert_eq!(command_failure_text(&error), "");
        }
    }

    #[test]
    fn user_environment_failures_are_not_reported() {
        for code in [
            "sign_in_required",
            "websocket_error",
            "realtime_connection_closed",
            "realtime_timeout",
        ] {
            assert!(!command_failure_is_reportable(&JsonCliError::new(
                code, "x"
            )));
        }
        assert!(!command_failure_is_reportable(&JsonCliError::new(
            "network_error",
            "error sending request"
        )));
        let mut answered = JsonCliError::new("network_error", "HTTP 502");
        answered.status = Some(502);
        assert!(command_failure_is_reportable(&answered));
        assert!(!command_failure_is_reportable(&JsonCliError::new(
            "io_error",
            "No space left on device (os error 28)"
        )));
        assert!(command_failure_is_reportable(&JsonCliError::new(
            "io_error",
            "permission denied"
        )));
    }

    #[test]
    fn owner_connection_reports_skip_the_users_network() {
        let noise =
            |text: &str| is_owner_connection_noise(&std::io::Error::other(text.to_owned()), false);
        for message in [
            "error sending request for url (https://api.inline.chat/v1/getMe): client error (Connect): dns error: failed to lookup address information: nodename nor servname provided, or not known",
            "Network: websocket error: IO error: tls handshake eof",
            "realtime connect timed out after 15s",
        ] {
            assert!(noise(message), "{message}");
        }
        assert!(is_owner_connection_noise(
            &std::io::Error::other("connection closed"),
            true
        ));
        let dns = std::io::Error::other("failed to lookup address information");
        for (attempt, report) in [
            (1, OwnerReport::Skip),
            (7, OwnerReport::Skip),
            (8, OwnerReport::Persistent),
            (9, OwnerReport::Skip),
            (16, OwnerReport::Persistent),
        ] {
            assert_eq!(
                owner_connection_report(&dns, Some(attempt), false),
                report,
                "{attempt}"
            );
        }
        assert_eq!(
            owner_connection_report(&std::io::Error::other("database is locked"), Some(1), false),
            OwnerReport::AsIs
        );
        for message in [
            "database disk image is malformed",
            "InvalidInput: Bad request (HTTP 400)",
            "owner session store could not be opened",
        ] {
            assert!(!noise(message), "{message}");
        }
    }

    #[test]
    fn transient_bridge_network_warnings_are_recognized() {
        for message in [
            "heartbeat failed: Network: websocket error: IO error: tls handshake eof",
            "heartbeat failed: Timeout: realtime connect timed out after 10s",
            "inline update failed: CommitOutcomeUnknown: realtime request commit outcome is unknown",
            "poll failed: network error talking to ChatGPT: error sending request",
            "settings capabilities not published: Network: websocket error: IO error: Connection reset by peer (os error 54)",
        ] {
            assert!(is_transient_network_text(message), "{message}");
        }
        for message in [
            "skill sync failed: InvalidInput: Bad request (HTTP 400)",
            "turn failed: Failed to authenticate: OAuth session expired",
            "catalog unavailable: driver is unavailable: Claude Code did not initialize: control request initialize timed out",
        ] {
            assert!(!is_transient_network_text(message), "{message}");
        }
    }

    #[test]
    fn broken_stdout_pipes_are_recognized() {
        assert!(is_broken_pipe_panic(
            "panicked at library/std/src/io/stdio.rs:1165:9:\nfailed printing to stdout: Broken pipe (os error 32)"
        ));
        assert!(!is_broken_pipe_panic(
            "failed printing to stdout: Interrupted"
        ));
    }

    #[test]
    #[ignore = "requires an explicitly injected Sentry DSN; sends three qualification events"]
    fn live_update_outcomes() {
        let _guard = init().expect("inject INLINE_CLI_SENTRY_DSN for live qualification");
        let version = format!("{QUALIFICATION_VERSION_PREFIX}{}", unix_now());
        for (outcome, stage) in [
            ("staged", "verified"),
            ("activated", "committed"),
            ("rolled_back", "candidate_exit"),
        ] {
            let id = sentry::capture_event(update_event(
                outcome,
                "alpha",
                env!("CARGO_PKG_VERSION"),
                &version,
                stage,
            ));
            assert!(!id.is_nil());
            println!("sentry update qualification {outcome} {id}");
        }
        assert!(
            sentry::Hub::current()
                .client()
                .unwrap()
                .flush(Some(Duration::from_secs(15)))
        );
    }

    #[test]
    fn explicit_opt_out_is_case_and_whitespace_insensitive() {
        for value in ["OFF", " off ", "0", "false", "False"] {
            assert!(telemetry_disabled(value));
        }
        assert!(!telemetry_disabled("on"));
    }

    #[test]
    fn a_failure_class_is_admitted_once_per_day_across_processes() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join(REPORT_LEDGER_FILE);
        let day = REPORT_WINDOW_SECONDS;
        let admit = |key: &str, now: u64| admit_report(&path, key, now).unwrap();
        let report = |suppressed| Admission::Report { suppressed };
        assert_eq!(admit("bridge_run|io_error", 1_000), report(0));
        assert_eq!(admit("bridge_run|io_error", 1_010), Admission::Suppress);
        assert_eq!(
            admit("bridge_run|io_error", 1_000 + day - 1),
            Admission::Suppress
        );
        assert_eq!(admit("provider_host|exit_1", 1_010), report(0));
        // The next window reports the repeats the last one held back.
        assert_eq!(admit("bridge_run|io_error", 1_000 + day), report(2));
        // A clock moved backwards cannot silence a class for longer than a day.
        assert_eq!(admit("bridge_run|io_error", 500), report(0));
    }

    #[test]
    fn a_hot_failure_reports_its_scale_instead_of_dropping_silently() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join(REPORT_LEDGER_FILE);
        let mut reports = Vec::new();
        for second in 0..1_001 {
            if let Admission::Report { suppressed } =
                admit_report(&path, "bridge|log_error", 1_000 + second).unwrap()
            {
                reports.push(suppressed);
            }
        }
        // The first, then the 10th, 100th and 1000th repeat, each carrying the
        // repeats held back since the previous report.
        assert_eq!(reports, [0, 9, 89, 899]);
        assert!(is_repeat_report_threshold(10_000));
        assert!(!is_repeat_report_threshold(1));
        assert!(!is_repeat_report_threshold(11));
    }

    #[test]
    fn a_ledger_from_an_older_cli_keeps_its_windows() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join(REPORT_LEDGER_FILE);
        std::fs::write(&path, br#"{"old_key":1000}"#).unwrap();
        assert_eq!(
            admit_report(&path, "old_key", 1_010).unwrap(),
            Admission::Suppress
        );
        assert_eq!(
            admit_report(&path, "old_key", 1_000 + REPORT_WINDOW_SECONDS).unwrap(),
            Admission::Report { suppressed: 1 }
        );
    }

    #[test]
    fn an_expired_window_keeps_its_held_back_count_until_it_reports() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join(REPORT_LEDGER_FILE);
        let day = REPORT_WINDOW_SECONDS;
        assert_eq!(
            admit_report(&path, "a", 0).unwrap(),
            Admission::Report { suppressed: 0 }
        );
        assert_eq!(admit_report(&path, "a", 1).unwrap(), Admission::Suppress);
        // Other keys' writes long after `a`'s window must not prune its count.
        assert_eq!(
            admit_report(&path, "b", 3 * day).unwrap(),
            Admission::Report { suppressed: 0 }
        );
        assert_eq!(
            admit_report(&path, "a", 5 * day).unwrap(),
            Admission::Report { suppressed: 1 }
        );
    }

    #[test]
    fn a_corrupt_report_ledger_is_rebuilt() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join(REPORT_LEDGER_FILE);
        std::fs::write(&path, b"{not json").unwrap();
        assert_eq!(
            admit_report(&path, "key", 10).unwrap(),
            Admission::Report { suppressed: 0 }
        );
        assert_eq!(admit_report(&path, "key", 11).unwrap(), Admission::Suppress);
    }

    #[test]
    fn the_report_ledger_stays_bounded() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let path = directory.path().join(REPORT_LEDGER_FILE);
        for index in 0..(MAX_REPORT_LEDGER_ENTRIES as u64 + 10) {
            assert_eq!(
                admit_report(&path, &format!("key-{index}"), 100 + index).unwrap(),
                Admission::Report { suppressed: 0 }
            );
        }
        let reported: BTreeMap<String, serde_json::Value> =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(reported.len(), MAX_REPORT_LEDGER_ENTRIES);
        assert!(!reported.contains_key("key-0"));
    }

    #[test]
    fn report_keys_follow_grouping_tags_and_ignore_attempts() {
        let mut first = sentry::protocol::Event::default();
        first
            .tags
            .insert("command".into(), "bridge_provider_host".into());
        first
            .tags
            .insert("error_code".into(), "provider_child_exit".into());
        first.tags.insert("failure".into(), "exit_1".into());
        first.tags.insert("attempt".into(), "1".into());
        let mut second = first.clone();
        second.tags.insert("attempt".into(), "64".into());
        assert_eq!(report_key(&first), report_key(&second));
        second.tags.insert("failure".into(), "exit_2".into());
        assert_ne!(report_key(&first), report_key(&second));
    }

    #[test]
    fn sentry_features_do_not_break_the_existing_tls_client() {
        // reqwest is built without a provider of its own and panics without the
        // installed one; a second provider would make the choice ambiguous.
        // No network request is made here.
        inline_sdk::tls::ensure_crypto_provider();
        assert!(reqwest::Client::builder().build().is_ok());
    }

    #[test]
    fn auth_timeout_metadata_survives_without_failure_text() {
        let mut error = JsonCliError::new(
            "provider_integration_failed",
            "Claude authentication probe timed out after 30 seconds",
        );
        let mut event = sentry::protocol::Event::default();
        event.tags.insert(
            "failure".into(),
            command_failure_kind(&error).unwrap().into(),
        );
        let safe = allowlisted_event(event);
        assert_eq!(
            safe.tags.get("failure").map(String::as_str),
            Some("provider_auth_timeout")
        );
        assert!(safe.extra.is_empty());
        error.message = "Claude is not authenticated".into();
        assert_eq!(command_failure_kind(&error), None);
        error.message = "private provider details".into();
        assert_eq!(command_failure_kind(&error), None);
    }

    #[cfg(unix)]
    #[test]
    fn provider_host_exit_metadata_is_typed_and_allowlisted() {
        use std::os::unix::process::ExitStatusExt;

        let exited = ProcessHostError::ProviderExited(std::process::ExitStatus::from_raw(1 << 8));
        let signaled =
            ProcessHostError::ProviderExited(std::process::ExitStatus::from_raw(libc::SIGTERM));
        let io = ProcessHostError::Io(std::io::Error::other("private /Users/example/path"));
        assert_eq!(process_host_failure_code(&exited), "exit_1");
        assert_eq!(process_host_failure_code(&signaled), "signal_15");
        assert_eq!(process_host_failure_code(&io), "host_io");
        assert_eq!(provider_host_target("claude"), "claude");
        assert_eq!(provider_host_target("private-provider-name"), "unknown");

        let mut event = sentry::protocol::Event::default();
        event
            .tags
            .insert("command".into(), "bridge_provider_host".into());
        event
            .tags
            .insert("error_code".into(), "provider_child_exit".into());
        event
            .tags
            .insert("target".into(), provider_host_target("claude").into());
        event
            .tags
            .insert("failure".into(), process_host_failure_code(&exited));
        let safe = allowlisted_event(event);
        assert_eq!(safe.tags.get("target").map(String::as_str), Some("claude"));
        assert_eq!(safe.tags.get("failure").map(String::as_str), Some("exit_1"));
        assert_eq!(
            safe.fingerprint,
            vec![
                "inline-cli",
                "bridge_provider_host",
                "provider_child_exit",
                "claude",
                "",
                "exit_1",
            ]
        );
    }

    #[test]
    fn outbound_event_cannot_include_arbitrary_diagnostics_or_pii() {
        let mut event = sentry::protocol::Event {
            message: Some("private-token".into()),
            server_name: Some("private-host".into()),
            user: Some(sentry::protocol::User {
                email: Some("private@example.com".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        event.extra.insert("secret".into(), "private-token".into());
        event.tags.insert("phase".into(), "integration".into());
        event.tags.insert("path".into(), "/Users/private".into());
        let encoded = serde_json::to_string(&allowlisted_event(event)).unwrap();
        assert!(encoded.contains("integration"));
        assert!(!encoded.contains("private"));
    }

    #[test]
    fn bridge_events_keep_only_bounded_failure_metadata() {
        let mut event = sentry::protocol::Event {
            message: Some("private prompt and /Users/private/project".into()),
            server_name: Some("private-host".into()),
            ..Default::default()
        };
        event.tags.insert("surface".into(), "bridge".into());
        event
            .tags
            .insert("error_code".into(), "bridge_runtime_failure".into());
        event.tags.insert("target".into(), "codex".into());
        event.tags.insert("phase".into(), "provider_cycle".into());
        event.tags.insert(
            "failure".into(),
            "agent_configuration_catalog_unavailable".into(),
        );
        event.tags.insert("attempt".into(), "8".into());
        event.tags.insert("limit_unit".into(), "bytes".into());
        event
            .tags
            .insert("session_id".into(), "private-session".into());
        event.extra.insert(
            "failure_text".into(),
            "Claude login failed at /Users/private/project\nTOKEN=private-value".into(),
        );
        event.extra.insert("limit_actual".into(), 700_000.into());
        event
            .extra
            .insert("limit_maximum".into(), 16_777_216.into());

        let safe = allowlisted_event(event);
        let encoded = serde_json::to_string(&safe).unwrap();
        assert_eq!(
            safe.message.as_deref(),
            Some(
                "Inline CLI bridge runtime failed: provider_cycle: \
                 agent_configuration_catalog_unavailable (codex)"
            )
        );
        assert_eq!(
            safe.fingerprint,
            vec![
                "inline-cli",
                "bridge",
                "bridge_runtime_failure",
                "codex",
                "provider_cycle",
                "agent_configuration_catalog_unavailable",
            ]
        );
        assert!(encoded.contains("agent_configuration_catalog_unavailable"));
        assert!(encoded.contains("Claude login failed"));
        assert_eq!(
            safe.tags.get("limit_unit").map(String::as_str),
            Some("bytes")
        );
        assert_eq!(
            safe.extra
                .get("limit_actual")
                .and_then(|value| value.as_u64()),
            Some(700_000)
        );
        assert_eq!(
            safe.extra
                .get("limit_maximum")
                .and_then(|value| value.as_u64()),
            Some(16_777_216)
        );
        assert!(!encoded.contains("private"));
        assert!(!encoded.contains("session_id"));
    }

    #[test]
    fn bridge_log_errors_group_by_target_with_their_wording_as_detail() {
        let event = |detail: &str| {
            let mut event = sentry::protocol::Event {
                message: Some("turn failed: private prompt text".into()),
                ..Default::default()
            };
            event.tags.insert("surface".into(), "bridge".into());
            event
                .tags
                .insert("error_code".into(), "bridge_runtime_failure".into());
            event
                .tags
                .insert("target".into(), "inline_agent_driver_claude".into());
            event.tags.insert("phase".into(), "log_error".into());
            event
                .tags
                .insert("failure".into(), LOG_ERROR_FAILURE.into());
            event.tags.insert("detail".into(), detail.into());
            event.extra.insert("suppressed_count".into(), 41.into());
            event
        };
        let first = allowlisted_event(event("turn_failed"));
        let second = allowlisted_event(event("cannot_retain_output"));
        // One issue per target, titled by stable codes only.
        assert_eq!(first.fingerprint, second.fingerprint);
        assert_eq!(
            first.message.as_deref(),
            Some(
                "Inline CLI bridge runtime failed: log_error: error_log (inline_agent_driver_claude)"
            )
        );
        assert_eq!(
            first.tags.get("detail").map(String::as_str),
            Some("turn_failed")
        );
        assert_eq!(
            first
                .extra
                .get("suppressed_count")
                .and_then(|value| value.as_u64()),
            Some(41)
        );
        assert!(
            !serde_json::to_string(&first.message)
                .unwrap()
                .contains("private")
        );
        // Distinct wordings still admit separately.
        assert_ne!(
            report_key(&event("turn_failed")),
            report_key(&event("cannot_retain_output"))
        );
        // A detail that is not a bounded code never reaches the event.
        let unsafe_detail = allowlisted_event(event("Private Name"));
        assert_eq!(
            unsafe_detail.tags.get("detail").map(String::as_str),
            Some("unknown")
        );
    }

    #[test]
    fn sign_in_trouble_is_an_issue_of_its_own_per_kind() {
        let event = |level, target: &str, line: &str| {
            sign_in_event(
                &log::Record::builder()
                    .level(level)
                    .target(target)
                    .args(format_args!("{line}"))
                    .build(),
            )
            .map(allowlisted_event)
        };
        let warn = log::Level::Warn;
        let muse = "inline::bridge::muse::sign_in";
        let line = "renewal not offered: loads 2, buttons 5, one-tap 0";
        let renewal = event(warn, muse, line).unwrap();
        let rehearsal = event(warn, muse, "rehearsal met a changed label: loads 1").unwrap();
        assert_eq!(
            renewal.message.as_deref(),
            Some(
                "Inline CLI bridge runtime failed: sign_in: renewal_not_offered (inline_bridge_muse)"
            )
        );
        assert_eq!(rehearsal.tags["failure"], "rehearsal_met_a_changed_label");
        assert_ne!(renewal.fingerprint, rehearsal.fingerprint);
        // The counts come along, to see how the page changed.
        assert_eq!(renewal.extra["failure_text"], line);
        // A retry's debug line, and another line of the same bridge.
        assert!(event(log::Level::Debug, muse, line).is_none());
        assert!(event(warn, "inline::bridge::muse", line).is_none());
    }

    #[test]
    fn a_connector_that_stays_down_says_which_and_why() {
        let event = allowlisted_event(connector_down_event(
            "inline::bridge::grokbot",
            "signed_out",
            "Grok Bot sign-in needed: grok.com refused the session (HTTP 401)",
        ));
        assert_eq!(
            event.message.as_deref(),
            Some(
                "Inline CLI bridge runtime failed: connector_down: signed_out (inline_bridge_grokbot)"
            )
        );
        assert_eq!(event.tags["detail"], "grok_bot_sign_in_needed");
    }

    #[test]
    fn owner_dm_repair_events_keep_only_fixed_grouping_metadata() {
        let mut event = sentry::protocol::Event {
            message: Some("private chat and user identifiers".into()),
            ..Default::default()
        };
        event.tags.insert("surface".into(), "bridge".into());
        event
            .tags
            .insert("error_code".into(), "bridge_runtime_failure".into());
        event.tags.insert("target".into(), "opencode".into());
        event.tags.insert("phase".into(), "owner_dm_startup".into());
        event
            .tags
            .insert("failure".into(), "owner_dm_repaired".into());
        // No digits: the event has a random ID and a time of its own.
        event.tags.insert("chat_id".into(), "chat-seven".into());

        let safe = allowlisted_event(event);
        let encoded = serde_json::to_string(&safe).unwrap();
        assert_eq!(
            safe.fingerprint,
            vec![
                "inline-cli",
                "bridge",
                "bridge_runtime_failure",
                "opencode",
                "owner_dm_startup",
                "owner_dm_repaired",
            ]
        );
        assert!(!encoded.contains("private"));
        assert!(!encoded.contains("chat-seven"));
        assert!(!encoded.contains("chat_id"));
    }

    #[test]
    fn bridge_store_limits_have_stable_groups_and_numeric_diagnostics() {
        let progress = StoreError::ProgressLedgerBytesExceeded {
            actual_bytes: 16_777_217,
            limit_bytes: 16_777_216,
        };
        assert_eq!(
            classify_bridge_runtime_failure(&progress),
            "progress_ledger_size_limit"
        );
        assert_eq!(
            bridge_runtime_limit(&progress),
            Some(BridgeRuntimeLimit {
                actual: 16_777_217,
                maximum: 16_777_216,
                unit: "bytes",
            })
        );

        let terminal = StoreError::InboundFinalTextUtf16Exceeded {
            actual_utf16: 100_001,
            limit_utf16: 100_000,
        };
        assert_eq!(
            classify_bridge_runtime_failure(&terminal),
            "terminal_text_utf16_limit"
        );
        assert_eq!(
            bridge_runtime_limit(&terminal),
            Some(BridgeRuntimeLimit {
                actual: 100_001,
                maximum: 100_000,
                unit: "utf16_units",
            })
        );

        let invalid = StoreError::InvalidProgressLedger;
        assert_eq!(
            classify_bridge_runtime_failure(&invalid),
            "progress_ledger_invalid"
        );
        assert_eq!(bridge_runtime_limit(&invalid), None);
    }

    #[test]
    fn forwarded_error_logs_group_by_their_fixed_words() {
        assert_eq!(log_target_code("inline::bridge::v2"), "inline_bridge_v2");
        assert_eq!(
            log_message_code("cannot retain output: disk full at /Users/me/x"),
            "cannot_retain_output"
        );
        assert_eq!(
            log_message_code("chat=123 edit refused: too long"),
            "edit_refused"
        );
        assert_eq!(log_message_code("12 sessions lost"), "unclassified");
        assert_eq!(
            log_message_code("turn failed: OAuth session expired"),
            "turn_failed"
        );
        assert_eq!(
            log_message_code("provider login failed: run claude and /login"),
            "provider_login_failed"
        );
        assert_eq!(
            log_message_code("invalid retained output: bad json"),
            "invalid_retained_output"
        );
    }

    #[test]
    fn bridge_failure_classification_never_returns_the_source_text() {
        let configuration = std::io::Error::other(
            "This thread's Agent configuration is unavailable on this provider.",
        );
        let unknown = std::io::Error::other("private prompt /Users/private/project token-123");
        let bad_request = std::io::Error::other("Internal: Bad request (HTTP 400)");
        assert_eq!(
            classify_bridge_runtime_failure(&configuration),
            "agent_configuration_catalog_unavailable"
        );
        assert_eq!(classify_bridge_runtime_failure(&unknown), "unknown");
        assert_eq!(
            classify_bridge_runtime_failure(&bad_request),
            "remote_bad_request"
        );
        assert!(should_report_bridge_attempt(1));
        assert!(should_report_bridge_attempt(3));
        assert!(should_report_bridge_attempt(8));
        assert!(!should_report_bridge_attempt(5));
    }

    #[test]
    fn panic_events_keep_only_the_fixed_process_metadata() {
        let mut event = sentry::protocol::Event {
            message: Some("private panic payload and /Users/private/project".into()),
            level: sentry::Level::Fatal,
            server_name: Some("private-host".into()),
            ..Default::default()
        };
        event.tags.insert("surface".into(), "process".into());
        event.tags.insert("error_code".into(), "panic".into());
        event.tags.insert("phase".into(), "panic".into());
        event
            .tags
            .insert("session_id".into(), "private-session".into());

        let safe = allowlisted_event(event);
        let encoded = serde_json::to_string(&safe).unwrap();
        assert_eq!(safe.message.as_deref(), Some(PANIC_MESSAGE));
        assert_eq!(safe.level, sentry::Level::Fatal);
        assert_eq!(
            safe.fingerprint,
            vec!["inline-cli", "process", "panic", "", "panic", ""]
        );
        assert!(!encoded.contains("private"));
        assert!(!encoded.contains("session_id"));
    }

    #[test]
    fn panic_locations_keep_the_crate_path_and_drop_user_prefixes() {
        assert_eq!(
            panic_location_code("cli/src/main.rs", 42),
            "cli_src_main_rs_42"
        );
        assert_eq!(
            panic_location_code(
                "/Users/private/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/tokio-1.47.1/src/runtime/park.rs",
                7
            ),
            "tokio_1_47_1_src_runtime_park_rs_7"
        );
        assert_eq!(
            panic_location_code(r"C:\Users\Private\inline\crates\bridge\src\Run.rs", 3),
            "bridge_src_run_rs_3"
        );
        assert_eq!(panic_location_code("/private/build.rs", 9), "build_rs_9");
        let deep = format!("cli/src/{}/leaf.rs", "nested/".repeat(20));
        let code = panic_location_code(&deep, 123);
        assert!(code.len() <= 80);
        assert!(code.ends_with("leaf_rs_123"));
        assert_eq!(safe_code(&code), code);
    }

    #[test]
    fn panic_events_group_by_their_location() {
        let mut event = sentry::protocol::Event {
            level: sentry::Level::Fatal,
            ..Default::default()
        };
        event.tags.insert("surface".into(), "process".into());
        event.tags.insert("error_code".into(), "panic".into());
        event.tags.insert("phase".into(), "panic".into());
        event
            .tags
            .insert("panic_location".into(), "cli_src_main_rs_42".into());

        let safe = allowlisted_event(event);
        assert_eq!(
            safe.tags.get("panic_location").map(String::as_str),
            Some("cli_src_main_rs_42")
        );
        assert_eq!(
            safe.fingerprint,
            vec![
                "inline-cli",
                "process",
                "panic",
                "",
                "panic",
                "",
                "cli_src_main_rs_42"
            ]
        );
    }
}

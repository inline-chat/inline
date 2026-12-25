use std::collections::VecDeque;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use inline_agent_bridge::{DriverError, ProcessHostConfig, reap_stale_process_host};
use semver::Version;
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::timeout;

use crate::peer::CodexPeer;

const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_INCOMING_CAPACITY: usize = 256;
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);
const STDERR_TAIL_LINES: usize = 40;
const STDERR_LINE_BYTES: usize = 512;

/// Environment names owned by Codex/OpenAI which are deliberately retained.
///
/// Codex normally discovers its login from `HOME`/`CODEX_HOME`; the OpenAI
/// variables support its documented API-key and endpoint configuration. Keep
/// this small exception list before applying the generic secret-name scrubber.
const PROVIDER_ENVIRONMENT_PREFIXES: &[&str] = &["CODEX_", "OPENAI_"];

/// Exact non-provider credentials which do not always contain a generic
/// sensitive-name component. The component rules below handle the common
/// `*_TOKEN`, `*_SECRET`, and `*_API_KEY` forms.
const SENSITIVE_ENVIRONMENT_NAMES: &[&str] = &[
    "DATABASE_URL",
    "REDIS_URL",
    "SENTRY_DSN",
    "SENTRY_AUTH_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "NPM_TOKEN",
    "BUN_AUTH_TOKEN",
    "YARN_NPM_AUTH_TOKEN",
];

pub(crate) fn minimum_codex_version() -> Version {
    // The oldest app-server protocol with the stable methods required by this
    // bridge. The harness checks a newer version's methods when it connects.
    Version::new(0, 146, 0)
}

pub fn is_compatible_codex_version(version: &Version) -> bool {
    version >= &minimum_codex_version()
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CodexVersionPolicy {
    /// Accept the minimum supported protocol and every newer Codex version.
    /// The harness then looks for the methods it cannot work without in the
    /// schema the binary generates (`harness/manifest.rs`).
    Compatible,
    Exact(Version),
    Any,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodexLaunchConfig {
    pub executable: PathBuf,
    pub version_policy: CodexVersionPolicy,
    pub incoming_capacity: usize,
    /// Additional host-specific environment variables removed before launching
    /// Codex. The standard Inline/app-secret policy is always applied too.
    pub environment_remove: Vec<OsString>,
    /// Optional crash-surviving process host supplied by the bundled CLI.
    pub process_host: Option<ProcessHostConfig>,
}

impl Default for CodexLaunchConfig {
    fn default() -> Self {
        Self {
            executable: PathBuf::from("codex"),
            version_policy: CodexVersionPolicy::Compatible,
            incoming_capacity: DEFAULT_INCOMING_CAPACITY,
            environment_remove: vec![
                OsString::from("INLINE_TOKEN"),
                OsString::from("INLINE_SECRETS_PATH"),
                OsString::from("INLINE_DEVICE_ID"),
            ],
            process_host: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodexVersionProbe {
    pub executable: PathBuf,
    pub version: Version,
}

#[derive(Debug, Error)]
pub enum CodexLaunchError {
    #[error("failed to run {executable}: {source}")]
    ProbeIo {
        executable: PathBuf,
        source: std::io::Error,
    },
    #[error("timed out while checking {0} --version")]
    ProbeTimeout(PathBuf),
    #[error("{executable} --version failed with {status}: {diagnostic}")]
    ProbeFailed {
        executable: PathBuf,
        status: String,
        diagnostic: String,
    },
    #[error("could not parse a Codex version from: {0}")]
    InvalidVersionOutput(String),
    #[error("Codex {found} is unsupported; this Inline build requires {required}")]
    UnsupportedVersion { found: Version, required: String },
    #[error("failed to start Codex app-server: {0}")]
    Spawn(#[source] std::io::Error),
    #[error("Codex app-server did not expose {0}")]
    MissingPipe(&'static str),
    #[error("Codex process host recovery failed: {0}")]
    ProcessHost(#[source] std::io::Error),
}

#[derive(Clone, Debug)]
struct RedactedStderrTail {
    lines: Arc<StdMutex<VecDeque<String>>>,
}

impl RedactedStderrTail {
    fn new() -> Self {
        Self {
            lines: Arc::new(StdMutex::new(VecDeque::with_capacity(STDERR_TAIL_LINES))),
        }
    }

    fn push(&self, line: &str) {
        let mut lines = self.lines.lock().expect("Codex stderr tail poisoned");
        if lines.len() == STDERR_TAIL_LINES {
            lines.pop_front();
        }
        lines.push_back(redact_stderr_line(line));
    }

    #[cfg(test)]
    fn snapshot(&self) -> Vec<String> {
        self.lines
            .lock()
            .expect("Codex stderr tail poisoned")
            .iter()
            .cloned()
            .collect()
    }
}

pub(crate) type CodexDriverWriter = Box<dyn AsyncWrite + Send + Unpin>;

pub(crate) async fn probe_codex_version(
    config: &CodexLaunchConfig,
) -> Result<CodexVersionProbe, CodexLaunchError> {
    let probe_host = config.process_host.as_ref().map(|host| ProcessHostConfig {
        executable: host.executable.clone(),
        lock_file: host.lock_file.with_extension("version.lock"),
        provider_id: host.provider_id.clone(),
    });
    if let Some(host) = probe_host.as_ref() {
        reap_stale_process_host(&host.lock_file)
            .await
            .map_err(CodexLaunchError::ProcessHost)?;
    }
    let mut command = hosted_codex_command(config, probe_host.as_ref(), ["--version"]);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // A bundled process host must handle TERM itself so it can clean its
        // provider's separate process group before releasing the ownership lock.
        .kill_on_drop(!cfg!(unix) || probe_host.is_none());
    apply_child_environment(&mut command, config);
    configure_process_group(&mut command);
    let mut child = command
        .spawn()
        .map_err(|source| CodexLaunchError::ProbeIo {
            executable: config.executable.clone(),
            source,
        })?;
    let process_id = child.id();
    let mut process_guard = SpawnedProcessGuard::new(
        process_id,
        if probe_host.is_some() {
            libc::SIGTERM
        } else {
            libc::SIGKILL
        },
    );
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| CodexLaunchError::ProbeIo {
            executable: config.executable.clone(),
            source: std::io::Error::other("Codex version probe did not expose stdout"),
        })?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| CodexLaunchError::ProbeIo {
            executable: config.executable.clone(),
            source: std::io::Error::other("Codex version probe did not expose stderr"),
        })?;
    let mut readers = JoinSet::new();
    readers.spawn(async move { (true, read_probe_output(&mut stdout).await) });
    readers.spawn(async move { (false, read_probe_output(&mut stderr).await) });
    let collected = timeout(VERSION_PROBE_TIMEOUT, async {
        let status = child.wait().await?;
        // A direct executable can be a wrapper which exits while descendants
        // retain its pipes. Stop that process group before waiting for EOF.
        signal_process_group(process_id, libc::SIGKILL);
        let mut stdout = None;
        let mut stderr = None;
        while let Some(result) = readers.join_next().await {
            let (is_stdout, output) = result
                .map_err(|error| std::io::Error::other(format!("probe reader failed: {error}")))?;
            if is_stdout {
                stdout = Some(output?);
            } else {
                stderr = Some(output?);
            }
        }
        let stdout = stdout.ok_or_else(|| std::io::Error::other("stdout reader disappeared"))?;
        let stderr = stderr.ok_or_else(|| std::io::Error::other("stderr reader disappeared"))?;
        Ok::<_, std::io::Error>((status, stdout, stderr))
    })
    .await;
    let (status, stdout_bytes, stderr_bytes) = match collected {
        Ok(Ok(result)) => {
            process_guard.disarm();
            result
        }
        Ok(Err(source)) => {
            return Err(CodexLaunchError::ProbeIo {
                executable: config.executable.clone(),
                source,
            });
        }
        Err(_) => {
            if terminate_process(&mut child, process_id).await.is_ok() {
                process_guard.disarm();
            }
            return Err(CodexLaunchError::ProbeTimeout(config.executable.clone()));
        }
    };
    let stdout = String::from_utf8_lossy(&stdout_bytes);
    let stderr = String::from_utf8_lossy(&stderr_bytes);
    let diagnostic = if stdout.trim().is_empty() {
        stderr.trim()
    } else {
        stdout.trim()
    };
    if !status.success() {
        return Err(CodexLaunchError::ProbeFailed {
            executable: config.executable.clone(),
            status: status.to_string(),
            diagnostic: redact_stderr_line(diagnostic),
        });
    }
    let version = parse_codex_version(diagnostic)?;
    ensure_supported_version(&version, &config.version_policy)?;
    Ok(CodexVersionProbe {
        executable: config.executable.clone(),
        version,
    })
}

async fn read_probe_output(
    stream: &mut (impl tokio::io::AsyncRead + Unpin),
) -> std::io::Result<Vec<u8>> {
    const MAX_PROBE_OUTPUT_BYTES: usize = 64 * 1024;

    let mut output = Vec::with_capacity(MAX_PROBE_OUTPUT_BYTES);
    let mut buffer = [0_u8; 8 * 1024];
    loop {
        let read = stream.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        let remaining = MAX_PROBE_OUTPUT_BYTES.saturating_sub(output.len());
        output.extend_from_slice(&buffer[..read.min(remaining)]);
    }
    Ok(output)
}

#[derive(Clone)]
pub(crate) struct ProcessControl {
    shutdown: mpsc::Sender<()>,
    completion: watch::Receiver<Option<Result<(), DriverError>>>,
}

impl ProcessControl {
    pub(crate) fn is_finished(&self) -> bool {
        self.completion.borrow().is_some()
    }

    pub(crate) async fn shutdown(&self) -> Result<(), DriverError> {
        let _ = self.shutdown.send(()).await;
        let mut completion = self.completion.clone();
        loop {
            if let Some(result) = completion.borrow().clone() {
                return result;
            }
            completion.changed().await.map_err(|_| {
                DriverError::ProcessExited("Codex app-server supervisor exited".to_string())
            })?;
        }
    }
}

/// A private `codex app-server` child over stdio, before any protocol handshake.
pub(crate) struct StdioProcess {
    pub(crate) peer: CodexPeer<CodexDriverWriter>,
    pub(crate) control: ProcessControl,
    pub(crate) errors: ProcessErrors,
}

/// What an app-server that stopped had to say.
pub(crate) struct ProcessErrors {
    tail: RedactedStderrTail,
    reader: tokio::task::JoinHandle<()>,
}

impl ProcessErrors {
    /// The last thing it wrote to stderr, once the process is gone.
    pub(crate) async fn last(self) -> Option<String> {
        // A descendant can hold the pipe open after the process ended.
        let _ = timeout(STDERR_DRAIN_TIMEOUT, self.reader).await;
        self.tail
            .lines
            .lock()
            .expect("Codex stderr tail poisoned")
            .iter()
            .rev()
            .map(|line| line.trim())
            .find(|line| !line.is_empty())
            .map(str::to_owned)
    }
}

/// Spawns a private app-server child over stdio and wires its peer.
pub(crate) async fn spawn_stdio_process(
    config: &CodexLaunchConfig,
    arguments: Vec<OsString>,
) -> Result<StdioProcess, CodexLaunchError> {
    if let Some(host) = config.process_host.as_ref() {
        reap_stale_process_host(&host.lock_file)
            .await
            .map_err(CodexLaunchError::ProcessHost)?;
    }
    let mut command = hosted_codex_command(config, config.process_host.as_ref(), arguments);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(!cfg!(unix) || config.process_host.is_none());
    apply_child_environment(&mut command, config);
    configure_process_group(&mut command);
    let mut child = command.spawn().map_err(CodexLaunchError::Spawn)?;
    let process_id = child.id();
    let mut process_guard = SpawnedProcessGuard::new(
        process_id,
        if config.process_host.is_some() {
            libc::SIGTERM
        } else {
            libc::SIGKILL
        },
    );
    let stdin = child
        .stdin
        .take()
        .ok_or(CodexLaunchError::MissingPipe("stdin"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or(CodexLaunchError::MissingPipe("stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or(CodexLaunchError::MissingPipe("stderr"))?;
    let stderr_tail = RedactedStderrTail::new();
    let stderr_reader = tokio::spawn(capture_stderr(stderr, stderr_tail.clone()));

    let control = supervise_child(child, process_id);
    process_guard.disarm();
    let peer = CodexPeer::new(
        stdout,
        Box::new(stdin) as CodexDriverWriter,
        config.incoming_capacity,
    );
    Ok(StdioProcess {
        peer,
        control,
        errors: ProcessErrors {
            tail: stderr_tail,
            reader: stderr_reader,
        },
    })
}

fn supervise_child(child: Child, process_id: Option<u32>) -> ProcessControl {
    let (shutdown_tx, shutdown_rx) = mpsc::channel(1);
    let (completion_tx, completion_rx) = watch::channel(None);
    tokio::spawn(supervise_process(
        child,
        process_id,
        shutdown_rx,
        completion_tx,
    ));
    ProcessControl {
        shutdown: shutdown_tx,
        completion: completion_rx,
    }
}

fn hosted_codex_command(
    config: &CodexLaunchConfig,
    process_host: Option<&ProcessHostConfig>,
    arguments: impl IntoIterator<Item = impl Into<OsString>>,
) -> Command {
    let mut command = match process_host {
        Some(host) => {
            let mut command = Command::new(&host.executable);
            command
                .args(["bridge", "provider-host", "--provider-id"])
                .arg(&host.provider_id)
                .arg("--lock-file")
                .arg(&host.lock_file)
                .arg("--")
                .arg(&config.executable);
            command
        }
        None => Command::new(&config.executable),
    };
    command.args(arguments.into_iter().map(Into::into));
    command
}

pub fn parse_codex_version(output: &str) -> Result<Version, CodexLaunchError> {
    output
        .split_whitespace()
        .filter_map(|word| {
            let candidate = word
                .trim_matches(|character: char| {
                    !character.is_ascii_alphanumeric()
                        && character != '.'
                        && character != '-'
                        && character != '+'
                })
                .split('(')
                .next()
                .unwrap_or(word);
            let candidate = candidate.strip_prefix('v').unwrap_or(candidate);
            Version::parse(candidate).ok()
        })
        .next()
        .ok_or_else(|| CodexLaunchError::InvalidVersionOutput(redact_stderr_line(output)))
}

pub(crate) fn app_server_version_from_user_agent(user_agent: &str) -> Option<Version> {
    user_agent.split_whitespace().find_map(|component| {
        let (_, raw_version) = component.split_once('/')?;
        Version::parse(raw_version.trim_end_matches([';', ')'])).ok()
    })
}

fn ensure_supported_version(
    found: &Version,
    policy: &CodexVersionPolicy,
) -> Result<(), CodexLaunchError> {
    let supported = match policy {
        CodexVersionPolicy::Compatible => is_compatible_codex_version(found),
        CodexVersionPolicy::Exact(required) => found == required,
        CodexVersionPolicy::Any => true,
    };
    if supported {
        return Ok(());
    }
    let required = match policy {
        CodexVersionPolicy::Compatible => format!("Codex {} or newer", minimum_codex_version()),
        CodexVersionPolicy::Exact(required) => required.to_string(),
        CodexVersionPolicy::Any => unreachable!("any Codex version is accepted"),
    };
    Err(CodexLaunchError::UnsupportedVersion {
        found: found.clone(),
        required,
    })
}

/// Removes credentials that belong to Inline or to the host application while
/// retaining normal process discovery (`PATH`, `HOME`, locale, SSH agent,
/// etc.) and Codex/OpenAI authentication. This is intentionally a scrub list,
/// not `env_clear()`: the agent still needs the user's normal shell and project
/// environment for the same UX as the native Codex CLI.
///
/// The policy is applied to both `--version` and `app-server`, because an
/// executable can inspect its environment before the app-server starts.
pub(crate) fn apply_child_environment(command: &mut Command, config: &CodexLaunchConfig) {
    for name in inherited_sensitive_environment_names() {
        command.env_remove(name);
    }
    for variable in &config.environment_remove {
        command.env_remove(variable);
    }
}

fn inherited_sensitive_environment_names() -> Vec<OsString> {
    std::env::vars_os()
        .filter_map(|(name, _)| should_scrub_codex_environment_name(&name).then_some(name))
        .collect()
}

/// Returns whether a host environment variable must be removed before any
/// Codex executable probe or app-server launch. Provider-owned Codex/OpenAI
/// authentication is retained; Inline and unrelated credential material is
/// removed by name without inspecting its value.
pub fn should_scrub_codex_environment_name(name: &std::ffi::OsStr) -> bool {
    let Some(name) = name.to_str() else {
        // Environment names outside the platform's text encoding cannot be
        // classified safely. Fail closed instead of retaining a value that
        // could be a host credential under an opaque name.
        return true;
    };
    let uppercase = name.to_ascii_uppercase();

    // Inline is the host bridge. No Inline variable is a Codex requirement,
    // including future bridge/config secrets that have not been enumerated.
    // Error reporting turned off stays off in the bridge's own helpers.
    if uppercase.starts_with("INLINE_") && uppercase != "INLINE_CLI_TELEMETRY" {
        return true;
    }
    if PROVIDER_ENVIRONMENT_PREFIXES
        .iter()
        .any(|prefix| uppercase.starts_with(prefix))
    {
        return false;
    }
    if SENSITIVE_ENVIRONMENT_NAMES.contains(&uppercase.as_str()) {
        return true;
    }

    let components: Vec<_> = uppercase.split('_').collect();
    components.iter().any(|component| {
        matches!(
            *component,
            "TOKEN"
                | "SECRET"
                | "PASSWORD"
                | "PASSWD"
                | "CREDENTIAL"
                | "CREDENTIALS"
                | "KEY"
                | "DSN"
        )
    }) || uppercase.contains("API_KEY")
        || uppercase.contains("ACCESS_KEY")
        || uppercase.contains("PRIVATE_KEY")
        || uppercase.contains("CONNECTION_STRING")
}

async fn supervise_process(
    mut child: Child,
    process_id: Option<u32>,
    mut shutdown_rx: mpsc::Receiver<()>,
    completion: watch::Sender<Option<Result<(), DriverError>>>,
) {
    tokio::select! {
        result = child.wait() => {
            // Reap any descendants that remained in the provider's own
            // process group after a wrapper exit. Codex tool processes can
            // create separate sessions, so turn cleanup must not rely on this.
            signal_process_group(process_id, libc::SIGKILL);
            log::warn!(
                target: "inline_agent_driver_codex::process",
                "phase=process_exited status={}",
                exit_description(result)
            );
            let _ = completion.send(Some(Ok(())));
        }
        _ = shutdown_rx.recv() => {
            let result = terminate_process(&mut child, process_id).await;
            let _ = completion.send(Some(result.map(|_| ())));
        }
    }
}

async fn terminate_process(
    child: &mut Child,
    process_id: Option<u32>,
) -> Result<std::process::ExitStatus, DriverError> {
    signal_process_group(process_id, libc::SIGTERM);
    match timeout(SHUTDOWN_TIMEOUT, child.wait()).await {
        Ok(Ok(status)) => {
            // A wrapper can exit before descendants in its own group.
            signal_process_group(process_id, libc::SIGKILL);
            Ok(status)
        }
        Ok(Err(error)) => {
            signal_process_group(process_id, libc::SIGKILL);
            Err(DriverError::Unavailable(format!(
                "failed to wait for Codex app-server: {error}"
            )))
        }
        Err(_) => {
            signal_process_group(process_id, libc::SIGKILL);
            child.start_kill().map_err(|error| {
                DriverError::Unavailable(format!("failed to stop Codex app-server: {error}"))
            })?;
            child.wait().await.map_err(|error| {
                DriverError::Unavailable(format!("failed to reap Codex app-server: {error}"))
            })
        }
    }
}

/// Owns the short spawn-to-supervisor gap. Tokio's `kill_on_drop` only owns
/// the direct child, while Codex may be launched through a wrapper with its
/// own descendants. Once `supervise_child` owns the process this guard is
/// disarmed and the normal graceful shutdown path becomes authoritative.
struct SpawnedProcessGuard {
    process_id: Option<u32>,
    signal: i32,
    armed: bool,
}

impl SpawnedProcessGuard {
    fn new(process_id: Option<u32>, signal: i32) -> Self {
        Self {
            process_id,
            signal,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for SpawnedProcessGuard {
    fn drop(&mut self) {
        if self.armed {
            signal_process_group(self.process_id, self.signal);
        }
    }
}

fn exit_description(result: std::io::Result<std::process::ExitStatus>) -> String {
    match result {
        Ok(status) => status.to_string(),
        Err(error) => format!("wait failed: {error}"),
    }
}

async fn capture_stderr(mut stderr: impl AsyncRead + Unpin, sink: RedactedStderrTail) {
    let mut chunk = [0_u8; 1_024];
    let mut line = Vec::with_capacity(STDERR_LINE_BYTES);
    loop {
        match stderr.read(&mut chunk).await {
            Ok(0) => break,
            Ok(read) => {
                for byte in &chunk[..read] {
                    if *byte == b'\n' {
                        flush_stderr_chunk(&mut line, &sink);
                    } else if line.len() < STDERR_LINE_BYTES {
                        // Keep a bounded physical line. Splitting it into
                        // pseudo-lines can detach a secret from its label.
                        line.push(*byte);
                    }
                }
            }
            Err(error) => {
                sink.push(&format!("stderr read failed: {error}"));
                break;
            }
        }
    }
    flush_stderr_chunk(&mut line, &sink);
}

fn flush_stderr_chunk(line: &mut Vec<u8>, sink: &RedactedStderrTail) {
    if line.is_empty() {
        return;
    }
    let display = String::from_utf8_lossy(line);
    sink.push(display.trim_end_matches('\r'));
    line.clear();
}

#[cfg(unix)]
fn configure_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.as_std_mut().process_group(0);
}

#[cfg(not(unix))]
fn configure_process_group(_command: &mut Command) {}

#[cfg(unix)]
fn signal_process_group(process_id: Option<u32>, signal: i32) {
    let Some(process_id) = process_id.and_then(|id| i32::try_from(id).ok()) else {
        return;
    };
    // The child is placed in a process group whose id equals its pid before spawn.
    unsafe {
        libc::kill(-process_id, signal);
    }
}

#[cfg(not(unix))]
fn signal_process_group(_process_id: Option<u32>, _signal: i32) {}

fn redact_stderr_line(line: &str) -> String {
    let lowered = line.to_ascii_lowercase();
    if [
        "authorization",
        "bearer ",
        "api_key",
        "api-key",
        "access_token",
        "refresh_token",
        "cookie",
        "secret",
    ]
    .iter()
    .any(|marker| lowered.contains(marker))
    {
        return "[redacted sensitive Codex diagnostic]".to_string();
    }
    line.chars().take(STDERR_LINE_BYTES).collect()
}

#[cfg(test)]
mod tests {
    use tokio::io::AsyncWriteExt;

    use super::*;

    #[test]
    fn parses_release_and_prerelease_versions() {
        assert_eq!(
            parse_codex_version("codex-cli 0.121.0").expect("release"),
            Version::new(0, 121, 0)
        );
        assert_eq!(
            parse_codex_version("codex 0.130.0-alpha.3 (build)")
                .expect("prerelease")
                .to_string(),
            "0.130.0-alpha.3"
        );
    }

    #[test]
    fn accepts_the_minimum_and_all_future_codex_versions() {
        assert!(
            ensure_supported_version(&minimum_codex_version(), &CodexVersionPolicy::Compatible)
                .is_ok()
        );
        assert!(
            ensure_supported_version(
                &Version::parse("0.151.0-alpha.7.2").expect("future prerelease"),
                &CodexVersionPolicy::Compatible,
            )
            .is_ok()
        );
        assert!(
            ensure_supported_version(&Version::new(1, 0, 0), &CodexVersionPolicy::Compatible)
                .is_ok()
        );
        assert!(matches!(
            ensure_supported_version(&Version::new(0, 145, 9), &CodexVersionPolicy::Compatible,),
            Err(CodexLaunchError::UnsupportedVersion { .. })
        ));
    }

    #[test]
    fn initialize_version_metadata_is_advisory_for_future_user_agent_formats() {
        assert_eq!(
            app_server_version_from_user_agent("codex_app_server/1.7.3 channel/stable"),
            Some(Version::new(1, 7, 3))
        );
        assert_eq!(
            app_server_version_from_user_agent("Codex App Server future-channel"),
            None
        );
    }

    #[tokio::test]
    async fn version_probe_output_is_bounded_but_fully_drained() {
        let (mut reader, mut writer) = tokio::io::duplex(4 * 1024);
        let payload = vec![b'x'; 80 * 1024];
        let writer_task = tokio::spawn(async move {
            writer.write_all(&payload).await.expect("write noisy probe");
            writer.shutdown().await.expect("close noisy probe");
        });

        let captured = timeout(Duration::from_secs(1), read_probe_output(&mut reader))
            .await
            .expect("probe output should drain")
            .expect("read noisy probe");
        writer_task.await.expect("writer should not block");
        assert_eq!(captured.len(), 64 * 1024);
        assert!(captured.iter().all(|byte| *byte == b'x'));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancelling_a_version_probe_stops_its_process_group() {
        use std::os::unix::fs::PermissionsExt;

        let directory = tempfile::tempdir().expect("temporary directory");
        let executable = directory.path().join("blocking-codex");
        let descendant_pid_file = directory.path().join("descendant.pid");
        std::fs::write(
            &executable,
            format!(
                "#!/bin/sh\nsleep 30 &\nprintf '%s\\n' \"$!\" > '{}'\nsleep 30\n",
                descendant_pid_file.display()
            ),
        )
        .expect("write fake Codex executable");
        let mut permissions = std::fs::metadata(&executable)
            .expect("fake executable metadata")
            .permissions();
        permissions.set_mode(0o700);
        std::fs::set_permissions(&executable, permissions).expect("make fake Codex executable");

        let config = CodexLaunchConfig {
            executable,
            version_policy: CodexVersionPolicy::Any,
            ..CodexLaunchConfig::default()
        };
        let probe = tokio::spawn(async move { probe_codex_version(&config).await });
        let descendant_pid = timeout(Duration::from_secs(2), async {
            loop {
                if let Ok(contents) = std::fs::read_to_string(&descendant_pid_file)
                    && let Ok(pid) = contents.trim().parse::<i32>()
                    && pid > 0
                {
                    break pid;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await;
        probe.abort();
        let _ = probe.await;

        // File creation precedes the shell's write. Wait for its complete PID
        // before cancellation, and abort the probe even if startup times out.
        let descendant_pid = descendant_pid.expect("probe descendant should start");
        timeout(Duration::from_secs(2), async {
            loop {
                let result = unsafe { libc::kill(descendant_pid, 0) };
                if result == -1
                    && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("cancelled probe descendant should be gone");
    }

    #[tokio::test]
    async fn long_stderr_lines_never_detach_credentials_from_their_labels() {
        let sink = RedactedStderrTail::new();
        let output = format!(
            "{}Authorization: Bearer opaque-private-value\nnext diagnostic\n",
            "x".repeat(490)
        );
        capture_stderr(output.as_bytes(), sink.clone()).await;
        let lines = sink.snapshot();
        assert_eq!(
            lines,
            vec!["[redacted sensitive Codex diagnostic]", "next diagnostic"]
        );
        assert!(!lines.join("\n").contains("opaque-private-value"));
    }

    #[test]
    fn redacts_sensitive_and_bounds_other_diagnostics() {
        assert_eq!(
            redact_stderr_line("Authorization: Bearer private"),
            "[redacted sensitive Codex diagnostic]"
        );
        assert_eq!(
            redact_stderr_line(&"x".repeat(800)).len(),
            STDERR_LINE_BYTES
        );
    }

    #[test]
    fn environment_scrubber_removes_host_credentials_but_keeps_codex_discovery() {
        for name in [
            "INLINE_TOKEN",
            "INLINE_SECRETS_PATH",
            "INLINE_BRIDGE_CONTROL_TOKEN",
            "GITHUB_TOKEN",
            "AWS_ACCESS_KEY_ID",
            "DATABASE_URL",
            "APP_PRIVATE_KEY",
            "APP_KEY",
            "SENTRY_DSN",
        ] {
            assert!(
                should_scrub_codex_environment_name(std::ffi::OsStr::new(name)),
                "{name} should not reach Codex"
            );
        }

        for name in [
            "PATH",
            "HOME",
            "SSH_AUTH_SOCK",
            "XDG_CONFIG_HOME",
            "CODEX_HOME",
            "INLINE_CLI_TELEMETRY",
            "OPENAI_API_KEY",
            "OPENAI_BASE_URL",
        ] {
            assert!(
                !should_scrub_codex_environment_name(std::ffi::OsStr::new(name)),
                "{name} is needed for normal Codex operation"
            );
        }
    }

    #[test]
    fn launch_config_can_scrub_an_additional_host_variable() {
        let config = CodexLaunchConfig {
            environment_remove: vec![OsString::from("LOCAL_APP_SESSION")],
            ..CodexLaunchConfig::default()
        };
        let mut command = Command::new("codex");
        apply_child_environment(&mut command, &config);
        assert!(command.as_std().get_envs().any(|(name, value)| {
            name == std::ffi::OsStr::new("LOCAL_APP_SESSION") && value.is_none()
        }));
    }

    #[test]
    fn launch_routes_codex_through_the_bundled_process_host() {
        let config = CodexLaunchConfig {
            executable: "/opt/codex".into(),
            process_host: Some(ProcessHostConfig {
                executable: "/opt/inline".into(),
                lock_file: "/tmp/provider.process.lock".into(),
                provider_id: "codex".into(),
            }),
            ..CodexLaunchConfig::default()
        };

        let command = hosted_codex_command(
            &config,
            config.process_host.as_ref(),
            [OsString::from("app-server")],
        );
        assert_eq!(
            command.as_std().get_program(),
            std::ffi::OsStr::new("/opt/inline")
        );
        assert_eq!(
            command.as_std().get_args().collect::<Vec<_>>(),
            [
                "bridge",
                "provider-host",
                "--provider-id",
                "codex",
                "--lock-file",
                "/tmp/provider.process.lock",
                "--",
                "/opt/codex",
                "app-server",
            ]
        );
    }

    /// An app-server stand-in that runs `script` over stdio.
    async fn spawn_script(script: &str, arguments: &[&std::path::Path]) -> StdioProcess {
        let config = CodexLaunchConfig {
            executable: PathBuf::from("/bin/bash"),
            ..CodexLaunchConfig::default()
        };
        let mut command = vec![
            OsString::from("-c"),
            OsString::from(script),
            OsString::from("inline-codex-process-test"),
        ];
        command.extend(arguments.iter().map(|path| path.as_os_str().to_owned()));
        spawn_stdio_process(&config, command)
            .await
            .expect("spawn fake app-server")
    }

    async fn wait_for_exit(control: &ProcessControl) {
        timeout(Duration::from_secs(5), async {
            while !control.is_finished() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the process should end");
    }

    #[cfg(unix)]
    async fn wait_until_gone(process_id: i32) {
        timeout(Duration::from_secs(2), async {
            loop {
                let result = unsafe { libc::kill(process_id, 0) };
                if result == -1
                    && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the descendant should be gone");
    }

    #[cfg(unix)]
    async fn read_process_id(path: &std::path::Path) -> i32 {
        timeout(Duration::from_secs(5), async {
            loop {
                if let Some(id) = std::fs::read_to_string(path)
                    .ok()
                    .and_then(|text| text.trim().parse().ok())
                {
                    return id;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("descendant pid")
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn shutdown_stops_the_whole_process_group_and_can_repeat() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let descendant = directory.path().join("descendant.pid");
        let spawned = spawn_script(
            "sleep 30 & printf '%s\\n' \"$!\" > \"$1\"; wait",
            &[&descendant],
        )
        .await;
        let descendant = read_process_id(&descendant).await;
        spawned.control.shutdown().await.expect("shutdown process");
        spawned
            .control
            .shutdown()
            .await
            .expect("idempotent shutdown");
        wait_until_gone(descendant).await;
    }

    #[tokio::test]
    async fn dropping_the_connection_stops_the_process() {
        let StdioProcess { peer, control, .. } = spawn_script("sleep 30", &[]).await;
        let completion = control.completion.clone();
        drop((peer, control));
        timeout(Duration::from_secs(5), async {
            while completion.borrow().is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("dropping the connection should stop the child process");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn natural_wrapper_exit_kills_its_leaderless_descendants() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let descendant = directory.path().join("descendant.pid");
        let spawned =
            spawn_script("sleep 30 & printf '%s\\n' \"$!\" > \"$1\"", &[&descendant]).await;
        wait_for_exit(&spawned.control).await;
        wait_until_gone(read_process_id(&descendant).await).await;
    }
}

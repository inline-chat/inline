//! Retained service parent. Candidate failures never have to run their own rollback.
use super::{
    BridgePaths,
    service::{self, ControlCommand},
    unix_now,
};
use crate::{
    config::Config,
    update::{
        self, Artifact, Store, UpdateError,
        store::{atomic_json, read_json},
    },
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::process::{Child, Command};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Activation {
    pub schema_version: u32,
    pub current: Artifact,
    #[serde(default)]
    pub supervisor: Option<Artifact>,
    pub previous: Option<Artifact>,
    pub candidate: Option<Artifact>,
    pub phase: String,
    pub last_activation: Option<u64>,
    #[serde(default)]
    pub rejected: Vec<String>,
    pub failure: Option<String>,
}

fn journal(paths: &BridgePaths) -> PathBuf {
    paths.root.join("activation.json")
}
pub(super) fn enabled(paths: &BridgePaths) -> bool {
    journal(paths).is_file()
}

fn read_activation(paths: &BridgePaths) -> Result<Activation, UpdateError> {
    // Inspect the version before decoding required fields. A newer format may
    // have a different shape; that must never look like damage we can reset.
    let value: serde_json::Value = read_json(&journal(paths))?;
    if value
        .get("schemaVersion")
        .and_then(serde_json::Value::as_u64)
        .is_some_and(|version| version != 1)
    {
        return Err(UpdateError::ActivationJournal(
            "unsupported format; use a newer CLI",
        ));
    }
    Ok(serde_json::from_value(value)?)
}

/// Maintenance must use the committed selection, never the invoking CLI or a
/// candidate that is still being trialed. The caller holds the installation lock.
pub(super) fn refresh_selection(
    paths: &BridgePaths,
    store: &Store,
) -> Result<(Artifact, Artifact), UpdateError> {
    let state = read_activation(paths).map_err(journal_failure)?;
    let policy = store.read()?;
    if state.candidate.is_some()
        || !matches!(state.phase.as_str(), "committed" | "rolled_back")
        || startup_path(paths).exists()
        || rollback_path(paths).exists()
        || policy.staged.as_ref().is_some_and(|candidate| {
            update::newer(&candidate.version, &state.current.version).unwrap_or(true)
        })
    {
        return Err(UpdateError::Busy);
    }
    let supervisor = state
        .supervisor
        .ok_or(UpdateError::Verification("missing_supervisor"))?;
    update::validate_cached(store, &state.current)?;
    update::validate_cached(store, &supervisor)?;
    Ok((state.current, supervisor))
}

fn journal_failure(error: UpdateError) -> UpdateError {
    match error {
        UpdateError::ActivationJournal(_) => error,
        UpdateError::Json(_) => UpdateError::ActivationJournal("damaged journal"),
        _ => UpdateError::ActivationJournal("journal unavailable"),
    }
}

fn enroll_activation(
    paths: &BridgePaths,
    store: &Store,
    artifact: &Artifact,
) -> Result<(), UpdateError> {
    update::validate_cached(store, artifact)?;
    match read_activation(paths) {
        Ok(_) => return Ok(()),
        Err(UpdateError::Json(_)) => {}
        Err(UpdateError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(journal_failure(error)),
    }
    // A running parent still owns its selection even if someone damaged the
    // journal. Do not reset it underneath an activation; require an idle stop.
    let _repair = crate::update::store::lock(&paths.root.join("supervisor.lock"))
        .map_err(|_| UpdateError::ActivationJournal("stop the running bridge before repair"))?;
    // The previous parent may have finished a valid write before we got its lock.
    match read_activation(paths) {
        Ok(_) => return Ok(()),
        Err(UpdateError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(UpdateError::Json(_)) => {
            // Only an explicit setup/restart reaches here. Preserve the damaged
            // selector before recording the invoking verified runtime. Do not
            // restore databases/auth or guess a version from the cache. Each
            // workload still enforces the store's minimum-reader contract.
            let bytes = fs::read(journal(paths))?;
            crate::update::store::atomic_bytes(
                &paths
                    .root
                    .join(format!("activation.damaged-{}.json", rand::random::<u64>())),
                &bytes,
                0o600,
            )?;
        }
        Err(error) => return Err(journal_failure(error)),
    }
    atomic_json(
        &journal(paths),
        &Activation {
            schema_version: 1,
            current: artifact.clone(),
            supervisor: Some(artifact.clone()),
            previous: None,
            candidate: None,
            phase: "committed".into(),
            last_activation: None,
            rejected: vec![],
            failure: None,
        },
    )
}

pub(super) fn data_root(paths: &BridgePaths) -> Result<PathBuf, UpdateError> {
    let parent = paths
        .root
        .parent()
        .ok_or_else(|| std::io::Error::other("missing bridge parent"))?;
    let data = if parent.file_name().is_some_and(|name| name == "accounts") {
        parent.parent().and_then(Path::parent)
    } else {
        parent.parent()
    };
    data.map(Path::to_path_buf)
        .ok_or_else(|| std::io::Error::other("missing runtime root").into())
}

pub(super) fn enroll(paths: &BridgePaths) -> Result<Artifact, UpdateError> {
    let store = Store::new(&data_root(paths)?);
    crate::update::store::private_dir(&store.root)?;
    let _versions = crate::update::store::blocking_lock(&store.root.join("versions.lock"))?;
    let artifact = update::retain_running_binary(&store)?;
    enroll_activation(paths, &store, &artifact)?;
    // A locally invoked build is explicit authority for this service. It must
    // never become an automatically selected candidate for sibling accounts.
    Ok(artifact)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StartupRequest {
    from: String,
    candidate: Artifact,
}
fn startup_path(paths: &BridgePaths) -> PathBuf {
    paths.root.join("startup.json")
}

fn stop_path(paths: &BridgePaths) -> PathBuf {
    paths.root.join("stop.json")
}

/// Record the operator's intent before shutting down the child or OS service.
/// The selected hash scopes the request to this activation, and the next
/// supervisor consumes it before starting any work.
pub(super) fn request_stop(paths: &BridgePaths) -> Result<(), UpdateError> {
    if enabled(paths) {
        let state = read_activation(paths).map_err(journal_failure)?;
        atomic_json(&stop_path(paths), &state.current.sha256)?;
    }
    Ok(())
}

fn stop_requested(paths: &BridgePaths, state: &Activation) -> bool {
    read_json::<String>(&stop_path(paths)).is_ok_and(|hash| hash == state.current.sha256)
}

/// `blocker` is what the running runtime says holds a waiting update, like
/// "chat 13416 waiting on an answer for 4d 2h".
pub(super) fn status_detail(
    paths: &BridgePaths,
    running_version: Option<&str>,
    blocker: Option<&str>,
) -> Option<String> {
    if !enabled(paths) {
        return running_version.map(|version| format!("Runtime CLI: {version}"));
    }
    let state = match read_activation(paths) {
        Ok(state) => state,
        Err(_) => {
            return Some("Bridge update state is unavailable; run `inline bridge doctor`".into());
        }
    };
    let mut detail = match running_version {
        Some(version) => format!("Runtime CLI: {version}"),
        None => format!("Selected CLI: {}", state.current.version),
    };
    if let Some(supervisor) = &state.supervisor {
        detail.push_str(&format!("; supervisor CLI: {}", supervisor.version));
    }
    match state.phase.as_str() {
        "rolled_back" => detail.push_str(&format!(
            "; update rolled back ({}); {} rejected candidate(s)",
            state.failure.as_deref().unwrap_or("unknown failure"),
            state.rejected.len(),
        )),
        "waiting_for_idle" | "trial" | "maintenance_required" => {
            if let Some(candidate) = &state.candidate {
                let phase = match state.phase.as_str() {
                    "trial" => "in probation",
                    "maintenance_required" => "requires storage maintenance",
                    _ => "waiting for active work to finish",
                };
                detail.push_str(&format!("; update {} {phase}", candidate.version));
                if let Some(blocker) = blocker.filter(|_| state.phase == "waiting_for_idle") {
                    detail.push_str(&format!(": {blocker}"));
                }
            }
        }
        _ => {}
    }
    Some(super::safe_diagnostic(&detail))
}

pub(super) fn request_restart(
    paths: &BridgePaths,
    candidate: &Artifact,
) -> Result<(), UpdateError> {
    let state = read_activation(paths).map_err(journal_failure)?;
    if candidate.executable_sha256 == state.current.executable_sha256
        || update::newer(&state.current.version, &candidate.version)?
    {
        return Ok(());
    }
    if candidate.minimum_reader_schema_version > state.current.bridge_schema_version {
        return Err(UpdateError::Verification("storage_maintenance_required"));
    }
    atomic_json(
        &startup_path(paths),
        &StartupRequest {
            from: state.current.sha256,
            candidate: candidate.clone(),
        },
    )
}

pub(super) fn request_start(paths: &BridgePaths) -> Result<(), UpdateError> {
    if enabled(paths) {
        atomic_json(&paths.root.join("resume.json"), &())?;
    }
    Ok(())
}

async fn start_selected(
    state: &mut Activation,
    paths: &BridgePaths,
    store: &Store,
    secrets: &super::AccountBridgeSecrets,
    channel: &str,
    policy: TrialPolicy,
) -> Result<Child, UpdateError> {
    if let Ok(request) = read_json::<StartupRequest>(&startup_path(paths)) {
        if request.from == state.current.sha256
            && !state.rejected.contains(&request.candidate.sha256)
            && !update::newer(&state.current.version, &request.candidate.version)?
        {
            // Explicit restart has already stopped the old OS service. Trial
            // the invoking CLI even when automatic updates are disabled.
            let result = activate(
                state,
                request.candidate,
                None,
                paths,
                store,
                secrets,
                channel,
                policy,
                false,
            )
            .await;
            if stop_requested(paths, state) {
                // Preserve the startup request so a deliberate restart can
                // retry this exact candidate without quarantining it.
                return result;
            }
            let _ = fs::remove_file(startup_path(paths));
            if let Ok(child) = result {
                return Ok(child);
            }
        } else {
            let _ = fs::remove_file(startup_path(paths));
        }
    }
    if stop_requested(paths, state) {
        return Err(UpdateError::Busy);
    }
    launch(&state.current, paths, store)
}

fn launch(artifact: &Artifact, paths: &BridgePaths, store: &Store) -> Result<Child, UpdateError> {
    update::validate_cached(store, artifact)?;
    let mut command = Command::new(&artifact.executable);
    command
        .args(["bridge", "run", "--config"])
        .arg(&paths.config)
        .env(
            "INLINE_DATA_DIR",
            store
                .root
                .parent()
                .ok_or_else(|| std::io::Error::other("missing runtime data root"))?,
        )
        .env(
            super::setup::SUPERVISOR_PID_ENV,
            std::process::id().to_string(),
        )
        .stdin(Stdio::null())
        .kill_on_drop(true);
    // Agents run tools from the owner's own PATH, not only the one saved at setup.
    if let Some(path) = super::login_path::service_child_path() {
        command.env("PATH", path);
    }
    #[cfg(unix)]
    command.process_group(0);
    Ok(command.spawn()?)
}

#[derive(Clone, Copy)]
struct TrialPolicy {
    probation: Duration,
    deadline: Duration,
    poll: Duration,
    retry: Duration,
    stop: Duration,
}
const TRIAL: TrialPolicy = TrialPolicy {
    probation: Duration::from_secs(60),
    deadline: Duration::from_secs(120),
    poll: Duration::from_secs(2),
    retry: Duration::from_secs(2),
    stop: Duration::from_secs(30),
};

async fn stop(
    child: &mut Child,
    paths: &BridgePaths,
    secrets: &super::AccountBridgeSecrets,
) -> Result<(), UpdateError> {
    stop_with_timeout(child, paths, secrets, TRIAL.stop).await
}

async fn stop_with_timeout(
    child: &mut Child,
    paths: &BridgePaths,
    secrets: &super::AccountBridgeSecrets,
    timeout: Duration,
) -> Result<(), UpdateError> {
    if child.try_wait()?.is_some() {
        return Ok(());
    }
    let told = service::control_request(paths, secrets, ControlCommand::Shutdown).await;
    // One that waits to start again has no control socket yet, and only this
    // process hears the service manager's stop.
    #[cfg(unix)]
    if let Some(pid) = child.id()
        && !told.is_ok_and(|told| told.status == "stopping" && told.process_id == pid)
    {
        unsafe { libc::kill(pid as i32, libc::SIGTERM) };
    }
    #[cfg(not(unix))]
    drop(told);
    if tokio::time::timeout(timeout, child.wait()).await.is_err() {
        // Callers use this only after an authenticated drain or explicit service stop.
        child.start_kill()?;
        child.wait().await?;
    }
    Ok(())
}

fn quarantine(state: &mut Activation, hash: &str) {
    if !state.rejected.iter().any(|old| old == hash) {
        state.rejected.push(hash.into());
    }
    if state.rejected.len() > 32 {
        state.rejected.remove(0);
    }
}

fn reject(state: &mut Activation, candidate: &Artifact, reason: &str) {
    quarantine(state, &candidate.sha256);
    state.candidate = None;
    state.phase = "rolled_back".into();
    state.failure = Some(reason.into());
}

async fn local_trial(
    child: &mut Child,
    candidate: &Artifact,
    paths: &BridgePaths,
    secrets: &super::AccountBridgeSecrets,
    policy: TrialPolicy,
) -> Result<(), UpdateError> {
    let deadline = tokio::time::Instant::now() + policy.deadline;
    let mut ready_since = None;
    loop {
        if stop_path(paths).exists() {
            return Err(UpdateError::Busy);
        }
        if let Some(status) = child.try_wait()? {
            let setup = super::FailureLedger::service(paths)
                .load()
                .is_some_and(|entry| entry.needs_setup);
            if status.success() && setup {
                return Ok(());
            }
            return Err(UpdateError::Verification("candidate_exit"));
        }
        let responsive = service::control_request(paths, secrets, ControlCommand::Status)
            .await
            .is_ok_and(|response| {
                Some(response.process_id) == child.id() && response.cli_version == candidate.version
            });
        if responsive {
            let start = *ready_since.get_or_insert_with(tokio::time::Instant::now);
            if start.elapsed() >= policy.probation {
                return Ok(());
            }
        } else {
            ready_since = None;
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(UpdateError::Verification("local_startup"));
        }
        tokio::time::sleep(policy.poll).await;
    }
}

// Keep the activation boundary's process, storage and control dependencies explicit.
#[allow(clippy::too_many_arguments)]
async fn activate(
    state: &mut Activation,
    candidate: Artifact,
    old: Option<&mut Child>,
    paths: &BridgePaths,
    store: &Store,
    secrets: &super::AccountBridgeSecrets,
    channel: &str,
    policy: TrialPolicy,
    rollback: bool,
) -> Result<Child, UpdateError> {
    if stop_requested(paths, state) {
        return Err(UpdateError::Busy);
    }
    update::validate_cached(store, &candidate)?;
    if candidate.minimum_reader_schema_version > state.current.bridge_schema_version {
        return Err(UpdateError::Verification("storage_maintenance_required"));
    }
    state.phase = "trial".into();
    state.candidate = Some(candidate.clone());
    atomic_json(&journal(paths), state)?;
    if let Some(old) = old {
        stop_with_timeout(old, paths, secrets, policy.stop).await?;
    }
    let mut failure = "candidate_launch";
    for _ in 0..3 {
        if stop_requested(paths, state) {
            pending(state, Some(&candidate), "waiting_for_idle", paths)?;
            return Err(UpdateError::Busy);
        }
        match launch(&candidate, paths, store) {
            Ok(mut child) => {
                let trial = local_trial(&mut child, &candidate, paths, secrets, policy).await;
                if stop_requested(paths, state) {
                    let _ = stop_with_timeout(&mut child, paths, secrets, policy.stop).await;
                    // Interrupted by the operator, not a failed health check.
                    pending(state, Some(&candidate), "waiting_for_idle", paths)?;
                    return Err(UpdateError::Busy);
                }
                match trial {
                    Ok(()) => {
                        let from = state.current.version.clone();
                        let mut committed = state.clone();
                        committed.previous = if rollback {
                            None
                        } else {
                            Some(state.current.clone())
                        };
                        if rollback {
                            quarantine(&mut committed, &state.current.sha256);
                        }
                        committed.current = candidate.clone();
                        committed.candidate = None;
                        committed.phase = "committed".into();
                        committed.failure = None;
                        committed.last_activation = Some(unix_now());
                        if atomic_json(&journal(paths), &committed).is_err() {
                            failure = "activation_journal";
                            let _ =
                                stop_with_timeout(&mut child, paths, secrets, policy.stop).await;
                            break;
                        }
                        *state = committed;
                        crate::telemetry::report_update(
                            "activated",
                            channel,
                            &from,
                            &state.current.version,
                            "committed",
                        );
                        return Ok(child);
                    }
                    Err(error) => {
                        failure = error.stage();
                        let _ = stop_with_timeout(&mut child, paths, secrets, policy.stop).await;
                    }
                }
            }
            Err(_) => break,
        }
        tokio::time::sleep(policy.retry).await;
    }
    if stop_requested(paths, state) {
        pending(state, Some(&candidate), "waiting_for_idle", paths)?;
        return Err(UpdateError::Busy);
    }
    reject(state, &candidate, failure);
    // Recovery still runs if the disk became full/read-only during probation.
    // The persisted trial already identifies the old selection for a reboot.
    let _ = atomic_json(&journal(paths), state);
    crate::telemetry::report_update(
        "rolled_back",
        channel,
        &candidate.version,
        &state.current.version,
        failure,
    );
    launch(&state.current, paths, store)
}

fn recover_interrupted(state: &mut Activation, paths: &BridgePaths, channel: &str) {
    if state.phase == "trial"
        && let Some(candidate) = state.candidate.clone()
    {
        if stop_requested(paths, state) {
            // The old selection is still authoritative. Retry a deliberately
            // interrupted candidate normally on the next startup/idle handoff.
            state.phase = "waiting_for_idle".into();
            let _ = atomic_json(&journal(paths), state);
        } else {
            reject(state, &candidate, "interrupted_trial");
            // The persisted trial already selects the previous runtime. A
            // full disk must not prevent that runtime from starting on reboot.
            let _ = atomic_json(&journal(paths), state);
            crate::telemetry::report_update(
                "rolled_back",
                channel,
                &candidate.version,
                &state.current.version,
                "interrupted_trial",
            );
        }
    }
    let _ = fs::remove_file(stop_path(paths));
}

fn pending(
    state: &mut Activation,
    candidate: Option<&Artifact>,
    phase: &str,
    paths: &BridgePaths,
) -> Result<(), UpdateError> {
    if state.candidate.as_ref() != candidate || state.phase != phase {
        let mut next = state.clone();
        next.candidate = candidate.cloned();
        next.phase = phase.into();
        atomic_json(&journal(paths), &next)?;
        *state = next;
    }
    Ok(())
}

#[derive(Deserialize, Serialize)]
struct RollbackRequest {
    from: String,
    to: String,
}
fn rollback_path(paths: &BridgePaths) -> PathBuf {
    paths.root.join("rollback.json")
}

pub(super) fn request_rollback(paths: &BridgePaths, store: &Store) -> Result<String, UpdateError> {
    let state = read_activation(paths).map_err(journal_failure)?;
    let previous = state
        .previous
        .as_ref()
        .ok_or(UpdateError::Verification("no_previous_runtime"))?;
    update::validate_cached(store, previous)?;
    if state.current.minimum_reader_schema_version > previous.bridge_schema_version
        || state.rejected.contains(&previous.sha256)
    {
        return Err(UpdateError::Verification("rollback_compatibility"));
    }
    atomic_json(
        &rollback_path(paths),
        &RollbackRequest {
            from: state.current.sha256,
            to: previous.sha256.clone(),
        },
    )?;
    Ok(previous.version.clone())
}

/// An explicit `inline update` asks the bridge to adopt the staged runtime at
/// its next idle moment rather than after the automatic six-hour spacing.
#[derive(Deserialize, Serialize)]
struct ActivationRequest {
    /// The runtime the request was made against.
    from: String,
    /// The staged runtime to adopt.
    candidate: String,
}

fn activation_request_path(root: &Path) -> PathBuf {
    root.join("activate-now.json")
}

/// Records the request for one bridge root; `false` when that bridge already
/// runs this release or newer, or rejected it in an earlier trial.
pub(crate) fn request_activation(root: &Path, staged: &Artifact) -> Result<bool, UpdateError> {
    let state: Activation = read_json(&root.join("activation.json"))?;
    if state.schema_version != 1
        || state.rejected.contains(&staged.sha256)
        || !update::newer(&staged.version, &state.current.version)?
    {
        return Ok(false);
    }
    atomic_json(
        &activation_request_path(root),
        &ActivationRequest {
            from: state.current.sha256,
            candidate: staged.sha256.clone(),
        },
    )?;
    Ok(true)
}

/// Whether the owner asked for this staged runtime now. A request made
/// against another runtime or candidate is stale and is removed.
fn activation_requested(
    state: &Activation,
    paths: &BridgePaths,
    staged: Option<&Artifact>,
) -> bool {
    let path = activation_request_path(&paths.root);
    let Ok(request) = read_json::<ActivationRequest>(&path) else {
        return false;
    };
    let current = request.from == state.current.sha256
        && staged.is_some_and(|staged| staged.sha256 == request.candidate);
    if !current {
        let _ = fs::remove_file(path);
    }
    current
}

fn rollback_candidate(state: &Activation, paths: &BridgePaths) -> Option<Artifact> {
    let request: RollbackRequest = read_json(&rollback_path(paths)).ok()?;
    state
        .previous
        .as_ref()
        .filter(|old| {
            request.from == state.current.sha256
                && request.to == old.sha256
                && !state.rejected.contains(&old.sha256)
                && state.current.minimum_reader_schema_version <= old.bridge_schema_version
        })
        .cloned()
}

fn read_policy(store: &Store) -> crate::update::store::State {
    match store.read() {
        Ok(state) => state,
        Err(_) => {
            crate::telemetry::report_update(
                "repair_required",
                "unknown",
                env!("CARGO_PKG_VERSION"),
                "unknown",
                "update_state",
            );
            crate::update::store::State {
                auto_update: false,
                ..Default::default()
            }
        }
    }
}

fn spawn_update_worker(current: &Artifact, fallback: &Artifact, store: &Store) -> Option<Child> {
    for engine in [current, fallback] {
        if update::validate_cached(store, engine).is_err() {
            continue;
        }
        let mut command = Command::new(&engine.executable);
        command
            .args(["update", "--background", "--json"])
            .env("INLINE_DATA_DIR", store.root.parent()?)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        if let Ok(child) = command.spawn() {
            return Some(child);
        }
    }
    None
}

fn recover_failed_launch(
    state: &mut Activation,
    paths: &BridgePaths,
    store: &Store,
    fallback: &Artifact,
    channel: &str,
) -> Option<Child> {
    for candidate in state
        .previous
        .clone()
        .into_iter()
        .chain(std::iter::once(fallback.clone()))
    {
        if candidate.sha256 == state.current.sha256
            || state.current.minimum_reader_schema_version > candidate.bridge_schema_version
        {
            continue;
        }
        if let Ok(child) = launch(&candidate, paths, store) {
            let failed = state.current.clone();
            let restored = candidate.clone();
            state.current = restored;
            state.previous = None;
            reject(state, &failed, "runtime_launch");
            let _ = atomic_json(&journal(paths), state);
            crate::telemetry::report_update(
                "rolled_back",
                channel,
                &failed.version,
                &state.current.version,
                "runtime_launch",
            );
            return Some(child);
        }
    }
    crate::telemetry::report_update(
        "repair_required",
        channel,
        &state.current.version,
        &state.current.version,
        "runtime_launch",
    );
    None
}

pub(super) async fn run(
    config_path: PathBuf,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let paths = BridgePaths::for_config_path(&fs::canonicalize(config_path)?)?;
    super::ensure_private_dir(&paths.root)?;
    let _lock = crate::update::store::lock(&paths.root.join("supervisor.lock"))?;
    let (account, secrets) = super::load_account_files(&paths)?;
    // Installs from before this supervisor existed cannot update themselves;
    // retire the ones that can only crash-loop beside this account.
    #[cfg(target_os = "macos")]
    {
        let retire_paths = paths.clone();
        let own_label = account.service_label.clone();
        let _ = tokio::task::spawn_blocking(move || {
            super::service::stale_jobs::retire(&retire_paths, &own_label)
        })
        .await;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = &account;
    let store = Store::new(&data_root(&paths)?);
    let mut config = Config::load();
    config.data_dir = data_root(&paths)?;
    config.state_path = config.data_dir.join("state.json");
    let mut state = read_activation(&paths).map_err(|error| {
        crate::telemetry::report_update(
            "repair_required",
            read_policy(&store).channel.as_str(),
            env!("CARGO_PKG_VERSION"),
            env!("CARGO_PKG_VERSION"),
            "activation_journal",
        );
        journal_failure(error)
    })?;
    recover_interrupted(&mut state, &paths, read_policy(&store).channel.as_str());
    let fallback_engine = {
        let _versions = crate::update::store::blocking_lock(&store.root.join("versions.lock"))?;
        let engine = update::retain_running_binary(&store)?;
        if state.supervisor.as_ref() != Some(&engine) {
            state.supervisor = Some(engine.clone());
            atomic_json(&journal(&paths), &state)?;
        }
        engine
    };
    let mut child = start_selected(
        &mut state,
        &paths,
        &store,
        &secrets,
        read_policy(&store).channel.as_str(),
        TRIAL,
    )
    .await
    .ok();
    let mut terminate = Box::pin(super::wait_for_termination());
    let mut poll = tokio::time::interval(Duration::from_secs(3));
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut next_check = tokio::time::Instant::now() + Duration::from_secs(5 * 60);
    let mut worker: Option<Child> = None;
    let mut crash_times = std::collections::VecDeque::new();
    let mut next_start = tokio::time::Instant::now();
    let mut parked = false;
    loop {
        tokio::select! {
            _ = &mut terminate => {
                if let Some(child) = &mut child { let _ = stop(child, &paths, &secrets).await; }
                if let Some(worker) = &mut worker { let _ = worker.start_kill(); let _ = worker.wait().await; }
                return Ok(());
            }
            _ = poll.tick() => {}
        }
        if stop_requested(&paths, &state) {
            if let Some(child) = &mut child {
                let _ = stop(child, &paths, &secrets).await;
            }
            if let Some(worker) = &mut worker {
                let _ = worker.start_kill();
                let _ = worker.wait().await;
            }
            return Ok(());
        }
        let now = tokio::time::Instant::now();
        if worker
            .as_mut()
            .is_some_and(|child| child.try_wait().ok().flatten().is_some())
        {
            worker = None;
            if let Some(retry) = read_policy(&store).retry_at {
                next_check = now
                    + Duration::from_secs(retry.saturating_sub(unix_now() as i64).max(0) as u64);
            }
            if parked {
                parked = false;
            }
        }
        if now >= next_check {
            next_check = now + Duration::from_secs(60 * 60 + rand::random::<u64>() % 600);
            if worker.is_none() && update::automatic_allowed() && read_policy(&store).auto_update {
                worker = spawn_update_worker(&state.current, &fallback_engine, &store);
                if worker.is_none() {
                    crate::telemetry::report_update(
                        "repair_required",
                        read_policy(&store).channel.as_str(),
                        &state.current.version,
                        &state.current.version,
                        "update_worker",
                    );
                }
            }
        }
        if let Some(status) = child.as_mut().map(Child::try_wait).transpose()?.flatten() {
            child = None;
            if status.success() {
                parked = true;
            } else if status.code() == Some(super::SERVICE_RETRY_EXIT) {
                // A failure a restart heals, not a bad build: restart without
                // counting it; the worker's own ledger paces the retries.
                next_start = now + Duration::from_secs(10);
            } else {
                crash_times.push_back(now);
                while crash_times
                    .front()
                    .is_some_and(|at| now.duration_since(*at) > Duration::from_secs(600))
                {
                    crash_times.pop_front();
                }
                if crash_times.len() >= 3 {
                    if let Some(previous) = state.previous.take() {
                        let failed = state.current.clone();
                        reject(&mut state, &failed, "crash_loop");
                        state.current = previous;
                        let _ = atomic_json(&journal(&paths), &state);
                        crate::telemetry::report_update(
                            "rolled_back",
                            read_policy(&store).channel.as_str(),
                            &failed.version,
                            &state.current.version,
                            "crash_loop",
                        );
                    } else {
                        crate::telemetry::report_update(
                            "repair_required",
                            read_policy(&store).channel.as_str(),
                            &state.current.version,
                            &state.current.version,
                            "crash_loop",
                        );
                    }
                    crash_times.clear();
                }
                next_start = now + Duration::from_secs(10);
            }
        }
        if paths.root.join("resume.json").is_file()
            && fs::remove_file(paths.root.join("resume.json")).is_ok()
        {
            parked = false;
            next_start = now;
        }
        let policy = read_policy(&store);
        let rollback = rollback_candidate(&state, &paths);
        let manual = rollback.is_some();
        // An explicit update skips the automatic spacing and policy, never
        // the idle wait or the trial; `manual` still means rollback.
        let requested = !manual && activation_requested(&state, &paths, policy.staged.as_ref());
        if manual || requested || (update::automatic_allowed() && policy.auto_update) {
            if let Some(candidate) = rollback.or_else(|| {
                policy.staged.clone().filter(|candidate| {
                    !state.rejected.contains(&candidate.sha256)
                        && update::newer(&candidate.version, &state.current.version)
                            .unwrap_or(false)
                })
            }) {
                let throttled = state
                    .last_activation
                    .is_some_and(|at| unix_now().saturating_sub(at) < 6 * 60 * 60);
                if candidate.minimum_reader_schema_version > state.current.bridge_schema_version {
                    let _ = pending(&mut state, Some(&candidate), "maintenance_required", &paths);
                } else if (manual || requested || !throttled)
                    && pending(&mut state, Some(&candidate), "waiting_for_idle", &paths).is_ok()
                {
                    if let Some(current) = &mut child {
                        let ready = service::control_request(
                            &paths,
                            &secrets,
                            ControlCommand::PrepareUpdate,
                        )
                        .await
                        .is_ok_and(|response| {
                            response.status == "update_ready"
                                && Some(response.process_id) == current.id()
                        });
                        // A preference change always wins before stopping a working process.
                        if ready && {
                            let latest = read_policy(&store);
                            manual
                                || requested
                                || (latest.revision == policy.revision && latest.auto_update)
                        } {
                            let activated = activate(
                                &mut state,
                                candidate,
                                Some(current),
                                &paths,
                                &store,
                                &secrets,
                                policy.channel.as_str(),
                                TRIAL,
                                manual,
                            )
                            .await;
                            if manual {
                                let _ = fs::remove_file(rollback_path(&paths));
                            }
                            // A deliberate stop keeps the candidate retryable,
                            // and the owner's explicit request with it.
                            if requested && !stop_requested(&paths, &state) {
                                let _ = fs::remove_file(activation_request_path(&paths.root));
                            }
                            match activated {
                                Ok(updated) => child = Some(updated),
                                Err(_) if stop_requested(&paths, &state) => continue,
                                Err(_) => {
                                    // A failed preflight or journal write must not
                                    // drop the still-working process handle.
                                    let _ = service::control_request(
                                        &paths,
                                        &secrets,
                                        ControlCommand::CancelUpdate,
                                    )
                                    .await;
                                    if child
                                        .as_mut()
                                        .is_some_and(|c| c.try_wait().ok().flatten().is_some())
                                    {
                                        child = None;
                                    }
                                    crate::telemetry::report_update(
                                        "repair_required",
                                        policy.channel.as_str(),
                                        &state.current.version,
                                        &state.current.version,
                                        "activation",
                                    );
                                }
                            }
                            parked = false;
                            crash_times.clear();
                        } else if ready {
                            let _ = service::control_request(
                                &paths,
                                &secrets,
                                ControlCommand::CancelUpdate,
                            )
                            .await;
                        }
                    } else if !parked {
                        child = activate(
                            &mut state,
                            candidate,
                            None,
                            &paths,
                            &store,
                            &secrets,
                            policy.channel.as_str(),
                            TRIAL,
                            manual,
                        )
                        .await
                        .ok();
                        if manual {
                            let _ = fs::remove_file(rollback_path(&paths));
                        }
                        if requested {
                            let _ = fs::remove_file(activation_request_path(&paths.root));
                        }
                    }
                }
            } else {
                if state.candidate.is_some() {
                    let _ =
                        service::control_request(&paths, &secrets, ControlCommand::CancelUpdate)
                            .await;
                    let _ = pending(&mut state, None, "committed", &paths);
                }
            }
        } else {
            if state.candidate.is_some() {
                let _ =
                    service::control_request(&paths, &secrets, ControlCommand::CancelUpdate).await;
                let _ = pending(&mut state, None, "committed", &paths);
            }
        }
        if child.is_none() && !parked && now >= next_start && !stop_requested(&paths, &state) {
            child = launch(&state.current, &paths, &store).ok().or_else(|| {
                recover_failed_launch(
                    &mut state,
                    &paths,
                    &store,
                    &fallback_engine,
                    policy.channel.as_str(),
                )
            });
            next_start = now + Duration::from_secs(30);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    const QUICK: TrialPolicy = TrialPolicy {
        probation: Duration::from_millis(75),
        deadline: Duration::from_secs(3),
        poll: Duration::from_millis(10),
        retry: Duration::from_millis(10),
        stop: Duration::from_secs(1),
    };

    struct Fixture {
        _root: tempfile::TempDir,
        store: Store,
        paths: BridgePaths,
        secrets: super::super::AccountBridgeSecrets,
    }
    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let data = fs::canonicalize(root.path()).unwrap();
            let paths = BridgePaths::from_root(data.join("bridge/accounts/1"), data.join("unused"));
            super::super::ensure_private_dir(&paths.root).unwrap();
            fs::write(&paths.config, b"{}\n").unwrap();
            fs::write(&paths.secrets, b"authentication must survive\n").unwrap();
            let secrets = super::super::AccountBridgeSecrets {
                version: 1,
                owner_user_id: 1,
                control_token: "isolated-fixture".into(),
                owner_auth: None,
                owner_token: String::new(),
                providers: vec![],
            };
            Self {
                store: Store::new(&data),
                _root: root,
                paths,
                secrets,
            }
        }
        fn artifact(&self, behavior: &str) -> Artifact {
            use std::os::unix::fs::PermissionsExt;
            let quote = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
            let mut script = format!(
                "#!/bin/sh\nexport INLINE_SUPERVISOR_FIXTURE={}\nexport INLINE_SUPERVISOR_FIXTURE_CONFIG={}\nexec {} --exact bridge::update_supervisor::tests::workload_fixture --ignored --nocapture\n",
                quote(behavior),
                quote(self.paths.config.to_str().unwrap()),
                quote(std::env::current_exe().unwrap().to_str().unwrap())
            );
            if behavior == "cannot_exec" {
                script = script.replacen("#!/bin/sh", "#!/nonexistent/inline-interpreter", 1);
            }
            let temp = self.paths.root.join("fixture");
            fs::write(&temp, script).unwrap();
            let hash = update::file_hash(&temp).unwrap();
            let dir = self.store.root.join("versions").join(&hash);
            crate::update::store::private_dir(&dir).unwrap();
            let executable = dir.join("inline");
            fs::copy(&temp, &executable).unwrap();
            fs::set_permissions(&executable, fs::Permissions::from_mode(0o755)).unwrap();
            Artifact {
                version: env!("CARGO_PKG_VERSION").into(),
                target: "fixture".into(),
                sha256: hash.clone(),
                executable_sha256: hash,
                executable,
                bridge_schema_version: 30,
                minimum_reader_schema_version: 30,
            }
        }
        fn state(&self, current: Artifact) -> Activation {
            Activation {
                schema_version: 1,
                supervisor: Some(current.clone()),
                current,
                previous: None,
                candidate: None,
                phase: "committed".into(),
                last_activation: None,
                rejected: vec![],
                failure: None,
            }
        }
        fn assert_account_unchanged(&self) {
            assert_eq!(
                fs::read(&self.paths.secrets).unwrap(),
                b"authentication must survive\n"
            );
            assert_eq!(fs::read(&self.paths.config).unwrap(), b"{}\n");
        }
    }

    // A real isolated child process. This is compiled only into the test
    // executable; production has no fixture mode or verification bypass.
    #[test]
    fn refresh_uses_only_committed_verified_runtime_and_preserves_recovery_history() {
        let f = Fixture::new();
        let parent = f.artifact("old");
        let selected = f.artifact("healthy");
        let mut state = f.state(selected.clone());
        state.supervisor = Some(parent.clone());
        state.previous = Some(parent.clone());
        atomic_json(&journal(&f.paths), &state).unwrap();
        let before = fs::read(journal(&f.paths)).unwrap();
        assert_eq!(
            refresh_selection(&f.paths, &f.store).unwrap(),
            (selected.clone(), parent)
        );
        assert_eq!(fs::read(journal(&f.paths)).unwrap(), before);
        f.assert_account_unchanged();
        fs::write(&selected.executable, b"corrupt runtime").unwrap();
        assert!(refresh_selection(&f.paths, &f.store).is_err());
        assert_eq!(fs::read(journal(&f.paths)).unwrap(), before);
    }

    #[test]
    fn refresh_refuses_pending_activation_rollback_restart_or_new_stage() {
        let f = Fixture::new();
        let selected = f.artifact("healthy");
        for phase in ["trial", "waiting_for_idle", "maintenance_required"] {
            let mut state = f.state(selected.clone());
            state.phase = phase.into();
            atomic_json(&journal(&f.paths), &state).unwrap();
            assert!(matches!(
                refresh_selection(&f.paths, &f.store),
                Err(UpdateError::Busy)
            ));
        }
        atomic_json(&journal(&f.paths), &f.state(selected.clone())).unwrap();
        for request in [startup_path(&f.paths), rollback_path(&f.paths)] {
            fs::write(&request, b"{}").unwrap();
            assert!(matches!(
                refresh_selection(&f.paths, &f.store),
                Err(UpdateError::Busy)
            ));
            fs::remove_file(request).unwrap();
        }
        let mut next = selected;
        next.version = "999.0.0".into();
        f.store
            .edit(|s| {
                s.staged = Some(next);
                Ok(())
            })
            .unwrap();
        assert!(matches!(
            refresh_selection(&f.paths, &f.store),
            Err(UpdateError::Busy)
        ));
        f.assert_account_unchanged();
    }

    #[test]
    #[ignore = "subprocess fixture invoked by updater qualification tests"]
    fn workload_fixture() {
        let Ok(behavior) = std::env::var("INLINE_SUPERVISOR_FIXTURE") else {
            return;
        };
        let paths = BridgePaths::for_config_path(Path::new(
            &std::env::var("INLINE_SUPERVISOR_FIXTURE_CONFIG").unwrap(),
        ))
        .unwrap();
        let trace = paths.root.join("trace");
        let append = |line: &str| {
            use std::io::Write;
            let mut f = fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&trace)
                .unwrap();
            writeln!(f, "{line}").unwrap();
        };
        append(&format!("start {behavior}"));
        if behavior == "worker_ok" {
            return;
        }
        if behavior == "crash" {
            std::process::exit(7);
        }
        // Each fixture is already a separate test process. A current-thread
        // reactor avoids multiplying a hosted runner's CPU count into hundreds
        // of idle threads when recovery cases run concurrently.
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            if behavior == "hang" { std::future::pending::<()>().await; }
            if behavior == "no_socket" {
                use tokio::signal::unix::{SignalKind, signal};
                let mut terminate = signal(SignalKind::terminate()).unwrap();
                append("waits");
                terminate.recv().await;
                append("stop no_socket");
                return;
            }
            let _ = fs::remove_file(&paths.control_socket);
            let listener = tokio::net::UnixListener::bind(&paths.control_socket).unwrap();
            if behavior == "journal_failure" {
                fs::remove_file(journal(&paths)).unwrap(); fs::create_dir(journal(&paths)).unwrap();
            }
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let (read, mut write) = stream.into_split(); let mut read = BufReader::new(read); let mut request = String::new();
                read.read_line(&mut request).await.unwrap();
                let request: serde_json::Value = serde_json::from_str(&request).unwrap();
                let command = request["command"].as_str().unwrap();
                let status = if request["token"] != "isolated-fixture" { "unauthorized" } else if command == "shutdown" { "stopping" } else { "running" };
                let response = serde_json::json!({"version":1,"status":status,"processId":std::process::id(),"inlineConnected":false,"providerReady":false,"detail":null,"cliVersion":env!("CARGO_PKG_VERSION")});
                let mut bytes = serde_json::to_vec(&response).unwrap(); bytes.push(b'\n'); write.write_all(&bytes).await.unwrap();
                // On macOS the client can close after reading the complete
                // response, before this fixture shuts down its write half.
                write.shutdown().await.unwrap_or_else(|error| assert_eq!(error.kind(), std::io::ErrorKind::NotConnected));
                if status == "stopping" { append(&format!("stop {behavior}")); let _ = fs::remove_file(&paths.control_socket); break; }
            }
        });
    }

    async fn ready(child: &mut Child, fixture: &Fixture, artifact: &Artifact) {
        local_trial(child, artifact, &fixture.paths, &fixture.secrets, QUICK)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn update_handoff_stops_old_before_starting_candidate_and_commits_only_after_trial() {
        let f = Fixture::new();
        let old = f.artifact("old");
        let candidate = f.artifact("healthy");
        let mut state = f.state(old.clone());
        let mut child = launch(&old, &f.paths, &f.store).unwrap();
        ready(&mut child, &f, &old).await;
        let mut updated = activate(
            &mut state,
            candidate.clone(),
            Some(&mut child),
            &f.paths,
            &f.store,
            &f.secrets,
            "alpha",
            QUICK,
            false,
        )
        .await
        .unwrap();
        assert_eq!(state.current, candidate);
        assert_eq!(state.previous, Some(old));
        assert!(state.candidate.is_none());
        assert_eq!(state.phase, "committed");
        assert_eq!(
            fs::read_to_string(f.paths.root.join("trace"))
                .unwrap()
                .lines()
                .take(3)
                .collect::<Vec<_>>(),
            ["start old", "stop old", "start healthy"]
        );
        let saved: Activation = read_json(&journal(&f.paths)).unwrap();
        assert_eq!(saved.current, state.current);
        f.assert_account_unchanged();
        stop_with_timeout(&mut updated, &f.paths, &f.secrets, QUICK.stop)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn deliberate_stop_during_probation_keeps_candidate_retryable_on_restart() {
        let f = Fixture::new();
        let old = f.artifact("old");
        let candidate = f.artifact("healthy");
        let mut state = f.state(old.clone());
        atomic_json(&journal(&f.paths), &state).unwrap();
        request_restart(&f.paths, &candidate).unwrap();
        let stop_during_trial = async {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
            loop {
                // Stop once the candidate answers on its control socket, which
                // is probation. The fixture traces "start" before it binds the
                // socket; a stop in that gap finds nothing to send shutdown to,
                // so the supervisor kills the candidate and "stop" is never
                // traced.
                if fs::read_to_string(f.paths.root.join("trace"))
                    .is_ok_and(|trace| trace.contains("start healthy"))
                    && service::control_request(&f.paths, &f.secrets, ControlCommand::Status)
                        .await
                        .is_ok()
                {
                    request_stop(&f.paths).unwrap();
                    break;
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "candidate never started"
                );
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        let (result, ()) = tokio::join!(
            start_selected(
                &mut state,
                &f.paths,
                &f.store,
                &f.secrets,
                "alpha",
                TrialPolicy {
                    probation: Duration::from_secs(1),
                    ..QUICK
                }
            ),
            stop_during_trial,
        );
        assert!(matches!(result, Err(UpdateError::Busy)));
        assert_eq!(state.current, old);
        assert_eq!(state.phase, "waiting_for_idle");
        assert!(state.rejected.is_empty());
        assert!(state.failure.is_none());
        assert!(startup_path(&f.paths).is_file());
        assert_eq!(
            fs::read_to_string(f.paths.root.join("trace"))
                .unwrap()
                .lines()
                .collect::<Vec<_>>(),
            ["start healthy", "stop healthy"],
            "a deliberate stop must not launch a fallback or retry behind the operator",
        );

        let mut restarted = read_activation(&f.paths).unwrap();
        recover_interrupted(&mut restarted, &f.paths, "alpha");
        assert!(!stop_path(&f.paths).exists());
        let mut child = start_selected(
            &mut restarted,
            &f.paths,
            &f.store,
            &f.secrets,
            "alpha",
            QUICK,
        )
        .await
        .unwrap();
        assert_eq!(restarted.current, candidate);
        assert_eq!(restarted.phase, "committed");
        assert!(restarted.rejected.is_empty());
        f.assert_account_unchanged();
        stop_with_timeout(&mut child, &f.paths, &f.secrets, QUICK.stop)
            .await
            .unwrap();
    }

    /// With `KillMode=mixed` systemd tells only the supervisor to stop.
    #[tokio::test]
    async fn a_worker_without_a_control_socket_yet_hears_the_stop() {
        let f = Fixture::new();
        let mut child = launch(&f.artifact("no_socket"), &f.paths, &f.store).unwrap();
        let trace = || fs::read_to_string(f.paths.root.join("trace")).unwrap_or_default();
        while !trace().ends_with("waits\n") {
            tokio::time::sleep(QUICK.poll).await;
        }
        stop_with_timeout(&mut child, &f.paths, &f.secrets, TRIAL.stop)
            .await
            .unwrap();
        assert!(trace().ends_with("stop no_socket\n"), "{}", trace());
    }

    #[test]
    fn intentional_stop_survives_parent_exit_during_trial_without_quarantine() {
        let f = Fixture::new();
        let old = f.artifact("old");
        let candidate = f.artifact("healthy");
        let mut state = f.state(old.clone());
        pending(&mut state, Some(&candidate), "trial", &f.paths).unwrap();
        request_stop(&f.paths).unwrap();
        let mut restarted = read_activation(&f.paths).unwrap();
        recover_interrupted(&mut restarted, &f.paths, "alpha");
        assert_eq!(restarted.current, old);
        assert_eq!(restarted.candidate, Some(candidate));
        assert_eq!(restarted.phase, "waiting_for_idle");
        assert!(restarted.rejected.is_empty());
        assert!(restarted.failure.is_none());
        assert!(!stop_path(&f.paths).exists());
        f.assert_account_unchanged();
    }

    #[test]
    fn status_distinguishes_running_runtime_parent_pending_and_rollback() {
        let f = Fixture::new();
        let old = f.artifact("old");
        let mut candidate = f.artifact("healthy");
        candidate.version = "9.0.0".into();
        let mut state = f.state(old);
        pending(&mut state, Some(&candidate), "waiting_for_idle", &f.paths).unwrap();
        let detail = status_detail(&f.paths, Some("8.0.0"), None).unwrap();
        assert!(detail.contains("Runtime CLI: 8.0.0"));
        assert!(detail.contains("supervisor CLI:"));
        assert!(detail.ends_with("update 9.0.0 waiting for active work to finish"));
        // The runtime names the thread holding the update.
        let detail = status_detail(
            &f.paths,
            Some("8.0.0"),
            Some("chat 13416 waiting on an answer for 4d 2h"),
        )
        .unwrap();
        assert!(detail.ends_with(
            "update 9.0.0 waiting for active work to finish: chat 13416 waiting on an answer for 4d 2h"
        ));
        reject(&mut state, &candidate, "candidate_exit");
        atomic_json(&journal(&f.paths), &state).unwrap();
        let detail =
            status_detail(&f.paths, None, Some("chat 13416 running a turn for 1m")).unwrap();
        assert!(
            !detail.contains("chat 13416"),
            "only a waiting update names it"
        );
        assert!(detail.contains("Selected CLI:"));
        assert!(detail.contains("update rolled back (candidate_exit)"));
        assert!(detail.contains("1 rejected candidate(s)"));
    }

    #[tokio::test]
    async fn update_trial_crashes_and_hangs_restore_working_runtime_without_restoring_old_data() {
        for mode in ["crash", "hang", "cannot_exec"] {
            let f = Fixture::new();
            let old = f.artifact("old");
            let candidate = f.artifact(mode);
            let mut state = f.state(old.clone());
            let mut child = launch(&old, &f.paths, &f.store).unwrap();
            ready(&mut child, &f, &old).await;
            // Represents receipts committed since the previous runtime was selected.
            fs::write(f.paths.root.join("live-receipts"), b"new acknowledged work").unwrap();
            let mut restored = activate(
                &mut state,
                candidate.clone(),
                Some(&mut child),
                &f.paths,
                &f.store,
                &f.secrets,
                "alpha",
                QUICK,
                false,
            )
            .await
            .unwrap();
            ready(&mut restored, &f, &old).await;
            assert_eq!(state.current, old);
            assert_eq!(state.phase, "rolled_back");
            assert!(state.rejected.contains(&candidate.sha256));
            assert_eq!(
                fs::read(f.paths.root.join("live-receipts")).unwrap(),
                b"new acknowledged work"
            );
            f.assert_account_unchanged();
            stop_with_timeout(&mut restored, &f.paths, &f.secrets, QUICK.stop)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn update_journal_failure_after_start_still_restores_the_previous_process() {
        let f = Fixture::new();
        let old = f.artifact("old");
        let candidate = f.artifact("journal_failure");
        let mut state = f.state(old.clone());
        let mut child = launch(&old, &f.paths, &f.store).unwrap();
        ready(&mut child, &f, &old).await;
        let mut restored = activate(
            &mut state,
            candidate,
            Some(&mut child),
            &f.paths,
            &f.store,
            &f.secrets,
            "alpha",
            QUICK,
            false,
        )
        .await
        .unwrap();
        ready(&mut restored, &f, &old).await;
        assert_eq!(state.current, old);
        assert_eq!(state.failure.as_deref(), Some("activation_journal"));
        f.assert_account_unchanged();
        stop_with_timeout(&mut restored, &f.paths, &f.secrets, QUICK.stop)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn update_retained_engine_and_previous_runtime_recover_after_cache_permissions_change() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let broken = f.artifact("healthy");
        let previous = f.artifact("old");
        let worker = f.artifact("worker_ok");
        fs::set_permissions(&broken.executable, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(update::validate_cached(&f.store, &broken).is_err());
        let mut repair =
            spawn_update_worker(&broken, &worker, &f.store).expect("retained update engine");
        assert!(repair.wait().await.unwrap().success());
        let mut state = f.state(broken);
        state.previous = Some(previous.clone());
        let mut recovered = recover_failed_launch(&mut state, &f.paths, &f.store, &worker, "alpha")
            .expect("working previous runtime");
        ready(&mut recovered, &f, &previous).await;
        assert_eq!(state.current, previous);
        f.assert_account_unchanged();
        stop_with_timeout(&mut recovered, &f.paths, &f.secrets, QUICK.stop)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn update_explicit_restart_uses_the_invoking_runtime_even_when_automatic_updates_are_off()
    {
        let f = Fixture::new();
        let old = f.artifact("old");
        let requested = f.artifact("healthy");
        f.store
            .edit(|s| {
                s.auto_update = false;
                Ok(())
            })
            .unwrap();
        let mut state = f.state(old);
        atomic_json(&journal(&f.paths), &state).unwrap();
        request_restart(&f.paths, &requested).unwrap();
        let mut child = start_selected(&mut state, &f.paths, &f.store, &f.secrets, "alpha", QUICK)
            .await
            .unwrap();
        assert_eq!(state.current, requested);
        assert!(!startup_path(&f.paths).exists());
        assert!(!f.store.read().unwrap().auto_update);
        f.assert_account_unchanged();
        stop_with_timeout(&mut child, &f.paths, &f.secrets, QUICK.stop)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn update_manual_rollback_is_limited_to_recorded_previous_and_quarantines_the_replaced_runtime()
     {
        let f = Fixture::new();
        let old = f.artifact("old");
        let current = f.artifact("healthy");
        let mut state = f.state(current.clone());
        state.previous = Some(old.clone());
        atomic_json(&journal(&f.paths), &state).unwrap();
        request_rollback(&f.paths, &f.store).unwrap();
        assert_eq!(rollback_candidate(&state, &f.paths), Some(old.clone()));
        let mut child = launch(&current, &f.paths, &f.store).unwrap();
        ready(&mut child, &f, &current).await;
        let mut restored = activate(
            &mut state,
            old.clone(),
            Some(&mut child),
            &f.paths,
            &f.store,
            &f.secrets,
            "alpha",
            QUICK,
            true,
        )
        .await
        .unwrap();
        assert_eq!(state.current, old);
        assert!(state.previous.is_none());
        assert!(state.rejected.contains(&current.sha256));
        assert!(
            rollback_candidate(&state, &f.paths).is_none(),
            "a stale request cannot roll back a different selection"
        );
        f.assert_account_unchanged();
        stop_with_timeout(&mut restored, &f.paths, &f.secrets, QUICK.stop)
            .await
            .unwrap();
    }

    #[test]
    fn update_explicit_request_names_one_newer_runtime_and_expires_when_stale() {
        let f = Fixture::new();
        let current = f.artifact("old");
        let mut staged = f.artifact("healthy");
        staged.version = "999.0.0".into();
        let mut state = f.state(current.clone());
        atomic_json(&journal(&f.paths), &state).unwrap();

        // Nothing is asked for a runtime that is not newer.
        assert!(!request_activation(&f.paths.root, &current).unwrap());
        assert!(!activation_requested(&state, &f.paths, Some(&staged)));

        assert!(request_activation(&f.paths.root, &staged).unwrap());
        assert!(activation_requested(&state, &f.paths, Some(&staged)));
        assert!(
            activation_requested(&state, &f.paths, Some(&staged)),
            "a request lasts until the activation consumes it"
        );

        // Another staged runtime is not what the owner asked for.
        let mut other = staged.clone();
        other.sha256 = "other".into();
        assert!(!activation_requested(&state, &f.paths, Some(&other)));
        assert!(
            !activation_request_path(&f.paths.root).exists(),
            "stale requests are removed"
        );

        // Once the bridge moved on, an old request is stale too.
        assert!(request_activation(&f.paths.root, &staged).unwrap());
        state.current = staged.clone();
        assert!(!activation_requested(&state, &f.paths, Some(&staged)));
        assert!(!activation_request_path(&f.paths.root).exists());

        // A runtime that failed its trial is never requested again.
        let mut rejected = f.state(current);
        rejected.rejected.push(staged.sha256.clone());
        atomic_json(&journal(&f.paths), &rejected).unwrap();
        assert!(!request_activation(&f.paths.root, &staged).unwrap());
        f.assert_account_unchanged();
    }

    #[test]
    fn update_corrupt_preferences_disable_maintenance_without_failing_the_workload() {
        let f = Fixture::new();
        crate::update::store::private_dir(&f.store.root).unwrap();
        fs::write(f.store.root.join("update.json"), "{torn").unwrap();
        assert!(!read_policy(&f.store).auto_update);
        f.assert_account_unchanged();
    }

    #[test]
    fn update_reboot_rolls_back_only_uncommitted_trials_and_keeps_pending_work() {
        let f = Fixture::new();
        let old = f.artifact("old");
        let candidate = f.artifact("healthy");
        let mut state = f.state(old.clone());
        pending(&mut state, Some(&candidate), "waiting_for_idle", &f.paths).unwrap();
        recover_interrupted(&mut state, &f.paths, "alpha");
        assert_eq!(state.candidate, Some(candidate.clone()));
        state.phase = "trial".into();
        atomic_json(&journal(&f.paths), &state).unwrap();
        let mut rebooted: Activation = read_json(&journal(&f.paths)).unwrap();
        recover_interrupted(&mut rebooted, &f.paths, "alpha");
        assert_eq!(rebooted.current, old);
        assert!(rebooted.candidate.is_none());
        assert_eq!(rebooted.failure.as_deref(), Some("interrupted_trial"));
        f.assert_account_unchanged();
    }

    #[tokio::test]
    async fn update_reboot_can_restore_the_previous_process_when_the_journal_cannot_be_rewritten() {
        let f = Fixture::new();
        let old = f.artifact("old");
        let candidate = f.artifact("healthy");
        let mut state = f.state(old.clone());
        state.phase = "trial".into();
        state.candidate = Some(candidate.clone());
        atomic_json(&journal(&f.paths), &state).unwrap();
        let mut rebooted: Activation = read_json(&journal(&f.paths)).unwrap();
        fs::remove_file(journal(&f.paths)).unwrap();
        fs::create_dir(journal(&f.paths)).unwrap();
        recover_interrupted(&mut rebooted, &f.paths, "alpha");
        let mut restored = launch(&rebooted.current, &f.paths, &f.store).unwrap();
        ready(&mut restored, &f, &old).await;
        assert!(rebooted.rejected.contains(&candidate.sha256));
        assert_eq!(rebooted.failure.as_deref(), Some("interrupted_trial"));
        f.assert_account_unchanged();
        stop_with_timeout(&mut restored, &f.paths, &f.secrets, QUICK.stop)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn update_explicit_restart_repairs_damaged_journal_without_resetting_account_data() {
        for damaged in [
            b"{".as_slice(),
            b"{\"schemaVersion\":1,",
            b"{\"schemaVersion\":1}",
            b"{\"schemaVersion\":null}",
        ] {
            let f = Fixture::new();
            let runtime = f.artifact("healthy");
            let receipts = f.paths.root.join("delivered-receipts");
            fs::write(&receipts, b"already acknowledged").unwrap();
            fs::write(journal(&f.paths), damaged).unwrap();
            assert!(read_activation(&f.paths).is_err());
            enroll_activation(&f.paths, &f.store, &runtime).unwrap();
            let repaired = read_activation(&f.paths).unwrap();
            assert_eq!(repaired.current, runtime);
            assert!(repaired.previous.is_none());
            request_restart(&f.paths, &runtime).unwrap();
            let backups: Vec<_> = fs::read_dir(&f.paths.root)
                .unwrap()
                .flatten()
                .filter(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with("activation.damaged-")
                })
                .collect();
            assert_eq!(backups.len(), 1);
            assert_eq!(fs::read(backups[0].path()).unwrap(), damaged);
            let mut child = launch(&repaired.current, &f.paths, &f.store).unwrap();
            ready(&mut child, &f, &runtime).await;
            f.assert_account_unchanged();
            assert_eq!(fs::read(&receipts).unwrap(), b"already acknowledged");
            stop_with_timeout(&mut child, &f.paths, &f.secrets, QUICK.stop)
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn update_reboot_does_not_retrial_a_rejected_manual_startup_request() {
        let f = Fixture::new();
        let working = f.artifact("healthy");
        let rejected = f.artifact("crash");
        let mut state = f.state(working.clone());
        atomic_json(&journal(&f.paths), &state).unwrap();
        request_restart(&f.paths, &rejected).unwrap();
        state.phase = "trial".into();
        state.candidate = Some(rejected.clone());
        atomic_json(&journal(&f.paths), &state).unwrap();
        recover_interrupted(&mut state, &f.paths, "alpha");
        let mut child = start_selected(&mut state, &f.paths, &f.store, &f.secrets, "alpha", QUICK)
            .await
            .unwrap();
        ready(&mut child, &f, &working).await;
        assert!(state.rejected.contains(&rejected.sha256));
        assert!(!startup_path(&f.paths).exists());
        let trace = fs::read_to_string(f.paths.root.join("trace")).unwrap();
        assert!(
            !trace.contains("crash"),
            "rejected candidate was launched: {trace}"
        );
        f.assert_account_unchanged();
        stop_with_timeout(&mut child, &f.paths, &f.secrets, QUICK.stop)
            .await
            .unwrap();
    }

    #[test]
    fn update_journal_repair_preserves_newer_formats_and_a_running_supervisors_selection() {
        let f = Fixture::new();
        let runtime = f.artifact("healthy");
        // Newer formats may omit or change fields understood by this CLI.
        let future = br#"{"schemaVersion":2,"futureSelection":"keep"}"#;
        fs::write(journal(&f.paths), future).unwrap();
        assert!(matches!(
            enroll_activation(&f.paths, &f.store, &runtime),
            Err(UpdateError::ActivationJournal(_))
        ));
        assert_eq!(fs::read(journal(&f.paths)).unwrap(), future);
        fs::write(journal(&f.paths), b"{").unwrap();
        let parent = crate::update::store::lock(&f.paths.root.join("supervisor.lock")).unwrap();
        assert!(matches!(
            enroll_activation(&f.paths, &f.store, &runtime),
            Err(UpdateError::ActivationJournal(_))
        ));
        assert_eq!(fs::read(journal(&f.paths)).unwrap(), b"{");
        drop(parent);
        // A program another test is starting holds a copy of the lock for a moment.
        let released = std::time::Instant::now();
        while let Err(error) = enroll_activation(&f.paths, &f.store, &runtime) {
            assert!(
                matches!(error, UpdateError::ActivationJournal(_))
                    && released.elapsed() < Duration::from_secs(5),
                "{error:?}"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        let before = fs::read(journal(&f.paths)).unwrap();
        enroll_activation(&f.paths, &f.store, &f.artifact("crash")).unwrap();
        assert_eq!(fs::read(journal(&f.paths)).unwrap(), before);
        f.assert_account_unchanged();
    }

    #[test]
    fn update_unreadable_journal_has_an_actionable_repair_without_overwriting_unknown_state() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 {
            return;
        }
        let f = Fixture::new();
        let runtime = f.artifact("healthy");
        fs::write(journal(&f.paths), b"unreadable original").unwrap();
        fs::set_permissions(journal(&f.paths), fs::Permissions::from_mode(0o000)).unwrap();
        let error = enroll_activation(&f.paths, &f.store, &runtime).unwrap_err();
        fs::set_permissions(journal(&f.paths), fs::Permissions::from_mode(0o600)).unwrap();
        assert!(error.to_string().contains("inline bridge restart"));
        assert_eq!(fs::read(journal(&f.paths)).unwrap(), b"unreadable original");
        enroll_activation(&f.paths, &f.store, &runtime).unwrap();
        assert_eq!(read_activation(&f.paths).unwrap().current, runtime);
        f.assert_account_unchanged();
    }
}

//! The Codex `HarnessDriver` and `Session`: one private app-server process per
//! driver, sessions routed by thread id.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::{Duration, SystemTime};

use inline_agent_bridge::harness::{
    AvailabilityMatrix, Catalog, CatalogFolder, CatalogMode, CatalogScope, ChildKind, CompatTier,
    DEFAULT_HUB_CAPACITY, Delivery, EffectiveSettings, Event, EventHub, EventStream,
    ExecutableInfo, ExecutableSource, HarnessDriver, HarnessFuture, Input, InputDisposition,
    InputReceipt, LiveWork, ModeId, Op, OpError, OpOutcome, OpenError, OpenMode, OpenSpec,
    QueueEntryId, QueueOp, QueuedInput, ReleaseOutcome, Released, RunState, RuntimeHealth,
    RuntimeInfo, SendError, Session, SessionKey, SessionPage, SessionQuery, SessionSummary,
    SettingsScope, SetupReason, TurnPhase, UnavailableMcpServer, WaitingOn,
};
use inline_agent_bridge::{
    DriverError, DriverFuture, DriverModelOption, DriverSettingOption, HostToolCall,
    HostToolConfiguration, HostToolResult, ProviderId, ProviderSessionId, SessionPageCursor,
    TurnId, TurnOutcome,
};
use semver::Version;
use serde_json::{Value, json};
use tokio::sync::Mutex as AsyncMutex;

use super::delivery::{Request, TurnFacts, input_request, op_request};
use super::manifest::{self, SchemaSurface};
use super::mapper::{AnswerPlan, CodexMapper, RequestMapped};
use crate::peer::{CodexPeer, IncomingMessage, PeerError, RoutedError};
use crate::process::{
    CodexDriverWriter, CodexLaunchConfig, ProcessControl, StdioProcess,
    app_server_version_from_user_agent, apply_child_environment, spawn_stdio_process,
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a turn that refused a message gets to be named.
const NEXT_TURN_WAIT: Duration = Duration::from_secs(2);
const QUEUE_PREVIEW_CHARS: usize = 160;
const QUEUE_PAGE_SIZE: u32 = 100;
/// Bound on queue pages read in one listing (10,000 entries).
const QUEUE_MAX_PAGES: usize = 100;
/// Bound on project pages read for the catalog (1,000 projects).
const PROJECT_MAX_PAGES: usize = 10;

/// How to run Codex for one bot on this machine.
#[derive(Clone, Debug)]
pub struct CodexHarnessConfig {
    /// Launch settings; `executable` is the path chosen at setup.
    pub launch: CodexLaunchConfig,
    /// How the executable was chosen.
    pub source: ExecutableSource,
    /// SHA-256 recorded at setup. A different binary at that path needs setup
    /// again; Inline never switches installs silently.
    pub pinned_sha256: Option<String>,
    /// Inline CLI version sent in `initialize`.
    pub bridge_version: String,
    /// Folder for the schema cache (`<root>/codex-schema/<sha256>-<version>/`).
    pub cache_root: PathBuf,
}

/// Codex on the session contract.
pub struct CodexHarness {
    config: CodexHarnessConfig,
    info: StdMutex<RuntimeInfo>,
    connection: AsyncMutex<Option<Arc<Connection>>>,
    host_tools: Arc<StdMutex<Option<HostToolConfiguration>>>,
    sign_in: Arc<SignIn>,
}

struct Connection {
    peer: CodexPeer<CodexDriverWriter>,
    control: ProcessControl,
    sessions: StdMutex<HashMap<String, Weak<SessionInner>>>,
    sign_in: Arc<SignIn>,
    availability: AvailabilityMatrix,
    /// Random per app-server process. Codex numbers its requests from 0 in
    /// each process; interaction ids carry this so a resumed thread's new
    /// requests never reuse an earlier process's ids (and cards).
    epoch: String,
}

/// The level of Codex's Persistent mode: one long turn that works, sleeps
/// between checks and ends when the work is done.
const PERSISTENT: &str = "persistent";

/// The sign-in the app-server runs on. It keeps the one it started with,
/// whatever the person signs in to since.
struct SignIn {
    file: Option<PathBuf>,
    /// When the one the app-server started with was saved.
    saved: StdMutex<Option<SystemTime>>,
    /// The last turn failed because it was refused.
    refused: AtomicBool,
    /// Somebody signed in since the app-server started, maybe to another
    /// account: Codex keeps the one it has until a restart.
    changed: AtomicBool,
    /// The last turn failed because its usage ran out.
    used_up: AtomicBool,
}

impl SignIn {
    fn new(file: Option<PathBuf>) -> Self {
        Self {
            file,
            saved: StdMutex::new(None),
            refused: AtomicBool::new(false),
            changed: AtomicBool::new(false),
            used_up: AtomicBool::new(false),
        }
    }

    /// When the sign-in was last saved: a file here, unless Codex is set to
    /// keep it in the keychain.
    fn saved_now(&self) -> Option<SystemTime> {
        let file = std::fs::metadata(self.file.as_ref()?).ok()?;
        file.modified().ok()
    }

    /// An app-server runs on the sign-in saved then.
    fn started(&self, saved: Option<SystemTime>) {
        *self.saved.lock().expect("sign-in poisoned") = saved;
        self.changed.store(false, Ordering::Relaxed);
        self.refused.store(false, Ordering::Relaxed);
        self.used_up.store(false, Ordering::Relaxed);
    }

    fn note(&self, event: &Event) {
        match event {
            Event::State {
                state:
                    RunState::Waiting {
                        on: WaitingOn::Limit { .. },
                    },
            } => self.used_up.store(true, Ordering::Relaxed),
            Event::Turn {
                phase: TurnPhase::Completed { outcome, .. },
                ..
            } => match outcome {
                TurnOutcome::AuthenticationRequired => self.refused.store(true, Ordering::Relaxed),
                TurnOutcome::Completed => {
                    self.refused.store(false, Ordering::Relaxed);
                    self.used_up.store(false, Ordering::Relaxed);
                }
                _ => {}
            },
            _ => {}
        }
    }

    /// Whether a new app-server may do better. A limit alone is waited for
    /// on this one, which keeps the commands it runs in the background.
    fn is_outdated(&self) -> bool {
        self.refused.load(Ordering::Relaxed)
            || self.changed.load(Ordering::Relaxed)
            || self.used_up.load(Ordering::Relaxed)
                && *self.saved.lock().expect("sign-in poisoned") != self.saved_now()
    }
}

/// Where Codex keeps the sign-in. Only its date is read.
fn sign_in_file() -> Option<PathBuf> {
    let home = std::env::var_os("CODEX_HOME")
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
        .or_else(|| Some(std::env::home_dir()?.join(".codex")))?;
    Some(home.join("auth.json"))
}

impl Connection {
    /// The process exited, or the peer closed (for example on a corrupt frame).
    fn closed(&self) -> bool {
        self.control.is_finished() || self.peer.is_closed()
    }

    fn open_sessions(&self) -> Vec<Arc<SessionInner>> {
        self.sessions
            .lock()
            .expect("session map poisoned")
            .values()
            .filter_map(Weak::upgrade)
            .collect()
    }

    /// Ends the app-server to start another. Its threads are let go, not
    /// lost: each opens again with its next input.
    async fn retire(&self) {
        for session in self.open_sessions() {
            session.emit_all(vec![Event::State {
                state: RunState::Released,
            }]);
        }
        let _ = self.control.shutdown().await;
    }

    async fn request(&self, request: Request) -> Result<Value, PeerError> {
        self.peer
            .request_with_timeout(request.method, request.params, REQUEST_TIMEOUT)
            .await
    }

    /// A request whose refusal is read from its `codexErrorInfo`.
    async fn request_with_error_data(&self, request: Request) -> Result<Value, RoutedError> {
        self.peer
            .request_with_error_data(request.method, request.params, REQUEST_TIMEOUT)
            .await
    }

    async fn opening_request(&self, request: Request) -> Result<(Value, u64), PeerError> {
        tokio::time::timeout(
            REQUEST_TIMEOUT,
            self.peer
                .request_with_wire_sequence(request.method, request.params),
        )
        .await
        .unwrap_or_else(|_| Err(PeerError::Timeout(request.method.to_owned())))
    }

    /// The person's own `developer_instructions`, from their Codex settings
    /// and the folder's. A Codex that can't say still opens the thread.
    async fn own_instructions(&self, folder: &std::path::Path) -> Option<String> {
        match self.request(super::delivery::config_request(folder)).await {
            Ok(config) => text(config.pointer("/config/developer_instructions"))
                .filter(|own| !own.trim().is_empty()),
            Err(error) => {
                log::warn!(
                    target: "inline_agent_driver_codex::harness",
                    "phase=own_instructions_unread error={error}"
                );
                None
            }
        }
    }

    fn remove_session(&self, inner: &SessionInner) {
        let mut sessions = self.sessions.lock().expect("session map poisoned");
        if sessions
            .get(&inner.thread)
            .is_some_and(|known| std::ptr::eq(known.as_ptr(), inner))
        {
            sessions.remove(&inner.thread);
        }
    }
}

impl CodexHarness {
    /// A driver that connects on first use.
    pub fn new(config: CodexHarnessConfig) -> Self {
        let info = RuntimeInfo {
            provider: ProviderId::new("codex").expect("provider id"),
            executable: ExecutableInfo {
                path: config.launch.executable.clone(),
                source: config.source,
                version: None,
                sha256: config.pinned_sha256.clone(),
                other_installs: Vec::new(),
            },
            driver_version: env!("CARGO_PKG_VERSION").to_owned(),
            health: RuntimeHealth::Unknown,
            manifest: None,
        };
        Self {
            config,
            info: StdMutex::new(info),
            connection: AsyncMutex::new(None),
            host_tools: Arc::new(StdMutex::new(None)),
            sign_in: Arc::new(SignIn::new(sign_in_file())),
        }
    }

    /// Installs Inline's in-process tools, bound to the agent and its work.
    pub fn configure_host_tools(&self, configuration: HostToolConfiguration) {
        *self.host_tools.lock().expect("host tools poisoned") = Some(configuration);
    }

    async fn open_once(&self, spec: &OpenSpec) -> Result<Arc<dyn Session>, OpenError> {
        self.renew_sign_in().await;
        let connection = self.connection().await?;
        let Request { method, mut params } =
            super::delivery::open_request(spec, self.dynamic_tools());
        // Codex takes the thread's instructions instead of the person's own
        // `developer_instructions`, so both go in one.
        if let Some(guide) = &spec.instructions
            && let Some(own) = connection.own_instructions(&spec.folder).await
        {
            params["developerInstructions"] = json!(format!("{own}\n\n{guide}"));
        }
        // A resume can run input persisted in the native queue and ask for
        // approval right away, so the session listens before it loads, and
        // the queue it may run is published first.
        let early = match &spec.mode {
            OpenMode::Resume { session } => {
                let inner = SessionInner::new(&connection, session.as_str().to_owned())?;
                connection
                    .sessions
                    .lock()
                    .expect("session map poisoned")
                    .insert(inner.thread.clone(), Arc::downgrade(&inner));
                let _ = inner.refresh_queue().await;
                Some(inner)
            }
            _ => None,
        };
        let opened = match connection
            .opening_request(Request {
                method,
                params: params.clone(),
            })
            .await
        {
            // The thread is too long to load whole: its latest turns say
            // whether one runs and what was just delivered.
            Err(PeerError::ReplyTooLarge(_)) if matches!(spec.mode, OpenMode::Resume { .. }) => {
                connection
                    .opening_request(super::delivery::with_latest_turns_only(Request {
                        method,
                        params,
                    }))
                    .await
            }
            opened => opened,
        };
        let (response, response_sequence) = match opened {
            Ok(response) => response,
            Err(error) => {
                if let Some(inner) = &early {
                    connection.remove_session(inner);
                }
                return Err(open_error(error));
            }
        };
        let thread = response
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                OpenError::Driver(DriverError::Protocol(format!(
                    "{method} response has no thread id"
                )))
            })?
            .to_owned();
        let settings = EffectiveSettings {
            model: text(response.get("model")).map(|model| DriverSettingOption {
                value: model.clone(),
                label: model,
                description: None,
                disabled: false,
            }),
            effort: text(response.get("reasoningEffort")),
            speed: text(response.get("serviceTier")),
            permission_mode: super::mapper::permission_mode(&response),
            mode: text(response.pointer("/collaborationMode/mode")),
            folder: text(response.get("cwd")).map(PathBuf::from),
        };
        let inner = match early {
            Some(inner) if inner.thread == thread => inner,
            _ => {
                let inner = SessionInner::new(&connection, thread.clone())?;
                connection
                    .sessions
                    .lock()
                    .expect("session map poisoned")
                    .insert(thread, Arc::downgrade(&inner));
                inner
            }
        };
        // Codex remembers the plan mode and takes the level it is opened with.
        let plans_persistently = settings.mode.as_deref() == Some("plan")
            && settings.effort.as_deref() == Some(PERSISTENT);
        *inner.model.lock().expect("model poisoned") =
            settings.model.as_ref().map(|model| model.value.clone());
        *inner.effort.lock().expect("effort poisoned") = settings.effort.clone();
        *inner.mode.lock().expect("mode poisoned") = settings.mode.clone();
        inner.hub.emit(Event::Settings {
            effective: settings,
        });
        // The initial state comes from the thread's own turns: a resumed
        // thread may already be running one.
        inner.restore_open_snapshot(&response, response_sequence);
        inner.finish_open(response_sequence);
        let session: Arc<dyn Session> = Arc::new(CodexSession { inner, connection });
        if plans_persistently && let Ok(mode) = ModeId::new("plan") {
            session
                .control(Op::Mode { mode })
                .await
                .map_err(|error| OpenError::Driver(DriverError::Protocol(error.reason())))?;
        }
        Ok(session)
    }

    fn set_health(&self, health: RuntimeHealth) {
        self.info.lock().expect("runtime info poisoned").health = health;
    }

    /// Ends an app-server that needs another sign-in, unless a thread is
    /// working: the next connection reads the sign-in as it is now.
    async fn renew_sign_in(&self) {
        let slot = self.connection.lock().await;
        let Some(connection) = slot.as_ref().filter(|connection| !connection.closed()) else {
            return;
        };
        if self.sign_in.is_outdated()
            && !connection.open_sessions().iter().any(|it| it.is_working())
        {
            log::info!(
                target: "inline_agent_driver_codex::harness",
                "phase=restart_for_sign_in"
            );
            connection.retire().await;
        }
    }

    /// Connects, revalidating the executable and rebuilding the manifest.
    async fn connection(&self) -> Result<Arc<Connection>, OpenError> {
        let mut slot = self.connection.lock().await;
        if let Some(connection) = slot.as_ref()
            && !connection.closed()
        {
            return Ok(connection.clone());
        }
        let connection = self.connect().await?;
        *slot = Some(connection.clone());
        Ok(connection)
    }

    async fn connect(&self) -> Result<Arc<Connection>, OpenError> {
        let executable = self.config.launch.executable.clone();
        let display = executable.display().to_string();
        if !executable.is_file() {
            let reason = SetupReason::ExecutableMissing { path: display };
            self.set_health(RuntimeHealth::NeedsSetup {
                reason: reason.clone(),
            });
            return Err(OpenError::NeedsSetup(reason));
        }
        // Hashed in chunks off the async workers: the ChatGPT app's Codex is
        // hundreds of megabytes.
        let sha256 = {
            let executable = executable.clone();
            tokio::task::spawn_blocking(move || manifest::binary_sha256(&executable))
                .await
                .ok()
                .and_then(Result::ok)
        };
        if let (Some(pinned), Some(found)) = (&self.config.pinned_sha256, &sha256)
            && pinned != found
        {
            let reason = SetupReason::ExecutableChanged {
                path: display,
                detail: "the binary at this path changed since setup".to_owned(),
            };
            self.set_health(RuntimeHealth::NeedsSetup {
                reason: reason.clone(),
            });
            return Err(OpenError::NeedsSetup(reason));
        }

        let saved = self.sign_in.saved_now();
        let StdioProcess {
            peer,
            control,
            errors,
        } = spawn_stdio_process(&self.config.launch, vec!["app-server".into()])
            .await
            .map_err(|error| OpenError::Driver(DriverError::Unavailable(error.to_string())))?;
        let incoming = peer.take_incoming().map_err(driver_error)?;
        let initialize = peer
            .request_with_timeout(
                "initialize",
                serde_json::to_value(crate::protocol::InitializeParams::inline(
                    &self.config.bridge_version,
                ))
                .expect("initialize params"),
                REQUEST_TIMEOUT,
            )
            .await;
        let initialize = match initialize {
            Ok(value) => value,
            Err(error) => {
                let _ = control.shutdown().await;
                // It stopped instead of answering, and usually says why: a
                // Codex from npm can't start where `node` isn't found.
                if matches!(error, PeerError::Closed | PeerError::Io(_))
                    && let Some(reason) = errors.last().await
                {
                    return Err(OpenError::Driver(DriverError::ProcessExited(reason)));
                }
                return Err(driver_error(error));
            }
        };
        let version = initialize
            .get("userAgent")
            .and_then(Value::as_str)
            .and_then(app_server_version_from_user_agent);
        peer.notify("initialized", json!({}))
            .await
            .map_err(driver_error)?;

        // The schema is keyed by the binary and the version it reports; a
        // version below the floor is refused without one.
        let surface = match &sha256 {
            Some(sha256)
                if version
                    .as_ref()
                    .is_none_or(|version| version >= &manifest::CORE_FLOOR) =>
            {
                self.schema_surface(sha256, version.as_ref()).await
            }
            _ => None,
        };
        let manifest = manifest::build_manifest(version.as_ref(), sha256.clone(), surface.as_ref());
        let health = match &manifest.tier {
            CompatTier::Supported => RuntimeHealth::Ready,
            CompatTier::BelowFloor { min_version } => RuntimeHealth::NeedsSetup {
                reason: SetupReason::UpdateRuntime {
                    min_version: min_version.clone(),
                    found: version.as_ref().map(Version::to_string),
                },
            },
            CompatTier::NewerThanBridge { reason } => RuntimeHealth::NeedsSetup {
                reason: SetupReason::UpdateInline {
                    detail: reason.clone(),
                },
            },
        };
        {
            let mut info = self.info.lock().expect("runtime info poisoned");
            info.executable.version = version.as_ref().map(Version::to_string);
            info.executable.sha256 = sha256;
            info.health = health.clone();
            info.manifest = Some(manifest.clone());
        }
        if let RuntimeHealth::NeedsSetup { reason } = health {
            let _ = control.shutdown().await;
            return Err(OpenError::NeedsSetup(reason));
        }

        self.sign_in.started(saved);
        let connection = Arc::new(Connection {
            peer,
            control,
            sessions: StdMutex::new(HashMap::new()),
            sign_in: self.sign_in.clone(),
            availability: manifest.availability,
            epoch: connection_epoch(),
        });
        tokio::spawn(dispatch(
            Arc::downgrade(&connection),
            incoming,
            self.host_tools.clone(),
        ));
        Ok(connection)
    }

    /// Generates (or reads cached) protocol schema for this binary and version.
    async fn schema_surface(
        &self,
        sha256: &str,
        version: Option<&Version>,
    ) -> Option<SchemaSurface> {
        let dir = manifest::schema_cache_dir(&self.config.cache_root, sha256, version);
        if let Ok(surface) = manifest::read_schema_dir(&dir) {
            return Some(surface);
        }
        // Written beside its place and moved in whole, so a run cut short is
        // never read as a Codex with fewer features.
        let partial = dir.with_file_name(format!(".partial-{}", connection_epoch()));
        std::fs::create_dir_all(&partial).ok()?;
        let surface = self.generate_schema(&partial).await;
        if surface.is_some() {
            let _ = std::fs::remove_dir_all(&dir);
            // Not cached is only slower: the next connection generates it again.
            let _ = std::fs::rename(&partial, &dir);
        }
        let _ = std::fs::remove_dir_all(&partial);
        surface
    }

    async fn generate_schema(&self, out: &std::path::Path) -> Option<SchemaSurface> {
        let mut command = tokio::process::Command::new(&self.config.launch.executable);
        command
            .args([
                "app-server",
                "generate-json-schema",
                "--experimental",
                "--out",
            ])
            .arg(out)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true);
        apply_child_environment(&mut command, &self.config.launch);
        let status = tokio::time::timeout(Duration::from_secs(30), command.status())
            .await
            .ok()?
            .ok()?;
        if !status.success() {
            return None;
        }
        manifest::read_schema_dir(out).ok()
    }

    fn dynamic_tools(&self) -> Option<Value> {
        let tools = self.host_tools.lock().expect("host tools poisoned");
        let configuration = tools.as_ref()?;
        let tools: Vec<Value> = configuration
            .specs
            .iter()
            .map(|tool| {
                json!({
                    "type": "function",
                    "name": tool.name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                    "deferLoading": false,
                })
            })
            .collect();
        // The tagged shape Codex 0.146+ accepts; it normalizes the older flat
        // `{name, namespace}` shape to exactly this.
        Some(json!([{
            "type": "namespace",
            "name": "inline",
            "description": "",
            "tools": tools,
        }]))
    }
}

/// Codex's projects as folders, each root under its project's name. An
/// app-server without `project/list` has none.
async fn project_folders(connection: &Connection) -> Vec<CatalogFolder> {
    let mut folders = Vec::new();
    let mut cursor: Option<String> = None;
    for _ in 0..PROJECT_MAX_PAGES {
        let Ok(page) = connection
            .request(Request {
                method: "project/list",
                params: json!({"cursor": cursor, "limit": 100}),
            })
            .await
        else {
            break;
        };
        let Ok(page) = serde_json::from_value::<crate::protocol::ProjectListResponse>(page) else {
            break;
        };
        folders.extend(page.data.into_iter().flat_map(project_roots));
        match page.next_cursor {
            Some(next) if !next.is_empty() && cursor.as_deref() != Some(next.as_str()) => {
                cursor = Some(next);
            }
            _ => break,
        }
    }
    folders
}

fn project_roots(project: crate::protocol::CodexProject) -> Vec<CatalogFolder> {
    let several = project.roots.len() > 1;
    project
        .roots
        .into_iter()
        .filter(|root| root.path.is_absolute())
        .map(|root| {
            let folder = root
                .path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned());
            let label = match (project.name.trim(), folder) {
                ("", Some(folder)) => folder,
                (name, Some(folder)) if several => format!("{name} · {folder}"),
                ("", None) => root.path.display().to_string(),
                (name, _) => name.to_owned(),
            };
            CatalogFolder {
                path: root.path,
                label,
            }
        })
        .collect()
}

/// Enabled skills from a `skills/list` response, once each across its folders.
/// Codex's permission profiles under plain names, with Inline's Auto first
/// when the workspace profile is allowed: Auto is that profile with Codex's
/// auto-reviewer (`super::delivery::AUTO_PERMISSIONS`).
fn permission_modes(
    profiles: Vec<crate::protocol::CodexPermissionOption>,
) -> Vec<DriverSettingOption> {
    let mut modes: Vec<DriverSettingOption> = profiles
        .into_iter()
        .map(|profile| DriverSettingOption {
            label: match profile.id.as_str() {
                ":danger-full-access" => "Full access".to_owned(),
                ":workspace" => "Workspace".to_owned(),
                ":read-only" => "Read only".to_owned(),
                _ => profile.id.clone(),
            },
            description: match profile.id.as_str() {
                ":danger-full-access" => {
                    Some("Runs commands and edits files without asking.".to_owned())
                }
                _ => profile.description,
            },
            value: profile.id,
            disabled: profile.allowed == Some(false),
        })
        .collect();
    let workspace = modes
        .iter()
        .any(|mode| mode.value == super::delivery::WORKSPACE_PROFILE && !mode.disabled);
    if workspace {
        modes.insert(
            0,
            DriverSettingOption {
                value: super::delivery::AUTO_PERMISSIONS.to_owned(),
                label: "Auto".to_owned(),
                description: Some(
                    "Codex approves routine actions and asks about risky ones.".to_owned(),
                ),
                disabled: false,
            },
        );
    }
    modes
}

/// Marks what a thread starts on without a pick: the model and level in the
/// person's Codex settings, which its model list leaves out.
fn mark_own(models: &mut Vec<DriverModelOption>, config: &Value) {
    let set = |at| text(config.pointer(at)).filter(|value| !value.trim().is_empty());
    if let Some(own) = set("/config/model") {
        for model in models.iter_mut() {
            model.is_default = model.value == own;
        }
        if !models.iter().any(|model| model.is_default) {
            models.push(DriverModelOption::unlisted_default(&own, models));
        }
    }
    // Inline takes a level only if the model lists it.
    if let Some(level) = set("/config/model_reasoning_effort")
        && let Some(own) = models.iter_mut().find(|model| model.is_default)
        && own.reasoning.iter().any(|listed| listed.value == level)
    {
        own.default_reasoning = Some(level);
    }
}

fn skill_options(response: &Value) -> Vec<DriverSettingOption> {
    let mut seen = std::collections::HashSet::new();
    response
        .get("data")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.get("skills").and_then(Value::as_array))
        .flatten()
        .filter(|skill| skill.get("enabled").and_then(Value::as_bool) != Some(false))
        .filter_map(|skill| {
            let name = skill.get("name").and_then(Value::as_str)?;
            let interface = skill.get("interface");
            let text = |value: Option<&Value>| {
                value
                    .and_then(Value::as_str)
                    .filter(|text| !text.is_empty())
                    .map(str::to_owned)
            };
            seen.insert(name.to_owned()).then(|| DriverSettingOption {
                value: name.to_owned(),
                label: text(interface.and_then(|value| value.get("displayName")))
                    .unwrap_or_else(|| name.to_owned()),
                description: text(skill.get("description")),
                disabled: false,
            })
        })
        .collect()
}

/// A reasoning level by the name Codex's own picker gives it.
fn level_name(level: &str) -> &str {
    match level {
        "none" => "None",
        "minimal" => "Minimal",
        "low" => "Low",
        "medium" => "Medium",
        "high" => "High",
        "xhigh" => "Extra high",
        "max" => "Max",
        "ultra" => "Ultra",
        PERSISTENT => "Persistent",
        other => other,
    }
}

/// The level to go into `mode` with, and the one to go back to after it. As in
/// Codex's own apps, a plan is not made in Persistent mode.
fn level_in_mode(
    mode: &str,
    level: Option<String>,
    kept: Option<String>,
) -> (Option<String>, Option<String>) {
    match mode {
        "plan" if level.as_deref() == Some(PERSISTENT) => (None, level),
        "plan" => (level, kept),
        _ => (kept.or(level), None),
    }
}

/// The bridge sends all of a thread's settings with each change, also during a
/// plan. Persistent mode stays out of that and is kept for after it.
fn level_in_settings(op: &mut Op, mode: Option<&str>) -> Option<String> {
    let Op::Settings {
        change,
        scope: SettingsScope::Thread,
    } = op
    else {
        return None;
    };
    let plans = mode == Some("plan");
    change.effort.take_if(|level| plans && level == PERSISTENT)
}

impl HarnessDriver for CodexHarness {
    /// Codex saves and lists a thread from its first message on.
    fn opens_ahead(&self) -> bool {
        true
    }

    fn signed_in(&self) {
        self.sign_in.changed.store(true, Ordering::Relaxed);
    }

    fn describe(&self) -> RuntimeInfo {
        let mut info = self.info.lock().expect("runtime info poisoned").clone();
        if info.health == RuntimeHealth::Ready && self.sign_in.refused.load(Ordering::Relaxed) {
            info.health = RuntimeHealth::NeedsSetup {
                reason: SetupReason::SignIn,
            };
        }
        info
    }

    fn models<'a>(&'a self, scope: CatalogScope) -> DriverFuture<'a, Vec<DriverModelOption>> {
        Box::pin(async move {
            let connection = self.connection().await.map_err(open_to_driver)?;
            let listed = connection
                .request(Request {
                    method: "model/list",
                    params: json!({"limit": 100, "includeHidden": false}),
                })
                .await
                .map_err(peer_to_driver)?;
            let Ok(listed) = serde_json::from_value::<crate::protocol::ModelListResponse>(listed)
            else {
                return Ok(Vec::new());
            };
            let mut models = listed
                .data
                .into_iter()
                .filter(|model| !model.hidden)
                .map(|model| DriverModelOption {
                    label: if model.display_name.is_empty() {
                        model.model.clone()
                    } else {
                        model.display_name
                    },
                    value: model.model,
                    description: (!model.description.is_empty()).then_some(model.description),
                    reasoning: model
                        .supported_reasoning_efforts
                        .into_iter()
                        .map(|effort| DriverSettingOption {
                            label: level_name(&effort.reasoning_effort).to_owned(),
                            value: effort.reasoning_effort,
                            description: Some(effort.description),
                            disabled: false,
                        })
                        .collect(),
                    default_reasoning: (!model.default_reasoning_effort.is_empty())
                        .then_some(model.default_reasoning_effort),
                    is_default: model.is_default,
                })
                .collect();
            if let Some(folder) = &scope.folder
                && let Ok(config) = connection
                    .request(super::delivery::config_request(folder))
                    .await
            {
                mark_own(&mut models, &config);
            }
            Ok(models)
        })
    }

    /// A model alone would keep the last one's effort, or take the one in the
    /// person's settings.
    fn settings_go_together(&self) -> bool {
        true
    }

    fn catalog<'a>(&'a self, scope: CatalogScope) -> DriverFuture<'a, Catalog> {
        Box::pin(async move {
            let models = self.models(scope.clone()).await?;
            let connection = self.connection().await.map_err(open_to_driver)?;
            let mut catalog = Catalog {
                models,
                ..Catalog::default()
            };
            if let Ok(profiles) = connection
                .request(Request {
                    method: "permissionProfile/list",
                    params: json!({"limit": 50, "cwd": scope.folder}),
                })
                .await
                && let Ok(profiles) = serde_json::from_value::<
                    crate::protocol::PermissionProfileListResponse,
                >(profiles)
            {
                catalog.permission_modes = permission_modes(profiles.data);
            }
            if let Ok(modes) = connection
                .request(Request {
                    method: "collaborationMode/list",
                    params: json!({}),
                })
                .await
            {
                catalog.modes = modes
                    .get("data")
                    .and_then(Value::as_array)
                    .map(|modes| {
                        modes
                            .iter()
                            .filter_map(|mode| {
                                let id = mode
                                    .get("mode")
                                    .and_then(Value::as_str)
                                    .or_else(|| mode.get("name").and_then(Value::as_str))?;
                                Some(CatalogMode {
                                    id: ModeId::new(id).ok()?,
                                    label: mode
                                        .get("name")
                                        .and_then(Value::as_str)
                                        .unwrap_or(id)
                                        .to_owned(),
                                    description: None,
                                })
                            })
                            .collect()
                    })
                    .unwrap_or_default();
            }
            if let Ok(skills) = connection
                .request(Request {
                    method: "skills/list",
                    params: json!({
                        "cwds": scope.folder.iter().collect::<Vec<_>>(),
                        "forceReload": true,
                    }),
                })
                .await
            {
                catalog.skills = skill_options(&skills);
            }
            catalog.folders = project_folders(&connection).await;
            if let Ok(usage) = connection
                .request(Request {
                    method: "account/rateLimits/read",
                    params: json!({}),
                })
                .await
            {
                catalog.usage = crate::protocol::normalize_usage_limits(&usage);
            }
            Ok(catalog)
        })
    }

    fn sessions<'a>(&'a self, query: SessionQuery) -> DriverFuture<'a, SessionPage> {
        Box::pin(async move {
            let connection = self.connection().await.map_err(open_to_driver)?;
            let mut params = json!({
                "limit": query.limit.unwrap_or(20).clamp(1, 100),
                "sortKey": "updated_at",
                "archived": query.archived,
            });
            if let Some(folder) = &query.folder {
                params["cwd"] = json!(folder);
            }
            if let Some(cursor) = &query.cursor {
                params["cursor"] = json!(cursor.as_str());
            }
            if let Some(search) = &query.search {
                params["searchTerm"] = json!(search);
            }
            let response = connection
                .request(Request {
                    method: "thread/list",
                    params,
                })
                .await
                .map_err(peer_to_driver)?;
            let sessions = response
                .get("data")
                .and_then(Value::as_array)
                .map(|threads| {
                    threads
                        .iter()
                        .filter_map(|thread| {
                            Some(SessionSummary {
                                key: SessionKey {
                                    provider: ProviderId::new("codex").ok()?,
                                    session: ProviderSessionId::new(thread.get("id")?.as_str()?)
                                        .ok()?,
                                },
                                title: text(thread.get("name")),
                                preview: text(thread.get("preview")),
                                folder: text(thread.get("cwd")).map(PathBuf::from),
                                updated_at: thread.get("updatedAt").and_then(Value::as_i64),
                                held_by: None,
                                archived: query.archived,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            Ok(SessionPage {
                sessions,
                next: text(response.get("nextCursor"))
                    .and_then(|cursor| SessionPageCursor::new(cursor).ok()),
            })
        })
    }

    fn session<'a>(
        &'a self,
        session: &'a ProviderSessionId,
    ) -> DriverFuture<'a, Option<SessionSummary>> {
        Box::pin(async move {
            let connection = self.connection().await.map_err(open_to_driver)?;
            let response = match connection
                .request(Request {
                    method: "thread/read",
                    params: json!({"threadId": session.as_str(), "includeTurns": false}),
                })
                .await
            {
                Ok(response) => response,
                Err(PeerError::Remote(error)) if is_missing_thread(&error) => return Ok(None),
                Err(error) => return Err(peer_to_driver(error)),
            };
            let Some(thread) = response.get("thread") else {
                return Ok(None);
            };
            Ok(Some(SessionSummary {
                key: SessionKey {
                    provider: ProviderId::new("codex")
                        .map_err(|error| DriverError::Protocol(error.to_string()))?,
                    session: session.clone(),
                },
                title: text(thread.get("name")),
                preview: text(thread.get("preview")),
                folder: text(thread.get("cwd")).map(PathBuf::from),
                updated_at: thread.get("updatedAt").and_then(Value::as_i64),
                held_by: None,
                archived: false,
            }))
        })
    }

    fn history<'a>(
        &'a self,
        session: &'a ProviderSessionId,
        _folder: Option<&'a std::path::Path>,
    ) -> DriverFuture<'a, Vec<inline_agent_bridge::harness::HistoryTurn>> {
        Box::pin(async move {
            /// Far beyond any real thread; it only stops a runaway cursor.
            const MAX_PAGES: usize = 1000;
            let connection = self.connection().await.map_err(open_to_driver)?;
            let mut turns = Vec::new();
            let mut cursor: Option<String> = None;
            let mut seen = std::collections::HashSet::new();
            for page in 0..MAX_PAGES {
                let mut params = json!({
                    "threadId": session.as_str(),
                    // Full items carry their images, so a page stays small.
                    "limit": 20,
                    "sortDirection": "asc",
                    "itemsView": "full",
                });
                if let Some(cursor) = &cursor {
                    params["cursor"] = json!(cursor);
                }
                let response = match connection
                    .request(Request {
                        method: "thread/turns/list",
                        params,
                    })
                    .await
                {
                    Ok(response) => response,
                    // An app-server without turn paging reads the thread whole.
                    Err(PeerError::Remote(error))
                        if page == 0 && matches!(error.code, Some(-32601)) =>
                    {
                        return read_whole_thread(&connection, session).await;
                    }
                    Err(PeerError::Remote(error)) if is_missing_thread(&error) => {
                        return Err(DriverError::InvalidSession(error.message));
                    }
                    Err(error) => return Err(peer_to_driver(error)),
                };
                turns.extend(
                    response
                        .get("data")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(super::history::turn),
                );
                match text(response.get("nextCursor")) {
                    Some(next) if seen.insert(next.clone()) => cursor = Some(next),
                    Some(_) => {
                        return Err(DriverError::Protocol(
                            "Codex repeated a turn page cursor".to_owned(),
                        ));
                    }
                    None => return Ok(turns),
                }
            }
            Err(DriverError::Protocol(
                "Codex thread history did not end".to_owned(),
            ))
        })
    }

    fn open<'a>(&'a self, spec: OpenSpec) -> HarnessFuture<'a, Arc<dyn Session>, OpenError> {
        Box::pin(async move {
            // Unsubscribe can enter Codex's native shutdown just as the next
            // message arrives. Only its explicit "closing" refusal is safe
            // to retry: no resume or input was accepted. Every attempt gets
            // a fresh early listener, since thread/closed ends the old one.
            let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
            let mut delay = Duration::from_millis(100);
            loop {
                let result = self.open_once(&spec).await;
                if !resume_is_closing(&spec.mode, &result)
                    || tokio::time::Instant::now() + delay > deadline
                {
                    return result;
                }
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(1));
            }
        })
    }
}

fn resume_is_closing<T>(mode: &OpenMode, result: &Result<T, OpenError>) -> bool {
    let (OpenMode::Resume { session }, Err(OpenError::Driver(DriverError::Rejected(message)))) =
        (mode, result)
    else {
        return false;
    };
    message
        == &format!("thread {session} is closing; retry thread/resume after the thread is closed")
}

/// The turns a `thread/*` response carries, oldest first: the whole thread's,
/// or the latest page of one too long to load whole.
pub(super) fn response_turns(response: &Value) -> Vec<&Value> {
    let turns = |path: &str| response.pointer(path).and_then(Value::as_array);
    match turns("/initialTurnsPage/data") {
        Some(page) => page.iter().rev().collect(),
        None => turns("/thread/turns").into_iter().flatten().collect(),
    }
}

/// The running and latest finished turn a `thread/*` response reports.
fn thread_turns(response: &Value) -> (Option<TurnId>, Option<TurnId>) {
    let mut active = None;
    let mut finished = None;
    for turn in response_turns(response) {
        let Some(id) = turn
            .get("id")
            .and_then(Value::as_str)
            .and_then(|id| TurnId::new(id).ok())
        else {
            continue;
        };
        match turn.get("status").and_then(Value::as_str) {
            Some("inProgress") => active = Some(id),
            Some("completed" | "interrupted" | "failed") => finished = Some(id),
            _ => {}
        }
    }
    (active, finished)
}

struct SessionInner {
    key: SessionKey,
    thread: String,
    hub: EventHub,
    mapper: StdMutex<CodexMapper>,
    turn_sequence: AtomicU64,
    open_boundary: StdMutex<OpenBoundary>,
    model: StdMutex<Option<String>>,
    /// The thread's reasoning effort, from its latest settings (`None`: the
    /// model's default).
    effort: StdMutex<Option<String>>,
    /// The level plan mode doesn't take over; the thread has it again after.
    after_plan: StdMutex<Option<String>>,
    mode: StdMutex<Option<String>>,
    queue: StdMutex<Vec<QueuedInput>>,
    /// Background terminals still running, from `thread/backgroundTerminals/list`.
    terminals: StdMutex<Vec<inline_agent_bridge::harness::ChildRef>>,
    sign_in: Arc<SignIn>,
    connection: Weak<Connection>,
}

#[derive(Default)]
struct OpenBoundary {
    response: Option<u64>,
    closed: Option<u64>,
}

impl SessionInner {
    fn new(connection: &Arc<Connection>, thread: String) -> Result<Arc<Self>, OpenError> {
        let key = SessionKey {
            provider: ProviderId::new("codex").expect("provider id"),
            session: ProviderSessionId::new(thread.clone())
                .map_err(|error| OpenError::Driver(DriverError::Protocol(error.to_string())))?,
        };
        Ok(Arc::new(Self {
            hub: EventHub::new(key.clone(), DEFAULT_HUB_CAPACITY),
            key,
            mapper: StdMutex::new(CodexMapper::for_connection(
                thread.clone(),
                connection.epoch.clone(),
            )),
            turn_sequence: AtomicU64::new(0),
            open_boundary: StdMutex::new(OpenBoundary::default()),
            thread,
            model: StdMutex::new(None),
            effort: StdMutex::new(None),
            after_plan: StdMutex::new(None),
            mode: StdMutex::new(None),
            queue: StdMutex::new(Vec::new()),
            terminals: StdMutex::new(Vec::new()),
            sign_in: connection.sign_in.clone(),
            connection: Arc::downgrade(connection),
        }))
    }

    fn is_working(&self) -> bool {
        let mapper = self.mapper.lock().expect("mapper poisoned");
        mapper.active_turn().is_some() || !mapper.running_children().is_empty()
    }

    fn has_run(&self) -> bool {
        self.mapper.lock().expect("mapper poisoned").has_run()
    }

    fn restore_open_snapshot(&self, response: &Value, response_sequence: u64) {
        let (active, finished) = thread_turns(response);
        let mut mapper = self.mapper.lock().expect("mapper poisoned");
        // Snapshot restoration and notification versions share the mapper
        // lock, so a completion newer than the response cannot be undone.
        if self.turn_sequence.load(Ordering::Acquire) <= response_sequence {
            mapper.restore_turns(active, finished);
        }
        for event in mapper.restore_inputs(response) {
            self.hub.emit(event);
        }
        self.hub.emit(Event::State {
            state: if mapper.active_turn().is_some() {
                RunState::Working
            } else {
                RunState::Idle
            },
        });
    }

    fn defer_close(&self, sequence: u64) -> bool {
        let mut boundary = self.open_boundary.lock().expect("open boundary poisoned");
        if let Some(response) = boundary.response {
            return sequence <= response;
        }
        boundary.closed = Some(sequence);
        true
    }

    fn finish_open(&self, sequence: u64) {
        let closed = {
            let mut boundary = self.open_boundary.lock().expect("open boundary poisoned");
            boundary.response = Some(sequence);
            boundary
                .closed
                .take()
                .is_some_and(|closed| closed > sequence)
        };
        if closed {
            self.emit_all(vec![Event::State {
                state: RunState::Released,
            }]);
        }
    }

    fn emit_all(&self, events: Vec<Event>) {
        for event in events {
            if let Event::Settings { effective } = &event {
                if let Some(model) = &effective.model {
                    *self.model.lock().expect("model poisoned") = Some(model.value.clone());
                }
                // Each settings event is the whole thread's: no effort is
                // the model's default.
                *self.effort.lock().expect("effort poisoned") = effective.effort.clone();
                *self.mode.lock().expect("mode poisoned") = effective.mode.clone();
            }
            if let Event::Queue { entries } = &event {
                *self.queue.lock().expect("queue poisoned") = entries.clone();
            }
            self.sign_in.note(&event);
            let released = matches!(
                event,
                Event::State {
                    state: RunState::Released
                }
            );
            self.hub.emit(event);
            // Stop routing only once Codex confirms the thread unloaded.
            if released && let Some(connection) = self.connection.upgrade() {
                connection.remove_session(self);
            }
        }
    }

    /// Predicts the user's next message after `turn`, like the Codex app's
    /// composer predictions. Silent when the app-server has no
    /// `thread/sample`, the sample fails, or a newer turn started meanwhile.
    async fn suggest_prompt(self: &Arc<Self>, turn: TurnId) {
        let Some(connection) = self.connection.upgrade() else {
            return;
        };
        if !connection
            .availability
            .op(inline_agent_bridge::harness::OpKind::Sample)
            .is_supported()
        {
            return;
        }
        let Ok(response) = connection
            .request(super::suggestion::request(&self.thread, &turn))
            .await
        else {
            return;
        };
        let Some(text) = super::suggestion::parse(&response) else {
            return;
        };
        let current = {
            let mapper = self.mapper.lock().expect("mapper poisoned");
            mapper.active_turn().is_none() && mapper.last_finished_turn() == Some(&turn)
        };
        if current {
            self.emit_all(vec![Event::PromptSuggestion {
                turn: Some(turn),
                text,
            }]);
        }
    }

    /// Lists the thread's running background terminals and reports the ones
    /// that started or ended as child updates.
    async fn refresh_terminals(self: &Arc<Self>) {
        use inline_agent_bridge::harness::{
            ChildId, ChildKind, ChildRef, ChildStatus, ChildUpdate,
        };
        let Some(connection) = self.connection.upgrade() else {
            return;
        };
        let mut running = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..QUEUE_MAX_PAGES {
            let mut params = json!({"threadId": self.thread, "limit": QUEUE_PAGE_SIZE});
            if let Some(cursor) = &cursor {
                params["cursor"] = json!(cursor);
            }
            let Ok(response) = connection
                .request(Request {
                    method: "thread/backgroundTerminals/list",
                    params,
                })
                .await
            else {
                // Older Codex or a failed read: keep what is known.
                return;
            };
            for terminal in response
                .get("data")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let Some(id) = terminal
                    .get("processId")
                    .and_then(Value::as_str)
                    .and_then(|id| ChildId::new(id).ok())
                else {
                    continue;
                };
                running.push((
                    ChildRef {
                        id,
                        kind: ChildKind::BackgroundTask,
                    },
                    terminal
                        .get("command")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    terminal.clone(),
                ));
            }
            cursor = response
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        let previous = std::mem::replace(
            &mut *self.terminals.lock().expect("terminals poisoned"),
            running.iter().map(|(child, _, _)| child.clone()).collect(),
        );
        let mut events = Vec::new();
        for (child, title, native) in &running {
            if !previous.contains(child) {
                events.push(Event::Child {
                    update: ChildUpdate {
                        child: child.clone(),
                        status: ChildStatus::Running,
                        title: title.clone(),
                        accepts_direct_input: false,
                        native: native.clone(),
                    },
                });
            }
        }
        for child in previous {
            if !running.iter().any(|(running, _, _)| *running == child) {
                events.push(Event::Child {
                    update: ChildUpdate {
                        child,
                        status: ChildStatus::Completed,
                        title: None,
                        accepts_direct_input: false,
                        native: Value::Null,
                    },
                });
            }
        }
        self.emit_all(events);
    }

    /// Ends the commands the stopped turn left running: Codex's interrupt ends
    /// only the turn. The ones that ran `before` it, a dev server from an
    /// earlier answer, stay, as do all in a Codex that has no call for it.
    async fn stop_terminals_since(
        self: Arc<Self>,
        before: Vec<inline_agent_bridge::harness::ChildRef>,
    ) {
        use inline_agent_bridge::harness::OpKind;
        let Some(connection) = self.connection.upgrade() else {
            return;
        };
        if !connection.availability.op(OpKind::StopChild).is_supported() {
            return;
        }
        self.refresh_terminals().await;
        let mut started = self.terminals.lock().expect("terminals poisoned").clone();
        started.retain(|terminal| !before.contains(terminal));
        if started.is_empty() {
            return;
        }
        let ended = started.iter().map(|terminal| {
            connection.request(Request {
                method: "thread/backgroundTerminals/terminate",
                params: json!({"threadId": self.thread, "processId": terminal.id.as_str()}),
            })
        });
        for result in futures_util::future::join_all(ended).await {
            if let Err(error) = result {
                log::info!(
                    target: "inline_agent_driver_codex::harness",
                    "phase=terminal_not_stopped error={error}"
                );
            }
        }
        self.refresh_terminals().await;
    }

    /// Lists the whole native queue, every page, and publishes it.
    async fn refresh_queue(self: &Arc<Self>) -> Result<Vec<QueuedInput>, PeerError> {
        let Some(connection) = self.connection.upgrade() else {
            return Err(PeerError::Closed);
        };
        let mut entries = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..QUEUE_MAX_PAGES {
            let mut params = json!({"threadId": self.thread, "limit": QUEUE_PAGE_SIZE});
            if let Some(cursor) = &cursor {
                params["cursor"] = json!(cursor);
            }
            let response = connection
                .request(Request {
                    method: "thread/queue/list",
                    params,
                })
                .await?;
            entries.extend(
                response
                    .get("data")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|entry| {
                        let preview: String = entry
                            .get("input")
                            .and_then(Value::as_array)
                            .map(|parts| {
                                parts
                                    .iter()
                                    .filter_map(|part| part.get("text").and_then(Value::as_str))
                                    .collect::<Vec<_>>()
                                    .join(" ")
                            })
                            .unwrap_or_default()
                            .chars()
                            .take(QUEUE_PREVIEW_CHARS)
                            .collect();
                        Some(QueuedInput {
                            entry: QueueEntryId::new(entry.get("id")?.as_str()?).ok()?,
                            input: entry
                                .get("clientUserMessageId")
                                .and_then(Value::as_str)
                                .and_then(|id| {
                                    id.strip_prefix(super::mapper::CLIENT_MESSAGE_PREFIX)
                                })
                                .and_then(|id| inline_agent_bridge::harness::InputId::new(id).ok()),
                            preview,
                        })
                    }),
            );
            cursor = response
                .get("nextCursor")
                .and_then(Value::as_str)
                .map(str::to_owned);
            if cursor.is_none() {
                self.emit_all(vec![Event::Queue {
                    entries: entries.clone(),
                }]);
                return Ok(entries);
            }
        }
        Err(PeerError::InvalidMessage(
            "the Codex queue has more pages than this bridge reads".to_owned(),
        ))
    }
}

/// Routes every incoming message to the sessions that own its thread.
async fn dispatch(
    connection: Weak<Connection>,
    mut incoming: tokio::sync::mpsc::Receiver<IncomingMessage>,
    host_tools: Arc<StdMutex<Option<HostToolConfiguration>>>,
) {
    while let Some(message) = incoming.recv().await {
        let Some(connection) = connection.upgrade() else {
            return;
        };
        let sessions = connection.open_sessions();
        match message {
            IncomingMessage::Notification {
                method,
                params,
                wire_sequence,
            } => {
                for session in &sessions {
                    if method == "thread/closed"
                        && params.get("threadId").and_then(Value::as_str)
                            == Some(session.thread.as_str())
                        && session.defer_close(wire_sequence)
                    {
                        continue;
                    }
                    let (mapped, turn_runs) = {
                        let mut mapper = session.mapper.lock().expect("mapper poisoned");
                        let mapped = mapper.notification(&method, &params);
                        if mapped
                            .events
                            .iter()
                            .any(|event| matches!(event, Event::Turn { .. }))
                        {
                            session
                                .turn_sequence
                                .store(wire_sequence, Ordering::Release);
                        }
                        (mapped, mapper.active_turn().is_some())
                    };
                    let follow = super::suggestion::turn_to_follow(&mapped.events);
                    session.emit_all(mapped.events);
                    if let Some(turn) = follow {
                        let session = session.clone();
                        tokio::spawn(async move { session.suggest_prompt(turn).await });
                    }
                    if mapped.refresh_queue {
                        let session = session.clone();
                        tokio::spawn(async move {
                            let _ = session.refresh_queue().await;
                        });
                    }
                    // Background terminals can outlive the turn that started
                    // them; list them so live work and release see them. A
                    // command that ends between turns was one of them.
                    let terminals_changed = method == "turn/completed"
                        || (method == "item/completed"
                            && !turn_runs
                            && params.pointer("/item/type").and_then(Value::as_str)
                                == Some("commandExecution"));
                    if terminals_changed
                        && params.get("threadId").and_then(Value::as_str)
                            == Some(session.thread.as_str())
                    {
                        let session = session.clone();
                        tokio::spawn(async move { session.refresh_terminals().await });
                    }
                }
            }
            IncomingMessage::ServerRequest {
                id, method, params, ..
            } => {
                let mut handled = false;
                for session in &sessions {
                    let mapped = session
                        .mapper
                        .lock()
                        .expect("mapper poisoned")
                        .server_request(&id, &method, &params);
                    match mapped {
                        RequestMapped::NotMine => continue,
                        RequestMapped::Interaction(events) => session.emit_all(events),
                        RequestMapped::Reply { result, events } => {
                            session.emit_all(events);
                            let _ = match result {
                                Ok(result) => connection.peer.respond(id.clone(), result).await,
                                Err((code, message)) => {
                                    connection
                                        .peer
                                        .respond_error(id.clone(), code, &message)
                                        .await
                                }
                            };
                        }
                        RequestMapped::HostTool => {
                            let configuration =
                                host_tools.lock().expect("host tools poisoned").clone();
                            let peer = connection.peer.clone();
                            let (id, params) = (id.clone(), params.clone());
                            tokio::spawn(async move {
                                let result = match configuration {
                                    Some(configuration) => {
                                        call_host_tool(configuration, &params).await
                                    }
                                    None => HostToolResult::failure(
                                        "Inline tools are unavailable for this session.",
                                    ),
                                };
                                let _ = peer
                                    .respond(
                                        id,
                                        json!({
                                            "contentItems": [{"type": "inputText", "text": result.content}],
                                            "success": result.success,
                                        }),
                                    )
                                    .await;
                            });
                        }
                    }
                    handled = true;
                    break;
                }
                if !handled {
                    let reply = match method.as_str() {
                        "currentTime/read" => {
                            let now = std::time::SystemTime::now()
                                .duration_since(std::time::UNIX_EPOCH)
                                .map_or(0, |elapsed| elapsed.as_secs());
                            connection
                                .peer
                                .respond(id, json!({"currentTime": now}))
                                .await
                        }
                        _ => {
                            // Codex reads the error as a refusal. A request from a
                            // thread no session knows (a sub-agent Inline has not
                            // seen yet) says so where the work is, when there is
                            // one place it can be: not a thread without a turn.
                            let mut places = sessions
                                .iter()
                                .filter(|session| sessions.len() == 1 || session.has_run());
                            if let (Some(session), None) = (places.next(), places.next())
                                && let Some(notice) =
                                    super::mapper::unowned_request_notice(&method, &params)
                            {
                                session.emit_all(vec![notice]);
                            }
                            connection
                                .peer
                                .respond_error(id, -32601, "not supported by Inline")
                                .await
                        }
                    };
                    let _ = reply;
                }
            }
        }
    }
    // The connection ended (the process exited or the peer closed): every
    // pending interaction is gone with it, and a running turn can no longer
    // finish, so it completes as `ConnectionLost` instead of staying working.
    if let Some(connection) = connection.upgrade() {
        log::warn!(
            target: "inline_agent_driver_codex::harness",
            "phase=connection_lost process_exited={}",
            connection.control.is_finished()
        );
        for session in connection.open_sessions() {
            let events = session
                .mapper
                .lock()
                .expect("mapper poisoned")
                .connection_lost();
            session.emit_all(events);
            // Offline, as Claude reports its exit: the bridge lets the
            // session go and a later input opens it on a new app-server.
            session.emit_all(vec![Event::State {
                state: RunState::Offline,
            }]);
        }
        // A peer that failed closed leaves a live process nobody can talk to.
        if !connection.control.is_finished() {
            let _ = connection.control.shutdown().await;
        }
    }
}

/// One Codex thread held by this bridge.
pub struct CodexSession {
    inner: Arc<SessionInner>,
    connection: Arc<Connection>,
}

impl Session for CodexSession {
    fn key(&self) -> &SessionKey {
        &self.inner.key
    }

    fn availability(&self) -> AvailabilityMatrix {
        self.connection.availability.clone()
    }

    fn events(&self) -> EventStream {
        self.inner.hub.subscribe()
    }

    fn has_ended(&self) -> bool {
        self.connection.closed()
    }

    fn send<'a>(&'a self, input: Input) -> HarnessFuture<'a, InputReceipt, SendError> {
        Box::pin(async move {
            let availability = self.connection.availability.delivery(input.delivery.kind());
            if !availability.is_supported() {
                return Err(SendError::Unavailable(availability));
            }
            let active = self
                .inner
                .mapper
                .lock()
                .expect("mapper poisoned")
                .active_turn()
                .cloned();
            match (&input.delivery, &active) {
                (Delivery::Turn, Some(active)) => {
                    return Err(SendError::Busy {
                        active: active.clone(),
                    });
                }
                (Delivery::Steer { expected_turn, .. }, active)
                    if active.as_ref() != Some(expected_turn) =>
                {
                    return Err(SendError::TurnMismatch {
                        active: active.clone(),
                    });
                }
                _ => {}
            }
            let (note, request) = input_request(&self.inner.thread, &input);
            if let Some(note) = note {
                self.connection.request(note).await.map_err(send_error)?;
            }
            let response = match self.connection.request_with_error_data(request).await {
                Ok(response) => response,
                Err(refused) => return self.refused(input, refused).await,
            };
            let disposition = match &input.delivery {
                Delivery::Turn => {
                    let turn = response
                        .pointer("/turn/id")
                        .and_then(Value::as_str)
                        .and_then(|turn| TurnId::new(turn).ok())
                        .ok_or_else(|| {
                            SendError::Unknown("turn/start returned no turn id".to_owned())
                        })?;
                    let lost = self
                        .inner
                        .mapper
                        .lock()
                        .expect("mapper poisoned")
                        .turn_started_by_request(turn.clone());
                    self.inner.emit_all(lost);
                    InputDisposition::Started { turn }
                }
                Delivery::Steer { expected_turn, .. } => {
                    let turn = response
                        .get("turnId")
                        .and_then(Value::as_str)
                        .and_then(|turn| TurnId::new(turn).ok())
                        .unwrap_or_else(|| expected_turn.clone());
                    let unread = self
                        .inner
                        .mapper
                        .lock()
                        .expect("mapper poisoned")
                        .steered(turn.clone(), input.id.clone());
                    self.inner.emit_all(unread);
                    InputDisposition::Steered { turn }
                }
                Delivery::Queue => InputDisposition::Queued {
                    entry: response
                        .pointer("/queuedSubmission/id")
                        .and_then(Value::as_str)
                        .and_then(|id| QueueEntryId::new(id).ok()),
                },
                Delivery::Passive => InputDisposition::Absorbed,
            };
            Ok(InputReceipt {
                input: input.id,
                disposition,
                native: response,
                acceptance: inline_agent_bridge::harness::Acceptance::Accepted,
            })
        })
    }

    fn control<'a>(&'a self, op: Op) -> HarnessFuture<'a, OpOutcome, OpError> {
        Box::pin(async move {
            let availability = self.connection.availability.op(op.kind());
            if !availability.is_supported() {
                return Err(OpError::Unavailable(availability));
            }
            if let Op::Answer {
                interaction,
                response,
                by,
            } = &op
            {
                let plan = self.inner.mapper.lock().expect("mapper poisoned").answer(
                    interaction,
                    response,
                    *by,
                )?;
                return match plan {
                    AnswerPlan::Respond {
                        rpc_id,
                        result,
                        events,
                        follow_up,
                    } => {
                        self.connection
                            .peer
                            .respond(rpc_id, result)
                            .await
                            .map_err(op_error)?;
                        self.inner.emit_all(events);
                        Ok(OpOutcome::Accepted {
                            native: follow_up
                                .map_or(Value::Null, |text| json!({"follow_up": text})),
                        })
                    }
                    AnswerPlan::SendInput { text, events } => {
                        self.inner.emit_all(events);
                        Ok(OpOutcome::Accepted {
                            native: if text.is_empty() {
                                Value::Null
                            } else {
                                json!({"follow_up": text})
                            },
                        })
                    }
                };
            }
            if let Op::Queue {
                action: action @ (QueueOp::Reorder { .. } | QueueOp::Clear),
            } = &op
            {
                return self.edit_queue(action).await;
            }
            let (active, last_finished, child) = {
                let mapper = self.inner.mapper.lock().expect("mapper poisoned");
                let child = match &op {
                    Op::StopChild { child } => mapper.child_turn(child).cloned(),
                    _ => None,
                };
                (
                    mapper.active_turn().cloned(),
                    mapper.last_finished_turn().cloned(),
                    child,
                )
            };
            if let Op::StopChild { child: stopped } = &op
                && stopped.kind == ChildKind::Subagent
                && child.is_none()
            {
                // It finished on its own.
                return Ok(OpOutcome::Accepted {
                    native: Value::Null,
                });
            }
            let model = self.inner.model.lock().expect("model poisoned").clone();
            let effort = self.inner.effort.lock().expect("effort poisoned").clone();
            let mode = self.inner.mode.lock().expect("mode poisoned").clone();
            let kept = self.inner.after_plan.lock().expect("plan poisoned").clone();
            let mut op = op;
            let later = level_in_settings(&mut op, mode.as_deref());
            let (effort, after_plan) = match &op {
                Op::Mode { mode } => level_in_mode(mode.as_str(), effort, kept),
                _ if later.is_some() => (effort, later),
                // Someone picked another: that one stays.
                Op::Settings { change, .. } if change.effort.is_some() => (effort, None),
                _ => (effort, kept),
            };
            let request = op_request(
                &self.inner.thread,
                TurnFacts {
                    active: active.as_ref(),
                    last_finished: last_finished.as_ref(),
                    child: child.as_ref(),
                    mode: mode.as_deref(),
                },
                model.as_deref(),
                effort.as_deref(),
                &op,
            );
            let terminals = &self.inner.terminals;
            let before = terminals.lock().expect("terminals poisoned").clone();
            let response = match request {
                Ok(request) => self.connection.request(request).await.map_err(op_error),
                Err(error) => Err(error),
            };
            if response.is_ok() {
                *self.inner.after_plan.lock().expect("plan poisoned") = after_plan;
            }
            // After the parent, which can start more until it ends, and even
            // when it had already ended.
            if matches!(op, Op::Interrupt { .. }) {
                self.interrupt_sub_agents().await;
                // Codex answers once the turn has ended, so what it started is
                // all there to list. The Stop doesn't wait for it.
                if response.is_ok() {
                    let session = self.inner.clone();
                    tokio::spawn(async move { session.stop_terminals_since(before).await });
                }
            }
            if let Op::StopChild { child } = &op {
                match child.kind {
                    ChildKind::Subagent if finished_before_interrupt(&response) => {
                        return Ok(OpOutcome::Accepted {
                            native: Value::Null,
                        });
                    }
                    ChildKind::BackgroundTask if response.is_ok() => {
                        let session = self.inner.clone();
                        tokio::spawn(async move { session.refresh_terminals().await });
                    }
                    _ => {}
                }
            }
            let response = response?;
            // `deleted: false`: the entry ran or was taken before the delete.
            if let Op::Queue {
                action: QueueOp::Remove { .. },
            } = op
                && response.get("deleted").and_then(Value::as_bool) == Some(false)
            {
                return Err(OpError::NotQueued);
            }
            if matches!(op, Op::Compact | Op::Review { .. })
                && let Some(turn) = response
                    .pointer("/turn/id")
                    .and_then(Value::as_str)
                    .and_then(|turn| TurnId::new(turn).ok())
            {
                return Ok(OpOutcome::TurnStarted { turn });
            }
            if let Op::Sample { .. } = op
                && let Some(text) = response.get("text").and_then(Value::as_str)
            {
                return Ok(OpOutcome::Sampled {
                    text: text.to_owned(),
                });
            }
            Ok(OpOutcome::Accepted { native: response })
        })
    }

    fn unavailable_mcp_servers(&self) -> Vec<UnavailableMcpServer> {
        self.inner
            .mapper
            .lock()
            .expect("mapper poisoned")
            .unavailable_mcp_servers()
    }

    fn reopen_first(&self) -> bool {
        self.inner.sign_in.is_outdated() && !self.inner.is_working()
    }

    fn live_work(&self) -> LiveWork {
        let mapper = self.inner.mapper.lock().expect("mapper poisoned");
        LiveWork {
            turn: mapper.active_turn().cloned(),
            children: mapper
                .running_children()
                .into_iter()
                .chain(
                    self.inner
                        .terminals
                        .lock()
                        .expect("terminals poisoned")
                        .iter()
                        .cloned(),
                )
                .collect(),
            interactions: mapper.pending_interactions(),
            queued: self.inner.queue.lock().expect("queue poisoned").clone(),
            wakeups: Vec::new(),
        }
    }

    fn release<'a>(&'a self) -> HarnessFuture<'a, Released, OpError> {
        Box::pin(async move {
            self.connection
                .request(Request {
                    method: "thread/unsubscribe",
                    params: json!({"threadId": self.inner.thread}),
                })
                .await
                .map_err(op_error)?;
            let events = self
                .inner
                .mapper
                .lock()
                .expect("mapper poisoned")
                .cancel_all();
            self.inner.emit_all(events);
            // The thread stays loaded through Codex's grace period; the stream
            // reports `Released` when `thread/closed` arrives.
            self.inner.emit_all(vec![Event::State {
                state: RunState::Releasing,
            }]);
            Ok(Released {
                key: self.inner.key.clone(),
                outcome: ReleaseOutcome::Unsubscribed,
            })
        })
    }
}

impl CodexSession {
    /// Codex runs a sub-agent as a thread of its own, which goes on when only
    /// its parent is interrupted.
    async fn interrupt_sub_agents(&self) {
        let requests: Vec<_> = {
            let mapper = self.inner.mapper.lock().expect("mapper poisoned");
            mapper
                .running_children()
                .iter()
                .filter_map(|child| {
                    let turn = mapper.child_turn(child)?;
                    Some(super::delivery::interrupt(child.id.as_str(), turn))
                })
                .collect()
        };
        futures_util::future::join_all(requests.into_iter().map(|request| async move {
            if let Err(error) = self.connection.request(request).await {
                // Usually it finished on its own just now.
                log::info!(
                    target: "inline_agent_driver_codex::harness",
                    "phase=sub_agent_not_stopped error={error}"
                );
            }
        }))
        .await;
    }

    /// A refused delivery. Codex's answer to a steer is newer than the
    /// notifications still being mapped, so the running turn follows it, and
    /// the bridge retries: a new turn when none runs, a steer into the one
    /// that does. A review or compaction takes no steering: the input waits
    /// in the bridge, as Codex keeps what is in its own queue there after a
    /// Stop.
    async fn refused(&self, input: Input, refused: RoutedError) -> Result<InputReceipt, SendError> {
        let refusal = steer_refusal(&refused);
        match (refusal, &input.delivery) {
            (Some(SteerRefusal::NotSteerable), Delivery::Turn | Delivery::Steer { .. }) => {
                let active = match &input.delivery {
                    Delivery::Steer { expected_turn, .. } => Some(expected_turn.clone()),
                    // It began this moment, and Codex is about to name it.
                    _ => self.next_turn().await,
                };
                Err(match active {
                    Some(active) => SendError::Busy { active },
                    None => send_error(refused.error),
                })
            }
            (Some(SteerRefusal::NoActiveTurn), Delivery::Steer { expected_turn, .. }) => {
                self.inner
                    .mapper
                    .lock()
                    .expect("mapper poisoned")
                    .steer_refused(expected_turn, None);
                Err(SendError::TurnMismatch { active: None })
            }
            (Some(SteerRefusal::OtherTurn(running)), Delivery::Steer { expected_turn, .. }) => {
                self.inner
                    .mapper
                    .lock()
                    .expect("mapper poisoned")
                    .steer_refused(expected_turn, running.clone());
                Err(SendError::TurnMismatch { active: running })
            }
            _ => Err(send_error(refused.error)),
        }
    }

    /// The turn Codex says runs, waiting a moment for it to say so.
    async fn next_turn(&self) -> Option<TurnId> {
        let named = async {
            loop {
                let active = {
                    let mapper = self.inner.mapper.lock().expect("mapper poisoned");
                    mapper.active_turn().cloned()
                };
                match active {
                    Some(active) => return active,
                    None => tokio::time::sleep(Duration::from_millis(20)).await,
                }
            }
        };
        tokio::time::timeout(NEXT_TURN_WAIT, named).await.ok()
    }

    async fn edit_queue(&self, action: &QueueOp) -> Result<OpOutcome, OpError> {
        let entries = self.inner.refresh_queue().await.map_err(op_error)?;
        match action {
            QueueOp::Clear => {
                for entry in &entries {
                    self.connection
                        .request(Request {
                            method: "thread/queue/delete",
                            params: json!({"threadId": self.inner.thread, "queuedSubmissionId": entry.entry.as_str()}),
                        })
                        .await
                        .map_err(op_error)?;
                }
                // Only the entries listed are deleted; input that arrived since
                // stays queued. Confirm none of the listed ones remain.
                let remaining = self.inner.refresh_queue().await.map_err(op_error)?;
                if remaining
                    .iter()
                    .any(|queued| entries.iter().any(|entry| entry.entry == queued.entry))
                {
                    return Err(OpError::Rejected(
                        "Codex kept some queued input after clearing".to_owned(),
                    ));
                }
            }
            QueueOp::Reorder { entry, position } => {
                let mut ids: Vec<String> = entries
                    .iter()
                    .map(|queued| queued.entry.as_str().to_owned())
                    .filter(|id| id != entry.as_str())
                    .collect();
                let position = (*position as usize).min(ids.len());
                ids.insert(position, entry.as_str().to_owned());
                self.connection
                    .request(Request {
                        method: "thread/queue/reorder",
                        params: json!({"threadId": self.inner.thread, "queuedSubmissionIds": ids}),
                    })
                    .await
                    .map_err(op_error)?;
            }
            _ => {}
        }
        Ok(OpOutcome::accepted())
    }
}

fn text(value: Option<&Value>) -> Option<String> {
    value?
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

fn driver_error(error: PeerError) -> OpenError {
    OpenError::Driver(peer_to_driver(error))
}

/// Runs one of Inline's tools for the agent.
async fn call_host_tool(configuration: HostToolConfiguration, params: &Value) -> HostToolResult {
    let Some(call_id) = params.get("callId").and_then(Value::as_str) else {
        return HostToolResult::failure("Inline tool call is missing callId.");
    };
    let Some(session_id) = params.get("threadId").and_then(Value::as_str) else {
        return HostToolResult::failure("Inline tool call is missing threadId.");
    };
    let Some(turn_id) = params.get("turnId").and_then(Value::as_str) else {
        return HostToolResult::failure("Inline tool call is missing turnId.");
    };
    let Some(tool_name) = params.get("tool").and_then(Value::as_str) else {
        return HostToolResult::failure("Inline tool call is missing tool.");
    };
    if !configuration
        .specs
        .iter()
        .any(|tool| tool.name == tool_name)
    {
        return HostToolResult::failure("Unknown Inline tool.");
    }
    let Ok(session_id) = ProviderSessionId::new(session_id) else {
        return HostToolResult::failure("Inline tool call has an invalid threadId.");
    };
    let Ok(turn_id) = TurnId::new(turn_id) else {
        return HostToolResult::failure("Inline tool call has an invalid turnId.");
    };
    let arguments = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let encoded_len = serde_json::to_vec(&arguments).map_or(usize::MAX, |value| value.len());
    if !arguments.is_object() || encoded_len > 32 * 1024 {
        return HostToolResult::failure("Inline tool arguments are invalid or too large.");
    }
    let result = tokio::time::timeout(
        Duration::from_secs(20),
        configuration.handler.call(HostToolCall {
            call_id: call_id.to_string(),
            session_id,
            turn_id,
            tool_name: tool_name.to_string(),
            arguments,
        }),
    )
    .await;
    match result {
        Ok(mut result) => {
            result.content = result.content.chars().take(16_000).collect();
            result
        }
        Err(_) => HostToolResult::failure("Inline tool call timed out."),
    }
}

/// Codex's refusal for a thread id it does not have.
fn is_missing_thread(error: &crate::peer::RemoteError) -> bool {
    let message = error.message.to_ascii_lowercase();
    message.contains("not found")
        || message.contains("no rollout")
        || message.contains("invalid thread")
}

async fn read_whole_thread(
    connection: &Connection,
    session: &ProviderSessionId,
) -> Result<Vec<inline_agent_bridge::harness::HistoryTurn>, DriverError> {
    let response = connection
        .request(Request {
            method: "thread/read",
            params: json!({"threadId": session.as_str(), "includeTurns": true}),
        })
        .await
        .map_err(|error| match error {
            PeerError::Remote(error) if is_missing_thread(&error) => {
                DriverError::InvalidSession(error.message)
            }
            other => peer_to_driver(other),
        })?;
    Ok(response
        .get("thread")
        .and_then(|thread| thread.get("turns"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(super::history::turn)
        .collect())
}

fn peer_to_driver(error: PeerError) -> DriverError {
    match error {
        PeerError::Remote(remote) => DriverError::Rejected(remote.message),
        PeerError::Closed => DriverError::ProcessExited("Codex app-server closed".to_owned()),
        PeerError::Timeout(method) => DriverError::Transient(format!("{method} timed out")),
        other => DriverError::Protocol(other.to_string()),
    }
}

fn open_to_driver(error: OpenError) -> DriverError {
    match error {
        OpenError::Driver(error) => error,
        other => DriverError::Unavailable(other.to_string()),
    }
}

fn open_error(error: PeerError) -> OpenError {
    if let PeerError::Remote(remote) = &error {
        let message = remote.message.to_ascii_lowercase();
        // "thread … already has an active writer": another Codex has it open.
        if ["active writer", "live local writer", "conflict"]
            .iter()
            .any(|held| message.contains(held))
        {
            return OpenError::HeldElsewhere(inline_agent_bridge::harness::HeldBy {
                surface: inline_agent_bridge::harness::HeldSurface::Unknown,
                detail: None,
            });
        }
        // Only the thread: a missing model provider or project is "not found"
        // too, and a session that is gone gives way to a new one.
        if message.contains("no rollout found") || message.contains("thread not found") {
            return OpenError::NotFound;
        }
    }
    OpenError::Driver(peer_to_driver(error))
}

/// A random id for one app-server process (see [`Connection::epoch`]).
fn connection_epoch() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..8].to_owned()
}

/// Why Codex refused a steer (or the steer half of `turn/start`), when the
/// bridge can do better than report it.
#[derive(Debug, PartialEq)]
enum SteerRefusal {
    /// The turn ended, or is ending, before the steer reached it.
    NoActiveTurn,
    /// Another turn runs (the one Codex named, when it did).
    OtherTurn(Option<TurnId>),
    /// A review or compaction runs; it takes no steering.
    NotSteerable,
}

/// Reads a refusal: `codexErrorInfo` in the error's data first, then Codex's
/// messages (`turn_processor.rs`), which older versions send alone.
fn steer_refusal(refused: &RoutedError) -> Option<SteerRefusal> {
    let PeerError::Remote(remote) = &refused.error else {
        return None;
    };
    let info = refused
        .data
        .as_ref()
        .and_then(|data| data.get("codexErrorInfo"))
        .and_then(|info| {
            info.as_str()
                .or_else(|| info.as_object()?.keys().next().map(String::as_str))
        });
    if info == Some("activeTurnNotSteerable") {
        return Some(SteerRefusal::NotSteerable);
    }
    let message = remote.message.to_ascii_lowercase();
    // "cannot steer a review turn" / "cannot steer a compact turn"; a
    // refused `turn/start` reports `ActiveTurnNotSteerable { .. }` in text.
    if message.starts_with("cannot steer a ") || message.contains("activeturnnotsteerable") {
        return Some(SteerRefusal::NotSteerable);
    }
    if message.contains("no active turn to steer") {
        return Some(SteerRefusal::NoActiveTurn);
    }
    // "expected active turn id `x` but found `y`"
    if message.contains("expected") && message.contains("turn") {
        let running = remote
            .message
            .split("but found `")
            .nth(1)
            .and_then(|rest| rest.split('`').next())
            .and_then(|turn| TurnId::new(turn).ok());
        return Some(SteerRefusal::OtherTurn(running));
    }
    None
}

/// A request lost in flight may or may not have been applied: never retried.
fn send_error(error: PeerError) -> SendError {
    match error {
        PeerError::Remote(remote) => {
            let message = remote.message.to_ascii_lowercase();
            if message.contains("expected") && message.contains("turn") {
                SendError::TurnMismatch { active: None }
            } else {
                SendError::Rejected(remote.message)
            }
        }
        PeerError::Closed | PeerError::Timeout(_) | PeerError::Io(_) => {
            SendError::Unknown(error.to_string())
        }
        other => SendError::Driver(peer_to_driver(other)),
    }
}

/// Codex refused an interrupt because the turn had just ended.
fn finished_before_interrupt(response: &Result<Value, OpError>) -> bool {
    matches!(response, Err(OpError::Rejected(message)) if message == "no active turn to interrupt")
}

fn op_error(error: PeerError) -> OpError {
    match error {
        PeerError::Remote(remote) => OpError::Rejected(remote.message),
        PeerError::Closed | PeerError::Timeout(_) | PeerError::Io(_) => {
            OpError::Unknown(error.to_string())
        }
        other => OpError::Driver(peer_to_driver(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_agent_bridge::TurnOutcome;

    #[test]
    fn only_a_missing_thread_is_a_session_that_is_gone() {
        let opened = |message: &str| {
            open_error(PeerError::Remote(crate::peer::RemoteError {
                code: Some(-32600),
                message: message.into(),
            }))
        };
        for gone in [
            "no rollout found for thread id 0199",
            "thread not found: 0199",
        ] {
            assert_eq!(opened(gone), OpenError::NotFound);
        }
        for other in ["Model provider `work` not found", "project not found: 7"] {
            assert!(matches!(opened(other), OpenError::Driver(_)), "{other}");
        }
    }

    #[cfg(unix)]
    fn scripted_harness(closing: bool) -> (tempfile::TempDir, CodexHarness) {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let executable = dir.path().join("codex");
        let script = r#"#!/bin/bash
[[ "$*" == "app-server" ]] || exit 1
attempt=0
while IFS= read -r request; do
  [[ "$request" == *'"id":'* ]] || continue
  printf '%s\n' "$request" >> "$0.requests"
  id=${request#*'"id":'}
  id=${id%%[!0-9]*}
  case "$request" in
    *'"method":"initialize"'*)
      printf '{"id":%s,"result":{"userAgent":"codex_app_server/0.166.0"}}\n' "$id" ;;
    *'"method":"thread/resume"'*)
      attempt=$((attempt+1))
      if [[ $attempt == 1 ]]; then
        printf '{"id":%s,"error":{"code":-32600,"message":"REJECTION"}}\n' "$id"
        printf '%s\n' '{"method":"thread/closed","params":{"threadId":"thread-1"}}'
      else
        printf '{"id":%s,"result":{"thread":{"id":"thread-1","turns":[]},"model":"test-model","cwd":"/work"}}\n' "$id"
      fi ;;
    *'"method":"test/event"'*)
      printf '{"id":%s,"result":{}}\n' "$id"
      printf '%s\n' '{"method":"thread/name/updated","params":{"threadId":"thread-1","threadName":"still routed"}}' ;;
    *'"method":"test/complete"'*)
      printf '%s\n' '{"method":"turn/started","params":{"threadId":"thread-1","turn":{"id":"turn-live","status":"inProgress"}}}'
      printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thread-1","turn":{"id":"turn-live","status":"completed"}}}'
      printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"thread/start"'*)
      printf '{"id":%s,"result":{"thread":{"id":"thread-2","turns":[]},"model":"test-model","cwd":"/work"}}\n' "$id" ;;
    *'"method":"test/ask"'*)
      printf '%s\n' '{"id":900,"method":"item/commandExecution/requestApproval","params":{"threadId":"thread-unseen"}}'
      printf '{"id":%s,"result":{}}\n' "$id" ;;
    *) printf '{"id":%s,"result":{"data":[]}}\n' "$id" ;;
  esac
done
"#;
        let message = if closing {
            "thread thread-1 is closing; retry thread/resume after the thread is closed"
        } else {
            "model is unavailable"
        };
        std::fs::write(&executable, script.replace("REJECTION", message)).unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700)).unwrap();
        let harness = CodexHarness::new(CodexHarnessConfig {
            launch: CodexLaunchConfig {
                executable,
                ..Default::default()
            },
            source: ExecutableSource::User,
            pinned_sha256: None,
            bridge_version: "test".into(),
            cache_root: dir.path().join("cache"),
        });
        (dir, harness)
    }

    fn resume_spec() -> OpenSpec {
        OpenSpec {
            mode: OpenMode::Resume {
                session: ProviderSessionId::new("thread-1").unwrap(),
            },
            folder: "/work".into(),
            settings: Default::default(),
            instructions: None,
            title: None,
            after: None,
            output_mode: Default::default(),
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn closing_resume_retries_without_sending_input_and_keeps_event_routing() {
        use futures_util::StreamExt;
        for late_close in [false, true] {
            let (dir, harness) = scripted_harness(true);
            if late_close {
                let executable = &harness.config.launch.executable;
                let script = std::fs::read_to_string(executable).unwrap();
                let close = "        printf '%s\\n' '{\"method\":\"thread/closed\",\"params\":{\"threadId\":\"thread-1\"}}'\n";
                let script = script
                    .replace(close, "")
                    .replace("      else\n", &format!("      else\n{close}"));
                std::fs::write(executable, script).unwrap();
            }
            let session = tokio::time::timeout(Duration::from_secs(3), harness.open(resume_spec()))
                .await
                .unwrap()
                .unwrap();
            let mut events = session.events();
            let connection = harness.connection().await.unwrap();
            connection
                .request(Request {
                    method: "test/event",
                    params: json!({}),
                })
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(2), async {
                while let Some(envelope) = events.next().await {
                    let event = envelope.event;
                    assert!(!matches!(
                        event,
                        Event::State {
                            state: RunState::Released
                        }
                    ));
                    if matches!(event, Event::Renamed { title } if title == "still routed") {
                        return;
                    }
                }
                panic!("resumed event stream ended");
            })
            .await
            .unwrap();
            let requests = std::fs::read_to_string(dir.path().join("codex.requests")).unwrap();
            assert_eq!(requests.matches("\"method\":\"thread/resume\"").count(), 2);
            assert!(!requests.contains("\"method\":\"turn/start\""));
            connection.control.shutdown().await.unwrap();
        }
    }

    /// A thread that waits for its first message isn't where a request from
    /// an unseen sub-agent can come from.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_unused_thread_does_not_hide_where_a_request_was_declined() {
        use futures_util::StreamExt;
        let (_dir, harness) = scripted_harness(true);
        let session = harness.open(resume_spec()).await.unwrap();
        let unused = harness
            .open(OpenSpec {
                mode: OpenMode::Start,
                ..resume_spec()
            })
            .await
            .unwrap();
        let connection = harness.connection().await.unwrap();
        let mut events = session.events();
        for method in ["test/complete", "test/ask"] {
            let params = json!({});
            connection
                .request(Request { method, params })
                .await
                .unwrap();
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(event) = events.next().await {
                if matches!(event.event, Event::Notice(notice) if notice.code == "Request declined")
                {
                    return;
                }
            }
            panic!("the event stream ended");
        })
        .await
        .expect("the chat didn't hear of it");
        drop(unused);
        connection.control.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_completion_newer_than_the_resume_snapshot_is_not_undone() {
        use futures_util::StreamExt;
        let (_dir, harness) = scripted_harness(true);
        let session = harness.open(resume_spec()).await.unwrap();
        let connection = harness.connection().await.unwrap();
        let inner = connection
            .sessions
            .lock()
            .unwrap()
            .get("thread-1")
            .unwrap()
            .upgrade()
            .unwrap();
        let response_sequence = inner.open_boundary.lock().unwrap().response.unwrap();
        let mut events = session.events();
        connection
            .request(Request {
                method: "test/complete",
                params: json!({}),
            })
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while let Some(event) = events.next().await {
                if matches!(
                    event.event,
                    Event::Turn {
                        phase: inline_agent_bridge::harness::TurnPhase::Completed { .. },
                        ..
                    }
                ) {
                    return;
                }
            }
            panic!("completion missing");
        })
        .await
        .unwrap();
        inner.restore_open_snapshot(
            &json!({"thread":{"turns":[{"id":"turn-live","status":"inProgress"}]}}),
            response_sequence,
        );
        assert!(inner.mapper.lock().unwrap().active_turn().is_none());
        connection.control.shutdown().await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn permanent_resume_rejection_is_not_retried() {
        let (dir, harness) = scripted_harness(false);
        assert!(matches!(harness.open(resume_spec()).await,
            Err(OpenError::Driver(DriverError::Rejected(message))) if message == "model is unavailable"));
        let requests = std::fs::read_to_string(dir.path().join("codex.requests")).unwrap();
        assert_eq!(requests.matches("\"method\":\"thread/resume\"").count(), 1);
        harness
            .connection()
            .await
            .unwrap()
            .control
            .shutdown()
            .await
            .unwrap();
    }

    #[test]
    fn the_default_is_the_model_and_level_set_for_codex() {
        let model = |value: &str, is_default| DriverModelOption {
            value: value.to_owned(),
            label: value.to_owned(),
            description: None,
            reasoning: ["low", "ultra"]
                .map(|level| DriverSettingOption {
                    value: level.to_owned(),
                    label: level.to_owned(),
                    description: None,
                    disabled: false,
                })
                .to_vec(),
            default_reasoning: Some("low".to_owned()),
            is_default,
        };
        for (config, own, level) in [
            (serde_json::json!({}), "astra", Some("low")),
            (
                serde_json::json!({"model": null, "model_reasoning_effort": "ultra"}),
                "astra",
                Some("ultra"),
            ),
            (
                serde_json::json!({"model": "sol", "model_reasoning_effort": "ultra"}),
                "sol",
                Some("ultra"),
            ),
            // One that Codex doesn't list, and a level it lists nowhere.
            (
                serde_json::json!({"model": "mine", "model_reasoning_effort": "ultra"}),
                "mine",
                Some("ultra"),
            ),
            (
                serde_json::json!({"model": "mine", "model_reasoning_effort": "odd"}),
                "mine",
                None,
            ),
        ] {
            let mut models = vec![model("astra", true), model("sol", false)];
            mark_own(&mut models, &serde_json::json!({ "config": config }));
            let mut defaults = models.iter().filter(|model| model.is_default);
            let default = defaults.next().unwrap();
            assert_eq!(default.value, own);
            assert_eq!(default.default_reasoning.as_deref(), level);
            assert_eq!(default.reasoning, model("any", false).reasoning);
            assert!(defaults.next().is_none());
        }
    }

    #[test]
    fn skill_options_keep_enabled_skills_once() {
        let options = skill_options(&serde_json::json!({"data": [
            {"cwd": "/a", "errors": [], "skills": [
                {"name": "fix-ci", "description": "Fixes CI", "enabled": true, "path": "/s", "scope": "user",
                 "interface": {"displayName": "Fix CI"}},
                {"name": "off", "description": "Disabled", "enabled": false, "path": "/o", "scope": "user"},
            ]},
            {"cwd": "/b", "errors": [], "skills": [
                {"name": "fix-ci", "description": "Again", "enabled": true, "path": "/s2", "scope": "repo"},
                {"name": "plain", "description": "", "enabled": true, "path": "/p", "scope": "repo"},
            ]},
        ]}));
        let summary = options
            .iter()
            .map(|option| {
                (
                    option.value.as_str(),
                    option.label.as_str(),
                    option.description.as_deref(),
                )
            })
            .collect::<Vec<_>>();
        assert_eq!(
            summary,
            [
                ("fix-ci", "Fix CI", Some("Fixes CI")),
                ("plain", "plain", None)
            ]
        );
    }

    #[test]
    fn a_project_lists_each_root_under_its_name() {
        let project = |name: &str, roots: &[&str]| crate::protocol::CodexProject {
            name: name.to_owned(),
            roots: roots
                .iter()
                .map(|path| crate::protocol::CodexProjectRoot { path: path.into() })
                .collect(),
        };
        let labels = |project| {
            project_roots(project)
                .into_iter()
                .map(|folder| (folder.path.display().to_string(), folder.label))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            labels(project("Inline", &["/work/inline"])),
            [("/work/inline".to_owned(), "Inline".to_owned())]
        );
        assert_eq!(
            labels(project("Site", &["/work/web", "/work/api", "relative"])),
            [
                ("/work/web".to_owned(), "Site · web".to_owned()),
                ("/work/api".to_owned(), "Site · api".to_owned()),
            ]
        );
        assert_eq!(
            labels(project(" ", &["/work/scratch"])),
            [("/work/scratch".to_owned(), "scratch".to_owned())]
        );
        let page: crate::protocol::ProjectListResponse = serde_json::from_value(json!({
            "data": [{"id": "p1", "name": "Inline", "createdAt": 1, "updatedAt": 1,
                "position": 0, "metadata": {}, "roots": [{"path": "/work/inline"}]}],
            "nextCursor": null
        }))
        .unwrap();
        assert_eq!(page.data[0].name, "Inline");
    }

    /// A scripted stand-in for `codex app-server`: answers `initialize`,
    /// `thread/start` and `turn/start`, starts the turn, then runs `after`.
    #[cfg(unix)]
    fn fake_app_server(dir: &std::path::Path, after: &str) -> CodexHarness {
        use std::os::unix::fs::PermissionsExt;
        let executable = dir.join("fake-codex");
        std::fs::write(
            &executable,
            format!(
                r#"#!/bin/sh
[ "$1" = "app-server" ] && [ -z "$2" ] || exit 1
while IFS= read -r line; do
  id=$(printf '%s\n' "$line" | grep -o '"id":[0-9]*' | head -n 1 | cut -d: -f2)
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"id":%s,"result":{{}}}}\n' "$id" ;;
    *'"method":"thread/start"'*)
      printf '{{"id":%s,"result":{{"thread":{{"id":"thr-1","turns":[]}},"model":"gpt-5"}}}}\n' "$id" ;;
    *'"method":"turn/start"'*)
      printf '{{"id":%s,"result":{{"turn":{{"id":"turn-1","status":"inProgress"}}}}}}\n' "$id"
      printf '{{"method":"turn/started","params":{{"threadId":"thr-1","turn":{{"id":"turn-1","status":"inProgress"}}}}}}\n'
      {after} ;;
    *)
      [ -n "$id" ] && printf '{{"id":%s,"error":{{"code":-32601,"message":"unsupported"}}}}\n' "$id" ;;
  esac
done
"#
            ),
        )
        .expect("write fake app-server");
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700))
            .expect("make fake app-server executable");
        CodexHarness::new(CodexHarnessConfig {
            launch: CodexLaunchConfig {
                executable,
                version_policy: crate::CodexVersionPolicy::Any,
                ..CodexLaunchConfig::default()
            },
            source: ExecutableSource::Path,
            pinned_sha256: None,
            bridge_version: "0.0.0-test".to_owned(),
            cache_root: dir.join("cache"),
        })
    }

    /// Opens a thread, starts one turn and returns how that turn completed.
    #[cfg(unix)]
    async fn run_one_turn(harness: &CodexHarness, folder: &std::path::Path) -> TurnOutcome {
        use futures_util::StreamExt;
        use inline_agent_bridge::harness::{InputContent, InputId, Origin, TurnPhase, UserId};
        let session = harness
            .open(OpenSpec {
                mode: OpenMode::Start,
                folder: folder.to_owned(),
                settings: Default::default(),
                instructions: None,
                title: None,
                after: None,
                output_mode: Default::default(),
            })
            .await
            .unwrap_or_else(|error| panic!("open: {error}"));
        let mut events = session.events();
        let receipt = session
            .send(Input {
                id: InputId::new("input-1").expect("input id"),
                content: InputContent::text("hello"),
                origin: Origin::Owner { user: UserId(1) },
                delivery: Delivery::Turn,
            })
            .await
            .unwrap_or_else(|error| panic!("send: {error:?}"));
        assert!(matches!(
            receipt.disposition,
            InputDisposition::Started { ref turn } if turn.as_str() == "turn-1"
        ));
        let outcome = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(envelope) = events.next().await {
                if let Event::Turn {
                    turn,
                    phase: TurnPhase::Completed { outcome, .. },
                } = envelope.event
                {
                    assert_eq!(turn.as_str(), "turn-1");
                    return outcome;
                }
            }
            panic!("the event stream ended before the turn completed");
        })
        .await
        .expect("the turn must complete instead of staying working");
        assert!(session.live_work().turn.is_none(), "no turn left running");
        outcome
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_crash_mid_turn_completes_the_turn_as_connection_lost() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = fake_app_server(dir.path(), "exit 3");
        assert_eq!(
            run_one_turn(&harness, dir.path()).await,
            TurnOutcome::ConnectionLost
        );
    }

    /// Codex reads its sign-in when it starts, and keeps it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_new_sign_in_is_used_after_the_old_one_was_refused() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let sign_in = dir.path().join("fake-codex.auth");
        std::fs::write(&sign_in, "old").expect("sign in");
        let harness = fake_app_server(
            dir.path(),
            r#"[ -n "$auth" ] || auth=$(cat "$0.auth")
      if [ "$auth" = old ]; then
        printf '{"method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"turn-1","status":"failed","error":{"message":"expired","codexErrorInfo":{"httpConnectionFailed":{"httpStatusCode":401}}}}}}\n'
      else
        printf '{"method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"turn-1","status":"completed"}}}\n'
      fi"#,
        );
        assert_eq!(
            run_one_turn(&harness, dir.path()).await,
            TurnOutcome::AuthenticationRequired
        );
        assert_eq!(
            harness.describe().health,
            RuntimeHealth::NeedsSetup {
                reason: SetupReason::SignIn
            }
        );
        std::fs::write(&sign_in, "new").expect("sign in again");
        assert_eq!(
            run_one_turn(&harness, dir.path()).await,
            TurnOutcome::Completed
        );
        assert_eq!(harness.describe().health, RuntimeHealth::Ready);
    }

    #[test]
    fn a_used_up_sign_in_is_kept_until_another_is_saved() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let file = dir.path().join("auth.json");
        std::fs::write(&file, "").expect("sign in");
        let sign_in = SignIn::new(Some(file.clone()));
        sign_in.started(sign_in.saved_now());
        let limit = Event::State {
            state: RunState::Waiting {
                on: WaitingOn::Limit { resets_at: None },
            },
        };
        sign_in.note(&limit);
        assert!(!sign_in.is_outdated(), "the same sign-in after the reset");
        let later = SystemTime::now() + Duration::from_secs(5);
        std::fs::File::options()
            .write(true)
            .open(&file)
            .and_then(|file| file.set_modified(later))
            .expect("sign in again");
        assert!(sign_in.is_outdated());
        sign_in.started(sign_in.saved_now());
        assert!(!sign_in.is_outdated());
        sign_in.changed.store(true, Ordering::Relaxed);
        assert!(sign_in.is_outdated(), "it may be another account");
        sign_in.started(sign_in.saved_now());
        // Another sign-in changes nothing while this one works.
        std::fs::remove_file(&file).expect("sign out");
        assert!(!sign_in.is_outdated());
    }

    /// Whether a refused sign-in ends the app-server, and what its open thread
    /// reports then.
    #[cfg(unix)]
    async fn after_a_refused_sign_in(working: bool) -> (bool, Vec<RunState>) {
        use futures_util::StreamExt;
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = fake_app_server(dir.path(), ":");
        let session = harness.open(start_spec(dir.path())).await.expect("open");
        if working {
            session
                .send(owner_input("in-1", "hello", Delivery::Turn))
                .await
                .expect("send");
        }
        let mut events = session.events();
        harness.sign_in.refused.store(true, Ordering::Relaxed);
        assert_eq!(session.reopen_first(), !working);
        let connection = harness.connection().await.expect("connection");
        harness.renew_sign_in().await;
        let mut states = Vec::new();
        while let Ok(Some(envelope)) =
            tokio::time::timeout(Duration::from_millis(300), events.next()).await
        {
            if let Event::State { state } = envelope.event {
                states.push(state);
            }
        }
        (connection.closed(), states)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_refused_sign_in_ends_no_thread_that_works() {
        let (ended, states) = after_a_refused_sign_in(true).await;
        assert!(
            !ended && !states.contains(&RunState::Released),
            "{states:?}"
        );
        // One that waits is let go, not lost: it opens again without a word.
        let (ended, states) = after_a_refused_sign_in(false).await;
        assert!(ended && states.contains(&RunState::Released), "{states:?}");
        assert!(!states.contains(&RunState::Offline), "{states:?}");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_codex_that_cannot_start_says_why() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = fake_app_server(dir.path(), ":");
        let executable = harness.config.launch.executable.clone();
        std::fs::write(
            &executable,
            "#!/bin/sh\necho 'env: node: No such file or directory' >&2\nexit 127\n",
        )
        .expect("write fake codex");
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700))
            .expect("make fake codex executable");
        let Err(error) = harness.open(start_spec(dir.path())).await else {
            panic!("a Codex that exits must not open a session");
        };
        assert!(
            error
                .to_string()
                .contains("env: node: No such file or directory"),
            "{error}"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stray_stdout_line_mid_turn_is_skipped() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = fake_app_server(
            dir.path(),
            r#"printf 'warning: a tool wrote to stdout\n'
      printf '{"method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"turn-1","status":"completed"}}}\n'"#,
        );
        assert_eq!(
            run_one_turn(&harness, dir.path()).await,
            TurnOutcome::Completed
        );
    }

    /// A scripted app-server with a schema (so the native queue and modes
    /// are available) and a thread whose effort is `high`. `turn/steer`
    /// refuses: during a review for input "review-steer", otherwise with
    /// "no active turn to steer". `after` runs once a turn starts; it may
    /// redefine `interrupted` and `terminated`, which answer `turn/interrupt`
    /// and `terminate`, and touch `$0.terminal`, the one background terminal,
    /// which `terminate` removes.
    #[cfg(unix)]
    fn steering_app_server(dir: &std::path::Path, after: &str) -> CodexHarness {
        use std::os::unix::fs::PermissionsExt;
        let methods = [
            "thread/start",
            "thread/resume",
            "turn/start",
            "turn/steer",
            "turn/interrupt",
            "thread/backgroundTerminals/terminate",
            "thread/queue/add",
            "thread/inject_items",
            "thread/settings/update",
            "collaborationMode/list",
        ];
        let client_requests = json!({"oneOf": methods
            .iter()
            .map(|method| json!({"properties": {"method": {"enum": [method]}}}))
            .collect::<Vec<_>>()});
        let script = r#"#!/bin/sh
if [ "$1" = "app-server" ] && [ "$2" = "generate-json-schema" ]; then
  printf '%s' 'CLIENT_REQUESTS' > "$5/ClientRequest.json"
  printf '%s' '{"oneOf":[]}' > "$5/ServerRequest.json"
  printf '%s' '{"oneOf":[]}' > "$5/ServerNotification.json"
  exit 0
fi
[ "$1" = "app-server" ] && [ -z "$2" ] || exit 1
interrupted() { printf '{"id":%s,"result":{}}\n' "$id"; }
terminated() { printf '{"id":%s,"result":{"terminated":true}}\n' "$id"; }
while IFS= read -r line; do
  case "$line" in *'"id":'*) printf '%s\n' "$line" >> "$0.requests" ;; esac
  id=$(printf '%s\n' "$line" | grep -o '"id":[0-9]*' | head -n 1 | cut -d: -f2)
  case "$line" in
    *'"result":'*) ;;
    *'"method":"initialize"'*)
      printf '{"id":%s,"result":{}}\n' "$id" ;;
    *'"method":"thread/start"'*)
      printf '{"id":%s,"result":{"thread":{"id":"thr-1","turns":[]},"model":"gpt-5","reasoningEffort":"high"}}\n' "$id" ;;
    *'"method":"config/read"'*)
      printf '{"id":%s,"result":{"config":{"developer_instructions":"Prefer British spelling."}}}\n' "$id" ;;
    *'"method":"turn/start"'*'review-began'*)
      printf '{"id":%s,"error":{"code":-32600,"message":"failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Review }"}}\n' "$id"
      sleep 0.1
      printf '{"method":"turn/started","params":{"threadId":"thr-1","turn":{"id":"review-1","status":"inProgress"}}}\n' ;;
    *'"method":"turn/start"'*)
      printf '{"id":%s,"result":{"turn":{"id":"turn-1","status":"inProgress"}}}\n' "$id"
      printf '{"method":"turn/started","params":{"threadId":"thr-1","turn":{"id":"turn-1","status":"inProgress"}}}\n'
      AFTER ;;
    *'"method":"turn/interrupt"'*) interrupted ;;
    *'"method":"thread/backgroundTerminals/list"'*)
      terminal=''
      [ -f "$0.terminal" ] && terminal='{"processId":"7","command":"bun dev"}'
      printf '{"id":%s,"result":{"data":[%s],"nextCursor":null}}\n' "$id" "$terminal" ;;
    *'"method":"thread/backgroundTerminals/terminate"'*)
      rm -f "$0.terminal"
      terminated ;;
    *'"method":"turn/steer"'*'review-steer'*)
      printf '{"id":%s,"error":{"code":-32600,"message":"cannot steer a review turn","data":{"message":"cannot steer a review turn","codexErrorInfo":{"activeTurnNotSteerable":{"turnKind":"review"}},"additionalDetails":null}}}\n' "$id" ;;
    *'"method":"turn/steer"'*)
      printf '{"id":%s,"error":{"code":-32600,"message":"no active turn to steer"}}\n' "$id" ;;
    *'"method":"thread/queue/add"'*)
      printf '{"id":%s,"result":{"queuedSubmission":{"id":"q-1"}}}\n' "$id" ;;
    *)
      [ -n "$id" ] && printf '{"id":%s,"result":{}}\n' "$id" ;;
  esac
done
"#
        .replace("CLIENT_REQUESTS", &client_requests.to_string())
        .replace("AFTER", if after.is_empty() { ":" } else { after });
        let executable = dir.join("codex");
        std::fs::write(&executable, script).expect("write fake app-server");
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o700))
            .expect("make fake app-server executable");
        CodexHarness::new(CodexHarnessConfig {
            launch: CodexLaunchConfig {
                executable,
                version_policy: crate::CodexVersionPolicy::Any,
                ..CodexLaunchConfig::default()
            },
            source: ExecutableSource::Path,
            pinned_sha256: None,
            bridge_version: "0.0.0-test".to_owned(),
            cache_root: dir.join("cache"),
        })
    }

    #[cfg(unix)]
    fn start_spec(folder: &std::path::Path) -> OpenSpec {
        OpenSpec {
            mode: OpenMode::Start,
            folder: folder.to_owned(),
            settings: Default::default(),
            instructions: None,
            title: None,
            after: None,
            output_mode: Default::default(),
        }
    }

    #[cfg(unix)]
    fn owner_input(id: &str, text: &str, delivery: Delivery) -> Input {
        use inline_agent_bridge::harness::{InputContent, InputId, Origin, UserId};
        Input {
            id: InputId::new(id).expect("input id"),
            content: InputContent::text(text),
            origin: Origin::Owner { user: UserId(1) },
            delivery,
        }
    }

    /// Waits for the fake app-server to have logged a line containing `needle`.
    #[cfg(unix)]
    async fn logged(dir: &std::path::Path, needle: &str) -> String {
        let path = dir.join("codex.requests");
        for _ in 0..100 {
            let log = std::fs::read_to_string(&path).unwrap_or_default();
            if log.contains(needle) {
                return log;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!(
            "`{needle}` never reached the app-server:\n{}",
            std::fs::read_to_string(&path).unwrap_or_default()
        );
    }

    /// Waits for the session to have `count` children at work.
    #[cfg(unix)]
    async fn children_reach(session: &Arc<dyn Session>, count: usize) {
        for _ in 0..500 {
            if session.live_work().children.len() == count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!(
            "expected {count} children at work: {:?}",
            session.live_work().children
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_also_stops_the_sub_agents_that_run() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = steering_app_server(
            dir.path(),
            r#"printf '%s\n' '{"method":"turn/started","params":{"threadId":"child-1","turn":{"id":"child-turn","status":"inProgress","rootTurnId":"turn-1"}}}'
      printf '%s\n' '{"method":"item/completed","params":{"threadId":"thr-1","turnId":"turn-1","item":{"type":"subAgentActivity","id":"call-1","kind":"started","agentThreadId":"child-1","agentPath":"/root/child"}}}'"#,
        );
        let session = harness.open(start_spec(dir.path())).await.expect("open");
        session
            .send(owner_input("in-1", "hello", Delivery::Turn))
            .await
            .expect("send");
        children_reach(&session, 1).await;
        session
            .control(Op::Interrupt {
                cancel_queued: false,
            })
            .await
            .expect("stop");
        let log = logged(dir.path(), "child-turn").await;
        let stopped: Vec<(String, String)> = log
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|request| request["method"] == "turn/interrupt")
            .map(|request| {
                let field = |name: &str| request["params"][name].as_str().unwrap().to_owned();
                (field("threadId"), field("turnId"))
            })
            .collect();
        assert_eq!(
            stopped,
            [
                ("thr-1".to_owned(), "turn-1".to_owned()),
                ("child-1".to_owned(), "child-turn".to_owned())
            ]
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stop_reaches_a_sub_agent_that_starts_as_the_parent_ends() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = steering_app_server(
            dir.path(),
            r#"interrupted() {
        case "$line" in *child-1*) printf '{"id":%s,"result":{}}\n' "$id"; return ;; esac
        printf '%s\n' '{"method":"turn/started","params":{"threadId":"child-1","turn":{"id":"child-turn","status":"inProgress","rootTurnId":"turn-1"}}}'
        sleep 0.2
        printf '{"id":%s,"error":{"code":-32600,"message":"no active turn to interrupt"}}\n' "$id"
      }"#,
        );
        let session = harness.open(start_spec(dir.path())).await.expect("open");
        session
            .send(owner_input("in-1", "hello", Delivery::Turn))
            .await
            .expect("send");
        let stopped = session
            .control(Op::Interrupt {
                cancel_queued: false,
            })
            .await;
        assert!(matches!(stopped, Err(OpError::Rejected(_))), "{stopped:?}");
        logged(dir.path(), "child-turn").await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_sub_agent_that_just_finished_counts_as_stopped() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = steering_app_server(
            dir.path(),
            r#"interrupted() {
        case "$line" in
          *child-1*) refusal='no active turn to interrupt' ;;
          *) refusal='expected active turn id t2 but found t3' ;;
        esac
        printf '{"id":%s,"error":{"code":-32600,"message":"%s"}}\n' "$id" "$refusal"
      }
      printf '%s\n' '{"method":"turn/started","params":{"threadId":"child-1","turn":{"id":"t1","rootTurnId":"turn-1"}}}'
      printf '%s\n' '{"method":"turn/started","params":{"threadId":"child-2","turn":{"id":"t2","rootTurnId":"turn-1"}}}'"#,
        );
        let session = harness.open(start_spec(dir.path())).await.expect("open");
        session
            .send(owner_input("in-1", "hello", Delivery::Turn))
            .await
            .expect("send");
        children_reach(&session, 2).await;
        let mut children = session.live_work().children.into_iter();
        let mut stop = || Op::StopChild {
            child: children.next().expect("a sub-agent"),
        };
        let finished = session.control(stop()).await;
        assert!(
            matches!(finished, Ok(OpOutcome::Accepted { .. })),
            "{finished:?}"
        );
        // This one works on its next turn.
        let working = session.control(stop()).await;
        assert!(matches!(working, Err(OpError::Rejected(_))), "{working:?}");
    }

    /// The commands the app-server was asked to end.
    #[cfg(unix)]
    fn terminated(log: &str) -> Vec<String> {
        log.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .filter(|request| request["method"] == "thread/backgroundTerminals/terminate")
            .map(|request| {
                assert_eq!(request["params"]["threadId"], "thr-1");
                request["params"]["processId"].as_str().unwrap().to_owned()
            })
            .collect()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn one_stop_also_ends_the_command_its_turn_started() {
        // The second app-server never says whether the command ended.
        for silent in ["", "terminated() { :; }\n"] {
            let dir = tempfile::tempdir().expect("temporary directory");
            let harness =
                steering_app_server(dir.path(), &format!("{silent}touch \"$0.terminal\""));
            let session = harness.open(start_spec(dir.path())).await.expect("open");
            session
                .send(owner_input("in-1", "hello", Delivery::Turn))
                .await
                .expect("send");
            logged(dir.path(), "turn/start").await;
            let stop = session.control(Op::Interrupt {
                cancel_queued: false,
            });
            tokio::time::timeout(Duration::from_secs(5), stop)
                .await
                .expect("Stop doesn't wait for the command")
                .expect("stop");
            let log = logged(dir.path(), "backgroundTerminals/terminate").await;
            assert_eq!(terminated(&log), ["7"]);
            if silent.is_empty() {
                children_reach(&session, 0).await;
            }
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_stop_leaves_the_command_of_an_earlier_answer_running() {
        use futures_util::StreamExt as _;
        let dir = tempfile::tempdir().expect("temporary directory");
        // The first turn ends by itself and leaves its command running.
        let after = r#"[ -f "$0.terminal" ] && : > "$0.second"
      touch "$0.terminal"
      [ -f "$0.second" ] || printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"turn-1","status":"completed"}}}'"#;
        let harness = steering_app_server(dir.path(), after);
        let session = harness.open(start_spec(dir.path())).await.expect("open");
        // Both turns have one ID here: the end of the first, told late, would
        // end the second.
        let mut events = session.events();
        session
            .send(owner_input("in-1", "hello", Delivery::Turn))
            .await
            .expect("send");
        while !matches!(
            events.next().await.expect("event").event,
            Event::Turn {
                phase: TurnPhase::Completed { .. },
                ..
            }
        ) {}
        children_reach(&session, 1).await;
        session
            .send(owner_input("in-2", "hello", Delivery::Turn))
            .await
            .expect("send");
        while session.live_work().turn.is_none() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        session
            .control(Op::Interrupt {
                cancel_queued: false,
            })
            .await
            .expect("stop");
        // The list read after the Stop, then nothing more.
        tokio::time::sleep(Duration::from_millis(300)).await;
        let log = std::fs::read_to_string(dir.path().join("codex.requests")).expect("requests");
        assert!(log.contains("turn/interrupt"), "{log}");
        assert!(terminated(&log).is_empty(), "{log}");
        assert_eq!(session.live_work().children.len(), 1);
    }

    /// Otherwise the thread is never let go while nothing runs in it.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_background_terminal_that_ended_is_no_longer_live_work() {
        let ended = r#"printf '%s\n' '{"method":"turn/completed","params":{"threadId":"thr-1","turn":{"id":"turn-1","status":"completed"}}}'"#;
        let exits = r#"(while [ -f "$0.terminal" ]; do sleep 0.05; done
        printf '%s\n' '{"method":"item/completed","params":{"threadId":"thr-1","turnId":"turn-1","item":{"type":"commandExecution","id":"call-1","status":"completed"}}}') &"#;
        for (stopped, after) in [
            (true, format!("touch \"$0.terminal\"\n{ended}")),
            (false, format!("touch \"$0.terminal\"\n{ended}\n{exits}")),
        ] {
            let dir = tempfile::tempdir().expect("temporary directory");
            let harness = steering_app_server(dir.path(), &after);
            let session = harness.open(start_spec(dir.path())).await.expect("open");
            session
                .send(owner_input("in-1", "hello", Delivery::Turn))
                .await
                .expect("send");
            children_reach(&session, 1).await;
            if stopped {
                let child = session.live_work().children.remove(0);
                session
                    .control(Op::StopChild { child })
                    .await
                    .expect("stop the terminal");
            } else {
                std::fs::remove_file(dir.path().join("codex.terminal")).expect("terminal exits");
            }
            children_reach(&session, 0).await;
        }
    }

    /// Codex takes a thread's `developerInstructions` instead of the ones in
    /// the person's settings, so Inline's guide must carry both.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_guide_keeps_the_persons_own_instructions() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = steering_app_server(dir.path(), "");
        let spec = OpenSpec {
            instructions: Some("You are in an Inline chat.".to_owned()),
            ..start_spec(dir.path())
        };
        let _session = harness.open(spec).await.expect("open");
        let log = logged(dir.path(), "thread/start").await;
        let start: Value = log
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .find(|request: &Value| request["method"] == "thread/start")
            .expect("thread/start");
        assert_eq!(
            start["params"]["developerInstructions"],
            "Prefer British spelling.\n\nYou are in an Inline chat."
        );
    }

    /// Live repro (audit B1): Codex numbers requests from 0 in every
    /// process, so after a restart a thread's first approval had the same
    /// interaction id, and the same card, as an old closed one.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_new_app_server_process_never_reuses_an_interaction_id() {
        use futures_util::StreamExt;
        use inline_agent_bridge::harness::{DecisionId, InteractionResponse, UserId};
        let approval = r#"printf '%s\n' '{"id":0,"method":"item/commandExecution/requestApproval","params":{"threadId":"thr-1","turnId":"turn-1","itemId":"c1","command":"ls","availableDecisions":["accept","cancel"]}}'"#;
        let mut ids = Vec::new();
        for _ in 0..2 {
            let dir = tempfile::tempdir().expect("temporary directory");
            let harness = steering_app_server(dir.path(), approval);
            let session = harness.open(start_spec(dir.path())).await.expect("open");
            let mut events = session.events();
            session
                .send(owner_input("in-1", "hello", Delivery::Turn))
                .await
                .expect("send");
            let interaction = tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(envelope) = events.next().await {
                    if let Event::Interaction(interaction) = envelope.event {
                        return interaction.id;
                    }
                }
                panic!("the event stream ended before the approval");
            })
            .await
            .expect("the approval must reach the session");
            assert!(interaction.as_str().ends_with(":0"), "{interaction}");
            assert_eq!(
                session.live_work().interactions,
                std::slice::from_ref(&interaction)
            );
            // The answer goes back to Codex's own request id.
            session
                .control(Op::Answer {
                    interaction: interaction.clone(),
                    response: InteractionResponse::Decision {
                        decision: DecisionId::new("accept").expect("decision"),
                        message: None,
                    },
                    by: UserId(1),
                })
                .await
                .expect("answer");
            logged(dir.path(), r#"{"id":0,"result":{"decision":"accept"}}"#).await;
            ids.push(interaction);
            harness
                .connection()
                .await
                .expect("connection")
                .control
                .shutdown()
                .await
                .expect("shutdown");
        }
        assert_ne!(ids[0], ids[1]);
    }

    /// Codex refuses the message before it says that the review runs.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_message_sent_as_a_review_begins_waits_for_it() {
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = steering_app_server(dir.path(), "");
        let session = harness.open(start_spec(dir.path())).await.expect("open");
        let busy = session
            .send(owner_input("in-1", "review-began", Delivery::Turn))
            .await
            .expect_err("a review takes no message");
        assert!(matches!(busy, SendError::Busy { active } if active.as_str() == "review-1"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_steer_codex_cannot_take_now_waits_or_starts_the_next_turn() {
        use inline_agent_bridge::harness::{ModeId, SteerPriority};
        let dir = tempfile::tempdir().expect("temporary directory");
        let harness = steering_app_server(dir.path(), "");
        let session = harness.open(start_spec(dir.path())).await.expect("open");
        let turn = TurnId::new("turn-1").expect("turn");
        let steer = || Delivery::Steer {
            expected_turn: turn.clone(),
            priority: SteerPriority::Next,
        };
        let started = session
            .send(owner_input("in-1", "hello", Delivery::Turn))
            .await
            .expect("send");
        assert_eq!(
            started.disposition,
            InputDisposition::Started { turn: turn.clone() }
        );

        // A review runs: Codex takes no steering, so the input waits in the
        // bridge. Codex's own queue would keep it there after a Stop.
        let busy = session
            .send(owner_input("in-2", "review-steer", steer()))
            .await
            .expect_err("a review takes no steering");
        assert!(matches!(busy, SendError::Busy { active } if active == turn));

        // The turn ended before the steer reached it: the bridge's retry as
        // a new turn is not refused against the turn Inline saw last.
        let late = session
            .send(owner_input("in-3", "late-steer", steer()))
            .await
            .expect_err("no turn to steer");
        assert!(matches!(late, SendError::TurnMismatch { active: None }));
        assert!(session.live_work().turn.is_none());
        let retried = session
            .send(owner_input("in-3", "late-steer", Delivery::Turn))
            .await
            .expect("a new turn");
        assert!(matches!(
            retried.disposition,
            InputDisposition::Started { .. }
        ));

        // Switching modes keeps the thread's effort.
        session
            .control(Op::Mode {
                mode: ModeId::new("plan").expect("mode"),
            })
            .await
            .expect("mode");
        let log = logged(dir.path(), "collaborationMode").await;
        let update = log
            .lines()
            .find(|line| line.contains("thread/settings/update"))
            .expect("settings update");
        assert!(
            update.contains(r#""settings":{"model":"gpt-5","reasoning_effort":"high"}"#),
            "{update}"
        );
        harness
            .connection()
            .await
            .expect("connection")
            .control
            .shutdown()
            .await
            .expect("shutdown");
    }

    #[test]
    fn a_level_goes_by_the_name_codex_gives_it() {
        let named = ["low", "xhigh", "persistent", "someday"].map(level_name);
        assert_eq!(named, ["Low", "Extra high", "Persistent", "someday"]);
    }

    #[test]
    fn a_plan_is_not_made_in_persistent_mode() {
        use inline_agent_bridge::harness::SettingsChange;
        let level = |level: &str| Some(level.to_owned());
        let (plan, kept) = level_in_mode("plan", level("persistent"), None);
        assert_eq!((&plan, &kept), (&None, &level("persistent")));
        // Asked for twice, with the level Codex then reports.
        let (plan, kept) = level_in_mode("plan", level("medium"), kept);
        assert_eq!(plan, level("medium"));
        let back = level_in_mode("default", level("medium"), kept);
        assert_eq!(back, (level("persistent"), None));
        let high = level_in_mode("plan", level("high"), None);
        assert_eq!(high, (level("high"), None));
        // Another setting changes meanwhile, and the level comes along.
        for (mode, picked, sent, kept) in [
            ("plan", "persistent", None, level("persistent")),
            ("plan", "high", level("high"), None),
            ("default", "persistent", level("persistent"), None),
        ] {
            let change = SettingsChange {
                effort: level(picked),
                ..SettingsChange::default()
            };
            let scope = SettingsScope::Thread;
            let mut op = Op::Settings { change, scope };
            assert_eq!(level_in_settings(&mut op, Some(mode)), kept, "{mode}");
            let Op::Settings { change, .. } = op else {
                panic!("{op:?}")
            };
            assert_eq!(change.effort, sent, "{mode} {picked}");
        }
    }

    #[test]
    fn steer_refusals_read_codex_error_info_first() {
        let refused = |message: &str, data: Option<Value>| RoutedError {
            error: PeerError::Remote(crate::peer::RemoteError {
                code: Some(-32600),
                message: message.to_owned(),
            }),
            data,
        };
        // The structured reason wins over any wording.
        assert_eq!(
            steer_refusal(&refused(
                "something new",
                Some(
                    json!({"codexErrorInfo": {"activeTurnNotSteerable": {"turnKind": "compact"}}})
                )
            )),
            Some(SteerRefusal::NotSteerable)
        );
        assert_eq!(
            steer_refusal(&refused("cannot steer a compact turn", None)),
            Some(SteerRefusal::NotSteerable)
        );
        // `turn/start` steers into a running turn and says so in text.
        assert_eq!(
            steer_refusal(&refused(
                "failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Review }",
                None
            )),
            Some(SteerRefusal::NotSteerable)
        );
        assert_eq!(
            steer_refusal(&refused("no active turn to steer", None)),
            Some(SteerRefusal::NoActiveTurn)
        );
        assert_eq!(
            steer_refusal(&refused(
                "expected active turn id `turn-1` but found `turn-2`",
                None
            )),
            Some(SteerRefusal::OtherTurn(Some(
                TurnId::new("turn-2").unwrap()
            )))
        );
        assert_eq!(
            steer_refusal(&refused("input must not be empty", None)),
            None
        );
        assert_eq!(steer_refusal(&RoutedError::from(PeerError::Closed)), None);
    }

    #[test]
    fn each_connection_has_its_own_epoch() {
        let first = connection_epoch();
        assert_eq!(first.len(), 8);
        assert!(first.chars().all(|character| character.is_ascii_hexdigit()));
        assert_ne!(first, connection_epoch());
    }

    #[test]
    fn a_lost_connection_completes_a_turn_whose_start_reply_was_still_in_flight() {
        let mut mapper = CodexMapper::new("thr-1");
        // The process died between answering `turn/start` and starting the turn.
        assert!(mapper.connection_lost().is_empty());
        let turn = TurnId::new("turn-1").unwrap();
        let events = mapper.turn_started_by_request(turn.clone());
        assert!(matches!(
            events.as_slice(),
            [Event::Turn {
                phase: inline_agent_bridge::harness::TurnPhase::Completed {
                    outcome: TurnOutcome::ConnectionLost,
                    ..
                },
                ..
            }]
        ));
        assert!(mapper.active_turn().is_none());
        // Reported once, however late the reply is handled.
        assert!(mapper.turn_started_by_request(turn).is_empty());
    }

    #[test]
    fn permission_modes_lead_with_auto_when_the_workspace_is_allowed() {
        let profile = |id: &str, allowed: Option<bool>| crate::protocol::CodexPermissionOption {
            id: id.to_owned(),
            description: Some(format!("{id} access")),
            allowed,
        };
        let modes = permission_modes(vec![
            profile(":read-only", None),
            profile(":workspace", None),
            profile(":danger-full-access", Some(true)),
            profile("custom", None),
        ]);
        let labels: Vec<(&str, &str)> = modes
            .iter()
            .map(|mode| (mode.value.as_str(), mode.label.as_str()))
            .collect();
        assert_eq!(
            labels,
            [
                ("auto", "Auto"),
                (":read-only", "Read only"),
                (":workspace", "Workspace"),
                (":danger-full-access", "Full access"),
                ("custom", "custom"),
            ]
        );
        // A workspace the requirements forbid offers no Auto.
        let modes = permission_modes(vec![
            profile(":workspace", Some(false)),
            profile(":danger-full-access", None),
        ]);
        assert!(modes.iter().all(|mode| mode.value != "auto"));
    }

    /// What Codex answers when the thread is open in its terminal or app.
    #[test]
    fn a_thread_another_codex_writes_is_open_elsewhere() {
        let error = open_error(PeerError::Remote(crate::peer::RemoteError {
            code: Some(-32600),
            message: "thread 01a2a4f7 already has an active writer".to_owned(),
        }));
        assert!(matches!(error, OpenError::HeldElsewhere(_)), "{error}");
    }
}

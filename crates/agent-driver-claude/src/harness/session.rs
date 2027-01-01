//! `HarnessDriver` and `Session` for Claude Code.
//!
//! One CLI process per session: Claude Code has no multi-session server, so
//! each open spawns `claude` with `--session-id` / `--resume`, and release
//! closes its stdin. The process answers to the mapper; approvals and
//! questions wait in the control handler until [`Session::control`] answers
//! them.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use inline_agent_bridge::harness::{
    Availability, AvailabilityMatrix, CapabilityManifest, Catalog, CatalogMode, CatalogScope,
    CompatTier, DEFAULT_HUB_CAPACITY, Delivery, DeliveryKind, Event, EventHub, EventStream,
    ExecutableInfo, ExecutableSource, ForkPoint, HarnessDriver, HarnessFuture, HeldBy, HeldSurface,
    Input, InputDisposition, InputReceipt, LiveWork, ModeId, Op, OpError, OpKind, OpOutcome,
    OpenError, OpenMode, OpenSpec, Origin, OutputMode, QueueEntryId, ReleaseOutcome, Released,
    RunState, RunStateTracker, RuntimeHealth, RuntimeInfo, SendError, Session, SessionKey,
    SessionPage, SessionQuery, SessionSummary, SettingsScope, SetupReason, SteerPriority,
    TakeOverError, TurnPhase, UnavailableMcpServer,
};
use inline_agent_bridge::{
    DriverCommand, DriverCommandInput, DriverError, DriverFuture, DriverModelOption,
    DriverSettingOption, HostToolCall, HostToolConfiguration, ProviderId, ProviderSessionId,
    SessionPageCursor, StdioMcpServer, TurnId, TurnOutcome,
};
use serde_json::{Value, json};
use tokio::sync::oneshot;
use tokio::time::timeout;

use super::delivery::{OpPlan, Outgoing, op_plan, outgoing};
use super::mapper::{ClaudeMapper, RequestMapped};
use super::prompt_notes::{self, PromptNotes};
use super::{CORE_FLOOR, setup_reason};
use crate::agents::{
    LiveSession, holder, is_desktop_app, is_idle, list_live_sessions, stop_process,
};
use crate::client::{
    CancelSignal, ClaudeClient, ClientConfig, ClientEvent, ConnectError, ControlError,
    ControlHandler, IncomingCall,
};
use crate::control::{IncomingRequest, InitializeRequest, InitializeResponse, ModelInfo};
use crate::input::{Priority, UserMessage};
use crate::mcp::{BoxFuture, SdkMcpServer, ToolDefinition, ToolOutput, ToolServer};
use crate::options::{CommandSpec, LaunchOptions, ProcessHost, SessionStart};
use crate::sessions::SessionStore;
use crate::version::{
    ClaudeVersion, PASSIVE_MIN, SESSION_TITLE_MIN, THINKING_DISPLAY_MIN, capability, help_probe,
    probe, resumes_at_message,
};

const PROVIDER: &str = "claude";
const CATALOG_TTL: Duration = Duration::from_secs(300);
const USAGE_TIMEOUT: Duration = Duration::from_secs(5);
const SESSION_PAGE_SIZE: usize = 50;
/// Sent inputs a reopened session reports as consumed, the latest ones: well
/// under what the event stream keeps for a reader that is behind.
const RESTORED_INPUTS: usize = 2_000;
/// How long a release waits for Claude to drop its queue and stop its tasks
/// before it closes the process anyway.
const RELEASE_REQUESTS: Duration = Duration::from_secs(5);

/// How this machine's Claude is run.
#[derive(Clone)]
pub struct ClaudeHarnessConfig {
    /// The executable chosen at setup.
    pub executable: PathBuf,
    pub source: ExecutableSource,
    pub driver_version: String,
    /// Agent Settings default; bypass permissions unless the owner chose otherwise.
    pub permission_mode: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub env: Vec<(OsString, OsString)>,
    pub process_host: Option<ProcessHost>,
    /// Inline tools served in-process over `mcp_message`.
    pub mcp_servers: Vec<(String, Arc<dyn SdkMcpServer>)>,
    /// Inline's host tools, served per session as the `inline` server so each
    /// call names the session that made it (spec §4.8).
    pub host_tools: Option<HostToolConfiguration>,
    /// Extra launch flags (labs: `--bare`).
    pub bare: bool,
    /// Stdio MCP servers every session gets, such as Inline's computer use.
    /// Their tools that only look run without prompts; the permission mode
    /// decides about the rest.
    pub stdio_mcp_servers: Vec<StdioMcpServer>,
    /// Claude in Chrome (`--chrome`), on as in Claude's desktop app.
    pub chrome: bool,
}

impl ClaudeHarnessConfig {
    /// The tools of the stdio servers that act, by Claude's names.
    fn acting_tools(&self) -> Vec<String> {
        self.stdio_mcp_servers
            .iter()
            .flat_map(|server| {
                server
                    .acting()
                    .map(|tool| format!("mcp__{}__{tool}", server.name))
            })
            .collect()
    }

    pub fn new(executable: impl Into<PathBuf>, driver_version: impl Into<String>) -> Self {
        Self {
            executable: executable.into(),
            source: ExecutableSource::Path,
            driver_version: driver_version.into(),
            permission_mode: "bypassPermissions".into(),
            model: None,
            effort: None,
            env: Vec::new(),
            process_host: None,
            mcp_servers: Vec::new(),
            host_tools: None,
            bare: false,
            stdio_mcp_servers: Vec::new(),
            chrome: false,
        }
    }

    /// A process that only answers what can be picked and used in `cwd`. The
    /// bridge starts one every few minutes while nobody uses the agent, so it
    /// runs none of the person's hooks and starts none of their MCP servers.
    fn listing(&self, cwd: PathBuf) -> LaunchOptions {
        let mut options = self.launch(cwd, SessionStart::Fresh);
        options.settings = Some(json!({"disableAllHooks": true}).to_string());
        options.mcp_config = None;
        options
            .extra_args
            .push(("strict-mcp-config".to_owned(), None));
        options
    }

    fn launch(&self, cwd: PathBuf, session: SessionStart) -> LaunchOptions {
        let mut options = LaunchOptions::new(&self.executable, cwd);
        options.session = session;
        options.permission_mode = self.permission_mode.clone();
        options.model = self.model.clone();
        options.effort = self.effort.clone();
        options.bare = self.bare;
        options.env = self.env.clone();
        options.process_host = self.process_host.clone();
        options.client_app = Some(format!("inline-bridge/{}", self.driver_version));
        // Checkpoints make "undo this turn's changes" available (rewind_files).
        options.enable_file_checkpointing = true;
        let mut names: Vec<&str> = self
            .mcp_servers
            .iter()
            .map(|(name, _)| name.as_str())
            .collect();
        let mut allowed = Vec::new();
        if self.host_tools.is_some() {
            names.push(HOST_TOOLS_SERVER);
            // Inline authorizes its own tools (bindings, explicit intent), as
            // Codex dynamic tools are never prompted.
            allowed.push(format!("mcp__{HOST_TOOLS_SERVER}"));
        }
        for server in &self.stdio_mcp_servers {
            allowed.extend(
                server
                    .tools
                    .iter()
                    .filter(|tool| tool.read_only)
                    .map(|tool| format!("mcp__{}__{}", server.name, tool.name)),
            );
        }
        if !allowed.is_empty() {
            options
                .extra_args
                .push(("allowedTools".to_owned(), Some(allowed.join(","))));
        }
        if self.chrome {
            options.extra_args.push(("chrome".to_owned(), None));
        }
        if !names.is_empty() || !self.stdio_mcp_servers.is_empty() {
            options.mcp_config =
                Some(crate::mcp::server_config(&names, &self.stdio_mcp_servers).to_string());
        }
        options
    }

    /// The MCP servers one session gets: the configured ones, plus Inline's
    /// host tools bound to that session.
    fn session_servers(&self, session: &ProviderSessionId) -> Vec<(String, Arc<dyn SdkMcpServer>)> {
        let mut servers = self.mcp_servers.clone();
        if let Some(tools) = &self.host_tools {
            servers.push((
                HOST_TOOLS_SERVER.to_owned(),
                Arc::new(host_tool_server(tools, session.clone())),
            ));
        }
        servers
    }
}

/// The in-process server name for Inline's host tools; Claude shows the tools
/// as `mcp__inline__<name>`.
const HOST_TOOLS_SERVER: &str = "inline";

/// Inline's host tools as an MCP server for one session. MCP calls carry no
/// turn, so the call is bound to the session alone, as the v2 bindings are.
fn host_tool_server(tools: &HostToolConfiguration, session: ProviderSessionId) -> ToolServer {
    let definitions = tools
        .specs
        .iter()
        .map(|spec| ToolDefinition {
            name: spec.name.clone(),
            description: spec.description.clone(),
            input_schema: spec.input_schema.clone(),
            annotations: Some(json!({"readOnlyHint": spec.read_only})),
        })
        .collect();
    let handler = tools.handler.clone();
    ToolServer::new(
        HOST_TOOLS_SERVER,
        env!("CARGO_PKG_VERSION"),
        definitions,
        move |tool: String, arguments: Value| {
            let handler = handler.clone();
            let session = session.clone();
            async move {
                let Ok(turn_id) = TurnId::new("mcp") else {
                    return ToolOutput::error("Inline tools are unavailable.");
                };
                let result = handler
                    .call(HostToolCall {
                        call_id: uuid::Uuid::new_v4().to_string(),
                        session_id: session,
                        turn_id,
                        tool_name: tool,
                        arguments,
                    })
                    .await;
                if result.success {
                    ToolOutput::text(result.content)
                } else {
                    ToolOutput::error(result.content)
                }
            }
        },
    )
}

struct CachedCatalog {
    at: Instant,
    catalog: Catalog,
}

struct HarnessState {
    version: Option<ClaudeVersion>,
    version_text: Option<String>,
    /// The program that said so, and when.
    program: Option<(ProgramStamp, Instant)>,
    health: RuntimeHealth,
    manifest: Option<CapabilityManifest>,
    catalogs: HashMap<PathBuf, CachedCatalog>,
    help: Option<String>,
    sessions: HashMap<String, Weak<SessionInner>>,
    /// Sessions taken over from Claude's desktop app and not yet resumed
    /// here.
    taken_over: HashSet<String>,
}

/// Claude Code on this machine.
pub struct ClaudeHarness {
    config: ClaudeHarnessConfig,
    state: Mutex<HarnessState>,
    /// The last turn ended because Claude Code's sign-in is gone. Health
    /// reports sign-in until a later turn completes.
    signed_out: Arc<std::sync::atomic::AtomicBool>,
}

impl ClaudeHarness {
    pub fn new(config: ClaudeHarnessConfig) -> Self {
        Self {
            config,
            state: Mutex::new(HarnessState {
                version: None,
                version_text: None,
                program: None,
                health: RuntimeHealth::Unknown,
                manifest: None,
                catalogs: HashMap::new(),
                help: None,
                sessions: HashMap::new(),
                taken_over: HashSet::new(),
            }),
            signed_out: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        }
    }

    fn state(&self) -> std::sync::MutexGuard<'_, HarnessState> {
        self.state
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn store(&self) -> Option<SessionStore> {
        SessionStore::resolve(&self.config.env)
    }

    fn with_saved_projects(&self, mut catalog: Catalog) -> Catalog {
        catalog.folders = crate::projects::folders(&self.config.env);
        catalog
    }

    /// Revalidates the executable and reads its version (every connection;
    /// the program is only run again once it is another one, or an hour
    /// later: what a version manager starts can change behind it).
    async fn validate(&self, cwd: &std::path::Path) -> Result<ClaudeVersion, SetupReason> {
        let executable = &self.config.executable;
        if !executable.is_file() {
            return Err(SetupReason::ExecutableMissing {
                path: executable.display().to_string(),
            });
        }
        // Before it runs: an update meanwhile is another program next time.
        let program = ProgramStamp::of(executable);
        {
            let mut state = self.state();
            if let Some(version) = state.version
                && let Some(program) = &program
                && let Some((known, asked)) = &state.program
                && known == program
                && asked.elapsed() < VERSION_HOLDS
                && state.help.is_some()
                && version.at_least(CORE_FLOOR)
            {
                state.health = RuntimeHealth::Ready;
                return Ok(version);
            }
        }
        let spec = self
            .config
            .launch(cwd.to_path_buf(), SessionStart::Fresh)
            .command();
        let (version, text) = probe(&spec, Duration::from_secs(10))
            .await
            .map_err(|error| SetupReason::ExecutableChanged {
                path: executable.display().to_string(),
                detail: error.to_string(),
            })?;
        // Read `--help` here, off the async workers, so launch and open find
        // it cached. A failure is not cached: the next validate asks again.
        let help_known = {
            let state = self.state();
            state.version == Some(version) && state.help.is_some()
        };
        let help = if help_known {
            None
        } else {
            help_probe(&spec, Duration::from_secs(10))
                .await
                .map_err(|error| log::warn!("claude --help failed: {error}"))
                .ok()
        };
        let mut state = self.state();
        if let Some(previous) = state.version
            && previous != version
        {
            // A new CLI: catalogs and the manifest are re-derived.
            state.catalogs.clear();
            state.help = None;
        }
        if let Some(help) = help {
            state.help = Some(help);
        }
        state.version = Some(version);
        state.version_text = Some(text);
        state.program = program.map(|program| (program, Instant::now()));
        if !version.at_least(CORE_FLOOR) {
            let reason = SetupReason::UpdateRuntime {
                min_version: CORE_FLOOR.to_string(),
                found: Some(version.to_string()),
            };
            state.health = RuntimeHealth::NeedsSetup {
                reason: reason.clone(),
            };
            return Err(reason);
        }
        state.health = RuntimeHealth::Ready;
        Ok(version)
    }

    /// `claude --help`, cached per CLI version: flags and permission modes.
    /// `validate` reads it ahead; this blocking read is the fallback.
    fn help(&self) -> String {
        if let Some(help) = self.state().help.clone() {
            return help;
        }
        let help = std::process::Command::new(&self.config.executable)
            .arg("--help")
            .stdin(std::process::Stdio::null())
            .output()
            .map(|output| String::from_utf8_lossy(&output.stdout).into_owned())
            .unwrap_or_default();
        if !help.trim().is_empty() {
            self.state().help = Some(help.clone());
        }
        help
    }

    fn permission_modes(&self) -> Vec<String> {
        parse_permission_modes(&self.help())
    }

    /// A session running in `folder` that answered initialize and can still be
    /// asked.
    fn live_in(&self, folder: &Path) -> Option<Arc<SessionInner>> {
        let state = self.state();
        let live = state.sessions.values().filter_map(Weak::upgrade);
        let mut live = live.filter(|session| !session.client.is_closed());
        live.find(|session| session.cwd == folder && session.initialize.is_some())
    }

    /// Marks and names the model that runs without a pick in `catalog`.
    /// Returns Claude's settings, for its level.
    async fn name_default(
        &self,
        client: &ClaudeClient,
        init: &InitializeResponse,
        catalog: &mut Catalog,
    ) -> Option<Value> {
        let settings = client.get_settings(USAGE_TIMEOUT).await.ok()?;
        let set = |at| Some(settings.pointer(at)?.as_str()?.to_owned());
        let own = self
            .config
            .model
            .clone()
            .or_else(|| set("/effective/env/ANTHROPIC_MODEL"))
            .or_else(|| std::env::var("ANTHROPIC_MODEL").ok())
            .or_else(|| set("/effective/model"))
            .filter(|model| !model.is_empty() && model != "default");
        name_default(init, own.as_deref(), catalog);
        Some(settings)
    }

    /// Launch options with the flags this CLI lacks dropped.
    fn launch(&self, cwd: PathBuf, session: SessionStart) -> LaunchOptions {
        self.supported(self.config.launch(cwd, session))
    }

    fn supported(&self, mut options: LaunchOptions) -> LaunchOptions {
        let version = self.state().version;
        let dropped = options.retain_supported(&self.help(), version);
        if !dropped.is_empty() {
            log::info!(
                "claude does not support {}; launching without",
                dropped.join(", ")
            );
        }
        options
    }

    /// How to run `claude agents` from `cwd`.
    fn agents_command(&self, cwd: &std::path::Path) -> CommandSpec {
        self.config
            .launch(cwd.to_path_buf(), SessionStart::Fresh)
            .command()
    }

    async fn live_sessions(&self, cwd: &std::path::Path) -> Vec<LiveSession> {
        list_live_sessions(&self.agents_command(cwd), false, Duration::from_secs(10))
            .await
            .unwrap_or_default()
    }

    fn own_pids(&self) -> Vec<u32> {
        self.state()
            .sessions
            .values()
            .filter_map(Weak::upgrade)
            .filter_map(|session| session.client.pid())
            .collect()
    }

    fn manifest(&self, version: ClaudeVersion, capabilities: &[String]) -> CapabilityManifest {
        CapabilityManifest {
            provider: provider(),
            version: Some(version.to_string()),
            binary_sha256: None,
            schema_sha256: None,
            tier: if version.at_least(CORE_FLOOR) {
                CompatTier::Supported
            } else {
                CompatTier::BelowFloor {
                    min_version: CORE_FLOOR.to_string(),
                }
            },
            availability: availability(capabilities, version),
            methods: capabilities.iter().cloned().collect(),
            server_requests: [
                "can_use_tool",
                "mcp_message",
                "hook_callback",
                "elicitation",
            ]
            .into_iter()
            .map(str::to_string)
            .collect(),
            notifications: Default::default(),
            item_types: Default::default(),
            approval_decisions: Default::default(),
        }
    }
}

fn provider() -> ProviderId {
    ProviderId::new(PROVIDER).expect("provider id")
}

/// Choices of `--permission-mode` in `claude --help`.
pub fn parse_permission_modes(help: &str) -> Vec<String> {
    let Some(start) = help.find("--permission-mode") else {
        return Vec::new();
    };
    let rest = &help[start..];
    let Some(choices) = rest.find("(choices:") else {
        return Vec::new();
    };
    let rest = &rest[choices + "(choices:".len()..];
    let end = rest.find(')').unwrap_or(rest.len());
    rest[..end]
        .split(',')
        .map(|choice| choice.trim().trim_matches('"').to_string())
        .filter(|choice| !choice.is_empty())
        .collect()
}

/// What this connection can do, from the CLI's advertised capabilities.
pub fn availability(capabilities: &[String], version: ClaudeVersion) -> AvailabilityMatrix {
    let has = |name: &str| capabilities.iter().any(|capability| capability == name);
    let mut matrix = AvailabilityMatrix::default();
    for kind in DeliveryKind::ALL {
        matrix = matrix.with_delivery(kind, Availability::Supported);
    }
    if !version.at_least(PASSIVE_MIN) {
        matrix = matrix.with_delivery(
            DeliveryKind::Passive,
            Availability::unavailable(
                "this Claude Code runs every message as a turn; update it for passive context",
            ),
        );
    }
    let unavailable = |reason: &str| Availability::unavailable(reason);
    matrix
        .with_op(OpKind::Interrupt, Availability::Supported)
        .with_op(
            OpKind::InterruptCancelQueued,
            if has(capability::INTERRUPT_CANCEL_QUEUED) {
                Availability::Supported
            } else {
                Availability::NeedsFeature {
                    flag: capability::INTERRUPT_CANCEL_QUEUED.into(),
                }
            },
        )
        .with_op(OpKind::QueueEdit, Availability::Supported)
        .with_op(
            OpKind::QueueStart,
            unavailable("Claude runs queued input on its own once the current work ends"),
        )
        .with_op(OpKind::SettingsThread, Availability::Supported)
        .with_op(
            OpKind::SettingsTurn,
            unavailable("Claude settings apply from the next message on"),
        )
        .with_op(
            OpKind::SettingsPersisted,
            unavailable("defaults are set in Agent Settings"),
        )
        .with_op(OpKind::Compact, Availability::Supported)
        .with_op(OpKind::Clear, Availability::Supported)
        .with_op(OpKind::Rename, Availability::Supported)
        .with_op(OpKind::Archive, unavailable("Claude Code has no archive"))
        .with_op(OpKind::RewindFiles, Availability::Supported)
        .with_op(OpKind::Mode, Availability::Supported)
        .with_op(
            OpKind::Review,
            unavailable("Claude has no review operation over its protocol"),
        )
        .with_op(
            OpKind::Goal,
            unavailable("Claude has no session goal operation"),
        )
        .with_op(OpKind::StopChild, Availability::Supported)
        .with_op(OpKind::Answer, Availability::Supported)
        // The speak gate's side call: a forked, unsaved one-shot run.
        .with_op(OpKind::Sample, Availability::Supported)
        .with_op(
            OpKind::McpAuth,
            unavailable("Claude MCP sign-in runs in the terminal (/mcp)"),
        )
}

/// How long a program that looks the same is taken to be the same version.
const VERSION_HOLDS: Duration = Duration::from_secs(60 * 60);

/// What tells one installed program from the next.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ProgramStamp {
    path: PathBuf,
    len: u64,
    modified: std::time::SystemTime,
}

impl ProgramStamp {
    /// `None` for a script: it can start another version than last time
    /// without changing itself.
    fn of(executable: &std::path::Path) -> Option<Self> {
        let path = executable.canonicalize().ok()?;
        let mut start = [0; 2];
        std::io::Read::read_exact(&mut std::fs::File::open(&path).ok()?, &mut start).ok()?;
        if &start == b"#!" {
            return None;
        }
        let found = path.metadata().ok()?;
        Some(Self {
            len: found.len(),
            modified: found.modified().ok()?,
            path,
        })
    }
}

impl HarnessDriver for ClaudeHarness {
    fn opens_ahead(&self) -> bool {
        true
    }

    fn open_ends_when_dropped(&self) -> bool {
        true
    }

    /// An older one, or one not asked yet, is renamed after it opens.
    fn names_new_sessions(&self) -> bool {
        let version = self.state().version;
        version.is_some_and(|version| version.at_least(SESSION_TITLE_MIN))
    }

    fn describe(&self) -> RuntimeInfo {
        let state = self.state();
        RuntimeInfo {
            provider: provider(),
            executable: ExecutableInfo {
                path: self.config.executable.clone(),
                source: self.config.source,
                version: state.version.map(|version| version.to_string()),
                sha256: None,
                other_installs: Vec::new(),
            },
            driver_version: self.config.driver_version.clone(),
            health: match &state.health {
                RuntimeHealth::Ready
                    if self.signed_out.load(std::sync::atomic::Ordering::Relaxed) =>
                {
                    RuntimeHealth::NeedsSetup {
                        reason: SetupReason::SignIn,
                    }
                }
                health => health.clone(),
            },
            manifest: state.manifest.clone(),
        }
    }

    /// A live session's answer needs neither the version check nor the plan
    /// usage, which can take a while.
    fn models<'a>(&'a self, scope: CatalogScope) -> DriverFuture<'a, Vec<DriverModelOption>> {
        Box::pin(async move {
            if let Some(session) = scope.folder.as_ref().and_then(|at| self.live_in(at))
                && let Some(init) = session.initialize.as_ref()
            {
                let mut catalog = catalog_from(init, &[]);
                self.name_default(&session.client, init, &mut catalog).await;
                return Ok(catalog.models);
            }
            Ok(self.catalog(scope).await?.models)
        })
    }

    fn catalog<'a>(&'a self, scope: CatalogScope) -> DriverFuture<'a, Catalog> {
        Box::pin(async move {
            let folder = scope
                .folder
                .clone()
                .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
                .unwrap_or_else(|| PathBuf::from("/"));
            if let Some(session) = scope.session.as_ref().and_then(|session| {
                self.state()
                    .sessions
                    .get(session.as_str())
                    .and_then(Weak::upgrade)
            }) && let Some(init) = session.initialize.clone()
            {
                return Ok(self.with_saved_projects(catalog_from(&init, &self.permission_modes())));
            }
            if let Some(cached) = self.state().catalogs.get(&folder)
                && cached.at.elapsed() < CATALOG_TTL
            {
                return Ok(self.with_saved_projects(cached.catalog.clone()));
            }
            self.validate(&folder)
                .await
                .map_err(|reason| DriverError::Unavailable(format!("{reason:?}")))?;
            // Checked first, so health and a Claude Code update still show. A
            // live session in this folder already answered initialize: its
            // listing is the folder's, and it reads the plan usage without a
            // new Claude Code process (hooks, MCP servers) starting for it.
            if let Some(session) = self.live_in(&folder)
                && let Some(init) = session.initialize.as_ref()
            {
                let mut catalog = catalog_from(init, &self.permission_modes());
                let settings = self.name_default(&session.client, init, &mut catalog).await;
                // A level picked in that session's chat is not the default.
                let picked = session
                    .level_picked
                    .load(std::sync::atomic::Ordering::Relaxed);
                if let Some(settings) = settings.filter(|_| !picked) {
                    name_level(init, &settings, &mut catalog);
                }
                if let Some(last) = self.state().catalogs.get(&folder) {
                    keep_level(&last.catalog, &mut catalog);
                }
                if let Ok(usage) = session.client.get_usage(USAGE_TIMEOUT).await {
                    catalog.usage = super::mapper::plan_usage(&usage);
                }
                return Ok(self.with_saved_projects(catalog));
            }
            // A short-lived process answers initialize with the folder's catalog.
            let options = self.supported(self.config.listing(folder.clone()));
            let (client, _events, init) = ClaudeClient::connect(
                &options,
                ClientConfig::default(),
                &InitializeRequest::default(),
            )
            .await
            .map_err(|error| DriverError::Unavailable(error.to_string()))?;
            // Best effort: API-key accounts and older CLIs have no plan usage.
            let usage = client.get_usage(USAGE_TIMEOUT).await;
            let mut catalog = catalog_from(&init, &self.permission_modes());
            if let Some(settings) = self.name_default(&client, &init, &mut catalog).await {
                name_level(&init, &settings, &mut catalog);
            }
            // The listing doesn't wait for the process to exit (up to 17 s
            // with its grace periods).
            tokio::spawn(async move {
                client.close().await;
            });
            self.state().catalogs.insert(
                folder,
                CachedCatalog {
                    at: Instant::now(),
                    catalog: catalog.clone(),
                },
            );
            // Not cached: a later listing must not repeat an old reading.
            if let Ok(usage) = usage {
                catalog.usage = super::mapper::plan_usage(&usage);
            }
            Ok(self.with_saved_projects(catalog))
        })
    }

    fn sessions<'a>(&'a self, query: SessionQuery) -> DriverFuture<'a, SessionPage> {
        Box::pin(async move {
            let Some(store) = self.store() else {
                return Ok(SessionPage::default());
            };
            let offset = query
                .cursor
                .as_ref()
                .and_then(|cursor| cursor.as_str().parse::<usize>().ok())
                .unwrap_or(0);
            let limit = query
                .limit
                .map_or(SESSION_PAGE_SIZE, |limit| (limit as usize).clamp(1, 200));
            let folder = query.folder.clone();
            let search = query.search.clone().unwrap_or_default();
            let infos = tokio::task::spawn_blocking(move || {
                store
                    .list(folder.as_deref(), true, 0, None)
                    .into_iter()
                    .filter(|info| !info.is_headless() && info.matches(&search))
                    .skip(offset)
                    .take(limit + 1)
                    .collect::<Vec<_>>()
            })
            .await
            .map_err(|error| DriverError::Protocol(error.to_string()))?;
            let cwd = query.folder.clone().unwrap_or_else(|| PathBuf::from("/"));
            let live = self.live_sessions(&cwd).await;
            let own = self.own_pids();
            let more = infos.len() > limit;
            let sessions = infos
                .into_iter()
                .take(limit)
                .filter_map(|info| {
                    let key = SessionKey {
                        provider: provider(),
                        session: ProviderSessionId::new(info.session_id.as_str()).ok()?,
                    };
                    Some(SessionSummary {
                        key,
                        title: info.custom_title.clone(),
                        preview: info.first_prompt.clone().or(Some(info.summary.clone())),
                        folder: info.cwd.as_ref().map(PathBuf::from),
                        updated_at: Some((info.last_modified / 1000) as i64),
                        held_by: holder(&live, &info.session_id, &own).map(held_by),
                        archived: false,
                    })
                })
                .collect();
            Ok(SessionPage {
                sessions,
                next: more
                    .then(|| SessionPageCursor::new((offset + limit).to_string()).ok())
                    .flatten(),
            })
        })
    }

    fn session<'a>(
        &'a self,
        session: &'a ProviderSessionId,
    ) -> DriverFuture<'a, Option<SessionSummary>> {
        Box::pin(async move {
            let Some(store) = self.store() else {
                return Ok(None);
            };
            let id = session.as_str().to_owned();
            let info = tokio::task::spawn_blocking(move || store.info(&id, None))
                .await
                .map_err(|error| DriverError::Protocol(error.to_string()))?;
            let Some(info) = info else {
                return Ok(None);
            };
            let cwd = info
                .cwd
                .as_ref()
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("/"));
            let live = self.live_sessions(&cwd).await;
            let own = self.own_pids();
            Ok(Some(SessionSummary {
                key: SessionKey {
                    provider: provider(),
                    session: session.clone(),
                },
                title: info.custom_title.clone(),
                preview: info.first_prompt.clone().or(Some(info.summary.clone())),
                folder: info.cwd.as_ref().map(PathBuf::from),
                updated_at: Some((info.last_modified / 1000) as i64),
                held_by: holder(&live, &info.session_id, &own).map(held_by),
                archived: false,
            }))
        })
    }

    fn session_updated_at<'a>(
        &'a self,
        session: &'a ProviderSessionId,
    ) -> DriverFuture<'a, Option<i64>> {
        Box::pin(async move {
            let Some(store) = self.store() else {
                return Ok(None);
            };
            let id = session.as_str().to_owned();
            let modified = tokio::task::spawn_blocking(move || store.modified(&id))
                .await
                .map_err(|error| DriverError::Protocol(error.to_string()))?;
            Ok(modified.map(|at| (at / 1000) as i64))
        })
    }

    fn history<'a>(
        &'a self,
        session: &'a ProviderSessionId,
        _folder: Option<&'a std::path::Path>,
    ) -> DriverFuture<'a, Vec<inline_agent_bridge::harness::HistoryTurn>> {
        Box::pin(async move {
            let store = self.store().ok_or_else(|| {
                DriverError::Unavailable("Claude Code has no session store here".to_owned())
            })?;
            let id = session.as_str().to_owned();
            // A session keeps its place under the folder it started in, even
            // when it goes on in another.
            let entries = tokio::task::spawn_blocking(move || store.transcript(&id, None))
                .await
                .map_err(|error| DriverError::Protocol(error.to_string()))?
                .map_err(|error| match error.kind() {
                    std::io::ErrorKind::NotFound => {
                        DriverError::InvalidSession("Claude Code has no such session".to_owned())
                    }
                    _ => DriverError::Unavailable(error.to_string()),
                })?;
            Ok(crate::history::turns(&entries))
        })
    }

    fn open<'a>(&'a self, spec: OpenSpec) -> HarnessFuture<'a, Arc<dyn Session>, OpenError> {
        Box::pin(async move {
            if !spec.folder.is_dir() {
                return Err(OpenError::NeedsSetup(SetupReason::FolderUnavailable {
                    path: spec.folder.display().to_string(),
                }));
            }
            let version = self
                .validate(&spec.folder)
                .await
                .map_err(OpenError::NeedsSetup)?;
            let mut app_copy = false;
            let (start, resumed) = match &spec.mode {
                OpenMode::Start => (SessionStart::new_session(), None),
                OpenMode::Resume { session } => {
                    let took_over = self.state().taken_over.remove(session.as_str());
                    let live = self.live_sessions(&spec.folder).await;
                    if let Some(live) = holder(&live, session.as_str(), &self.own_pids()) {
                        // Claude's app starts its copy again right after a
                        // takeover when the session is on screen. That copy
                        // waits for input and is refreshed after each turn
                        // here, so the app continues from them.
                        if !(took_over && is_app_copy(live)) {
                            return Err(OpenError::HeldElsewhere(held_by(live)));
                        }
                    }
                    // The app's copy of a session taken over from it goes
                    // stale with each turn here. Other sessions are left to
                    // whoever opens them, as with a terminal.
                    app_copy = took_over;
                    if self
                        .store()
                        .and_then(|store| store.find(session.as_str(), None))
                        .is_none()
                    {
                        return Err(OpenError::NotFound);
                    }
                    (
                        SessionStart::Resume {
                            session_id: session.as_str().to_string(),
                        },
                        Some(session.clone()),
                    )
                }
                OpenMode::Fork { session, at } => {
                    if at.is_some() && !resumes_at_message(&self.help(), Some(version)) {
                        return Err(OpenError::Unavailable(Availability::unavailable(
                            "forking at a message needs a newer Claude Code (--resume-session-at)",
                        )));
                    }
                    let at_message = match at {
                        None => None,
                        Some(ForkPoint::Item { item }) => Some(item.as_str().to_string()),
                        // A turn is named by its prompt; the fork keeps the
                        // whole turn, so it is cut at the turn's last entry.
                        Some(ForkPoint::Turn { turn }) => {
                            let store = self.store().ok_or(OpenError::NotFound)?;
                            let id = session.as_str().to_string();
                            let entries =
                                tokio::task::spawn_blocking(move || store.transcript(&id, None))
                                    .await
                                    .map_err(|error| {
                                        OpenError::Driver(DriverError::Unavailable(
                                            error.to_string(),
                                        ))
                                    })?
                                    .map_err(|error| match error.kind() {
                                        std::io::ErrorKind::NotFound => OpenError::NotFound,
                                        _ => OpenError::Driver(DriverError::Unavailable(
                                            error.to_string(),
                                        )),
                                    })?;
                            let end = crate::history::turn_end(&entries, turn.as_str())
                                .ok_or_else(|| {
                                    OpenError::Unavailable(Availability::unavailable(
                                        "the turn to fork at is not in the session",
                                    ))
                                })?;
                            Some(end.to_string())
                        }
                    };
                    (
                        SessionStart::Fork {
                            session_id: session.as_str().to_string(),
                            at_message,
                            new_session_id: Some(uuid::Uuid::new_v4().to_string()),
                        },
                        None,
                    )
                }
            };
            let mut options = self.launch(spec.folder.clone(), start);
            if let Some(model) = &spec.settings.model {
                options.model = Some(model.clone());
            }
            if let Some(effort) = &spec.settings.effort {
                options.effort = Some(effort.clone());
            }
            if let Some(mode) = &spec.settings.permission_mode {
                options.permission_mode = mode.clone();
            }
            // Friendly mode is Claude Code's brief mode, fixed at launch; a
            // mode change applies at the next open.
            options.brief = spec.output_mode == OutputMode::Friendly;
            if options.brief && !self.help().contains("--brief") {
                return Err(OpenError::Unavailable(Availability::unavailable(
                    "Friendly mode needs a newer Claude Code (--brief)",
                )));
            }
            options.retain_supported(&self.help(), Some(version));
            // Claude Code and Claude desktop omit thinking by default: their
            // summaries are the model's self-talk, not updates for the
            // person. What a model writes for the reader still arrives as
            // text, or as a thinking block that has text.
            if version.at_least(THINKING_DISPLAY_MIN) {
                options.thinking_display = Some("omitted".to_owned());
            }
            let session_id = options
                .target_session_id()
                .map(str::to_string)
                .or_else(|| resumed.as_ref().map(|session| session.as_str().to_string()))
                .ok_or_else(|| OpenError::Driver(DriverError::Protocol("no session id".into())))?;
            let key = SessionKey {
                provider: provider(),
                session: ProviderSessionId::new(session_id.as_str())
                    .map_err(|error| OpenError::Driver(DriverError::Protocol(error.to_string())))?,
            };
            let initialize = InitializeRequest {
                append_system_prompt: spec.instructions.clone(),
                title: matches!(spec.mode, OpenMode::Start)
                    .then(|| spec.title.clone())
                    .flatten(),
                per_task_stop_affordance: true,
                // Subagent text arrives under its parent tool call, so
                // Detailed mode nests a subagent's work like Claude Code.
                forward_subagent_text: true,
                // Claude Code's own next-prompt guess (same model, warm
                // cache), shown as the gray placeholder of Inline's composer.
                prompt_suggestions: true,
                hooks: Some(prompt_notes::hooks()),
                ..InitializeRequest::default()
            };
            let servers = self.config.session_servers(&key.session);
            let session = ClaudeSession::connect(
                key,
                spec.folder.clone(),
                &options,
                &initialize,
                servers,
                version,
                self.signed_out.clone(),
                app_copy.then(|| options.command()),
                self.config.acting_tools(),
            )
            .await?;
            // Restore positive consumption facts from the available transcript;
            // the bridge preserves uncertainty when that history cannot be read.
            if let (Some(resumed), Some(store)) = (&resumed, self.store()) {
                let (id, folder) = (resumed.as_str().to_string(), spec.folder.clone());
                let inputs = tokio::task::spawn_blocking(move || {
                    store.sent_inputs(&id, Some(&folder), RESTORED_INPUTS)
                })
                .await
                .map_err(std::io::Error::other)
                .and_then(|read| read)
                .unwrap_or_else(|error| {
                    log::warn!(target: "inline::claude", "input history unavailable during resume: {error}");
                    Vec::new()
                });
                let consumed: Vec<Event> = inputs
                    .into_iter()
                    .rev()
                    .filter_map(|uuid| {
                        Some(Event::Input {
                            id: inline_agent_bridge::harness::InputId::new(uuid.as_str()).ok()?,
                            fact: inline_agent_bridge::harness::InputFact::Consumed {
                                turn: TurnId::new(uuid.as_str()).ok()?,
                            },
                        })
                    })
                    .collect();
                session.inner.emit_all(consumed);
            }
            let capabilities = session.inner.capabilities();
            let manifest = self.manifest(version, &capabilities);
            {
                let mut state = self.state();
                state.manifest = Some(manifest);
                state.sessions.retain(|_, weak| weak.strong_count() > 0);
                state
                    .sessions
                    .insert(session_id, Arc::downgrade(&session.inner));
            }
            Ok(Arc::new(session) as Arc<dyn Session>)
        })
    }

    fn take_over<'a>(
        &'a self,
        session: &'a ProviderSessionId,
    ) -> HarnessFuture<'a, (), TakeOverError> {
        Box::pin(async move {
            let spec = self.agents_command(std::path::Path::new("/"));
            // Without a listing there is no telling who holds the session.
            let live = list_live_sessions(&spec, false, Duration::from_secs(10))
                .await
                .map_err(|error| TakeOverError::Failed(unlisted(&error)))?;
            let own = self.own_pids();
            let holders: Vec<&LiveSession> = live
                .iter()
                .filter(|live| {
                    live.session_id == session.as_str()
                        && !live.pid.is_some_and(|pid| own.contains(&pid))
                })
                .collect();
            // Only Claude's desktop app starts its sessions again by itself;
            // a terminal or another host would just lose its window.
            for holder in &holders {
                let by = held_by(holder);
                if by.surface != HeldSurface::DesktopApp || holder.pid.is_none() {
                    return Err(TakeOverError::NotStoppable(by));
                }
                if !is_idle(holder) {
                    return Err(TakeOverError::Busy(by));
                }
            }
            for holder in holders {
                let Some(pid) = holder.pid else { continue };
                match stop_idle_copy(&spec, session.as_str(), pid).await {
                    Ok(()) => {}
                    Err(StopRefused::Busy) => return Err(TakeOverError::Busy(held_by(holder))),
                    Err(StopRefused::Unlisted(error)) => {
                        return Err(TakeOverError::Failed(unlisted(&error)));
                    }
                    Err(StopRefused::Stuck) => {
                        return Err(TakeOverError::Failed(
                            "Claude's app did not let go of the session".to_owned(),
                        ));
                    }
                }
            }
            self.state().taken_over.insert(session.as_str().to_owned());
            Ok(())
        })
    }
}

fn unlisted(error: &std::io::Error) -> String {
    format!("couldn't see which Claude sessions are open ({error})")
}

/// What a listing taken just now says about one copy of a session.
#[derive(Debug, PartialEq, Eq)]
enum Recheck {
    Gone,
    Idle,
    Busy,
}

fn recheck(live: &[LiveSession], session: &str, pid: u32) -> Recheck {
    match live
        .iter()
        .find(|live| live.session_id == session && live.pid == Some(pid))
    {
        None => Recheck::Gone,
        Some(live) if is_idle(live) => Recheck::Idle,
        Some(_) => Recheck::Busy,
    }
}

#[derive(Debug)]
enum StopRefused {
    /// A turn started in the app since the first listing.
    Busy,
    Unlisted(std::io::Error),
    /// Still running after SIGTERM.
    Stuck,
}

/// Stops copy `pid` of `session` only if a listing taken right before the
/// signal still shows it waiting for input. The listing that found it can be
/// seconds old, and a turn typed in the app since must not be cut off. What
/// is left is the time one listing takes (about 0.1s).
async fn stop_idle_copy(spec: &CommandSpec, session: &str, pid: u32) -> Result<(), StopRefused> {
    let live = list_live_sessions(spec, false, Duration::from_secs(10))
        .await
        .map_err(StopRefused::Unlisted)?;
    match recheck(&live, session, pid) {
        Recheck::Gone => Ok(()),
        Recheck::Busy => Err(StopRefused::Busy),
        Recheck::Idle if stop_process(pid, Duration::from_secs(5)).await => Ok(()),
        Recheck::Idle => Err(StopRefused::Stuck),
    }
}

/// A copy of a session in Claude's desktop app that waits for input, which
/// the app starts again by itself.
fn is_app_copy(live: &LiveSession) -> bool {
    live.kind == "interactive" && is_idle(live) && live.pid.is_some_and(is_desktop_app)
}

fn held_by(live: &LiveSession) -> HeldBy {
    if live.kind == "interactive" && live.pid.is_some_and(is_desktop_app) {
        // The app names its sessions; a process id means nothing there.
        return HeldBy {
            surface: HeldSurface::DesktopApp,
            detail: live.name.clone().filter(|name| !name.trim().is_empty()),
        };
    }
    HeldBy {
        surface: match live.kind.as_str() {
            "background" => HeldSurface::Background,
            "interactive" => HeldSurface::Terminal,
            _ => HeldSurface::Unknown,
        },
        detail: Some(
            [
                live.name.clone(),
                live.pid.map(|pid| format!("pid {pid}")),
                live.status.clone(),
            ]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" · "),
        ),
    }
}

/// Marks the model a thread without a pick runs: `own`, which the person set
/// for Claude Code, else the account's. Claude lists the account's as "Default
/// (recommended)" too. Where the list has that model by its name, only that row
/// stays.
fn name_default(init: &InitializeResponse, own: Option<&str>, catalog: &mut Catalog) {
    let runs = |model: &&ModelInfo, runs: &str| model.resolved_model.as_deref() == Some(runs);
    let account = init.models.iter().find(|model| model.value == "default");
    let mut listed = init.models.iter().filter(|model| model.value != "default");
    let named = account
        .and_then(|account| account.resolved_model.as_deref())
        .and_then(|id| listed.clone().find(|model| runs(model, id)));
    if named.is_some() {
        catalog.models.retain(|model| model.value != "default");
    }
    let default = match own {
        Some(own) => {
            let row = listed.clone().find(|model| model.value == own);
            let row = row.or_else(|| listed.find(|model| runs(model, own)));
            let row = row.or(account.filter(|account| runs(account, own)));
            if row.is_none() {
                let own = DriverModelOption::unlisted_default(own, &catalog.models);
                catalog.models.push(own);
            }
            row.map_or(own, |model| model.value.as_str())
        }
        None => named.map_or("default", |model| model.value.as_str()),
    };
    for model in &mut catalog.models {
        model.is_default = model.value == default;
    }
}

/// Gives the default model the level Claude says it runs at. Claude names only
/// the running model's, so another model that was picked says nothing here.
fn name_level(init: &InitializeResponse, settings: &Value, catalog: &mut Catalog) {
    let applied = |at| settings.pointer(at).and_then(Value::as_str);
    let (Some(runs), Some(level)) = (applied("/applied/model"), applied("/applied/effort")) else {
        return;
    };
    let Some(default) = catalog.models.iter_mut().find(|model| model.is_default) else {
        return;
    };
    let listed = init
        .models
        .iter()
        .find(|model| model.value == default.value);
    let id = listed.and_then(|model| model.resolved_model.as_deref());
    if id.unwrap_or(&default.value) == runs
        && default.reasoning.iter().any(|known| known.value == level)
    {
        default.default_reasoning = Some(level.to_owned());
    }
}

/// Keeps the default's level from the folder's last own listing, where a
/// session with a pick can't say it.
fn keep_level(last: &Catalog, catalog: &mut Catalog) {
    if let Some(default) = catalog.models.iter_mut().find(|model| model.is_default)
        && default.default_reasoning.is_none()
        && let Some(known) = last
            .models
            .iter()
            .find(|model| model.is_default && model.value == default.value)
    {
        default.default_reasoning = known.default_reasoning.clone();
    }
}

fn catalog_from(init: &InitializeResponse, permission_modes: &[String]) -> Catalog {
    let option =
        |value: &str, label: Option<&str>, description: Option<&str>| DriverSettingOption {
            value: value.to_string(),
            label: label.unwrap_or(value).to_string(),
            description: description.map(str::to_string),
            disabled: false,
        };
    Catalog {
        models: init
            .models
            .iter()
            .map(|model| DriverModelOption {
                value: model.value.clone(),
                label: model
                    .display_name
                    .clone()
                    .unwrap_or_else(|| model.value.clone()),
                description: model.description.clone(),
                reasoning: model
                    .supported_effort_levels
                    .iter()
                    .flatten()
                    .map(|level| option(level, None, None))
                    .collect(),
                default_reasoning: None,
                is_default: model.value == "default",
            })
            .collect(),
        speeds: Vec::new(),
        permission_modes: permission_modes
            .iter()
            .map(|mode| {
                option(
                    mode,
                    Some(permission_mode_label(mode)),
                    permission_mode_description(mode),
                )
            })
            .collect(),
        modes: vec![CatalogMode {
            id: ModeId::new("plan").expect("mode id"),
            label: "Plan".into(),
            description: Some("Claude plans without changing anything".into()),
        }],
        commands: init
            .commands
            .iter()
            .map(|command| DriverCommand {
                name: command.name.trim_start_matches('/').to_string(),
                description: command.description.clone().unwrap_or_default(),
                input_hint: command
                    .argument_hint
                    .as_ref()
                    .and_then(Value::as_str)
                    .filter(|hint| !hint.is_empty())
                    .map(str::to_string),
                input: DriverCommandInput::default(),
            })
            .collect(),
        agents: init
            .agents
            .iter()
            .map(|agent| option(&agent.name, None, agent.description.as_deref()))
            .collect(),
        skills: Vec::new(),
        // Saved project roots are added from Claude's global project metadata.
        folders: Vec::new(),
        usage: Vec::new(),
    }
}

fn permission_mode_label(mode: &str) -> &str {
    match mode {
        "default" | "manual" => "Ask before tools",
        "acceptEdits" => "Accept edits",
        "bypassPermissions" => "Full access",
        "plan" => "Plan",
        "dontAsk" => "Don't ask (deny unapproved)",
        "auto" => "Auto",
        other => other,
    }
}

fn permission_mode_description(mode: &str) -> Option<&'static str> {
    match mode {
        "auto" => Some("Claude approves routine actions and asks about risky ones."),
        "bypassPermissions" => Some("Runs commands and edits files without asking."),
        _ => None,
    }
}

struct SessionInner {
    key: SessionKey,
    session_id: String,
    client: ClaudeClient,
    hub: EventHub,
    mapper: Mutex<ClaudeMapper>,
    tracker: Mutex<RunStateTracker>,
    replies: Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    prompt_notes: Mutex<PromptNotes>,
    initialize: Option<InitializeResponse>,
    capabilities: Mutex<Vec<String>>,
    store: Option<SessionStore>,
    cwd: PathBuf,
    /// A level was picked for this process, so going without one takes it
    /// back. Otherwise the person's own settings decide.
    level_picked: std::sync::atomic::AtomicBool,
    /// Inputs written and waiting for their first `command_lifecycle` frame.
    acks: Mutex<HashMap<String, oneshot::Sender<String>>>,
    /// Whether this CLI has sent any lifecycle frame (older ones do not).
    lifecycle_seen: std::sync::atomic::AtomicBool,
    /// Set once a wait ended without any lifecycle frame: this CLI predates
    /// them, so later sends do not wait.
    lifecycle_absent: std::sync::atomic::AtomicBool,
    /// A [`detach_for_steer`] task is running.
    detaching: std::sync::atomic::AtomicBool,
    version: ClaudeVersion,
    /// Shared with the harness: set by a turn that needs sign-in, cleared by
    /// one that completes.
    signed_out: Arc<std::sync::atomic::AtomicBool>,
    /// What a side call launches: this session's program, environment and
    /// model.
    sample: SampleSpec,
    /// A session taken over from Claude's desktop app: how to list live
    /// sessions, to stop the app's waiting copy after each turn so the app
    /// starts it again from the transcript that has the turn.
    app_copy: Option<CommandSpec>,
}

/// The launch a side call (`Op::Sample`) reuses.
struct SampleSpec {
    program: OsString,
    env_set: Vec<(OsString, OsString)>,
    env_remove: Vec<OsString>,
    model: Option<String>,
}

/// How long the speak gate's side call may take.
const SAMPLE_TIMEOUT: Duration = Duration::from_secs(90);

/// Runs `prompt` against the session as it stands, the way Codex's
/// `thread/sample` does: `claude -p` resumes a fork of it that is never
/// saved, with no tools and no MCP servers, so it leaves no trace. The prompt
/// goes on stdin (`--tools` takes several values and would swallow it).
async fn sample(inner: &SessionInner, prompt: &str) -> Result<OpOutcome, OpError> {
    use tokio::io::AsyncWriteExt as _;
    let spec = &inner.sample;
    let mut command = tokio::process::Command::new(&spec.program);
    command
        .args([
            "-p",
            "--resume",
            inner.session_id.as_str(),
            "--fork-session",
            "--no-session-persistence",
            "--output-format",
            "json",
            "--strict-mcp-config",
            "--tools",
            "",
        ])
        .current_dir(&inner.cwd)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(model) = &spec.model {
        command.args(["--model", model]);
    }
    for name in &spec.env_remove {
        command.env_remove(name);
    }
    for (name, value) in &spec.env_set {
        command.env(name, value);
    }
    let mut child = command
        .spawn()
        .map_err(|error| OpError::Rejected(format!("could not start the side call: {error}")))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(prompt.as_bytes())
            .await
            .map_err(|error| OpError::Rejected(format!("side call input: {error}")))?;
    }
    let output = tokio::time::timeout(SAMPLE_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| OpError::Rejected("the side call timed out".to_owned()))?
        .map_err(|error| OpError::Rejected(format!("side call: {error}")))?;
    sampled(&output.stdout, &output.stderr)
}

/// The text of a `claude -p --output-format json` result.
fn sampled(stdout: &[u8], stderr: &[u8]) -> Result<OpOutcome, OpError> {
    let result: Value = serde_json::from_slice(stdout).map_err(|_| {
        OpError::Rejected(format!(
            "the side call failed: {}",
            String::from_utf8_lossy(stderr).trim()
        ))
    })?;
    let text = result
        .get("result")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if result.get("is_error").and_then(Value::as_bool) == Some(true) {
        return Err(OpError::Rejected(format!("the side call failed: {text}")));
    }
    Ok(OpOutcome::Sampled { text })
}

impl SessionInner {
    /// Stops Claude's desktop app's copy of this session if it is waiting for
    /// input, so the app starts it again from the transcript, which now has
    /// the turn that just ended. A copy at work is left alone.
    fn refresh_app_copy(&self) {
        let Some(spec) = self.app_copy.clone() else {
            return;
        };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let session_id = self.session_id.clone();
        let own = self.client.pid();
        runtime.spawn(async move {
            let live = list_live_sessions(&spec, false, Duration::from_secs(10))
                .await
                .unwrap_or_default();
            for copy in live.iter().filter(|live| {
                live.session_id == session_id && live.pid != own && is_app_copy(live)
            }) {
                let Some(pid) = copy.pid else { continue };
                match stop_idle_copy(&spec, &session_id, pid).await {
                    Ok(()) | Err(StopRefused::Busy) => {}
                    Err(refused) => log::warn!(
                        target: "inline::claude",
                        "the desktop app's copy of {session_id} was not refreshed: {refused:?}"
                    ),
                }
            }
        });
    }

    fn emit_all(&self, events: Vec<Event>) {
        for event in events {
            self.emit(event);
        }
    }

    fn emit(&self, event: Event) {
        if let Event::Turn {
            phase: TurnPhase::Completed { outcome, .. },
            ..
        } = &event
        {
            match outcome {
                TurnOutcome::AuthenticationRequired => self
                    .signed_out
                    .store(true, std::sync::atomic::Ordering::Relaxed),
                TurnOutcome::Completed => self
                    .signed_out
                    .store(false, std::sync::atomic::Ordering::Relaxed),
                _ => {}
            }
            self.refresh_app_copy();
        }
        let changed = self
            .tracker
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .apply(&event);
        let is_state = matches!(event, Event::State { .. });
        self.hub.emit(event);
        if let Some(state) = changed.filter(|_| !is_state) {
            self.hub.emit(Event::State { state });
        }
    }

    fn mapper(&self) -> std::sync::MutexGuard<'_, ClaudeMapper> {
        self.mapper
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn prompt_notes(&self) -> std::sync::MutexGuard<'_, PromptNotes> {
        self.prompt_notes
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
    }

    fn capabilities(&self) -> Vec<String> {
        self.capabilities
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .clone()
    }
}

/// Routes the CLI's permission asks to the mapper and parks them until
/// answered.
struct SessionHandler {
    inner: Arc<Mutex<Option<Weak<SessionInner>>>>,
}

impl ControlHandler for SessionHandler {
    fn handle(&self, call: IncomingCall, cancel: CancelSignal) -> BoxFuture<Result<Value, String>> {
        let inner = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .as_ref()
            .and_then(Weak::upgrade);
        Box::pin(async move {
            let Some(inner) = inner else {
                return Err("session is not ready".into());
            };
            if let IncomingRequest::HookCallback(hook) = &call.request {
                return Ok(inner.prompt_notes().answer(&hook.input));
            }
            let mapped = inner.mapper().request(&call.request_id, &call.raw);
            match mapped {
                RequestMapped::Interaction(events) => {
                    let (sender, receiver) = oneshot::channel();
                    inner
                        .replies
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner())
                        .insert(call.request_id.clone(), sender);
                    inner.emit_all(events);
                    drop(cancel);
                    receiver
                        .await
                        .unwrap_or_else(|_| Err("session closed".into()))
                }
                RequestMapped::Reply { response, events } => {
                    inner.emit_all(events);
                    response
                }
                RequestMapped::NotMine => Err(format!(
                    "No handler for control request {}",
                    call.raw["subtype"].as_str().unwrap_or("unknown")
                )),
            }
        })
    }
}

/// One live Claude Code session.
pub struct ClaudeSession {
    inner: Arc<SessionInner>,
}

impl ClaudeSession {
    #[allow(clippy::too_many_arguments)] // One launch's facts, passed once.
    async fn connect(
        key: SessionKey,
        cwd: PathBuf,
        options: &LaunchOptions,
        initialize: &InitializeRequest,
        mcp_servers: Vec<(String, Arc<dyn SdkMcpServer>)>,
        version: ClaudeVersion,
        signed_out: Arc<std::sync::atomic::AtomicBool>,
        app_copy: Option<CommandSpec>,
        acting_tools: Vec<String>,
    ) -> Result<Self, OpenError> {
        let slot = Arc::new(Mutex::new(None));
        let config = ClientConfig {
            handler: Arc::new(SessionHandler {
                inner: slot.clone(),
            }),
            mcp_servers,
            ..ClientConfig::default()
        };
        let (client, mut events) = ClaudeClient::spawn(options, config)
            .map_err(|error| OpenError::Driver(DriverError::Unavailable(error.to_string())))?;
        // Frames that arrive before initialize returns wait in the channel.
        let init = match client.initialize(initialize).await {
            Ok(init) => init,
            Err(error) => {
                let exit = client.wait_exit(Duration::from_secs(3)).await;
                client.close().await;
                let error = ConnectError::Initialize {
                    error,
                    exit: exit.map(Box::new),
                };
                return Err(open_error(error, &cwd));
            }
        };
        let inner = Arc::new(SessionInner {
            session_id: key.session.as_str().to_string(),
            hub: EventHub::new(key.clone(), DEFAULT_HUB_CAPACITY),
            key,
            client,
            mapper: Mutex::new(
                ClaudeMapper::new(Some(cwd.clone())).with_acting_tools(acting_tools),
            ),
            tracker: Mutex::new(RunStateTracker::new(RunState::Idle)),
            replies: Mutex::new(HashMap::new()),
            prompt_notes: Mutex::new(PromptNotes::default()),
            initialize: Some(init),
            capabilities: Mutex::new(Vec::new()),
            store: SessionStore::resolve(&options.env),
            cwd,
            level_picked: std::sync::atomic::AtomicBool::new(options.effort.is_some()),
            acks: Mutex::new(HashMap::new()),
            lifecycle_seen: std::sync::atomic::AtomicBool::new(false),
            lifecycle_absent: std::sync::atomic::AtomicBool::new(false),
            detaching: std::sync::atomic::AtomicBool::new(false),
            version,
            signed_out,
            app_copy,
            sample: {
                let spec = options.command();
                SampleSpec {
                    program: spec.program,
                    env_set: spec.env_set,
                    env_remove: spec.env_remove,
                    model: options.model.clone(),
                }
            },
        });
        *slot.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(Arc::downgrade(&inner));
        let pump = Arc::downgrade(&inner);
        tokio::spawn(async move {
            while let Some(event) = events.recv().await {
                let Some(inner) = pump.upgrade() else {
                    return;
                };
                pump_event(&inner, event);
            }
        });
        Ok(Self { inner })
    }

    async fn write(&self, message: &UserMessage) -> Result<(), SendError> {
        self.inner
            .client
            .send(message)
            .await
            .map_err(|error| match error {
                // Nothing was written.
                ControlError::Closed(reason) => {
                    SendError::Driver(DriverError::ProcessExited(reason))
                }
                // A failed or stalled write: the CLI may or may not have read it.
                ControlError::Unknown(reason) => SendError::Unknown(reason),
                other => SendError::Driver(DriverError::Protocol(other.to_string())),
            })
    }

    async fn requests(&self, requests: Vec<Value>) -> Result<Value, OpError> {
        let mut last = Value::Null;
        for request in requests {
            last = self
                .inner
                .client
                .request(request, Duration::from_secs(60))
                .await
                .map_err(op_error)?;
        }
        Ok(last)
    }
}

/// How long a written input waits for its lifecycle frame.
const LIFECYCLE_ACK_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// How Claude Code Desktop clears the way for a steer waiting on a tool: work
/// this old moves to the background, retrying while Claude has not registered
/// it yet (a few seconds into a command), for a limited number of tools.
const STEER_DETACH_MIN_AGE: std::time::Duration = std::time::Duration::from_secs(3);
const STEER_DETACH_RETRY: std::time::Duration = std::time::Duration::from_secs(1);
const STEER_DETACH_WINDOW: std::time::Duration = std::time::Duration::from_secs(18);
const STEER_DETACH_MAX_TOOLS: usize = 2;

/// Moves what a person's steer waits on to the background until the CLI takes
/// the steer. Best effort: whatever stays, the steer lands when it ends.
async fn detach_for_steer(session: Weak<SessionInner>) {
    let deadline = tokio::time::Instant::now() + STEER_DETACH_WINDOW;
    let mut detached = HashSet::new();
    while tokio::time::Instant::now() < deadline && detached.len() < STEER_DETACH_MAX_TOOLS {
        let Some(inner) = session.upgrade() else {
            return;
        };
        let tools = {
            let mapper = inner.mapper();
            if !mapper.has_unread_steer() {
                break;
            }
            mapper.detachable_tools(STEER_DETACH_MIN_AGE)
        };
        for tool in tools {
            if detached.contains(&tool) {
                continue;
            }
            match inner.client.background_tasks(Some(tool.as_str())).await {
                Ok(response) if response["backgrounded"] == json!(true) => {
                    detached.insert(tool);
                }
                Ok(_) => {}
                // Background tasks are off, or the session is gone.
                Err(_) => {
                    inner
                        .detaching
                        .store(false, std::sync::atomic::Ordering::Release);
                    return;
                }
            }
        }
        drop(inner);
        tokio::time::sleep(STEER_DETACH_RETRY).await;
    }
    if let Some(inner) = session.upgrade() {
        inner
            .detaching
            .store(false, std::sync::atomic::Ordering::Release);
    }
}

fn pump_event(inner: &SessionInner, event: ClientEvent) {
    match event {
        ClientEvent::Message(message) => {
            if let crate::wire::MessageKind::Init(init) = &message.kind
                && !init.capabilities.is_empty()
            {
                *inner
                    .capabilities
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner()) = init.capabilities.clone();
            }
            if let crate::wire::MessageKind::CommandLifecycle(lifecycle) = &message.kind {
                inner
                    .lifecycle_seen
                    .store(true, std::sync::atomic::Ordering::Release);
                inner
                    .lifecycle_absent
                    .store(false, std::sync::atomic::Ordering::Release);
                if let Some(waiter) = inner
                    .acks
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .remove(&lifecycle.command_uuid)
                {
                    let _ = waiter.send(lifecycle.state.clone());
                }
                inner
                    .prompt_notes()
                    .lifecycle(&lifecycle.command_uuid, &lifecycle.state);
            }
            let events = inner.mapper().message(&message);
            inner.emit_all(events);
        }
        ClientEvent::RequestCancelled { request_id } => {
            // Only permission asks park a reply; other requests open no card.
            let parked = inner
                .replies
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .remove(&request_id)
                .is_some();
            if parked {
                let events = inner.mapper().cancelled(&request_id);
                inner.emit_all(events);
            }
        }
        ClientEvent::Gap { lost, partial } => {
            inner.emit(Event::Notice(inline_agent_bridge::harness::Notice {
                level: if lost > 0 {
                    inline_agent_bridge::harness::NoticeLevel::Warning
                } else {
                    inline_agent_bridge::harness::NoticeLevel::Info
                },
                code: "native_gap".into(),
                message: Some(format!(
                    "{lost} Claude frames were dropped while the bridge fell behind; the session history is the source of truth"
                )),
                native: json!({"lost": lost, "partial": partial}),
            }));
            if lost > 0 {
                // Turn and interaction state may be stale until the next boundary.
                inner.emit(Event::State {
                    state: RunState::Unknown,
                });
            }
        }
        ClientEvent::Malformed { line, error } => {
            inner.emit(Event::Notice(inline_agent_bridge::harness::Notice {
                level: inline_agent_bridge::harness::NoticeLevel::Warning,
                code: "malformed_frame".into(),
                message: Some(error),
                native: json!({"line": line}),
            }));
        }
        ClientEvent::Exited(report) => {
            inner
                .replies
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .clear();
            let events = inner.mapper().connection_lost();
            inner.emit_all(events);
            let state = match report.startup_failure() {
                Some(failure) => RunState::Waiting {
                    on: inline_agent_bridge::harness::WaitingOn::Setup {
                        reason: setup_reason(
                            failure.reason(),
                            &report.describe(),
                            Some(&inner.cwd),
                        ),
                    },
                },
                None => RunState::Offline,
            };
            inner.emit(Event::State { state });
        }
    }
}

impl Session for ClaudeSession {
    fn key(&self) -> &SessionKey {
        &self.inner.key
    }

    fn availability(&self) -> AvailabilityMatrix {
        availability(&self.inner.capabilities(), self.inner.version)
    }

    fn events(&self) -> EventStream {
        self.inner.hub.subscribe()
    }

    fn send<'a>(&'a self, input: Input) -> HarnessFuture<'a, InputReceipt, SendError> {
        Box::pin(async move {
            let availability = self.availability().delivery(input.delivery.kind());
            if !availability.is_supported() {
                return Err(SendError::Unavailable(availability));
            }
            if uuid::Uuid::parse_str(input.id.as_str()).is_err() {
                return Err(SendError::Rejected(
                    "Claude correlates inputs by uuid; the input id must be a UUID".into(),
                ));
            }
            let active = self.inner.mapper().turn().cloned();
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
            let prompt_hook = self.inner.prompt_notes().available();
            let Outgoing {
                before,
                prompt_note,
                mut message,
            } = outgoing(&self.inner.session_id, &input, prompt_hook);
            // Typing while Claude works: a person's steer cuts the model at
            // once, as Codex does, and otherwise clears the way once written.
            let person_steer =
                matches!(
                    input.delivery,
                    Delivery::Steer {
                        priority: SteerPriority::Next,
                        ..
                    }
                ) && matches!(input.origin, Origin::Owner { .. } | Origin::Teammate { .. });
            {
                let mut mapper = self.inner.mapper();
                let cut = person_steer && mapper.steer_can_cut();
                if cut {
                    message.priority = Some(Priority::Now);
                }
                match &input.delivery {
                    Delivery::Passive => mapper.sent_passive(&input.id),
                    Delivery::Steer { priority, .. } => {
                        mapper.sent(&input.id, false);
                        mapper.sent_steer(&input.id, cut || *priority == SteerPriority::Now);
                    }
                    delivery => mapper.sent(&input.id, matches!(delivery, Delivery::Turn)),
                }
            }
            let wait_on_tools = person_steer && message.priority == Some(Priority::Next);
            // This goes first, so Claude folds it into this input.
            if let Some(before) = &before {
                self.inner.mapper().sent_note(&before.uuid);
                if let Err(error) = self.write(before).await {
                    self.inner.mapper().forget_sent(&input.id);
                    return Err(error);
                }
            }
            let (ack, acked) = oneshot::channel();
            self.inner
                .acks
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .insert(input.id.as_str().to_string(), ack);
            // Claude asks for it as soon as it reads the message.
            if let Some(note) = prompt_note {
                self.inner
                    .prompt_notes()
                    .wait(input.id.as_str(), &input.content.text, note);
            }
            if let Err(error) = self.write(&message).await {
                self.inner.prompt_notes().forget(input.id.as_str());
                self.inner
                    .acks
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .remove(input.id.as_str());
                // Nothing reached stdin: the input was never sent.
                if matches!(error, SendError::Driver(_)) {
                    self.inner.mapper().forget_sent(&input.id);
                }
                return Err(error);
            }
            if wait_on_tools
                && !self
                    .inner
                    .detaching
                    .swap(true, std::sync::atomic::Ordering::AcqRel)
            {
                tokio::spawn(detach_for_steer(Arc::downgrade(&self.inner)));
            }
            // A written line is not an accepted input: wait for Claude's own
            // lifecycle frame for this UUID.
            let wait = if self
                .inner
                .lifecycle_absent
                .load(std::sync::atomic::Ordering::Acquire)
            {
                std::time::Duration::ZERO
            } else {
                LIFECYCLE_ACK_TIMEOUT
            };
            let lifecycle = match tokio::time::timeout(wait, acked).await {
                Ok(Ok(state)) => Some(state),
                _ => {
                    self.inner
                        .acks
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner())
                        .remove(input.id.as_str());
                    if self
                        .inner
                        .lifecycle_seen
                        .load(std::sync::atomic::Ordering::Acquire)
                    {
                        return Err(SendError::Unknown(
                            "Claude did not acknowledge the input".into(),
                        ));
                    }
                    // A CLI without lifecycle frames: only the write is known.
                    self.inner
                        .lifecycle_absent
                        .store(true, std::sync::atomic::Ordering::Release);
                    None
                }
            };
            if let Some(state @ ("refused" | "discarded")) = lifecycle.as_deref() {
                return Err(SendError::Rejected(format!("Claude {state} the input")));
            }
            let disposition = match &input.delivery {
                Delivery::Turn => InputDisposition::Started {
                    turn: TurnId::new(input.id.as_str())
                        .map_err(|error| SendError::Rejected(error.to_string()))?,
                },
                Delivery::Steer { expected_turn, .. } => InputDisposition::Steered {
                    turn: expected_turn.clone(),
                },
                Delivery::Queue => {
                    let events = self.inner.mapper().queued(&input.id, &input.content.text);
                    self.inner.emit_all(events);
                    InputDisposition::Queued {
                        entry: QueueEntryId::new(input.id.as_str()).ok(),
                    }
                }
                Delivery::Passive => InputDisposition::Absorbed,
            };
            let mut native = message.to_value();
            native["inline_ack"] = json!(lifecycle.as_deref().unwrap_or("written"));
            // Without a lifecycle frame only the write is known; the turn
            // that consumes it confirms it.
            let acceptance = if lifecycle.is_some() {
                inline_agent_bridge::harness::Acceptance::Accepted
            } else {
                inline_agent_bridge::harness::Acceptance::Written
            };
            Ok(InputReceipt {
                input: input.id,
                disposition,
                native,
                acceptance,
            })
        })
    }

    fn control<'a>(&'a self, op: Op) -> HarnessFuture<'a, OpOutcome, OpError> {
        Box::pin(async move {
            let availability = self.availability().op(op.kind());
            if !availability.is_supported() {
                return Err(OpError::Unavailable(availability));
            }
            if let Op::Settings { scope, .. } = &op
                && *scope != SettingsScope::Thread
            {
                return Err(OpError::Unavailable(self.availability().op(op.kind())));
            }
            match &op {
                Op::Answer {
                    interaction,
                    response,
                    by,
                } => {
                    let plan = self.inner.mapper().answer(interaction, response, *by)?;
                    let reply = self
                        .inner
                        .replies
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner())
                        .remove(&plan.request_id);
                    let Some(reply) = reply else {
                        return Err(OpError::InteractionNotPending);
                    };
                    if reply.send(Ok(plan.response.clone())).is_err() {
                        return Err(OpError::Unknown(
                            "the ask was withdrawn while answering".into(),
                        ));
                    }
                    self.inner.emit_all(plan.events);
                    return Ok(OpOutcome::Accepted {
                        native: plan.response,
                    });
                }
                Op::Rename { title } => {
                    let native = match self
                        .inner
                        .client
                        .rename_session(title, Some(&self.inner.session_id))
                        .await
                    {
                        Ok(native) => native,
                        // CLIs without rename_session: write the store entry.
                        Err(ControlError::Refused { .. }) => {
                            let store = self.inner.store.clone().ok_or_else(|| {
                                OpError::Rejected("no Claude session store".into())
                            })?;
                            store
                                .rename(&self.inner.session_id, title, Some(&self.inner.cwd))
                                .map_err(|error| OpError::Rejected(error.to_string()))?;
                            json!({"renamed_in_store": true})
                        }
                        Err(other) => return Err(op_error(other)),
                    };
                    self.inner.emit(Event::Renamed {
                        title: title.clone(),
                    });
                    return Ok(OpOutcome::Accepted { native });
                }
                // As Codex: a side call reads finished turns only.
                Op::Sample { prompt } => {
                    if self.inner.mapper().turn().is_some() {
                        return Err(OpError::Rejected("a turn is running".to_owned()));
                    }
                    return sample(&self.inner, prompt).await;
                }
                Op::Interrupt { .. } => {
                    let changed = self
                        .inner
                        .tracker
                        .lock()
                        .unwrap_or_else(|poison| poison.into_inner())
                        .stopping()
                        .clone();
                    self.inner.hub.emit(Event::State { state: changed });
                }
                _ => {}
            }
            if let Op::Interrupt { .. } = op {
                self.inner.mapper().stop_requested();
            }
            let level_picked = &self.inner.level_picked;
            match op_plan(&op, level_picked.load(std::sync::atomic::Ordering::Relaxed)) {
                OpPlan::Control(requests) => {
                    let native = self.requests(requests).await?;
                    if let Op::Settings { change, .. } = &op
                        && (change.model.is_some() || change.effort.is_some())
                    {
                        let picked = change.effort.is_some();
                        level_picked.store(picked, std::sync::atomic::Ordering::Relaxed);
                    }
                    if let Op::Interrupt { .. } = op {
                        let receipt = serde_json::from_value(native.clone()).unwrap_or_default();
                        let events = self.inner.mapper().interrupt_receipt(&receipt);
                        self.inner.emit_all(events);
                    }
                    Ok(OpOutcome::Accepted { native })
                }
                OpPlan::SlashCommand(command) => {
                    let mut message = UserMessage::text(command);
                    message.session_id = self.inner.session_id.clone();
                    let busy = self.inner.mapper().turn().is_some();
                    if busy {
                        message = message.with_priority(Priority::Later);
                    }
                    let id = inline_agent_bridge::harness::InputId::new(message.uuid.as_str())
                        .map_err(|error| OpError::Rejected(error.to_string()))?;
                    {
                        let mut mapper = self.inner.mapper();
                        mapper.sent(&id, !busy);
                        if !busy {
                            mapper.sent_command();
                        }
                    }
                    self.inner.client.send(&message).await.map_err(op_error)?;
                    let turn = TurnId::new(message.uuid.as_str())
                        .map_err(|error| OpError::Rejected(error.to_string()))?;
                    Ok(OpOutcome::TurnStarted { turn })
                }
                OpPlan::Session => Err(OpError::Unavailable(Availability::unavailable(
                    "not available for Claude yet",
                ))),
                OpPlan::Unavailable(reason) => {
                    Err(OpError::Unavailable(Availability::unavailable(reason)))
                }
            }
        })
    }

    fn live_work(&self) -> LiveWork {
        let mapper = self.inner.mapper();
        LiveWork {
            turn: mapper.turn().cloned(),
            children: mapper.live_children(),
            interactions: mapper.pending_interactions(),
            queued: mapper.queue().to_vec(),
            wakeups: mapper.live_wakeups(chrono::Utc::now().timestamp_millis()),
        }
    }

    fn has_ended(&self) -> bool {
        self.inner.client.is_closed()
    }

    fn unavailable_mcp_servers(&self) -> Vec<UnavailableMcpServer> {
        self.inner.mapper().unavailable_mcp_servers().to_vec()
    }

    fn release<'a>(&'a self) -> HarnessFuture<'a, Released, OpError> {
        Box::pin(async move {
            let live = self.live_work();
            // Queued input stays pending in Inline instead of running unattended.
            // All at once and with one deadline: closing ends whatever a
            // stuck CLI does not answer for.
            let client = &self.inner.client;
            let queued = join_all(live.queued.iter().map(|queued| {
                timeout(
                    RELEASE_REQUESTS,
                    client.cancel_async_message(queued.entry.as_str()),
                )
            }));
            let children = join_all(
                live.children
                    .iter()
                    .map(|child| timeout(RELEASE_REQUESTS, client.stop_task(child.id.as_str()))),
            );
            tokio::join!(queued, children);
            self.inner.emit(Event::State {
                state: RunState::Releasing,
            });
            // Closing stdin, then the supervisor's escalation; the session is
            // free for another client only once the process has exited.
            let exited = self.inner.client.close().await.is_some();
            let outcome = if exited {
                self.inner.emit(Event::State {
                    state: RunState::Released,
                });
                ReleaseOutcome::NativeReleased
            } else {
                ReleaseOutcome::Unsubscribed
            };
            Ok(Released {
                key: self.inner.key.clone(),
                outcome,
            })
        })
    }
}

fn op_error(error: ControlError) -> OpError {
    match error {
        ControlError::Refused { message, .. } => OpError::Rejected(message),
        ControlError::Timeout { subtype } => OpError::Unknown(format!("{subtype} timed out")),
        ControlError::Closed(reason) => OpError::Driver(DriverError::ProcessExited(reason)),
        ControlError::Unknown(reason) => OpError::Unknown(reason),
        ControlError::Malformed { message, .. } => OpError::Driver(DriverError::Protocol(message)),
    }
}

fn open_error(error: ConnectError, folder: &Path) -> OpenError {
    if let Some(failure) = error.startup_failure() {
        return match failure {
            crate::wire::StartupFailure::SessionHeldByBackground => {
                OpenError::HeldElsewhere(HeldBy {
                    surface: HeldSurface::Background,
                    detail: Some("running as a background session".into()),
                })
            }
            other => OpenError::NeedsSetup(setup_reason(
                other.reason(),
                &error.to_string(),
                Some(folder),
            )),
        };
    }
    let text = error.to_string();
    let exit = match &error {
        ConnectError::Initialize {
            exit: Some(exit), ..
        } => exit.describe(),
        _ => String::new(),
    };
    // Its file can still be there, with only a title in it.
    if [&text, &exit]
        .iter()
        .any(|said| said.contains("No conversation found with session ID"))
    {
        return OpenError::NotFound;
    }
    OpenError::Driver(DriverError::Unavailable(text))
}

#[cfg(test)]
mod program_tests {
    use super::ProgramStamp;

    /// An installed program is known again until an update puts another in its
    /// place, also behind a link. A script always has to be asked.
    #[test]
    fn a_program_is_known_until_it_is_replaced() {
        let dir = std::env::temp_dir().join(format!("inline-stamp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let (old, new, link) = (dir.join("1.0"), dir.join("2.0"), dir.join("claude"));
        std::fs::write(&old, b"\xcf\xfa old").unwrap();
        std::fs::write(&new, b"\xcf\xfa newer").unwrap();
        std::os::unix::fs::symlink(&old, &link).unwrap();
        let first = ProgramStamp::of(&link);
        assert!(first.is_some());
        assert_eq!(first, ProgramStamp::of(&link));
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink(&new, &link).unwrap();
        assert_ne!(first, ProgramStamp::of(&link));
        std::fs::write(&old, b"#!/bin/sh\nexec claude-1").unwrap();
        assert_eq!(ProgramStamp::of(&old), None);
        assert_eq!(ProgramStamp::of(&dir.join("gone")), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}

#[cfg(test)]
mod launch_tests {
    use inline_agent_bridge::StdioMcpTool;

    use super::*;

    #[test]
    fn only_a_session_claude_does_not_have_is_gone() {
        let error = |stderr: &str| ConnectError::Initialize {
            error: ControlError::Unknown("the process ended".into()),
            exit: Some(Box::new(crate::client::ExitReport {
                read_error: Some(stderr.into()),
                ..Default::default()
            })),
        };
        let folder = Path::new("/tmp");
        assert_eq!(
            open_error(
                error("No conversation found with session ID: 0b6d8144"),
                folder
            ),
            OpenError::NotFound
        );
        assert!(matches!(
            open_error(error("model not found"), folder),
            OpenError::Driver(_)
        ));
    }

    #[test]
    fn stdio_servers_and_chrome_reach_the_launch_arguments() {
        let mut config = ClaudeHarnessConfig::new("/usr/local/bin/claude", "0.0.0");
        config.chrome = true;
        config.stdio_mcp_servers = vec![StdioMcpServer {
            name: "computer".into(),
            command: "/usr/local/bin/inline".into(),
            args: vec!["computer-use".into(), "mcp".into()],
            tools: vec![
                StdioMcpTool::new("snapshot", true),
                StdioMcpTool::new("click", false),
                StdioMcpTool::new("screenshot", true),
            ],
        }];
        let args = config
            .launch(PathBuf::from("/tmp"), SessionStart::Fresh)
            .cli_arguments();
        assert!(args.contains(&"--chrome".to_owned()));
        // Only the tools that look skip the permission mode.
        assert!(args.contains(
            &"--allowedTools=mcp__computer__snapshot,mcp__computer__screenshot".to_owned()
        ));
        let mcp = args
            .iter()
            .find_map(|arg| arg.strip_prefix("--mcp-config="))
            .expect("an MCP config");
        let mcp: Value = serde_json::from_str(mcp).unwrap();
        assert_eq!(mcp["mcpServers"]["computer"]["type"], "stdio");
    }

    #[test]
    fn plain_config_adds_neither() {
        let config = ClaudeHarnessConfig::new("/usr/local/bin/claude", "0.0.0");
        let args = config
            .launch(PathBuf::from("/tmp"), SessionStart::Fresh)
            .cli_arguments();
        assert!(!args.contains(&"--chrome".to_owned()));
        assert!(!args.iter().any(|arg| arg.starts_with("--mcp-config")));
    }
}

#[cfg(test)]
mod catalog_tests {
    use super::*;

    #[test]
    fn a_listing_runs_no_hooks_and_starts_no_mcp_servers() {
        let mut config = ClaudeHarnessConfig::new("claude", "0.0.0");
        config.stdio_mcp_servers = vec![StdioMcpServer {
            name: "computer".to_owned(),
            command: PathBuf::from("inline"),
            args: Vec::new(),
            tools: Vec::new(),
        }];
        let args = |options: LaunchOptions| options.cli_arguments();
        let has = |args: &[String], flag: &str| args.iter().any(|arg| arg.starts_with(flag));

        let session = args(config.launch(PathBuf::from("/"), SessionStart::Fresh));
        assert!(has(&session, "--mcp-config=") && !has(&session, "--settings"));

        let listing = args(config.listing(PathBuf::from("/")));
        assert!(!has(&listing, "--mcp-config="));
        assert!(listing.contains(&"--strict-mcp-config".to_owned()));
        // Older Claude Code ignores it as one word (`--settings=…`).
        assert!(
            listing
                .windows(2)
                .any(|pair| pair == ["--settings", r#"{"disableAllHooks":true}"#])
        );
    }

    /// The answers of Claude Code 2.1.356.
    #[test]
    fn the_default_is_what_a_thread_without_a_pick_runs() {
        let mut init: InitializeResponse = serde_json::from_value(json!({"models": [
            {"value": "default", "resolvedModel": "claude-opus-5-6",
             "displayName": "Default (recommended)",
             "description": "Opus 5.6 · For complex work and everyday tasks"},
            {"value": "opus", "resolvedModel": "claude-opus-5-6", "displayName": "Opus 5.6"},
            {"value": "sonnet", "resolvedModel": "claude-sonnet-5-6", "displayName": "Sonnet 5.6"}
        ]}))
        .unwrap();
        let rows = |init: &InitializeResponse, own: Option<&str>| {
            let mut catalog = catalog_from(init, &[]);
            name_default(init, own, &mut catalog);
            let mut defaults = catalog.models.iter().filter(|model| model.is_default);
            let default = defaults.next().unwrap().value.clone();
            assert!(defaults.next().is_none());
            let labels = catalog.models.into_iter().map(|model| model.label);
            (default, labels.collect::<Vec<_>>())
        };
        let known = ["Opus 5.6", "Sonnet 5.6"];
        for (own, value) in [
            (None, "opus"),
            // Set for Claude Code by its short or full name.
            (Some("sonnet"), "sonnet"),
            (Some("claude-opus-5-6"), "opus"),
            (Some("claude-sonnet-5-6"), "sonnet"),
        ] {
            let (default, labels) = rows(&init, own);
            assert_eq!(default, value);
            assert_eq!(labels, known);
        }
        let unlisted = "claude-opus-4-8";
        let (default, labels) = rows(&init, Some(unlisted));
        assert_eq!(default, unlisted);
        assert_eq!(labels, [known[0], known[1], unlisted]);
        // The account's model isn't listed by its name.
        init.models.remove(1);
        for own in [None, Some("claude-opus-5-6")] {
            let (default, labels) = rows(&init, own);
            assert_eq!(default, "default");
            assert_eq!(labels, ["Default (recommended)", "Sonnet 5.6"]);
        }
    }

    #[test]
    fn the_default_model_has_the_level_claude_runs_it_at() {
        let init: InitializeResponse = serde_json::from_value(json!({"models": [
            {"value": "default", "resolvedModel": "claude-opus-5-6",
             "displayName": "Default (recommended)"},
            {"value": "opus", "resolvedModel": "claude-opus-5-6", "displayName": "Opus 5.6",
             "supportedEffortLevels": ["low", "medium", "high"]},
            {"value": "sonnet", "resolvedModel": "claude-sonnet-5-6", "displayName": "Sonnet 5.6",
             "supportedEffortLevels": ["low", "medium", "high"]}
        ]}))
        .unwrap();
        let listed = |model: &str, effort: Value| {
            let mut catalog = catalog_from(&init, &[]);
            name_default(&init, None, &mut catalog);
            let settings = json!({"applied": {"model": model, "effort": effort}});
            name_level(&init, &settings, &mut catalog);
            catalog
        };
        let levels = |catalog: &Catalog| {
            let models = catalog.models.iter();
            models
                .map(|model| model.default_reasoning.clone())
                .collect::<Vec<_>>()
        };
        let known = listed("claude-opus-5-6", json!("medium"));
        assert_eq!(levels(&known), [Some("medium".to_owned()), None]);
        // A session on another model, a level the model doesn't list, none.
        for (model, effort) in [
            ("claude-sonnet-5-6", json!("high")),
            ("claude-opus-5-6", json!("ultra")),
            ("claude-opus-5-6", Value::Null),
        ] {
            let mut catalog = listed(model, effort);
            assert_eq!(levels(&catalog), [None, None]);
            keep_level(&known, &mut catalog);
            assert_eq!(levels(&catalog), levels(&known));
        }
        // An older Claude Code doesn't say.
        let mut catalog = catalog_from(&init, &[]);
        name_default(&init, None, &mut catalog);
        name_level(&init, &json!({}), &mut catalog);
        assert_eq!(levels(&catalog), [None, None]);
    }
}

#[cfg(test)]
mod sample_tests {
    use super::*;

    #[test]
    fn a_side_call_returns_its_result_text_or_why_it_failed() {
        let ok = br#"{"type":"result","subtype":"success","is_error":false,"result":"{\"speak\": false}"}"#;
        assert_eq!(
            sampled(ok, b"").unwrap(),
            OpOutcome::Sampled {
                text: "{\"speak\": false}".to_owned()
            }
        );
        let refused = br#"{"type":"result","is_error":true,"result":"No conversation found"}"#;
        assert!(matches!(
            sampled(refused, b""),
            Err(OpError::Rejected(reason)) if reason.contains("No conversation found")
        ));
        assert!(matches!(
            sampled(b"", b"Invalid API key"),
            Err(OpError::Rejected(reason)) if reason.contains("Invalid API key")
        ));
    }

    #[test]
    fn claude_offers_the_speak_gate_side_call() {
        let matrix = availability(&[], CORE_FLOOR);
        assert!(matrix.op(OpKind::Sample).is_supported());
    }
}

#[cfg(test)]
mod takeover_tests {
    use super::*;

    fn copy(pid: u32, status: &str) -> LiveSession {
        LiveSession {
            pid: Some(pid),
            kind: "interactive".into(),
            session_id: "s".into(),
            status: Some(status.into()),
            ..LiveSession::default()
        }
    }

    #[test]
    fn a_copy_is_stopped_only_while_the_latest_listing_shows_it_waiting() {
        assert_eq!(recheck(&[copy(7, "idle")], "s", 7), Recheck::Idle);
        // A turn typed in the app since the first listing.
        assert_eq!(recheck(&[copy(7, "busy")], "s", 7), Recheck::Busy);
        // No status reported is not a copy known to be waiting.
        let mut unknown = copy(7, "idle");
        unknown.status = None;
        assert_eq!(recheck(&[unknown], "s", 7), Recheck::Busy);
        // Already gone, or another process or session.
        assert_eq!(recheck(&[], "s", 7), Recheck::Gone);
        assert_eq!(recheck(&[copy(8, "busy")], "s", 7), Recheck::Gone);
        assert_eq!(recheck(&[copy(7, "busy")], "other", 7), Recheck::Gone);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_listing_takes_nothing_over() {
        // `false agents --json` fails like a claude that cannot list.
        let harness = ClaudeHarness::new(ClaudeHarnessConfig::new(
            std::path::PathBuf::from("/usr/bin/false"),
            "test",
        ));
        let session = ProviderSessionId::new("4f9d7f0e-2a8b-4c1d-9e3f-5a6b7c8d9e0f").unwrap();
        assert!(matches!(
            harness.take_over(&session).await,
            Err(TakeOverError::Failed(message)) if message.starts_with("couldn't see which Claude sessions are open")
        ));
        assert!(harness.state().taken_over.is_empty());
    }
}

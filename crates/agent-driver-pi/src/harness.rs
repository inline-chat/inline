//! Pi on the bridge v2 session contract.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use inline_agent_bridge::harness::{Availability, Event};
use inline_agent_bridge::harness::{
    CapabilityManifest, Catalog, CatalogScope, CompatTier, ExecutableInfo, ExecutableSource,
    HarnessDriver, HarnessFuture, HistoryTurn, OpenError, OpenMode, OpenSpec, RuntimeHealth,
    RuntimeInfo, Session, SessionKey, SessionPage, SessionQuery, SessionSummary, SetupReason,
};
use inline_agent_bridge::{
    DriverCommand, DriverCommandInput, DriverError, DriverFuture, DriverModelOption,
    DriverSettingOption, HostToolConfiguration, ProviderId, ProviderSessionId, SessionPageCursor,
    StdioMcpServer,
};
use inline_agent_driver_acp::{InlineToolsGrant, InlineToolsServer};
use serde_json::{Value, json};

use crate::mapper::{Mapper, model_option};
use crate::rpc::{Launch, PiProcess, RpcError, command};
use crate::session::{PiSession, SessionInner, pi_availability, pump};
use crate::store;

/// How long Pi gets to start and report its state.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a catalog read from a throwaway process stays fresh.
const CATALOG_TTL: Duration = Duration::from_secs(60);
/// Default session browser page.
const DEFAULT_PAGE: usize = 50;
const MAX_PAGE: usize = 200;
/// Thinking levels Pi accepts, lowest first.
const THINKING_LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/// How to run Pi.
#[derive(Clone, Debug)]
pub struct PiHarnessConfig {
    /// The `pi` executable chosen at setup.
    pub executable: PathBuf,
    /// Its version, when known.
    pub version: Option<String>,
    /// This driver's version, for telemetry.
    pub driver_version: String,
    /// Inline's tools, served to every session over stdio MCP.
    pub host_tools: Option<HostToolConfiguration>,
    /// More stdio MCP servers every session gets (computer use).
    pub stdio_mcp_servers: Vec<StdioMcpServer>,
    /// Environment names removed from Pi's environment.
    pub scrub_env: Vec<OsString>,
    /// `--agent-dir`, when not Pi's default.
    pub agent_dir: Option<PathBuf>,
    /// Where per-session launch files go; the system temp folder otherwise.
    pub scratch_root: Option<PathBuf>,
    /// Arguments added to every launch.
    pub extra_args: Vec<String>,
}

impl PiHarnessConfig {
    pub fn new(executable: PathBuf, driver_version: impl Into<String>) -> Self {
        Self {
            executable,
            version: None,
            driver_version: driver_version.into(),
            host_tools: None,
            stdio_mcp_servers: Vec::new(),
            scrub_env: Vec::new(),
            agent_dir: None,
            scratch_root: None,
            extra_args: Vec::new(),
        }
    }
}

type Live = Arc<Mutex<HashMap<String, Weak<SessionInner>>>>;

/// The Pi harness on one machine.
pub struct PiHarness {
    config: PiHarnessConfig,
    provider: ProviderId,
    tools: Option<InlineToolsServer>,
    live: Live,
    catalogs: tokio::sync::Mutex<HashMap<PathBuf, (Instant, Catalog)>>,
}

impl PiHarness {
    /// A harness. Inline's tools need a Tokio runtime to serve.
    pub fn new(config: PiHarnessConfig) -> Self {
        let live: Live = Arc::default();
        let tools = config.host_tools.clone().and_then(|configuration| {
            let live = live.clone();
            InlineToolsServer::bind(
                configuration,
                Arc::new(move |session: &ProviderSessionId| {
                    let inner = live.lock().expect("pi live poisoned").get(session.as_str())?.upgrade()?;
                    inner.running_turn()
                }),
            )
            .inspect_err(|error| {
                log::warn!(target: "inline_agent_driver_pi", "Inline tools unavailable to Pi: {error}");
            })
            .ok()
        });
        Self {
            config,
            provider: ProviderId::new("pi").expect("provider id"),
            tools,
            live,
            catalogs: tokio::sync::Mutex::default(),
        }
    }

    fn launch(&self, args: Vec<String>, cwd: PathBuf) -> Launch {
        let mut all = Vec::new();
        if let Some(dir) = &self.config.agent_dir {
            all.push("--agent-dir".to_string());
            all.push(dir.display().to_string());
        }
        all.extend(["--mode".to_string(), "rpc".to_string()]);
        all.extend(args);
        all.extend(self.config.extra_args.iter().cloned());
        Launch {
            program: self.config.executable.clone(),
            args: all,
            cwd,
            env_remove: self.config.scrub_env.clone(),
        }
    }

    fn sessions_root(&self) -> Option<PathBuf> {
        store::sessions_root(self.config.agent_dir.as_deref())
    }

    fn live_session(&self, id: &str) -> Option<Arc<SessionInner>> {
        self.live
            .lock()
            .expect("pi live poisoned")
            .get(id)?
            .upgrade()
    }

    fn summary(&self, session: store::SavedSession) -> Option<SessionSummary> {
        Some(SessionSummary {
            key: SessionKey {
                provider: self.provider.clone(),
                session: ProviderSessionId::new(session.id).ok()?,
            },
            title: session.name,
            preview: session.preview,
            folder: session.cwd,
            updated_at: session.modified,
            held_by: None,
            archived: false,
        })
    }

    /// Reads the catalog from a process: its own session's, or a throwaway one.
    async fn read_catalog(&self, process: &PiProcess) -> Result<Catalog, DriverError> {
        let ask = |kind: &'static str| async move {
            process
                .request(command(kind, json!({})), STARTUP_TIMEOUT)
                .await
                .map_err(|error| DriverError::Unavailable(error.to_string()))
        };
        let state = ask("get_state").await?;
        let models = ask("get_available_models").await?;
        let commands = ask("get_commands").await.unwrap_or(Value::Null);
        let current_levels = ask("get_available_thinking_levels")
            .await
            .unwrap_or(Value::Null);
        Ok(catalog(&state, &models, &commands, &current_levels))
    }

    /// Writes the session's private launch files: the extension that
    /// registers its MCP servers, and the trusted guide.
    fn scratch(
        &self,
        instructions: Option<&str>,
        grant: Option<&InlineToolsGrant>,
    ) -> std::io::Result<(PathBuf, Vec<String>)> {
        let root = self
            .config
            .scratch_root
            .clone()
            .unwrap_or_else(std::env::temp_dir);
        let dir = root.join(format!("inline-pi-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
        }
        let mut args = Vec::new();
        let mut servers = serde_json::Map::new();
        if let Some(grant) = grant {
            servers.insert(
                grant.name.clone(),
                json!({
                    "command": grant.command,
                    "args": grant.args,
                    "env": grant.env.iter().cloned().collect::<HashMap<_, _>>(),
                    "exposure": "direct",
                    "description": "Inline: the chat this session works in",
                }),
            );
        }
        for server in &self.config.stdio_mcp_servers {
            servers.insert(
                server.name.clone(),
                json!({ "command": server.command, "args": server.args, "exposure": "direct" }),
            );
        }
        if !servers.is_empty() {
            let path = dir.join("inline-bridge.mjs");
            write_private(&path, &extension_source(&Value::Object(servers)))?;
            args.extend(["--extension".to_string(), path.display().to_string()]);
        }
        if let Some(instructions) = instructions.map(str::trim).filter(|text| !text.is_empty()) {
            let path = dir.join("inline-guide.md");
            write_private(&path, instructions)?;
            args.extend([
                "--append-system-prompt".to_string(),
                path.display().to_string(),
            ]);
        }
        Ok((dir, args))
    }
}

impl HarnessDriver for PiHarness {
    fn describe(&self) -> RuntimeInfo {
        let below = self
            .config
            .version
            .as_deref()
            .and_then(crate::version::parse)
            .is_some_and(|version| !crate::version::supported(&version));
        RuntimeInfo {
            provider: self.provider.clone(),
            executable: ExecutableInfo {
                path: self.config.executable.clone(),
                source: ExecutableSource::User,
                version: self.config.version.clone(),
                sha256: None,
                other_installs: Vec::new(),
            },
            driver_version: self.config.driver_version.clone(),
            health: if below {
                RuntimeHealth::NeedsSetup {
                    reason: SetupReason::UpdateRuntime {
                        min_version: crate::CORE_FLOOR.to_string(),
                        found: self.config.version.clone(),
                    },
                }
            } else {
                RuntimeHealth::Ready
            },
            manifest: Some(CapabilityManifest {
                provider: self.provider.clone(),
                version: self.config.version.clone(),
                binary_sha256: None,
                schema_sha256: None,
                tier: if below {
                    CompatTier::BelowFloor {
                        min_version: crate::CORE_FLOOR.to_string(),
                    }
                } else {
                    CompatTier::Supported
                },
                availability: pi_availability(),
                methods: Default::default(),
                server_requests: ["select", "confirm", "input", "editor"]
                    .into_iter()
                    .map(str::to_string)
                    .collect(),
                notifications: Default::default(),
                item_types: Default::default(),
                approval_decisions: Default::default(),
            }),
        }
    }

    fn catalog<'a>(&'a self, scope: CatalogScope) -> DriverFuture<'a, Catalog> {
        Box::pin(async move {
            if let Some(inner) = scope
                .session
                .as_ref()
                .and_then(|id| self.live_session(id.as_str()))
            {
                return self.read_catalog(&inner.process).await;
            }
            let folder = scope
                .folder
                .clone()
                .filter(|folder| folder.is_dir())
                .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
                .unwrap_or_else(|| PathBuf::from("/"));
            let mut cache = self.catalogs.lock().await;
            if let Some((read, catalog)) = cache.get(&folder)
                && read.elapsed() < CATALOG_TTL
            {
                return Ok(catalog.clone());
            }
            let (process, _records) =
                PiProcess::spawn(&self.launch(vec!["--no-session".to_string()], folder.clone()))
                    .map_err(|error| {
                        DriverError::Unavailable(format!("could not start Pi: {error}"))
                    })?;
            let read = self.read_catalog(&process).await;
            process.close(Duration::from_secs(3)).await;
            let catalog = read?;
            cache.insert(folder, (Instant::now(), catalog.clone()));
            Ok(catalog)
        })
    }

    fn sessions<'a>(&'a self, query: SessionQuery) -> DriverFuture<'a, SessionPage> {
        Box::pin(async move {
            let Some(root) = self.sessions_root() else {
                return Ok(SessionPage::default());
            };
            let limit = query
                .limit
                .map_or(DEFAULT_PAGE, |limit| limit as usize)
                .clamp(1, MAX_PAGE);
            let offset = query
                .cursor
                .as_ref()
                .and_then(|cursor| cursor.as_str().parse::<usize>().ok())
                .unwrap_or(0);
            let folder = query.folder.clone();
            let provider_summaries = tokio::task::spawn_blocking(move || {
                store::list(&root)
                    .into_iter()
                    .filter_map(|path| store::summarize(&path))
                    .filter(|session| {
                        folder
                            .as_ref()
                            .is_none_or(|folder| same_folder(session.cwd.as_deref(), folder))
                    })
                    .collect::<Vec<_>>()
            })
            .await
            .map_err(|error| DriverError::Unavailable(error.to_string()))?;
            let total = provider_summaries.len();
            let sessions = provider_summaries
                .into_iter()
                .skip(offset)
                .take(limit)
                .filter_map(|session| self.summary(session))
                .collect();
            let next = (offset + limit < total)
                .then(|| SessionPageCursor::new((offset + limit).to_string()).ok())
                .flatten();
            Ok(SessionPage { sessions, next })
        })
    }

    fn session<'a>(
        &'a self,
        session: &'a ProviderSessionId,
    ) -> DriverFuture<'a, Option<SessionSummary>> {
        Box::pin(async move {
            let Some(root) = self.sessions_root() else {
                return Ok(None);
            };
            let id = session.as_str().to_string();
            let found = tokio::task::spawn_blocking(move || {
                store::find(&root, &id).and_then(|path| store::summarize(&path))
            })
            .await
            .map_err(|error| DriverError::Unavailable(error.to_string()))?;
            Ok(found.and_then(|session| self.summary(session)))
        })
    }

    fn history<'a>(
        &'a self,
        session: &'a ProviderSessionId,
        _folder: Option<&'a Path>,
    ) -> DriverFuture<'a, Vec<HistoryTurn>> {
        Box::pin(async move {
            let root = self
                .sessions_root()
                .ok_or_else(|| DriverError::InvalidSession(session.as_str().to_string()))?;
            let id = session.as_str().to_string();
            tokio::task::spawn_blocking(move || {
                let path = store::find(&root, &id).ok_or(DriverError::InvalidSession(id))?;
                store::history(&path).map_err(|error| DriverError::Unavailable(error.to_string()))
            })
            .await
            .map_err(|error| DriverError::Unavailable(error.to_string()))?
        })
    }

    fn open<'a>(&'a self, spec: OpenSpec) -> HarnessFuture<'a, Arc<dyn Session>, OpenError> {
        Box::pin(async move {
            if let RuntimeHealth::NeedsSetup { reason } = self.describe().health {
                return Err(OpenError::NeedsSetup(reason));
            }
            let root = self.sessions_root();
            let find = |id: &ProviderSessionId| {
                root.as_deref()
                    .and_then(|root| store::find(root, id.as_str()))
                    .ok_or(OpenError::NotFound)
            };
            let mut cwd = spec.folder.clone();
            let mut expected = None;
            let mut args = match &spec.mode {
                OpenMode::Start => {
                    let id = uuid::Uuid::new_v4().to_string();
                    expected = Some(id.clone());
                    vec!["--session-id".to_string(), id]
                }
                OpenMode::Resume { session } => {
                    let path = find(session)?;
                    // Pi runs a session in the folder it was made in.
                    let saved = store::summarize(&path).and_then(|saved| saved.cwd);
                    let path = path.display().to_string();
                    if saved.as_deref().is_some_and(|saved| !saved.is_dir()) {
                        // That is gone, and Pi opens it nowhere else: a copy
                        // goes on in the folder asked for.
                        let id = uuid::Uuid::new_v4().to_string();
                        expected = Some(id.clone());
                        vec!["--fork".to_string(), path, "--session-id".to_string(), id]
                    } else {
                        cwd = saved.unwrap_or(cwd);
                        vec!["--session".to_string(), path]
                    }
                }
                OpenMode::Fork { session, at } => {
                    if at.is_some() {
                        return Err(OpenError::Unavailable(Availability::unavailable(
                            "Pi forks a session from its end here",
                        )));
                    }
                    let path = find(session)?;
                    let id = uuid::Uuid::new_v4().to_string();
                    expected = Some(id.clone());
                    vec![
                        "--fork".to_string(),
                        path.display().to_string(),
                        "--session-id".to_string(),
                        id,
                    ]
                }
            };
            if !cwd.is_dir() {
                return Err(OpenError::NeedsSetup(SetupReason::FolderUnavailable {
                    path: cwd.display().to_string(),
                }));
            }
            if let Some(model) = spec.settings.model.as_deref() {
                args.extend(["--model".to_string(), model.to_string()]);
            }
            if let Some(effort) = spec.settings.effort.as_deref() {
                args.extend(["--thinking".to_string(), effort.to_string()]);
            }
            if let Some(title) = spec
                .title
                .as_deref()
                .filter(|_| matches!(spec.mode, OpenMode::Start))
            {
                args.extend(["--name".to_string(), title.to_string()]);
            }
            let grant = match &self.tools {
                Some(tools) => Some(tools.grant().map_err(OpenError::Driver)?),
                None => None,
            };
            let (scratch, scratch_args) = self
                .scratch(spec.instructions.as_deref(), grant.as_ref())
                .map_err(|error| OpenError::Driver(DriverError::Unavailable(error.to_string())))?;
            args.extend(scratch_args);
            let cleanup = |grant: &Option<InlineToolsGrant>| {
                if let (Some(tools), Some(grant)) = (&self.tools, grant) {
                    tools.revoke(grant);
                }
                let _ = std::fs::remove_dir_all(&scratch);
            };

            let (process, records) = match PiProcess::spawn(&self.launch(args, cwd.clone())) {
                Ok(started) => started,
                Err(error) => {
                    cleanup(&grant);
                    return Err(if error.kind() == std::io::ErrorKind::NotFound {
                        OpenError::NeedsSetup(SetupReason::ExecutableMissing {
                            path: self.config.executable.display().to_string(),
                        })
                    } else {
                        OpenError::Driver(DriverError::Unavailable(format!(
                            "could not start Pi: {error}"
                        )))
                    });
                }
            };
            let state = match process
                .request(command("get_state", json!({})), STARTUP_TIMEOUT)
                .await
            {
                Ok(state) => state,
                Err(error) => {
                    process.close(Duration::from_secs(3)).await;
                    cleanup(&grant);
                    return Err(startup_error(error, &process.stderr_tail()));
                }
            };
            if state.get("model").is_none_or(Value::is_null) {
                process.close(Duration::from_secs(3)).await;
                cleanup(&grant);
                return Err(OpenError::NeedsSetup(SetupReason::SignIn));
            }
            // Pi opens on a provider nobody signed in to and then refuses
            // every message. It writes no session file until a message runs,
            // so a session let go in that state could never be resumed.
            if let Ok(models) = process
                .request(command("get_available_models", json!({})), STARTUP_TIMEOUT)
                .await
                && let Some(signed_out) = signed_out(&state, &models)
            {
                process.close(Duration::from_secs(3)).await;
                cleanup(&grant);
                return Err(signed_out);
            }
            let id = state
                .get("sessionId")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or(expected)
                .ok_or_else(|| {
                    OpenError::Driver(DriverError::Protocol("Pi reported no session id".into()))
                })?;
            let session = ProviderSessionId::new(id.clone())
                .map_err(|error| OpenError::Driver(DriverError::Protocol(error.to_string())))?;
            if let (Some(tools), Some(grant)) = (&self.tools, &grant) {
                tools.bind_session(grant, session.clone());
            }
            let mut mapper = Mapper::new(Some(cwd));
            mapper.picked_model = spec.settings.model;
            mapper.settings.model = state.get("model").and_then(model_option);
            mapper.settings.effort = state
                .get("thinkingLevel")
                .and_then(Value::as_str)
                .map(str::to_string);
            mapper.context_window = state
                .get("model")
                .and_then(|model| model.get("contextWindow"))
                .and_then(Value::as_u64);
            let effective = mapper.settings.clone();
            let key = SessionKey {
                provider: self.provider.clone(),
                session,
            };
            let inner = Arc::new(SessionInner::new(
                key,
                process,
                mapper,
                self.tools.clone().zip(grant),
                Some(scratch),
            ));
            {
                let mut live = self.live.lock().expect("pi live poisoned");
                live.retain(|_, session| session.strong_count() > 0);
                live.insert(id, Arc::downgrade(&inner));
            }
            inner.emit(Event::Settings { effective });
            pump(inner.clone(), records);
            Ok(Arc::new(PiSession { inner }) as Arc<dyn Session>)
        })
    }
}

/// Pi records a session's folder with symlinks resolved (`/private/var/…`
/// for `/var/…`).
fn same_folder(saved: Option<&Path>, query: &Path) -> bool {
    let Some(saved) = saved else {
        return false;
    };
    saved == query
        || std::fs::canonicalize(query).is_ok_and(|query| query == saved)
        || std::fs::canonicalize(saved).is_ok_and(|saved| saved == query)
}

/// Why Pi did not start, from what it printed. Its warnings are not the
/// reason: every new session prints "No project session found with id …;
/// creating a new session with that id".
fn startup_error(error: RpcError, stderr: &str) -> OpenError {
    let said = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("Warning:"))
        .collect::<Vec<_>>();
    let text = said.join("\n").to_ascii_lowercase();
    if text.contains("no models available") || text.contains("/login") {
        return OpenError::NeedsSetup(SetupReason::SignIn);
    }
    if text.contains("no session found matching") {
        return OpenError::NotFound;
    }
    let reason = said
        .iter()
        .rev()
        .find_map(|line| line.strip_prefix("Error: "))
        .map_or_else(|| format!("Pi did not start: {error}"), ToString::to_string);
    OpenError::Driver(DriverError::Unavailable(crate::rpc::truncate(&reason, 500)))
}

/// Says so when Pi has no sign-in for the provider of the session's model.
/// Pi lists the models of every provider it has one for.
fn signed_out(state: &Value, models: &Value) -> Option<OpenError> {
    let provider = state.pointer("/model/provider")?.as_str()?;
    let listed = models.get("models")?.as_array()?;
    if listed.is_empty() {
        return Some(OpenError::NeedsSetup(SetupReason::SignIn));
    }
    if listed.iter().any(|model| model["provider"] == provider) {
        return None;
    }
    Some(OpenError::Driver(DriverError::Unavailable(format!(
        "Pi is not signed in to {provider}. Sign in with /login in Pi on this machine."
    ))))
}

fn write_private(path: &Path, contents: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(contents.as_bytes())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, contents)
    }
}

/// The extension that registers the bridge's MCP servers for one session.
pub(crate) fn extension_source(servers: &Value) -> String {
    format!(
        "// Written by Inline's bridge for one Pi session and removed with it.\n\
         // Registers the MCP servers the bridge gives this session.\n\
         const servers = {servers};\n\
         export default function (pi) {{\n\
         \x20 for (const [name, config] of Object.entries(servers)) {{\n\
         \x20   try {{ pi.registerMcpServer(name, config); }}\n\
         \x20   catch (error) {{ console.error(`inline: could not register ${{name}}: ${{error}}`); }}\n\
         \x20 }}\n\
         }}\n"
    )
}

/// Pickers and commands from one process's answers.
pub(crate) fn catalog(
    state: &Value,
    models: &Value,
    commands: &Value,
    current_levels: &Value,
) -> Catalog {
    let current = state
        .get("model")
        .and_then(model_option)
        .map(|option| option.value);
    let current_levels: Vec<String> = current_levels
        .get("levels")
        .and_then(Value::as_array)
        .map(|levels| {
            levels
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let thinking = state
        .get("thinkingLevel")
        .and_then(Value::as_str)
        .map(str::to_string);
    let models = models
        .get("models")
        .and_then(Value::as_array)
        .map(|models| {
            models
                .iter()
                .filter_map(|model| {
                    let option = model_option(model)?;
                    let is_default = current.as_deref() == Some(option.value.as_str());
                    let levels: Vec<String> = if is_default && !current_levels.is_empty() {
                        current_levels.clone()
                    } else {
                        thinking_levels(model)
                    };
                    Some(DriverModelOption {
                        value: option.value,
                        label: option.label,
                        description: option.description,
                        reasoning: levels
                            .iter()
                            .filter(|level| level.as_str() != "off" || levels.len() > 1)
                            .map(|level| DriverSettingOption {
                                value: level.clone(),
                                label: thinking_label(level),
                                description: None,
                                disabled: false,
                            })
                            .collect(),
                        default_reasoning: is_default.then(|| thinking.clone()).flatten(),
                        is_default,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut catalog = Catalog {
        models,
        ..Catalog::default()
    };
    for entry in commands
        .get("commands")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let Some(name) = entry
            .get("name")
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty() && !name.contains(char::is_whitespace))
        else {
            continue;
        };
        let description = entry
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let source = entry
            .get("source")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if source == "skill" {
            catalog.skills.push(DriverSettingOption {
                value: name.to_string(),
                label: name.strip_prefix("skill:").unwrap_or(name).to_string(),
                description: (!description.is_empty()).then(|| description.clone()),
                disabled: false,
            });
        }
        catalog.commands.push(DriverCommand {
            name: name.to_string(),
            description,
            input_hint: None,
            input: DriverCommandInput::Freeform {
                hint: String::new(),
                required: false,
            },
        });
    }
    catalog
}

/// The levels a listed model takes, by Pi's own rule
/// (`getSupportedThinkingLevels`): `null` in its map means unsupported, and
/// the two highest exist only when mapped.
fn thinking_levels(model: &Value) -> Vec<String> {
    if model.get("reasoning").and_then(Value::as_bool) != Some(true) {
        return Vec::new();
    }
    THINKING_LEVELS
        .iter()
        .filter(|level| {
            match model
                .get("thinkingLevelMap")
                .and_then(|map| map.get(**level))
            {
                Some(mapped) => !mapped.is_null(),
                None => !matches!(**level, "xhigh" | "max"),
            }
        })
        .map(|level| level.to_string())
        .collect()
}

fn thinking_label(level: &str) -> String {
    match level {
        "xhigh" => "Extra high".to_string(),
        "max" => "Max".to_string(),
        other => {
            let mut chars = other.chars();
            chars
                .next()
                .map(|first| first.to_uppercase().chain(chars).collect())
                .unwrap_or_default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_start_gives_pis_own_reason() {
        let new_session = "Warning: No project session found with id '22d5'; creating a new session with that id.";
        let exited = || RpcError::Exited("status 1".into());
        let reason = |stderr: &str| match startup_error(exited(), stderr) {
            OpenError::Driver(error) => error.reason().to_owned(),
            other => panic!("{other:?}"),
        };
        assert_eq!(
            reason(&format!(
                "{new_session}\nError: Model \"nope/none\" not found. Use --list-models to see available models."
            )),
            "Model \"nope/none\" not found. Use --list-models to see available models."
        );
        assert_eq!(reason(new_session), "Pi did not start: Pi exited: status 1");
        assert_eq!(
            startup_error(exited(), "No session found matching '/gone.jsonl'"),
            OpenError::NotFound
        );
        assert_eq!(
            startup_error(
                exited(),
                "No models available. Use /login to log into a provider."
            ),
            OpenError::NeedsSetup(SetupReason::SignIn)
        );
    }

    #[test]
    fn a_model_of_a_provider_without_a_sign_in_is_found_before_a_message_is() {
        let models = json!({"models": [{"provider": "openai-codex", "id": "gpt-6-luna"}]});
        let state = |provider: &str| json!({"model": {"provider": provider, "id": "any"}});
        assert_eq!(
            signed_out(&state("anthropic"), &models),
            Some(OpenError::Driver(DriverError::Unavailable(
                "Pi is not signed in to anthropic. Sign in with /login in Pi on this machine."
                    .into()
            )))
        );
        // An unlisted model of a signed-in provider is Pi's to judge.
        assert_eq!(signed_out(&state("openai-codex"), &models), None);
        // Nobody signed in to anything, and a Pi that did not answer.
        assert_eq!(
            signed_out(&state("anthropic"), &json!({"models": []})),
            Some(OpenError::NeedsSetup(SetupReason::SignIn))
        );
        assert_eq!(signed_out(&state("anthropic"), &json!({})), None);
    }

    #[test]
    fn every_listed_model_offers_the_levels_pi_supports() {
        let state = json!({"model": {"provider": "a", "id": "current", "reasoning": true}});
        let models = json!({"models": [
            {"provider": "a", "id": "current", "reasoning": true},
            {"provider": "a", "id": "deep", "reasoning": true,
             "thinkingLevelMap": {"off": null, "minimal": null, "xhigh": "xhigh", "max": "max"}},
            {"provider": "a", "id": "capped", "reasoning": true, "thinkingLevelMap": {"max": null}},
        ]});
        let catalog = catalog(&state, &models, &json!({}), &json!({"levels": ["low"]}));
        let levels = |index: usize| {
            catalog.models[index]
                .reasoning
                .iter()
                .map(|level| level.value.as_str())
                .collect::<Vec<_>>()
        };
        assert_eq!(levels(0), ["low"]);
        assert_eq!(levels(1), ["low", "medium", "high", "xhigh", "max"]);
        assert_eq!(levels(2), ["off", "minimal", "low", "medium", "high"]);
    }

    #[test]
    fn catalog_maps_models_levels_commands_and_skills() {
        let state = json!({"model": {"provider": "anthropic", "id": "sonnet", "name": "Sonnet", "reasoning": true}, "thinkingLevel": "medium"});
        let models = json!({"models": [
            {"provider": "anthropic", "id": "sonnet", "name": "Sonnet", "reasoning": true},
            {"provider": "openai", "id": "gpt", "name": "GPT", "reasoning": false}
        ]});
        let commands = json!({"commands": [
            {"name": "review", "description": "Review", "source": "prompt"},
            {"name": "skill:deploy", "description": "Deploy it", "source": "skill"},
            {"name": "bad name", "source": "extension"}
        ]});
        let levels = json!({"levels": ["off", "low", "medium", "high", "xhigh"]});
        let catalog = catalog(&state, &models, &commands, &levels);
        assert_eq!(catalog.models.len(), 2);
        let sonnet = &catalog.models[0];
        assert_eq!(sonnet.value, "anthropic/sonnet");
        assert!(sonnet.is_default);
        assert_eq!(sonnet.default_reasoning.as_deref(), Some("medium"));
        assert_eq!(
            sonnet
                .reasoning
                .iter()
                .map(|level| level.value.as_str())
                .collect::<Vec<_>>(),
            ["off", "low", "medium", "high", "xhigh"]
        );
        assert!(catalog.models[1].reasoning.is_empty());
        assert_eq!(
            catalog
                .commands
                .iter()
                .map(|command| command.name.as_str())
                .collect::<Vec<_>>(),
            ["review", "skill:deploy"]
        );
        assert_eq!(catalog.skills[0].label, "deploy");
    }

    #[test]
    fn extension_registers_every_server() {
        let source =
            extension_source(&json!({"inline": {"command": "/bin/inline", "args": ["bridge"]}}));
        assert!(source.contains("pi.registerMcpServer(name, config)"));
        assert!(source.contains(r#""command":"/bin/inline""#));
    }
}

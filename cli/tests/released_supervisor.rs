//! An update from CLI 0.7.26 replaces the bridge but keeps the 0.7.26 update
//! supervisor that runs it. That supervisor counts every failed exit, and the
//! third within ten minutes rolls the bridge back and rejects the new build.
//! So under it, a bridge that loses Inline has to retry in its own process.
//!
//! This runs the released 0.7.26 supervisor on a throwaway account, against a
//! real Inline server, and cuts the network three times at the one point where
//! an outage ends a bridge run: the owner's connection is up, and the bridge
//! waits for its first answer, the owner's DM with the bot. (An ordinary
//! dropped connection, or a server that is down, is retried further in.)
//!
//! - Control: 0.7.26 as the current build exits three times and is rolled back
//!   to this build.
//! - This build as the current one stays current, in one process, and connects.
//!
//! The server side (`server/src/__tests__/e2e/bridgeV2.e2e.test.ts`) creates
//! the users and their DM and sets `INLINE_V2_E2E_*`. `INLINE_E2E_RELEASED_CLI`
//! is the path of the released 0.7.26 `inline`.
#![cfg(unix)]

use std::fs;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use inline_protocol::proto;
use prost::Message as _;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UnixStream};
use tokio_tungstenite::tungstenite::Message;

/// Failed exits the supervisor allows, less one: the third rolls back.
const OUTAGES: usize = 3;
/// The supervisor looks at its bridge every three seconds.
const SUPERVISOR_POLLS: Duration = Duration::from_secs(8);
/// Three outages, each followed by about ten seconds of waiting, take 30 to 45
/// seconds; the rest is room for a slow machine.
const CASE_TIMEOUT: Duration = Duration::from_secs(120);
/// What this build logs when it waits out an outage without exiting.
const RETRY: &str = "The bridge could not reach Inline; retrying in";
const CONTROL_TOKEN: &str = "released-supervisor-control";

fn env(name: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| panic!("{name} is required"))
}

struct Server {
    api_url: String,
    realtime_url: String,
    owner_user_id: i64,
    owner_token: String,
    bot_user_id: i64,
    bot_token: String,
    dm_chat_id: i64,
}

impl Server {
    fn from_env() -> Self {
        let id = |name: &str| env(name).parse::<i64>().expect("a numeric id");
        Self {
            api_url: env("INLINE_V2_E2E_API_URL"),
            realtime_url: env("INLINE_V2_E2E_REALTIME_URL"),
            owner_user_id: id("INLINE_V2_E2E_OWNER_USER_ID"),
            owner_token: env("INLINE_V2_E2E_OWNER_TOKEN"),
            bot_user_id: id("INLINE_V2_E2E_BOT_USER_ID"),
            bot_token: env("INLINE_V2_E2E_BOT_TOKEN"),
            dm_chat_id: id("INLINE_V2_E2E_DM_CHAT_ID"),
        }
    }
}

/// The bridge's way to the server, which cuts the connection while the bridge
/// waits for the owner's DM, `OUTAGES` times.
struct Network {
    realtime_url: String,
    outages: Arc<AtomicUsize>,
}

impl Network {
    async fn start(case: &'static str, started: Instant, server: &Server) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let realtime_url = format!("ws://{}/realtime", listener.local_addr().unwrap());
        let outages = Arc::new(AtomicUsize::new(0));
        let (upstream, bot_user_id) = (server.realtime_url.clone(), server.bot_user_id);
        let counter = outages.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let (upstream, counter) = (upstream.clone(), counter.clone());
                tokio::spawn(async move {
                    // Returning drops both sockets without a goodbye.
                    let cut = |message: &Message| {
                        asks_for_dm(message, bot_user_id)
                            && counter
                                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |count| {
                                    (count < OUTAGES).then_some(count + 1)
                                })
                                .inspect(|count| {
                                    eprintln!(
                                        "[{case} {:5.1}s] outage {} of {OUTAGES}: cut while the bridge waits for the owner's DM",
                                        started.elapsed().as_secs_f32(),
                                        count + 1,
                                    );
                                })
                                .is_ok()
                    };
                    relay(stream, &upstream, cut).await
                });
            }
        });
        Self {
            realtime_url,
            outages,
        }
    }

    fn outages(&self) -> usize {
        self.outages.load(Ordering::SeqCst)
    }
}

async fn relay(stream: TcpStream, upstream: &str, cut: impl Fn(&Message) -> bool) -> Option<()> {
    let mut bridge = tokio_tungstenite::accept_async(stream).await.ok()?;
    let (mut server, _) = tokio_tungstenite::connect_async(upstream).await.ok()?;
    loop {
        tokio::select! {
            message = bridge.next() => {
                let message = message?.ok()?;
                if cut(&message) {
                    return None;
                }
                server.send(message).await.ok()?;
            }
            message = server.next() => bridge.send(message?.ok()?).await.ok()?,
        }
    }
}

fn asks_for_dm(message: &Message, bot_user_id: i64) -> bool {
    let Message::Binary(bytes) = message else {
        return false;
    };
    let Ok(message) = proto::ClientMessage::decode(&bytes[..]) else {
        return false;
    };
    let Some(proto::client_message::Body::RpcCall(call)) = message.body else {
        return false;
    };
    let Some(proto::rpc_call::Input::GetChat(input)) = call.input else {
        return false;
    };
    matches!(
        input.peer_id.and_then(|peer| peer.r#type),
        Some(proto::input_peer::Type::User(user)) if user.user_id == bot_user_id
    )
}

/// One `inline` executable, named by its hash as the updater names it.
struct Build {
    path: PathBuf,
    sha256: String,
    version: String,
}

impl Build {
    fn new(path: PathBuf) -> Self {
        let output = std::process::Command::new(&path)
            .arg("--version")
            .env_clear()
            .env("INLINE_CLI_TELEMETRY", "off")
            .env("INLINE_DISABLE_AUTOUPDATE", "1")
            .output()
            .unwrap_or_else(|error| panic!("running {}: {error}", path.display()));
        let version = String::from_utf8(output.stdout).unwrap();
        let version = version
            .trim()
            .strip_prefix("inline ")
            .unwrap_or_else(|| panic!("unexpected version output `{version}`"))
            .to_owned();
        let mut file = fs::File::open(&path).unwrap();
        let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
        let mut buffer = vec![0; 1 << 20];
        loop {
            let read = file.read(&mut buffer).unwrap();
            if read == 0 {
                break;
            }
            hash.update(&buffer[..read]);
        }
        let sha256 = hash
            .finish()
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Self {
            path,
            sha256,
            version,
        }
    }

    fn name(&self) -> String {
        format!("{} ({})", self.version, &self.sha256[..12])
    }

    /// Puts this build in the updater's store and returns its journal entry.
    fn store(&self, data: &Path) -> Value {
        let directory = data.join("runtime/versions").join(&self.sha256);
        fs::create_dir_all(&directory).unwrap();
        let executable = directory.join("inline");
        copy_executable(&self.path, &executable);
        // Both builds use bridge schema 30 (cli/update-compatibility.json, also
        // at cli-v0.7.26).
        let compatibility: Value =
            serde_json::from_str(include_str!("../update-compatibility.json")).unwrap();
        json!({
            "version": self.version,
            "target": "released-supervisor-test",
            "sha256": self.sha256,
            "executableSha256": self.sha256,
            "executable": executable,
            "bridgeSchemaVersion": compatibility["bridgeSchemaVersion"],
            "minimumReaderSchemaVersion": compatibility["minimumReaderSchemaVersion"],
        })
    }
}

fn copy_executable(from: &Path, to: &Path) {
    fs::copy(from, to).unwrap();
    fs::set_permissions(to, fs::Permissions::from_mode(0o755)).unwrap();
}

fn write_private(path: &Path, value: &Value) {
    fs::write(path, serde_json::to_vec_pretty(value).unwrap()).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
}

/// A throwaway account whose bridge the released supervisor runs.
struct Installation {
    case: &'static str,
    started: Instant,
    /// Everything the processes read and write, their HOME included.
    root: PathBuf,
    account: PathBuf,
    log: PathBuf,
    secrets: Vec<String>,
    supervisor: tokio::process::Child,
    _directory: tempfile::TempDir,
}

impl Installation {
    fn start(
        case: &'static str,
        started: Instant,
        server: &Server,
        network: &Network,
        supervisor: &Build,
        current: &Build,
        previous: &Build,
    ) -> Self {
        let directory = tempfile::Builder::new()
            .prefix("inline-supervisor-")
            .tempdir()
            .unwrap();
        let root = fs::canonicalize(directory.path()).unwrap();
        let data = root.join("data");
        let account = data
            .join("bridge/accounts")
            .join(server.owner_user_id.to_string());
        let state_dir = account.join("providers/claude");
        for directory in [
            &root.join("home"),
            &root.join("tmp"),
            &root.join("project"),
            &root.join("agent"),
            &account.join("bin"),
            &state_dir,
        ] {
            fs::create_dir_all(directory).unwrap();
        }
        fs::set_permissions(&account, fs::Permissions::from_mode(0o700)).unwrap();
        // The agent takes no turns here; the bridge only asks its version.
        let agent = root.join("agent/claude");
        fs::write(&agent, "#!/bin/sh\necho '2.1.292 (Claude Code)'\n").unwrap();
        fs::set_permissions(&agent, fs::Permissions::from_mode(0o755)).unwrap();

        // The account files have the same shape in 0.7.26 and in this build.
        let service_binary = account.join("bin/inline");
        write_private(
            &account.join("config.json"),
            &json!({
                "version": 4,
                "ownerUserId": server.owner_user_id,
                "hostLabel": "supervisor test",
                "apiBaseUrl": server.api_url,
                "realtimeUrl": network.realtime_url,
                "serviceLabel": "chat.inline.agent-bridge.supervisor-test",
                "serviceBinary": service_binary,
                "providerPath": "/usr/bin:/bin",
                "operatorUserIds": [server.owner_user_id],
                "providers": [{
                    "installationId": "claude",
                    "providerId": "claude",
                    "botUserId": server.bot_user_id,
                    "botUsername": "supervisor_test_bot",
                    "dmChatId": server.dm_chat_id,
                    "workspace": root.join("project"),
                    "greetingSent": true,
                    "displayName": "Claude",
                    "executable": agent,
                    "stateDir": state_dir,
                }],
            }),
        );
        write_private(
            &account.join("secrets.json"),
            &json!({
                "version": 2,
                "ownerUserId": server.owner_user_id,
                "controlToken": CONTROL_TOKEN,
                "ownerToken": server.owner_token,
                "providers": [{
                    "installationId": "claude",
                    "botUserId": server.bot_user_id,
                    "botToken": server.bot_token,
                }],
            }),
        );
        // What a finished update leaves behind.
        write_private(
            &account.join("activation.json"),
            &json!({
                "schemaVersion": 1,
                "current": current.store(&data),
                "supervisor": supervisor.store(&data),
                "previous": previous.store(&data),
                "candidate": null,
                "phase": "committed",
                "lastActivation": null,
                "rejected": [],
                "failure": null,
            }),
        );
        copy_executable(&supervisor.path, &service_binary);

        let log = root.join("supervisor.log");
        let output = fs::File::create(&log).unwrap();
        let supervisor = tokio::process::Command::new(&service_binary)
            .args(["bridge", "supervise", "--config"])
            .arg(account.join("config.json"))
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("HOME", root.join("home"))
            .env("TMPDIR", root.join("tmp"))
            .env("INLINE_DATA_DIR", &data)
            .env("INLINE_API_BASE_URL", &server.api_url)
            .env("INLINE_REALTIME_URL", &network.realtime_url)
            .env("INLINE_CLI_TELEMETRY", "off")
            .env("INLINE_DISABLE_AUTOUPDATE", "1")
            .stdin(Stdio::null())
            .stdout(output.try_clone().unwrap())
            .stderr(output)
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        Self {
            case,
            started,
            root,
            account,
            log,
            secrets: vec![server.owner_token.clone(), server.bot_token.clone()],
            supervisor,
            _directory: directory,
        }
    }

    fn say(&self, message: &str) {
        eprintln!(
            "[{} {:5.1}s] {message}",
            self.case,
            self.started.elapsed().as_secs_f32()
        );
    }

    fn activation(&self) -> Value {
        serde_json::from_slice(&fs::read(self.account.join("activation.json")).unwrap()).unwrap()
    }

    /// What `inline bridge status` asks the running bridge.
    async fn status(&self) -> Option<Value> {
        let mut stream = UnixStream::connect(self.account.join("control.sock"))
            .await
            .ok()?;
        let request = json!({"version": 1, "token": CONTROL_TOKEN, "command": "status"});
        stream
            .write_all(format!("{request}\n").as_bytes())
            .await
            .ok()?;
        let mut reply = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), stream.read_to_end(&mut reply))
            .await
            .ok()?
            .ok()?;
        serde_json::from_slice(&reply).ok()
    }

    /// The running `bridge run` processes of this account: pid and build hash.
    fn bridges(&self) -> Vec<(u32, String)> {
        let output = std::process::Command::new("ps")
            .args(["-axww", "-o", "pid=,args="])
            .output()
            .unwrap();
        let versions = format!("{}/data/runtime/versions/", self.root.display());
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| {
                let (pid, command) = line.trim().split_once(' ')?;
                let (sha256, arguments) = command
                    .trim()
                    .strip_prefix(&versions)?
                    .split_once("/inline ")?;
                arguments
                    .starts_with("bridge run ")
                    .then(|| (pid.parse().unwrap(), sha256.to_owned()))
            })
            .collect()
    }

    /// Waits until the bridge is connected to Inline after the last outage and
    /// the supervisor has looked at it again. Returns every bridge process it
    /// took, in order of appearance.
    async fn connected_after_outages(
        &self,
        network: &Network,
        builds: &[&Build],
    ) -> Vec<(u32, String)> {
        let mut processes = Vec::new();
        let mut connected_since = None::<Instant>;
        let deadline = Instant::now() + CASE_TIMEOUT;
        loop {
            for process in self.bridges() {
                if !processes.contains(&process) {
                    let build = builds.iter().find(|build| build.sha256 == process.1);
                    self.say(&format!(
                        "bridge process {} runs {}",
                        process.0,
                        build.map_or_else(|| process.1.clone(), |build| build.name())
                    ));
                    processes.push(process);
                }
            }
            let status = self.status().await;
            let connected = network.outages() == OUTAGES
                && status
                    .as_ref()
                    .is_some_and(|status| status["inlineConnected"] == true);
            match (connected, connected_since) {
                (false, _) => connected_since = None,
                (true, None) => {
                    let status = status.as_ref().expect("a connected status");
                    self.say(&format!(
                        "connected to Inline: process {}, status {}",
                        status["processId"], status["status"]
                    ));
                    connected_since = Some(Instant::now());
                }
                (true, Some(since)) if since.elapsed() >= SUPERVISOR_POLLS => return processes,
                (true, Some(_)) => {}
            }
            assert!(
                Instant::now() < deadline,
                "not connected after {} outages; status {status:?}, activation {}",
                network.outages(),
                self.activation(),
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Runs that ended in an outage, as the bridge itself recorded them.
    fn recorded_failures(&self) -> Value {
        let path = self.account.join("service-failure.json");
        let record: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        self.say(&format!("recorded failures: {record}"));
        record["consecutiveFailures"].clone()
    }

    fn say_activation(&self, builds: &[&Build]) -> Value {
        let activation = self.activation();
        let name = |sha256: &Value| {
            builds
                .iter()
                .find(|build| *sha256 == build.sha256)
                .map_or_else(|| sha256.to_string(), |build| build.name())
        };
        let rejected: Vec<_> = activation["rejected"]
            .as_array()
            .unwrap()
            .iter()
            .map(name)
            .collect();
        self.say(&format!(
            "activation.json: phase {}, current {}, previous {}, rejected {rejected:?}, failure {}",
            activation["phase"],
            name(&activation["current"]["sha256"]),
            name(&activation["previous"]["sha256"]),
            activation["failure"],
        ));
        activation
    }

    /// What the supervisor and its bridges printed, without the tokens.
    fn output(&self) -> String {
        let mut output =
            String::from_utf8_lossy(&fs::read(&self.log).unwrap_or_default()).into_owned();
        for secret in &self.secrets {
            output = output.replace(secret, "[token]");
        }
        output
    }

    /// Ends every process of this account and says whether that worked.
    fn kill(&mut self) -> bool {
        // The bridge runs in its own process group, and outlives a supervisor
        // that is killed. The supervisor goes first: it would start another.
        let _ = self.supervisor.start_kill();
        for _ in 0..50 {
            // Matches command lines; exits with 1 once none is left.
            let status = std::process::Command::new("pkill")
                .args(["-KILL", "-f"])
                .arg(&self.root)
                .status();
            if status.is_ok_and(|status| status.code() == Some(1)) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        false
    }
}

impl Drop for Installation {
    fn drop(&mut self) {
        let killed = self.kill();
        self.say(if killed {
            "no process left"
        } else {
            "could not end every process"
        });
        eprintln!(
            "[{}] what the supervisor and its bridges logged:",
            self.case
        );
        for line in self.output().lines() {
            eprintln!("[{}]   {line}", self.case);
        }
        assert!(killed || std::thread::panicking());
    }
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs the server side of the bridge v2 end-to-end test and the released 0.7.26 CLI"]
async fn released_supervisor_keeps_this_build_through_outages() {
    let server = Server::from_env();
    let released = Build::new(env("INLINE_E2E_RELEASED_CLI").into());
    assert_eq!(released.version, "0.7.26");
    let this = Build::new(env!("CARGO_BIN_EXE_inline").into());
    assert_ne!(released.sha256, this.sha256);
    let builds = [&released, &this];
    eprintln!(
        "released build {}, this build {}",
        released.name(),
        this.name()
    );

    // Control: without the retry in process, these outages are a rollback.
    let case = "control";
    let started = Instant::now();
    let network = Network::start(case, started, &server).await;
    let control = Installation::start(
        case, started, &server, &network, &released, &released, &this,
    );
    let processes = control.connected_after_outages(&network, &builds).await;
    let activation = control.say_activation(&builds);
    assert_eq!(activation["phase"], "rolled_back");
    assert_eq!(activation["failure"], "crash_loop");
    assert_eq!(activation["rejected"], json!([released.sha256]));
    assert_eq!(activation["current"]["sha256"], this.sha256);
    assert_eq!(control.recorded_failures(), OUTAGES);
    let last = processes.last().expect("a bridge process");
    assert_eq!(
        last.1, this.sha256,
        "the rolled-back account runs this build"
    );
    assert_eq!(control.output().matches(RETRY).count(), 0);
    drop(control);

    // The same outages, with this build current and 0.7.26 to fall back to.
    let case = "this build";
    let started = Instant::now();
    let network = Network::start(case, started, &server).await;
    let updated = Installation::start(
        case, started, &server, &network, &released, &this, &released,
    );
    let processes = updated.connected_after_outages(&network, &builds).await;
    let activation = updated.say_activation(&builds);
    assert_eq!(activation["phase"], "committed");
    assert_eq!(activation["failure"], Value::Null);
    assert_eq!(activation["rejected"], json!([]));
    assert_eq!(activation["current"]["sha256"], this.sha256);
    assert_eq!(activation["previous"]["sha256"], released.sha256);
    assert_eq!(updated.recorded_failures(), OUTAGES);
    // An exit would show as a second process, or be too short to be seen here
    // and leave out its retry line.
    assert_eq!(processes.len(), 1, "one process went through every outage");
    assert_eq!(processes[0].1, this.sha256);
    assert_eq!(updated.output().matches(RETRY).count(), OUTAGES);
}

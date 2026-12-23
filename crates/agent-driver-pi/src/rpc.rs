//! One `pi --mode rpc` child: strict LF-framed JSONL on stdin and stdout.
//!
//! Commands carry a bridge-assigned `id`; their `response` records are routed
//! back to the caller. Everything else (session events and extension UI
//! requests) goes to the session's record channel in stdout order. Stderr is
//! kept as a short tail for setup diagnostics and never parsed as protocol.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use inline_agent_bridge::AgentChild;
use serde_json::{Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, watch};

/// Longest stdout record accepted. `agent_end` repeats a run's messages, so
/// records can be large; anything past this is a broken stream.
const MAX_RECORD_BYTES: usize = 64 * 1024 * 1024;
/// Stderr lines kept for diagnostics.
const STDERR_TAIL_LINES: usize = 40;
/// How long `close` waits for Pi's exit after killing it.
const KILL_WAIT: Duration = Duration::from_secs(5);

/// How to start one Pi process.
#[derive(Clone, Debug)]
pub(crate) struct Launch {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env_remove: Vec<OsString>,
}

/// Why a command did not succeed.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub(crate) enum RpcError {
    /// Pi answered `success: false`.
    #[error("{0}")]
    Rejected(String),
    /// The process ended before answering.
    #[error("Pi exited: {0}")]
    Exited(String),
    /// No answer in time; Pi may still act on it.
    #[error("Pi did not answer {0} in time")]
    Timeout(String),
    /// The command could not be written.
    #[error("could not reach Pi: {0}")]
    Io(String),
}

/// How the process ended.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Exit {
    pub code: Option<i32>,
    pub stderr: String,
}

impl Exit {
    pub fn summary(&self) -> String {
        let status = self
            .code
            .map_or_else(|| "signal".to_string(), |code| format!("status {code}"));
        let last = self
            .stderr
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .unwrap_or_default();
        if last.is_empty() {
            status
        } else {
            format!("{status}: {}", truncate(last, 300))
        }
    }
}

type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Result<Value, RpcError>>>>>;

/// A running Pi RPC process.
pub(crate) struct PiProcess {
    writer: mpsc::UnboundedSender<Option<String>>,
    pending: Pending,
    next_id: AtomicU64,
    exit: watch::Receiver<Option<Exit>>,
    child: Arc<tokio::sync::Mutex<Option<AgentChild>>>,
    stderr: Arc<Mutex<VecDeque<String>>>,
    pid: Option<u32>,
}

impl std::fmt::Debug for PiProcess {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("PiProcess")
            .field("pid", &self.pid)
            .finish()
    }
}

impl PiProcess {
    /// Starts Pi and returns it with the channel of non-response records.
    pub fn spawn(launch: &Launch) -> std::io::Result<(Arc<Self>, mpsc::UnboundedReceiver<Value>)> {
        let mut command = Command::new(&launch.program);
        command
            .args(&launch.args)
            .current_dir(&launch.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for name in &launch.env_remove {
            command.env_remove(name);
        }
        let mut child = command.spawn()?;
        let pid = child.id();
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");

        let pending: Pending = Arc::default();
        let tail: Arc<Mutex<VecDeque<String>>> = Arc::default();
        let (records_tx, records_rx) = mpsc::unbounded_channel();
        let (writer_tx, writer_rx) = mpsc::unbounded_channel();
        let (exit_tx, exit_rx) = watch::channel(None);
        let child = Arc::new(tokio::sync::Mutex::new(Some(AgentChild::from(child))));

        tokio::spawn(write_loop(stdin, writer_rx));
        tokio::spawn(stderr_loop(stderr, tail.clone()));
        tokio::spawn(read_loop(
            stdout,
            pending.clone(),
            records_tx,
            child.clone(),
            tail.clone(),
            exit_tx,
        ));

        Ok((
            Arc::new(Self {
                writer: writer_tx,
                pending,
                next_id: AtomicU64::new(1),
                exit: exit_rx,
                child,
                stderr: tail,
                pid,
            }),
            records_rx,
        ))
    }

    /// Sends one command and waits for its response's `data` (or `null`).
    pub async fn request(&self, mut command: Value, timeout: Duration) -> Result<Value, RpcError> {
        let kind = command
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("command")
            .to_string();
        if let Some(exit) = self.exit.borrow().clone() {
            return Err(RpcError::Exited(exit.summary()));
        }
        let id = format!("inline-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
        if let Some(object) = command.as_object_mut() {
            object.insert("id".into(), Value::String(id.clone()));
        }
        let (sender, receiver) = oneshot::channel();
        self.pending
            .lock()
            .expect("pi pending poisoned")
            .insert(id.clone(), sender);
        if let Err(error) = self.write(&command) {
            self.pending
                .lock()
                .expect("pi pending poisoned")
                .remove(&id);
            return Err(error);
        }
        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(RpcError::Exited(self.exit_summary())),
            Err(_) => {
                self.pending
                    .lock()
                    .expect("pi pending poisoned")
                    .remove(&id);
                Err(RpcError::Timeout(kind))
            }
        }
    }

    /// Writes one record that has no response (extension UI answers).
    pub fn write(&self, record: &Value) -> Result<(), RpcError> {
        let mut line =
            serde_json::to_string(record).map_err(|error| RpcError::Io(error.to_string()))?;
        line.push('\n');
        self.writer
            .send(Some(line))
            .map_err(|_| RpcError::Exited(self.exit_summary()))
    }

    /// Waits until the process ends.
    pub async fn wait(&self) -> Exit {
        let mut exit = self.exit.clone();
        loop {
            if let Some(exit) = exit.borrow().clone() {
                return exit;
            }
            if exit.changed().await.is_err() {
                return Exit {
                    code: None,
                    stderr: self.stderr_tail(),
                };
            }
        }
    }

    /// Orderly shutdown: close stdin, give Pi `grace` to finish, then kill
    /// and wait at most `KILL_WAIT` more.
    pub async fn close(&self, grace: Duration) -> Exit {
        let _ = self.writer.send(None);
        if let Ok(exit) = tokio::time::timeout(grace, self.wait()).await {
            return exit;
        }
        if let Some(child) = self.child.lock().await.as_mut() {
            let _ = child.start_kill();
        }
        // Exit is signalled at stdout EOF, which a child that inherited Pi's
        // stdout can hold open after the kill: never wait on it forever.
        match tokio::time::timeout(KILL_WAIT, self.wait()).await {
            Ok(exit) => exit,
            Err(_) => {
                // Hand the killed child to tokio's orphan reaper.
                drop(self.child.lock().await.take());
                Exit {
                    code: None,
                    stderr: self.stderr_tail(),
                }
            }
        }
    }

    pub fn stderr_tail(&self) -> String {
        self.stderr
            .lock()
            .expect("pi stderr poisoned")
            .iter()
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn exit_summary(&self) -> String {
        self.exit
            .borrow()
            .as_ref()
            .map_or_else(|| "connection closed".to_string(), Exit::summary)
    }
}

async fn write_loop(
    mut stdin: tokio::process::ChildStdin,
    mut lines: mpsc::UnboundedReceiver<Option<String>>,
) {
    while let Some(Some(line)) = lines.recv().await {
        if stdin.write_all(line.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
            return;
        }
    }
    // `None` (or every sender gone) closes stdin: Pi's orderly shutdown.
    let _ = stdin.shutdown().await;
}

async fn stderr_loop(stderr: tokio::process::ChildStderr, tail: Arc<Mutex<VecDeque<String>>>) {
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        log::debug!(target: "inline_agent_driver_pi", "pi stderr: {}", truncate(&line, 500));
        let mut tail = tail.lock().expect("pi stderr poisoned");
        if tail.len() == STDERR_TAIL_LINES {
            tail.pop_front();
        }
        tail.push_back(line);
    }
}

async fn read_loop(
    stdout: tokio::process::ChildStdout,
    pending: Pending,
    records: mpsc::UnboundedSender<Value>,
    child: Arc<tokio::sync::Mutex<Option<AgentChild>>>,
    tail: Arc<Mutex<VecDeque<String>>>,
    exit: watch::Sender<Option<Exit>>,
) {
    let mut reader = BufReader::new(stdout);
    let mut line = Vec::new();
    loop {
        line.clear();
        // Split on LF only: U+2028/U+2029 are valid inside JSON strings.
        let read = (&mut reader)
            .take(MAX_RECORD_BYTES as u64 + 1)
            .read_until(b'\n', &mut line)
            .await;
        match read {
            Ok(0) | Err(_) => break,
            Ok(_) if line.len() > MAX_RECORD_BYTES => {
                log::warn!(target: "inline_agent_driver_pi", "Pi record over {MAX_RECORD_BYTES} bytes; closing");
                break;
            }
            Ok(_) => {}
        }
        let mut bytes = line.as_slice();
        if bytes.last() == Some(&b'\n') {
            bytes = &bytes[..bytes.len() - 1];
        }
        if bytes.last() == Some(&b'\r') {
            bytes = &bytes[..bytes.len() - 1];
        }
        if bytes.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let record: Value = match serde_json::from_slice(bytes) {
            Ok(record) => record,
            Err(error) => {
                log::warn!(target: "inline_agent_driver_pi", "unparsable Pi record: {error}");
                continue;
            }
        };
        if record.get("type").and_then(Value::as_str) == Some("response")
            && let Some(id) = record.get("id").and_then(Value::as_str)
        {
            let sender = pending.lock().expect("pi pending poisoned").remove(id);
            if let Some(sender) = sender {
                let _ = sender.send(response_result(&record));
            }
            continue;
        }
        if records.send(record).is_err() {
            // Nobody listens any more; keep draining so Pi never blocks.
            continue;
        }
    }
    // Poll rather than hold the lock in `wait()`, so `close` can still kill.
    let code = loop {
        {
            let mut guard = child.lock().await;
            match guard.as_mut().map(|child| child.try_wait()) {
                Some(Ok(Some(status))) => break status.code(),
                Some(Ok(None)) => {}
                Some(Err(_)) | None => break None,
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    let stderr = tail
        .lock()
        .expect("pi stderr poisoned")
        .iter()
        .cloned()
        .collect::<Vec<_>>()
        .join("\n");
    let ended = Exit { code, stderr };
    for (_, sender) in pending.lock().expect("pi pending poisoned").drain() {
        let _ = sender.send(Err(RpcError::Exited(ended.summary())));
    }
    let _ = exit.send(Some(ended));
}

fn response_result(record: &Value) -> Result<Value, RpcError> {
    if record.get("success").and_then(Value::as_bool) == Some(true) {
        Ok(record.get("data").cloned().unwrap_or(Value::Null))
    } else {
        Err(RpcError::Rejected(
            record
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Pi rejected the command")
                .to_string(),
        ))
    }
}

/// `{"type": kind}` plus fields.
pub(crate) fn command(kind: &str, fields: Value) -> Value {
    let mut object = match fields {
        Value::Object(object) => object,
        _ => Map::new(),
    };
    object.insert("type".into(), Value::String(kind.to_string()));
    Value::Object(object)
}

pub(crate) fn truncate(text: &str, max_chars: usize) -> String {
    let mut out: String = text.chars().take(max_chars).collect();
    if text.chars().nth(max_chars).is_some() {
        out.push('…');
    }
    out
}

#[cfg(all(test, unix))]
mod close_tests {
    use super::*;

    #[tokio::test]
    async fn close_returns_after_the_kill_even_when_a_grandchild_holds_stdout() {
        // `sh` ignores stdin closing; its background `sleep` inherits stdout
        // and keeps it open after `sh` is killed.
        let launch = Launch {
            program: PathBuf::from("/bin/sh"),
            args: vec!["-c".into(), "sleep 8 & sleep 8".into()],
            cwd: std::env::temp_dir(),
            env_remove: Vec::new(),
        };
        let (process, _records) = PiProcess::spawn(&launch).expect("spawn sh");
        let started = tokio::time::Instant::now();
        let exit = tokio::time::timeout(
            Duration::from_secs(20),
            process.close(Duration::from_millis(100)),
        )
        .await
        .expect("close is bounded after the kill");
        assert_eq!(exit.code, None);
        assert!(started.elapsed() < KILL_WAIT + Duration::from_secs(5));
        // The killed Pi is handed to tokio's reaper rather than kept.
        assert!(process.child.lock().await.is_none());
    }
}

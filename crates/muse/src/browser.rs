//! Credentials from a signed-in muse.ai session in the bridge's own Chrome
//! profile.
//!
//! Muse issues VM credentials only to its web client, so the bridge keeps a
//! dedicated Chrome profile: the owner signs in once in a visible window
//! (`login`), after which a headless Chrome on the same profile loads
//! muse.ai whenever fresh credentials are needed and the bridge reads them
//! from the Noise socket the page opens. Nothing here imitates a browser: it
//! is one. No token or cookie is logged.
//!
//! Chrome is driven over `--remote-debugging-pipe` (file descriptors 3 and
//! 4), never a DevTools port, so no other local process can drive the
//! signed-in profile, and it runs only for the few seconds a capture,
//! sign-in or cookie import takes.
//!
//! The profile uses `--password-store=basic --use-mock-keychain` so a
//! headless Chrome never waits on a keychain prompt; its cookies are
//! therefore only obfuscated on disk. The profile directory is kept
//! owner-only (0700). Fine for the alpha; revisit before wider release.

use std::collections::VecDeque;
use std::os::fd::{AsRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::unix::pipe;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

use crate::connector::CredentialSource;
use crate::error::{MuseError, MuseResult};
use crate::link::{Credentials, is_muse_gateway};

const MUSE_URL: &str = "https://muse.ai/";
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(60);
const LOGIN_MARKERS: [&str; 4] = ["Log in", "Enter your code", "Sign up", "Continue with"];
const MAX_CDP_MESSAGE: usize = 32 * 1024 * 1024;

/// Where and how to run Chrome.
#[derive(Clone, Debug)]
pub struct BrowserConfig {
    /// Chrome or Chromium executable.
    pub chrome: PathBuf,
    /// The bridge's own profile directory.
    pub profile_dir: PathBuf,
    /// SOCKS5 proxy (`host:port`) for the browser too, so Muse sees one
    /// consistent location.
    pub socks5: Option<String>,
    /// Reuse cached credentials this long before loading the page again.
    pub reuse_for: Duration,
}

impl BrowserConfig {
    /// Default Chrome location for this OS, when one is installed.
    pub fn find_chrome() -> Option<PathBuf> {
        let candidates: &[&str] = if cfg!(target_os = "macos") {
            &[
                "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
                "/Applications/Chromium.app/Contents/MacOS/Chromium",
            ]
        } else {
            &[
                "/usr/bin/google-chrome",
                "/usr/bin/google-chrome-stable",
                "/usr/bin/chromium",
                "/usr/bin/chromium-browser",
            ]
        };
        candidates.iter().map(PathBuf::from).find(|p| p.exists())
    }
}

/// [`CredentialSource`] backed by a short-lived headless Chrome on the bridge
/// profile.
pub struct BrowserCredentials {
    config: BrowserConfig,
    cache: Mutex<Option<(Credentials, Instant)>>,
    /// One Chrome per profile at a time.
    busy: Mutex<()>,
}

impl BrowserCredentials {
    /// Builds the source; Chrome starts only while capturing.
    pub fn new(config: BrowserConfig) -> Self {
        Self {
            config,
            cache: Mutex::new(None),
            busy: Mutex::new(()),
        }
    }

    async fn fresh(&self) -> MuseResult<Credentials> {
        let _busy = self.busy.lock().await;
        let mut chrome = Chrome::launch(&self.config, true, "about:blank").await?;
        let result = async {
            chrome.attach_page().await?;
            capture(&mut chrome, CAPTURE_TIMEOUT).await
        }
        .await;
        chrome.close().await;
        result
    }

    /// Waits for a capture in progress to finish. Chrome does not outlive a
    /// capture, so there is nothing else to stop.
    pub async fn shutdown(&self) {
        let _busy = self.busy.lock().await;
    }
}

impl CredentialSource for BrowserCredentials {
    fn credentials(&self, refresh: bool) -> crate::link::BoxFutureMuse<'_, Credentials> {
        Box::pin(async move {
            if !refresh
                && let Some((creds, at)) = self.cache.lock().await.as_ref()
                && at.elapsed() < self.config.reuse_for
            {
                return Ok(creds.clone());
            }
            let creds = self.fresh().await?;
            *self.cache.lock().await = Some((creds.clone(), Instant::now()));
            Ok(creds)
        })
    }
}

/// Opens a visible Chrome window on the bridge profile at muse.ai and waits
/// until the owner has signed in (the page opens its Muse connection).
pub async fn login(config: &BrowserConfig, timeout: Duration) -> MuseResult<()> {
    let mut chrome = Chrome::launch(config, false, MUSE_URL).await?;
    let deadline = Instant::now() + timeout;
    let result = async {
        chrome.attach_page().await?;
        loop {
            if Instant::now() > deadline {
                return Err(MuseError::NeedsLogin(
                    "sign-in was not finished in time".into(),
                ));
            }
            if chrome.exited() {
                return Err(MuseError::NeedsLogin(
                    "the sign-in window was closed".into(),
                ));
            }
            match watch_for_socket(&mut chrome, Duration::from_secs(10), false).await {
                Ok(Some(_)) => return Ok(()),
                Ok(None) => {}
                Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
            }
        }
    }
    .await;
    chrome.close().await;
    result
}

/// Loads cookies exported as CDP `Network.Cookie` JSON into the bridge
/// profile (used to move an existing sign-in to another machine).
pub async fn import_cookies(config: &BrowserConfig, cookies_json: &Path) -> MuseResult<usize> {
    let raw: Vec<Value> = serde_json::from_str(
        &tokio::fs::read_to_string(cookies_json)
            .await
            .map_err(|_| MuseError::NeedsLogin("cookie file unreadable".into()))?,
    )
    .map_err(|_| MuseError::NeedsLogin("cookie file is not CDP cookie JSON".into()))?;
    let cookies: Vec<Value> = raw
        .into_iter()
        .filter(|c| {
            c.get("domain")
                .and_then(Value::as_str)
                .is_some_and(|d| d.trim_start_matches('.').ends_with("muse.ai"))
        })
        .map(|c| {
            let mut p = serde_json::Map::new();
            for key in [
                "name", "value", "domain", "path", "secure", "httpOnly", "sameSite",
            ] {
                if let Some(v) = c.get(key) {
                    p.insert(key.into(), v.clone());
                }
            }
            if let Some(expires) = c
                .get("expires")
                .and_then(Value::as_f64)
                .filter(|e| *e > 0.0)
            {
                p.insert("expires".into(), json!(expires));
            }
            Value::Object(p)
        })
        .collect();
    let mut chrome = Chrome::launch(config, true, "about:blank").await?;
    let result = async {
        chrome.attach_page().await?;
        chrome.call("Network.enable", json!({})).await?;
        chrome
            .call("Network.setCookies", json!({ "cookies": cookies }))
            .await?;
        // Let Chrome flush the cookie store before it is stopped.
        chrome
            .call("Page.navigate", json!({ "url": "about:blank" }))
            .await?;
        tokio::time::sleep(Duration::from_secs(2)).await;
        Ok::<_, MuseError>(cookies.len())
    }
    .await;
    chrome.close().await;
    result
}

/// Loads muse.ai and reads credentials from the page's Noise socket.
async fn capture(chrome: &mut Chrome, timeout: Duration) -> MuseResult<Credentials> {
    if let Some(creds) = watch_for_socket(chrome, timeout, true).await? {
        return Ok(creds);
    }
    let head = chrome
        .call("Runtime.evaluate", json!({ "expression": "document.body ? document.body.innerText.slice(0, 200) : ''", "returnByValue": true }))
        .await
        .ok()
        .and_then(|r| r.pointer("/result/value").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();
    if LOGIN_MARKERS.iter().any(|m| head.contains(m)) {
        Err(MuseError::NeedsLogin(
            "the Muse session is signed out; run `inline setup muse` again".into(),
        ))
    } else if head.contains("Something went wrong") {
        Err(MuseError::Unavailable(
            "muse.ai did not load (Muse may not be available in this region)".into(),
        ))
    } else {
        Err(MuseError::Timeout("muse.ai credentials"))
    }
}

async fn watch_for_socket(
    chrome: &mut Chrome,
    timeout: Duration,
    navigate: bool,
) -> MuseResult<Option<Credentials>> {
    chrome.call("Network.enable", json!({})).await?;
    if navigate {
        chrome
            .send("Page.navigate", json!({ "url": MUSE_URL }), true)
            .await?;
    }
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let Some(event) = chrome.event(Duration::from_secs(2)).await? else {
            continue;
        };
        if event.get("method").and_then(Value::as_str) != Some("Network.webSocketCreated") {
            continue;
        }
        let Some(url) = event.pointer("/params/url").and_then(Value::as_str) else {
            continue;
        };
        if let Some(creds) = credentials_from_socket_url(url) {
            return Ok(Some(creds));
        }
    }
    Ok(None)
}

/// Parses `wss://<gateway>/v1/noise?vm_id&auth_token…`. Sockets to any host
/// other than a Muse gateway are ignored.
pub fn credentials_from_socket_url(url: &str) -> Option<Credentials> {
    let url = url::Url::parse(url).ok()?;
    if url.scheme() != "wss" || url.path() != "/v1/noise" || url.port().is_some() {
        return None;
    }
    let host = url.host_str().filter(|h| is_muse_gateway(h))?;
    let q: std::collections::HashMap<String, String> = url.query_pairs().into_owned().collect();
    Some(Credentials {
        vm_id: q.get("vm_id")?.clone(),
        auth_token: q.get("auth_token")?.clone(),
        notary_token: q.get("notary_token").cloned().filter(|t| !t.is_empty()),
        app_id: q
            .get("app_id")
            .cloned()
            .unwrap_or_else(|| "hatch-web".into()),
        app_version: q.get("app_version").cloned(),
        host: host.to_string(),
        fetched_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
    })
}

/// A Chrome process driven over its DevTools pipe, attached to one page.
struct Chrome {
    child: Child,
    tx: pipe::Sender,
    rx: pipe::Receiver,
    buf: Vec<u8>,
    next_id: u64,
    backlog: VecDeque<Value>,
    session: Option<String>,
}

impl Chrome {
    #[allow(unsafe_code)]
    async fn launch(config: &BrowserConfig, headless: bool, url: &str) -> MuseResult<Chrome> {
        let profile = &config.profile_dir;
        tokio::fs::create_dir_all(profile)
            .await
            .map_err(|e| MuseError::Connect(format!("profile dir: {e}")))?;
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(profile, std::fs::Permissions::from_mode(0o700))
                .await
                .map_err(|e| MuseError::Connect(format!("profile dir: {e}")))?;
        }
        clear_stale_chrome(profile).await;

        let pipe_error = |e: std::io::Error| MuseError::Connect(format!("DevTools pipe: {e}"));
        let (to_chrome_rx, to_chrome_tx) = std::io::pipe().map_err(pipe_error)?;
        let (from_chrome_rx, from_chrome_tx) = std::io::pipe().map_err(pipe_error)?;

        let mut cmd = Command::new(&config.chrome);
        cmd.arg(format!("--user-data-dir={}", profile.display()))
            .arg("--remote-debugging-pipe")
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--use-mock-keychain")
            .arg("--password-store=basic");
        if headless {
            cmd.arg("--headless=new");
        }
        if let Some(proxy) = &config.socks5 {
            cmd.arg(format!("--proxy-server=socks5://{proxy}"));
        }
        cmd.arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let (read_fd, write_fd) = (to_chrome_rx.as_raw_fd(), from_chrome_tx.as_raw_fd());
        // SAFETY: only async-signal-safe calls (fcntl, dup2, close) run
        // between fork and exec. Chrome reads commands on fd 3 and writes
        // replies on fd 4; copying above 10 first keeps dup2 from being a
        // no-op that would leave close-on-exec set.
        unsafe {
            cmd.pre_exec(move || {
                let read_copy = libc::fcntl(read_fd, libc::F_DUPFD, 10);
                let write_copy = libc::fcntl(write_fd, libc::F_DUPFD, 10);
                if read_copy < 0
                    || write_copy < 0
                    || libc::dup2(read_copy, 3) < 0
                    || libc::dup2(write_copy, 4) < 0
                {
                    return Err(std::io::Error::last_os_error());
                }
                libc::close(read_copy);
                libc::close(write_copy);
                Ok(())
            });
        }
        let child = cmd
            .spawn()
            .map_err(|e| MuseError::Connect(format!("could not start Chrome: {e}")))?;
        // Chrome holds its own copies; ours would keep the pipes open after
        // it exits.
        drop(to_chrome_rx);
        drop(from_chrome_tx);
        let tx = pipe::Sender::from_owned_fd(OwnedFd::from(to_chrome_tx)).map_err(pipe_error)?;
        let rx =
            pipe::Receiver::from_owned_fd(OwnedFd::from(from_chrome_rx)).map_err(pipe_error)?;
        Ok(Chrome {
            child,
            tx,
            rx,
            buf: Vec::new(),
            next_id: 1,
            backlog: VecDeque::new(),
            session: None,
        })
    }

    fn exited(&mut self) -> bool {
        self.child.try_wait().ok().flatten().is_some()
    }

    /// Attaches to the window's page (the one Chrome opened at launch).
    async fn attach_page(&mut self) -> MuseResult<()> {
        let deadline = Instant::now() + Duration::from_secs(20);
        let target = loop {
            let targets = self.call_browser("Target.getTargets", json!({})).await?;
            let page = targets
                .get("targetInfos")
                .and_then(Value::as_array)
                .and_then(|items| {
                    items
                        .iter()
                        .find(|t| t.get("type").and_then(Value::as_str) == Some("page"))
                })
                .and_then(|t| t.get("targetId").and_then(Value::as_str))
                .map(str::to_string);
            if let Some(page) = page {
                break page;
            }
            if Instant::now() > deadline {
                return Err(MuseError::Connect("no Chrome page".into()));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        };
        let attached = self
            .call_browser(
                "Target.attachToTarget",
                json!({ "targetId": target, "flatten": true }),
            )
            .await?;
        self.session = Some(
            attached
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or(MuseError::Shape("Chrome DevTools"))?
                .to_string(),
        );
        Ok(())
    }

    /// Asks Chrome to exit cleanly (so the cookie store is flushed to disk),
    /// then kills it if it lingers.
    async fn close(mut self) {
        if self.send("Browser.close", json!({}), false).await.is_ok()
            && tokio::time::timeout(Duration::from_secs(10), self.child.wait())
                .await
                .is_ok()
        {
            return;
        }
        let _ = self.child.kill().await;
    }

    async fn send(&mut self, method: &str, params: Value, on_page: bool) -> MuseResult<u64> {
        let id = self.next_id;
        self.next_id += 1;
        let mut message = json!({ "id": id, "method": method, "params": params });
        if on_page && let Some(session) = &self.session {
            message["sessionId"] = json!(session);
        }
        let mut bytes = message.to_string().into_bytes();
        bytes.push(0);
        self.tx
            .write_all(&bytes)
            .await
            .map_err(|_| MuseError::Connect("Chrome DevTools closed".into()))?;
        Ok(id)
    }

    async fn call(&mut self, method: &str, params: Value) -> MuseResult<Value> {
        self.call_on(method, params, true).await
    }

    async fn call_browser(&mut self, method: &str, params: Value) -> MuseResult<Value> {
        self.call_on(method, params, false).await
    }

    async fn call_on(&mut self, method: &str, params: Value, on_page: bool) -> MuseResult<Value> {
        let id = self.send(method, params, on_page).await?;
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(MuseError::Timeout("Chrome DevTools"));
            }
            let Some(msg) = self.read(remaining).await? else {
                return Err(MuseError::Timeout("Chrome DevTools"));
            };
            if msg.get("id").and_then(Value::as_u64) == Some(id) {
                if msg.get("error").is_some() {
                    return Err(MuseError::Shape("Chrome DevTools"));
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
            if msg.get("method").is_some() {
                self.backlog.push_back(msg);
            }
        }
    }

    /// Next event from the attached page.
    async fn event(&mut self, wait: Duration) -> MuseResult<Option<Value>> {
        if let Some(event) = self.backlog.pop_front() {
            return Ok(Some(event));
        }
        Ok(self.read(wait).await?.filter(|m| {
            m.get("method").is_some()
                && m.get("sessionId").and_then(Value::as_str) == self.session.as_deref()
        }))
    }

    /// One NUL-terminated message, or `None` if none arrives in `wait`.
    async fn read(&mut self, wait: Duration) -> MuseResult<Option<Value>> {
        let deadline = Instant::now() + wait;
        loop {
            if let Some(end) = self.buf.iter().position(|b| *b == 0) {
                let message: Vec<u8> = self.buf.drain(..=end).collect();
                return Ok(serde_json::from_slice(&message[..end]).ok());
            }
            if self.buf.len() > MAX_CDP_MESSAGE {
                return Err(MuseError::Shape("Chrome DevTools message too large"));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(None);
            }
            let mut chunk = [0u8; 64 * 1024];
            match tokio::time::timeout(remaining, self.rx.read(&mut chunk)).await {
                Err(_) => return Ok(None),
                Ok(Ok(0)) | Ok(Err(_)) => {
                    return Err(MuseError::Connect("Chrome DevTools closed".into()));
                }
                Ok(Ok(n)) => self.buf.extend_from_slice(&chunk[..n]),
            }
        }
    }
}

/// Stops a Chrome that outlived an earlier bridge run (for example after a
/// SIGKILL) and clears its profile lock, so this launch does not hand off to
/// it or wait on the lock.
async fn clear_stale_chrome(profile: &Path) {
    let lock = profile.join("SingletonLock");
    let Ok(target) = tokio::fs::read_link(&lock).await else {
        return;
    };
    // The lock points at "<hostname>-<pid>".
    let pid = target
        .to_string_lossy()
        .rsplit('-')
        .next()
        .and_then(|p| p.parse::<i32>().ok())
        .filter(|p| *p > 1);
    if let Some(pid) = pid
        && process_uses_profile(pid, profile).await
    {
        log::info!("muse: stopping a leftover Chrome on the bridge profile");
        signal(pid, "-TERM").await;
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline && signal(pid, "-0").await {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if signal(pid, "-0").await {
            signal(pid, "-KILL").await;
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
    }
    for name in ["SingletonLock", "SingletonSocket", "SingletonCookie"] {
        let _ = tokio::fs::remove_file(profile.join(name)).await;
    }
}

/// Sends `signal` with `kill`; true when it was delivered (`-0`: the process
/// exists).
async fn signal(pid: i32, signal: &str) -> bool {
    Command::new("kill")
        .args([signal, &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .is_ok_and(|status| status.success())
}

async fn process_uses_profile(pid: i32, profile: &Path) -> bool {
    let Ok(output) = Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "command="])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .await
    else {
        return false;
    };
    String::from_utf8_lossy(&output.stdout)
        .contains(&format!("--user-data-dir={}", profile.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_socket_url() {
        let creds = credentials_from_socket_url(
            "wss://hatch.metaaivm.com/v1/noise?vm_id=v1&auth_token=muse-secret-edge-x&app_id=hatch-web&app_version=2&notary_token=n&request_id=r",
        )
        .unwrap();
        assert_eq!(creds.vm_id, "v1");
        assert_eq!(creds.auth_token, "muse-secret-edge-x");
        assert_eq!(creds.notary_token.as_deref(), Some("n"));
        assert_eq!(creds.app_version.as_deref(), Some("2"));
        assert_eq!(creds.host, "hatch.metaaivm.com");
        assert!(credentials_from_socket_url("wss://hatch.metaaivm.com/other?vm_id=v").is_none());
        for url in [
            "wss://evil.test/v1/noise?vm_id=v&auth_token=t",
            "wss://hatch.metaaivm.com.evil.test/v1/noise?vm_id=v&auth_token=t",
            "ws://hatch.metaaivm.com/v1/noise?vm_id=v&auth_token=t",
            "wss://hatch.metaaivm.com:8443/v1/noise?vm_id=v&auth_token=t",
        ] {
            assert!(credentials_from_socket_url(url).is_none(), "{url}");
        }
    }
}

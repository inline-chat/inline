//! Credentials from a signed-in muse.ai session in the bridge's own Chrome
//! profile.
//!
//! Muse issues VM credentials only to its web client, so the bridge keeps a
//! dedicated Chrome profile: the owner signs in once in a visible window
//! (`login`), after which a headless Chrome on the same profile loads
//! muse.ai whenever fresh credentials are needed and the bridge reads them
//! from the Noise socket the page opens (DevTools protocol on localhost).
//! Nothing here imitates a browser: it is one. No token or cookie is logged.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message;

use crate::connector::CredentialSource;
use crate::error::{MuseError, MuseResult};
use crate::link::{Credentials, DEFAULT_HOST};

const MUSE_URL: &str = "https://muse.ai/";
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(60);
const LOGIN_MARKERS: [&str; 4] = ["Log in", "Enter your code", "Sign up", "Continue with"];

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

/// [`CredentialSource`] backed by a headless Chrome on the bridge profile.
pub struct BrowserCredentials {
    config: BrowserConfig,
    cache: Mutex<Option<(Credentials, Instant)>>,
    chrome: Mutex<Option<Child>>,
}

impl BrowserCredentials {
    /// Builds the source; Chrome starts on first use.
    pub fn new(config: BrowserConfig) -> Self {
        Self {
            config,
            cache: Mutex::new(None),
            chrome: Mutex::new(None),
        }
    }

    async fn fresh(&self) -> MuseResult<Credentials> {
        let mut chrome = self.chrome.lock().await;
        let alive = match chrome.as_mut() {
            Some(child) => child.try_wait().ok().flatten().is_none(),
            None => false,
        };
        if !alive {
            *chrome = Some(launch(&self.config, true, "about:blank").await?);
        }
        let port = devtools_port(&self.config.profile_dir).await?;
        let result = capture(port, CAPTURE_TIMEOUT).await;
        if matches!(result, Err(MuseError::Connect(_))) {
            // Chrome may have died between checks; start over once.
            if let Some(mut child) = chrome.take() {
                let _ = child.kill().await;
            }
            *chrome = Some(launch(&self.config, true, "about:blank").await?);
            let port = devtools_port(&self.config.profile_dir).await?;
            return capture(port, CAPTURE_TIMEOUT).await;
        }
        result
    }

    /// Stops the headless Chrome.
    pub async fn shutdown(&self) {
        if let Some(child) = self.chrome.lock().await.take() {
            close_chrome(&self.config.profile_dir, child).await;
        }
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
    let mut child = launch(config, false, MUSE_URL).await?;
    let port = devtools_port(&config.profile_dir).await?;
    let deadline = Instant::now() + timeout;
    let result = loop {
        if Instant::now() > deadline {
            break Err(MuseError::NeedsLogin(
                "sign-in was not finished in time".into(),
            ));
        }
        if child.try_wait().ok().flatten().is_some() {
            break Err(MuseError::NeedsLogin(
                "the sign-in window was closed".into(),
            ));
        }
        match watch_for_socket(port, Duration::from_secs(10), false).await {
            Ok(Some(_)) => break Ok(()),
            Ok(None) | Err(_) => continue,
        }
    };
    close_chrome(&config.profile_dir, child).await;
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
    let child = launch(config, true, "about:blank").await?;
    let port = devtools_port(&config.profile_dir).await?;
    let result = async {
        let mut page = Page::open(port).await?;
        page.call("Network.enable", json!({})).await?;
        page.call("Network.setCookies", json!({ "cookies": cookies }))
            .await?;
        // Let Chrome flush the cookie store before it is stopped.
        page.call("Page.navigate", json!({ "url": "about:blank" }))
            .await?;
        tokio::time::sleep(Duration::from_secs(2)).await;
        Ok::<_, MuseError>(cookies.len())
    }
    .await;
    close_chrome(&config.profile_dir, child).await;
    result
}

/// Asks Chrome to exit cleanly (so the cookie store is flushed to disk),
/// then kills it if it lingers.
async fn close_chrome(profile: &Path, mut child: Child) {
    if let Ok(text) = tokio::fs::read_to_string(profile.join("DevToolsActivePort")).await {
        let mut lines = text.lines();
        if let (Some(port), Some(path)) = (lines.next(), lines.next()) {
            let url = format!("ws://127.0.0.1:{}{}", port.trim(), path.trim());
            if let Ok((mut ws, _)) = tokio_tungstenite::connect_async(url.as_str()).await {
                let _ = ws
                    .send(Message::Text(
                        json!({ "id": 1, "method": "Browser.close" })
                            .to_string()
                            .into(),
                    ))
                    .await;
                if tokio::time::timeout(Duration::from_secs(10), child.wait())
                    .await
                    .is_ok()
                {
                    return;
                }
            }
        }
    }
    let _ = child.kill().await;
}

async fn launch(config: &BrowserConfig, headless: bool, url: &str) -> MuseResult<Child> {
    tokio::fs::create_dir_all(&config.profile_dir)
        .await
        .map_err(|e| MuseError::Connect(format!("profile dir: {e}")))?;
    let _ = tokio::fs::remove_file(config.profile_dir.join("DevToolsActivePort")).await;
    let mut cmd = Command::new(&config.chrome);
    cmd.arg(format!("--user-data-dir={}", config.profile_dir.display()))
        .arg("--remote-debugging-port=0")
        .arg("--remote-debugging-address=127.0.0.1")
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
    cmd.spawn()
        .map_err(|e| MuseError::Connect(format!("could not start Chrome: {e}")))
}

async fn devtools_port(profile: &Path) -> MuseResult<u16> {
    let file = profile.join("DevToolsActivePort");
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if let Ok(text) = tokio::fs::read_to_string(&file).await
            && let Some(port) = text.lines().next().and_then(|l| l.trim().parse().ok())
        {
            return Ok(port);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    Err(MuseError::Connect(
        "Chrome did not open its DevTools port".into(),
    ))
}

/// Loads muse.ai and reads credentials from the page's Noise socket.
async fn capture(port: u16, timeout: Duration) -> MuseResult<Credentials> {
    match watch_for_socket(port, timeout, true).await? {
        Some(creds) => Ok(creds),
        None => {
            let mut page = Page::open(port).await?;
            let head = page
                .call("Runtime.evaluate", json!({ "expression": "document.body ? document.body.innerText.slice(0, 200) : ''", "returnByValue": true }))
                .await
                .ok()
                .and_then(|r| r.pointer("/result/value").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_default();
            let _ = page
                .call("Page.navigate", json!({ "url": "about:blank" }))
                .await;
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
    }
}

async fn watch_for_socket(
    port: u16,
    timeout: Duration,
    navigate: bool,
) -> MuseResult<Option<Credentials>> {
    let mut page = Page::open(port).await?;
    page.call("Network.enable", json!({})).await?;
    if navigate {
        page.send("Page.navigate", json!({ "url": MUSE_URL }))
            .await?;
    }
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let Some(event) = page.event(Duration::from_secs(2)).await? else {
            continue;
        };
        if event.get("method").and_then(Value::as_str) != Some("Network.webSocketCreated") {
            continue;
        }
        let Some(url) = event.pointer("/params/url").and_then(Value::as_str) else {
            continue;
        };
        if let Some(creds) = credentials_from_socket_url(url) {
            if navigate {
                // Close the web app's own connection; the bridge has its own.
                let _ = page
                    .send("Page.navigate", json!({ "url": "about:blank" }))
                    .await;
            }
            return Ok(Some(creds));
        }
    }
    Ok(None)
}

/// Parses `wss://…/v1/noise?vm_id&auth_token…`.
pub fn credentials_from_socket_url(url: &str) -> Option<Credentials> {
    let url = url::Url::parse(url).ok()?;
    if url.path() != "/v1/noise" {
        return None;
    }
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
        host: url.host_str().unwrap_or(DEFAULT_HOST).to_string(),
        fetched_at: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or(0),
    })
}

type CdpSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Page {
    ws: CdpSocket,
    next_id: u64,
    backlog: std::collections::VecDeque<Value>,
}

impl Page {
    async fn open(port: u16) -> MuseResult<Page> {
        let targets = http_get_json(port, "/json/list").await?;
        let ws_url = targets
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|t| t.get("type").and_then(Value::as_str) == Some("page"))
                    .and_then(|t| t.get("webSocketDebuggerUrl").and_then(Value::as_str))
                    .map(str::to_string)
            })
            .ok_or_else(|| MuseError::Connect("no Chrome page".into()))?;
        let (ws, _) = tokio_tungstenite::connect_async(ws_url.as_str())
            .await
            .map_err(|_| MuseError::Connect("Chrome DevTools unreachable".into()))?;
        Ok(Page {
            ws,
            next_id: 1,
            backlog: Default::default(),
        })
    }

    async fn send(&mut self, method: &str, params: Value) -> MuseResult<u64> {
        let id = self.next_id;
        self.next_id += 1;
        self.ws
            .send(Message::Text(
                json!({ "id": id, "method": method, "params": params })
                    .to_string()
                    .into(),
            ))
            .await
            .map_err(|_| MuseError::Connect("Chrome DevTools closed".into()))?;
        Ok(id)
    }

    async fn call(&mut self, method: &str, params: Value) -> MuseResult<Value> {
        let id = self.send(method, params).await?;
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(MuseError::Timeout("Chrome DevTools"));
            }
            let msg = self
                .read(remaining)
                .await?
                .ok_or(MuseError::Timeout("Chrome DevTools"))?;
            if msg.get("id").and_then(Value::as_u64) == Some(id) {
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
            if msg.get("method").is_some() {
                self.backlog.push_back(msg);
            }
        }
    }

    async fn event(&mut self, wait: Duration) -> MuseResult<Option<Value>> {
        if let Some(event) = self.backlog.pop_front() {
            return Ok(Some(event));
        }
        Ok(self.read(wait).await?.filter(|m| m.get("method").is_some()))
    }

    async fn read(&mut self, wait: Duration) -> MuseResult<Option<Value>> {
        match tokio::time::timeout(wait, self.ws.next()).await {
            Err(_) => Ok(None),
            Ok(None) | Ok(Some(Err(_))) => Err(MuseError::Connect("Chrome DevTools closed".into())),
            Ok(Some(Ok(Message::Text(text)))) => Ok(serde_json::from_str(&text).ok()),
            Ok(Some(Ok(_))) => Ok(None),
        }
    }
}

async fn http_get_json(port: u16, path: &str) -> MuseResult<Value> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .map_err(|_| MuseError::Connect("Chrome DevTools unreachable".into()))?;
    let request =
        format!("GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|_| MuseError::Connect("Chrome DevTools unreachable".into()))?;
    // Chrome keeps the connection open, so read the head, then exactly
    // Content-Length bytes.
    let read = async {
        let mut data = Vec::new();
        let mut buf = [0u8; 8192];
        loop {
            let n = stream.read(&mut buf).await.ok()?;
            if n == 0 {
                return Some(data);
            }
            data.extend_from_slice(&buf[..n]);
            if let Some(split) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&data[..split]).to_ascii_lowercase();
                let length = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .and_then(|v| v.trim().parse::<usize>().ok());
                if let Some(length) = length
                    && data.len() >= split + 4 + length
                {
                    return Some(data[split + 4..split + 4 + length].to_vec());
                }
            }
        }
    };
    let body = tokio::time::timeout(Duration::from_secs(10), read)
        .await
        .map_err(|_| MuseError::Timeout("Chrome DevTools"))?
        .ok_or_else(|| MuseError::Connect("Chrome DevTools unreachable".into()))?;
    serde_json::from_slice(&body).map_err(|_| MuseError::Shape("Chrome DevTools"))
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
        assert!(credentials_from_socket_url("wss://hatch.metaaivm.com/other?vm_id=v").is_none());
    }
}

//! Signing in to Grok Bot through the bridge's own Chrome profile.
//!
//! The owner signs in once in a visible Chrome window on a profile the
//! bridge owns; the bridge reads the grok.com `sso` cookie from it over
//! the DevTools pipe and saves only that (0600). Nothing runs in a browser
//! after that: the bridge talks to Grok Bot directly with the cookie.
//!
//! The same profile reads the avatar shapes and colors from Grok's own
//! avatar picker ([`capture_avatar_kit`]), headless and read-only: it opens
//! the picker, reads it and closes it without choosing anything.
//!
//! Chrome is driven over `--remote-debugging-pipe` (file descriptors 3 and
//! 4), never a DevTools port, so no other local process can drive the
//! signed-in profile, and it runs only while the owner signs in or the
//! picker is read.

use std::os::fd::{AsRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::unix::pipe;
use tokio::process::{Child, Command};

use crate::avatar::AvatarKit;
use crate::error::{GrokError, GrokResult};
use crate::hub::Hub;
use crate::session::Session;

const SIGN_IN_URL: &str = "https://grok.com/bot";
/// Reads Grok's avatar picker without changing anything (see the file).
const CAPTURE_SCRIPT: &str = include_str!("capture_avatar_kit.js");
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_CDP_MESSAGE: usize = 32 * 1024 * 1024;

/// Default Chrome location for this OS, when one is installed.
pub fn find_chrome() -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(target_os = "macos") {
        &[
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "~/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
    } else {
        &[
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/snap/bin/chromium",
        ]
    };
    let home = std::env::var_os("HOME").map(PathBuf::from);
    candidates
        .iter()
        .filter_map(|path| match path.strip_prefix("~/") {
            Some(rest) => home.as_ref().map(|home| home.join(rest)),
            None => Some(PathBuf::from(path)),
        })
        .find(|p| p.exists())
}

/// Opens grok.com/bot in a visible Chrome window on the bridge profile and
/// waits until the owner has signed in and the session works. The session
/// is saved to `session_path` and returned.
pub async fn login(
    chrome_path: &Path,
    profile_dir: &Path,
    session_path: &Path,
    timeout: Duration,
) -> GrokResult<Session> {
    // Held while the window is open, so a capture by a running bridge
    // doesn't take the profile (and close this window) mid sign-in.
    let _signing_in = SignInMarker::hold(profile_dir);
    let mut chrome = Chrome::launch(chrome_path, profile_dir, SIGN_IN_URL, false).await?;
    let deadline = Instant::now() + timeout;
    let mut tried: Option<Session> = None;
    let result = async {
        loop {
            if Instant::now() > deadline {
                return Err(GrokError::NeedsLogin(
                    "sign-in was not finished in time".into(),
                ));
            }
            if chrome.exited() {
                return Err(GrokError::NeedsLogin(
                    "the sign-in window was closed".into(),
                ));
            }
            let cookies = chrome.call("Storage.getCookies", json!({})).await?;
            let found = cookies
                .get("cookies")
                .and_then(Value::as_array)
                .and_then(|c| Session::from_cookies(c).ok());
            if let Some(session) = found
                && tried.as_ref() != Some(&session)
            {
                match Hub::connect(&session).await {
                    Ok(_) => return Ok(session),
                    Err(error) if error.is_auth() => tried = Some(session),
                    Err(error) => return Err(error),
                }
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
    .await;
    chrome.close().await;
    let session = result?;
    session
        .save(session_path)
        .map_err(|e| GrokError::Connect(format!("could not save the session: {e}")))?;
    Ok(session)
}

/// Saves the grok.com session from cookies exported as DevTools
/// `Network.Cookie` JSON, after checking that it works.
pub async fn import_cookies(cookies_json: &Path, session_path: &Path) -> GrokResult<Session> {
    let text = tokio::fs::read_to_string(cookies_json)
        .await
        .map_err(|_| GrokError::NeedsLogin("cookie file unreadable".into()))?;
    let session = Session::from_cookie_json(&text)?;
    Hub::connect(&session).await?;
    session
        .save(session_path)
        .map_err(|e| GrokError::Connect(format!("could not save the session: {e}")))?;
    Ok(session)
}

/// Where the bridge's Chrome is and which profile it signs in with.
#[derive(Clone, Debug)]
pub struct CaptureConfig {
    /// Chrome executable.
    pub chrome: PathBuf,
    /// The bridge's own Chrome profile.
    pub profile_dir: PathBuf,
    /// The saved session, put into the profile first so the page is
    /// signed in even when the session was imported.
    pub session_path: PathBuf,
}

/// Opens `agent_id`'s page headless and reads the shapes and colors from
/// Grok's avatar picker. Read-only: no avatar is chosen.
pub async fn capture_avatar_kit(config: &CaptureConfig, agent_id: &str) -> GrokResult<AvatarKit> {
    if agent_id.is_empty()
        || !agent_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err(GrokError::Shape("agent id"));
    }
    let session = Session::load(&config.session_path)?
        .ok_or_else(|| GrokError::NeedsLogin("not signed in to Grok".into()))?;
    if SignInMarker::held(&config.profile_dir).await {
        return Err(GrokError::Busy(
            "the Grok sign-in window is open; avatars are read after it closes",
        ));
    }
    let mut chrome =
        Chrome::launch(&config.chrome, &config.profile_dir, "about:blank", true).await?;
    let result = tokio::time::timeout(CAPTURE_TIMEOUT, async {
        chrome.attach_page().await?;
        chrome
            .call(
                "Network.setCookie",
                json!({
                    "name": crate::session::SESSION_COOKIE,
                    "value": session.cookie_value(),
                    "domain": ".grok.com",
                    "path": "/",
                    "secure": true,
                    "httpOnly": true,
                    "sameSite": "Lax",
                }),
            )
            .await?;
        chrome
            .call(
                "Page.navigate",
                json!({ "url": format!("https://grok.com/bot/{agent_id}") }),
            )
            .await?;
        // Wait for the bot page itself before looking for the picker.
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let ready = chrome
                .evaluate("location.host === 'grok.com' && document.readyState === 'complete'")
                .await?;
            if ready == Value::Bool(true) {
                break;
            }
            if Instant::now() > deadline {
                return Err(GrokError::Timeout("Grok page"));
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        let captured = chrome.evaluate(CAPTURE_SCRIPT).await?;
        if let Some(error) = captured.get("error").and_then(Value::as_str) {
            log::info!(target: "inline::bridge::grokbot", "avatar picker not read: {error}");
            return Err(GrokError::Shape("avatar picker"));
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or_default();
        AvatarKit::from_capture(&captured, now).ok_or(GrokError::Shape("avatar picker"))
    })
    .await
    .unwrap_or(Err(GrokError::Timeout("avatar picker")));
    chrome.close().await;
    result
}

/// A Chrome process driven over its DevTools pipe, optionally attached to
/// its page.
struct Chrome {
    child: Child,
    tx: pipe::Sender,
    rx: pipe::Receiver,
    buf: Vec<u8>,
    next_id: u64,
    /// DevTools session of the attached page.
    page: Option<String>,
}

impl Chrome {
    #[allow(unsafe_code)]
    async fn launch(
        chrome: &Path,
        profile: &Path,
        url: &str,
        headless: bool,
    ) -> GrokResult<Chrome> {
        tokio::fs::create_dir_all(profile)
            .await
            .map_err(|e| GrokError::Connect(format!("profile dir: {e}")))?;
        {
            use std::os::unix::fs::PermissionsExt;
            tokio::fs::set_permissions(profile, std::fs::Permissions::from_mode(0o700))
                .await
                .map_err(|e| GrokError::Connect(format!("profile dir: {e}")))?;
        }
        clear_stale_chrome(profile).await;

        let pipe_error = |e: std::io::Error| GrokError::Connect(format!("DevTools pipe: {e}"));
        let (to_chrome_rx, to_chrome_tx) = std::io::pipe().map_err(pipe_error)?;
        let (from_chrome_rx, from_chrome_tx) = std::io::pipe().map_err(pipe_error)?;

        let mut cmd = Command::new(chrome);
        cmd.arg(format!("--user-data-dir={}", profile.display()))
            .arg("--remote-debugging-pipe")
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--use-mock-keychain")
            .arg("--password-store=basic");
        if headless {
            cmd.arg("--headless=new").arg("--mute-audio");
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
            .map_err(|e| GrokError::Connect(format!("could not start Chrome: {e}")))?;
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
            page: None,
        })
    }

    /// Attaches to the first page so page commands go to it.
    async fn attach_page(&mut self) -> GrokResult<()> {
        let deadline = Instant::now() + Duration::from_secs(10);
        let target = loop {
            let targets = self.call("Target.getTargets", json!({})).await?;
            let page = targets
                .get("targetInfos")
                .and_then(Value::as_array)
                .and_then(|t| {
                    t.iter()
                        .find(|t| t.get("type").and_then(Value::as_str) == Some("page"))
                })
                .and_then(|t| t.get("targetId").and_then(Value::as_str))
                .map(str::to_owned);
            if let Some(page) = page {
                break page;
            }
            if Instant::now() > deadline {
                return Err(GrokError::Timeout("Chrome page"));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        };
        let attached = self
            .call(
                "Target.attachToTarget",
                json!({ "targetId": target, "flatten": true }),
            )
            .await?;
        let session = attached
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or(GrokError::Shape("Chrome DevTools"))?;
        self.page = Some(session.to_owned());
        Ok(())
    }

    /// Evaluates `expression` in the page, awaiting a promise; its JSON value.
    async fn evaluate(&mut self, expression: &str) -> GrokResult<Value> {
        let result = self
            .call(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "awaitPromise": true,
                    "returnByValue": true,
                }),
            )
            .await?;
        if result.get("exceptionDetails").is_some() {
            return Err(GrokError::Shape("page script"));
        }
        Ok(result
            .pointer("/result/value")
            .cloned()
            .unwrap_or(Value::Null))
    }

    fn exited(&mut self) -> bool {
        self.child.try_wait().ok().flatten().is_some()
    }

    /// Asks Chrome to exit cleanly (so the cookie store is flushed to disk),
    /// then kills it if it lingers.
    async fn close(mut self) {
        self.page = None;
        if self.send("Browser.close", json!({})).await.is_ok()
            && tokio::time::timeout(Duration::from_secs(10), self.child.wait())
                .await
                .is_ok()
        {
            return;
        }
        let _ = self.child.kill().await;
    }

    async fn send(&mut self, method: &str, params: Value) -> GrokResult<u64> {
        let id = self.next_id;
        self.next_id += 1;
        let mut message = json!({ "id": id, "method": method, "params": params });
        // Page commands go to the attached page; browser ones stay at the top.
        if let Some(page) = &self.page
            && !method.starts_with("Target.")
            && !method.starts_with("Browser.")
            && !method.starts_with("Storage.")
        {
            message["sessionId"] = json!(page);
        }
        let mut bytes = message.to_string().into_bytes();
        bytes.push(0);
        self.tx
            .write_all(&bytes)
            .await
            .map_err(|_| GrokError::Connect("Chrome DevTools closed".into()))?;
        Ok(id)
    }

    async fn call(&mut self, method: &str, params: Value) -> GrokResult<Value> {
        let id = self.send(method, params).await?;
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(GrokError::Timeout("Chrome DevTools"));
            }
            let Some(msg) = self.read(remaining).await? else {
                return Err(GrokError::Timeout("Chrome DevTools"));
            };
            if msg.get("id").and_then(Value::as_u64) == Some(id) {
                if msg.get("error").is_some() {
                    return Err(GrokError::Shape("Chrome DevTools"));
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    }

    /// One NUL-terminated message, or `None` if none arrives in `wait`.
    async fn read(&mut self, wait: Duration) -> GrokResult<Option<Value>> {
        let deadline = Instant::now() + wait;
        loop {
            if let Some(end) = self.buf.iter().position(|b| *b == 0) {
                let message: Vec<u8> = self.buf.drain(..=end).collect();
                return Ok(serde_json::from_slice(&message[..end]).ok());
            }
            if self.buf.len() > MAX_CDP_MESSAGE {
                return Err(GrokError::Shape("Chrome DevTools message"));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(None);
            }
            let mut chunk = [0u8; 64 * 1024];
            match tokio::time::timeout(remaining, self.rx.read(&mut chunk)).await {
                Err(_) => return Ok(None),
                Ok(Ok(0)) | Ok(Err(_)) => {
                    return Err(GrokError::Connect("Chrome DevTools closed".into()));
                }
                Ok(Ok(n)) => self.buf.extend_from_slice(&chunk[..n]),
            }
        }
    }
}

/// A file in the profile naming the process whose sign-in window is open.
/// Launching Chrome on the profile stops any other Chrome using it, so a
/// headless capture must not start while it is held.
struct SignInMarker(PathBuf);

impl SignInMarker {
    const NAME: &'static str = "inline-sign-in.pid";

    fn hold(profile: &Path) -> Option<Self> {
        let path = profile.join(Self::NAME);
        std::fs::create_dir_all(profile).ok()?;
        std::fs::write(&path, std::process::id().to_string()).ok()?;
        Some(Self(path))
    }

    /// Whether a live process holds it. A marker left by a process that
    /// died (killed during sign-in) doesn't count.
    async fn held(profile: &Path) -> bool {
        let Ok(text) = tokio::fs::read_to_string(profile.join(Self::NAME)).await else {
            return false;
        };
        match text.trim().parse::<i32>() {
            Ok(pid) if pid > 1 => signal(pid, "-0").await,
            _ => false,
        }
    }
}

impl Drop for SignInMarker {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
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
        log::info!("grokbot: stopping a leftover Chrome on the bridge profile");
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

    #[tokio::test]
    async fn a_sign_in_holds_the_profile_until_it_ends() {
        let profile = std::env::temp_dir().join(format!("grok-sign-in-{}", std::process::id()));
        assert!(!SignInMarker::held(&profile).await);
        let marker = SignInMarker::hold(&profile).expect("marker written");
        assert!(SignInMarker::held(&profile).await);
        drop(marker);
        assert!(!SignInMarker::held(&profile).await);
        // A marker from a process that is gone doesn't block captures.
        std::fs::write(profile.join(SignInMarker::NAME), "999999").unwrap();
        assert!(!SignInMarker::held(&profile).await);
        std::fs::remove_dir_all(&profile).unwrap();
    }
}

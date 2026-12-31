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

use inline_relay::{SignInTrouble, chrome};

use crate::avatar::AvatarKit;
use crate::error::{GrokError, GrokResult};
use crate::hub::Hub;
use crate::session::Session;

const SIGN_IN_URL: &str = "https://grok.com/bot";
/// Reads Grok's avatar picker without changing anything (see the file).
const CAPTURE_SCRIPT: &str = include_str!("capture_avatar_kit.js");
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(90);
/// See [`SignInTrouble`].
const SIGN_IN_LOG: &str = "inline::bridge::grokbot::sign_in";
const WINDOW_CLOSED: &str = "the sign-in window was closed";
/// How often the sign-in window is checked.
const POLL: Duration = Duration::from_millis(if cfg!(test) { 10 } else { 1000 });
/// How long a fresh sign-in keeps trying to connect while grok.com can't be
/// reached.
const CONNECT_FOR: Duration = Duration::from_millis(if cfg!(test) { 300 } else { 45_000 });
/// How long Chrome may take to exit. It writes a new sign-in to disk then.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_CDP_MESSAGE: usize = 32 * 1024 * 1024;

/// The first installed browser that can run the bridge's profile.
pub fn find_chrome() -> Option<PathBuf> {
    chrome::installed()
        .into_iter()
        .find(|path| !chrome::is_snap(path))
}

/// Where Chrome's own output from its latest start goes, beside the profile.
fn chrome_log(profile: &Path) -> PathBuf {
    profile.with_file_name("chrome.log")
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
    let result = wait_for_session(&mut chrome, timeout, async |session| {
        Hub::connect(session).await.map(drop)
    })
    .await;
    chrome.close().await;
    let (session, works) = result?;
    // Saved even when grok.com can't be reached: the owner has signed in, and
    // the next setup or the bridge connects with it.
    session
        .save(session_path)
        .map_err(|e| GrokError::Connect(format!("could not save the session: {e}")))?;
    works.map(|()| session).map_err(|error| {
        GrokError::Connect(format!(
            "signed in, but Grok can't be reached right now; run setup again ({error})"
        ))
    })
}

/// Waits for the owner to sign in: a grok.com session that `connect` accepts,
/// or one it couldn't try for [`CONNECT_FOR`] and why.
async fn wait_for_session(
    chrome: &mut Chrome,
    timeout: Duration,
    connect: impl AsyncFn(&Session) -> GrokResult<()>,
) -> GrokResult<(Session, GrokResult<()>)> {
    let trouble = SignInTrouble::new(SIGN_IN_LOG);
    let deadline = Instant::now() + timeout;
    let mut refused: Option<Session> = None;
    // A session that couldn't be tried: since when, and why.
    let mut waiting: Option<(Session, Instant, GrokError)> = None;
    let mut window_seen = false;
    loop {
        let look = async {
            let windows = chrome.pages().await?.len();
            let found = chrome.call("Storage.getCookies", json!({})).await?;
            GrokResult::Ok((windows, found))
        }
        .await;
        let (windows, found) = match look {
            Ok(look) => look,
            Err(error) => {
                // A finished sign-in is kept, whatever became of Chrome.
                if let Some((session, _, error)) = waiting {
                    return Ok((session, Err(error)));
                }
                // Quitting Chrome closes its pipe a moment before it exits.
                tokio::time::sleep(Duration::from_millis(300)).await;
                return Err(if chrome.exited() {
                    GrokError::NeedsLogin(WINDOW_CLOSED.into())
                } else {
                    error
                });
            }
        };
        // On macOS, Chrome keeps running without windows. Someone may close
        // it right after signing in, so the cookies are still looked at.
        window_seen |= windows > 0;
        let closed = window_seen && windows == 0;
        let last_look = closed || Instant::now() > deadline;
        let cookies = found
            .get("cookies")
            .and_then(Value::as_array)
            .map_or(&[][..], Vec::as_slice);
        if let Ok(session) = Session::from_cookies(cookies)
            && refused.as_ref() != Some(&session)
        {
            match connect(&session).await {
                Ok(()) => return Ok((session, Ok(()))),
                Err(error) if error.is_auth() => {
                    refused = Some(session);
                    waiting = None;
                }
                Err(error) => {
                    let since = match waiting.take() {
                        Some((tried, since, _)) if tried == session => since,
                        _ => Instant::now(),
                    };
                    if last_look || since.elapsed() >= CONNECT_FOR {
                        return Ok((session, Err(error)));
                    }
                    waiting = Some((session, since, error));
                }
            }
        }
        if closed {
            return Err(GrokError::NeedsLogin(WINDOW_CLOSED.into()));
        }
        if last_look {
            // Someone may have just left the window open. A changed page
            // looks the same but for the cookies, so those are counted.
            let grok = cookies
                .iter()
                .filter(|c| {
                    c.get("domain")
                        .and_then(Value::as_str)
                        .is_some_and(|d| d.ends_with("grok.com"))
                })
                .count();
            trouble.note(
                if refused.is_some() {
                    "window session was refused"
                } else {
                    "window open without a session"
                },
                format!("cookies {grok}"),
            );
            return Err(GrokError::NeedsLogin(if refused.is_some() {
                "Grok didn't accept the sign-in in the window".into()
            } else {
                "sign-in was not finished in time".into()
            }));
        }
        tokio::time::sleep(POLL).await;
    }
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
            // Grok's page changed: the script's own words, none of the page's.
            log::warn!(target: "inline::bridge::grokbot", "avatar picker read failed: {error}");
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
        executable: &Path,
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

        let mut cmd = Command::new(executable);
        cmd.arg(format!("--user-data-dir={}", profile.display()))
            .arg("--remote-debugging-pipe")
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            .arg("--use-mock-keychain")
            .arg("--password-store=basic");
        if headless {
            // The avatar picker is found by its English words.
            cmd.args(["--headless=new", "--mute-audio", "--accept-lang=en-US,en"]);
        }
        cmd.args(chrome::machine_flags());
        // Chrome's own output from this start, for when it fails to.
        let output = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .mode(0o600)
                .open(chrome_log(profile))
                .map(Stdio::from)
                .unwrap_or_else(|_| Stdio::null())
        };
        cmd.arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(output)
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

    /// Ids of the open pages (tabs).
    async fn pages(&mut self) -> GrokResult<Vec<String>> {
        let targets = self.call("Target.getTargets", json!({})).await?;
        Ok(targets
            .get("targetInfos")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|t| t.get("type").and_then(Value::as_str) == Some("page"))
            .filter_map(|t| t.get("targetId").and_then(Value::as_str))
            .map(str::to_owned)
            .collect())
    }

    /// Attaches to the first page so page commands go to it.
    async fn attach_page(&mut self) -> GrokResult<()> {
        // Counted from Chrome's first answer, which can itself take a while.
        let mut deadline = None;
        let target = loop {
            if let Some(page) = self.pages().await?.into_iter().next() {
                break page;
            }
            let now = Instant::now();
            if now > *deadline.get_or_insert(now + Duration::from_secs(10)) {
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
            && tokio::time::timeout(CLOSE_TIMEOUT, self.child.wait())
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
            // On the heap: every pending call would otherwise carry it.
            let mut chunk = vec![0u8; 64 * 1024];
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

    /// A Chrome that answers each command with `answer(method)`.
    fn played_chrome(mut answer: impl FnMut(&str) -> Value + Send + 'static) -> Chrome {
        let (page_rx, tx) = std::io::pipe().unwrap();
        let (rx, mut page_tx) = std::io::pipe().unwrap();
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader, Write};
            for message in BufReader::new(page_rx).split(0).map_while(Result::ok) {
                let message: Value = serde_json::from_slice(&message).unwrap();
                let result = answer(message["method"].as_str().unwrap());
                let reply = json!({ "id": message["id"], "result": result });
                if page_tx.write_all(format!("{reply}\0").as_bytes()).is_err() {
                    return;
                }
            }
        });
        Chrome {
            child: Command::new("sleep")
                .arg("60")
                .kill_on_drop(true)
                .spawn()
                .unwrap(),
            tx: pipe::Sender::from_owned_fd(OwnedFd::from(tx)).unwrap(),
            rx: pipe::Receiver::from_owned_fd(OwnedFd::from(rx)).unwrap(),
            buf: Vec::new(),
            next_id: 1,
            page: None,
        }
    }

    /// A window that stays open, with this grok.com session in it.
    fn window(sso: Option<&'static str>) -> Chrome {
        played_chrome(move |method| match method {
            "Target.getTargets" => {
                json!({ "targetInfos": [{ "type": "page", "targetId": "t" }] })
            }
            _ => {
                let sso = sso.map(|v| json!({ "name": "sso", "value": v, "domain": ".grok.com" }));
                json!({ "cookies": sso.into_iter().collect::<Vec<_>>() })
            }
        })
    }

    const LONG: Duration = Duration::from_secs(20);

    #[tokio::test]
    async fn a_closed_window_ends_the_sign_in_while_chrome_runs_on() {
        let mut looks = 0;
        let mut chrome = played_chrome(move |method| {
            if method != "Target.getTargets" {
                return json!({ "cookies": [] });
            }
            // Not open yet, open, closed.
            looks += 1;
            let page = json!({ "type": "page", "targetId": "t" });
            json!({ "targetInfos": if looks == 2 { vec![page] } else { vec![] } })
        });
        let error = wait_for_session(&mut chrome, LONG, async |_: &Session| Ok(()))
            .await
            .unwrap_err();
        assert!(error.to_string().contains(WINDOW_CLOSED), "{error}");
    }

    #[tokio::test]
    async fn a_sign_in_survives_grok_being_out_of_reach() {
        use std::sync::atomic::{AtomicU32, Ordering};
        let offline = || GrokError::Connect("offline".into());
        // A passing drop: tried again.
        let tries = AtomicU32::new(0);
        let (session, works) = wait_for_session(
            &mut window(Some("abc")),
            LONG,
            async |_: &Session| match tries.fetch_add(1, Ordering::SeqCst) {
                0 | 1 => Err(offline()),
                _ => Ok(()),
            },
        )
        .await
        .unwrap();
        assert!(works.is_ok());
        assert_eq!(session, Session::new("abc").unwrap());
        assert_eq!(tries.load(Ordering::SeqCst), 3);
        // A lasting one: the session comes back with the reason, to be kept.
        let (session, works) =
            wait_for_session(&mut window(Some("abc")), LONG, async |_: &Session| {
                Err(offline())
            })
            .await
            .unwrap();
        assert_eq!(session, Session::new("abc").unwrap());
        assert!(matches!(works, Err(GrokError::Connect(_))));
    }

    #[tokio::test]
    async fn closing_the_window_keeps_a_finished_sign_in() {
        // Signed in and closed before the next look, with grok.com in reach
        // and not.
        for reachable in [true, false] {
            let mut looks = 0;
            let mut chrome = played_chrome(move |method| {
                if method == "Target.getTargets" {
                    looks += 1;
                    let page = json!({ "type": "page", "targetId": "t" });
                    return json!({ "targetInfos": if looks == 1 { vec![page] } else { vec![] } });
                }
                let sso = json!({ "name": "sso", "value": "abc", "domain": ".grok.com" });
                json!({ "cookies": if looks == 1 { vec![] } else { vec![sso] } })
            });
            let (session, works) = wait_for_session(&mut chrome, LONG, async |_: &Session| {
                if reachable {
                    Ok(())
                } else {
                    Err(GrokError::Connect("offline".into()))
                }
            })
            .await
            .unwrap();
            assert_eq!(session, Session::new("abc").unwrap());
            assert_eq!(works.is_ok(), reachable);
        }
        // Chrome quit while the session was being tried again.
        let mut asked = 0;
        let mut chrome = played_chrome(move |method| {
            asked += 1;
            assert!(asked <= 2, "gone");
            if method == "Target.getTargets" {
                return json!({ "targetInfos": [{ "type": "page", "targetId": "t" }] });
            }
            json!({ "cookies": [{ "name": "sso", "value": "abc", "domain": ".grok.com" }] })
        });
        let (_, works) = wait_for_session(&mut chrome, LONG, async |_: &Session| {
            Err(GrokError::Connect("offline".into()))
        })
        .await
        .unwrap();
        assert!(works.unwrap_err().to_string().contains("offline"));
    }

    #[tokio::test]
    async fn a_sign_in_that_times_out_says_whether_grok_refused_it() {
        let short = Duration::from_millis(100);
        for (sso, says) in [
            (None, "not finished in time"),
            (Some("abc"), "didn't accept the sign-in"),
        ] {
            let error = wait_for_session(&mut window(sso), short, async |_: &Session| {
                Err(GrokError::NeedsLogin("no".into()))
            })
            .await
            .unwrap_err();
            assert!(error.is_auth());
            assert!(error.to_string().contains(says), "{error}");
        }
    }
}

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
//! muse.ai web sessions last about seven days. When one has ended, the page
//! either signs back in through the owner's Meta account by itself (its
//! auth.meta.com cookies), or offers the remembered account ("Remember this
//! device") as a one-tap "Log in" card, which the headless capture presses
//! once. Either way the bridge renews its session without the owner. A
//! sign-in that needs a code still needs `inline setup muse`, and after one
//! one-tap fell back to a code the capture stops pressing it (Muse emails a
//! code each time).
//!
//! Only one Chrome runs on the profile at a time, across processes: a capture
//! or sign-in holds an exclusive lock next to the profile, so `inline setup
//! muse` and a running bridge wait for each other instead of stopping each
//! other's Chrome.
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

mod terminal;
pub use terminal::{SignInAsk, SignInField, sign_in_in_terminal};

use crate::connector::CredentialSource;
use crate::error::{MuseError, MuseResult};
use crate::link::{Credentials, is_muse_gateway};

const MUSE_URL: &str = "https://muse.ai/";
/// What a Muse error page most likely means, and the way around it.
const UNAVAILABLE_HINT: &str = "muse.ai did not load (Muse may not be available in this region; \
     `inline setup muse --socks5 HOST:PORT` routes it through a proxy)";
/// The bridge service only writes `inline::bridge*` targets to its log.
const LOG: &str = "inline::bridge::muse";
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(60);
/// How long one Chrome DevTools call may take.
const DEVTOOLS_CALL_TIMEOUT: Duration = Duration::from_secs(20);
/// How long muse.ai may take to accept a TCP connection before it counts as
/// unreachable.
const REACH_TIMEOUT: Duration = Duration::from_secs(10);
const OFFLINE: &str = "muse.ai is unreachable; the network may be down";
/// How long to wait for the page to open its Muse link after pressing the
/// remembered account's one-tap "Log in".
const ONE_TAP_TIMEOUT: Duration = Duration::from_secs(45);
/// A page that has shown the sign-in screen this long is treated as signed
/// out (the remembered-account card can take a moment to appear, and a page
/// that finds the owner's Meta account signs in through Meta on its own).
const SIGNED_OUT_SETTLE: Duration = Duration::from_secs(15);
/// How long a capture or sign-in waits for another process using the profile.
const PROFILE_LOCK_WAIT: Duration = Duration::from_secs(120);
const LOGIN_MARKERS: [&str; 4] = ["Log in", "Enter your code", "Sign up", "Continue with"];
const CODE_MARKERS: [&str; 4] = [
    "Enter your code",
    "Enter the code",
    "confirmation code",
    "Password",
];
/// Reads what the page shows. Returns flags only, never page content.
const PAGE_STATE_JS: &str = r#"(() => {
  const text = document.body ? document.body.innerText.slice(0, 3000) : '';
  const html = document.documentElement ? document.documentElement.innerHTML : '';
  const labels = [...document.querySelectorAll('button')].map(b => (b.innerText || '').trim());
  return {
    text,
    oneTapAvailable: /oneTapAvailable\\*"?\s*:\s*true/.test(html),
    logInButton: labels.includes('Log in'),
    otherAccountButton: labels.includes('Use another account'),
  };
})()"#;
/// Presses the remembered account's "Log in" (the account chooser has
/// exactly one such button next to "Use another account").
const ONE_TAP_JS: &str = r#"(() => {
  const buttons = [...document.querySelectorAll('button')];
  const other = buttons.some(b => (b.innerText || '').trim() === 'Use another account');
  const logIn = buttons.filter(b => (b.innerText || '').trim() === 'Log in');
  if (!other || logIn.length !== 1) return false;
  logIn[0].click();
  return true;
})()"#;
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
    /// The most likely Chrome for this OS, when one is installed.
    pub fn find_chrome() -> Option<PathBuf> {
        Self::chrome_candidates().into_iter().next()
    }

    /// Every installed Chromium-family browser the bridge can drive, Google
    /// Chrome and Chromium first. Each runs on the bridge's own profile, so
    /// the person's everyday profile is never touched.
    pub fn chrome_candidates() -> Vec<PathBuf> {
        let mut found: Vec<PathBuf> = Vec::new();
        let mut add = |path: PathBuf| {
            if path.is_file() && !found.contains(&path) {
                found.push(path);
            }
        };
        if cfg!(target_os = "macos") {
            let mut roots = vec![PathBuf::from("/Applications")];
            if let Some(home) = std::env::var_os("HOME") {
                roots.push(PathBuf::from(home).join("Applications"));
            }
            for app in [
                "Google Chrome",
                "Chromium",
                "Google Chrome Beta",
                "Google Chrome Dev",
                "Google Chrome Canary",
                "Brave Browser",
                "Microsoft Edge",
            ] {
                for root in &roots {
                    add(root.join(format!("{app}.app/Contents/MacOS/{app}")));
                }
            }
        } else {
            for path in [
                "/usr/bin/google-chrome",
                "/usr/bin/google-chrome-stable",
                "/opt/google/chrome/chrome",
                "/usr/bin/chromium",
                "/usr/bin/chromium-browser",
            ] {
                add(PathBuf::from(path));
            }
            // Anything else on PATH (NixOS, /usr/local, Brave, Edge).
            let names = [
                "google-chrome",
                "google-chrome-stable",
                "chromium",
                "chromium-browser",
                "brave-browser",
                "microsoft-edge",
                "microsoft-edge-stable",
            ];
            if let Some(path) = std::env::var_os("PATH") {
                for name in names {
                    for dir in std::env::split_paths(&path) {
                        add(dir.join(name));
                    }
                }
            }
        }
        found
    }
}

/// Whether this process runs as root (Linux: /proc/self belongs to the
/// effective user).
pub fn running_as_root() -> bool {
    std::fs::metadata("/proc/self").is_ok_and(|m| {
        use std::os::unix::fs::MetadataExt;
        m.uid() == 0
    })
}

/// Whether this runs in a Docker or Podman container, where the default
/// seccomp profile keeps Chrome's sandbox from starting.
fn in_container() -> bool {
    Path::new("/.dockerenv").exists() || Path::new("/run/.containerenv").exists()
}

/// Where Chrome's own output from its latest start goes, beside the profile.
pub fn chrome_log(profile: &Path) -> PathBuf {
    profile.with_file_name("chrome.log")
}

/// A copy of Chrome's output from the last start that stopped answering
/// DevTools, next to `chrome.log`. The next start truncates `chrome.log`, and
/// the relay retries within seconds, so without the copy it would be lost.
const CHROME_STUCK_LOG: &str = "chrome-stuck.log";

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

    async fn fresh(&self, asked: Instant) -> MuseResult<Credentials> {
        let _busy = self.busy.lock().await;
        // Another caller captured while this one waited: that's fresh enough.
        if let Some((creds, at)) = self.cache.lock().await.as_ref()
            && *at >= asked
        {
            return Ok(creds.clone());
        }
        // Offline, the page can't load: say so instead of spending a headless
        // Chrome and a minute on it.
        if !muse_reachable(&self.config).await {
            return Err(MuseError::Connect(OFFLINE.into()));
        }
        let _profile = ProfileLock::acquire(&self.config.profile_dir, PROFILE_LOCK_WAIT).await?;
        let marker = one_tap_marker(&self.config.profile_dir);
        let one_tap = !marker.exists();
        let mut chrome = Chrome::launch(&self.config, true, "about:blank").await?;
        let mut outcome = Capture::default();
        let result = async {
            chrome.attach_page().await?;
            capture(&mut chrome, CAPTURE_TIMEOUT, one_tap, &mut outcome).await
        }
        .await;
        chrome.close().await;
        if outcome.asked_for_code {
            // A one-tap that falls back to a code makes Muse email the owner
            // one; never repeat it until a sign-in succeeds. Other failures
            // (network, a slow page) leave one-tap for the next try.
            log::warn!(target: LOG,
                "muse: one-tap sign-in was not accepted; not retrying it until `inline setup muse`"
            );
            let _ = tokio::fs::write(&marker, b"").await;
        } else if result.is_ok() && !one_tap {
            let _ = tokio::fs::remove_file(&marker).await;
        }
        // A page still loading at the deadline is usually the network
        // dropping mid-capture, not Muse.
        if matches!(result, Err(MuseError::Timeout(_))) && !muse_reachable(&self.config).await {
            return Err(MuseError::Connect(OFFLINE.into()));
        }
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
            let creds = self.fresh(Instant::now()).await?;
            *self.cache.lock().await = Some((creds.clone(), Instant::now()));
            Ok(creds)
        })
    }
}

/// Whether muse.ai accepts a connection at all, through the proxy when one is
/// set.
async fn muse_reachable(config: &BrowserConfig) -> bool {
    let host = MUSE_URL
        .trim_start_matches("https://")
        .trim_end_matches('/');
    let connect = async {
        match &config.socks5 {
            Some(proxy) => crate::link::socks5_connect(proxy, host, 443).await.is_ok(),
            None => tokio::net::TcpStream::connect((host, 443)).await.is_ok(),
        }
    };
    tokio::time::timeout(REACH_TIMEOUT, connect)
        .await
        .unwrap_or(false)
}

/// Opens a visible Chrome window on the bridge profile at muse.ai and waits
/// until the owner has signed in (the page opens its Muse connection).
///
/// Fails when the window is closed (on macOS Chrome keeps running without
/// windows, so this watches for the page rather than the process) or when
/// `timeout` passes.
pub async fn login(config: &BrowserConfig, timeout: Duration) -> MuseResult<()> {
    let _profile = ProfileLock::acquire(&config.profile_dir, PROFILE_LOCK_WAIT).await?;
    let mut chrome = Chrome::launch(config, false, MUSE_URL).await?;
    let deadline = Instant::now() + timeout;
    let result = async {
        chrome.attach_page().await?;
        let _ = chrome.call("Page.bringToFront", json!({})).await;
        loop {
            if Instant::now() > deadline {
                return Err(MuseError::NeedsLogin(
                    "sign-in was not finished in time".into(),
                ));
            }
            if chrome.exited() || !chrome.follow_page().await? {
                return Err(MuseError::NeedsLogin(
                    "the sign-in window was closed".into(),
                ));
            }
            match watch_for_socket(&mut chrome, Duration::from_secs(5)).await {
                Ok(Some(_)) => return Ok(()),
                Ok(None) => {}
                Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
            }
        }
    }
    .await;
    chrome.close().await;
    if result.is_ok() {
        // A fresh sign-in comes with a fresh remembered-device token.
        let _ = tokio::fs::remove_file(one_tap_marker(&config.profile_dir)).await;
    }
    result
}

/// The cookies in an export: a JSON list (cookie-export extensions, DevTools
/// protocol) or an object holding one under `cookies` (Playwright's storage
/// state).
fn cookie_list(text: &str) -> Option<Vec<Value>> {
    match serde_json::from_str::<Value>(text).ok()? {
        Value::Array(cookies) => Some(cookies),
        Value::Object(mut object) => match object.remove("cookies")? {
            Value::Array(cookies) => Some(cookies),
            _ => None,
        },
        _ => None,
    }
}

/// Loads cookies exported as CDP `Network.Cookie` JSON into the bridge
/// profile (used to move an existing sign-in to another machine). Keeps
/// muse.ai and meta.com cookies: the Meta account cookies let muse.ai sign
/// back in through Meta when its own session ends.
pub async fn import_cookies(config: &BrowserConfig, cookies_json: &Path) -> MuseResult<usize> {
    let text = tokio::fs::read_to_string(cookies_json)
        .await
        .map_err(|_| MuseError::NeedsLogin("the cookie file can't be read".into()))?;
    let raw = cookie_list(&text).ok_or_else(|| {
        MuseError::NeedsLogin(
            "the cookie file isn't a JSON list of cookies (or an object with a \"cookies\" list)"
                .into(),
        )
    })?;
    let cookies: Vec<Value> = raw
        .into_iter()
        .filter(|c| {
            c.get("domain")
                .and_then(Value::as_str)
                .is_some_and(is_session_domain)
                // Chrome refuses the whole batch over one cookie without these.
                && c.get("name").is_some_and(Value::is_string)
                && c.get("value").is_some_and(Value::is_string)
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
            // Cookie-export extensions write `expirationDate` and their own
            // sameSite words; DevTools wants `expires` and Strict/Lax/None.
            if let Some(expires) = c
                .get("expires")
                .or_else(|| c.get("expirationDate"))
                .and_then(Value::as_f64)
                .filter(|e| *e > 0.0)
            {
                p.insert("expires".into(), json!(expires));
            }
            match c
                .get("sameSite")
                .and_then(Value::as_str)
                .map(str::to_ascii_lowercase)
                .as_deref()
            {
                Some("strict") => p.insert("sameSite".into(), json!("Strict")),
                Some("lax") => p.insert("sameSite".into(), json!("Lax")),
                Some("none" | "no_restriction") => p.insert("sameSite".into(), json!("None")),
                _ => p.remove("sameSite"),
            };
            Value::Object(p)
        })
        .collect();
    if cookies.is_empty() {
        return Err(MuseError::NeedsLogin(
            "the cookie file has no muse.ai or meta.com cookies; export them while signed in \
             to muse.ai"
                .into(),
        ));
    }
    let _profile = ProfileLock::acquire(&config.profile_dir, PROFILE_LOCK_WAIT).await?;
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
    if result.is_ok() {
        let _ = tokio::fs::remove_file(one_tap_marker(&config.profile_dir)).await;
    }
    result
}

/// What the muse.ai page shows while no Muse link is open yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PageState {
    /// Still loading, or signed in and about to connect.
    Loading,
    /// Signed out, with the remembered account offered as a one-tap card.
    OneTap,
    /// Signed out; the sign-in screen asks for a code or password, or offers
    /// no remembered account.
    SignedOut,
    /// Muse's error page (for example from a region it does not serve).
    Unavailable,
}

impl PageState {
    fn from_value(value: &Value) -> Self {
        let text = value.get("text").and_then(Value::as_str).unwrap_or("");
        let flag = |key: &str| value.get(key).and_then(Value::as_bool).unwrap_or(false);
        if flag("oneTapAvailable") && flag("logInButton") && flag("otherAccountButton") {
            PageState::OneTap
        } else if LOGIN_MARKERS.iter().any(|m| text.contains(m)) {
            PageState::SignedOut
        } else if text.contains("Something went wrong") {
            PageState::Unavailable
        } else {
            PageState::Loading
        }
    }

    fn asks_for_code(value: &Value) -> bool {
        let text = value.get("text").and_then(Value::as_str).unwrap_or("");
        CODE_MARKERS.iter().any(|m| text.contains(m))
    }
}

/// What a capture did besides its result.
#[derive(Default)]
struct Capture {
    /// One-tap "Log in" was pressed.
    tapped: bool,
    /// After the tap, Muse asked for a code.
    asked_for_code: bool,
}

/// Set after a one-tap sign-in fell back to a code: the bridge stops pressing
/// one-tap until a sign-in succeeds, so Muse does not email a code on every
/// retry.
fn one_tap_marker(profile: &Path) -> PathBuf {
    let mut name = profile
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "chrome-profile".into());
    name.push(".one-tap-needs-code");
    profile.with_file_name(name)
}

fn is_session_domain(domain: &str) -> bool {
    let domain = domain.trim_start_matches('.');
    ["muse.ai", "meta.com"]
        .iter()
        .any(|d| domain == *d || domain.ends_with(&format!(".{d}")))
}

/// Loads muse.ai and reads credentials from the page's Noise socket. When
/// `one_tap` is set, a page that shows the remembered-account card gets its
/// one-tap "Log in" pressed once, which starts a new muse.ai session without
/// a code.
async fn capture(
    chrome: &mut Chrome,
    timeout: Duration,
    one_tap: bool,
    outcome: &mut Capture,
) -> MuseResult<Credentials> {
    chrome.call("Network.enable", json!({})).await?;
    chrome
        .send("Page.navigate", json!({ "url": MUSE_URL }), true)
        .await?;
    let mut deadline = Instant::now() + timeout;
    let mut next_check = Instant::now() + Duration::from_secs(3);
    let mut signed_out_since: Option<Instant> = None;
    let mut tapped = false;
    let mut last = Value::Null;
    let mut logged: Option<PageState> = None;
    while Instant::now() < deadline {
        if let Some(creds) = next_socket(chrome, Duration::from_secs(1)).await? {
            if tapped {
                log::info!(target: LOG,"muse: signed back in with the remembered Muse account");
            }
            return Ok(creds);
        }
        if Instant::now() < next_check {
            continue;
        }
        next_check = Instant::now() + Duration::from_secs(2);
        let Some(value) = page_value(chrome, PAGE_STATE_JS).await else {
            continue;
        };
        let state = PageState::from_value(&value);
        last = value;
        if logged != Some(state) {
            log::debug!(target: LOG,"muse: muse.ai page shows {state:?} (one-tap allowed: {one_tap})");
            logged = Some(state);
        }
        match state {
            PageState::OneTap if one_tap && !tapped => {
                let pressed = page_value(chrome, ONE_TAP_JS).await;
                if pressed.as_ref().and_then(Value::as_bool) != Some(true) {
                    log::debug!(target: LOG,"muse: one-tap button not pressed ({pressed:?})");
                }
                if pressed.and_then(|v| v.as_bool()) == Some(true) {
                    log::info!(target: LOG,
                        "muse: the muse.ai session has ended; signing back in with the remembered account"
                    );
                    tapped = true;
                    outcome.tapped = true;
                    signed_out_since = None;
                    deadline = Instant::now() + ONE_TAP_TIMEOUT;
                    next_check = Instant::now() + Duration::from_secs(5);
                }
            }
            PageState::OneTap | PageState::SignedOut => {
                if tapped && PageState::asks_for_code(&last) {
                    outcome.asked_for_code = true;
                    break;
                }
                // After a tap, the sign-in gets its full time.
                if tapped {
                    continue;
                }
                let since = *signed_out_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= SIGNED_OUT_SETTLE {
                    break;
                }
            }
            PageState::Unavailable | PageState::Loading => signed_out_since = None,
        }
    }
    if last.is_null() {
        last = page_value(chrome, PAGE_STATE_JS)
            .await
            .unwrap_or(Value::Null);
    }
    match PageState::from_value(&last) {
        PageState::OneTap | PageState::SignedOut if tapped => Err(MuseError::NeedsLogin(
            "the Muse session has ended and signing back in needs a code".into(),
        )),
        PageState::OneTap | PageState::SignedOut => Err(MuseError::NeedsLogin(
            "the Muse session is signed out".into(),
        )),
        PageState::Unavailable => Err(MuseError::Unavailable(UNAVAILABLE_HINT.into())),
        PageState::Loading => Err(MuseError::Timeout("muse.ai credentials")),
    }
}

/// Evaluates `expression` on the page; `None` while the page is navigating.
async fn page_value(chrome: &mut Chrome, expression: &str) -> Option<Value> {
    chrome
        .call(
            "Runtime.evaluate",
            json!({ "expression": expression, "returnByValue": true }),
        )
        .await
        .ok()
        .and_then(|r| r.pointer("/result/value").cloned())
}

/// Credentials from the next Muse socket the page opens within `wait`.
async fn next_socket(chrome: &mut Chrome, wait: Duration) -> MuseResult<Option<Credentials>> {
    let deadline = Instant::now() + wait;
    while Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let Some(event) = chrome.event(remaining).await? else {
            return Ok(None);
        };
        if let Some(creds) = socket_credentials(&event) {
            return Ok(Some(creds));
        }
    }
    Ok(None)
}

fn socket_credentials(event: &Value) -> Option<Credentials> {
    if event.get("method").and_then(Value::as_str) != Some("Network.webSocketCreated") {
        return None;
    }
    credentials_from_socket_url(event.pointer("/params/url").and_then(Value::as_str)?)
}

async fn watch_for_socket(
    chrome: &mut Chrome,
    timeout: Duration,
) -> MuseResult<Option<Credentials>> {
    chrome.call("Network.enable", json!({})).await?;
    next_socket(chrome, timeout).await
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
    log: PathBuf,
    launched: Instant,
    call_timeout: Duration,
    tx: pipe::Sender,
    rx: pipe::Receiver,
    buf: Vec<u8>,
    next_id: u64,
    backlog: VecDeque<Value>,
    session: Option<String>,
    target: Option<String>,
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
        if cfg!(target_os = "linux") {
            // Containers give Chrome a 64 MB /dev/shm, too small for a page.
            cmd.arg("--disable-dev-shm-usage");
            // Chrome refuses to start as root with its sandbox on (root is
            // how many servers run), and a container's default seccomp
            // profile keeps the sandbox from starting for anyone.
            if running_as_root() || in_container() {
                cmd.arg("--no-sandbox");
            }
        }
        if let Some(proxy) = &config.socks5 {
            cmd.arg(format!("--proxy-server=socks5://{proxy}"));
        }
        // Chrome's own output from this start, for when it fails to.
        let log = chrome_log(profile);
        let stderr = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .mode(0o600)
                .open(&log)
                .map(Stdio::from)
                .unwrap_or_else(|_| Stdio::null())
        };
        cmd.arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(stderr)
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
            log,
            launched: Instant::now(),
            call_timeout: DEVTOOLS_CALL_TIMEOUT,
            tx,
            rx,
            buf: Vec::new(),
            next_id: 1,
            backlog: VecDeque::new(),
            session: None,
            target: None,
        })
    }

    fn exited(&mut self) -> bool {
        self.child.try_wait().ok().flatten().is_some()
    }

    /// The pipe to Chrome closed: say whether Chrome stopped, and where its
    /// output is.
    fn closed(&mut self) -> MuseError {
        let log = self.log.display();
        match self.child.try_wait().ok().flatten() {
            Some(status) => {
                MuseError::Connect(format!("Chrome stopped ({status}); its output is in {log}"))
            }
            None => MuseError::Connect(format!(
                "Chrome DevTools closed; Chrome's output is in {log}"
            )),
        }
    }

    /// Ids of the open pages (tabs).
    async fn pages(&mut self) -> MuseResult<Vec<String>> {
        let targets = self.call_browser("Target.getTargets", json!({})).await?;
        Ok(targets
            .get("targetInfos")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter(|t| t.get("type").and_then(Value::as_str) == Some("page"))
                    .filter_map(|t| t.get("targetId").and_then(Value::as_str))
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default())
    }

    /// Keeps the session on an open page: re-attaches when the owner closed
    /// the tab it was on but another is open. False when no page is left.
    async fn follow_page(&mut self) -> MuseResult<bool> {
        let pages = self.pages().await?;
        if pages.is_empty() {
            return Ok(false);
        }
        if self.target.as_ref().is_some_and(|t| pages.contains(t)) {
            return Ok(true);
        }
        self.backlog.clear();
        self.attach_page().await?;
        self.call("Network.enable", json!({})).await?;
        Ok(true)
    }

    /// Attaches to the window's page (the one Chrome opened at launch).
    async fn attach_page(&mut self) -> MuseResult<()> {
        let deadline = Instant::now() + Duration::from_secs(20);
        let target = loop {
            if let Some(page) = self.pages().await?.into_iter().next() {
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
        self.target = Some(target);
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
        if self.tx.write_all(&bytes).await.is_err() {
            return Err(self.closed());
        }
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
        let deadline = Instant::now() + self.call_timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                self.note_stuck(method);
                return Err(MuseError::Timeout("Chrome DevTools"));
            }
            let Some(msg) = self.read(remaining).await? else {
                self.note_stuck(method);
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

    /// Logs which call Chrome didn't answer, how long after it started and
    /// whether it is still running, and keeps its output from this start.
    fn note_stuck(&mut self, method: &str) {
        let state = if self.exited() {
            "exited"
        } else {
            "still running"
        };
        let saved = self.log.with_file_name(CHROME_STUCK_LOG);
        let output = match std::fs::copy(&self.log, &saved) {
            Ok(_) => format!("its output is saved in {}", saved.display()),
            Err(_) => format!("its output is in {}", self.log.display()),
        };
        log::warn!(target: LOG,
            "muse: Chrome didn't answer {method} within {}s, {:.1}s after it started ({state}); {output}",
            self.call_timeout.as_secs(),
            self.launched.elapsed().as_secs_f32(),
        );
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
                    // Give an exiting Chrome a moment so its status shows.
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    return Err(self.closed());
                }
                Ok(Ok(n)) => self.buf.extend_from_slice(&chunk[..n]),
            }
        }
    }
}

/// Exclusive use of a Chrome profile across processes (`flock` on a file
/// beside the profile; released when dropped or when the process exits).
struct ProfileLock {
    _file: std::fs::File,
}

impl ProfileLock {
    fn lock_path(profile: &Path) -> PathBuf {
        let mut name = profile
            .file_name()
            .map(|n| n.to_os_string())
            .unwrap_or_else(|| "chrome-profile".into());
        name.push(".lock");
        profile.with_file_name(name)
    }

    fn try_acquire(profile: &Path) -> std::io::Result<Option<ProfileLock>> {
        let path = Self::lock_path(profile);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)?;
        // SAFETY: flock on a descriptor this function owns.
        #[allow(unsafe_code)]
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc == 0 {
            return Ok(Some(ProfileLock { _file: file }));
        }
        let error = std::io::Error::last_os_error();
        if error.kind() == std::io::ErrorKind::WouldBlock {
            Ok(None)
        } else {
            Err(error)
        }
    }

    /// Waits up to `wait` for the profile to be free.
    async fn acquire(profile: &Path, wait: Duration) -> MuseResult<ProfileLock> {
        let deadline = Instant::now() + wait;
        let mut logged = false;
        loop {
            match Self::try_acquire(profile) {
                Ok(Some(lock)) => return Ok(lock),
                Ok(None) if Instant::now() < deadline => {
                    if !logged {
                        log::info!(target: LOG,"muse: waiting for another Muse sign-in or capture to finish");
                        logged = true;
                    }
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                Ok(None) => {
                    return Err(MuseError::Connect(
                        "the Muse browser profile is in use by another inline process (a sign-in may be open)".into(),
                    ));
                }
                Err(e) => return Err(MuseError::Connect(format!("profile lock: {e}"))),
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
        log::info!(target: LOG,"muse: stopping a leftover Chrome on the bridge profile");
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
    fn reads_cookie_lists_and_storage_state() {
        let list = r#"[{"name":"a","value":"1","domain":".muse.ai"}]"#;
        assert_eq!(cookie_list(list).map(|c| c.len()), Some(1));
        let state = r#"{"cookies":[{"name":"a"},{"name":"b"}],"origins":[]}"#;
        assert_eq!(cookie_list(state).map(|c| c.len()), Some(2));
        assert!(cookie_list(r#"{"name":"a"}"#).is_none());
        assert!(cookie_list("name=a; b=c").is_none());
    }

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
    #[test]
    fn imports_only_muse_and_meta_cookies() {
        for domain in [
            "muse.ai",
            ".muse.ai",
            "auth.muse.ai",
            ".auth.meta.com",
            "meta.com",
        ] {
            assert!(is_session_domain(domain), "{domain}");
        }
        for domain in [
            "evilmuse.ai",
            ".facebook.com",
            "muse.ai.evil.test",
            "notmeta.com",
        ] {
            assert!(!is_session_domain(domain), "{domain}");
        }
    }

    #[tokio::test]
    async fn a_cookie_file_without_muse_cookies_is_refused() {
        let file =
            std::env::temp_dir().join(format!("inline-muse-cookies-{}.json", std::process::id()));
        std::fs::write(
            &file,
            r#"[{"name":"a","value":"1","domain":".example.com"},
                {"name":"b","domain":".muse.ai"}]"#,
        )
        .unwrap();
        let config = BrowserConfig {
            chrome: "/nonexistent/chrome".into(),
            profile_dir: std::env::temp_dir().join("inline-muse-cookies-profile"),
            socks5: None,
            reuse_for: Duration::from_secs(1),
        };
        let error = import_cookies(&config, &file).await.unwrap_err();
        std::fs::remove_file(&file).unwrap();
        assert!(
            error.to_string().contains("no muse.ai or meta.com cookies"),
            "{error}"
        );
    }

    #[test]
    fn classifies_sign_in_pages() {
        let page = |text: &str, one_tap: bool, log_in: bool, other: bool| {
            json!({
                "text": text,
                "oneTapAvailable": one_tap,
                "logInButton": log_in,
                "otherAccountButton": other,
            })
        };
        // The remembered-account chooser muse.ai shows once a session ends.
        let chooser = page(
            "Log into Muse\nM\nMuse\nm***@example.com\nLog in\nUse another account",
            true,
            true,
            true,
        );
        assert_eq!(PageState::from_value(&chooser), PageState::OneTap);
        // Same chooser when Muse says one-tap is not available: needs a code.
        let no_one_tap = page(
            "Log into Muse\nLog in\nUse another account",
            false,
            true,
            true,
        );
        assert_eq!(PageState::from_value(&no_one_tap), PageState::SignedOut);
        let code = page("Enter your code", false, false, false);
        assert_eq!(PageState::from_value(&code), PageState::SignedOut);
        assert!(PageState::asks_for_code(&code));
        assert!(!PageState::asks_for_code(&chooser));
        assert_eq!(
            PageState::from_value(&page("Something went wrong", false, false, false)),
            PageState::Unavailable
        );
        assert_eq!(
            PageState::from_value(&page("Chats\nMuse", false, false, false)),
            PageState::Loading
        );
        assert_eq!(PageState::from_value(&Value::Null), PageState::Loading);
    }

    #[tokio::test]
    async fn a_chrome_that_stops_answering_keeps_its_output() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("inline-muse-stuck-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // Starts, writes to its output, then never reads DevTools.
        let fake = dir.join("fake-chrome");
        std::fs::write(
            &fake,
            "#!/bin/sh\necho 'fake chrome started' >&2\nexec sleep 30\n",
        )
        .unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let profile = dir.join("chrome-profile");
        let config = BrowserConfig {
            chrome: fake,
            profile_dir: profile.clone(),
            socks5: None,
            reuse_for: Duration::ZERO,
        };
        let mut chrome = Chrome::launch(&config, true, "about:blank").await.unwrap();
        chrome.call_timeout = Duration::from_millis(500);
        let error = chrome
            .call_browser("Target.getTargets", json!({}))
            .await
            .err()
            .unwrap();
        // The error is the same as before; only the log and the copy are new.
        assert!(matches!(error, MuseError::Timeout("Chrome DevTools")));
        let kept = std::fs::read_to_string(dir.join(CHROME_STUCK_LOG)).unwrap();
        assert!(kept.contains("fake chrome started"));
        let _ = chrome.child.kill().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn profile_lock_is_exclusive_until_dropped() {
        let dir = std::env::temp_dir().join(format!("inline-muse-lock-{}", std::process::id()));
        let profile = dir.join("chrome-profile");
        assert_eq!(
            ProfileLock::lock_path(&profile),
            dir.join("chrome-profile.lock")
        );
        assert_eq!(
            one_tap_marker(&profile),
            dir.join("chrome-profile.one-tap-needs-code")
        );
        let held = ProfileLock::acquire(&profile, Duration::from_millis(10))
            .await
            .unwrap();
        // flock is per open file, so a second open in this process conflicts
        // the same way another process would.
        assert!(ProfileLock::try_acquire(&profile).unwrap().is_none());
        let err = ProfileLock::acquire(&profile, Duration::from_millis(300))
            .await
            .err()
            .unwrap();
        assert!(matches!(err, MuseError::Connect(_)));
        drop(held);
        assert!(ProfileLock::try_acquire(&profile).unwrap().is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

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
//! (`card.rs`). Either way the bridge renews its session without the owner. A
//! sign-in that needs a code still needs `inline setup muse`, and Muse emails
//! a code each time it asks for one, so presses are limited
//! (`press_limit.rs`).
//!
//! muse.ai can change its page any day. What went wrong is reported as fixed
//! words and counts, never page text ([`SignInTrouble`]), and a daily
//! [`BrowserCredentials::rehearse`] finds a changed page before a session
//! ends on it.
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

mod card;
mod press_limit;
mod terminal;
use card::{PAGE_STATE_JS, PageState, Press, press_card};
use press_limit::PressLimit;
pub use terminal::{SignInAsk, SignInField, sign_in_in_terminal};

use crate::connector::CredentialSource;
use crate::error::{MuseError, MuseResult};
use crate::link::{Credentials, is_muse_gateway};
use inline_relay::{SignInTrouble, chrome};

const MUSE_URL: &str = "https://muse.ai/";
/// What a Muse error page most likely means, and the way around it.
const UNAVAILABLE_HINT: &str = "muse.ai did not load (Muse may not be available in this region; \
     `inline setup muse --socks5 HOST:PORT` routes it through a proxy)";
/// The bridge service only writes `inline::bridge*` targets to its log.
const LOG: &str = "inline::bridge::muse";
/// See [`SignInTrouble`].
const SIGN_IN_LOG: &str = "inline::bridge::muse::sign_in";
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(60);
/// How long Chrome may take to answer for the first time (a busy machine can
/// take most of a minute to start it).
const START_TIMEOUT: Duration = Duration::from_secs(60);
/// How long one Chrome DevTools call may take after that.
const DEVTOOLS_CALL_TIMEOUT: Duration = Duration::from_secs(20);
/// How long Chrome may take to exit. It writes a new sign-in to disk then, so
/// killing it early can lose one.
const CLOSE_TIMEOUT: Duration = Duration::from_secs(30);
/// How long muse.ai may take to accept a TCP connection before it counts as
/// unreachable.
const REACH_TIMEOUT: Duration = Duration::from_secs(10);
const OFFLINE: &str = "muse.ai is unreachable; the network may be down";
/// How long to wait for the page to open its Muse link after pressing the
/// remembered account's one-tap "Log in".
const ONE_TAP_TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 8 } else { 45 });
/// A card that is still offered this long after the press didn't take it (the
/// page draws its buttons before they work).
const PRESS_AGAIN: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });
const MAX_PRESSES: u32 = 2;
/// A page that has shown the sign-in screen this long is treated as signed
/// out (the remembered-account card can take a moment to appear, and a page
/// that finds the owner's Meta account signs in through Meta on its own).
const SIGNED_OUT_SETTLE: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 15 });
/// How long a capture or sign-in waits for another process using the profile.
const PROFILE_LOCK_WAIT: Duration = Duration::from_secs(240);
/// muse.ai's own session, and the remembered account behind the one-tap card.
/// Only whether they exist is read: muse.ai removes the session's when it
/// ends and sets it again on a sign-in.
const SESSION_COOKIE: &str = "hatch_sess";
const REMEMBERED_COOKIE: &str = "__Host-hatch_one_tap";
/// How long a rehearsal waits for the remembered account on each load.
const REHEARSAL_TIMEOUT: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 25 });
/// How often sign-in is rehearsed.
const REHEARSE_EVERY: Duration = Duration::from_secs(20 * 60 * 60);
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
        chrome::installed().into_iter().next()
    }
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
    trouble: SignInTrouble,
    /// Rehearsals have their own, so a renewal that works doesn't clear it.
    rehearsal_trouble: SignInTrouble,
}

impl BrowserCredentials {
    /// Builds the source; Chrome starts only while capturing.
    pub fn new(config: BrowserConfig) -> Self {
        Self {
            config,
            cache: Mutex::new(None),
            busy: Mutex::new(()),
            trouble: SignInTrouble::new(SIGN_IN_LOG),
            rehearsal_trouble: SignInTrouble::new(SIGN_IN_LOG),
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
        let limit = PressLimit::new(&self.config.profile_dir);
        let may_press = limit.allows().then_some(&limit);
        let mut chrome = Chrome::launch(&self.config, true, "about:blank").await?;
        let mut outcome = Capture::default();
        let result = async {
            chrome.attach_page().await?;
            capture(&mut chrome, CAPTURE_TIMEOUT, may_press, &mut outcome).await
        }
        .await;
        chrome.close().await;
        if outcome.asked_for_code {
            log::warn!(target: LOG,
                "muse: one-tap sign-in was not accepted; not retrying it until `inline setup muse`"
            );
            limit.needs_code();
        } else if result.is_ok() {
            limit.clear();
        }
        // A page still loading at the deadline is usually the network
        // dropping mid-capture, not Muse.
        if matches!(result, Err(MuseError::Timeout(_))) && !muse_reachable(&self.config).await {
            return Err(MuseError::Connect(OFFLINE.into()));
        }
        match outcome.trouble {
            // Cut off midway, the page can look like anything.
            Some(trouble) if muse_reachable(&self.config).await => {
                self.trouble.note(trouble, outcome.detail());
            }
            None if result.is_ok() => self.trouble.clear(),
            _ => {}
        }
        result
    }

    /// Checks that the bridge could sign back in if its session ended now,
    /// and logs what stands in the way. It opens muse.ai the way it looks
    /// without the session, in a separate cookie jar, and looks for the
    /// remembered account's "Log in" without pressing it. muse.ai can change
    /// its page any day; this finds out within one instead of a week later.
    ///
    /// Does nothing when it already ran today, when the bridge isn't pressing
    /// the button anyway, or while something else uses the profile.
    pub async fn rehearse(&self) {
        let Ok(_busy) = self.busy.try_lock() else {
            return;
        };
        let done = beside_profile(&self.config.profile_dir, ".rehearsed");
        if age(&done).is_some_and(|age| age < REHEARSE_EVERY)
            || !PressLimit::new(&self.config.profile_dir).allows()
            || !muse_reachable(&self.config).await
        {
            return;
        }
        let Ok(Some(_profile)) = ProfileLock::try_acquire(&self.config.profile_dir) else {
            return;
        };
        let Ok(mut chrome) = Chrome::launch(&self.config, true, "about:blank").await else {
            return;
        };
        let mut outcome = Capture::default();
        let result = async {
            chrome.attach_page().await?;
            rehearse(&mut chrome, &mut outcome).await
        }
        .await;
        chrome.close().await;
        if let Err(error) = result {
            log::info!(target: LOG, "muse: sign-in not rehearsed: {error}");
            return;
        }
        if outcome.trouble.is_some() && !muse_reachable(&self.config).await {
            return;
        }
        let _ = tokio::fs::write(&done, b"").await;
        match outcome.trouble {
            Some(trouble) => self.rehearsal_trouble.note(trouble, outcome.detail()),
            None => {
                self.rehearsal_trouble.clear();
                log::info!(target: LOG, "muse: signing back in would work");
            }
        }
    }

    /// Waits for a capture in progress to finish. Chrome does not outlive a
    /// capture, so there is nothing else to stop.
    pub async fn shutdown(&self) {
        let _busy = self.busy.lock().await;
    }
}

impl CredentialSource for BrowserCredentials {
    fn rehearse(&self) -> inline_relay::BoxFuture<'_, ()> {
        Box::pin(BrowserCredentials::rehearse(self))
    }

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

/// A finished sign-in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SignedIn {
    /// Muse remembers this device, so the bridge can sign back in by itself
    /// when the session ends in about a week. False means it can't.
    pub remembered: bool,
}

impl SignedIn {
    async fn read(chrome: &mut Chrome) -> Self {
        let remembered = chrome.muse_cookie(REMEMBERED_COOKIE).await != Some(false);
        if !remembered {
            SignInTrouble::new(SIGN_IN_LOG).note("signed in without remembered device", "none");
        }
        Self { remembered }
    }
}

/// Opens a visible Chrome window on the bridge profile at muse.ai and waits
/// until the owner has signed in (the page opens its Muse connection).
///
/// Fails when the window is closed (on macOS Chrome keeps running without
/// windows, so this watches for the page rather than the process) or when
/// `timeout` passes.
pub async fn login(config: &BrowserConfig, timeout: Duration) -> MuseResult<SignedIn> {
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
                Ok(Some(_)) => return Ok(SignedIn::read(&mut chrome).await),
                Ok(None) => {}
                Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
            }
        }
    }
    .await;
    chrome.close().await;
    if result.is_ok() {
        // A fresh sign-in comes with a fresh remembered-device token.
        PressLimit::new(&config.profile_dir).clear();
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
        PressLimit::new(&config.profile_dir).clear();
    }
    result
}

/// A file of the bridge's own next to the profile, named after it.
fn beside_profile(profile: &Path, suffix: &str) -> PathBuf {
    let mut name = profile
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "chrome-profile".into());
    name.push(suffix);
    profile.with_file_name(name)
}

/// How long ago `path` was written; `None` when it isn't there.
fn age(path: &Path) -> Option<Duration> {
    let written = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(written.elapsed().unwrap_or_default())
}

fn is_session_domain(domain: &str) -> bool {
    let domain = domain.trim_start_matches('.');
    ["muse.ai", "meta.com"]
        .iter()
        .any(|d| domain == *d || domain.ends_with(&format!(".{d}")))
}

/// What a capture did besides its result.
#[derive(Default)]
struct Capture {
    /// Times the page was loaded.
    loads: u32,
    /// Times the one-tap "Log in" was pressed.
    presses: u32,
    /// How the last look for it went.
    last_press: Option<Press>,
    /// After the tap, Muse asked for a code.
    asked_for_code: bool,
    /// Sockets the page opened to somewhere other than a Muse gateway the
    /// bridge knows.
    other_sockets: u32,
    /// What to report, in fixed words; `None` when nothing went wrong.
    trouble: Option<&'static str>,
    /// What the page last showed.
    page: Value,
}

impl Capture {
    /// What it did, in counts.
    fn detail(&self) -> String {
        format!(
            "loads {}, presses {}, button {}, other sockets {}, {}",
            self.loads,
            self.presses,
            self.last_press.map_or("none", Press::word),
            self.other_sockets,
            PageState::shape(&self.page),
        )
    }
}

/// Loads muse.ai and reads credentials from the page's Noise socket. With
/// `may_press`, a page that shows the remembered-account card gets its
/// one-tap "Log in" pressed, which starts a new muse.ai session without a
/// code. Muse offers one-tap only to a browser that loaded the page in the
/// last ten minutes, so a signed-out page is loaded once more.
async fn capture(
    chrome: &mut Chrome,
    timeout: Duration,
    may_press: Option<&PressLimit>,
    outcome: &mut Capture,
) -> MuseResult<Credentials> {
    chrome.call("Network.enable", json!({})).await?;
    chrome.open_muse().await?;
    outcome.loads = 1;
    let mut deadline = Instant::now() + timeout;
    let mut next_check = Instant::now() + Duration::from_secs(3);
    let mut signed_out_since: Option<Instant> = None;
    let mut pressed_at: Option<Instant> = None;
    let mut logged: Option<PageState> = None;
    while Instant::now() < deadline {
        if let Some(creds) = next_socket(chrome, Duration::from_secs(1)).await? {
            if outcome.presses > 0 {
                log::info!(target: LOG,"muse: signed back in with the remembered Muse account");
            }
            if outcome.last_press == Some(Press::Nearest) {
                outcome.trouble = Some("renewed by the button place");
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
        outcome.page = value;
        if logged != Some(state) {
            log::debug!(target: LOG,"muse: muse.ai page shows {state:?} (one-tap allowed: {})", may_press.is_some());
            logged = Some(state);
        }
        if outcome.presses > 0 {
            // Signed in: the page is about to connect. Its words don't count
            // then; they can be the owner's chats.
            if chrome.muse_cookie(SESSION_COOKIE).await == Some(true) {
                continue;
            }
            // Before pressing again: that would email another code.
            if PageState::asks_for_code(&outcome.page) {
                outcome.asked_for_code = true;
                break;
            }
        }
        // The page draws the card before it works, and draws it again a
        // moment later, so a press can be lost: press again while it stays.
        if state == PageState::OneTap
            && let Some(limit) = may_press
            && outcome.presses < MAX_PRESSES
            && pressed_at.is_none_or(|at| at.elapsed() >= PRESS_AGAIN)
        {
            let press = press_card(chrome, true).await;
            outcome.last_press = Some(press);
            if press.found() {
                if outcome.presses == 0 {
                    log::info!(target: LOG,
                        "muse: the muse.ai session has ended; signing back in with the remembered account"
                    );
                    deadline = Instant::now() + ONE_TAP_TIMEOUT;
                    limit.pressed();
                }
                outcome.presses += 1;
                pressed_at = Some(Instant::now());
                continue;
            }
            log::debug!(target: LOG,"muse: one-tap button not pressed ({press:?})");
        }
        match state {
            // After a press, the sign-in gets its full time.
            PageState::OneTap | PageState::SignedOut if outcome.presses > 0 => {}
            PageState::OneTap | PageState::SignedOut => {
                let since = *signed_out_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= SIGNED_OUT_SETTLE {
                    // Without a remembered device there is no card to load
                    // the page again for.
                    if may_press.is_none()
                        || outcome.loads > 1
                        || chrome.muse_cookie(REMEMBERED_COOKIE).await == Some(false)
                    {
                        // Signed in and slow: it gets its full time.
                        if chrome.muse_cookie(SESSION_COOKIE).await == Some(true) {
                            continue;
                        }
                        break;
                    }
                    chrome.open_muse().await?;
                    outcome.loads += 1;
                    signed_out_since = None;
                    deadline = Instant::now() + timeout;
                    next_check = Instant::now() + Duration::from_secs(3);
                }
            }
            PageState::Unavailable | PageState::Loading => signed_out_since = None,
        }
    }
    if outcome.page.is_null() {
        outcome.page = page_value(chrome, PAGE_STATE_JS)
            .await
            .unwrap_or(Value::Null);
    }
    let state = PageState::from_value(&outcome.page);
    outcome.other_sockets = chrome.other_sockets;
    // muse.ai's own session tells most. Without it, a page that says nothing
    // the bridge knows is still signed out; with it, words such as "Log in"
    // come from the owner's chats.
    let drawn = PageState::is_drawn(&outcome.page);
    let signed_in = chrome.muse_cookie(SESSION_COOKIE).await;
    let signed_out = outcome.asked_for_code
        || match state {
            PageState::OneTap | PageState::SignedOut => signed_in != Some(true),
            PageState::Loading => drawn && signed_in == Some(false),
            PageState::Unavailable => false,
        };
    if signed_out {
        let remembered = chrome.muse_cookie(REMEMBERED_COOKIE).await != Some(false);
        let (trouble, reason) = why_signed_out(state, may_press.is_some(), remembered, outcome);
        outcome.trouble = trouble;
        return Err(MuseError::NeedsLogin(reason.into()));
    }
    match state {
        PageState::Unavailable => {
            outcome.trouble = Some("error page shown");
            Err(MuseError::Unavailable(UNAVAILABLE_HINT.into()))
        }
        _ => {
            if drawn {
                outcome.trouble = Some("page opened without connecting");
            }
            Err(MuseError::Timeout("muse.ai credentials"))
        }
    }
}

/// Why the bridge is still signed out after a capture: what to report, and
/// what the owner reads.
fn why_signed_out(
    state: PageState,
    may_press: bool,
    remembered: bool,
    outcome: &Capture,
) -> (Option<&'static str>, &'static str) {
    const SIGNED_OUT: &str = "the Muse session is signed out";
    if !may_press {
        // Already reported when the presses led nowhere.
        return (None, SIGNED_OUT);
    }
    if outcome.asked_for_code {
        return (
            Some("renewal asked for a code"),
            "the Muse session has ended and signing back in needs a code",
        );
    }
    if outcome.presses > 0 {
        return (
            Some("renewal pressed without effect"),
            "the Muse session has ended and signing back in didn't work",
        );
    }
    if !remembered {
        return (
            Some("renewal without a remembered device"),
            "the Muse session has ended and muse.ai doesn't remember this device",
        );
    }
    match state {
        PageState::OneTap => (Some("renewal button not pressable"), SIGNED_OUT),
        PageState::SignedOut => (Some("renewal not offered"), SIGNED_OUT),
        _ => (Some("renewal met an unknown page"), SIGNED_OUT),
    }
}

/// See [`BrowserCredentials::rehearse`].
async fn rehearse(chrome: &mut Chrome, outcome: &mut Capture) -> MuseResult<()> {
    if chrome.muse_cookie(REMEMBERED_COOKIE).await == Some(false) {
        outcome.trouble = Some("rehearsal without a remembered device");
        return Ok(());
    }
    chrome.open_signed_out_copy().await?;
    let mut found = None;
    for _ in 0..2 {
        chrome.open_muse().await?;
        outcome.loads += 1;
        let deadline = Instant::now() + REHEARSAL_TIMEOUT;
        while Instant::now() < deadline && found.is_none() {
            tokio::time::sleep(Duration::from_secs(2)).await;
            let Some(value) = page_value(chrome, PAGE_STATE_JS).await else {
                continue;
            };
            let state = PageState::from_value(&value);
            outcome.page = value;
            if state == PageState::OneTap {
                let press = press_card(chrome, false).await;
                outcome.last_press = Some(press);
                found = press.found().then_some(press);
            }
        }
        if found.is_some() {
            break;
        }
    }
    outcome.trouble = match found {
        Some(Press::Nearest) => Some("rehearsal met a changed label"),
        Some(_) => None,
        // A page that never finished loading is the network, not the page.
        None if !PageState::is_drawn(&outcome.page) => None,
        None => Some("rehearsal could not sign in"),
    };
    Ok(())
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
        if event.get("method").and_then(Value::as_str) == Some("Network.webSocketCreated") {
            chrome.other_sockets += 1;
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
    /// See [`Capture::other_sockets`].
    other_sockets: u32,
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
            // The card is known by its English words first, and Chrome would
            // otherwise ask for this computer's language.
            cmd.arg("--headless=new").arg("--accept-lang=en-US,en");
        }
        cmd.args(chrome::machine_flags());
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
            call_timeout: START_TIMEOUT,
            tx,
            rx,
            buf: Vec::new(),
            next_id: 1,
            backlog: VecDeque::new(),
            session: None,
            target: None,
            other_sockets: 0,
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
        // Counted from Chrome's first answer, which can itself take a while.
        let mut deadline = None;
        let target = loop {
            if let Some(page) = self.pages().await?.into_iter().next() {
                break page;
            }
            let now = Instant::now();
            if now > *deadline.get_or_insert(now + Duration::from_secs(20)) {
                return Err(MuseError::Connect("no Chrome page".into()));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        };
        self.attach_to(target).await
    }

    async fn attach_to(&mut self, target: String) -> MuseResult<()> {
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

    /// Loads muse.ai, or loads it again.
    async fn open_muse(&mut self) -> MuseResult<()> {
        self.send("Page.navigate", json!({ "url": MUSE_URL }), true)
            .await?;
        Ok(())
    }

    /// The cookies muse.ai would get. They stay in this process.
    async fn muse_cookies(&mut self) -> Option<Vec<Value>> {
        let cookies = self
            .call("Network.getCookies", json!({ "urls": [MUSE_URL] }))
            .await
            .ok()?;
        cookies.get("cookies")?.as_array().cloned()
    }

    /// Whether muse.ai has set the cookie `name`; `None` when Chrome didn't
    /// say.
    async fn muse_cookie(&mut self, name: &str) -> Option<bool> {
        let cookies = self.muse_cookies().await?;
        Some(
            cookies
                .iter()
                .any(|c| c.get("name").and_then(Value::as_str) == Some(name)),
        )
    }

    /// Moves to a page with its own cookie jar in memory, holding muse.ai's
    /// cookies except its session: what the bridge will meet when the session
    /// ends. The profile itself is left alone.
    async fn open_signed_out_copy(&mut self) -> MuseResult<()> {
        let cookies: Vec<Value> = self
            .muse_cookies()
            .await
            .ok_or(MuseError::Shape("Chrome DevTools"))?
            .into_iter()
            .filter(|c| c.get("name").and_then(Value::as_str) != Some(SESSION_COOKIE))
            .map(|mut cookie| {
                // Parts of a read cookie that Chrome won't take back.
                if let Some(cookie) = cookie.as_object_mut() {
                    for key in ["size", "session", "partitionKey", "partitionKeyOpaque"] {
                        cookie.remove(key);
                    }
                    if cookie.get("expires").and_then(Value::as_f64) < Some(0.0) {
                        cookie.remove("expires");
                    }
                }
                cookie
            })
            .collect();
        let id = |value: &Value, key: &str| {
            value
                .get(key)
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or(MuseError::Shape("Chrome DevTools"))
        };
        let context = self
            .call_browser("Target.createBrowserContext", json!({}))
            .await?;
        let context = id(&context, "browserContextId")?;
        self.call_browser(
            "Storage.setCookies",
            json!({ "browserContextId": context, "cookies": cookies }),
        )
        .await?;
        let target = self
            .call_browser(
                "Target.createTarget",
                json!({ "url": "about:blank", "browserContextId": context }),
            )
            .await?;
        self.backlog.clear();
        self.attach_to(id(&target, "targetId")?).await
    }

    /// Asks Chrome to exit cleanly (so the cookie store is flushed to disk),
    /// then kills it if it lingers.
    async fn close(mut self) {
        if self.send("Browser.close", json!({}), false).await.is_ok()
            && tokio::time::timeout(CLOSE_TIMEOUT, self.child.wait())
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
                // It has started; from here a slow answer means it is stuck.
                self.call_timeout = self.call_timeout.min(DEVTOOLS_CALL_TIMEOUT);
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
            // On the heap: every pending call would otherwise carry it.
            let mut chunk = vec![0u8; 64 * 1024];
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
        beside_profile(profile, ".lock")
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
    use std::sync::Arc;
    use std::sync::atomic::{AtomicU32, Ordering};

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

    pub(super) const SIGNED_IN: &str = "wss://hatch.metaaivm.com/v1/noise?vm_id=v&auth_token=t";

    /// What a played muse.ai does.
    pub(super) enum Plays {
        /// Its answer to a script.
        Value(Value),
        /// The answer, and the page opens a socket to this address.
        Opens(Value, &'static str),
    }

    /// A Chrome whose page is played by `page`: given how often muse.ai was
    /// loaded and what is asked of it, it answers. `cookies` are muse.ai's.
    pub(super) fn played_chrome(
        cookies: &'static [&'static str],
        mut page: impl FnMut(u32, Ask) -> Plays + Send + 'static,
    ) -> (Chrome, Arc<AtomicU32>) {
        let (page_rx, tx) = std::io::pipe().unwrap();
        let (rx, page_tx) = std::io::pipe().unwrap();
        let loads = Arc::new(AtomicU32::new(0));
        let seen = loads.clone();
        std::thread::spawn(move || {
            use std::io::{BufRead, BufReader, Write};
            let mut out = page_tx;
            let mut say = move |message: Value| {
                let _ = out.write_all(format!("{message}\0").as_bytes());
            };
            for message in BufReader::new(page_rx).split(0).map_while(Result::ok) {
                let message: Value = serde_json::from_slice(&message).unwrap();
                let mut result = json!({});
                let mut opens = None;
                match message["method"].as_str().unwrap() {
                    "Page.navigate" => {
                        seen.fetch_add(1, Ordering::SeqCst);
                    }
                    "Network.getCookies" => {
                        let cookies = cookies.iter().map(|name| json!({ "name": name }));
                        result = json!({ "cookies": cookies.collect::<Vec<_>>() });
                    }
                    "Target.getTargets" => {
                        result = json!({ "targetInfos": [{ "type": "page", "targetId": "t" }] });
                    }
                    "Target.createBrowserContext" => {
                        result = json!({ "browserContextId": "c" });
                    }
                    "Target.createTarget" => result = json!({ "targetId": "copy" }),
                    "Target.attachToTarget" => result = json!({ "sessionId": "s" }),
                    "Runtime.evaluate" => {
                        let script = message["params"]["expression"].as_str().unwrap();
                        let value = match page(seen.load(Ordering::SeqCst), Ask::of(script)) {
                            Plays::Value(value) => value,
                            Plays::Opens(value, url) => {
                                opens = Some(url);
                                value
                            }
                        };
                        result = json!({ "result": { "value": value } });
                    }
                    _ => {}
                }
                if let Some(url) = opens {
                    say(json!({
                        "method": "Network.webSocketCreated",
                        "sessionId": message["sessionId"],
                        "params": { "url": url },
                    }));
                }
                say(json!({ "id": message["id"], "result": result }));
            }
        });
        let chrome = Chrome {
            child: Command::new("sleep")
                .arg("60")
                .kill_on_drop(true)
                .spawn()
                .unwrap(),
            log: std::env::temp_dir().join("inline-muse-played-chrome.log"),
            launched: Instant::now(),
            call_timeout: DEVTOOLS_CALL_TIMEOUT,
            tx: pipe::Sender::from_owned_fd(OwnedFd::from(tx)).unwrap(),
            rx: pipe::Receiver::from_owned_fd(OwnedFd::from(rx)).unwrap(),
            buf: Vec::new(),
            next_id: 1,
            backlog: VecDeque::new(),
            session: None,
            target: None,
            other_sockets: 0,
        };
        (chrome, loads)
    }

    /// What the bridge asks of the page.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(super) enum Ask {
        State,
        LookForCard,
        PressCard,
        /// Terminal sign-in: what the form has, and leaving the card for it.
        Form,
        OtherAccount,
        Other,
    }

    impl Ask {
        fn of(script: &str) -> Self {
            if script == PAGE_STATE_JS {
                Ask::State
            } else if script == card::script(true) {
                Ask::PressCard
            } else if script == card::script(false) {
                Ask::LookForCard
            } else if script == terminal::FORM_JS {
                Ask::Form
            } else if script == card::OTHER_ACCOUNT_JS {
                Ask::OtherAccount
            } else {
                Ask::Other
            }
        }
    }

    pub(super) const REMEMBERED: &[&str] = &[REMEMBERED_COOKIE];

    /// The page with the remembered account, one-tap offered or not.
    pub(super) fn card_page(one_tap: bool) -> Value {
        json!({
            "text": "Log into Muse\nLog in\nUse another account",
            "complete": true, "english": true, "oneTap": one_tap,
            "buttons": 5, "named": 1, "logIn": 2, "other": 1, "fields": 0,
        })
    }

    async fn run(chrome: &mut Chrome, may_press: bool) -> (MuseResult<Credentials>, Capture) {
        static RUNS: AtomicU32 = AtomicU32::new(0);
        let profile = std::env::temp_dir().join(format!(
            "inline-muse-run-{}-{}",
            std::process::id(),
            RUNS.fetch_add(1, Ordering::SeqCst)
        ));
        let limit = PressLimit::new(&profile);
        let mut outcome = Capture::default();
        let result = capture(
            chrome,
            Duration::from_secs(8),
            may_press.then_some(&limit),
            &mut outcome,
        )
        .await;
        // One try, however often it pressed.
        let tries = std::fs::read_to_string(beside_profile(&profile, ".one-tap-tries"));
        assert_eq!(tries.ok().as_deref(), (outcome.presses > 0).then_some("1"));
        limit.clear();
        (result, outcome)
    }

    #[tokio::test]
    async fn a_card_that_needs_a_second_load_signs_back_in() {
        let (mut chrome, loads) = played_chrome(REMEMBERED, |loads, ask| match ask {
            Ask::PressCard => Plays::Opens(json!("named"), SIGNED_IN),
            _ => Plays::Value(card_page(loads >= 2)),
        });
        let (creds, outcome) = run(&mut chrome, true).await;
        assert_eq!(creds.unwrap().vm_id, "v");
        assert_eq!((outcome.presses, outcome.trouble), (1, None));
        assert!(!outcome.asked_for_code);
        assert_eq!(loads.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_press_the_page_missed_is_repeated() {
        let mut presses = 0;
        let (mut chrome, loads) = played_chrome(REMEMBERED, move |_, ask| match ask {
            Ask::PressCard => {
                presses += 1;
                match presses {
                    // Drawn, but not usable yet; then pressed too early.
                    1 => Plays::Value(json!("disabled")),
                    2 => Plays::Value(json!("named")),
                    _ => Plays::Opens(json!("named"), SIGNED_IN),
                }
            }
            _ => Plays::Value(card_page(true)),
        });
        let (creds, outcome) = run(&mut chrome, true).await;
        assert_eq!(creds.unwrap().vm_id, "v");
        assert_eq!((outcome.presses, outcome.trouble), (2, None));
        assert_eq!(loads.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_card_without_its_label_still_signs_in_and_is_reported() {
        let (mut chrome, _) = played_chrome(REMEMBERED, |_, ask| match ask {
            Ask::PressCard => Plays::Opens(json!("nearest"), SIGNED_IN),
            _ => Plays::Value(card_page(true)),
        });
        let (creds, outcome) = run(&mut chrome, true).await;
        assert!(creds.is_ok());
        assert_eq!(outcome.trouble, Some("renewed by the button place"));
    }

    #[tokio::test]
    async fn a_code_after_the_press_ends_the_try() {
        for code_page in [
            // Words the bridge doesn't know: the boxes are enough.
            json!({ "text": "Almost there", "fields": 6, "codes": 6 }),
            // One plain field: the words are enough.
            json!({ "text": "Enter the code we sent", "fields": 0, "codes": 0 }),
            // On the card itself: not pressed again.
            json!({
                "text": "Enter the code we sent", "oneTap": true,
                "named": 1, "logIn": 1, "other": 1,
            }),
        ] {
            let mut pressed = false;
            let (mut chrome, _) = played_chrome(REMEMBERED, move |_, ask| match ask {
                Ask::PressCard => {
                    assert!(!pressed, "pressed past a code page");
                    pressed = true;
                    Plays::Value(json!("named"))
                }
                _ if pressed => Plays::Value(code_page.clone()),
                _ => Plays::Value(card_page(true)),
            });
            let (result, outcome) = run(&mut chrome, true).await;
            assert!(result.unwrap_err().to_string().contains("needs a code"));
            assert!(outcome.asked_for_code);
            assert_eq!(outcome.presses, 1);
            assert_eq!(outcome.trouble, Some("renewal asked for a code"));
        }
    }

    #[tokio::test]
    async fn a_signed_in_page_is_not_judged_by_its_words() {
        // Chats that read like a sign-in page, and a link that takes long.
        let chats = json!({
            "text": "Chats\nLog in with the new Password\nEnter the code",
            "oneTap": true, "complete": true, "buttons": 9,
        });
        for may_press in [true, false] {
            let page = chats.clone();
            let mut pressed = !may_press;
            let (mut chrome, _) = played_chrome(
                &[REMEMBERED_COOKIE, SESSION_COOKIE],
                move |_, ask| match ask {
                    Ask::PressCard => {
                        assert!(!std::mem::replace(&mut pressed, true), "pressed twice");
                        Plays::Value(json!("named"))
                    }
                    _ if pressed => Plays::Value(page.clone()),
                    _ => Plays::Value(card_page(true)),
                },
            );
            let (result, outcome) = run(&mut chrome, may_press).await;
            assert!(matches!(result, Err(MuseError::Timeout(_))));
            assert!(!outcome.asked_for_code);
            assert_eq!(outcome.trouble, Some("page opened without connecting"));
        }
    }

    #[tokio::test]
    async fn a_signed_out_page_is_loaded_twice_at_most_and_says_why() {
        // (allowed to press, cookies, loads, reported)
        for (one_tap, cookies, expected, trouble) in [
            (true, REMEMBERED, 2, Some("renewal not offered")),
            (
                true,
                &["other"][..],
                1,
                Some("renewal without a remembered device"),
            ),
            (false, REMEMBERED, 1, None),
        ] {
            let (mut chrome, loads) = played_chrome(cookies, |_, ask| {
                assert_ne!(ask, Ask::PressCard);
                Plays::Value(json!({ "text": "Log into Muse\nContinue with" }))
            });
            let (result, outcome) = run(&mut chrome, one_tap).await;
            assert!(matches!(result, Err(MuseError::NeedsLogin(_))));
            assert_eq!(outcome.trouble, trouble);
            assert_eq!(loads.load(Ordering::SeqCst), expected);
        }
    }

    #[tokio::test]
    async fn a_page_nobody_knows_is_told_from_a_slow_network() {
        let drawn = json!({ "text": "Willkommen", "complete": true, "buttons": 3 });
        // Without muse.ai's session: signed out, however the page looks.
        let page = drawn.clone();
        let (mut chrome, _) = played_chrome(REMEMBERED, move |_, _| Plays::Value(page.clone()));
        let (result, outcome) = run(&mut chrome, true).await;
        assert!(matches!(result, Err(MuseError::NeedsLogin(_))));
        assert_eq!(outcome.trouble, Some("renewal met an unknown page"));
        // With it: the page opened but its Muse connection went elsewhere.
        let mut told = false;
        let (mut chrome, _) = played_chrome(&[SESSION_COOKIE], move |_, _| {
            if std::mem::replace(&mut told, true) {
                return Plays::Value(drawn.clone());
            }
            Plays::Opens(drawn.clone(), "wss://elsewhere.test/v2")
        });
        let (result, outcome) = run(&mut chrome, true).await;
        assert!(matches!(result, Err(MuseError::Timeout(_))));
        assert_eq!(outcome.trouble, Some("page opened without connecting"));
        assert_eq!(outcome.other_sockets, 1);
        // Still blank at the deadline: the network, nothing to report.
        let (mut chrome, _) = played_chrome(&[SESSION_COOKIE], |_, _| {
            Plays::Value(json!({ "text": "" }))
        });
        let (result, outcome) = run(&mut chrome, true).await;
        assert!(matches!(result, Err(MuseError::Timeout(_))));
        assert_eq!(outcome.trouble, None);
    }

    #[tokio::test]
    async fn a_rehearsal_finds_a_changed_page_and_presses_nothing() {
        let unknown = json!({ "text": "Hello", "complete": true, "buttons": 2 });
        let trouble = async |cookies: &'static [&'static str], page: Value, found: &'static str| {
            let (mut chrome, _) = played_chrome(cookies, move |_, ask| {
                assert_ne!(ask, Ask::PressCard, "a rehearsal must not sign in");
                Plays::Value(match ask {
                    Ask::LookForCard => json!(found),
                    _ => page.clone(),
                })
            });
            let mut outcome = Capture::default();
            rehearse(&mut chrome, &mut outcome).await.unwrap();
            outcome.trouble
        };
        assert_eq!(trouble(REMEMBERED, card_page(true), "named").await, None);
        assert_eq!(
            trouble(REMEMBERED, card_page(true), "nearest").await,
            Some("rehearsal met a changed label")
        );
        for (page, found) in [
            (card_page(true), "missing"),
            (card_page(false), "named"),
            (unknown, "missing"),
        ] {
            assert_eq!(
                trouble(REMEMBERED, page, found).await,
                Some("rehearsal could not sign in")
            );
        }
        assert_eq!(
            trouble(&[SESSION_COOKIE], card_page(true), "named").await,
            Some("rehearsal without a remembered device")
        );
        assert_eq!(trouble(REMEMBERED, Value::Null, "missing").await, None);
    }

    #[test]
    fn a_report_holds_counts_and_no_page_text() {
        let outcome = Capture {
            loads: 2,
            presses: 1,
            last_press: Some(Press::Named),
            page: json!({ "text": "m***@example.com", "buttons": 5, "oneTap": true }),
            ..Default::default()
        };
        assert_eq!(
            outcome.detail(),
            "loads 2, presses 1, button named, other sockets 0, buttons 5, log-in 0, named 0, \
             other-account 0, fields 0, one-tap 1, english 0"
        );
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

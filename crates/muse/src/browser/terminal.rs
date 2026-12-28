//! Signing in to muse.ai from a terminal, for machines where nobody can see a
//! Chrome window (a server over SSH, Linux with no display).
//!
//! The bridge's own Chrome runs headless on its profile, and the person at
//! the terminal fills in what muse.ai asks for (email or mobile number, the
//! code Muse sends, a password if the account has one). Their answers are
//! typed into the page as keystrokes; nothing is posted to Muse any other
//! way. It ends the way the window sign-in does: when the page opens its
//! Muse link. Answers and page text are never logged.

use std::future::Future;

use inline_relay::SignInTrouble;
use serde_json::{Value, json};
use tokio::time::Instant;

use super::card::{self, PAGE_STATE_JS, PageState, press_card, press_other_account};
use super::{
    Chrome, LOG, MAX_PRESSES, PRESS_AGAIN, PROFILE_LOCK_WAIT, ProfileLock, SIGN_IN_LOG,
    SIGNED_OUT_SETTLE, SignedIn, UNAVAILABLE_HINT, next_socket, page_value,
    press_limit::PressLimit,
};
use crate::browser::BrowserConfig;
use crate::error::{MuseError, MuseResult};
use std::time::Duration;

/// How long the page may sit on one step (loading, or after an answer)
/// before the sign-in gives up.
const STEP_TIMEOUT: Duration = Duration::from_secs(180);
/// After an answer, how long the page gets to move on before the same field
/// counts as refused.
const SETTLE: Duration = Duration::from_secs(8);
/// How long the page gets to submit a typed answer by itself.
const SUBMIT_GRACE: Duration = Duration::from_millis(1500);
/// How long a fresh page's form is left to finish loading before the
/// first question.
const PAGE_SETTLE: Duration = Duration::from_secs(3);
/// How long muse.ai's error page has to stay before sign-in gives up.
const UNAVAILABLE_FOR: Duration = Duration::from_secs(30);
/// How long a pressed remembered account gets to sign in before the form for
/// another account is opened instead.
const CARD_PATIENCE: Duration = Duration::from_secs(if cfg!(test) { 5 } else { 45 });
/// How often the page is checked during `SUBMIT_GRACE`.
const GRACE_POLL: Duration = Duration::from_millis(100);
/// Answers per field before giving up.
const MAX_TRIES: u32 = 4;

/// A field muse.ai asks for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SignInField {
    /// Email address or mobile number of the Muse account.
    Contact,
    /// The one-time code Muse sent by email or text.
    Code,
    /// The account's password.
    Password,
}

/// One question for the person at the terminal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignInAsk {
    /// What to ask for.
    pub field: SignInField,
    /// The page did not accept the last answer for this field.
    pub retry: bool,
    /// A short line from the page that helps answer (where the code went, or
    /// why the last answer was refused). Shown to the person, never logged.
    pub page_says: Option<String>,
}

/// Reads the sign-in form. Returns field kinds, flags and two short lines
/// (a hint about the code and an error), never the rest of the page.
pub(super) const FORM_JS: &str = r#"(() => {
  const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)
    && getComputedStyle(el).visibility !== 'hidden';
  const describe = el => [el.getAttribute('aria-label'), el.placeholder, el.name, el.id,
    el.autocomplete, el.labels && [...el.labels].map(l => l.innerText).join(' ')]
    .filter(Boolean).join(' ').toLowerCase();
  const kind = el => {
    const d = describe(el);
    if (el.type === 'password') return 'password';
    if (el.autocomplete === 'one-time-code' || /code|otp|verif/.test(d)
        || (el.maxLength === 1 && /numeric|tel/.test(el.inputMode + el.type))) return 'code';
    if (['email', 'tel'].includes(el.type) || /email|mobile|phone|username/.test(d)) return 'contact';
    return null;
  };
  const fields = {};
  for (const el of document.querySelectorAll('input')) {
    if (!visible(el) || el.disabled || el.readOnly) continue;
    const k = kind(el);
    if (!k) continue;
    const f = fields[k] || (fields[k] = { count: 0, filled: false });
    f.count += 1;
    f.filled = f.filled || el.value.length > 0;
  }
  // A sentence can end with an inline action ("… we sent to you. Resend code");
  // drop those labels so only the page's words reach the person.
  const actions = [...document.querySelectorAll('button,a,[role=button]')]
    .map(b => (b.innerText || '').trim()).filter(t => t && t.length <= 40);
  const clean = l => actions.reduce((s, a) => s.endsWith(' ' + a) ? s.slice(0, -a.length).trim() : s, l);
  const lines = (document.body ? document.body.innerText : '').split('\n')
    .map(l => clean(l.trim())).filter(l => l && l.length <= 200);
  const note = lines.find(l => /\b(sent|texted|emailed)\b/i.test(l) && /code/i.test(l)) || null;
  const error = lines.find(l => /(incorrect|wrong|invalid|expired|didn.t match|doesn.t match|try again|not recognized|couldn.t find)/i.test(l)) || null;
  const frames = [...document.querySelectorAll('iframe')].map(f => f.src || '');
  const captcha = frames.some(s => /captcha|arkose|funcaptcha|challenge/i.test(s))
    || lines.some(l => /security check|not a robot|captcha/i.test(l));
  return { fields, note, error, captcha };
})()"#;

/// Clears every visible input of `kind` and focuses the first one.
const FOCUS_JS: &str = r#"((kind) => {
  const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)
    && getComputedStyle(el).visibility !== 'hidden';
  const describe = el => [el.getAttribute('aria-label'), el.placeholder, el.name, el.id,
    el.autocomplete, el.labels && [...el.labels].map(l => l.innerText).join(' ')]
    .filter(Boolean).join(' ').toLowerCase();
  const kindOf = el => {
    const d = describe(el);
    if (el.type === 'password') return 'password';
    if (el.autocomplete === 'one-time-code' || /code|otp|verif/.test(d)
        || (el.maxLength === 1 && /numeric|tel/.test(el.inputMode + el.type))) return 'code';
    if (['email', 'tel'].includes(el.type) || /email|mobile|phone|username/.test(d)) return 'contact';
    return null;
  };
  const inputs = [...document.querySelectorAll('input')]
    .filter(el => visible(el) && !el.disabled && !el.readOnly && kindOf(el) === kind);
  if (!inputs.length) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  for (const el of inputs) {
    if (el.value) {
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
  inputs[0].focus();
  return true;
})"#;

/// Checks "Remember this device" (or similar) when it is offered unchecked:
/// the bridge renews its muse.ai session with that remembered sign-in.
const REMEMBER_JS: &str = r#"(() => {
  const remember = el => /remember|keep me|stay (signed|logged) in|trust this/i.test(
    [el.getAttribute('aria-label'), el.labels && [...el.labels].map(l => l.innerText).join(' '),
     el.closest('label') && el.closest('label').innerText,
     el.parentElement && el.parentElement.innerText].filter(Boolean).join(' '));
  for (const el of document.querySelectorAll('input[type=checkbox]')) {
    if (remember(el) && !el.checked) { el.click(); return 'checked'; }
  }
  for (const el of document.querySelectorAll('[role=checkbox]')) {
    if (remember(el) && el.getAttribute('aria-checked') === 'false') { el.click(); return 'checked'; }
  }
  return 'none';
})()"#;

/// Presses the form's submit button when one is enabled. Returns `clicked`,
/// `busy` (the page is submitting or the answer is incomplete) or `none`
/// (no submit button, so the caller presses Enter).
const SUBMIT_JS: &str = r#"(() => {
  const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  const names = ['continue', 'next', 'submit', 'confirm', 'verify', 'log in', 'sign in', 'done'];
  const usable = root => [...root.querySelectorAll('button,[role=button],input[type=submit]')]
    .filter(b => visible(b) && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
  const label = b => ((b.innerText || b.value || '').trim()).toLowerCase();
  // Prefer the form holding the field just typed into: a page header can carry
  // its own "Log in" button ahead of the form's "Continue".
  const pick = buttons => {
    for (const name of names) {
      const found = buttons.find(b => label(b) === name);
      if (found) return found;
    }
    return null;
  };
  const form = document.activeElement && document.activeElement.closest('form');
  const button = (form && pick(usable(form))) || pick(usable(document));
  if (button) {
    button.click();
    return 'clicked';
  }
  // A disabled submit, or one that reads "Confirming…", means the page is
  // already sending the answer or still waiting for more of it.
  const all = [...document.querySelectorAll('button,[role=button],input[type=submit]')].filter(visible);
  const busy = all.some(b => names.includes(label(b)) || /(…|\.\.\.)$/.test(label(b)));
  return busy ? 'busy' : 'none';
})()"#;

/// Whether the page is sending an answer: a button that reads "Confirming…"
/// or a form marked busy.
const BUSY_JS: &str = r#"(() => {
  const visible = el => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  return [...document.querySelectorAll('button,[role=button],input[type=submit]')]
    .some(b => visible(b) && /(…|\.\.\.)$/.test((b.innerText || b.value || '').trim()))
    || !!document.querySelector('form[aria-busy=true],[aria-busy=true] input');
})()"#;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct FieldState {
    count: u32,
    filled: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Form {
    contact: Option<FieldState>,
    code: Option<FieldState>,
    password: Option<FieldState>,
    note: Option<String>,
    error: Option<String>,
    captcha: bool,
}

impl Form {
    fn from_value(value: &Value) -> Self {
        let field = |key: &str| {
            let f = value.pointer(&format!("/fields/{key}"))?;
            Some(FieldState {
                count: f.get("count").and_then(Value::as_u64).unwrap_or(0) as u32,
                filled: f.get("filled").and_then(Value::as_bool).unwrap_or(false),
            })
        };
        let line = |key: &str| {
            value
                .get(key)
                .and_then(Value::as_str)
                .map(|s| s.trim().chars().take(200).collect::<String>())
                .filter(|s| !s.is_empty())
        };
        Form {
            contact: field("contact"),
            code: field("code"),
            password: field("password"),
            note: line("note"),
            error: line("error"),
            captcha: value
                .get("captcha")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        }
    }

    /// What the page shows of `field`, if anything.
    fn field(&self, field: SignInField) -> Option<FieldState> {
        match field {
            SignInField::Contact => self.contact,
            SignInField::Code => self.code,
            SignInField::Password => self.password,
        }
    }

    /// The field to fill next: the most specific one the page shows. A code
    /// or password page can still carry the contact (as read-only text or a
    /// prefilled field), so those win.
    fn next_field(&self) -> Option<SignInField> {
        if self.password.is_some() {
            Some(SignInField::Password)
        } else if self.code.is_some() {
            Some(SignInField::Code)
        } else if self.contact.is_some() {
            Some(SignInField::Contact)
        } else {
            None
        }
    }
}

fn field_key(field: SignInField) -> &'static str {
    match field {
        SignInField::Contact => "contact",
        SignInField::Code => "code",
        SignInField::Password => "password",
    }
}

/// Signs the bridge profile in to muse.ai with answers from `ask`, in a
/// headless Chrome. Returns once the page has opened its Muse link (the
/// profile then holds a muse.ai session the bridge can use).
///
/// `ask` returning an error (or an empty answer) cancels the sign-in.
pub async fn sign_in_in_terminal<F, Fut>(config: &BrowserConfig, mut ask: F) -> MuseResult<SignedIn>
where
    F: FnMut(SignInAsk) -> Fut,
    Fut: Future<Output = MuseResult<String>>,
{
    let _profile = ProfileLock::acquire(&config.profile_dir, PROFILE_LOCK_WAIT).await?;
    let mut chrome = Chrome::launch(config, true, "about:blank").await?;
    let result = async {
        chrome.attach_page().await?;
        chrome.call("Network.enable", json!({})).await?;
        chrome.open_muse().await?;
        drive(&mut chrome, &mut ask).await?;
        Ok(SignedIn::read(&mut chrome).await)
    }
    .await;
    chrome.close().await;
    if result.is_ok() {
        // A fresh sign-in comes with a fresh remembered-device token.
        PressLimit::new(&config.profile_dir).clear();
    }
    result
}

async fn drive<F, Fut>(chrome: &mut Chrome, ask: &mut F) -> MuseResult<()>
where
    F: FnMut(SignInAsk) -> Fut,
    Fut: Future<Output = MuseResult<String>>,
{
    let mut step_deadline = Instant::now() + STEP_TIMEOUT;
    // When the first question's field showed up.
    let mut form_seen: Option<Instant> = None;
    // When muse.ai's "Something went wrong" page last appeared.
    let mut unavailable_since: Option<Instant> = None;
    let mut next_check = Instant::now() + Duration::from_secs(3);
    // The field last answered, when, and the error the page showed before it.
    let mut last_answer: Option<(SignInField, Instant, Option<String>)> = None;
    let mut tries = [0u32; 3];
    // The remembered account's "Log in": how often it was pressed, and when.
    let mut presses = 0;
    let mut pressed_at: Option<Instant> = None;
    // When a signed-out page without a form showed up, until something is
    // done about it.
    let mut formless_since: Option<Instant> = None;
    let mut loaded_again = false;
    let mut page = Value::Null;
    loop {
        if chrome.exited() {
            return Err(MuseError::Connect("Chrome stopped during sign-in".into()));
        }
        if Instant::now() > step_deadline {
            SignInTrouble::new(SIGN_IN_LOG).note(
                "terminal sign-in got stuck",
                format!(
                    "presses {presses}, answers {}, {}",
                    tries.iter().sum::<u32>(),
                    PageState::shape(&page)
                ),
            );
            // Not what the page showed: a failed setup is reported with this.
            return Err(MuseError::NeedsLogin(
                "muse.ai did not move on to the next step in time".into(),
            ));
        }
        // The sign-in can move to another tab (rare); follow it.
        if !chrome.follow_page().await? {
            return Err(MuseError::Connect("Chrome closed its page".into()));
        }
        if next_socket(chrome, Duration::from_secs(1)).await?.is_some() {
            log::info!(target: LOG, "muse: signed in from the terminal");
            return Ok(());
        }
        if Instant::now() < next_check {
            continue;
        }
        next_check = Instant::now() + Duration::from_secs(2);
        let Some(value) = page_value(chrome, FORM_JS).await else {
            continue;
        };
        let form = Form::from_value(&value);
        if form.captcha {
            return Err(MuseError::NeedsLogin(
                "muse.ai asked for a security check that needs a browser window; sign in \
                 with `inline setup muse` on a computer with a screen, or copy a signed-in \
                 session here with `--import-cookies`"
                    .into(),
            ));
        }
        let Some(field) = form.next_field() else {
            page = page_value(chrome, PAGE_STATE_JS).await.unwrap_or(page);
            let state = PageState::from_value(&page);
            // Muse's error page also flashes by while a new sign-in sets up
            // its session, so only one that stays means muse.ai can't be
            // used from here (a proxy might help).
            if state == PageState::Unavailable {
                let since = *unavailable_since.get_or_insert_with(Instant::now);
                if since.elapsed() >= UNAVAILABLE_FOR {
                    return Err(MuseError::Unavailable(UNAVAILABLE_HINT.into()));
                }
                continue;
            }
            unavailable_since = None;
            // The remembered account ("Remember this device") is offered as a
            // one-tap card; pressing it signs in without a code, or moves on
            // to a code field.
            if state == PageState::OneTap
                && presses < MAX_PRESSES
                && pressed_at.is_none_or(|at| at.elapsed() >= PRESS_AGAIN)
                && press_card(chrome, true).await.found()
            {
                presses += 1;
                pressed_at = Some(Instant::now());
                if presses == 1 {
                    step_deadline = Instant::now() + STEP_TIMEOUT;
                    formless_since = None;
                }
                next_check = Instant::now() + Duration::from_secs(5).min(PRESS_AGAIN);
                continue;
            }
            // Signed out without a form. The card can only be pressed once
            // the page was loaded in the last ten minutes, so a first load
            // may need a second. When the card doesn't sign in either, "Use
            // another account" leads to the form: the person is here to
            // answer it.
            if matches!(state, PageState::OneTap | PageState::SignedOut) && last_answer.is_none() {
                let since = *formless_since.get_or_insert_with(Instant::now);
                let patience = if presses > 0 {
                    CARD_PATIENCE
                } else {
                    SIGNED_OUT_SETTLE
                };
                if since.elapsed() >= patience {
                    formless_since = None;
                    next_check = Instant::now() + Duration::from_secs(3);
                    if presses == 0 && !loaded_again {
                        loaded_again = true;
                        chrome.open_muse().await?;
                    } else if card::has_card(&page) && press_other_account(chrome).await {
                        step_deadline = Instant::now() + STEP_TIMEOUT;
                    }
                }
            } else {
                formless_since = None;
            }
            continue;
        };
        // muse.ai draws its form before its scripts are ready: an answer typed
        // and submitted then is lost. Give a fresh page a moment first.
        if last_answer.is_none() {
            let seen = *form_seen.get_or_insert_with(Instant::now);
            if seen.elapsed() < PAGE_SETTLE {
                next_check = Instant::now() + Duration::from_millis(500);
                continue;
            }
        }
        // Give the page time to react to the last answer before asking again.
        let retry = match last_answer {
            Some((last, at, ref before)) if last == field => {
                // An error still on screen from the answer before is not a
                // verdict on this one, nor is any error while the page is
                // still sending the answer.
                let fresh_error = form.error.is_some()
                    && form.error != *before
                    && page_value(chrome, BUSY_JS).await.and_then(|v| v.as_bool()) != Some(true);
                if at.elapsed() < SETTLE && !fresh_error {
                    continue;
                }
                true
            }
            _ => false,
        };
        let index = field as usize;
        tries[index] += 1;
        if tries[index] > MAX_TRIES {
            return Err(MuseError::NeedsLogin(format!(
                "muse.ai did not accept the {} after {MAX_TRIES} tries",
                match field {
                    SignInField::Contact => "email or mobile number",
                    SignInField::Code => "code",
                    SignInField::Password => "password",
                }
            )));
        }
        let page_says = if retry {
            form.error.clone()
        } else if field == SignInField::Code {
            form.note.clone()
        } else {
            None
        };
        let answer = ask(SignInAsk {
            field,
            retry,
            page_says,
        })
        .await?;
        let answer = answer.trim();
        if answer.is_empty() {
            return Err(MuseError::NeedsLogin("sign-in cancelled".into()));
        }
        let before = fill(chrome, field, answer).await?;
        last_answer = Some((field, Instant::now(), before));
        step_deadline = Instant::now() + STEP_TIMEOUT;
        next_check = Instant::now() + Duration::from_secs(3);
    }
}

/// Types `answer` into the page's `field`, checks "Remember this device", and
/// submits it unless the page does so itself. Returns the error the page
/// showed before the answer went in.
async fn fill(chrome: &mut Chrome, field: SignInField, answer: &str) -> MuseResult<Option<String>> {
    let before = page_value(chrome, FORM_JS)
        .await
        .and_then(|value| Form::from_value(&value).error);
    let focus = format!(
        "{FOCUS_JS}({})",
        serde_json::to_string(field_key(field)).unwrap_or_default()
    );
    if page_value(chrome, &focus).await.and_then(|v| v.as_bool()) != Some(true) {
        // The page moved on while the person typed; the loop asks again if
        // the field comes back.
        log::debug!(target: LOG, "muse sign-in: {field:?} field gone before typing");
        return Ok(before);
    }
    // One character at a time, so split code boxes advance as they would
    // under a person's typing.
    let typed: Vec<String> = if field == SignInField::Code {
        answer
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '-')
            .map(String::from)
            .collect()
    } else {
        answer.chars().map(String::from).collect()
    };
    for text in typed {
        chrome
            .call("Input.insertText", json!({ "text": text }))
            .await?;
    }
    let _ = page_value(chrome, REMEMBER_JS).await;
    // A code form often submits itself on the last digit (muse.ai does). A
    // second submit would send the same code again after the first used it
    // up, and the page would answer "incorrect or expired"; so watch the page
    // for a moment and submit only when it is still on this field, hasn't
    // started sending and has given no verdict.
    let mut before = before;
    let mut sending = false;
    let grace_ends = Instant::now() + SUBMIT_GRACE;
    while Instant::now() < grace_ends {
        tokio::time::sleep(GRACE_POLL).await;
        sending |= page_value(chrome, BUSY_JS).await.and_then(|v| v.as_bool()) == Some(true);
        let Some(value) = page_value(chrome, FORM_JS).await else {
            continue;
        };
        let form = Form::from_value(&value);
        if form.error.is_none() {
            // The old error is gone: the same words again are a new verdict.
            before = None;
        }
        let fresh_error = form.error.is_some() && form.error != before;
        if fresh_error || form.field(field).is_none() {
            log::debug!(target: LOG, "muse sign-in: {field:?} answered by the page (error: {fresh_error})");
            return Ok(before);
        }
    }
    if sending {
        log::debug!(target: LOG, "muse sign-in: {field:?} sent by the page itself");
        // The page sent it itself; the loop waits for its verdict. The same
        // error again after this counts as an answer to this try.
        return Ok(None);
    }
    let submit = page_value(chrome, SUBMIT_JS).await;
    log::debug!(target: LOG, "muse sign-in: {field:?} submit: {submit:?}");
    if submit.as_ref().and_then(|v| v.as_str()) == Some("none") {
        for kind in ["keyDown", "keyUp"] {
            chrome
                .call(
                    "Input.dispatchKeyEvent",
                    json!({
                        "type": kind,
                        "key": "Enter",
                        "code": "Enter",
                        "windowsVirtualKeyCode": 13,
                        "text": if kind == "keyDown" { "\r" } else { "" },
                    }),
                )
                .await?;
        }
    }
    Ok(before)
}

#[cfg(test)]
mod tests {
    use super::super::tests::{Ask, Plays, REMEMBERED, SIGNED_IN, card_page, played_chrome};
    use super::*;

    #[test]
    fn picks_the_most_specific_field() {
        let landing = Form::from_value(&json!({
            "fields": { "contact": { "count": 1, "filled": false } },
            "captcha": false,
        }));
        assert_eq!(landing.next_field(), Some(SignInField::Contact));

        let code = Form::from_value(&json!({
            "fields": {
                "contact": { "count": 1, "filled": true },
                "code": { "count": 6, "filled": false },
            },
            "note": "We sent a code to m•••@example.com",
        }));
        assert_eq!(code.next_field(), Some(SignInField::Code));
        assert_eq!(code.code.map(|f| f.count), Some(6));
        assert_eq!(
            code.note.as_deref(),
            Some("We sent a code to m•••@example.com")
        );

        let password = Form::from_value(&json!({
            "fields": { "password": { "count": 1, "filled": false } },
        }));
        assert_eq!(password.next_field(), Some(SignInField::Password));

        let loading = Form::from_value(&json!({ "fields": {} }));
        assert_eq!(loading.next_field(), None);
    }

    #[test]
    fn keeps_page_lines_short() {
        let long = "x".repeat(500);
        let form = Form::from_value(&json!({ "fields": {}, "error": long, "note": "  " }));
        assert_eq!(form.error.map(|e| e.len()), Some(200));
        assert_eq!(form.note, None);
    }

    /// Signs in on a played muse.ai where the person cancels at the first
    /// question. Returns what was asked and how it ended.
    async fn cancelled_sign_in(
        page: impl FnMut(u32, Ask) -> Plays + Send + 'static,
    ) -> (Vec<SignInField>, MuseResult<()>, u32) {
        let (mut chrome, loads) = played_chrome(REMEMBERED, page);
        let mut asked = Vec::new();
        let result = drive(&mut chrome, &mut |ask: SignInAsk| {
            asked.push(ask.field);
            async { Ok(String::new()) }
        })
        .await;
        (
            asked,
            result,
            loads.load(std::sync::atomic::Ordering::SeqCst),
        )
    }

    #[tokio::test]
    async fn a_remembered_account_that_does_not_sign_in_leads_to_the_form() {
        // Pressed without effect; not offered even after a second load.
        for (one_tap, expected_loads) in [(true, 0), (false, 1)] {
            let mut form = false;
            let (asked, result, loads) = cancelled_sign_in(move |_, ask| {
                Plays::Value(match ask {
                    Ask::PressCard => json!("named"),
                    Ask::OtherAccount => {
                        form = true;
                        json!(true)
                    }
                    Ask::Form if form => json!({ "fields": { "contact": { "count": 1 } } }),
                    Ask::Form => json!({ "fields": {} }),
                    _ => card_page(one_tap),
                })
            })
            .await;
            assert_eq!(asked, [SignInField::Contact], "one-tap {one_tap}");
            assert!(result.unwrap_err().to_string().contains("cancelled"));
            assert_eq!(loads, expected_loads);
        }
    }

    #[tokio::test]
    async fn a_remembered_account_signs_in_without_a_question() {
        let (asked, result, _) = cancelled_sign_in(|_, ask| match ask {
            Ask::PressCard => Plays::Opens(json!("named"), SIGNED_IN),
            Ask::Form => Plays::Value(json!({ "fields": {} })),
            _ => Plays::Value(card_page(true)),
        })
        .await;
        assert!(result.is_ok() && asked.is_empty());
    }
}

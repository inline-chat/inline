//! What the muse.ai page shows, and pressing the remembered account's
//! one-tap "Log in" on it.
//!
//! This is the part muse.ai can break by changing its page, so each thing is
//! recognized in more than one way, and [`PageState::shape`] says in counts
//! what was there when none of them worked.

use std::fmt;

use serde_json::Value;

use super::{Chrome, page_value};

const LOGIN_MARKERS: [&str; 4] = ["Log in", "Enter your code", "Sign up", "Continue with"];
const CODE_MARKERS: [&str; 4] = [
    "Enter your code",
    "Enter the code",
    "confirmation code",
    "Password",
];

/// Reads what the page shows. The start of its text is only searched for the
/// markers above; it is never logged.
pub(super) const PAGE_STATE_JS: &str = r#"(() => {
  const text = document.body ? document.body.innerText.slice(0, 3000) : '';
  const html = document.documentElement ? document.documentElement.innerHTML : '';
  const label = b => (b.innerText || '').trim();
  const buttons = [...document.querySelectorAll('button,[role=button]')];
  const visible = el => el.getClientRects().length > 0;
  const inputs = [...document.querySelectorAll('input')].filter(visible);
  const code = el => el.autocomplete === 'one-time-code' || el.type === 'password' || el.maxLength === 1;
  return {
    text,
    complete: document.readyState === 'complete',
    english: /^en/i.test(document.documentElement ? document.documentElement.lang : ''),
    oneTap: /oneTapAvailable\\*"?\s*:\s*true/.test(html),
    buttons: buttons.length,
    named: buttons.filter(b => /^log in as /i.test(b.getAttribute('aria-label') || '')).length,
    logIn: buttons.filter(b => label(b) === 'Log in').length,
    other: buttons.filter(b => label(b) === 'Use another account').length,
    fields: inputs.filter(el => code(el) || ['email', 'tel'].includes(el.type)).length,
    codes: inputs.filter(code).length,
  };
})()"#;

/// Finds the remembered account's "Log in" and, when `press` is true, presses
/// it. The page has other "Log in" buttons; the account's own is labelled
/// "Log in as …". Without that label it is the one nearest to "Use another
/// account". Returns how it was found, or why it wasn't pressed.
const CARD_JS: &str = r#"((press) => {
  const label = b => (b.innerText || '').trim();
  const usable = b => !b.disabled && b.getAttribute('aria-disabled') !== 'true'
    && b.getClientRects().length > 0;
  const buttons = [...document.querySelectorAll('button,[role=button]')];
  const take = (found, how) => {
    if (found.length > 1) return 'several';
    if (!usable(found[0])) return 'disabled';
    if (press) found[0].click();
    return how;
  };
  const named = buttons.filter(b => /^log in as /i.test(b.getAttribute('aria-label') || ''));
  if (named.length) return take(named, 'named');
  const other = buttons.find(b => label(b) === 'Use another account');
  for (let box = other && other.parentElement; box; box = box.parentElement) {
    const near = buttons.filter(b => box.contains(b) && label(b) === 'Log in');
    if (near.length) return take(near, 'nearest');
  }
  return 'missing';
})"#;

/// Presses "Use another account", which leads to the sign-in form.
pub(super) const OTHER_ACCOUNT_JS: &str = r#"(() => {
  const other = [...document.querySelectorAll('button,[role=button]')]
    .find(b => (b.innerText || '').trim() === 'Use another account' && !b.disabled);
  if (!other) return false;
  other.click();
  return true;
})()"#;

/// How a press of the remembered account's "Log in" went.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Press {
    /// Found by its own label.
    Named,
    /// Its label is gone; found by its place on the card. Still works, but
    /// muse.ai has changed the page.
    Nearest,
    /// More than one account is remembered.
    Several,
    /// Found, but it can't be pressed yet.
    Disabled,
    /// Not found, or the page was navigating.
    Missing,
}

impl Press {
    fn from_value(value: Option<Value>) -> Self {
        match value.as_ref().and_then(Value::as_str) {
            Some("named") => Press::Named,
            Some("nearest") => Press::Nearest,
            Some("several") => Press::Several,
            Some("disabled") => Press::Disabled,
            _ => Press::Missing,
        }
    }

    /// For reports.
    pub(super) fn word(self) -> &'static str {
        match self {
            Press::Named => "named",
            Press::Nearest => "nearest",
            Press::Several => "several",
            Press::Disabled => "disabled",
            Press::Missing => "missing",
        }
    }

    /// Whether the button was found and can be pressed.
    pub(super) fn found(self) -> bool {
        matches!(self, Press::Named | Press::Nearest)
    }
}

/// Finds the remembered account's "Log in"; presses it when `press` is true.
pub(super) async fn press_card(chrome: &mut Chrome, press: bool) -> Press {
    Press::from_value(page_value(chrome, &script(press)).await)
}

pub(super) fn script(press: bool) -> String {
    format!("{CARD_JS}({press})")
}

/// Leaves the card for the sign-in form.
pub(super) async fn press_other_account(chrome: &mut Chrome) -> bool {
    page_value(chrome, OTHER_ACCOUNT_JS).await == Some(Value::Bool(true))
}

/// What the muse.ai page shows while no Muse link is open yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PageState {
    /// Still loading, or signed in and about to connect.
    Loading,
    /// Signed out, with the remembered account offered as a one-tap card.
    OneTap,
    /// Signed out; the sign-in screen asks for a code or password, or offers
    /// no one-tap.
    SignedOut,
    /// Muse's error page (for example from a region it does not serve).
    Unavailable,
}

impl PageState {
    pub(super) fn from_value(value: &Value) -> Self {
        let text = value.get("text").and_then(Value::as_str).unwrap_or("");
        if one_tap(value) && has_card(value) {
            PageState::OneTap
        } else if one_tap(value)
            || count(value, "fields") > 0
            || LOGIN_MARKERS.iter().any(|m| text.contains(m))
        {
            PageState::SignedOut
        } else if text.contains("Something went wrong") {
            PageState::Unavailable
        } else {
            PageState::Loading
        }
    }

    /// The page wants a code or password. Getting this wrong is costly: the
    /// bridge would press again on every try, and Muse emails a code each
    /// time. So the kind of field counts too, whatever the page's words.
    pub(super) fn asks_for_code(value: &Value) -> bool {
        let text = value.get("text").and_then(Value::as_str).unwrap_or("");
        count(value, "codes") > 0 || CODE_MARKERS.iter().any(|m| text.contains(m))
    }

    /// The page finished loading and has something on it, so not
    /// recognizing it isn't the network.
    pub(super) fn is_drawn(value: &Value) -> bool {
        flag(value, "complete") && count(value, "buttons") > 0
    }

    /// What the page had on it, in counts and yes/no (1/0) only.
    pub(super) fn shape(value: &Value) -> Shape {
        Shape {
            buttons: count(value, "buttons"),
            log_in: count(value, "logIn"),
            named: count(value, "named"),
            other: count(value, "other"),
            fields: count(value, "fields"),
            one_tap: one_tap(value),
            english: flag(value, "english"),
        }
    }
}

/// The remembered account is on the page.
pub(super) fn has_card(value: &Value) -> bool {
    count(value, "named") > 0 || (count(value, "logIn") > 0 && count(value, "other") > 0)
}

fn one_tap(value: &Value) -> bool {
    flag(value, "oneTap")
}

fn flag(value: &Value, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn count(value: &Value, key: &str) -> u64 {
    value.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// See [`PageState::shape`].
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Shape {
    buttons: u64,
    log_in: u64,
    named: u64,
    other: u64,
    fields: u64,
    one_tap: bool,
    english: bool,
}

impl fmt::Display for Shape {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "buttons {}, log-in {}, named {}, other-account {}, fields {}, one-tap {}, english {}",
            self.buttons,
            self.log_in,
            self.named,
            self.other,
            self.fields,
            u8::from(self.one_tap),
            u8::from(self.english)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn page(text: &str, one_tap: bool, named: u32, log_in: u32, other: u32) -> Value {
        json!({
            "text": text,
            "oneTap": one_tap,
            "named": named,
            "logIn": log_in,
            "other": other,
        })
    }

    #[test]
    fn classifies_sign_in_pages() {
        // The remembered-account chooser muse.ai shows once a session ends,
        // since December 2026 with a second "Log in" in the page's header.
        let chooser = page(
            "Log into Muse\nM\nMuse\nm***@example.com\nLog in\nUse another account",
            true,
            1,
            2,
            1,
        );
        assert_eq!(PageState::from_value(&chooser), PageState::OneTap);
        // Without the account's own label, or with a renamed second button.
        assert_eq!(
            PageState::from_value(&page("Log into Muse", true, 0, 1, 1)),
            PageState::OneTap
        );
        assert_eq!(
            PageState::from_value(&page("Log into Muse", true, 1, 0, 0)),
            PageState::OneTap
        );
        // Same chooser when Muse says one-tap is not available.
        let no_one_tap = page("Log into Muse\nLog in\nUse another account", false, 1, 2, 1);
        assert_eq!(PageState::from_value(&no_one_tap), PageState::SignedOut);
        assert!(has_card(&no_one_tap));
        let code = page("Enter your code", false, 0, 0, 0);
        assert_eq!(PageState::from_value(&code), PageState::SignedOut);
        assert!(PageState::asks_for_code(&code));
        assert!(!PageState::asks_for_code(&chooser));
        assert_eq!(
            PageState::from_value(&page("Something went wrong", false, 0, 0, 0)),
            PageState::Unavailable
        );
        assert_eq!(
            PageState::from_value(&page("Chats\nMuse", false, 0, 0, 0)),
            PageState::Loading
        );
        assert_eq!(PageState::from_value(&Value::Null), PageState::Loading);
    }

    #[test]
    fn knows_a_sign_in_page_whose_words_it_does_not() {
        // muse.ai is translated: only its one-tap flag or its fields show.
        let french = page("Connexion à Muse\nSe connecter", true, 0, 0, 0);
        assert_eq!(PageState::from_value(&french), PageState::SignedOut);
        let form = json!({ "text": "Connexion", "fields": 1 });
        assert_eq!(PageState::from_value(&form), PageState::SignedOut);
        assert!(!PageState::asks_for_code(&form));
        let code = json!({ "text": "Saisissez le", "fields": 6, "codes": 6 });
        assert_eq!(PageState::from_value(&code), PageState::SignedOut);
        assert!(PageState::asks_for_code(&code));
    }

    #[test]
    fn the_shape_holds_no_page_text() {
        let value = json!({
            "text": "m***@example.com",
            "buttons": 5, "logIn": 2, "named": 1, "other": 1, "fields": 0,
            "oneTap": true, "english": true,
        });
        assert_eq!(
            PageState::shape(&value).to_string(),
            "buttons 5, log-in 2, named 1, other-account 1, fields 0, one-tap 1, english 1"
        );
    }
}

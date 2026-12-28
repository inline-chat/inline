//! Reporting trouble with a network's sign-in.
//!
//! A bridge signs in through things its network can change any day: a page,
//! a cookie's name, another program's protocol. What stops working is logged
//! here, on `<bridge log target>::sign_in`. The bridge service reports every
//! warning on such a target and groups it by its words before the colon.

use std::fmt::Display;
use std::sync::Mutex;

/// Logs sign-in trouble for the bridge service to report, once until it
/// changes or clears: sign-ins are retried for as long as they fail.
#[derive(Debug)]
pub struct SignInTrouble {
    target: &'static str,
    last: Mutex<Option<&'static str>>,
}

impl SignInTrouble {
    /// `target` is the bridge's log target followed by `::sign_in`.
    pub const fn new(target: &'static str) -> Self {
        Self {
            target,
            last: Mutex::new(None),
        }
    }

    /// Something went wrong. `what` is at most six plain words without
    /// punctuation; `detail` is counts and yes/no only. Neither may hold page
    /// text, a name, an address, a cookie or a token.
    pub fn note(&self, what: &'static str, detail: impl Display) {
        debug_assert!(
            what.split(' ').count() <= 6
                && what
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || matches!(b, b' ' | b'-')),
            "not a report code: {what}"
        );
        let last = self.last.lock().expect("sign-in lock").replace(what);
        let level = if last == Some(what) {
            log::Level::Debug
        } else {
            log::Level::Warn
        };
        log::log!(target: self.target, level, "{what}: {detail}");
    }

    /// The sign-in works.
    pub fn clear(&self) {
        *self.last.lock().expect("sign-in lock") = None;
    }
}

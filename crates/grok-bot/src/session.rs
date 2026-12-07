//! The owner's grok.com session: only the `sso` cookie, which is all the
//! Grok Bot socket needs. Stored owner-only (0600) beside the bridge's other
//! state; never logged.

use std::fmt;
use std::path::Path;

use serde_json::Value;

use crate::error::{GrokError, GrokResult};

/// Name of the session cookie on grok.com.
pub const SESSION_COOKIE: &str = "sso";

/// A signed-in grok.com session.
#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Session {
    sso: String,
}

impl fmt::Debug for Session {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Session(…)")
    }
}

impl Session {
    /// Wraps a cookie value.
    pub fn new(sso: impl Into<String>) -> GrokResult<Self> {
        let sso = sso.into();
        let valid = !sso.is_empty()
            && sso.len() < 8192
            && sso.bytes().all(|b| b.is_ascii_graphic() && b != b';');
        if !valid {
            return Err(GrokError::NeedsLogin(
                "the saved session is malformed".into(),
            ));
        }
        Ok(Self { sso })
    }

    /// Finds the grok.com `sso` cookie in CDP `Network.Cookie` JSON (an
    /// array of cookies, as DevTools exports them).
    pub fn from_cookie_json(text: &str) -> GrokResult<Self> {
        let cookies: Vec<Value> = serde_json::from_str(text)
            .map_err(|_| GrokError::NeedsLogin("not DevTools cookie JSON".into()))?;
        Self::from_cookies(&cookies)
    }

    /// Finds the grok.com `sso` cookie in a list of CDP cookies.
    pub fn from_cookies(cookies: &[Value]) -> GrokResult<Self> {
        let value = cookies
            .iter()
            .find(|c| {
                c.get("name").and_then(Value::as_str) == Some(SESSION_COOKIE)
                    && c.get("domain")
                        .and_then(Value::as_str)
                        .is_some_and(|d| d.trim_start_matches('.') == "grok.com")
            })
            .and_then(|c| c.get("value").and_then(Value::as_str))
            .ok_or_else(|| GrokError::NeedsLogin("no grok.com session cookie".into()))?;
        Self::new(value)
    }

    /// The cookie value, for the bridge's own Chrome profile only.
    pub(crate) fn cookie_value(&self) -> &str {
        &self.sso
    }

    /// Loads a saved session; `Ok(None)` when there is none.
    pub fn load(path: &Path) -> GrokResult<Option<Self>> {
        match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str::<Session>(&text)
                .map_err(|_| GrokError::NeedsLogin("the saved session is unreadable".into()))
                .and_then(|s| Session::new(s.sso))
                .map(Some),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err(GrokError::NeedsLogin(
                "the saved session is unreadable".into(),
            )),
        }
    }

    /// Saves owner-only, replacing the file atomically.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("tmp");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&serde_json::to_vec(self)?)?;
        file.sync_all()?;
        std::fs::rename(tmp, path)
    }

    pub(crate) fn cookie_header(&self) -> String {
        format!("{SESSION_COOKIE}={}", self.sso)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn picks_the_grok_sso_cookie_only() {
        let json = r#"[
            {"name":"sso","value":"x-ai","domain":".x.ai"},
            {"name":"sso-rw","value":"rw","domain":".grok.com"},
            {"name":"sso","value":"abc.def.ghi","domain":".grok.com"}
        ]"#;
        let session = Session::from_cookie_json(json).unwrap();
        assert_eq!(session.cookie_header(), "sso=abc.def.ghi");
        assert_eq!(format!("{session:?}"), "Session(…)");
    }

    #[test]
    fn rejects_missing_or_unsafe_values() {
        assert!(Session::from_cookie_json("[]").unwrap_err().is_auth());
        assert!(Session::new("a;b").is_err());
        assert!(Session::new("").is_err());
    }

    #[test]
    fn round_trips_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("grok-session-{}", uuid::Uuid::new_v4()));
        let path = dir.join("session.json");
        assert!(Session::load(&path).unwrap().is_none());
        let session = Session::new("v1.token").unwrap();
        session.save(&path).unwrap();
        assert_eq!(Session::load(&path).unwrap(), Some(session));
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

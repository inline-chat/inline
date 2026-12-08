use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use inline_protocol::proto;

#[derive(Debug, Error)]
pub enum StateError {
    #[error("io error: {0}")]
    Io(#[from] io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LocalState {
    pub current_user: Option<proto::User>,
    pub api_base_url: Option<String>,
    pub updated_at: Option<i64>,
    pub release_manifest_url: Option<String>,
    // Used to throttle update checks even if the process exits before the check finishes.
    pub last_update_attempt_at: Option<i64>,
    pub last_update_check_at: Option<i64>,
    pub last_update_notified_version: Option<String>,
    pub last_seen_release_version: Option<String>,
    pub update_channel: Option<crate::update::UpdateChannel>,
}

#[derive(Clone)]
pub struct LocalDb {
    path: PathBuf,
    api_base_url: String,
}

impl LocalDb {
    pub fn new(path: PathBuf, api_base_url: String) -> Self {
        Self { path, api_base_url }
    }

    pub fn load(&self) -> Result<LocalState, StateError> {
        let contents = match fs::read_to_string(&self.path) {
            Ok(contents) => contents,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(LocalState::default()),
            Err(err) => return Err(StateError::Io(err)),
        };
        // Cached state only: a damaged file reads as empty, so the next
        // sign-in or `inline me` rewrites it instead of every command failing.
        let Ok(state) = serde_json::from_str::<LocalState>(&contents) else {
            return Ok(LocalState::default());
        };
        if state
            .api_base_url
            .as_deref()
            .is_some_and(|api_base_url| api_base_url != self.api_base_url)
        {
            return Ok(LocalState::default());
        }
        Ok(state)
    }

    pub fn save(&self, state: &LocalState) -> Result<(), StateError> {
        if let Some(parent) = self.path.parent() {
            ensure_dir(parent)?;
        }
        let payload = serde_json::to_string_pretty(state)?;
        // Written beside the file and renamed over it, so a crash or a
        // concurrent reader never sees a truncated file.
        let parent = self
            .path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let mut file = tempfile::NamedTempFile::new_in(parent)?;
        io::Write::write_all(&mut file, payload.as_bytes())?;
        set_file_permissions(file.path(), 0o600)?;
        file.persist(&self.path).map_err(|error| error.error)?;
        Ok(())
    }

    pub fn set_current_user(&self, user: proto::User) -> Result<(), StateError> {
        let mut state = self.load()?;
        state.current_user = Some(user);
        state.api_base_url = Some(self.api_base_url.clone());
        state.updated_at = Some(current_epoch_seconds() as i64);
        self.save(&state)
    }

    pub fn clear_current_user(&self) -> Result<(), StateError> {
        let mut state = self.load()?;
        state.current_user = None;
        state.api_base_url = Some(self.api_base_url.clone());
        state.updated_at = Some(current_epoch_seconds() as i64);
        self.save(&state)
    }
}

fn ensure_dir(path: &Path) -> Result<(), io::Error> {
    fs::create_dir_all(path)?;
    set_dir_permissions(path, 0o700)?;
    Ok(())
}

fn current_epoch_seconds() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(unix)]
fn set_file_permissions(path: &Path, mode: u32) -> Result<(), io::Error> {
    use std::os::unix::fs::PermissionsExt;
    let perm = fs::Permissions::from_mode(mode);
    fs::set_permissions(path, perm)
}

#[cfg(unix)]
fn set_dir_permissions(path: &Path, mode: u32) -> Result<(), io::Error> {
    use std::os::unix::fs::PermissionsExt;
    let perm = fs::Permissions::from_mode(mode);
    fs::set_permissions(path, perm)
}

#[cfg(not(unix))]
fn set_file_permissions(_path: &Path, _mode: u32) -> Result<(), io::Error> {
    Ok(())
}

#[cfg(not(unix))]
fn set_dir_permissions(_path: &Path, _mode: u32) -> Result<(), io::Error> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn damaged_state_reads_as_empty_and_save_replaces_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        fs::write(&path, b"{\"currentUser\": {\"id\"").unwrap();
        let store = LocalDb::new(path.clone(), "https://api.example".to_owned());
        let state = store.load().unwrap();
        assert!(state.current_user.is_none());

        store.save(&LocalState::default()).unwrap();
        let saved = fs::read_to_string(&path).unwrap();
        assert!(serde_json::from_str::<LocalState>(&saved).is_ok());
        let leftovers = fs::read_dir(dir.path()).unwrap().count();
        assert_eq!(leftovers, 1, "no temporary file is left behind");
    }
}

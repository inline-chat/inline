//! When the bridge may press the remembered account's "Log in" by itself.
//!
//! Muse can answer a press with a code page, and then emails the owner a
//! code. A page the bridge doesn't recognize could hide that, so presses that
//! lead nowhere are limited whatever the page showed. Kept beside the profile,
//! so a restart doesn't start over.

use std::path::{Path, PathBuf};
use std::time::Duration;

use super::{LOG, age, beside_profile};

/// Tries in a row that may lead nowhere before they are spaced out.
const QUICK_TRIES: u32 = 3;
/// How long after its last try the bridge tries again then.
const TRY_EVERY: Duration = Duration::from_secs(6 * 60 * 60);

pub(super) struct PressLimit {
    /// Muse asked for a code: no more presses until someone signs in.
    needs_code: PathBuf,
    /// How many tries pressed the button since the last session.
    tries: PathBuf,
}

impl PressLimit {
    pub(super) fn new(profile: &Path) -> Self {
        Self {
            needs_code: beside_profile(profile, ".one-tap-needs-code"),
            tries: beside_profile(profile, ".one-tap-tries"),
        }
    }

    fn tries(&self) -> u32 {
        std::fs::read_to_string(&self.tries)
            .ok()
            .and_then(|n| n.trim().parse().ok())
            .unwrap_or(0)
    }

    /// Whether a try may press the button now.
    pub(super) fn allows(&self) -> bool {
        !self.needs_code.exists()
            && (self.tries() < QUICK_TRIES || age(&self.tries).is_none_or(|age| age >= TRY_EVERY))
    }

    /// A try pressed the button. Counted before anyone knows what comes of it.
    pub(super) fn pressed(&self) {
        let tries = self.tries().saturating_add(1);
        if let Err(error) = std::fs::write(&self.tries, tries.to_string()) {
            log::warn!(target: LOG, "muse: could not count a sign-in try: {error}");
        }
    }

    /// Muse asked for a code.
    pub(super) fn needs_code(&self) {
        let _ = std::fs::write(&self.needs_code, b"");
    }

    /// There is a session again.
    pub(super) fn clear(&self) {
        let _ = std::fs::remove_file(&self.needs_code);
        let _ = std::fs::remove_file(&self.tries);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn presses_that_lead_nowhere_are_spaced_out() {
        let dir = std::env::temp_dir().join(format!("inline-muse-presses-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let limit = || PressLimit::new(&dir.join("chrome-profile"));
        for _ in 0..QUICK_TRIES {
            assert!(limit().allows());
            limit().pressed();
        }
        assert!(!limit().allows(), "also after a restart");
        // One more after the wait, not three.
        let last = std::fs::File::options()
            .write(true)
            .open(limit().tries)
            .unwrap();
        last.set_modified(std::time::SystemTime::now() - TRY_EVERY)
            .unwrap();
        assert!(limit().allows());
        limit().pressed();
        assert!(!limit().allows());
        limit().clear();
        assert!(limit().allows());
        // A code page ends it at once.
        limit().needs_code();
        assert!(!limit().allows());
        limit().clear();
        assert!(limit().allows());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

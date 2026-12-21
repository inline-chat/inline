//! Stand-in for the Muse bridge in builds without the `muse` feature: the
//! provider is still recognized, but setting it up or running it explains
//! that this build doesn't include it.

use std::path::{Path, PathBuf};

pub(crate) const MUSE_PROVIDER_ID: &str = "muse";
pub(crate) const MUSE_DISPLAY_NAME: &str = "Muse";
pub(crate) const UNAVAILABLE: &str =
    "this build of inline doesn't include the Muse bridge (build with `--features muse`)";

// Filled by `inline setup muse`; only Muse builds read it.
#[allow(dead_code)]
#[derive(Clone, Debug, Default)]
pub(crate) struct MuseLocalSettings {
    pub(crate) socks5: Option<String>,
    pub(crate) chrome: Option<PathBuf>,
}

// Nothing is saved without Muse, so re-running setup starts from the flags alone.
pub(crate) fn load_settings() -> MuseLocalSettings {
    MuseLocalSettings::default()
}

// Setup fails with UNAVAILABLE before the proxy is used.
pub(crate) fn normalize_socks5(_value: &str) -> Result<String, String> {
    Err(UNAVAILABLE.to_owned())
}

pub(crate) fn runtime_executable() -> Result<PathBuf, String> {
    Err(UNAVAILABLE.to_owned())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum MuseSignIn {
    None,
}

impl MuseSignIn {
    pub(crate) fn choose(_interactive: bool, _force_terminal: bool, _remote: bool) -> Self {
        MuseSignIn::None
    }
}

pub(crate) async fn prepare(
    _settings: &MuseLocalSettings,
    _import_cookies: Option<&Path>,
    _sign_in: MuseSignIn,
) -> Result<String, String> {
    Err(UNAVAILABLE.to_owned())
}

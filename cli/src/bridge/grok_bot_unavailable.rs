//! Stand-in for the Grok Bot bridge in builds without the `grokbot`
//! feature: the provider is still recognized, but setting it up or running
//! it explains that this build doesn't include it.

use std::path::{Path, PathBuf};

pub(crate) const GROKBOT_PROVIDER_ID: &str = "grokbot";
pub(crate) const GROKBOT_DISPLAY_NAME: &str = "Grok Bot";
pub(crate) const UNAVAILABLE: &str = "this build of inline was made without the Grok Bot bridge (its `grokbot` feature is on by default)";

// Filled by `inline setup grok-bot`; only Grok Bot builds read it.
#[allow(dead_code)]
#[derive(Clone, Debug, Default)]
pub(crate) struct GrokBotLocalSettings {
    pub(crate) chrome: Option<PathBuf>,
}

pub(crate) fn runtime_executable() -> Result<PathBuf, String> {
    Err(UNAVAILABLE.to_owned())
}

pub(crate) async fn prepare(
    _settings: &GrokBotLocalSettings,
    _import_cookies: Option<&Path>,
    _allow_window: bool,
) -> Result<String, String> {
    Err(UNAVAILABLE.to_owned())
}

pub(crate) fn extra_bot_user_ids(_state_dir: &Path) -> Vec<i64> {
    Vec::new()
}

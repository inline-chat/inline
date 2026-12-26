//! Codex for Inline's local agent bridge, over `codex app-server`.

pub mod harness;
mod peer;
mod process;
mod protocol;
mod runtime_discovery;

pub use process::{
    CodexLaunchConfig, CodexLaunchError, CodexVersionPolicy, CodexVersionProbe,
    is_compatible_codex_version, parse_codex_version, should_scrub_codex_environment_name,
};
pub use runtime_discovery::{
    CodexRuntime, CodexRuntimeAttempt, CodexRuntimeDiscoveryConfig, CodexRuntimeDiscoveryError,
    CodexRuntimeFailure, CodexRuntimeSource, chatgpt_codex_executables_in, codex_command_for,
    discover_codex_turn_runtime, discover_codex_turn_runtime_in_paths,
    moved_chatgpt_codex_executable,
};

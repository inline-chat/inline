//! Launch jobs left by earlier bridge installs that can only crash-loop.
//!
//! Installs from before the update supervisor (0.7.17) never update
//! themselves. When their account folder is removed, or another label now
//! runs the same account, launchd restarts them every ten seconds forever.
//! The current bridge retires such a job: it unloads it and moves its plist
//! into the account folder, so nothing is deleted.

use std::fs;
use std::path::{Path, PathBuf};

use super::super::BridgePaths;

const LABEL_PREFIX: &str = "chat.inline.agent-bridge";
const DEV_LABEL_PREFIX: &str = "chat.inline.agent-bridge.dev.";

/// Why a sibling bridge launch job is stale, or `None` to leave it alone.
/// Only jobs with proof they cannot run correctly qualify, so a separate
/// healthy install (another data folder, a dev build, even one sharing the
/// release config) is never touched.
pub(super) fn stale_reason(
    own_label: &str,
    own_config: &Path,
    label: &str,
    arguments: &[String],
) -> Option<&'static str> {
    if label == own_label || !label.starts_with(LABEL_PREFIX) {
        return None;
    }
    let program = arguments.first()?;
    if !Path::new(program).is_file() {
        return Some("its program no longer exists");
    }
    let config = arguments
        .iter()
        .position(|argument| argument == "--config")
        .and_then(|index| arguments.get(index + 1))?;
    let config = Path::new(config);
    if !config.is_file() {
        return Some("its account configuration was removed");
    }
    // A debug build pointed at the release data folder shares its config on
    // purpose; the dev and release jobs are separate installs, not leftovers.
    if label.starts_with(DEV_LABEL_PREFIX) != own_label.starts_with(DEV_LABEL_PREFIX) {
        return None;
    }
    let same_account = match (fs::canonicalize(config), fs::canonicalize(own_config)) {
        (Ok(config), Ok(own)) => config == own,
        _ => false,
    };
    same_account.then_some("it runs this account under another label")
}

#[derive(serde::Deserialize)]
struct LaunchJob {
    #[serde(rename = "Label")]
    label: String,
    #[serde(rename = "ProgramArguments", default)]
    program_arguments: Vec<String>,
}

fn read_launch_job(plist: &Path) -> Option<LaunchJob> {
    let output = std::process::Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(plist)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}

/// Unloads and sets aside every stale sibling bridge launch job; returns the
/// labels it retired. Failures leave a job as it was.
pub(in crate::bridge) fn retire(paths: &BridgePaths, own_label: &str) -> Vec<String> {
    let Ok(own_plist) = super::service_definition_path(own_label) else {
        return Vec::new();
    };
    let Some(directory) = own_plist.parent() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(directory) else {
        return Vec::new();
    };
    let mut retired = Vec::new();
    for entry in entries.flatten() {
        let plist = entry.path();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(LABEL_PREFIX) || !name.ends_with(".plist") {
            continue;
        }
        let Some(job) = read_launch_job(&plist) else {
            continue;
        };
        let Some(reason) =
            stale_reason(own_label, &paths.config, &job.label, &job.program_arguments)
        else {
            continue;
        };
        match retire_job(paths, &plist, &job.label) {
            Ok(destination) => {
                eprintln!(
                    "Retired the stale bridge launch job {} because {reason}; its definition is kept at {}.",
                    job.label,
                    destination.display()
                );
                retired.push(job.label);
            }
            Err(error) => eprintln!(
                "Could not retire the stale bridge launch job {}: {}",
                job.label,
                super::super::safe_diagnostic(&error.to_string())
            ),
        }
    }
    retired
}

fn retire_job(paths: &BridgePaths, plist: &Path, label: &str) -> std::io::Result<PathBuf> {
    let domain = super::launchd_domain()?;
    super::unload_launch_agent(&domain, label)?;
    let directory = paths.root.join("retired-launch-agents");
    fs::create_dir_all(&directory)?;
    let destination = directory.join(plist.file_name().unwrap_or_default());
    fs::rename(plist, &destination)?;
    Ok(destination)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arguments(program: &Path, config: &Path) -> Vec<String> {
        vec![
            program.display().to_string(),
            "bridge".into(),
            "run".into(),
            "--config".into(),
            config.display().to_string(),
        ]
    }

    #[test]
    fn only_provably_broken_sibling_jobs_are_stale() {
        let directory = tempfile::tempdir().unwrap();
        let program = directory.path().join("inline");
        let own_config = directory.path().join("own.json");
        let other_config = directory.path().join("other.json");
        for file in [&program, &own_config, &other_config] {
            fs::write(file, b"x").unwrap();
        }
        let own = "chat.inline.agent-bridge.1600";
        let missing = directory.path().join("missing");

        // The job this install owns, and unrelated jobs, are never stale.
        assert_eq!(
            stale_reason(own, &own_config, own, &arguments(&missing, &missing)),
            None
        );
        assert_eq!(
            stale_reason(
                own,
                &own_config,
                "chat.inline.dev.grokbot",
                &arguments(&missing, &missing)
            ),
            None
        );
        // A healthy separate install (Muse alpha's dev label) is left alone.
        assert_eq!(
            stale_reason(
                own,
                &own_config,
                "chat.inline.agent-bridge.dev.1600",
                &arguments(&program, &other_config)
            ),
            None
        );
        assert_eq!(
            stale_reason(
                own,
                &own_config,
                "chat.inline.agent-bridge.7",
                &arguments(&missing, &other_config)
            ),
            Some("its program no longer exists")
        );
        assert_eq!(
            stale_reason(
                own,
                &own_config,
                "chat.inline.agent-bridge.7",
                &arguments(&program, &missing)
            ),
            Some("its account configuration was removed")
        );
        assert_eq!(
            stale_reason(
                own,
                &own_config,
                "chat.inline.agent-bridge.0a1b2c3d.1600",
                &arguments(&program, &own_config)
            ),
            Some("it runs this account under another label")
        );
        // A debug build using the release data folder is not a duplicate,
        // from either side.
        let dev = "chat.inline.agent-bridge.dev.0a1b2c3d.1600";
        assert_eq!(
            stale_reason(own, &own_config, dev, &arguments(&program, &own_config)),
            None
        );
        assert_eq!(
            stale_reason(dev, &own_config, own, &arguments(&program, &own_config)),
            None
        );
        assert_eq!(
            stale_reason(
                dev,
                &own_config,
                "chat.inline.agent-bridge.dev.1600",
                &arguments(&program, &own_config)
            ),
            Some("it runs this account under another label")
        );
    }
}

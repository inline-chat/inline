//! The owner's login-shell PATH for the background bridge.
//!
//! launchd and systemd start the bridge with the PATH saved at setup. When
//! setup ran from Inline for Mac, or before the owner installed another tool,
//! that PATH can miss the folders agents need (`/opt/homebrew/bin`, a version
//! manager's `node`, `~/.local/bin`). Each time the service starts, the
//! supervisor asks the owner's login shell for its PATH, the same way a
//! terminal would get it, and appends any folders the saved PATH lacks. The
//! saved folders stay first, so tools setup verified resolve as before.

use std::ffi::{OsStr, OsString};
use std::io::Read;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

const MARKER: &str = "__INLINE_LOGIN_PATH__";
/// Shell startup files can be slow; past this the saved PATH is used as is.
const SHELL_TIMEOUT: Duration = Duration::from_secs(8);

/// PATH for the bridge runtime: the saved PATH plus the login shell's extra
/// folders. Computed once per supervisor process.
pub(super) fn service_child_path() -> Option<&'static OsString> {
    // Supervisor tests launch runtimes too; they must not run the developer's shell.
    if cfg!(test) {
        return None;
    }
    static PATH: OnceLock<Option<OsString>> = OnceLock::new();
    PATH.get_or_init(|| {
        let saved = std::env::var_os("PATH").unwrap_or_default();
        let login = login_shell_path()?;
        merge_search_paths(&saved, &login)
    })
    .as_ref()
}

fn login_shell_path() -> Option<OsString> {
    let shell = std::env::var_os("SHELL")
        .filter(|shell| PathBuf::from(shell).is_absolute())
        .unwrap_or_else(|| OsString::from(default_shell()));
    // `env` prints the exported environment the same way in every shell,
    // including fish, whose "$PATH" would join folders with spaces.
    let script = format!("printf '%s\\n' {MARKER}; /usr/bin/env; printf '%s\\n' {MARKER}");
    let mut child = Command::new(&shell)
        .args(["-i", "-l", "-c", &script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + SHELL_TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                log::warn!("login shell PATH lookup timed out; using the saved PATH");
                return None;
            }
        }
    }
    let mut output = Vec::new();
    child.stdout.take()?.read_to_end(&mut output).ok()?;
    parse_login_path(&output)
}

fn default_shell() -> &'static str {
    if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/sh"
    }
}

/// Finds `PATH=` in the `env` output between the markers, ignoring anything
/// the owner's startup files print around it.
fn parse_login_path(output: &[u8]) -> Option<OsString> {
    let text = String::from_utf8_lossy(output);
    let mut lines = text.lines();
    lines.by_ref().find(|line| line.trim() == MARKER)?;
    lines
        .take_while(|line| line.trim() != MARKER)
        .find_map(|line| line.strip_prefix("PATH="))
        .filter(|path| !path.is_empty())
        .map(OsString::from)
}

/// `saved` first, then the folders of `extra` that it lacks. None when nothing
/// would change.
fn merge_search_paths(saved: &OsStr, extra: &OsStr) -> Option<OsString> {
    let mut folders = std::env::split_paths(saved)
        .filter(|folder| !folder.as_os_str().is_empty())
        .collect::<Vec<_>>();
    let before = folders.len();
    for folder in std::env::split_paths(extra) {
        if folder.is_absolute() && !folders.contains(&folder) {
            folders.push(folder);
        }
    }
    if folders.len() == before {
        return None;
    }
    std::env::join_paths(folders).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_path_between_markers_and_ignores_startup_noise() {
        let output = format!(
            "Welcome back!\n{MARKER}\nHOME=/Users/mo\nPATH=/opt/homebrew/bin:/usr/bin\nSHELL=/bin/zsh\n{MARKER}\nbye\n"
        );
        assert_eq!(
            parse_login_path(output.as_bytes()),
            Some(OsString::from("/opt/homebrew/bin:/usr/bin"))
        );
        // A PATH printed outside the markers is not the shell's environment.
        let output = format!("PATH=/evil\n{MARKER}\nHOME=/Users/mo\n{MARKER}\n");
        assert_eq!(parse_login_path(output.as_bytes()), None);
        assert_eq!(parse_login_path(b"PATH=/usr/bin\n"), None);
    }

    #[test]
    fn keeps_saved_folders_first_and_appends_new_absolute_ones() {
        let merged = merge_search_paths(
            OsStr::new("/usr/bin:/bin"),
            OsStr::new("/opt/homebrew/bin:/usr/bin:relative:/Users/mo/.local/bin"),
        );
        assert_eq!(
            merged,
            Some(OsString::from(
                "/usr/bin:/bin:/opt/homebrew/bin:/Users/mo/.local/bin"
            ))
        );
        assert_eq!(
            merge_search_paths(OsStr::new("/usr/bin:/bin"), OsStr::new("/bin:/usr/bin")),
            None
        );
    }

    #[cfg(unix)]
    #[test]
    fn asks_a_real_shell_for_its_environment() {
        let output = Command::new("/bin/sh")
            .args([
                "-c",
                &format!("printf '%s\\n' {MARKER}; /usr/bin/env; printf '%s\\n' {MARKER}"),
            ])
            .env("PATH", "/usr/bin:/bin:/opt/test-tools/bin")
            .output()
            .unwrap();
        assert_eq!(
            parse_login_path(&output.stdout),
            Some(OsString::from("/usr/bin:/bin:/opt/test-tools/bin"))
        );
    }
}

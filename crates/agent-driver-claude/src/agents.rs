//! Live Claude Code sessions on this machine (`claude agents --json`), for
//! telling whether a session is held by another client.

use std::time::Duration;

use serde::Deserialize;

use crate::options::CommandSpec;

/// One live session as `claude agents --json` reports it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct LiveSession {
    pub pid: Option<u32>,
    pub cwd: Option<String>,
    /// `interactive` (a terminal, the desktop app or an SDK host) or
    /// `background` (`claude --bg`).
    pub kind: String,
    pub session_id: String,
    pub name: Option<String>,
    /// `busy` or `idle`, when reported.
    pub status: Option<String>,
    pub started_at: Option<u64>,
}

/// Lists live sessions. `spec` supplies the program and environment of a
/// normal launch; its arguments are replaced.
pub async fn list_live_sessions(
    spec: &CommandSpec,
    include_completed: bool,
    timeout: Duration,
) -> std::io::Result<Vec<LiveSession>> {
    let mut command = tokio::process::Command::new(&spec.program);
    command
        .args(["agents", "--json"])
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    if include_completed {
        command.arg("--all");
    }
    for name in &spec.env_remove {
        command.env_remove(name);
    }
    for (name, value) in &spec.env_set {
        command.env(name, value);
    }
    let output = tokio::time::timeout(timeout, command.output())
        .await
        .map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "claude agents --json timed out",
            )
        })??;
    if !output.status.success() {
        return Err(std::io::Error::other(format!(
            "claude agents --json failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    parse_live_sessions(&output.stdout)
}

pub fn parse_live_sessions(stdout: &[u8]) -> std::io::Result<Vec<LiveSession>> {
    serde_json::from_slice(stdout)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))
}

/// The live session holding `session_id`, ignoring processes this bridge
/// owns.
pub fn holder<'a>(
    sessions: &'a [LiveSession],
    session_id: &str,
    own_pids: &[u32],
) -> Option<&'a LiveSession> {
    sessions.iter().find(|session| {
        session.session_id == session_id && !session.pid.is_some_and(|pid| own_pids.contains(&pid))
    })
}

/// Whether a live session is waiting for input rather than working on a turn.
pub fn is_idle(session: &LiveSession) -> bool {
    session.status.as_deref() == Some("idle")
}

/// Whether `pid` is a Claude Code process that Claude's desktop app runs for
/// one of its Code sessions. The app keeps its own copy of Claude Code under
/// its Application Support folder and starts each one through a helper
/// inside Claude.app.
pub fn is_desktop_app(pid: u32) -> bool {
    #[cfg(target_os = "macos")]
    {
        let Some((parent, path)) = parent_and_path(pid) else {
            return false;
        };
        is_app_cli_path(&path)
            || parent_and_path(parent).is_some_and(|(_, parent)| is_app_helper_path(&parent))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = pid;
        false
    }
}

// Only macOS looks processes up; the tests run everywhere.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_app_cli_path(path: &str) -> bool {
    path.contains("/Library/Application Support/Claude/claude-code")
}

// Only macOS looks processes up; the tests run everywhere.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_app_helper_path(path: &str) -> bool {
    path.contains("/Claude.app/Contents/")
}

/// `ps` reports the parent pid and the executable's full path (macOS prints
/// the path for `comm`).
#[cfg(target_os = "macos")]
fn parent_and_path(pid: u32) -> Option<(u32, String)> {
    let output = std::process::Command::new("/bin/ps")
        .args(["-o", "ppid=,comm=", "-p", &pid.to_string()])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    parse_parent_and_path(&String::from_utf8_lossy(&output.stdout))
}

// Only macOS looks processes up; the tests run everywhere.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_parent_and_path(line: &str) -> Option<(u32, String)> {
    let line = line.trim();
    let (parent, path) = line.split_once(char::is_whitespace)?;
    Some((parent.parse().ok()?, path.trim().to_owned()))
}

/// Asks another client's Claude Code process to end, as Claude's desktop app
/// does when it puts an idle session away (SIGTERM; the app reads that exit
/// as an interruption, shows no error, and starts the session again from its
/// transcript). `true` once the process is gone within `wait`.
pub async fn stop_process(pid: u32, wait: Duration) -> bool {
    #[cfg(unix)]
    {
        let pid = pid as libc::pid_t;
        if pid <= 1 {
            return false;
        }
        // SAFETY: plain signal delivery to one process; no memory is shared.
        if unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
            return unsafe { libc::kill(pid, 0) } != 0;
        }
        let deadline = tokio::time::Instant::now() + wait;
        while tokio::time::Instant::now() < deadline {
            // SAFETY: signal 0 only checks the process exists.
            if unsafe { libc::kill(pid, 0) } != 0 {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, wait);
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_agents_json_and_skips_own_processes() {
        let stdout = br#"[
          {"pid": 31528, "cwd": "/w", "kind": "interactive", "startedAt": 1793011861063,
           "sessionId": "9ecd1140-f695-46b9-aac5-5b7fe7aedd9a", "name": "hermes", "status": "busy"},
          {"pid": 4000, "cwd": "/w", "kind": "background", "sessionId": "s2", "future": true}
        ]"#;
        let sessions = parse_live_sessions(stdout).unwrap();
        assert_eq!(sessions.len(), 2);
        assert_eq!(sessions[0].status.as_deref(), Some("busy"));
        assert_eq!(sessions[1].kind, "background");
        assert!(holder(&sessions, "9ecd1140-f695-46b9-aac5-5b7fe7aedd9a", &[]).is_some());
        assert!(holder(&sessions, "9ecd1140-f695-46b9-aac5-5b7fe7aedd9a", &[31528]).is_none());
        assert!(holder(&sessions, "missing", &[]).is_none());
    }

    #[test]
    fn tells_the_desktop_apps_claude_code_from_others() {
        assert!(is_app_cli_path(
            "/Users/mo/Library/Application Support/Claude/claude-code-fixed/a/claude.app/Contents/MacOS/claude"
        ));
        assert!(!is_app_cli_path(
            "/Users/mo/.local/share/claude/versions/2.1.332"
        ));
        assert!(is_app_helper_path(
            "/Applications/Claude.app/Contents/Helpers/disclaimer"
        ));
        assert!(!is_app_helper_path("/bin/zsh"));
        assert_eq!(
            parse_parent_and_path(" 67147 /Applications/Claude.app/Contents/Helpers/disclaimer\n"),
            Some((
                67147,
                "/Applications/Claude.app/Contents/Helpers/disclaimer".to_owned()
            ))
        );
        assert_eq!(
            parse_parent_and_path("1 /Users/mo/Library/Application Support/Claude/claude"),
            Some((
                1,
                "/Users/mo/Library/Application Support/Claude/claude".to_owned()
            ))
        );
        assert_eq!(parse_parent_and_path(""), None);
    }

    #[test]
    fn idle_only_when_reported_idle() {
        let mut session = LiveSession::default();
        assert!(!is_idle(&session));
        session.status = Some("busy".into());
        assert!(!is_idle(&session));
        session.status = Some("idle".into());
        assert!(is_idle(&session));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn stops_a_process_that_ends_on_sigterm() {
        let mut child = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let pid = child.id();
        // Its parent reaps it, as Claude's app reaps its own copies.
        let reaped = std::thread::spawn(move || child.wait().unwrap());
        assert!(stop_process(pid, Duration::from_secs(5)).await);
        assert!(!reaped.join().unwrap().success());
    }
}

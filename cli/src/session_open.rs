//! `inline sessions open`: opens a Claude Code or Codex session from this
//! machine in an Inline thread, so it can be followed and continued from a
//! phone. The bridge on this machine does the work: the command sends the
//! session's resume line to the agent's bot DM as the owner, exactly as if
//! they had pasted it, and waits for the bot's answer with the thread link.
//! With `--current` it names the session it runs inside.

use clap::ValueEnum;

/// The agents whose sessions the bridge can open.
#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub(crate) enum SessionAgent {
    Claude,
    Codex,
}

impl SessionAgent {
    /// The bridge's provider id for this agent.
    pub(crate) fn provider_id(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }

    pub(crate) fn product(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Codex => "Codex",
        }
    }

    /// The line the bridge reads as "open this session" from the owner.
    pub(crate) fn resume_line(self, session: &str) -> String {
        match self {
            Self::Claude => format!("claude --resume {session}"),
            Self::Codex => format!("codex resume {session}"),
        }
    }
}

/// Which session to open: `session` as given, or with `current` the one this
/// command runs inside (Claude Code and its desktop app set
/// `CLAUDE_CODE_SESSION_ID`; Codex sets `CODEX_THREAD_ID`).
pub(crate) fn target(
    session: Option<&str>,
    current: bool,
    agent: Option<SessionAgent>,
    env: impl Fn(&str) -> Option<String>,
) -> Result<(SessionAgent, String), String> {
    let from_env = |agent: SessionAgent| {
        let name = match agent {
            SessionAgent::Claude => "CLAUDE_CODE_SESSION_ID",
            SessionAgent::Codex => "CODEX_THREAD_ID",
        };
        env(name)
            .map(|value| value.trim().to_owned())
            .filter(|value| !value.is_empty())
    };
    let (agent, session) = match (session.map(str::trim), current) {
        (Some(_), true) => {
            return Err("Give a session id or --current, not both.".to_owned());
        }
        (Some(session), false) => {
            let agent = agent
                .or_else(|| {
                    [SessionAgent::Claude, SessionAgent::Codex]
                        .into_iter()
                        .find(|agent| from_env(*agent).is_some())
                })
                .unwrap_or(SessionAgent::Claude);
            (agent, session.to_owned())
        }
        (None, true) => {
            let found = match agent {
                Some(agent) => from_env(agent).map(|session| (agent, session)),
                None => [SessionAgent::Claude, SessionAgent::Codex]
                    .into_iter()
                    .find_map(|agent| from_env(agent).map(|session| (agent, session))),
            };
            found.ok_or_else(|| {
                "--current works inside Claude Code or Codex; elsewhere, give the session id."
                    .to_owned()
            })?
        }
        (None, false) => {
            return Err("Give a session id, or --current for the session this runs in.".to_owned());
        }
    };
    if uuid::Uuid::parse_str(&session).is_err() || session.len() != 36 {
        return Err(format!(
            "`{session}` isn't a {} session id.",
            agent.product()
        ));
    }
    Ok((agent, session))
}

/// The thread in the bridge's answer (`inline://chat?id=…`), if it names one.
pub(crate) fn answered_chat_id(text: &str) -> Option<i64> {
    let start = text.find("inline://chat?id=")? + "inline://chat?id=".len();
    let digits: String = text[start..]
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().ok().filter(|id| *id > 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "75f54ba4-1558-4ce9-abba-d981a9582dfa";

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        }
    }

    #[test]
    fn current_names_the_session_this_runs_in() {
        assert_eq!(
            target(None, true, None, env(&[("CLAUDE_CODE_SESSION_ID", ID)])),
            Ok((SessionAgent::Claude, ID.to_owned()))
        );
        assert_eq!(
            target(None, true, None, env(&[("CODEX_THREAD_ID", ID)])),
            Ok((SessionAgent::Codex, ID.to_owned()))
        );
        assert!(target(None, true, None, env(&[])).is_err());
        assert!(
            target(
                None,
                true,
                Some(SessionAgent::Codex),
                env(&[("CLAUDE_CODE_SESSION_ID", ID)])
            )
            .is_err()
        );
    }

    #[test]
    fn a_given_id_must_be_a_session_id() {
        assert_eq!(
            target(Some(ID), false, Some(SessionAgent::Codex), env(&[])),
            Ok((SessionAgent::Codex, ID.to_owned()))
        );
        assert_eq!(
            target(Some(ID), false, None, env(&[])),
            Ok((SessionAgent::Claude, ID.to_owned()))
        );
        assert!(target(Some("last"), false, None, env(&[])).is_err());
        assert!(target(Some(ID), true, None, env(&[])).is_err());
        assert!(target(None, false, None, env(&[])).is_err());
    }

    #[test]
    fn resume_lines_match_what_the_bridge_reads() {
        assert_eq!(
            SessionAgent::Claude.resume_line(ID),
            format!("claude --resume {ID}")
        );
        assert_eq!(
            SessionAgent::Codex.resume_line(ID),
            format!("codex resume {ID}")
        );
    }

    #[test]
    fn finds_the_thread_in_the_answer() {
        assert_eq!(
            answered_chat_id("Opened [Fix login](inline://chat?id=4321) with its conversation."),
            Some(4321)
        );
        assert_eq!(answered_chat_id("There's no Claude session here."), None);
    }
}

//! Antigravity CLI (`agy`) versions. ACP (`agy acp`) arrived in 1.5.0,
//! together with `session/resume`, which bridge v2 needs for continuity.

pub const ANTIGRAVITY_MINIMUM_VERSION: semver::Version = semver::Version::new(1, 5, 0);

/// From here on client MCP servers load lazily unless the session names them.
pub(crate) const EAGER_MCP_SERVERS_VERSION: semver::Version = semver::Version::new(1, 5, 26);

/// Accepts the bare number `agy --version` prints, with an optional `agy `
/// or `v` prefix. Anything else is not a version.
pub fn parse_antigravity_version(output: &str) -> Option<semver::Version> {
    let version = output.trim();
    let version = version.strip_prefix("agy ").unwrap_or(version);
    semver::Version::parse(version.strip_prefix('v').unwrap_or(version)).ok()
}

/// What a signed-out `agy` 1.5 replies to every prompt.
const SIGNED_OUT_REPLY: &str = "failed to construct executor: plan model not specified";

/// The sign-in step for a signed-out `agy`.
pub(crate) const SIGNED_OUT: &str = "Antigravity is signed out on this computer. Run `agy acp --login` there, then send your message again.";

/// How `agy` 1.5 reports a turn it could not run (signed out, an ineligible
/// account, the service down): one `⚠ …` line as an ordinary answer that
/// ends the turn, never an ACP error. Such an answer is the turn's failure:
/// whether it is a sign-in step, and what to show.
pub(crate) fn failure_reply(text: &str) -> Option<(bool, String)> {
    let line = text.trim().strip_prefix('⚠')?.trim();
    if line.is_empty() || line.contains('\n') {
        return None;
    }
    Some(if line.starts_with(SIGNED_OUT_REPLY) {
        (true, SIGNED_OUT.to_owned())
    } else {
        (false, format!("Antigravity: {line}"))
    })
}

pub fn require_antigravity_acp(output: &str) -> Result<semver::Version, String> {
    let version = parse_antigravity_version(output).ok_or_else(|| {
        "Antigravity returned an unrecognized version; update the Antigravity CLI and rerun `inline setup antigravity`".to_string()
    })?;
    if version < ANTIGRAVITY_MINIMUM_VERSION {
        return Err(format!(
            "Antigravity {version} has no ACP server; update the Antigravity CLI to {ANTIGRAVITY_MINIMUM_VERSION} or later, then rerun `inline setup antigravity`"
        ));
    }
    Ok(version)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_and_agent_info_versions() {
        for output in ["1.5.22\n", "agy 1.5.22", "v1.5.22", "1.6.0-beta.1"] {
            assert!(parse_antigravity_version(output).is_some(), "{output}");
        }
        for output in ["agy", "1.5", "dev", "antigravity 1.5.22", "1.5.22\nwarning"] {
            assert!(parse_antigravity_version(output).is_none(), "{output}");
        }
    }

    #[test]
    fn warning_only_answers_are_failures() {
        assert_eq!(
            failure_reply(
                "\n⚠ failed to construct executor: plan model not specified; you must specify a valid model\n"
            ),
            Some((true, SIGNED_OUT.to_owned()))
        );
        assert_eq!(
            failure_reply("⚠ Your current account is not eligible for Gemini Code Assist."),
            Some((
                false,
                "Antigravity: Your current account is not eligible for Gemini Code Assist."
                    .to_owned()
            ))
        );
        for answer in [
            "Fixed it.",
            "⚠",
            "⚠ first line\nsecond line",
            "Done. ⚠ agent executor error: Service Unavailable",
        ] {
            assert_eq!(failure_reply(answer), None, "{answer}");
        }
    }

    #[test]
    fn requires_the_release_that_added_acp() {
        assert!(require_antigravity_acp("1.5.0").is_ok());
        assert!(require_antigravity_acp("2.0.0").is_ok());
        let error = require_antigravity_acp("1.4.9").unwrap_err();
        assert!(error.contains("inline setup antigravity"), "{error}");
        assert!(require_antigravity_acp("unknown").is_err());
    }
}

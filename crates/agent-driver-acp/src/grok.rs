//! Grok Build CLI (`grok`) versions and sign-in state. Its ACP server is
//! built in (`grok agent stdio`); bridge v2 also needs `session/resume`,
//! which the 2.0 line offers.

pub const GROK_MINIMUM_VERSION: semver::Version = semver::Version::new(2, 0, 0);

/// Accepts what `grok --version` prints (`grok 2.0.15 (f5c6f2a85b5a, public
/// 1.0.106) [unified]`) and the bare number ACP agent info reports.
pub fn parse_grok_version(output: &str) -> Option<semver::Version> {
    let output = output.trim();
    if output.contains('\n') {
        return None;
    }
    let output = output.strip_prefix("grok ").unwrap_or(output);
    let version = output.split_whitespace().next()?;
    semver::Version::parse(version.strip_prefix('v').unwrap_or(version)).ok()
}

pub fn require_grok_acp(output: &str) -> Result<semver::Version, String> {
    let version = parse_grok_version(output).ok_or_else(|| {
        "Grok Build returned an unrecognized version; run `grok update` and rerun `inline setup grok`".to_string()
    })?;
    if version < GROK_MINIMUM_VERSION {
        return Err(format!(
            "Grok Build {version} is too old for Inline; run `grok update` to get {GROK_MINIMUM_VERSION} or later, then rerun `inline setup grok`"
        ));
    }
    Ok(version)
}

/// Whether `grok whoami` says no account is signed in. It exits 0 either way.
pub fn grok_signed_out(whoami: &str) -> bool {
    whoami
        .lines()
        .any(|line| line.trim().eq_ignore_ascii_case("not logged in"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_cli_and_agent_info_versions() {
        for (output, expected) in [
            (
                "grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]\n",
                "2.0.15",
            ),
            ("2.0.15", "2.0.15"),
            ("v2.1.0-beta.1", "2.1.0-beta.1"),
        ] {
            assert_eq!(
                parse_grok_version(output),
                Some(semver::Version::parse(expected).unwrap()),
                "{output}"
            );
        }
        for output in ["grok", "2.0", "dev", "grok 2.0.15\nwarning", ""] {
            assert!(parse_grok_version(output).is_none(), "{output}");
        }
    }

    #[test]
    fn requires_the_acp_resume_line() {
        assert!(require_grok_acp("grok 2.0.15 (f5c6f2a85b5a) [unified]").is_ok());
        let error = require_grok_acp("1.9.9").unwrap_err();
        assert!(error.contains("grok update"), "{error}");
        assert!(require_grok_acp("unknown").is_err());
    }

    #[test]
    fn reads_whoami_sign_in_state() {
        assert!(grok_signed_out("Not logged in\n"));
        assert!(!grok_signed_out("Logged in as someone@example.com\n"));
        assert!(!grok_signed_out(""));
    }
}

//! Antigravity CLI (`agy`) versions. ACP (`agy acp`) arrived in 1.5.0,
//! together with `session/resume`, which bridge v2 needs for continuity.

pub const ANTIGRAVITY_MINIMUM_VERSION: semver::Version = semver::Version::new(1, 5, 0);

/// Accepts the bare number `agy --version` prints, with an optional `agy `
/// or `v` prefix. Anything else is not a version.
pub fn parse_antigravity_version(output: &str) -> Option<semver::Version> {
    let version = output.trim();
    let version = version.strip_prefix("agy ").unwrap_or(version);
    semver::Version::parse(version.strip_prefix('v').unwrap_or(version)).ok()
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
    fn requires_the_release_that_added_acp() {
        assert!(require_antigravity_acp("1.5.0").is_ok());
        assert!(require_antigravity_acp("2.0.0").is_ok());
        let error = require_antigravity_acp("1.4.9").unwrap_err();
        assert!(error.contains("inline setup antigravity"), "{error}");
        assert!(require_antigravity_acp("unknown").is_err());
    }
}

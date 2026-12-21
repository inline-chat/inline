//! Pi releases the driver serves.

use semver::Version;

/// Oldest Pi release the RPC driver was qualified on: `agent_settled`,
/// prompt dispositions and `registerMcpServer` all exist from here.
pub const CORE_FLOOR: Version = Version::new(1, 8, 0);

/// Parses what `pi --version` prints (`1.8.0`, `pi 1.8.0`, `v1.8.0`).
pub fn parse(text: &str) -> Option<Version> {
    text.split_whitespace()
        .filter_map(|word| {
            let word = word.trim_start_matches('v');
            let end = word
                .find(|character: char| {
                    !(character.is_ascii_alphanumeric()
                        || character == '.'
                        || character == '-'
                        || character == '+')
                })
                .unwrap_or(word.len());
            Version::parse(&word[..end]).ok()
        })
        .next()
}

/// Whether the driver can run against this version.
pub fn supported(version: &Version) -> bool {
    *version >= CORE_FLOOR
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_gates_versions() {
        assert_eq!(parse("1.8.0"), Some(Version::new(1, 8, 0)));
        assert_eq!(parse("pi v1.9.2\n"), Some(Version::new(1, 9, 2)));
        assert_eq!(parse("nonsense"), None);
        assert!(supported(&Version::new(1, 8, 0)));
        assert!(supported(&Version::new(2, 0, 0)));
        assert!(!supported(&Version::new(1, 7, 9)));
    }
}

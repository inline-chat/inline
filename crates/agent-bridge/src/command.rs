pub(crate) const MAX_COMMAND_NAME_BYTES: usize = 64;

/// A bounded provider catalog identifier, without a leading slash.
pub(crate) fn valid_command_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_COMMAND_NAME_BYTES
        && name.split(':').all(|segment| {
            !segment.is_empty()
                && segment
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_keep_provider_spelling_within_bounds() {
        assert!(valid_command_name("Compact"));
        assert!(valid_command_name("mcp:server:run-tool"));
        assert!(!valid_command_name("mcp::tool"));
        assert!(!valid_command_name(&"x".repeat(MAX_COMMAND_NAME_BYTES + 1)));
    }
}

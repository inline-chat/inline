//! Bounded, provider-scoped values shared by catalog and live-session adapters.

use std::fmt;

use serde::{Deserialize, Deserializer, Serialize};
use thiserror::Error;

use crate::{InstallationId, ProviderId, ProviderSessionId, WorkspaceId};

pub const MAX_SESSION_CURSOR_BYTES: usize = 4 * 1024;
pub const MAX_SESSION_TITLE_CHARS: usize = 240;
pub const MAX_SESSION_PREVIEW_CHARS: usize = 512;
pub const MAX_INSTALLATION_ID_BYTES: usize = 256;
pub const MAX_PROVIDER_ID_BYTES: usize = 128;
pub const MAX_PROVIDER_SESSION_ID_BYTES: usize = 1024;

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum SessionContractError {
    #[error("{kind} must not be empty")]
    EmptyOpaqueValue { kind: &'static str },
    #[error("{kind} exceeds its {max_bytes}-byte limit")]
    OpaqueValueTooLong {
        kind: &'static str,
        max_bytes: usize,
    },
    #[error("{kind} contains control characters")]
    OpaqueValueContainsControl { kind: &'static str },
    #[error("session title must be nonempty, single-line text of at most {max_chars} characters")]
    InvalidTitle { max_chars: usize },
    #[error("session preview must be nonempty text of at most {max_chars} characters")]
    InvalidPreview { max_chars: usize },
    #[error("{kind} is invalid or exceeds its {max_bytes}-byte limit")]
    InvalidProviderIdentity {
        kind: &'static str,
        max_bytes: usize,
    },
    #[error("provider session timestamp must be Unix seconds at or after the epoch")]
    InvalidTimestamp,
}

macro_rules! opaque_string {
    ($name:ident, $label:literal, $max_bytes:expr) => {
        #[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
        #[serde(transparent)]
        pub struct $name(String);

        impl $name {
            pub fn new(value: impl Into<String>) -> Result<Self, SessionContractError> {
                let value = value.into();
                if value.trim().is_empty() {
                    return Err(SessionContractError::EmptyOpaqueValue { kind: $label });
                }
                if value.len() > $max_bytes {
                    return Err(SessionContractError::OpaqueValueTooLong {
                        kind: $label,
                        max_bytes: $max_bytes,
                    });
                }
                if value.chars().any(char::is_control) {
                    return Err(SessionContractError::OpaqueValueContainsControl { kind: $label });
                }
                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Debug for $name {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str(concat!("<", $label, ">"))
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str(&self.0)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: Deserializer<'de>,
            {
                let value = String::deserialize(deserializer)?;
                Self::new(value).map_err(serde::de::Error::custom)
            }
        }
    };
}

opaque_string!(
    SessionCheckpoint,
    "session checkpoint",
    MAX_SESSION_CURSOR_BYTES
);
opaque_string!(
    SessionPageCursor,
    "session page cursor",
    MAX_SESSION_CURSOR_BYTES
);

#[derive(Clone, PartialEq, Eq, Hash, Serialize)]
pub struct ProviderInstanceRef {
    installation_id: InstallationId,
    provider_id: ProviderId,
}

impl ProviderInstanceRef {
    pub fn new(
        installation_id: InstallationId,
        provider_id: ProviderId,
    ) -> Result<Self, SessionContractError> {
        validate_provider_identity(
            installation_id.as_str(),
            "installation id",
            MAX_INSTALLATION_ID_BYTES,
        )?;
        validate_provider_identity(provider_id.as_str(), "provider id", MAX_PROVIDER_ID_BYTES)?;
        Ok(Self {
            installation_id,
            provider_id,
        })
    }

    pub fn installation_id(&self) -> &InstallationId {
        &self.installation_id
    }

    pub fn provider_id(&self) -> &ProviderId {
        &self.provider_id
    }
}

impl fmt::Debug for ProviderInstanceRef {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("<provider instance>")
    }
}

#[derive(Clone, PartialEq, Eq, Hash, Serialize)]
pub struct ProviderSessionRef {
    provider: ProviderInstanceRef,
    session_id: ProviderSessionId,
}

impl ProviderSessionRef {
    pub fn new(
        provider: ProviderInstanceRef,
        session_id: ProviderSessionId,
    ) -> Result<Self, SessionContractError> {
        validate_provider_identity(
            session_id.as_str(),
            "provider session id",
            MAX_PROVIDER_SESSION_ID_BYTES,
        )?;
        Ok(Self {
            provider,
            session_id,
        })
    }

    pub fn provider(&self) -> &ProviderInstanceRef {
        &self.provider
    }

    pub fn session_id(&self) -> &ProviderSessionId {
        &self.session_id
    }
}

impl fmt::Debug for ProviderSessionRef {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("<provider session>")
    }
}

fn validate_provider_identity(
    value: &str,
    kind: &'static str,
    max_bytes: usize,
) -> Result<(), SessionContractError> {
    if value.trim().is_empty() || value.len() > max_bytes || value.chars().any(char::is_control) {
        return Err(SessionContractError::InvalidProviderIdentity { kind, max_bytes });
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionAvailability {
    #[default]
    Unknown,
    Available,
    Active,
    ActiveElsewhere,
    Unavailable,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
pub struct SessionSummary {
    session: ProviderSessionRef,
    workspace_id: WorkspaceId,
    title: Option<String>,
    preview: Option<String>,
    updated_at: Option<i64>,
    availability: SessionAvailability,
}

impl SessionSummary {
    pub fn new(
        session: ProviderSessionRef,
        workspace_id: WorkspaceId,
        title: Option<String>,
        preview: Option<String>,
        updated_at: Option<i64>,
        availability: SessionAvailability,
    ) -> Result<Self, SessionContractError> {
        if updated_at.is_some_and(|timestamp| timestamp < 0) {
            return Err(SessionContractError::InvalidTimestamp);
        }
        Ok(Self {
            session,
            workspace_id,
            title: title.map(normalize_title).transpose()?,
            preview: preview.map(normalize_preview).transpose()?,
            updated_at,
            availability,
        })
    }

    pub fn session(&self) -> &ProviderSessionRef {
        &self.session
    }

    pub fn workspace_id(&self) -> &WorkspaceId {
        &self.workspace_id
    }

    pub fn title(&self) -> Option<&str> {
        self.title.as_deref()
    }

    /// Bounded first-message context for identifying an unnamed session. This
    /// is deliberately distinct from the user-facing provider title.
    pub fn preview(&self) -> Option<&str> {
        self.preview.as_deref()
    }

    /// Provider-reported last update time in Unix seconds.
    pub fn updated_at(&self) -> Option<i64> {
        self.updated_at
    }

    pub fn availability(&self) -> SessionAvailability {
        self.availability
    }
}

impl fmt::Debug for SessionSummary {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SessionSummary")
            .field("session", &self.session)
            .field("workspace_id", &self.workspace_id)
            .field("has_title", &self.title.is_some())
            .field("has_preview", &self.preview.is_some())
            .field("updated_at", &self.updated_at)
            .field("availability", &self.availability)
            .finish()
    }
}

fn normalize_title(title: String) -> Result<String, SessionContractError> {
    let title = title.trim();
    if title.is_empty()
        || title.chars().count() > MAX_SESSION_TITLE_CHARS
        || title.chars().any(char::is_control)
    {
        return Err(SessionContractError::InvalidTitle {
            max_chars: MAX_SESSION_TITLE_CHARS,
        });
    }
    Ok(title.to_owned())
}

fn normalize_preview(preview: String) -> Result<String, SessionContractError> {
    if preview
        .chars()
        .any(|character| character.is_control() && !character.is_whitespace())
    {
        return Err(SessionContractError::InvalidPreview {
            max_chars: MAX_SESSION_PREVIEW_CHARS,
        });
    }
    let preview = preview.split_whitespace().collect::<Vec<_>>().join(" ");
    if preview.is_empty() || preview.chars().count() > MAX_SESSION_PREVIEW_CHARS {
        return Err(SessionContractError::InvalidPreview {
            max_chars: MAX_SESSION_PREVIEW_CHARS,
        });
    }
    Ok(preview)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider(provider_id: &str) -> ProviderInstanceRef {
        ProviderInstanceRef::new(
            InstallationId::new("install-1").expect("installation"),
            ProviderId::new(provider_id).expect("provider"),
        )
        .expect("provider instance")
    }

    fn session(provider_id: &str, session_id: &str) -> ProviderSessionRef {
        ProviderSessionRef::new(
            provider(provider_id),
            ProviderSessionId::new(session_id).expect("session"),
        )
        .expect("provider session")
    }

    fn workspace() -> WorkspaceId {
        WorkspaceId::new("workspace-1").expect("workspace")
    }

    #[test]
    fn opaque_provider_values_are_bounded_even_when_deserialized() {
        let oversized = "x".repeat(MAX_SESSION_CURSOR_BYTES + 1);
        assert!(SessionCheckpoint::new(oversized.clone()).is_err());
        let encoded = serde_json::to_string(&oversized).expect("encoded");
        assert!(serde_json::from_str::<SessionCheckpoint>(&encoded).is_err());
        assert!(SessionPageCursor::new("bad\ncursor").is_err());
        let oversized_session =
            ProviderSessionId::new("s".repeat(MAX_PROVIDER_SESSION_ID_BYTES + 1))
                .expect("legacy id accepts nonblank values");
        assert_eq!(
            ProviderSessionRef::new(provider("codex"), oversized_session),
            Err(SessionContractError::InvalidProviderIdentity {
                kind: "provider session id",
                max_bytes: MAX_PROVIDER_SESSION_ID_BYTES,
            })
        );
    }

    #[test]
    fn debug_output_redacts_provider_ids() {
        assert!(!format!("{:?}", session("codex", "secret-session")).contains("secret-session"));
    }

    #[test]
    fn timestamps_before_the_epoch_are_refused() {
        assert_eq!(
            SessionSummary::new(
                session("codex", "thread-1"),
                workspace(),
                Some("Title".to_owned()),
                Some("Preview".to_owned()),
                Some(-1),
                SessionAvailability::Available,
            ),
            Err(SessionContractError::InvalidTimestamp)
        );
    }
}

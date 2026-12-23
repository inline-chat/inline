use std::path::PathBuf;

use inline_agent_bridge::ProviderId;

use crate::AcpLaunchDescriptor;

/// How an ACP-speaking provider is distributed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AcpDistribution {
    /// ACP is built into the provider's own executable.
    Native,
    /// ACP is supplied by a source-pinned adapter artifact embedded by Inline.
    EmbeddedAdapter(EmbeddedAdapterDistribution),
}

/// Locally embedded adapter identity and provenance.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct EmbeddedAdapterDistribution {
    /// Adapter version reported over ACP, plus a short source revision suffix.
    pub version: &'static str,
    /// Exact upstream source revision used to produce the embedded artifact.
    pub source_revision: &'static str,
    /// SHA-256 of the embedded executable artifact.
    pub checksum: &'static str,
}

/// Where setup can obtain a provider version without parsing startup logs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VersionDiscovery {
    /// Run the executable with these arguments before launching ACP.
    Command(&'static [&'static str]),
    /// Read `agentInfo.version` from the negotiated ACP initialize response.
    InitializeAgentInfo,
}

/// Provider-owned environment that may survive the bridge's secret scrubber.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SensitiveEnvironmentPolicy {
    /// Sensitive names beginning with one of these prefixes may be inherited.
    pub allowed_prefixes: &'static [&'static str],
    /// Sensitive names that may be inherited even without a permitted prefix.
    pub allowed_exact: &'static [&'static str],
    /// Names that must be removed even when they match an allowed prefix.
    pub removed_exact: &'static [&'static str],
    /// False means local sources do not enumerate every supported credential name.
    pub evidence_complete: bool,
}

impl SensitiveEnvironmentPolicy {
    /// Returns whether a sensitive environment name may be inherited.
    pub fn allows(self, name: &str) -> bool {
        if self.removed_exact.contains(&name) {
            return false;
        }
        self.allowed_exact.contains(&name)
            || self
                .allowed_prefixes
                .iter()
                .any(|prefix| name.starts_with(prefix))
    }
}

/// Features a client may present optimistically before ACP initialization.
///
/// Optional fields remain `None` when the pinned provider sources do not make
/// a stable guarantee. Runtime behavior must still follow negotiated ACP
/// capabilities and session config options.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AcpCapabilityExpectations {
    pub authentication: bool,
    pub load_session: Option<bool>,
    pub permission_requests: Option<bool>,
    pub session_config_options: Option<bool>,
}

/// Evidence-backed launch and setup metadata for one supported ACP provider.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AcpProviderSupport {
    pub provider_id: &'static str,
    pub display_name: &'static str,
    pub executable: &'static str,
    pub executable_aliases: &'static [&'static str],
    pub arguments: &'static [&'static str],
    pub distribution: AcpDistribution,
    pub version_discovery: VersionDiscovery,
    pub login_program: &'static str,
    pub login_arguments: &'static [&'static str],
    pub environment: SensitiveEnvironmentPolicy,
    pub expected_mode_ids: &'static [&'static str],
    pub capabilities: AcpCapabilityExpectations,
}

impl AcpProviderSupport {
    /// Builds a launch descriptor carrying the verified adapter identity when
    /// this provider is backed by a pinned package.
    pub fn launch_descriptor(self, program_override: Option<PathBuf>) -> AcpLaunchDescriptor {
        let provider_id = ProviderId::new(self.provider_id).expect("static provider id");
        let program = program_override.unwrap_or_else(|| PathBuf::from(self.executable));
        let arguments = self
            .arguments
            .iter()
            .map(|arg| (*arg).to_string())
            .collect();
        match self.distribution {
            AcpDistribution::EmbeddedAdapter(adapter) => AcpLaunchDescriptor {
                provider_id,
                program,
                arguments,
                provider_runtime: None,
                process_host: None,
                adapter_version: Some(adapter.version.to_string()),
                adapter_checksum: Some(adapter.checksum.to_string()),
            },
            AcpDistribution::Native => AcpLaunchDescriptor {
                provider_id,
                program,
                arguments,
                provider_runtime: None,
                process_host: None,
                adapter_version: None,
                adapter_checksum: None,
            },
        }
    }
}

const OPENCODE: AcpProviderSupport = AcpProviderSupport {
    provider_id: "opencode",
    display_name: "OpenCode",
    executable: "opencode",
    executable_aliases: &["opencode2"],
    arguments: &["acp"],
    distribution: AcpDistribution::Native,
    version_discovery: VersionDiscovery::Command(&["--version"]),
    login_program: "opencode",
    login_arguments: &["auth", "login"],
    environment: SensitiveEnvironmentPolicy {
        allowed_prefixes: &["OPENCODE_"],
        allowed_exact: &[],
        removed_exact: &[],
        // OpenCode also accepts credentials owned by many model providers.
        evidence_complete: false,
    },
    expected_mode_ids: &[],
    capabilities: AcpCapabilityExpectations {
        authentication: true,
        load_session: Some(true),
        permission_requests: Some(true),
        session_config_options: Some(true),
    },
};

const AMP: AcpProviderSupport = AcpProviderSupport {
    provider_id: "amp",
    display_name: "Amp",
    executable: "amp-acp",
    executable_aliases: &[],
    arguments: &[],
    distribution: AcpDistribution::EmbeddedAdapter(EmbeddedAdapterDistribution {
        version: "0.8.1+e4ccce1.inline3",
        source_revision: "e4ccce1b57c7ae92d75e8ba97fc03b92d414c06a",
        checksum: "sha256-8a451ba07e3f911daeb9cfaa3e27c85fa2539ec41bd3dbc4f01a79d3e6222ad1",
    }),
    version_discovery: VersionDiscovery::InitializeAgentInfo,
    login_program: "amp",
    login_arguments: &[],
    environment: SensitiveEnvironmentPolicy {
        allowed_prefixes: &[],
        allowed_exact: &["AMP_API_KEY"],
        removed_exact: &[],
        // The pinned adapter documents Amp's API key as its headless
        // provider-owned authentication surface.
        evidence_complete: true,
    },
    expected_mode_ids: &["bypass", "default"],
    capabilities: AcpCapabilityExpectations {
        authentication: true,
        load_session: Some(true),
        permission_requests: Some(true),
        session_config_options: Some(true),
    },
};

const ANTIGRAVITY: AcpProviderSupport = AcpProviderSupport {
    provider_id: "antigravity",
    display_name: "Antigravity",
    executable: "agy",
    executable_aliases: &[],
    arguments: &["acp"],
    distribution: AcpDistribution::Native,
    version_discovery: VersionDiscovery::Command(&["--version"]),
    login_program: "agy",
    login_arguments: &["acp", "--login"],
    // `agy` has no non-interactive status command, and a signed-out CLI
    // doesn't answer with ACP AuthRequired: it replies with a `⚠` line, which
    // the driver turns into a login step (`antigravity::failure_reply`).
    environment: SensitiveEnvironmentPolicy {
        allowed_prefixes: &[],
        // API-key sign-in and Application Default Credentials for
        // `agent-platform`. Google sign-in is cached by the CLI itself.
        allowed_exact: &["GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS"],
        removed_exact: &[],
        // The CLI is closed source; these come from its public docs.
        evidence_complete: false,
    },
    expected_mode_ids: &["default", "accept-edits", "plan"],
    capabilities: AcpCapabilityExpectations {
        authentication: true,
        load_session: Some(true),
        permission_requests: Some(true),
        session_config_options: Some(true),
    },
};

const GROK: AcpProviderSupport = AcpProviderSupport {
    provider_id: "grok",
    display_name: "Grok Build",
    executable: "grok",
    executable_aliases: &[],
    arguments: &["agent", "stdio"],
    distribution: AcpDistribution::Native,
    version_discovery: VersionDiscovery::Command(&["--version"]),
    login_program: "grok",
    login_arguments: &["login"],
    // `grok whoami` exits 0 even when signed out, so setup reads its output
    // instead (`grok_signed_out`). A signed-out CLI answers `session/new`
    // with ACP AuthRequired, which the driver reports as a login step.
    environment: SensitiveEnvironmentPolicy {
        allowed_prefixes: &["GROK_"],
        // API-key sign-in. Browser and device-code sign-in are cached by
        // the CLI under `~/.grok`.
        allowed_exact: &["XAI_API_KEY"],
        removed_exact: &[],
        // Custom models can name any `env_key`; only xAI's own are known.
        evidence_complete: false,
    },
    // Agent, Plan and Ask in grok 2.0. Model, reasoning effort and speed
    // are session config options.
    expected_mode_ids: &["default", "plan", "ask"],
    capabilities: AcpCapabilityExpectations {
        authentication: true,
        load_session: Some(true),
        permission_requests: Some(true),
        session_config_options: Some(true),
    },
};

const PROVIDERS: &[AcpProviderSupport] = &[OPENCODE, AMP, ANTIGRAVITY, GROK];

/// Returns all ACP providers Inline knows how to set up.
pub const fn provider_support_catalog() -> &'static [AcpProviderSupport] {
    PROVIDERS
}

/// Resolves a supported provider by its stable Inline provider ID.
pub fn provider_support(provider_id: &str) -> Option<&'static AcpProviderSupport> {
    PROVIDERS
        .iter()
        .find(|provider| provider.provider_id == provider_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_uses_native_opencode_and_shared_adapter_launches() {
        let opencode = provider_support("opencode").expect("opencode support");
        assert_eq!(opencode.arguments, ["acp"]);
        assert_eq!(opencode.distribution, AcpDistribution::Native);

        let amp = provider_support("amp").expect("amp support");
        assert_eq!(amp.executable, "amp-acp");
        assert_eq!(amp.arguments, [] as [&str; 0]);

        let antigravity = provider_support("antigravity").expect("antigravity support");
        assert_eq!(antigravity.executable, "agy");
        assert_eq!(antigravity.arguments, ["acp"]);
        assert_eq!(antigravity.distribution, AcpDistribution::Native);
        assert_eq!(antigravity.login_arguments, ["acp", "--login"]);
        let descriptor = antigravity.launch_descriptor(None);
        assert_eq!(descriptor.adapter_version, None);
        assert_eq!(descriptor.validate(), Ok(()));

        let grok = provider_support("grok").expect("grok support");
        assert_eq!(grok.executable, "grok");
        assert_eq!(grok.arguments, ["agent", "stdio"]);
        assert_eq!(grok.distribution, AcpDistribution::Native);
        assert_eq!(grok.login_arguments, ["login"]);
        let descriptor = grok.launch_descriptor(None);
        assert_eq!(descriptor.adapter_version, None);
        assert_eq!(descriptor.validate(), Ok(()));
    }

    #[test]
    fn curated_adapters_have_complete_install_pins() {
        let amp = provider_support("amp").expect("Amp support");
        let AcpDistribution::EmbeddedAdapter(adapter) = amp.distribution else {
            panic!("expected embedded adapter");
        };
        assert!(adapter.checksum.starts_with("sha256-"));
        assert_eq!(adapter.source_revision.len(), 40);
    }

    #[test]
    fn provider_environment_policy_preserves_only_the_providers_own_auth() {
        let opencode = provider_support("opencode").expect("opencode support");
        assert!(opencode.environment.allows("OPENCODE_AUTH_CONTENT"));
        assert!(!opencode.environment.allows("INLINE_TOKEN"));

        let amp = provider_support("amp").expect("amp support");
        assert!(amp.environment.evidence_complete);
        assert!(amp.environment.allows("AMP_API_KEY"));
        assert!(!amp.environment.allows("AMP_TOKEN"));

        let antigravity = provider_support("antigravity").expect("antigravity support");
        assert!(antigravity.environment.allows("GEMINI_API_KEY"));
        assert!(
            antigravity
                .environment
                .allows("GOOGLE_APPLICATION_CREDENTIALS")
        );
        assert!(!antigravity.environment.allows("GOOGLE_API_KEY"));
        assert!(!antigravity.environment.allows("INLINE_TOKEN"));

        let grok = provider_support("grok").expect("grok support");
        assert!(grok.environment.allows("XAI_API_KEY"));
        assert!(grok.environment.allows("GROK_AUTH_TOKEN"));
        assert!(!grok.environment.allows("OPENAI_API_KEY"));
        assert!(!grok.environment.allows("INLINE_TOKEN"));
    }

    #[test]
    fn launch_descriptors_preserve_verified_adapter_pins() {
        let descriptor = provider_support("amp")
            .expect("amp support")
            .launch_descriptor(None);
        assert_eq!(descriptor.provider_id.as_str(), "amp");
        assert_eq!(descriptor.program, PathBuf::from("amp-acp"));
        assert!(
            descriptor
                .adapter_checksum
                .as_deref()
                .is_some_and(|checksum| checksum.starts_with("sha256-"))
        );
        assert_eq!(descriptor.validate(), Ok(()));
    }
}

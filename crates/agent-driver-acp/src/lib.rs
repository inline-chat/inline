//! Stable ACP v1 driver for Inline's local coding-agent bridge.

mod antigravity;
mod descriptor;
mod driver;
mod elicitation;
mod grok;
mod harness;
mod host_tools;
mod isolated_harness;
mod mapping;
mod opencode;
mod process;
mod support;

pub use antigravity::{
    ANTIGRAVITY_MINIMUM_VERSION, parse_antigravity_version, require_antigravity_acp,
};
pub use descriptor::{AcpDescriptorError, AcpLaunchDescriptor};
pub use driver::{AcpDriver, AcpSessionOps};
pub use grok::{GROK_MINIMUM_VERSION, grok_signed_out, parse_grok_version, require_grok_acp};
pub use harness::{AcpHarness, AcpSession, acp_availability};
pub use host_tools::{InlineToolsGrant, InlineToolsServer, TurnResolver, run_inline_tools_mcp};
pub use isolated_harness::IsolatedAcpHarness;
pub use opencode::{
    OPENCODE_MIGRATION_URL, OPENCODE_V1_GUIDANCE, parse_opencode_version, require_opencode_v2,
    require_supported_opencode_version,
};
pub use process::{
    AcpLaunchError, AcpProcessStatus, SpawnedAcpDriver, should_scrub_acp_environment_name,
    spawn_acp_driver,
};
pub use support::{
    AcpCapabilityExpectations, AcpDistribution, AcpProviderSupport, AuthProbe,
    EmbeddedAdapterDistribution, NpmAdapterDistribution, SensitiveEnvironmentPolicy,
    VersionDiscovery, provider_support, provider_support_catalog,
};

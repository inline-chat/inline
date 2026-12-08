//! Native Pi driver for Inline's local coding-agent bridge.
//!
//! Each Inline session runs one `pi --mode rpc` process bound to one Pi
//! session file, so the owner can open the same session in Pi's terminal UI
//! later (`pi --session <id>`). Inline's tools reach Pi through a per-session
//! extension that registers the bridge's stdio MCP server.
//!
//! - [`rpc`]: the process and its JSONL command channel.
//! - [`mapper`]: Pi events to the bridge's session events.
//! - [`session`]: one live session: inputs, operations, dialogs.
//! - [`store`]: saved sessions for the browser and history.
//! - [`harness`]: the driver itself, [`PiHarness`].
//!
//! Pi has no permission system: tools run without asking, so a Pi session
//! always works with full access.

pub mod harness;
mod mapper;
mod rpc;
mod session;
mod store;
pub mod version;

pub use harness::{PiHarness, PiHarnessConfig};
pub use session::pi_availability;
pub use version::CORE_FLOOR;

/// Provider id on the bridge.
pub const PROVIDER: &str = "pi";

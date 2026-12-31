//! Bridge v2, the only bridge: every provider's session contract.
//!
//! OpenCode before v2 and Amp adapters older than the current pin park with a
//! setup notice (`check_provider_route`).

pub(crate) mod api;
pub(crate) mod blocks;
#[cfg(test)]
mod corpus;
pub(crate) mod doc;
#[cfg(test)]
mod e2e;
pub(crate) mod files;
pub(crate) mod folders;
pub(crate) mod import;
pub(crate) mod intake;
pub(crate) mod lead;
pub(crate) mod ledger;
pub(crate) mod limits;
#[cfg(test)]
mod live_render;
pub(crate) mod missing_folder;
pub(crate) mod render;
pub(crate) mod runtime;
pub(crate) mod secrets;
pub(crate) mod settings;
pub(crate) mod show_files;
pub(crate) mod sign_in;
pub(crate) mod skills;
pub(crate) mod spare;
mod suggestion;
pub(crate) mod tools;
pub(crate) mod work;
pub(crate) mod workspaces;

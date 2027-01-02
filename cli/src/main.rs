mod agent_context;
mod agents;
mod attachments;
mod auth;
mod auth_flow;
mod bot_sharing;
mod bots;
mod bridge;
mod chat_output;
mod cli_search;
mod command_schema;
mod completion;
mod config;
mod dates;
mod diagnostics;
mod doctor;
mod downloads;
mod errors;
mod forward_output;
mod global_search;
mod identity;
mod intro;
mod listen;
mod mac_app_auth;
mod media;
mod message_export;
mod message_output;
mod message_page;
mod message_selectors;
mod message_wait;
mod name_cache;
mod native_download;
mod notifications;
mod output;
mod owner_session;
mod peer;
mod plugin;
mod session_open;
mod session_output;
mod sidebar;
mod skill;
mod state;
mod telemetry;
mod text_input;
mod update;
#[cfg(test)]
mod upload_resume_tests;
mod validation;

use chrono::Utc;
use clap::{ArgAction, Args, CommandFactory, Parser, Subcommand, error::ErrorKind};
use dialoguer::Confirm;
use futures_util::stream::{self, StreamExt};
use rand::{RngCore, rngs::OsRng};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use std::ffi::OsString;
use std::io::{IsTerminal, Write as _};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use std::{env, fs, io};

use crate::attachments::{
    MAX_ATTACHMENT_BYTES, PreparedAttachment, input_media_from_native_upload, prepare_attachments,
};
use crate::auth::AuthStore;
use crate::auth_flow::{
    build_auth_logout_output, handle_login, print_auth_logout, print_auth_user,
};
use crate::chat_output::{
    ChatListScope, ChatPageOutput, ChatPageSource, apply_chat_list_filter, apply_chat_list_limits,
    apply_chat_list_scope, build_chat_list, chat_display_name, fetch_chat_pages, paged_chat_list,
};
use crate::config::Config;
use crate::doctor::{build_doctor_output, check_connection, print_doctor};
use crate::downloads::{
    download_message_media, resolve_batch_download_path, resolve_download_path,
};
use crate::errors::{
    CliError, JsonCliError, JsonErrorEnvelope, ReportedExit, human_cli_error,
    human_cli_error_from_error, is_reported_cli_failure, json_cli_error_from_error,
    reported_exit_code,
};
use crate::identity::connect_realtime;
use crate::message_export::{
    ExportPeer, MessageExportBuildInput, MessageExportFormat, apply_media_local_paths,
    build_message_export_bundle, forward_source_key, infer_export_format, render_export,
};
use crate::message_output::{
    FetchedThreadReplies, MAX_INCLUDED_THREADS, attach_thread_replies, build_message_list,
    build_message_list_from_messages, existing_thread_chat_id, message_summary,
    threaded_parents_to_read, threads_skipped_line,
};
use crate::message_page::{MessagePage, MessagePageOutput};
use crate::message_selectors::{parse_forward_message_id_selectors, parse_message_id_selectors};
use crate::notifications::{
    NotificationModeArg, notification_mode_from_arg, notification_settings_values,
    print_notification_settings,
};
use crate::output::{
    PeerSummary, UserListOutput, UserSummary, build_chat_participants_output, build_space_list,
    build_space_members_output, build_user_list, print_chat_details, print_message_detail,
    user_display_name, user_summary,
};
use crate::peer::{PeerKey, input_peer_from_args, peer_key_from_peer};
use crate::state::LocalDb;
use crate::validation::{
    chat_id_arg, normalize_search_queries, normalize_translation_language, parse_time_filters,
    validate_attachment_inputs, validate_message_id_arg, validate_message_ids_arg,
    validate_message_limit, validate_optional_message_id_arg, validate_optional_positive_id_arg,
    validate_output_dir_path_arg, validate_output_file_path_arg, validate_positive_id_arg,
    validate_positive_ids_arg, validate_table_only_list_flags,
};
use inline_protocol::proto;
use inline_sdk::api::ApiClient;
use inline_sdk::{
    InlineProtocolV3Connection, NativeUploadError, NativeUploadInput, RealtimeClient, RpcRequest,
    upload_file_v2, upload_file_v3_parallel,
};

/// Something that can run one typed RPC, so readable-output helpers work on
/// a plain connection and on a `messages wait` session alike.
trait RealtimeRpc {
    async fn rpc<R: RpcRequest>(
        &mut self,
        request: R,
    ) -> Result<R::Response, Box<dyn std::error::Error>>;
}

impl RealtimeRpc for AuthenticatedRealtime {
    async fn rpc<R: RpcRequest>(
        &mut self,
        request: R,
    ) -> Result<R::Response, Box<dyn std::error::Error>> {
        self.call(request).await
    }
}

impl ChatPageSource for AuthenticatedRealtime {
    async fn get_chats(
        &mut self,
        input: proto::GetChatsInput,
    ) -> Result<proto::GetChatsResult, Box<dyn std::error::Error>> {
        self.call(input).await
    }
}

#[allow(clippy::large_enum_variant)]
enum AuthenticatedRealtime {
    V2 {
        connection: RealtimeClient,
        authority_owner: Option<AuthStore>,
        url: String,
        token: String,
    },
    V3 {
        connection: InlineProtocolV3Connection,
        auth_store: AuthStore,
        url: String,
    },
}

impl AuthenticatedRealtime {
    /// Promotes the connection into a multiplexed session that also receives
    /// the server's pushed updates, with the store whose authority a revoked
    /// session clears.
    fn into_session(self) -> (inline_sdk::RealtimeSession, Option<AuthStore>) {
        match self {
            Self::V2 {
                connection,
                authority_owner,
                ..
            } => (connection.into_session(), authority_owner),
            Self::V3 {
                connection,
                auth_store,
                ..
            } => (connection.into_session(), Some(auth_store)),
        }
    }

    async fn call<R>(&mut self, request: R) -> Result<R::Response, Box<dyn std::error::Error>>
    where
        R: RpcRequest,
    {
        match self {
            Self::V2 {
                connection,
                authority_owner,
                ..
            } => match connection.call(request).await {
                Ok(response) => Ok(response),
                Err(error) => {
                    clear_owned_authority_if_invalidated(
                        authority_owner.as_ref(),
                        matches!(&error, inline_sdk::RealtimeError::AuthenticationInvalidated),
                    )?;
                    Err(error.into())
                }
            },
            Self::V3 {
                connection,
                auth_store,
                ..
            } => match connection.call(request).await {
                Ok(response) => Ok(response),
                Err(error) => {
                    if error.is_authorization_invalidated() {
                        auth_store.clear_account_authority()?;
                    }
                    Err(error.into())
                }
            },
        }
    }

    async fn upload(
        &mut self,
        input: NativeUploadInput,
    ) -> Result<proto::UploadComplete, Box<dyn std::error::Error>> {
        match self {
            Self::V2 {
                connection,
                authority_owner,
                url,
                token,
            } => {
                // Keep the upload identity across carriers so create reconciles
                // accepted parts and an ambiguous finish cannot duplicate a file.
                let mut input = input;
                input.client_upload_id.get_or_insert_with(|| {
                    let mut id = [0; 16];
                    OsRng.fill_bytes(&mut id);
                    id
                });
                let mut resumes = 0;
                let mut accepted_high_water = 0;
                loop {
                    match upload_file_v2(connection, input.clone(), |progress| {
                        // Confirmed new parts replenish the retry budget. Keep
                        // this watermark across carriers so replaying the same
                        // accepted state cannot turn a stalled upload into an
                        // unbounded reconnect loop.
                        if progress.accepted_bytes > accepted_high_water {
                            accepted_high_water = progress.accepted_bytes;
                            resumes = 0;
                        }
                        log::debug!(target: "inline::upload",
                            "upload accepted {}/{} bytes",
                            progress.accepted_bytes,
                            progress.total_bytes
                        );
                    })
                    .await
                    {
                        Ok(upload) => return Ok(upload),
                        Err(NativeUploadError::V2(error))
                            if resumable_v2_upload_error(&error) && resumes < 3 =>
                        {
                            loop {
                                resumes += 1;
                                tokio::time::sleep(std::time::Duration::from_millis(
                                    250 * (1 << (resumes - 1)),
                                ))
                                .await;
                                match connect_realtime(url, token).await {
                                    Ok(reconnected) => {
                                        *connection = reconnected;
                                        break;
                                    }
                                    Err(error)
                                        if resumable_v2_upload_error(&error) && resumes < 3 => {}
                                    Err(error) => {
                                        clear_owned_authority_if_invalidated(authority_owner.as_ref(), matches!(error, inline_sdk::RealtimeError::AuthenticationInvalidated))?;
                                        return Err(error.into());
                                    }
                                }
                            }
                        }
                        Err(error) => {
                            clear_owned_authority_if_invalidated(
                                authority_owner.as_ref(),
                                matches!(
                                    &error,
                                    NativeUploadError::V2(
                                        inline_sdk::RealtimeError::AuthenticationInvalidated
                                    )
                                ),
                            )?;
                            return Err(error.into());
                        }
                    }
                }
            }
            Self::V3 {
                connection,
                auth_store,
                url,
            } => {
                let mut input = input;
                if input.client_upload_id.is_none() {
                    let mut client_upload_id = [0; 16];
                    OsRng.fill_bytes(&mut client_upload_id);
                    input.client_upload_id = Some(client_upload_id);
                }
                match upload_file_v3_parallel(connection, input.clone(), |progress| {
                    log::debug!(target: "inline::upload", "upload accepted {}/{} bytes", progress.accepted_bytes, progress.total_bytes);
                }).await {
                    Ok(upload) => Ok(upload),
                    Err(NativeUploadError::V3(error))
                        if owner_session::temporary_reconnect_can_regenerate(&error) =>
                    {
                        let Some((permanent, _)) =
                            auth_store.load_inline_protocol_authorizations()?
                        else {
                            auth_store.clear_account_authority()?;
                            return Err(error.into());
                        };
                        *connection =
                            regenerate_inline_protocol_temporary(url, &permanent, auth_store)
                                .await?;
                        Ok(upload_file_v3_parallel(connection, input, |progress| {
                            log::debug!(target: "inline::upload", "upload accepted {}/{} bytes", progress.accepted_bytes, progress.total_bytes);
                        }).await?)
                    }
                    Err(error) => Err(error.into()),
                }
            }
        }
    }
}

fn resumable_v2_upload_error(error: &inline_sdk::RealtimeError) -> bool {
    matches!(
        error,
        inline_sdk::RealtimeError::WebSocket(_)
            | inline_sdk::RealtimeError::ConnectionClosed
            | inline_sdk::RealtimeError::CommitOutcomeUnknown
            | inline_sdk::RealtimeError::Timeout { .. }
    )
}

async fn regenerate_inline_protocol_temporary(
    url: &str,
    permanent: &inline_sdk::InlineProtocolAuthorization,
    auth_store: &AuthStore,
) -> Result<InlineProtocolV3Connection, Box<dyn std::error::Error>> {
    let keys = identity::resolve_inline_protocol_public_ring().map_err(crate::errors::widen)?;
    let mut regenerated = identity::connect_inline_protocol_fresh(url, keys, true).await?;
    if let Err(error) = regenerated.bind_temporary(permanent).await {
        if error.is_authorization_invalidated() {
            auth_store.clear_account_authority()?;
        }
        return Err(error.into());
    }
    if let Err(error) = regenerated.call(proto::GetMeInput {}).await {
        if error.is_authorization_invalidated() {
            auth_store.clear_account_authority()?;
        }
        return Err(error.into());
    }
    auth_store.refresh_inline_protocol_temporary(permanent, &regenerated.authorization())?;
    Ok(regenerated)
}

fn clear_owned_authority_if_invalidated(
    authority_owner: Option<&AuthStore>,
    invalidated: bool,
) -> Result<(), auth::AuthError> {
    if invalidated && let Some(auth_store) = authority_owner {
        auth_store.clear_account_authority()?;
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct DetectedGlobalFlags {
    json: bool,
    json_format: output::JsonFormat,
    verbose: u8,
}

fn detect_global_flags(argv: &[OsString]) -> DetectedGlobalFlags {
    let mut json = false;
    let mut pretty = false;
    let mut compact = false;
    let mut verbose = 0_u8;
    for arg in argv {
        if arg == "--" {
            break;
        }
        if arg == "--json" {
            json = true;
        } else if arg == "--pretty" {
            pretty = true;
        } else if arg == "--compact" {
            compact = true;
        } else if arg == "--verbose" {
            verbose = verbose.saturating_add(1);
        }
    }
    DetectedGlobalFlags {
        json,
        json_format: output::resolve_json_format(pretty, compact),
        verbose,
    }
}

#[derive(Parser)]
#[command(
    name = "inline",
    version,
    about = "Inline CLI",
    styles = intro::help_styles(),
    color = output::color_choice(),
    disable_version_flag = true,
    propagate_version = true,
    after_help = r#"Common workflows:
  inline cli search "send a file to a thread"
  inline login
  inline me
  inline chat ls --space-id 7 --unread -L 20
  inline search "release checklist" -c 123
  inline messages get --chat-id 123 --message-id 91,92,100 --json
  inline message send -c 123 -m "Hello"
  inline message send -c 123 --text-file ./update.md
  inline transcript -c 123 -L 500 --output ./feedback.md
  inline transcript -c 123 --download-media --output ./feedback-bundle
  inline setup
  inline plugin install
  inline doctor

Aliases and shortcuts:
  chat/thread/threads -> chats; message -> messages; user -> users; space -> spaces
  ls -> list; view -> get; whoami -> me; search -> messages search
  login/logout -> auth login/logout; transcript -> messages transcript
  capabilities -> schema commands; plugins -> plugin
  Short flags: -c chat ID, -u DM user ID, -L limit, -q query, -f filter, -m text.

JSON mode:
  --json prints command results; --pretty is the default; --compact removes whitespace.
  --filter and chat scope filters work with JSON. --ids/--id are table-only.
  Destructive commands never prompt in --json mode; pass --yes.

Tips:
  Chat scope: --space-id ID | --home; --type dm|thread; --unread; --pinned.
  Search pagination: --offset-id ID. Time and sender filters apply to the fetched page; JSON page.nextOffsetId continues it.
  Use --text-file - for piped text with whitespace preserved.
  Mentions use UTF-16 offsets: --mention USER_ID:OFFSET:LENGTH.
  inline completion bash|zsh|fish|powershell|elvish generates shell completions.
  Run inline <command> --help for command-specific flags and examples.

Docs:
  https://github.com/inline-chat/inline/blob/main/cli/README.md
  https://github.com/inline-chat/inline/tree/main/skills/inline
"#
)]
struct Cli {
    #[command(subcommand)]
    command: Command,

    #[arg(short = 'v', long = "version", global = true, action = ArgAction::Version, help = "Print version information")]
    version: Option<bool>,

    #[arg(long, global = true, action = ArgAction::Count, help = "Print scrubbed diagnostics to stderr; repeat --verbose for trace detail (-v prints version)")]
    verbose: u8,

    #[arg(
        long,
        global = true,
        help = "Output JSON instead of a table (use --pretty/--compact to control formatting)"
    )]
    json: bool,

    #[arg(
        long,
        global = true,
        help = "Pretty-print JSON output (default)",
        conflicts_with = "compact"
    )]
    pretty: bool,

    #[arg(
        long,
        global = true,
        help = "Compact JSON output (no whitespace)",
        conflicts_with = "pretty"
    )]
    compact: bool,
}

const SEARCH_HELP: &str = "Examples:
  inline search \"release checklist\"
  inline search \"release checklist\" -c 123
  inline search -c 123 -q bug -q regression --offset-id 500 -L 50
  inline search -u 42 --filter documents --ids

Without --chat-id or --user-id, searches every chat you can see. Time, sender and space filters cover all results; --cursor continues.
In one chat, words within one query are ANDed; repeated queries are ORed.
Media filters run before the server limit. Time and sender filters apply to the fetched page; JSON page.nextOffsetId continues it.
Use -- before a positional query beginning with a hyphen.";

#[derive(Subcommand)]
enum Command {
    #[command(about = "Authenticate this CLI")]
    Auth {
        #[command(subcommand)]
        command: AuthCommand,
    },
    #[command(about = "Log in (shortcut for auth login)")]
    Login(AuthLoginArgs),
    #[command(about = "Log out (shortcut for auth logout)")]
    Logout,
    #[command(
        about = "Update the CLI to the latest release",
        visible_alias = "upgrade",
        args_conflicts_with_subcommands = true
    )]
    Update {
        #[arg(
            long,
            help = "Check for an update without downloading or installing it"
        )]
        check: bool,
        #[arg(
            long,
            value_enum,
            help = "Follow this release channel from now on: stable, or alpha for prereleases"
        )]
        channel: Option<update::UpdateChannel>,
        #[arg(
            long,
            help = "Run without prompts or elevation; respects automatic-update policy",
            conflicts_with_all = ["check", "channel"]
        )]
        background: bool,
        #[command(subcommand)]
        command: Option<UpdateAction>,
    },
    #[command(about = "Print diagnostic information about this CLI")]
    Doctor,
    #[command(about = "Install or update Inline's agent skill", alias = "skills")]
    Skill {
        #[command(subcommand)]
        command: SkillCommand,
    },
    #[command(
        about = "Install Inline's Codex or Claude Code plugin (skill + OAuth MCP)",
        visible_alias = "plugins"
    )]
    Plugin {
        #[command(subcommand)]
        command: PluginCommand,
    },
    #[command(
        about = "Set up this computer: sign in and enable every signed-in coding agent",
        args_conflicts_with_subcommands = true,
        after_help = "Without a subcommand, setup signs in if needed, finds Codex, Claude, OpenCode and Amp, sets up every one that is installed and signed in, and starts the background bridge. Run it again any time to add agents you install later.\nName one agent (for example `inline setup codex`) to set up only that agent with its own options."
    )]
    Setup {
        #[command(subcommand)]
        command: Option<SetupCommand>,
        #[command(flatten)]
        machine: SetupMachineArgs,
    },
    #[command(about = "Discover and configure installed local agents")]
    Agents {
        #[command(subcommand)]
        command: agents::AgentsCommand,
    },
    #[command(about = "Manage the local coding-agent bridge")]
    Bridge {
        #[command(subcommand)]
        command: BridgeCommand,
    },
    #[command(about = "Open Claude Code or Codex sessions from this machine in Inline")]
    Sessions {
        #[command(subcommand)]
        command: SessionsCommand,
    },
    #[command(
        about = "List chats and threads",
        visible_aliases = ["chat", "thread", "threads"]
    )]
    Chats {
        #[command(subcommand)]
        command: ChatsCommand,
    },
    #[command(
        about = "Arrange your sidebar: open, close, reorder, pin, archive, and folders",
        after_help = "Examples:\n  inline sidebar\n  inline sidebar open -c 123 --top\n  inline sidebar move -c 123 --after 456\n  inline sidebar pin -u 42\n  inline sidebar folder create --title Launch -c 123 -c 456\n  inline sidebar folder move 7 --top"
    )]
    Sidebar {
        #[command(subcommand)]
        command: Option<sidebar::SidebarCommand>,
    },
    #[command(about = "List users or fetch a user by id", visible_alias = "user")]
    Users {
        #[command(subcommand)]
        command: UsersCommand,
    },
    #[command(about = "Read and send messages", visible_alias = "message")]
    Messages {
        #[command(subcommand)]
        command: MessagesCommand,
    },
    #[command(about = "List spaces from your chats", visible_alias = "space")]
    Spaces {
        #[command(subcommand)]
        command: SpacesCommand,
    },
    #[command(about = "View or update notification settings")]
    Notifications {
        #[command(subcommand)]
        command: NotificationsCommand,
    },
    #[command(about = "Create tasks from messages (Linear, Notion)")]
    Tasks {
        #[command(subcommand)]
        command: TasksCommand,
    },

    #[command(about = "Bot operations", visible_alias = "bot")]
    Bots {
        #[command(subcommand)]
        command: BotsCommand,
    },

    #[command(about = "Send typing (compose) actions")]
    Typing {
        #[command(subcommand)]
        command: TypingCommand,
    },

    // Read-only shortcuts (desire paths).
    #[command(about = "Show current user (shortcut for auth me)", alias = "whoami")]
    Me,
    #[command(about = "Search messages (shortcut for messages search)", after_help = SEARCH_HELP)]
    Search(MessagesSearchArgs),
    #[command(
        about = "Stream matching messages and reactions as they arrive, for agents to wake on",
        visible_alias = "watch",
        after_help = listen::LISTEN_HELP
    )]
    Listen(listen::ListenArgs),
    #[command(
        about = "Export a clean markdown transcript (shortcut for messages transcript)",
        after_help = r#"Examples:
  inline transcript --chat-id 123 --limit 500 --download-media --media-dir ./feedback-media --output feedback.md
  inline transcript --chat-id 123 --limit 500 --download-media --output ./feedback-bundle
  inline transcript --chat-id 123 --from-msg-id 600 --limit 50 --output feedback.md
  inline transcript --chat-id 123 --limit 500 --output feedback.md
  inline transcript --chat-id 123 --message-id 91,92,100

One-pass review:
  Use --download-media to download photos/files and rewrite transcript links to local paths.
  If --output is a directory or no-extension bundle path, transcript writes transcript.md plus a media/ folder.
"#
    )]
    Transcript(MessagesTranscriptArgs),

    #[command(
        about = "Generate shell completions without signing in",
        visible_alias = "completions",
        after_help = "Examples:\n  inline completion bash > inline.bash\n  inline completion zsh > _inline\n  inline completion fish > inline.fish\n\nSource the generated script or place it in your shell's completion directory."
    )]
    Completion {
        #[arg(value_enum)]
        shell: clap_complete::Shell,
    },

    #[command(about = "Show local API schema info")]
    Schema {
        #[command(subcommand)]
        command: SchemaCommand,
    },
    #[command(about = "Print machine-readable CLI capabilities as JSON")]
    Capabilities {
        #[arg(value_name = "COMMAND", num_args = 0.., help = "Optional command path, for example: messages send")]
        path: Vec<String>,
    },
    #[command(about = "Discover CLI commands")]
    Cli {
        #[command(subcommand)]
        command: CliCommand,
    },
    #[command(about = "Let agents read and operate apps on this Mac")]
    ComputerUse {
        #[command(subcommand)]
        command: ComputerUseCommand,
    },
}

#[derive(Subcommand)]
enum ComputerUseCommand {
    #[command(
        about = "Serve computer-use tools over stdio MCP",
        after_help = "Inline's agent bridge gives this server to Claude, OpenCode, Amp, Antigravity, Pi and Grok Build sessions.\nTo use it in another agent:\n  claude mcp add computer -- inline computer-use mcp"
    )]
    Mcp,
}

#[derive(Subcommand)]
enum CliCommand {
    #[command(
        about = "Search CLI commands by describing a task",
        after_help = "Examples:\n  inline cli search \"send a file to a thread\"\n  inline cli search mute a chat --limit 3\n\nWorks offline without signing in. Prints a JSON array of {command, summary}.\nRun `<command> --help` or `inline capabilities <command path> --compact` for exact flags."
    )]
    Search(CliSearchArgs),
}

#[derive(Args)]
struct CliSearchArgs {
    #[arg(
        value_name = "TASK",
        required = true,
        num_args = 1..,
        help = "What you want to do, in plain words"
    )]
    query: Vec<String>,
    #[arg(
        long,
        short = 'L',
        default_value_t = cli_search::DEFAULT_LIMIT,
        value_parser = clap::value_parser!(u8).range(1..=(cli_search::MAX_LIMIT as i64)),
        help = "Maximum number of results (1-20)"
    )]
    limit: u8,
}

impl Command {
    /// Stable, argument-free command identity for privacy-safe diagnostics.
    fn telemetry_name(&self) -> &'static str {
        match self {
            Self::Auth { .. } => "auth",
            Self::Login(_) => "login",
            Self::Logout => "logout",
            Self::Update { .. } => "update",
            Self::Doctor => "doctor",
            Self::Skill { .. } => "skill",
            Self::Plugin { .. } => "plugin",
            Self::Setup { command, .. } => match command {
                None => "setup",
                Some(SetupCommand::Codex(_)) => "setup_codex",
                Some(SetupCommand::Opencode(_)) => "setup_opencode",
                Some(SetupCommand::Claude(_)) => "setup_claude",
                Some(SetupCommand::Amp(_)) => "setup_amp",
                Some(SetupCommand::Antigravity(_)) => "setup_antigravity",
                Some(SetupCommand::Pi(_)) => "setup_pi",
                Some(SetupCommand::Grok(_)) => "setup_grok",
                Some(SetupCommand::Dots(_)) => "setup_dots",
                Some(SetupCommand::Muse(_)) => "setup_muse",
                Some(SetupCommand::GrokBot(_)) => "setup_grokbot",
                Some(SetupCommand::Hermes(_)) => "setup_hermes",
                Some(SetupCommand::Openclaw(_)) => "setup_openclaw",
            },
            Self::ComputerUse { .. } => "computer_use_mcp",
            Self::Sessions { command } => match command {
                SessionsCommand::Open(_) => "sessions_open",
            },
            Self::Agents { command } => match command {
                agents::AgentsCommand::Discover => "agents_discover",
                agents::AgentsCommand::Setup(_) => "agents_setup",
            },
            Self::Bridge { command } => match command {
                BridgeCommand::Status => "bridge_status",
                BridgeCommand::Start => "bridge_start",
                BridgeCommand::Stop => "bridge_stop",
                BridgeCommand::Restart => "bridge_restart",
                BridgeCommand::Refresh => "bridge_refresh",
                BridgeCommand::Rollback => "bridge_rollback",
                BridgeCommand::Doctor => "bridge_doctor",
                BridgeCommand::Logs { .. } => "bridge_logs",
                BridgeCommand::Uninstall => "bridge_uninstall",
                BridgeCommand::Workspace { .. } => "bridge_workspace",
                BridgeCommand::Operators { .. } => "bridge_operators",
                BridgeCommand::Run(_) => "bridge_run",
                BridgeCommand::Supervise(_) => "bridge_supervise",
                BridgeCommand::ProviderHost(_) => "bridge_provider_host",
                BridgeCommand::InlineToolsMcp => "bridge_inline_tools_mcp",
                BridgeCommand::Dev { .. } => "bridge_dev",
            },
            Self::Chats { .. } => "chats",
            Self::Users { .. } => "users",
            Self::Messages { .. } => "messages",
            Self::Spaces { .. } => "spaces",
            Self::Notifications { .. } => "notifications",
            Self::Tasks { .. } => "tasks",
            Self::Bots { .. } => "bots",
            Self::Typing { .. } => "typing",
            Self::Sidebar { .. } => "sidebar",
            Self::Me => "me",
            Self::Search(_) => "search",
            Self::Listen(_) => "listen",
            Self::Transcript(_) => "transcript",
            Self::Completion { .. } => "completion",
            Self::Schema { .. } => "schema",
            Self::Capabilities { .. } => "capabilities",
            Self::Cli { command } => match command {
                CliCommand::Search(_) => "cli_search",
            },
        }
    }
}

#[derive(Subcommand)]
enum SetupCommand {
    #[command(about = "Set up Codex as a personal Inline bot")]
    Codex(SetupAgentArgs),
    #[command(about = "Set up OpenCode as a personal Inline bot")]
    Opencode(SetupAgentArgs),
    #[command(about = "Set up Claude as a personal Inline bot")]
    Claude(SetupAgentArgs),
    #[command(about = "Set up Amp as an experimental personal Inline bot")]
    Amp(SetupAgentArgs),
    #[command(about = "Set up Antigravity as an experimental personal Inline bot")]
    Antigravity(SetupAgentArgs),
    #[command(about = "Set up Pi as an experimental personal Inline bot")]
    Pi(SetupAgentArgs),
    #[command(about = "Set up Grok Build as an experimental personal Inline bot")]
    Grok(SetupAgentArgs),
    #[command(about = "Bridge your ChatGPT Dot into Inline as a personal bot")]
    Dots(SetupDotsArgs),
    /// Bridge your Muse (by Meta) main chat into Inline as a personal bot (experimental)
    ///
    /// Experimental and unofficial: not affiliated with or endorsed by Meta. It
    /// uses Muse's private web-app protocol, may stop working at any time, and
    /// is used at your own risk.
    Muse(SetupMuseArgs),
    /// Bridge each of your Grok bots into Inline as its own bot (experimental)
    ///
    /// Experimental and unofficial: not affiliated with or endorsed by xAI. It
    /// uses Grok Bot's private web-app protocol, may stop working at any time,
    /// and is used at your own risk.
    #[command(name = "grok-bot", alias = "grokbot")]
    GrokBot(SetupGrokBotArgs),
    #[command(about = "Set up Hermes as an Inline bot")]
    Hermes(agents::AgentsSetupArgs),
    #[command(about = "Set up OpenClaw as an Inline bot")]
    Openclaw(agents::AgentsSetupArgs),
}

#[derive(Subcommand)]
enum SkillCommand {
    #[command(about = "Install the bundled Inline skill for Codex")]
    Install {
        #[arg(
            long,
            help = "Overwrite Inline skill files that differ from this CLI's bundled version"
        )]
        force: bool,
    },
}

#[derive(Subcommand)]
enum PluginCommand {
    #[command(
        about = "Install the Inline plugin from its public Codex and Claude Code marketplaces",
        after_help = "The plugin bundles both the Inline skill and OAuth MCP server.\nWithout --host, it installs into every detected host.\nThe operation is idempotent and safe to repeat."
    )]
    Install {
        #[arg(long, value_enum, help = "Install only into this host")]
        host: Option<plugin::PluginHost>,
        #[arg(long, help = "Print the host commands without changing configuration")]
        dry_run: bool,
    },
}

#[derive(Args)]
struct SetupDotsArgs {
    #[arg(
        long,
        value_name = "NAME",
        help = "Bot name (defaults to your Dot's name)"
    )]
    name: Option<String>,
    #[arg(
        long,
        help = "Configure without installing a launchd/systemd service (containers run `inline bridge run` themselves)"
    )]
    no_service: bool,
    #[command(flatten)]
    sharing: bot_sharing::BotSharingArgs,
}

#[derive(Args)]
struct SetupMuseArgs {
    #[arg(
        long,
        value_name = "NAME",
        help = "Bot name (defaults to your Muse's name)"
    )]
    name: Option<String>,
    #[arg(
        long,
        value_name = "HOST:PORT",
        help = "SOCKS5 proxy for Muse traffic (Muse is only served in some regions); kept for later runs"
    )]
    socks5: Option<String>,
    #[arg(
        long,
        conflicts_with = "socks5",
        help = "Stop using a saved SOCKS5 proxy"
    )]
    no_socks5: bool,
    #[arg(long, value_name = "PATH", help = "Chrome or Chromium executable")]
    chrome: Option<PathBuf>,
    #[arg(
        long,
        value_name = "PATH",
        help = "Import muse.ai and meta.com cookies (a JSON list, or Playwright storage state) instead of signing in"
    )]
    import_cookies: Option<PathBuf>,
    #[arg(
        long,
        help = "Sign in to Muse with questions in this terminal instead of a Chrome window (automatic over SSH and without a display)"
    )]
    terminal: bool,
    #[arg(long, help = "Configure without installing a launchd/systemd service")]
    no_service: bool,
}

#[derive(Args)]
struct SetupMachineArgs {
    #[arg(
        long,
        value_name = "PATH",
        help = "Folder the agents work in (defaults to your home folder)"
    )]
    folder: Option<PathBuf>,
    #[arg(
        long,
        value_enum,
        value_delimiter = ',',
        value_name = "AGENT",
        help = "Set up only these agents, comma-separated (codex, claude, opencode, amp, dots)"
    )]
    only: Vec<agents::AgentTarget>,
}

#[derive(Args)]
struct SetupGrokBotArgs {
    #[arg(
        long,
        value_name = "NAME",
        help = "Name of the main bot (defaults to your main Grok bot's name)"
    )]
    name: Option<String>,
    #[arg(
        long,
        value_name = "PATH",
        help = "Chrome or Chromium executable for sign-in"
    )]
    chrome: Option<PathBuf>,
    #[arg(
        long,
        value_name = "PATH",
        help = "Import a grok.com session exported as DevTools cookie JSON instead of signing in"
    )]
    import_cookies: Option<PathBuf>,
    #[arg(long, help = "Configure without installing a launchd/systemd service")]
    no_service: bool,
}

#[derive(Args)]
struct SetupAgentArgs {
    #[arg(long, value_name = "PATH")]
    folder: Option<PathBuf>,
    #[arg(long, value_name = "NAME")]
    name: Option<String>,
    #[command(flatten)]
    sharing: bot_sharing::BotSharingArgs,
}

#[derive(Subcommand)]
enum SessionsCommand {
    #[command(
        about = "Open a session in an Inline thread that keeps syncing, to continue it from anywhere",
        after_help = "Examples:\n  inline sessions open --current\n  inline sessions open 75f54ba4-1558-4ce9-abba-d981a9582dfa --agent codex\n\nThe bridge on this machine opens it in your DM with the agent's bot, with the whole conversation. A session open in Claude's desktop app can be continued there with Continue here."
    )]
    Open(SessionsOpenArgs),
}

#[derive(Args)]
struct SessionsOpenArgs {
    #[arg(
        value_name = "SESSION_ID",
        help = "The session's id (as in `claude --resume <id>`)"
    )]
    session: Option<String>,
    #[arg(
        long,
        help = "The Claude Code or Codex session this command runs inside"
    )]
    current: bool,
    #[arg(
        long,
        value_enum,
        value_name = "AGENT",
        help = "claude or codex (detected inside either)"
    )]
    agent: Option<session_open::SessionAgent>,
    #[arg(
        long,
        default_value = "90s",
        value_name = "DURATION",
        help = "How long to wait for the bridge's answer"
    )]
    timeout: String,
}

#[derive(Subcommand)]
enum BridgeCommand {
    #[command(about = "Show bridge and provider health")]
    Status,
    #[command(about = "Start the background bridge")]
    Start,
    #[command(about = "Stop the background bridge")]
    Stop,
    #[command(about = "Restart the background bridge")]
    Restart,
    #[command(about = "Refresh the retained supervisor from the selected runtime only when idle")]
    Refresh,
    #[command(about = "Restore the previous bridge runtime after active work finishes")]
    Rollback,
    #[command(about = "Check the bridge installation")]
    Doctor,
    #[command(about = "Show recent bounded bridge logs")]
    Logs {
        #[arg(long, default_value_t = 100, value_parser = clap::value_parser!(u16).range(1..=500))]
        lines: u16,
    },
    #[command(
        about = "Remove the background service while preserving bots, credentials, and state"
    )]
    Uninstall,
    #[command(about = "Register or list local project folders without exposing paths to Inline")]
    Workspace {
        #[command(subcommand)]
        command: BridgeWorkspaceCommand,
    },
    #[command(
        about = "Show or change who can use the agents this machine runs",
        long_about = "Show or change who can use the agents this machine runs. These are the agents' bots, so this is the same access list as `inline bots access` and the apps."
    )]
    Operators {
        #[command(subcommand)]
        command: BridgeOperatorsCommand,
    },
    #[command(hide = true)]
    Run(BridgeRunArgs),
    #[command(hide = true)]
    Supervise(BridgeRunArgs),
    #[command(hide = true)]
    ProviderHost(BridgeProviderHostArgs),
    #[command(hide = true)]
    InlineToolsMcp,
    #[command(hide = true)]
    Dev {
        #[command(subcommand)]
        command: BridgeDevCommand,
    },
}

#[derive(Subcommand)]
enum UpdateAction {
    #[command(about = "Show the installed version, update channel and last update")]
    Status,
    #[command(about = "Turn automatic updates on or off, or change the update channel")]
    Config {
        #[arg(long, value_parser = ["on", "off"])]
        auto: Option<String>,
        #[arg(long, value_enum, conflicts_with = "app_channel")]
        channel: Option<update::UpdateChannel>,
        #[arg(long, value_enum)]
        app_channel: Option<update::UpdateChannel>,
        #[arg(
            long,
            requires = "app_channel",
            help = "Explicitly resume following the app channel"
        )]
        follow_app: bool,
        #[arg(
            long,
            help = "Register this explicitly installed executable for managed updates"
        )]
        register: bool,
    },
}

#[derive(Subcommand)]
enum BridgeWorkspaceCommand {
    #[command(about = "Register a local project folder for one configured agent")]
    Add {
        #[arg(value_name = "PATH")]
        path: PathBuf,
        #[arg(long, value_name = "PROVIDER")]
        provider: Option<String>,
    },
    #[command(about = "List registered project folders as opaque IDs")]
    List {
        #[arg(long, value_name = "PROVIDER")]
        provider: Option<String>,
    },
}

#[derive(Subcommand)]
enum BridgeOperatorsCommand {
    #[command(about = "Show who can use each agent")]
    List {
        #[arg(long, value_name = "PROVIDER")]
        provider: Option<String>,
    },
    #[command(about = "Let one person use every agent here, or one agent")]
    Add {
        #[arg(value_name = "USER_ID", value_parser = clap::value_parser!(i64).range(1..))]
        user_id: i64,
        #[arg(long, value_name = "PROVIDER")]
        provider: Option<String>,
    },
    #[command(about = "Stop one person from using every agent here, or one agent")]
    Remove {
        #[arg(value_name = "USER_ID", value_parser = clap::value_parser!(i64).range(1..))]
        user_id: i64,
        #[arg(long, value_name = "PROVIDER")]
        provider: Option<String>,
    },
}

#[derive(Args)]
struct BridgeRunArgs {
    #[arg(long, value_name = "PATH")]
    config: PathBuf,
    #[arg(long, hide = true)]
    trace: bool,
}

#[derive(Args)]
struct BridgeProviderHostArgs {
    #[arg(long, hide = true)]
    provider_id: Option<String>,
    #[arg(long, value_name = "PATH")]
    lock_file: PathBuf,
    #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
    command: Vec<OsString>,
}

#[derive(Subcommand)]
enum BridgeDevCommand {
    #[command(hide = true)]
    Codex(BridgeDevCodexArgs),
    #[command(hide = true)]
    Settings(BridgeDevSettingsArgs),
    #[command(hide = true)]
    ObserveTyping(BridgeDevObserveTypingArgs),
}

#[derive(Args)]
struct BridgeDevCodexArgs {
    #[arg(long, value_name = "PATH")]
    folder: PathBuf,
}

#[derive(Args)]
struct BridgeDevSettingsArgs {
    #[arg(long)]
    bot_user_id: i64,
    #[arg(long, value_parser = chat_id_arg)]
    chat_id: i64,
    #[arg(long, requires = "revision")]
    item: Option<String>,
    #[arg(long, requires = "item")]
    revision: Option<String>,
    #[arg(long, conflicts_with = "bool_value", requires = "item")]
    string_value: Option<String>,
    #[arg(long, conflicts_with = "string_value", requires = "item")]
    bool_value: Option<bool>,
}

#[derive(Args)]
struct BridgeDevObserveTypingArgs {
    #[arg(long)]
    bot_user_id: i64,
    #[arg(long, default_value_t = 30, value_parser = clap::value_parser!(u64).range(1..=60))]
    timeout_seconds: u64,
}

#[derive(Subcommand)]
enum AuthCommand {
    #[command(about = "Log in via the browser, Inline for Mac, email, or phone")]
    Login(AuthLoginArgs),
    #[command(about = "Show the currently authenticated user")]
    Me,
    #[command(about = "Clear the saved token")]
    Logout,
    #[command(about = "List account sessions and identify this CLI session")]
    Sessions,
    #[command(about = "Revoke an account session (asks for confirmation)")]
    RevokeSession(AuthRevokeSessionArgs),
}

#[derive(Args)]
struct AuthRevokeSessionArgs {
    #[arg(long, value_name = "ID", help = "Account session id")]
    session_id: i64,

    #[arg(long, short = 'y', help = "Skip confirmation prompt")]
    yes: bool,
}

#[derive(Args, Clone)]
pub(crate) struct AuthLoginArgs {
    #[arg(
        long,
        help = "Sign in using Inline's hosted browser flow",
        conflicts_with_all = ["email", "phone", "send_code", "code", "code_stdin", "challenge_token", "mac_app_bootstrap"]
    )]
    browser: bool,

    #[arg(
        long,
        help = "Print the hosted sign-in URL without opening it",
        requires = "browser"
    )]
    no_open: bool,

    #[arg(
        long,
        help = "Email address to send the login code to",
        conflicts_with = "phone"
    )]
    email: Option<String>,

    #[arg(
        long,
        help = "Phone number to send the login code to",
        conflicts_with = "email"
    )]
    phone: Option<String>,

    #[arg(
        long,
        help = "Send a login code and exit (for two-step non-interactive login)",
        conflicts_with_all = ["code", "code_stdin"]
    )]
    send_code: bool,

    #[arg(
        long,
        value_name = "CODE",
        help = "Verify a login code and save the resulting token",
        conflicts_with_all = ["send_code", "code_stdin"]
    )]
    code: Option<String>,

    #[arg(
        long,
        help = "Read the login code from piped stdin",
        conflicts_with_all = ["send_code", "code"]
    )]
    code_stdin: bool,

    #[arg(
        long,
        value_name = "TOKEN",
        help = "Legacy email challenge token (not used by V3 login)",
        conflicts_with = "send_code"
    )]
    challenge_token: Option<String>,

    #[arg(
      long,
      hide = true,
      conflicts_with_all = ["email", "phone", "send_code", "code", "code_stdin", "challenge_token", "browser", "no_open"]
    )]
    mac_app_bootstrap: bool,

    #[arg(long, hide = true, value_name = "ID", requires = "mac_app_bootstrap")]
    expected_user_id: Option<i64>,
}

#[derive(Subcommand)]
enum SchemaCommand {
    #[command(about = "Print the bundled protobuf schema (.proto sources)")]
    Proto,
    #[command(
        about = "Print machine-readable CLI command metadata",
        after_help = "Examples:\n  inline schema commands\n  inline schema commands messages send\n  inline capabilities chat ls --compact"
    )]
    Commands {
        #[arg(value_name = "COMMAND", num_args = 0.., help = "Optional command path")]
        path: Vec<String>,
    },
}

#[derive(Subcommand)]
enum ChatsCommand {
    #[command(
        about = "List chats with last message and unread count",
        visible_alias = "ls"
    )]
    List(ChatsListArgs),
    #[command(about = "Fetch a chat by id or user", visible_alias = "view")]
    Get(ChatsGetArgs),
    #[command(about = "List direct/group participants (excludes inherited root-chat access)")]
    Participants(ChatsParticipantsArgs),
    #[command(about = "Add a participant to a chat")]
    AddParticipant(ChatsParticipantArgs),
    #[command(about = "Remove a participant from a chat")]
    RemoveParticipant(ChatsParticipantArgs),
    #[command(about = "Create a new chat or thread")]
    Create(ChatsCreateArgs),
    #[command(
        about = "Create a child or reply thread",
        after_help = "Children inherit root-chat access, plus their own direct/group grants. Participants added only to an intermediate child are not automatically inherited by its descendants. With --message-id, an existing reply thread is reused without changing its title, description, emoji, or participants. Metadata and participants apply only to a new child; reuse does not repair older creator membership.",
        visible_aliases = ["create-reply", "reply-thread", "create-subthread"]
    )]
    Subthread(ChatsCreateSubthreadArgs),
    #[command(about = "Create a private chat (DM)")]
    CreateDm(ChatsCreateDmArgs),
    #[command(about = "Move a private thread between Home and a space")]
    Move(ChatsMoveArgs),
    #[command(about = "Update chat visibility (public/private)")]
    UpdateVisibility(ChatsUpdateVisibilityArgs),
    #[command(about = "Rename a chat or thread")]
    Rename(ChatsRenameArgs),
    #[command(about = "Mark a chat or DM as unread")]
    MarkUnread(ChatsMarkUnreadArgs),
    #[command(about = "Mark a chat or DM as read")]
    MarkRead(ChatsMarkReadArgs),
    #[command(about = "Archive a chat or DM")]
    Archive(ChatsGetArgs),
    #[command(about = "Unarchive a chat or DM")]
    Unarchive(ChatsGetArgs),
    #[command(about = "Follow a reply thread")]
    Follow(ChatsChatIdArgs),
    #[command(about = "Stop following a reply thread")]
    Unfollow(ChatsChatIdArgs),
    #[command(about = "Restore the default reply-thread follow policy")]
    FollowDefault(ChatsChatIdArgs),
    #[command(about = "Delete a chat (space thread)")]
    Delete(ChatsDeleteArgs),
}

#[derive(Subcommand)]
enum BotsCommand {
    #[command(
        about = "List bots you can access",
        visible_alias = "ls",
        after_help = "For each bot's output mode and who it's shared with, run `inline bots settings`."
    )]
    List(BotsListArgs),
    #[command(about = "Create a new bot")]
    Create(BotsCreateArgs),
    #[command(about = "Reveal a bot token by bot user id")]
    RevealToken(BotsBotArgs),
    #[command(
        about = "Show a bot you own with its agent settings and access",
        visible_alias = "view"
    )]
    Get(BotsBotArgs),
    #[command(
        about = "Change a bot's name or username",
        after_help = "Examples:\n  inline bots update --bot-user-id 42 --name \"Deploy Bot\"\n  inline bots update --bot-user-id 42 --username deploy_bot\n\nUsernames must end with \"bot\"."
    )]
    Update(BotsUpdateArgs),
    #[command(about = "Upload an image and set it as a bot's profile photo")]
    SetPhoto(BotsSetPhotoArgs),
    #[command(about = "Remove a bot's profile photo")]
    RemovePhoto(BotsBotArgs),
    #[command(about = "Clear a bot's animated avatar")]
    ClearAvatar(BotsBotArgs),
    #[command(about = "Rotate a bot token and print the new one (asks for confirmation)")]
    RotateToken(BotsConfirmArgs),
    #[command(about = "Delete a bot (asks for confirmation)")]
    Delete(BotsConfirmArgs),
    #[command(
        about = "Show or change bots' agent settings, such as friendly or detailed output, for one bot or all of them",
        after_help = "Examples:\n  inline bots settings                                   # every bot you own: output mode and who it's shared with\n  inline bots settings --all --output-mode friendly      # all your bots at once\n  inline bots settings --bot-user-id 42,43 --output-mode detailed\n  inline bots settings --filter hermes --output-mode friendly --dry-run\n  inline bots settings --all --except 42 --output-mode friendly\n  inline bots settings --bot-user-id 42\n  inline bots settings --bot-user-id 42 --output-mode default\n  inline bots settings --bot-user-id 42 --chat-id 7 --output-mode detailed\n\nWithout --output-mode, prints the current settings. Detailed shows every step; friendly shows no tool chatter and a plain-language answer; default clears the choice (the agent's default, detailed).\nBulk changes skip bots already set, report each bot, and exit 1 if any bot failed. --dry-run previews without changing anything.\nThe owner and people with configure access can change them."
    )]
    Settings(BotsSettingsArgs),
    #[command(about = "List, grant, or revoke access to one bot or many, and open or close them")]
    Access {
        #[command(subcommand)]
        command: BotsAccessCommand,
    },
}

#[derive(Subcommand)]
enum BotsAccessCommand {
    #[command(
        about = "List who can message a bot, or who each of your bots is shared with",
        visible_alias = "ls",
        after_help = "Examples:\n  inline bots access list                    # every bot you own: shared with only you, everyone, or people and spaces\n  inline bots access list --bot-user-id 42   # one bot's access list"
    )]
    List(BotsAccessListArgs),
    #[command(
        about = "Grant or replace one person's access to one bot or many",
        after_help = "Examples:\n  inline bots access grant --bot-user-id 42 --user-id 7\n  inline bots access grant --bot-user-id 42 --space-id 3\n  inline bots access grant --bot-user-id 42 --user-id 7 --admin\n  inline bots access grant --bot-user-id 42 --user-id 7 --operations invoke,steer,approve\n  inline bots access grant --all --user-id 7          # on every bot you own\n\nReplaces the person's existing operations. Defaults to invoke,steer. An admin manages the bot with you; only you can delete it."
    )]
    Grant(BotsAccessGrantArgs),
    #[command(
        about = "Revoke one person's access to one bot or many",
        after_help = "Examples:\n  inline bots access revoke --bot-user-id 42 --user-id 7\n  inline bots access revoke --all --user-id 7 --dry-run"
    )]
    Revoke(BotsAccessUserArgs),
    #[command(
        about = "Let anyone on Inline message a bot",
        after_help = "Examples:\n  inline bots access open --bot-user-id 42\n\nFor bots meant for everyone, like a support or team bot. The bot's own software still decides who it answers; an Inline agent bridge keeps answering only its owner and access list, and ChatGPT Dots, Muse and Grok Bot only their owner for now."
    )]
    Open(BotsBulkArgs),
    #[command(
        about = "Limit one bot or many to their owner and access list (Shared With: only you)",
        after_help = "Examples:\n  inline bots access close --bot-user-id 42\n  inline bots access close --all              # every bot you own\n  inline bots access close --all --dry-run\n\nPeople and spaces on a bot's access list keep their access; revoke them with `inline bots access revoke`."
    )]
    Close(BotsBulkArgs),
}

#[derive(Subcommand)]
enum TypingCommand {
    #[command(about = "Start typing")]
    Start(TypingArgs),
    #[command(about = "Stop typing (clear compose action)")]
    Stop(TypingArgs),
}

#[derive(Args)]
struct ChatsListArgs {
    #[command(flatten)]
    scope: ChatListScope,

    #[arg(
        long,
        help = "Include all accessible linked subthreads, even without a visible dialog"
    )]
    include_subthreads: bool,

    #[arg(long, short = 'L', help = "Maximum number of chats to return")]
    limit: Option<usize>,

    #[arg(long, help = "Offset into the chat list")]
    offset: Option<usize>,

    #[arg(long, short = 'f', help = "Filter chats by name, space, or id")]
    filter: Option<String>,

    #[arg(
        long,
        conflicts_with = "json",
        help = "Print only chat ids (one per line)"
    )]
    ids: bool,

    #[arg(
        long,
        help = "Require exactly one match and print only its chat id",
        conflicts_with_all = ["ids", "limit", "offset", "json"],
        requires = "filter"
    )]
    id: bool,
}

#[derive(Args)]
struct ChatsGetArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,
}

#[derive(Args)]
struct ChatsChatIdArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Reply thread chat id")]
    chat_id: i64,
}

#[derive(Args)]
struct ChatsParticipantsArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id")]
    chat_id: i64,
}

#[derive(Args)]
struct ChatsParticipantArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id")]
    chat_id: i64,

    #[arg(long, help = "User id")]
    user_id: i64,
}

#[derive(Args)]
struct ChatsCreateArgs {
    #[arg(long, help = "Chat title")]
    title: String,

    #[arg(long, help = "Space id (for threads within a space)")]
    space_id: Option<i64>,

    #[arg(long, help = "Optional chat description")]
    description: Option<String>,

    #[arg(long, help = "Optional emoji for the chat icon")]
    emoji: Option<String>,

    #[arg(
        long,
        conflicts_with = "participants",
        help = "Create a public chat (requires --space-id)",
        requires = "space_id"
    )]
    public: bool,

    #[arg(
        long = "participant",
        value_name = "USER_ID",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Participant user id (repeatable)"
    )]
    participants: Vec<i64>,
}

#[derive(Args)]
struct ChatsCreateSubthreadArgs {
    #[arg(long, value_parser = chat_id_arg, help = "Parent chat id")]
    parent_chat_id: i64,

    #[arg(long, help = "Parent message id (creates or reuses its reply thread)")]
    message_id: Option<i64>,

    #[arg(long, help = "Optional title for a new child (ignored on reuse)")]
    title: Option<String>,

    #[arg(long, help = "Optional description for a new child (ignored on reuse)")]
    description: Option<String>,

    #[arg(long, help = "Optional emoji for a new child (ignored on reuse)")]
    emoji: Option<String>,

    #[arg(
        long = "participant",
        value_name = "USER_ID",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Additional direct participant for a new child (repeatable; ignored on reuse); root-chat access is retained"
    )]
    participants: Vec<i64>,
}

#[derive(Args)]
struct ChatsCreateDmArgs {
    #[arg(long, help = "User id to start a DM with")]
    user_id: i64,
}

#[derive(Args)]
struct ChatsMoveArgs {
    #[arg(long, value_parser = chat_id_arg, help = "Private thread id")]
    chat_id: i64,

    #[arg(
        long,
        help = "Destination space id",
        conflicts_with = "home",
        required_unless_present = "home"
    )]
    space_id: Option<i64>,

    #[arg(long, help = "Move the thread to Home", conflicts_with = "space_id")]
    home: bool,
}

impl ChatsCreateSubthreadArgs {
    fn input(self) -> Result<proto::CreateSubthreadInput, Box<dyn std::error::Error>> {
        let parent_chat_id = validate_positive_id_arg("--parent-chat-id", self.parent_chat_id)?;
        let parent_message_id = validate_optional_message_id_arg("--message-id", self.message_id)?;
        validate_positive_ids_arg("--participant", &self.participants)?;
        Ok(proto::CreateSubthreadInput {
            parent_chat_id,
            parent_message_id,
            title: trimmed_optional(self.title),
            description: trimmed_optional(self.description),
            emoji: trimmed_optional(self.emoji),
            participants: self
                .participants
                .into_iter()
                .map(|user_id| proto::InputChatParticipant {
                    user_id: Some(user_id),
                    group_id: None,
                })
                .collect(),
            agent_context: None,
            reserved_chat_id: None,
        })
    }
}

impl ChatsMoveArgs {
    fn input(self) -> Result<proto::MoveThreadInput, Box<dyn std::error::Error>> {
        let chat_id = validate_positive_id_arg("--chat-id", self.chat_id)?;
        let space_id = validate_optional_positive_id_arg("--space-id", self.space_id)?;
        if self.home == space_id.is_some() {
            return Err(CliError::invalid_args("Provide --space-id or --home").into());
        }
        Ok(proto::MoveThreadInput { chat_id, space_id })
    }
}

#[derive(Args)]
#[command(group(clap::ArgGroup::new("visibility").required(true).args(["public", "private"])))]
struct ChatsUpdateVisibilityArgs {
    #[arg(long, value_parser = chat_id_arg, help = "Chat id (space thread)")]
    chat_id: i64,

    #[arg(long, help = "Make the chat public", conflicts_with_all = ["private", "participants"])]
    public: bool,

    #[arg(long, help = "Make the chat private", conflicts_with = "public")]
    private: bool,

    #[arg(
        long = "participant",
        value_name = "USER_ID",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Participant user id (repeatable, required for private chats)"
    )]
    participants: Vec<i64>,
}

#[derive(Args)]
struct ChatsRenameArgs {
    #[arg(long, value_parser = chat_id_arg, help = "Chat id (space thread)")]
    chat_id: i64,

    #[arg(long, help = "New chat/thread title")]
    title: String,

    #[arg(long, help = "Optional emoji for the chat icon")]
    emoji: Option<String>,
}

#[derive(Args)]
struct ChatsMarkUnreadArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,
}

#[derive(Args)]
struct ChatsMarkReadArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(long, help = "Max message id to mark as read")]
    max_id: Option<i64>,
}

#[derive(Args)]
struct ChatsDeleteArgs {
    #[arg(long, value_parser = chat_id_arg, help = "Chat id (space thread)")]
    chat_id: i64,

    #[arg(long, short = 'y', help = "Skip confirmation prompt")]
    yes: bool,
}

#[derive(Subcommand)]
enum UsersCommand {
    #[command(
        about = "List users that appear in your chats",
        visible_aliases = ["ls", "search", "find"]
    )]
    List(UsersListArgs),
    #[command(
        about = "Fetch a user by id from the chat list payload",
        visible_alias = "view"
    )]
    Get(UserGetArgs),
}

#[derive(Args)]
struct UsersListArgs {
    #[arg(
        long,
        short = 'f',
        help = "Filter users by name, username, email, or phone"
    )]
    filter: Option<String>,

    #[arg(
        long,
        conflicts_with = "json",
        help = "Print only user ids (one per line)"
    )]
    ids: bool,

    #[arg(
        long,
        help = "Require exactly one match and print only its user id",
        conflicts_with_all = ["ids", "json"],
        requires = "filter"
    )]
    id: bool,
}

#[derive(Args)]
struct UserGetArgs {
    #[arg(long, help = "User id")]
    id: i64,
}

#[derive(Args)]
struct BotsListArgs {
    #[arg(long, short = 'f', help = "Filter bots by name or username")]
    filter: Option<String>,

    #[arg(
        long,
        conflicts_with = "json",
        help = "Print only bot user ids (one per line)"
    )]
    ids: bool,

    #[arg(
        long,
        help = "Require exactly one match and print only its user id",
        conflicts_with_all = ["ids", "json"],
        requires = "filter"
    )]
    id: bool,
}

#[derive(Args)]
struct BotsCreateArgs {
    #[arg(long, help = "Bot display name")]
    name: String,

    #[arg(long, help = "Bot username (without @)")]
    username: String,

    #[arg(long, help = "Optional space id to add the bot to")]
    add_to_space: Option<i64>,

    #[command(flatten)]
    sharing: bot_sharing::BotSharingArgs,

    #[arg(
        long,
        help = "Let anyone on Inline message the bot (a new bot is private otherwise)"
    )]
    open: bool,
}

#[derive(Args)]
struct BotsBotArgs {
    #[arg(long, help = "Bot user id")]
    bot_user_id: i64,
}

#[derive(Args)]
struct BotsConfirmArgs {
    #[arg(long, help = "Bot user id")]
    bot_user_id: i64,

    #[arg(long, short = 'y', help = "Skip confirmation prompt")]
    yes: bool,
}

#[derive(Args)]
#[command(group(clap::ArgGroup::new("changes").required(true).multiple(true).args(["name", "username"])))]
struct BotsUpdateArgs {
    #[arg(long, help = "Bot user id")]
    bot_user_id: i64,

    #[arg(long, help = "New display name")]
    name: Option<String>,

    #[arg(long, help = "New username (without @; must end with \"bot\")")]
    username: Option<String>,
}

#[derive(Args)]
struct BotsSetPhotoArgs {
    #[arg(long, help = "Bot user id")]
    bot_user_id: i64,

    #[arg(long, value_name = "PATH", help = "Image file to upload")]
    file: PathBuf,
}

#[derive(Args)]
struct BotsSettingsArgs {
    #[command(flatten)]
    selection: bots::BotSelectionArgs,

    #[arg(
        long,
        conflicts_with = "chat_id",
        help = "Preview a bulk change without making it"
    )]
    dry_run: bool,

    #[arg(
        long,
        value_enum,
        help = "Select an output mode for the bot or --chat-id thread. Use default to clear the selection."
    )]
    output_mode: Option<bots::BotOutputMode>,

    #[arg(long, value_parser = chat_id_arg, help = "Thread to show or change the output mode for")]
    chat_id: Option<i64>,
}

#[derive(Args)]
struct BotsAccessGrantArgs {
    #[command(flatten)]
    selection: bots::BotSelectionArgs,

    #[arg(long, help = "Preview a bulk change without making it")]
    dry_run: bool,

    #[command(flatten)]
    subject: BotsAccessSubjectArgs,

    #[arg(
        long,
        value_enum,
        value_delimiter = ',',
        num_args = 1..,
        conflicts_with = "admin",
        help = "Allowed operations (comma-separated; default invoke,steer)"
    )]
    operations: Vec<bots::BotGrantOperation>,

    #[arg(
        long,
        help = "Make them an admin: they manage access, profile, settings and token with you (invoke,steer,configure)"
    )]
    admin: bool,
}

#[derive(Args)]
struct BotsAccessUserArgs {
    #[command(flatten)]
    selection: bots::BotSelectionArgs,

    #[arg(long, help = "Preview a bulk change without making it")]
    dry_run: bool,

    #[command(flatten)]
    subject: BotsAccessSubjectArgs,
}

#[derive(Args)]
struct BotsAccessListArgs {
    #[command(flatten)]
    selection: bots::BotSelectionArgs,
}

/// One bot (`--bot-user-id 42`), several, or all of yours, with a preview.
#[derive(Args)]
struct BotsBulkArgs {
    #[command(flatten)]
    selection: bots::BotSelectionArgs,

    #[arg(long, help = "Preview a bulk change without making it")]
    dry_run: bool,
}

/// Who an access grant is for: one person, everyone in a space, or everyone in a user group.
#[derive(Args, Clone, Debug)]
#[group(required = true, multiple = false)]
pub(crate) struct BotsAccessSubjectArgs {
    #[arg(long, help = "A person's user id")]
    pub(crate) user_id: Option<i64>,

    #[arg(long, help = "Everyone in this space (you must be a member)")]
    pub(crate) space_id: Option<i64>,

    #[arg(long, help = "Everyone in this user group")]
    pub(crate) group_id: Option<i64>,
}

#[derive(Args)]
struct TypingArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,
}

#[derive(Subcommand)]
enum MessagesCommand {
    #[command(
        about = "List messages for a chat or user",
        visible_alias = "ls",
        after_help = r#"Examples:
  inline messages list --chat-id 123 --limit 50
  inline messages list --chat-id 123 --include-threads --json
  inline messages list --chat-id 123 --thread 456

Reply threads are separate child chats, so their replies are not in the
parent chat's history. Rows with a thread show "↳ N replies in thread ID";
--include-threads also reads the threads of the 20 newest threaded messages
(newest --thread-limit replies each); JSON adds threadReplies[] and, past the
cap, threadsSkipped. --thread lists one parent message's thread.
"#
    )]
    List(MessagesListArgs),
    #[command(about = "Search messages in every chat, or in one", after_help = SEARCH_HELP)]
    Search(MessagesSearchArgs),
    #[command(
        about = "Fetch one or more messages by id",
        visible_alias = "view",
        after_help = r#"Examples:
  inline messages get --chat-id 123 --message-id 456
  inline messages get --chat-id 123 --message-id 91,92,100 --json
  inline messages get --chat-id 123 --message-id 91-100 --json --compact
"#
    )]
    Get(MessagesGetArgs),
    #[command(about = "Send a Markdown message to a chat or user", after_help = MESSAGE_SEND_HELP)]
    Send(MessagesSendArgs),
    #[command(
        about = "Block until new messages arrive in a chat, then print them",
        after_help = MESSAGE_WAIT_HELP
    )]
    Wait(MessagesWaitArgs),
    #[command(
        about = "Forward messages between chats or DMs",
        after_help = "Examples:\n  inline messages forward --from-user-id 42 --to-chat-id 123 --message-id 91,92,100 --json --receipt\n  inline messages forward --from-chat-id 123 --to-user-id 42 --message-id 91-100\n\nPreserves selector order and duplicates. Failures may leave delivered messages; inspect the destination before retrying. --receipt omits raw updates from successful JSON output."
    )]
    Forward(MessagesForwardArgs),
    #[command(
        about = "Export messages as json, jsonl, markdown, or csv",
        after_help = r#"Examples:
  inline messages export --chat-id 123 --limit 500 --format markdown --output feedback.md
  inline messages export --chat-id 123 --limit 500 --format markdown --download-media --output ./feedback-bundle
  inline messages export --chat-id 123 --limit 500 --format markdown --download-media --media-dir ./feedback-media --output feedback.md
  inline messages export --chat-id 123 --limit 500 --format json --output feedback.json
  inline messages export --chat-id 123 --message-id 91,92,100 --format jsonl
  inline messages export --chat-id 123 --from-msg-id 600 --limit 50 --format markdown --output feedback.md

Output directories:
  If --output is a directory, export writes transcript.<format> inside it.
  With --download-media, a no-extension output path is treated as a bundle directory.
  With --download-media and no --media-dir, media files go in ./media inside that directory.
"#
    )]
    Export(MessagesExportArgs),
    #[command(
        about = "Export a clean markdown transcript",
        after_help = r#"Examples:
  inline transcript --chat-id 123 --limit 500 --download-media --media-dir ./feedback-media --output feedback.md
  inline transcript --chat-id 123 --limit 500 --download-media --output ./feedback-bundle
  inline transcript --chat-id 123 --from-msg-id 600 --limit 50 --output feedback.md
  inline messages transcript --chat-id 123 --limit 500 --output feedback.md
  inline messages transcript --chat-id 123 --message-id 91,92,100

One-pass review:
  Use --download-media to download photos/files and rewrite transcript links to local paths.
  If --output is a directory or no-extension bundle path, transcript writes transcript.md plus a media/ folder.
"#
    )]
    Transcript(MessagesTranscriptArgs),
    #[command(
        about = "Download media from one or more messages",
        after_help = r#"Examples:
  inline messages download --chat-id 123 --message-id 456 --dir ./media
  inline messages download --chat-id 123 --message-id 80-100 --dir ./media --parallel 8
  inline messages download --user-id 42 --message-id 3,7,13,14 --dir ./media
  inline messages download --chat-id 123 --from-msg-id 600 --limit 50 --dir ./media

Batch behavior:
  Ranges and comma selectors skip messages without media instead of failing the command.
  Human output reports downloaded, skipped, missing, and failed counts; --json includes details.
"#
    )]
    Download(MessagesDownloadArgs),
    #[command(about = "Delete message(s) by id (asks for confirmation)")]
    Delete(MessagesDeleteArgs),
    #[command(about = "Edit a message")]
    Edit(MessagesEditArgs),
    #[command(about = "Add an emoji reaction to a message")]
    AddReaction(MessagesReactionArgs),
    #[command(about = "Delete an emoji reaction from a message")]
    DeleteReaction(MessagesReactionArgs),
    #[command(about = "Pin a message for everyone in the chat")]
    Pin(MessagesPinArgs),
    #[command(about = "Unpin a message for everyone in the chat")]
    Unpin(MessagesPinArgs),
}

#[derive(Args)]
struct MessagesListArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(
        long,
        short = 'L',
        help = "Maximum messages to fetch before local page filters"
    )]
    limit: Option<i32>,

    #[arg(long, help = "Offset message id for pagination")]
    offset_id: Option<i64>,

    #[arg(long, help = "Only include messages with media")]
    has_media: bool,

    #[arg(long, help = "Only include messages with empty or missing text")]
    empty_text: bool,

    #[arg(long, help = "Only include forwarded messages")]
    forwarded: bool,

    #[arg(
        long,
        value_name = "LANG",
        help = "Translate messages to language code (e.g., en)"
    )]
    translate: Option<String>,

    #[arg(
        long,
        value_name = "TIME",
        help = "Filter this fetched page since time (e.g., yesterday, 2h ago, 2024-01-15)"
    )]
    since: Option<String>,

    #[arg(
        long,
        value_name = "TIME",
        help = "Filter this fetched page until time; a day counts to its end (e.g., today, 1d ago, 2024-01-20)"
    )]
    until: Option<String>,

    #[arg(
        long,
        help = "Only this author user ID within the fetched page (not the DM target)"
    )]
    sender_id: Option<i64>,

    #[arg(long, conflicts_with_all = ["json", "translate"], help = "Print only message ids (one per line; skips name lookups)")]
    ids: bool,

    #[arg(
        long,
        conflicts_with_all = ["ids", "translate", "thread"],
        help = "Also read the reply threads of the 20 newest threaded messages and show replies under each parent"
    )]
    include_threads: bool,

    #[arg(
        long,
        value_name = "N",
        default_value_t = DEFAULT_THREAD_REPLY_LIMIT,
        requires = "include_threads",
        help = "Newest replies to show per thread with --include-threads"
    )]
    thread_limit: i32,

    #[arg(
        long,
        value_name = "MESSAGE_ID",
        help = "List the reply thread of this parent message in the given chat (never creates one)"
    )]
    thread: Option<i64>,
}

const DEFAULT_THREAD_REPLY_LIMIT: i32 = 10;

#[derive(Args)]
struct MessagesSearchArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(
        long,
        short = 'q',
        help = "Search query (repeatable)",
        conflicts_with = "search_text"
    )]
    query: Vec<String>,

    #[arg(
        value_name = "QUERY",
        help = "Search phrase (alternative to --query)",
        conflicts_with = "query"
    )]
    search_text: Option<String>,

    #[arg(
        long,
        conflicts_with_all = ["chat_id", "user_id"],
        help = "Search across chats in this space only"
    )]
    space_id: Option<i64>,

    #[arg(
        long,
        conflicts_with_all = ["chat_id", "user_id"],
        help = "Continue a search across chats from its nextCursor"
    )]
    cursor: Option<String>,

    #[arg(long, help = "Offset message id for search pagination in one chat")]
    offset_id: Option<i64>,

    #[arg(
        long,
        short = 'L',
        help = "Maximum search matches to fetch before local page filters"
    )]
    limit: Option<i32>,

    #[arg(
        long,
        value_name = "LANG",
        help = "Translate search results to language code (e.g., en)"
    )]
    translate: Option<String>,

    #[arg(
        long,
        value_name = "TIME",
        help = "Only messages since TIME (e.g., yesterday, 2h ago)"
    )]
    since: Option<String>,

    #[arg(
        long,
        value_name = "TIME",
        help = "Only messages until TIME; a day counts to its end (e.g., today, 1d ago)"
    )]
    until: Option<String>,

    #[arg(
        long,
        help = "Only messages from this author user ID (not the DM target)"
    )]
    sender_id: Option<i64>,

    #[arg(long, conflicts_with_all = ["json", "translate"], help = "Print only ids, one result per line (chat id and message id when searching across chats)")]
    ids: bool,

    #[arg(
        long,
        value_enum,
        help = "Search by media type (query text is optional in one chat)"
    )]
    filter: Option<MessageSearchFilter>,
}

#[derive(Clone, Copy, clap::ValueEnum)]
enum MessageSearchFilter {
    Photos,
    Videos,
    PhotoVideo,
    Documents,
    Links,
    VoiceMemos,
}

impl MessageSearchFilter {
    fn protocol_value(self) -> i32 {
        use proto::SearchMessagesFilter as Filter;
        (match self {
            Self::Photos => Filter::FilterPhotos,
            Self::Videos => Filter::FilterVideos,
            Self::PhotoVideo => Filter::FilterPhotoVideo,
            Self::Documents => Filter::FilterDocuments,
            Self::Links => Filter::FilterLinks,
            Self::VoiceMemos => Filter::FilterVoiceMemos,
        }) as i32
    }
}

impl MessagesSearchArgs {
    fn input(&self) -> Result<proto::SearchMessagesInput, Box<dyn std::error::Error>> {
        let limit = validate_message_limit(self.limit)?;
        let offset_id = validate_optional_message_id_arg("--offset-id", self.offset_id)?;
        let peer = input_peer_from_args(self.chat_id, self.user_id)?;
        let query = self
            .search_text
            .as_ref()
            .map(std::slice::from_ref)
            .unwrap_or(self.query.as_slice());
        let queries = if query.is_empty() && self.filter.is_some() {
            Vec::new()
        } else {
            normalize_search_queries(query)?
        };
        Ok(proto::SearchMessagesInput {
            peer_id: Some(peer),
            queries,
            limit,
            offset_id,
            filter: self.filter.map(MessageSearchFilter::protocol_value),
            count_only: None,
        })
    }
}

const MESSAGE_WAIT_HELP: &str = r#"Examples:
  inline messages wait --user-id 42 --after 9001 --timeout 2h --json
  inline messages wait --chat-id 123 --after 9001 --sender-id 42 --settle 30s --json
  inline messages wait --chat-id 123 --thread 456 --after 789 --json

Pass the id of the message you just sent as --after: replies that landed
before the wait started are returned immediately. Without --after the wait
starts at the chat's latest message.

By default only messages from other people count; --sender-id narrows that to
one author and --include-own counts yours too. The command exits on the first
match, or with --settle keeps collecting until the chat is quiet for that long.

Output: matching messages oldest first, plus "cursor" (the highest message id
examined) and "timedOut". Pass the cursor as --after to wait again without
gaps or repeats. Exit status is 0 with messages and 124 on timeout. Dropped
connections are retried until the timeout.
"#;

#[derive(Args)]
struct MessagesWaitArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(
        long,
        value_name = "MESSAGE_ID",
        help = "Wait in the reply thread of this parent message (never creates one)"
    )]
    thread: Option<i64>,

    #[arg(
        long,
        value_name = "MESSAGE_ID",
        help = "Return messages newer than this id, including ones already sent (default: the chat's latest message)"
    )]
    after: Option<i64>,

    #[arg(
        long,
        value_name = "USER_ID",
        conflicts_with = "include_own",
        help = "Only count messages from this author"
    )]
    sender_id: Option<i64>,

    #[arg(long, help = "Also count messages sent by your account")]
    include_own: bool,

    #[arg(
        long,
        value_name = "DURATION",
        default_value = "10m",
        help = "Give up after this long, e.g. 90s, 30m, 2h (max 24h)"
    )]
    timeout: String,

    #[arg(
        long,
        value_name = "DURATION",
        default_value = "0s",
        help = "After the first match, keep collecting until no new message arrives for this long"
    )]
    settle: String,

    #[arg(
        long,
        value_name = "DURATION",
        default_value = "3s",
        hide = true,
        help = "Delay between history reads (min 1s)"
    )]
    poll_interval: String,
}

#[derive(Args)]
struct MessagesGetArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(
        long = "message-id",
        value_name = "ID[,ID|START-END]",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Message id selector. Supports single IDs, comma lists, ranges, and repeated flags."
    )]
    message_ids: Vec<String>,

    #[arg(
        long,
        value_name = "LANG",
        help = "Translate message to language code (e.g., en)"
    )]
    translate: Option<String>,
}

#[derive(Args)]
struct MessagesPinArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(long, help = "Message id")]
    message_id: i64,
}

impl MessagesPinArgs {
    fn input(self, unpin: bool) -> Result<proto::PinMessageInput, Box<dyn std::error::Error>> {
        Ok(proto::PinMessageInput {
            peer_id: Some(input_peer_from_args(self.chat_id, self.user_id)?),
            message_id: validate_message_id_arg("--message-id", self.message_id)?,
            unpin,
        })
    }
}

const MESSAGE_SEND_HELP: &str = r#"Rich text formatting (parsed by the server automatically):
  Bold **text** or __text__; italic *text* or _text_;
  underline <u>text</u>; strikethrough ~~text~~; highlight ==text==.
  Inline code `code`; fenced code with triple backticks and an optional language;
  four-space indented code. Code contents are literal.
  Links [label](https://example.com); mentions [Name](inline://user?id=42);
  thread links [[Title]](inline://chat?id=123).
  Headings # through ######; bullet lists - item; numbered lists 1. item;
  checklists - [ ] todo / - [x] done; block quotes > text; separators ---.
  Pipe tables with a header separator row; do not wrap tables in code fences.
  Images ![alt](https://example.com/image.png); use --attach for local files.
  Math $x^2$ inline or $$...$$ on separate lines for display TeX.
  Disclosures (put tags on separate lines):
    <details open>
    <summary>Title</summary>
    Body Markdown
    </details>
  Omit open to start collapsed; use <summary kind="progress"> only while working.
  Footers: <footer>Attribution or brief metadata</footer> on its own line.

Text and attachment captions use the same formatting. Whitespace is preserved.
Put pasted logs, terminal output, HTTP headers, diffs and stack traces in a
fenced code block: unfenced, lines starting with >, *, - or # become quotes,
lists or headings, and */* turns into italics. Or send with --plain-text.
With --mention, Markdown is kept literal so UTF-16 offsets stay valid; use
Markdown mention links to combine mentions with formatting instead.
Escape punctuation with a backslash for literal syntax. Footnotes and arbitrary
HTML are unsupported. Rich block/style and math display depend on the recipient's
client; older clients may show a simpler text or TeX fallback.

Examples (single quotes protect backticks and dollar signs from the shell):
  inline messages send --chat-id 123 --text '**Ready**: ~~old~~ ==new=='
  inline messages send --chat-id 123 --text-file report.md
  inline messages send --chat-id 123 --attach ./chart.png --text '**Results**'
  inline messages send --chat-id 123 --stdin < report.md
  inline messages send --chat-id 123 --thread 456 --text 'Reply in the thread'

--reply-to quotes a message in the same chat. --thread posts in the message's
reply thread (a separate child chat), starting it if it does not exist yet.

Signature: run inside a coding agent (Claude Code, Codex, OpenCode, ...), the
message shows "Sent via <agent>" to recipients. --as-me sends it without the
signature, only when the user asks for that. --via-bot signs with a bot you own.
Run by a person in a plain terminal, messages are not signed. Don't add your
own agent signature or footer; Inline adds it.
"#;

#[derive(Args)]
struct MessagesSendArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(
        long,
        short = 'm',
        alias = "message",
        alias = "msg",
        help = "Inline Markdown text (also used as attachment caption; preserves whitespace)"
    )]
    text: Option<String>,

    #[arg(
        long,
        help = "Quote-reply in the same chat; use --thread to post in the message's reply thread"
    )]
    reply_to: Option<i64>,

    #[arg(
        long,
        value_name = "MESSAGE_ID",
        conflicts_with = "user_id",
        requires = "chat_id",
        help = "Post in this parent message's reply thread (reuses it, or starts one)"
    )]
    thread: Option<i64>,

    #[arg(
        long = "mention",
        value_name = "USER_ID:OFFSET:LENGTH",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Mention entity (repeatable). UTF-16 offsets into literal input; disables Markdown parsing."
    )]
    mentions: Vec<String>,

    #[arg(
        long,
        requires = "attachments",
        help = "Send images as files, exactly as they are, with any location and camera data (requires --attach)"
    )]
    force_file: bool,

    #[arg(
        long = "attach",
        alias = "file",
        value_name = "PATH",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Attachment path (file or folder). Repeatable; folders are zipped before upload."
    )]
    attachments: Vec<PathBuf>,

    #[arg(
        long,
        help = "Send the text exactly as written, without Markdown formatting (for logs and terminal output)"
    )]
    plain_text: bool,

    #[arg(
        long,
        conflicts_with = "text",
        help = "Read UTF-8 Markdown text/caption from stdin (preserves whitespace; max 1 MiB)"
    )]
    stdin: bool,

    #[arg(long, value_name = "PATH", conflicts_with_all = ["text", "stdin"], value_hint = clap::ValueHint::FilePath,
        help = "Read UTF-8 text from a file, or - for stdin (preserves whitespace; max 1 MiB)")]
    text_file: Option<PathBuf>,

    #[command(flatten)]
    signature: MessageSignatureArgs,
}

#[derive(Args, Default)]
struct MessageSignatureArgs {
    #[arg(
        long,
        conflicts_with_all = ["via", "via_bot"],
        help = "Send without the \"Sent via <agent>\" signature, as if you typed it"
    )]
    as_me: bool,

    #[arg(
        long,
        value_name = "AGENT",
        conflicts_with = "via_bot",
        help = "Name the agent when it isn't detected, e.g. codex or claude-code (known agents only)"
    )]
    via: Option<String>,

    #[arg(
        long = "via-bot",
        value_name = "BOT_ID",
        help = "Sign with a bot you own; recipients see its name and avatar"
    )]
    via_bot: Option<i64>,
}

impl MessageSignatureArgs {
    /// The agent sending this for the user: explicit flags first, then the
    /// detected agent harness. None sends the message plain.
    fn input(&self) -> Result<Option<proto::InputMessageVia>, CliError> {
        message_via_input(self, agent_context::detect().map(|harness| harness.id))
    }
}

fn message_via_input(
    args: &MessageSignatureArgs,
    detected: Option<&str>,
) -> Result<Option<proto::InputMessageVia>, CliError> {
    use proto::input_message_via::Source;
    if args.as_me {
        return Ok(None);
    }
    if let Some(bot_id) = args.via_bot {
        if bot_id <= 0 {
            return Err(CliError::invalid_args(
                "--via-bot must be a positive bot user id",
            ));
        }
        return Ok(Some(proto::InputMessageVia {
            source: Some(Source::BotUserId(bot_id)),
        }));
    }
    let app = match args.via.as_deref().map(str::trim) {
        Some("") => {
            return Err(CliError::invalid_args(
                "--via needs an agent name, e.g. codex",
            ));
        }
        Some(app) => app.to_ascii_lowercase(),
        None => match detected {
            Some(id) => id.to_string(),
            None => return Ok(None),
        },
    };
    Ok(Some(proto::InputMessageVia {
        source: Some(Source::App(app)),
    }))
}

/// "Sent via Claude Code" for human output, or None for a plain message.
fn message_via_label(via: &Option<proto::InputMessageVia>) -> Option<String> {
    use proto::input_message_via::Source;
    match via.as_ref()?.source.as_ref()? {
        Source::App(app) => Some(format!("Sent via {}", agent_context::via_display_name(app))),
        Source::BotUserId(bot_id) => Some(format!("Sent via bot {bot_id}")),
    }
}

#[derive(Args)]
struct MessagesForwardArgs {
    #[arg(long, value_parser = chat_id_arg, help = "Source chat id", conflicts_with = "from_user_id")]
    from_chat_id: Option<i64>,

    #[arg(
        long,
        help = "Source DM counterpart user id (not the message author)",
        conflicts_with = "from_chat_id"
    )]
    from_user_id: Option<i64>,

    #[arg(
        long = "message-id",
        value_name = "ID",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Message IDs, comma lists, or ascending ranges (repeatable; preserves order and duplicates; max 1000)"
    )]
    message_ids: Vec<String>,

    #[arg(long, value_parser = chat_id_arg, help = "Destination chat id", conflicts_with = "to_user_id")]
    to_chat_id: Option<i64>,

    #[arg(
        long,
        help = "Destination DM counterpart user id",
        conflicts_with = "to_chat_id"
    )]
    to_user_id: Option<i64>,

    #[arg(long, help = "Do not include forward header")]
    no_header: bool,

    #[arg(
        long,
        requires = "json",
        help = "Return only the forwarding receipt, without raw updates (requires --json)"
    )]
    receipt: bool,
}

#[derive(Args)]
struct MessagesExportArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(long, short = 'L', help = "Maximum number of messages to return")]
    limit: Option<i32>,

    #[arg(long, help = "Offset message id for pagination")]
    offset_id: Option<i64>,

    #[arg(
        long,
        value_name = "ID",
        help = "Start a history window from this message id",
        conflicts_with_all = ["offset_id", "message_ids"]
    )]
    from_msg_id: Option<i64>,

    #[arg(
        long = "message-id",
        value_name = "ID[,ID|START-END]",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Message id selector. Supports single IDs, comma lists, ranges, and repeated flags."
    )]
    message_ids: Vec<String>,

    #[arg(
        long,
        value_enum,
        value_name = "FORMAT",
        help = "Export format: json, jsonl, markdown, or csv"
    )]
    format: Option<MessageExportFormat>,

    #[arg(
        long,
        value_name = "PATH",
        help = "Output file path or bundle directory"
    )]
    output: Option<PathBuf>,

    #[arg(long, help = "Download media and write local paths into the export")]
    download_media: bool,

    #[arg(
        long,
        value_name = "DIR",
        help = "Directory for --download-media files (default: output-dir/media, <output-stem>-media, or ./inline-media)"
    )]
    media_dir: Option<PathBuf>,

    #[arg(
        long,
        value_name = "N",
        help = "Maximum concurrent media downloads for --download-media"
    )]
    parallel: Option<usize>,

    #[arg(
        long,
        value_name = "TIME",
        help = "Only messages since this time; reads back to it unless --limit is given (e.g., yesterday, 2h, 2024-01-15)"
    )]
    since: Option<String>,

    #[arg(
        long,
        value_name = "TIME",
        help = "Only messages until this time; a day counts to its end (e.g., today, 1d, 2024-01-20)"
    )]
    until: Option<String>,
}

#[derive(Args)]
struct MessagesTranscriptArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(long, short = 'L', help = "Maximum number of messages to return")]
    limit: Option<i32>,

    #[arg(long, help = "Offset message id for pagination")]
    offset_id: Option<i64>,

    #[arg(
        long,
        value_name = "ID",
        help = "Start a history window from this message id",
        conflicts_with_all = ["offset_id", "message_ids"]
    )]
    from_msg_id: Option<i64>,

    #[arg(
        long = "message-id",
        value_name = "ID[,ID|START-END]",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Message id selector. Supports single IDs, comma lists, ranges, and repeated flags."
    )]
    message_ids: Vec<String>,

    #[arg(
        long,
        value_name = "PATH",
        help = "Output markdown file path or bundle directory"
    )]
    output: Option<PathBuf>,

    #[arg(
        long,
        help = "Download media and rewrite transcript links to local paths"
    )]
    download_media: bool,

    #[arg(
        long,
        value_name = "DIR",
        help = "Directory for --download-media files (default: output-dir/media, <output-stem>-media, or ./inline-media)"
    )]
    media_dir: Option<PathBuf>,

    #[arg(
        long,
        value_name = "N",
        help = "Maximum concurrent media downloads for --download-media"
    )]
    parallel: Option<usize>,

    #[arg(
        long,
        value_name = "TIME",
        help = "Only messages since this time; reads back to it unless --limit is given (e.g., yesterday, 2h, 2024-01-15)"
    )]
    since: Option<String>,

    #[arg(
        long,
        value_name = "TIME",
        help = "Only messages until this time; a day counts to its end (e.g., today, 1d, 2024-01-20)"
    )]
    until: Option<String>,
}

impl From<MessagesTranscriptArgs> for MessagesExportArgs {
    fn from(args: MessagesTranscriptArgs) -> Self {
        Self {
            chat_id: args.chat_id,
            user_id: args.user_id,
            limit: args.limit,
            offset_id: args.offset_id,
            from_msg_id: args.from_msg_id,
            message_ids: args.message_ids,
            // A transcript file is always Markdown; printed, --json asks for JSON.
            format: args
                .output
                .is_some()
                .then_some(MessageExportFormat::Markdown),
            output: args.output,
            download_media: args.download_media,
            media_dir: args.media_dir,
            parallel: args.parallel,
            since: args.since,
            until: args.until,
        }
    }
}

#[derive(Args)]
struct MessagesDownloadArgs {
    #[arg(
        long,
        help = "Download one document through native authenticated file ranges"
    )]
    native: bool,

    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(
        long = "message-id",
        value_name = "ID[,ID|START-END]",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Message id selector. Supports single IDs, comma lists, ranges, and repeated flags; batch downloads skip messages without media."
    )]
    message_ids: Vec<String>,

    #[arg(
        long,
        value_name = "ID",
        help = "Download media from a history window starting at this message id",
        conflicts_with = "message_ids"
    )]
    from_msg_id: Option<i64>,

    #[arg(
        long,
        value_name = "N",
        help = "Maximum messages to fetch with --from-msg-id"
    )]
    limit: Option<i32>,

    #[arg(
        long,
        help = "Output file path (defaults to current directory)",
        conflicts_with = "dir"
    )]
    output: Option<PathBuf>,

    #[arg(
        long,
        help = "Output directory (defaults to current directory)",
        conflicts_with = "output"
    )]
    dir: Option<PathBuf>,

    #[arg(
        long,
        default_value_t = 8,
        help = "Maximum concurrent downloads for batch selectors"
    )]
    parallel: usize,
}

#[derive(Args)]
struct MessagesDeleteArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(
        long = "message-id",
        value_name = "ID",
        num_args = 1..,
        action = ArgAction::Append,
        help = "Message IDs, comma lists, or ascending ranges (repeatable; max 1000)"
    )]
    message_ids: Vec<String>,

    #[arg(long, short = 'y', help = "Skip confirmation prompt")]
    yes: bool,
}

#[derive(Args)]
struct MessagesEditArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(long, help = "Message id")]
    message_id: i64,

    #[arg(
        long,
        short = 'm',
        alias = "message",
        alias = "msg",
        help = "New message text"
    )]
    text: Option<String>,

    #[arg(
        long,
        help = "Send the text exactly as written, without Markdown formatting (for logs and terminal output)"
    )]
    plain_text: bool,

    #[arg(
        long,
        conflicts_with = "text",
        help = "Read UTF-8 message text from stdin (preserves whitespace; max 1 MiB)"
    )]
    stdin: bool,

    #[arg(long, value_name = "PATH", conflicts_with_all = ["text", "stdin"], value_hint = clap::ValueHint::FilePath,
        help = "Read UTF-8 text from a file, or - for stdin (preserves whitespace; max 1 MiB)")]
    text_file: Option<PathBuf>,
}

#[derive(Args)]
struct MessagesReactionArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(long, help = "Message id")]
    message_id: i64,

    #[arg(long, help = "Emoji reaction (use a real emoji character)")]
    emoji: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportOutput {
    path: String,
    format: String,
    messages: usize,
    bytes: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    media_files: Vec<DownloadedFileOutput>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    skipped_message_ids: Vec<i64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    media_errors: Vec<DownloadErrorOutput>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadOutput {
    path: String,
    bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadedFileOutput {
    message_id: i64,
    path: String,
    bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadErrorOutput {
    message_id: i64,
    error: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadBatchOutput {
    files: Vec<DownloadedFileOutput>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    skipped_message_ids: Vec<i64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    missing_message_ids: Vec<i64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    errors: Vec<DownloadErrorOutput>,
}

#[derive(Default)]
struct MediaDownloadSummary {
    files: Vec<DownloadedFileOutput>,
    skipped_message_ids: Vec<i64>,
    errors: Vec<DownloadErrorOutput>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessagePageWithThreadsOutput {
    #[serde(flatten)]
    payload: proto::GetChatHistoryResult,
    page: MessagePage,
    thread_replies: Vec<FetchedThreadReplies>,
    /// Threaded parents on this page left unread by the per-call cap.
    #[serde(skip_serializing_if = "is_zero")]
    threads_skipped: usize,
}

fn is_zero(value: &usize) -> bool {
    *value == 0
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TranslatedChatHistoryOutput {
    #[serde(flatten)]
    payload: proto::GetChatHistoryResult,
    translations: Vec<proto::MessageTranslation>,
    page: MessagePage,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TranslatedSearchMessagesOutput {
    #[serde(flatten)]
    payload: proto::SearchMessagesResult,
    translations: Vec<proto::MessageTranslation>,
    page: MessagePage,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TranslatedMessageOutput {
    #[serde(flatten)]
    message: proto::Message,
    translations: Vec<proto::MessageTranslation>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MessagesGetBatchOutput {
    messages: Vec<proto::Message>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    missing_message_ids: Vec<i64>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    translations: Vec<proto::MessageTranslation>,
}

#[derive(Subcommand)]
enum SpacesCommand {
    #[command(about = "List spaces referenced in your chats", visible_alias = "ls")]
    List,
    #[command(about = "List members in a space")]
    Members(SpacesMembersArgs),
    #[command(about = "Invite a user to a space")]
    Invite(SpacesInviteArgs),
    #[command(about = "Remove a member from a space (asks for confirmation)")]
    DeleteMember(SpacesDeleteMemberArgs),
    #[command(about = "Update a member's access/role in a space")]
    UpdateMemberAccess(SpacesUpdateMemberAccessArgs),
}

#[derive(Subcommand)]
enum NotificationsCommand {
    #[command(about = "Show current notification settings")]
    Get,
    #[command(about = "Update notification settings")]
    Set(NotificationsSetArgs),
    #[command(about = "Show a chat or DM notification override")]
    GetChat(ChatsGetArgs),
    #[command(about = "Set or inherit a chat or DM notification override")]
    SetChat(NotificationsSetChatArgs),
}

#[derive(Clone, Copy, clap::ValueEnum)]
enum DialogNotificationModeArg {
    All,
    Mentions,
    None,
    Inherit,
}

impl DialogNotificationModeArg {
    fn settings(self) -> Option<proto::DialogNotificationSettings> {
        let mode = match self {
            Self::All => proto::dialog_notification_settings::Mode::All,
            Self::Mentions => proto::dialog_notification_settings::Mode::Mentions,
            Self::None => proto::dialog_notification_settings::Mode::None,
            Self::Inherit => return None,
        };
        Some(proto::DialogNotificationSettings {
            mode: Some(mode as i32),
        })
    }
}

#[derive(Args)]
struct NotificationsSetChatArgs {
    #[arg(long, short = 'c', value_parser = chat_id_arg, help = "Chat id", conflicts_with = "user_id")]
    chat_id: Option<i64>,

    #[arg(
        long,
        short = 'u',
        help = "DM counterpart user id (may initialize a missing DM)",
        conflicts_with = "chat_id"
    )]
    user_id: Option<i64>,

    #[arg(long, value_enum, help = "Override: all, mentions, none, or inherit")]
    mode: DialogNotificationModeArg,
}

impl NotificationsSetChatArgs {
    fn input(
        self,
    ) -> Result<proto::UpdateDialogNotificationSettingsInput, Box<dyn std::error::Error>> {
        Ok(proto::UpdateDialogNotificationSettingsInput {
            peer_id: Some(input_peer_from_args(self.chat_id, self.user_id)?),
            notification_settings: self.mode.settings(),
        })
    }
}

#[derive(Args)]
struct NotificationsSetArgs {
    #[arg(
        long,
        value_name = "MODE",
        value_enum,
        help = "Notification mode: all, none, mentions, only-mentions"
    )]
    mode: Option<NotificationModeArg>,

    #[arg(long, help = "Mute notification sounds")]
    silent: bool,

    #[arg(long, help = "Enable notification sounds", conflicts_with = "silent")]
    sound: bool,
}

#[derive(Args)]
struct SpacesMembersArgs {
    #[arg(long, help = "Space id")]
    space_id: i64,
}

#[derive(Args)]
struct SpacesInviteArgs {
    #[arg(long, help = "Space id")]
    space_id: i64,

    #[arg(long, help = "User id to invite", conflicts_with_all = ["email", "phone"])]
    user_id: Option<i64>,

    #[arg(long, help = "Email address to invite", conflicts_with_all = ["user_id", "phone"])]
    email: Option<String>,

    #[arg(long, help = "Phone number to invite", conflicts_with_all = ["user_id", "email"])]
    phone: Option<String>,

    #[arg(long, help = "Invite as space admin")]
    admin: bool,

    #[arg(long, help = "Allow access to public chats (member role only)")]
    public_chats: bool,
}

#[derive(Args)]
struct SpacesDeleteMemberArgs {
    #[arg(long, help = "Space id")]
    space_id: i64,

    #[arg(long, help = "User id")]
    user_id: i64,

    #[arg(long, short = 'y', help = "Skip confirmation prompt")]
    yes: bool,
}

#[derive(Args)]
struct SpacesUpdateMemberAccessArgs {
    #[arg(long, help = "Space id")]
    space_id: i64,

    #[arg(long, help = "User id")]
    user_id: i64,

    #[arg(long, help = "Set role to admin")]
    admin: bool,

    #[arg(long, help = "Set role to member")]
    member: bool,

    #[arg(long, help = "Allow access to public chats (member role only)")]
    public_chats: bool,
}

#[derive(Subcommand)]
enum TasksCommand {
    #[command(about = "Create a Linear issue from a message")]
    CreateLinear(TasksCreateLinearArgs),
    #[command(about = "Create a Notion task from a message")]
    CreateNotion(TasksCreateNotionArgs),
}

#[derive(Args)]
struct TasksCreateLinearArgs {
    #[arg(long, value_parser = chat_id_arg, help = "Chat id containing the message")]
    chat_id: i64,

    #[arg(long, help = "Message id to create the task from")]
    message_id: i64,

    #[arg(long, help = "Space id (optional, inferred from chat if not provided)")]
    space_id: Option<i64>,
}

#[derive(Args)]
struct TasksCreateNotionArgs {
    #[arg(long, value_parser = chat_id_arg, help = "Chat id containing the message")]
    chat_id: i64,

    #[arg(long, help = "Message id to create the task from")]
    message_id: i64,

    #[arg(long, help = "Space id (required for Notion tasks)")]
    space_id: i64,
}

fn main() {
    // Every TLS client in the process (API, realtime, updates, Sentry) uses this
    // provider: aws-lc-rs with the hybrid X25519MLKEM768 key exchange preferred.
    inline_sdk::tls::ensure_crypto_provider();
    install_broken_pipe_handler();
    let argv: Vec<OsString> = env::args_os().collect();
    // A local landing page for people opening the CLI. Keep redirected calls,
    // explicit help and argument errors on the established parser path.
    if argv.len() == 1 && io::stdin().is_terminal() && io::stdout().is_terminal() {
        if let Err(error) = intro::write(
            io::stdout().lock(),
            output::terminal_columns().unwrap_or(80),
            output::color_enabled(true),
        ) {
            eprintln!("Error: could not write introduction: {error}");
            std::process::exit(1);
        }
        return;
    }
    let flags = detect_global_flags(&argv);

    let started_at = Instant::now();
    let cli = match Cli::try_parse_from(&argv) {
        Ok(cli) => cli,
        Err(err) => {
            if matches!(
                err.kind(),
                ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
            ) {
                if err.kind() == ErrorKind::DisplayHelp
                    && agent_context::detect().is_some()
                    && help_targets_command_group(&argv)
                {
                    print!("{}", agent_context::DISCOVERY_HELP);
                }
                let _ = err.print();
                std::process::exit(err.exit_code());
            }

            let diagnostic = diagnostics::safe_text(&err.to_string());
            if flags.json {
                let payload = JsonErrorEnvelope {
                    error: JsonCliError::invalid_args(diagnostic.clone()),
                };
                if let Ok(text) = output::json_string(&payload, flags.json_format) {
                    eprintln!("{text}");
                } else {
                    eprintln!("{diagnostic}");
                }
            } else {
                if err.kind() == ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand
                    && agent_context::detect().is_some()
                    && help_targets_command_group(&argv)
                {
                    eprint!("{}", agent_context::DISCOVERY_HELP);
                }
                eprintln!("{diagnostic}");
            }
            std::process::exit(err.exit_code());
        }
    };

    // Stdout is the MCP channel: nothing else may run or print first.
    if let Command::ComputerUse {
        command: ComputerUseCommand::Mcp,
    } = &cli.command
    {
        if let Err(error) = inline_computer_use::serve_stdio() {
            eprintln!("computer-use: {error}");
            std::process::exit(1);
        }
        return;
    }

    if let Command::Completion { shell } = &cli.command {
        let result: Result<(), Box<dyn std::error::Error>> = if flags.json {
            Err(CliError::invalid_args(
                "--json cannot be combined with completion; this command outputs a shell script",
            )
            .into())
        } else {
            let mut command = completion::public_command(&Cli::command());
            completion::write(*shell, &mut command, io::stdout().lock()).map_err(Into::into)
        };
        if let Err(error) = result {
            if flags.json {
                let payload = JsonErrorEnvelope {
                    error: json_cli_error_from_error(error.as_ref()),
                };
                if let Ok(text) = output::json_string(&payload, flags.json_format) {
                    eprintln!("{text}");
                }
            } else {
                eprintln!("Error: could not write completion: {error}");
            }
            std::process::exit(1);
        }
        return;
    }

    if let Command::Schema { command } = &cli.command {
        let result: Result<(), Box<dyn std::error::Error>> = match command {
            SchemaCommand::Proto => {
                let bundle = bundled_proto_sources();
                if cli.json {
                    output::print_json(&bundle, flags.json_format).map_err(Into::into)
                } else {
                    for file in bundle.files {
                        println!("# {}", file.name);
                        println!("{}", file.contents);
                        println!();
                    }
                    Ok(())
                }
            }
            SchemaCommand::Commands { path } => {
                command_schema::print_command_schema(Cli::command(), path, flags.json_format)
            }
        };
        finish_offline_command(result, flags);
        return;
    }

    if let Command::Capabilities { path } = &cli.command {
        let result = command_schema::print_command_schema(Cli::command(), path, flags.json_format);
        finish_offline_command(result, flags);
        return;
    }

    if let Command::Cli {
        command: CliCommand::Search(args),
    } = &cli.command
    {
        let hits = cli_search::search(
            &Cli::command(),
            &args.query.join(" "),
            usize::from(args.limit),
        );
        let result = output::print_json(&hits, flags.json_format).map_err(Into::into);
        if result.is_ok() && hits.is_empty() && !flags.json {
            eprintln!("No matching commands. Try other words, or run `inline --help`.");
        }
        finish_offline_command(result, flags);
        return;
    }

    run_on_large_stack(move || run_cli(cli, flags, started_at));
}

/// Stack for the thread that runs a command, and for the runtime's worker
/// threads. Every command's future is polled from one function, and in
/// debug builds its frame grows with each bridge compiled in; 8 MiB on the
/// process's main thread is not enough. Only the pages touched are committed.
const CLI_STACK_BYTES: usize = 64 * 1024 * 1024;

fn run_on_large_stack(run: impl FnOnce() + Send + 'static) {
    let thread = std::thread::Builder::new()
        .name("inline-cli".into())
        .stack_size(CLI_STACK_BYTES)
        .spawn(run);
    match thread {
        Ok(thread) => {
            if let Err(panic) = thread.join() {
                std::panic::resume_unwind(panic);
            }
        }
        Err(error) => {
            eprintln!("Error: could not start: {error}");
            std::process::exit(1);
        }
    }
}

/// True when `--help` (or a missing subcommand) is for the root or a command
/// group, where agents would otherwise start walking nested help.
fn help_targets_command_group(argv: &[OsString]) -> bool {
    let mut root = Cli::command();
    root.build();
    let mut command = &root;
    for arg in argv.iter().skip(1) {
        let Some(arg) = arg.to_str() else { break };
        if arg == "--" {
            break;
        }
        if arg.starts_with('-') || arg == "help" {
            continue;
        }
        match command.find_subcommand(arg) {
            Some(next) => command = next,
            None => break,
        }
    }
    command
        .get_subcommands()
        .any(|child| !child.is_hide_set() && child.get_name() != "help")
}

fn finish_offline_command(
    result: Result<(), Box<dyn std::error::Error>>,
    flags: DetectedGlobalFlags,
) {
    let Err(error) = result else {
        return;
    };
    if flags.json {
        let payload = JsonErrorEnvelope {
            error: json_cli_error_from_error(error.as_ref()),
        };
        if let Ok(text) = output::json_string(&payload, flags.json_format) {
            eprintln!("{text}");
        }
    } else {
        eprintln!("{}", human_cli_error_from_error(error.as_ref()));
    }
    std::process::exit(1);
}

/// The command's runtime. Worker threads get the same large stack as the
/// command thread: each bridge provider runs as its own task on them, and a
/// debug build's Grok Bot or Muse relay overflows tokio's 2 MiB default.
fn run_cli(cli: Cli, flags: DetectedGlobalFlags, started_at: Instant) {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(CLI_STACK_BYTES)
        .build();
    match runtime {
        Ok(runtime) => runtime.block_on(run_cli_async(cli, flags, started_at)),
        Err(error) => {
            eprintln!("Error: could not start: {error}");
            std::process::exit(1);
        }
    }
}

async fn run_cli_async(cli: Cli, flags: DetectedGlobalFlags, started_at: Instant) {
    // clap's global Count action keeps the innermost count when flags occur
    // at multiple command levels; preserve all explicit verbosity requests.
    diagnostics::init(flags.verbose.max(cli.verbose));
    let telemetry = telemetry::init();
    // Telemetry installs its own panic hook. Reinstall the broken-pipe guard
    // outside it so successful short-pipe exits are not reported as crashes.
    if telemetry.is_some() {
        install_broken_pipe_handler();
    }
    let telemetry_command = cli.command.telemetry_name();
    let provider_host_target = match &cli.command {
        Command::Bridge {
            command: BridgeCommand::ProviderHost(args),
        } => Some(telemetry::provider_host_target(
            args.provider_id.as_deref().unwrap_or_default(),
        )),
        _ => None,
    };
    if let Err(error) = run_until_terminated(cli, started_at).await {
        if let Some(code) = reported_exit_code(error.as_ref()) {
            drop(telemetry);
            std::process::exit(code);
        }
        if is_reported_cli_failure(error.as_ref()) {
            drop(telemetry);
            std::process::exit(1);
        }
        diagnostics::log_error(error.as_ref());
        let mut error_payload = diagnostics::error_payload(error.as_ref());
        let report_summary = format!(
            "{telemetry_command} failed code={}: {}",
            error_payload.code, error_payload.message
        );
        match diagnostics::write_failure_report(&report_summary) {
            Ok(Some(path)) => {
                error_payload.diagnostic_report_path = Some(path.display().to_string());
            }
            Ok(None) => {}
            Err(report_error) => log::debug!(
                "could not save verbose diagnostic report: {}",
                diagnostics::safe_text(&report_error.to_string())
            ),
        }
        let host_failure = error
            .downcast_ref::<inline_agent_bridge::ProcessHostError>()
            .map(telemetry::process_host_failure_code);
        let reported_host_target = host_failure.as_ref().and(provider_host_target);
        telemetry::report(
            &error_payload,
            reported_host_target,
            reported_host_target.map(|_| "provider_process"),
            Some(telemetry_command),
            host_failure.as_deref(),
        );
        if flags.json {
            let payload = JsonErrorEnvelope {
                error: error_payload,
            };

            // A closed terminal makes eprintln! panic; the failure is
            // already reported, so a lost stderr line must not add a panic.
            if let Ok(text) = output::json_string(&payload, flags.json_format) {
                let _ = writeln!(io::stderr(), "{text}");
            } else {
                let _ = writeln!(io::stderr(), "{}", error);
            }
        } else {
            let _ = writeln!(io::stderr(), "{}", human_cli_error(&error_payload));
        }
        drop(telemetry);
        std::process::exit(1);
    }
}

/// How long a command that stops itself on SIGTERM gets to finish: the
/// supervisor waits up to 30s for its worker to drain.
#[cfg(unix)]
const SELF_STOP_GRACE: Duration = Duration::from_secs(35);

#[cfg(unix)]
async fn run_until_terminated(
    cli: Cli,
    started_at: Instant,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut termination =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    // A closed terminal or SSH session ends a foreground bridge as a reported
    // failure that says how to keep it running.
    let mut hangup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;
    // The bridge service and its supervisor stop themselves on the same
    // signal: they drain turns and stop their worker. Dropping them here
    // instead would kill the worker mid-turn, so they get time to finish.
    let owns_termination = matches!(
        &cli.command,
        Command::Bridge {
            command: BridgeCommand::Run(_) | BridgeCommand::Supervise(_),
        }
    );
    let mut command = Box::pin(run(cli, started_at));
    let cancelled = || -> Box<dyn std::error::Error> {
        CliError {
            code: "setup_cancelled",
            message: "The command was cancelled.".to_string(),
            hint: None,
            examples: Vec::new(),
        }
        .into()
    };
    tokio::select! {
        result = &mut command => result,
        _ = termination.recv() => {
            if owns_termination {
                tokio::time::timeout(SELF_STOP_GRACE, &mut command)
                    .await
                    .unwrap_or_else(|_| Err(cancelled()))
            } else {
                Err(cancelled())
            }
        }
        _ = hangup.recv() => Err(CliError {
            code: "terminal_hangup",
            message: "The terminal session ended.".to_string(),
            hint: Some(
                "Run `inline setup` to install the bridge as a background service that keeps running after you log out."
                    .to_string(),
            ),
            examples: Vec::new(),
        }.into()),
    }
}

#[cfg(not(unix))]
async fn run_until_terminated(
    cli: Cli,
    started_at: Instant,
) -> Result<(), Box<dyn std::error::Error>> {
    run(cli, started_at).await
}

fn install_broken_pipe_handler() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if telemetry::is_broken_pipe_panic(&info.to_string()) {
            std::process::exit(0);
        }
        default_hook(info);
    }));
}

fn print_update_status(
    status: &update::Status,
    json: bool,
    json_format: output::JsonFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    if json {
        return Ok(output::print_json(status, json_format)?);
    }
    for line in update::status_lines(status, current_epoch_seconds() as i64) {
        println!("{}", output::terminal_text(&line));
    }
    update::print_launchers_needing_administrator(&status.state);
    Ok(())
}

fn is_interactive_terminal() -> bool {
    io::stdin().is_terminal() && io::stderr().is_terminal()
}

async fn run(cli: Cli, started_at: Instant) -> Result<(), Box<dyn std::error::Error>> {
    let json_format = output::resolve_json_format(cli.pretty, cli.compact);
    if let Command::Plugin {
        command: PluginCommand::Install { host, dry_run },
    } = &cli.command
    {
        return plugin::install(*host, *dry_run, cli.json, json_format).await;
    }
    let config = Config::load();
    if let Command::Update {
        check,
        channel,
        command,
        background,
    } = &cli.command
    {
        if let Some(action) = command {
            match action {
                UpdateAction::Status => {
                    print_update_status(&update::status(&config)?, cli.json, json_format)?
                }
                UpdateAction::Config {
                    auto,
                    channel,
                    app_channel,
                    follow_app,
                    register,
                } => {
                    if *follow_app {
                        update::follow_app(&config, app_channel.expect("required by clap"))?;
                    }
                    update::configure(
                        &config,
                        auto.as_deref().map(|value| value == "on"),
                        app_channel.or(*channel),
                        app_channel.is_some(),
                        *register,
                    )?;
                    print_update_status(&update::status(&config)?, cli.json, json_format)?;
                }
            }
        } else {
            let local_db = LocalDb::new(config.state_path.clone(), config.api_base_url.clone());
            let selected = update::select_channel(&local_db, *channel)?;
            if *check {
                let result = update::check_update(&config, selected).await?;
                if cli.json {
                    output::print_json(&result, json_format)?;
                } else {
                    update::print_update_check(&result);
                }
            } else {
                let result = update::perform(&config, selected, *background).await?;
                if cli.json {
                    output::print_json(&result, json_format)?;
                } else if result.state.outcome == update::HOMEBREW_OUTCOME {
                    match update::homebrew_upgrade_available(&result.state) {
                        Some(version) => println!("{}", update::homebrew_upgrade_message(version)),
                        None => println!(
                            "Inline CLI {} is current. Homebrew updates it with `brew upgrade --cask inline`.",
                            result.current_version
                        ),
                    }
                } else {
                    println!("Inline CLI update: {}", result.state.outcome);
                    update::print_launchers_needing_administrator(&result.state);
                }
            }
        }
        return Ok(());
    }
    let auth_store = AuthStore::new(config.secrets_path.clone(), config.api_base_url.clone());
    let local_db = LocalDb::new(config.state_path.clone(), config.api_base_url.clone());
    if auth_store.logout_pending()? {
        local_db.clear_current_user()?;
        auth_store.complete_logout()?;
    }
    let api = ApiClient::try_new(config.api_base_url.clone())?;
    let skip_update_check = matches!(
        &cli.command,
        Command::Login(_)
            | Command::Auth {
                command: AuthCommand::Login(_)
            }
            | Command::Update { .. }
            | Command::Doctor
            | Command::Skill { .. }
            | Command::Plugin { .. }
            | Command::Setup { .. }
            | Command::Agents { .. }
            | Command::Bridge { .. }
    );
    let update_handle = if skip_update_check {
        None
    } else {
        update::spawn_update_check(&config, &local_db, cli.json)
    };

    // The command future includes every network/auth branch. Keep it off the
    // caller's stack so unoptimized builds can connect within normal stack limits.
    let result = Box::pin(async {
        match cli.command {
            Command::Skill { command } => match command {
                SkillCommand::Install { force } => {
                    skill::install_for_codex(force, cli.json, json_format)?;
                }
            },
            Command::Plugin { .. } => unreachable!("plugin setup precedes account configuration"),
            Command::Setup {
                command: None,
                machine,
            } => {
                let candidates = agents::machine_setup_candidates(&machine.only)?;
                let owner_auth = owner_credential_or_login(
                    &config,
                    &auth_store,
                    &api,
                    &local_db,
                    cli.json,
                    json_format,
                )
                .await?;
                // Boxed so its state machine stays off main's stack.
                Box::pin(bridge::setup_machine(
                    &config,
                    owner_auth,
                    candidates,
                    machine.folder,
                    cli.json,
                    json_format,
                ))
                .await.map_err(crate::errors::widen)?;
            }
            Command::Setup {
                command: Some(command),
                ..
            } => {
                match command {
                    SetupCommand::Hermes(mut args) => {
                        if args.target.is_some() {
                            return Err(CliError::invalid_args(
                                "`inline setup hermes` already selects Hermes; omit --target",
                            )
                            .into());
                        }
                        args.target = Some(agents::AgentTarget::Hermes);
                        run_agents_setup_command(
                            &config,
                            &auth_store,
                            &api,
                            &local_db,
                            args,
                            cli.json,
                            json_format,
                        )
                        .await?;
                    }
                    SetupCommand::Openclaw(mut args) => {
                        if args.target.is_some() {
                            return Err(CliError::invalid_args(
                                "`inline setup openclaw` already selects OpenClaw; omit --target",
                            )
                            .into());
                        }
                        args.target = Some(agents::AgentTarget::Openclaw);
                        run_agents_setup_command(
                            &config,
                            &auth_store,
                            &api,
                            &local_db,
                            args,
                            cli.json,
                            json_format,
                        )
                        .await?;
                    }
                    legacy => {
                        let manage_service = !matches!(&legacy, SetupCommand::Dots(args) if args.no_service)
                            && !matches!(&legacy, SetupCommand::Muse(args) if args.no_service)
                            && !matches!(&legacy, SetupCommand::GrokBot(args) if args.no_service);
                        let (provider_id, args) = match legacy {
                            SetupCommand::Codex(args) => ("codex", args),
                            SetupCommand::Opencode(args) => ("opencode", args),
                            SetupCommand::Claude(args) => ("claude", args),
                            SetupCommand::Amp(args) => ("amp", args),
                            SetupCommand::Antigravity(args) => ("antigravity", args),
                            SetupCommand::Pi(args) => ("pi", args),
                            SetupCommand::Grok(args) => ("grok", args),
                            SetupCommand::Dots(args) => (
                                "dots",
                                SetupAgentArgs {
                                    folder: None,
                                    name: args.name,
                                    sharing: args.sharing,
                                },
                            ),
                            SetupCommand::Muse(args) => {
                                // Before any sign-in: a setup that can't
                                // install its service would fail after the
                                // person typed their codes.
                                if manage_service
                                    && let Some(reason) = bridge::service_unavailable_reason()
                                {
                                    return Err(format!("Muse setup can't finish here: {reason}").into());
                                }
                                // Re-running setup (say, after a sign-out)
                                // keeps the proxy and Chrome given before.
                                let saved = bridge::muse_load_settings();
                                let socks5 = args
                                    .socks5
                                    .as_deref()
                                    .map(bridge::muse_normalize_socks5)
                                    .transpose()?;
                                let settings = bridge::MuseLocalSettings {
                                    socks5: if args.no_socks5 {
                                        None
                                    } else {
                                        socks5.or(saved.socks5)
                                    },
                                    chrome: args.chrome.clone().or(saved.chrome),
                                };
                                let sign_in = bridge::MuseSignIn::choose(
                                    !cli.json && is_interactive_terminal(),
                                    args.terminal,
                                    auth_flow::remote_terminal_session(),
                                );
                                let muse_name = bridge::muse_prepare(
                                    &settings,
                                    args.import_cookies.as_deref(),
                                    sign_in,
                                )
                                .await
                                .map_err(|error| -> Box<dyn std::error::Error> {
                                    format!("Muse setup failed: {error}").into()
                                })?;
                                (
                                    bridge::MUSE_PROVIDER_ID,
                                    SetupAgentArgs {
                                        folder: None,
                                        name: args.name.or(Some(muse_name)),
                                        sharing: Default::default(),
                                    },
                                )
                            }
                            SetupCommand::GrokBot(args) => {
                                let settings = bridge::GrokBotLocalSettings {
                                    chrome: args.chrome.clone(),
                                };
                                // Boxed: sign-in and the avatar read are a
                                // large future for the main thread's stack.
                                let main_name = Box::pin(bridge::grokbot_prepare(
                                    &settings,
                                    args.import_cookies.as_deref(),
                                    !cli.json,
                                ))
                                .await
                                .map_err(|error| -> Box<dyn std::error::Error> {
                                    format!("Grok Bot sign-in failed: {error}").into()
                                })?;
                                (
                                    bridge::GROKBOT_PROVIDER_ID,
                                    SetupAgentArgs {
                                        folder: None,
                                        name: args.name.or(Some(main_name)),
                                        sharing: Default::default(),
                                    },
                                )
                            }
                            SetupCommand::Hermes(_) | SetupCommand::Openclaw(_) => unreachable!(),
                        };
                        let owner_auth = owner_credential_or_login(
                            &config,
                            &auth_store,
                            &api,
                            &local_db,
                            cli.json,
                            json_format,
                        )
                        .await?;
                        bridge::setup_provider(
                            &config,
                            owner_auth,
                            provider_id,
                            args.folder,
                            args.name,
                            args.sharing,
                            manage_service,
                            cli.json,
                            json_format,
                        )
                        .await.map_err(crate::errors::widen)?;
                    }
                }
            }
            Command::Agents { command } => match command {
                agents::AgentsCommand::Discover => {
                    agents::discover(cli.json, json_format).await?;
                }
                agents::AgentsCommand::Setup(args) => {
                    run_agents_setup_command(
                        &config,
                        &auth_store,
                        &api,
                        &local_db,
                        *args,
                        cli.json,
                        json_format,
                    )
                    .await?;
                }
            },
            Command::Sessions { command } => match command {
                SessionsCommand::Open(args) => {
                    handle_sessions_open(args, &config, &auth_store, cli.json, json_format).await?;
                }
            },
            Command::Bridge { command } => match command {
                BridgeCommand::Status => {
                    bridge::status(&config, cli.json, json_format).await.map_err(crate::errors::widen)?;
                }
                BridgeCommand::Start => {
                    bridge::start(&config, &auth_store, cli.json, json_format).await.map_err(crate::errors::widen)?;
                }
                BridgeCommand::Stop => {
                    bridge::stop(&config, cli.json, json_format).await.map_err(crate::errors::widen)?;
                }
                BridgeCommand::Restart => {
                    bridge::restart(&config, &auth_store, cli.json, json_format).await.map_err(crate::errors::widen)?;
                }
                BridgeCommand::Refresh => {
                    bridge::refresh(&config, cli.json, json_format).await.map_err(crate::errors::widen)?;
                }
                BridgeCommand::Rollback => bridge::rollback(&config, cli.json, json_format).map_err(crate::errors::widen)?,
                BridgeCommand::Doctor => {
                    bridge::doctor(&config, cli.json, json_format).await.map_err(crate::errors::widen)?;
                }
                BridgeCommand::Logs { lines } => {
                    bridge::logs(&config, lines as usize, cli.json, json_format).map_err(crate::errors::widen)?;
                }
                BridgeCommand::Uninstall => {
                    bridge::uninstall(&config, cli.json, json_format).await.map_err(crate::errors::widen)?;
                }
                BridgeCommand::Workspace { command } => match command {
                    BridgeWorkspaceCommand::Add { path, provider } => {
                        bridge::workspace_add(&config, provider.as_deref(), path, cli.json, json_format).map_err(crate::errors::widen)?;
                    }
                    BridgeWorkspaceCommand::List { provider } => {
                        bridge::workspace_list(&config, provider.as_deref(), cli.json, json_format).map_err(crate::errors::widen)?;
                    }
                },
                BridgeCommand::Operators { command } => {
                    let (provider, change) = match command {
                        BridgeOperatorsCommand::List { provider } => (provider, None),
                        BridgeOperatorsCommand::Add { user_id, provider } => {
                            (provider, Some((user_id, true)))
                        }
                        BridgeOperatorsCommand::Remove { user_id, provider } => {
                            (provider, Some((user_id, false)))
                        }
                    };
                    Box::pin(bots::handle_bridge_operators(
                        provider.as_deref(), change, &config, &auth_store, cli.json, json_format,
                    ))
                    .await?;
                }
                BridgeCommand::Supervise(args) => {
                    bridge::supervise_service(args.config).await.map_err(crate::errors::widen)?;
                }
                BridgeCommand::Run(args) => {
                    bridge::run_service(args.config, args.trace || cfg!(debug_assertions)).await.map_err(crate::errors::widen)?;
                }
                BridgeCommand::ProviderHost(args) => {
                    inline_agent_bridge::run_process_host(&args.lock_file, &args.command)?;
                }
                BridgeCommand::InlineToolsMcp => {
                    inline_agent_driver_acp::run_inline_tools_mcp().await?;
                }
                BridgeCommand::Dev { command } => match command {
                    BridgeDevCommand::Codex(args) => {
                        let owner_auth = require_owner_credential(&auth_store)?;
                        bridge::run_codex_dev(&config, owner_auth, args.folder).await.map_err(crate::errors::widen)?;
                    }
                    BridgeDevCommand::Settings(args) => {
                        let owner_auth = require_owner_credential(&auth_store)?;
                        bridge::debug_request_settings(
                            &config,
                            owner_auth,
                            bridge::DebugSettingsRequest {
                                bot_user_id: args.bot_user_id,
                                chat_id: args.chat_id,
                                item_id: args.item,
                                document_revision: args.revision,
                                string_value: args.string_value,
                                bool_value: args.bool_value,
                            },
                            json_format,
                        )
                        .await.map_err(crate::errors::widen)?;
                    }
                    BridgeDevCommand::ObserveTyping(args) => {
                        let owner_auth = require_owner_credential(&auth_store)?;
                        bridge::debug_observe_typing(
                            &config,
                            owner_auth,
                            args.bot_user_id,
                            Duration::from_secs(args.timeout_seconds),
                        )
                        .await.map_err(crate::errors::widen)?;
                    }
                },
            },
            Command::Login(args) => {
                let completes_login = !args.send_code;
                handle_login(
                    args,
                    &api,
                    &auth_store,
                    &config.realtime_url,
                    &local_db,
                    cli.json,
                    json_format,
                )
                .await?;
                if completes_login {
                    heal_bridge_after_login(&config, &auth_store, cli.json).await;
                }
            }
            Command::Logout => {
                let output = perform_auth_logout(&config, &auth_store, &local_db).await?;
                if cli.json {
                    output::print_json(&output, json_format)?;
                } else {
                    print_auth_logout(&output);
                }
            }
            Command::Auth { command } => match command {
                AuthCommand::Login(args) => {
                    let completes_login = !args.send_code;
                    handle_login(
                        args,
                        &api,
                        &auth_store,
                        &config.realtime_url,
                        &local_db,
                        cli.json,
                        json_format,
                    )
                    .await?;
                    if completes_login {
                        heal_bridge_after_login(&config, &auth_store, cli.json).await;
                    }
                }
                AuthCommand::Me => {
                    let me = fetch_authenticated_me(&config, &auth_store).await?;
                    local_db.set_current_user(me.clone())?;
                    if cli.json {
                        output::print_json(&me, json_format)?;
                    } else {
                        print_auth_user(&me);
                    }
                }
                AuthCommand::Logout => {
                    let output = perform_auth_logout(&config, &auth_store, &local_db).await?;
                    if cli.json {
                        output::print_json(&output, json_format)?;
                    } else {
                        print_auth_logout(&output);
                    }
                }
                AuthCommand::Sessions => {
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let payload = realtime.call(proto::GetSessionsInput {}).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        session_output::print_sessions(
                            &payload.sessions,
                            current_epoch_seconds() as i64,
                        );
                    }
                }
                AuthCommand::RevokeSession(args) => {
                    let session_id =
                        validate_positive_id_arg("--session-id", args.session_id)?;
                    if cli.json && !args.yes {
                        return Err(CliError::confirmation_required().into());
                    }
                    if !confirm_action(
                        &format!("Revoke account session {session_id}?"),
                        args.yes,
                    )? {
                        println!("Cancelled.");
                        return Ok(());
                    }
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let payload = realtime
                        .call(proto::RevokeSessionInput { session_id })
                        .await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else if payload.already_revoked {
                        println!("Session {session_id} was already revoked.");
                    } else if payload.revoked {
                        println!("Revoked session {session_id}.");
                    } else {
                        println!("Session {session_id} was not revoked.");
                    }
                }
            },
            Command::Update { .. } => unreachable!("updates dispatch before authentication"),
            Command::Doctor => {
                let mut output = build_doctor_output(&config, &auth_store, &local_db);
                if output.signed_in() {
                    output.connection = Some(
                        check_connection(connect_authenticated_realtime(&config, &auth_store))
                            .await,
                    );
                }
                if cli.json {
                    output::print_json(&output, json_format)?;
                } else {
                    print_doctor(&output);
                }
            }
            Command::Me => {
                let me = fetch_authenticated_me(&config, &auth_store).await?;
                local_db.set_current_user(me.clone())?;
                if cli.json {
                    output::print_json(&me, json_format)?;
                } else {
                    print_auth_user(&me);
                }
            }
            Command::Search(args) => {
                handle_messages_search(args, &config, &auth_store, &local_db, cli.json, json_format).await?;
            }
            Command::Listen(args) => {
                listen::run(args, &config, &auth_store, &local_db, cli.json).await?;
            }
            Command::Transcript(args) => {
                handle_messages_export(
                    args.into(),
                    &config,
                    &auth_store,
                    cli.json,
                    json_format,
                    MessageExportFormat::Markdown,
                )
                .await?;
            }
            Command::Completion { .. } => unreachable!("completions are handled before runtime setup"),
            Command::Schema { .. } | Command::Capabilities { .. } | Command::Cli { .. } => {
                unreachable!("offline discovery commands are handled before runtime setup")
            }
            Command::ComputerUse { .. } => {
                unreachable!("computer use is served before runtime setup")
            }
            Command::Bots { command } => match command {
                BotsCommand::List(args) => {
                    validate_table_only_list_flags(cli.json, args.ids, args.id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let mut payload = realtime.call(proto::ListBotsInput { include_managed: None }).await?;
                    if cli.json {
                        filter_bots_payload(&mut payload, args.filter.as_deref());
                        output::print_json(&payload, json_format)?;
                    } else {
                        let mut output = UserListOutput {
                            users: payload.bots.iter().map(user_summary).collect(),
                        };
                        filter_users_output(&mut output, args.filter.as_deref());
                        if args.ids {
                            for user in &output.users {
                                println!("{}", user.user.id);
                            }
                        } else if args.id {
                            if output.users.len() != 1 {
                                return Err(CliError::invalid_args(format!(
                                    "Expected exactly 1 match for --id, got {}",
                                    output.users.len()
                                ))
                                .into());
                            }
                            if let Some(user) = output.users.first() {
                                println!("{}", user.user.id);
                            }
                        } else {
                            output::print_users(&output, false, json_format)?;
                        }
                    }
                }
                BotsCommand::Create(args) => {
                    let add_to_space =
                        validate_optional_positive_id_arg("--add-to-space", args.add_to_space)?;
                    let name = args.name.trim();
                    if name.is_empty() {
                        return Err(CliError::invalid_args("Bot name cannot be empty").into());
                    }
                    let username = args.username.trim().trim_start_matches('@');
                    if username.is_empty() {
                        return Err(CliError::invalid_args("Bot username cannot be empty").into());
                    }

                    // A mistyped share id fails before the bot exists.
                    args.sharing.grants(0)?;

                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::CreateBotInput {
                        name: name.to_string(),
                        username: username.to_string(),
                        add_to_space,
                    };
                    let payload = realtime.call(input).await?;
                    // A new bot is private. Share it in the same step when asked.
                    if let Some(bot) = payload.bot.as_ref()
                        && let Err(error) =
                            share_new_bot(&mut realtime, bot.id, &args.sharing, args.open).await
                    {
                        return Err(CliError::bot_not_shared(
                            &user_display_name(bot),
                            bot.id,
                            error.as_ref(),
                        )
                        .into());
                    }
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else if let Some(bot) = payload.bot.as_ref() {
                        println!("Created bot {} (id {}).", output::terminal_text(&user_display_name(bot)), bot.id);
                        for line in bot_sharing::access_summary_lines(bot.id, &args.sharing, args.open) {
                            println!("{line}");
                        }
                        println!(
                            "To reveal token: inline bots reveal-token --bot-user-id {}",
                            bot.id
                        );
                    } else {
                        println!("Created bot.");
                    }
                }
                BotsCommand::RevealToken(args) => {
                    let bot_user_id =
                        validate_positive_id_arg("--bot-user-id", args.bot_user_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::RevealBotTokenInput {
                        bot_user_id,
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("{}", payload.token);
                    }
                }
                command => {
                    // Boxed so its state machine stays off main's stack.
                    Box::pin(bots::handle_bot_management(
                        command,
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                    ))
                    .await?;
                }
            },
            Command::Typing { command } => {
                let (label, args, action) = match command {
                    TypingCommand::Start(args) => (
                        "started",
                        args,
                        Some(proto::update_compose_action::ComposeAction::Typing as i32),
                    ),
                    TypingCommand::Stop(args) => ("stopped", args, None),
                };
                let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                let input = proto::SendComposeActionInput {
                    peer_id: Some(peer.clone()),
                    action,
                };
                let payload = realtime.call(input).await?;
                if cli.json {
                    output::print_json(&payload, json_format)?;
                } else {
                    println!("Typing {label} for {}.", peer_label_from_input(&peer));
                }
            }
            Command::Sidebar { command } => {
                sidebar::run(
                    command,
                    sidebar::SidebarContext {
                        config: &config,
                        auth_store: &auth_store,
                        current_user: local_db.load()?.current_user,
                        json: cli.json,
                        json_format,
                    },
                )
                .await?;
            }
            Command::Chats { command } => match command {
                ChatsCommand::List(args) => {
                    args.scope.validate()?;
                    validate_table_only_list_flags(cli.json, args.ids, args.id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let paged = paged_chat_list(
                        &args.scope,
                        args.include_subthreads,
                        args.limit,
                        args.offset,
                    );
                    let (payload, pages_left) = match paged {
                        Some(paged) => {
                            fetch_chat_pages(
                                &paged,
                                &args.scope,
                                args.filter.as_deref(),
                                &mut realtime,
                            )
                            .await?
                        }
                        None => {
                            let payload = realtime
                                .call(proto::GetChatsInput {
                                    include_subthreads: Some(args.include_subthreads),
                                    ..Default::default()
                                })
                                .await?;
                            (payload, false)
                        }
                    };
                    let payload = apply_chat_list_filter(
                        apply_chat_list_scope(payload, &args.scope),
                        args.filter.as_deref(),
                    );
                    let next_offset = args
                        .limit
                        .map(|limit| limit.saturating_add(args.offset.unwrap_or(0)))
                        .filter(|end| pages_left || payload.chats.len() > *end);

                    if cli.json {
                        if args.limit.is_some() || args.offset.is_some() {
                            let has_more = next_offset.is_some();
                            let payload = apply_chat_list_limits(payload, args.limit, args.offset);
                            output::print_json(&ChatPageOutput { payload, has_more }, json_format)?;
                        } else {
                            output::print_json(&payload, json_format)?;
                        }
                    } else {
                        let current_user = local_db.load()?.current_user;
                        let output = build_chat_list(
                            payload,
                            current_user.as_ref(),
                            args.limit,
                            args.offset,
                        )?;
                        if args.ids {
                            for item in &output.items {
                                println!("{}", item.chat.id);
                            }
                        } else if args.id {
                            if output.items.len() != 1 {
                                return Err(CliError::invalid_args(format!(
                                    "Expected exactly 1 match for --id, got {}",
                                    output.items.len()
                                ))
                                .into());
                            }
                            if let Some(item) = output.items.first() {
                                println!("{}", item.chat.id);
                            }
                        } else {
                            output::print_chat_list(&output, false, json_format)?;
                            if let Some(offset) = next_offset {
                                println!(
                                    "{}",
                                    output::style_dim(&format!("More chats: --offset {offset}"))
                                );
                            }
                        }
                    }
                }
                ChatsCommand::Get(args) => {
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::GetChatInput {
                        peer_id: Some(peer),
                        include_recent_messages: false,
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else if let Some(chat) = payload.chat.as_ref() {
                        print_chat_details(chat, payload.dialog.as_ref());
                    } else {
                        println!("Chat not found.");
                    }
                }
                ChatsCommand::Participants(args) => {
                    let chat_id = validate_positive_id_arg("--chat-id", args.chat_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::GetChatParticipantsInput { chat_id };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        let output =
                            build_chat_participants_output(payload, current_epoch_seconds() as i64);
                        output::print_chat_participants(&output, false, json_format)?;
                    }
                }
                ChatsCommand::AddParticipant(args) => {
                    let chat_id = validate_positive_id_arg("--chat-id", args.chat_id)?;
                    let user_id = validate_positive_id_arg("--user-id", args.user_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::AddChatParticipantInput {
                        chat_id,
                        user_id: Some(user_id),
                        group_id: None,
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("Added user {} to chat {}.", user_id, chat_id);
                    }
                }
                ChatsCommand::RemoveParticipant(args) => {
                    let chat_id = validate_positive_id_arg("--chat-id", args.chat_id)?;
                    let user_id = validate_positive_id_arg("--user-id", args.user_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::RemoveChatParticipantInput {
                        chat_id,
                        user_id: Some(user_id),
                        group_id: None,
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("Removed user {} from chat {}.", user_id, chat_id);
                    }
                }
                ChatsCommand::Create(args) => {
                    let space_id =
                        validate_optional_positive_id_arg("--space-id", args.space_id)?;
                    let title = args.title.trim();
                    if title.is_empty() {
                        return Err(CliError::invalid_args("Chat title cannot be empty").into());
                    }
                    if args.public && !args.participants.is_empty() {
                        return Err(CliError::invalid_args(
                            "Public chats cannot include explicit participants",
                        )
                        .into());
                    }
                    if space_id.is_none() {
                        if args.public {
                            return Err(CliError::invalid_args(
                                "Public home threads are not supported yet.",
                            )
                            .into());
                        }
                        if args.participants.is_empty() {
                            return Err(CliError::invalid_args(
                                "Provide at least one --participant for a home thread.",
                            )
                            .into());
                        }
                    }
                    validate_positive_ids_arg("--participant", &args.participants)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let participants = args
                        .participants
                        .iter()
                        .map(|user_id| proto::InputChatParticipant {
                            user_id: Some(*user_id),
                            group_id: None,
                        })
                        .collect();
                    let description = args.description.and_then(|value| {
                        let trimmed = value.trim();
                        if trimmed.is_empty() {
                            None
                        } else {
                            Some(trimmed.to_string())
                        }
                    });
                    let emoji = args.emoji.and_then(|value| {
                        let trimmed = value.trim();
                        if trimmed.is_empty() {
                            None
                        } else {
                            Some(trimmed.to_string())
                        }
                    });
                    let input = proto::CreateChatInput {
                        title: Some(title.to_string()),
                        space_id,
                        description,
                        emoji,
                        is_public: args.public,
                        participants,
                        reserved_chat_id: None,
                        placeholder_title: None,
                        agent_context: None,
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else if let Some(chat) = payload.chat.as_ref() {
                        println!("Created chat {}.", chat.id);
                    } else {
                        println!("Created chat.");
                    }
                }
                ChatsCommand::Subthread(args) => {
                    let input = args.input()?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else if let Some(chat) = payload.chat.as_ref() {
                        if payload.anchor_message.is_some() {
                            println!("Reply thread {} is ready.", chat.id);
                        } else {
                            println!("Created child thread {}.", chat.id);
                        }
                    } else {
                        println!("Created child thread.");
                    }
                }
                ChatsCommand::CreateDm(args) => {
                    let user_id = validate_positive_id_arg("--user-id", args.user_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    // Opening the user peer creates the private chat. createChat with one
                    // participant made an untitled home thread instead of a DM.
                    let payload = realtime
                        .call(proto::GetChatInput {
                            peer_id: Some(input_peer_from_args(None, Some(user_id))?),
                            include_recent_messages: false,
                        })
                        .await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        if let Some(chat_id) = payload.chat.as_ref().map(|chat| chat.id) {
                            println!("Created DM chat {} with user {}.", chat_id, user_id);
                        } else {
                            println!("Created DM with user {}.", user_id);
                        }
                    }
                }
                ChatsCommand::Move(args) => {
                    let input = args.input()?;
                    let destination = input
                        .space_id
                        .map(|space_id| format!("space {space_id}"))
                        .unwrap_or_else(|| "Home".to_string());
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else if let Some(chat) = payload.chat.as_ref() {
                        println!("Moved thread {} to {destination}.", chat.id);
                    } else {
                        println!("Moved thread to {destination}.");
                    }
                }
                ChatsCommand::UpdateVisibility(args) => {
                    let chat_id = validate_positive_id_arg("--chat-id", args.chat_id)?;
                    if args.public == args.private {
                        return Err(CliError::invalid_args("Provide --public or --private").into());
                    }
                    if args.public && !args.participants.is_empty() {
                        return Err(CliError::invalid_args(
                            "Public chats cannot include explicit participants",
                        )
                        .into());
                    }
                    if args.private && args.participants.is_empty() {
                        return Err(
                            CliError::invalid_args("Private chats require at least one participant.")
                                .into(),
                        );
                    }
                    validate_positive_ids_arg("--participant", &args.participants)?;

                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let participants = args
                        .participants
                        .iter()
                        .map(|user_id| proto::InputChatParticipant {
                            user_id: Some(*user_id),
                            group_id: None,
                        })
                        .collect();
                    let input = proto::UpdateChatVisibilityInput {
                        chat_id,
                        is_public: args.public,
                        participants,
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        let label = if args.public { "public" } else { "private" };
                        if let Some(chat) = payload.chat.as_ref() {
                            println!("Updated chat {} to {}.", chat.id, label);
                        } else {
                            println!("Updated chat {} to {}.", chat_id, label);
                        }
                    }
                }
                ChatsCommand::Rename(args) => {
                    let chat_id = validate_positive_id_arg("--chat-id", args.chat_id)?;
                    let title = args.title.trim();
                    if title.is_empty() {
                        return Err(CliError::invalid_args("Chat/thread title cannot be empty").into());
                    }
                    let emoji = args.emoji.and_then(|value| {
                        let trimmed = value.trim();
                        if trimmed.is_empty() {
                            None
                        } else {
                            Some(trimmed.to_string())
                        }
                    });

                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::UpdateChatInfoInput {
                        chat_id,
                        title: Some(title.to_string()),
                        emoji,
                        agent_context: None,
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else if let Some(chat) = payload.chat.as_ref() {
                        println!("Renamed chat {} to \"{}\".", chat.id, output::terminal_text(&chat.title));
                    } else {
                        println!("Renamed chat {}.", chat_id);
                    }
                }
                ChatsCommand::MarkUnread(args) => {
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::MarkAsUnreadInput {
                        peer_id: Some(peer),
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("Marked as unread (updates: {}).", payload.updates.len());
                    }
                }
                ChatsCommand::MarkRead(args) => {
                    let max_id = validate_optional_message_id_arg("--max-id", args.max_id)?;
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let label = peer_label_from_input(&peer);
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let payload = realtime
                        .call(proto::ReadMessagesInput {
                            peer_id: Some(peer),
                            max_id,
                            // Up to one message is not the whole chat.
                            read_activity: max_id.is_none().then_some(true),
                        })
                        .await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else if let Some(max_id) = max_id {
                        println!("Marked {label} as read (max id {max_id}).");
                    } else {
                        println!("Marked {label} as read.");
                    }
                }
                ChatsCommand::Archive(args) => {
                    handle_dialog_archived(
                        args,
                        true,
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                    )
                    .await?;
                }
                ChatsCommand::Unarchive(args) => {
                    handle_dialog_archived(
                        args,
                        false,
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                    )
                    .await?;
                }
                ChatsCommand::Follow(args) => {
                    handle_dialog_follow_mode(
                        args,
                        Some(proto::DialogFollowMode::Following),
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                    )
                    .await?;
                }
                ChatsCommand::Unfollow(args) => {
                    handle_dialog_follow_mode(
                        args,
                        Some(proto::DialogFollowMode::Unfollowed),
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                    )
                    .await?;
                }
                ChatsCommand::FollowDefault(args) => {
                    handle_dialog_follow_mode(
                        args,
                        None,
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                    )
                    .await?;
                }
                ChatsCommand::Delete(args) => {
                    let chat_id = validate_positive_id_arg("--chat-id", args.chat_id)?;
                    let prompt = format!("Delete chat {}? This cannot be undone.", chat_id);
                    if cli.json && !args.yes {
                        return Err(CliError::confirmation_required().into());
                    }
                    if !confirm_action(&prompt, args.yes)? {
                        println!("Cancelled.");
                        return Ok(());
                    }
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let peer = input_peer_from_args(Some(chat_id), None)?;
                    let input = proto::DeleteChatInput {
                        peer_id: Some(peer),
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("Deleted chat {}.", chat_id);
                    }
                }
            },
            Command::Users { command } => match command {
                UsersCommand::List(args) => {
                    validate_table_only_list_flags(cli.json, args.ids, args.id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let mut payload = realtime.call(proto::GetChatsInput::default()).await?;

                    if cli.json {
                        filter_users_payload(&mut payload, args.filter.as_deref());
                        drop_photo_thumbnails(&mut payload.users);
                        output::print_json(&payload, json_format)?;
                    } else {
                        let mut output = build_user_list(&payload);
                        filter_users_output(&mut output, args.filter.as_deref());
                        if args.ids {
                            for user in &output.users {
                                println!("{}", user.user.id);
                            }
                        } else if args.id {
                            if output.users.len() != 1 {
                                return Err(CliError::invalid_args(format!(
                                    "Expected exactly 1 match for --id, got {}",
                                    output.users.len()
                                ))
                                .into());
                            }
                            if let Some(user) = output.users.first() {
                                println!("{}", user.user.id);
                            }
                        } else {
                            output::print_users(&output, false, json_format)?;
                        }
                    }
                }
                UsersCommand::Get(args) => {
                    let user_id = validate_positive_id_arg("--id", args.id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let payload = realtime.call(proto::GetChatsInput::default()).await?;
                    let mut user = payload.users.into_iter().find(|user| user.id == user_id);
                    if user.is_none() {
                        // Someone you share a chat with but have no conversation of your own with.
                        user = realtime
                            .call(proto::GetUsersInput {
                                user_ids: vec![user_id],
                            })
                            .await?
                            .users
                            .into_iter()
                            .next();
                    }
                    let user = user.ok_or_else(|| CliError::not_found_user_id(user_id))?;
                    if cli.json {
                        output::print_json(&user, json_format)?;
                    } else {
                        output::print_users(
                            &UserListOutput {
                                users: vec![output::user_summary(&user)],
                            },
                            false,
                            json_format,
                        )?;
                    }
                }
            },
            Command::Messages { command } => match command {
                MessagesCommand::List(args) => {
                    validate_table_only_list_flags(cli.json, args.ids, false)?;
                    let limit = validate_message_limit(args.limit)?;
                    validate_optional_positive_id_arg("--sender-id", args.sender_id)?;
                    let offset_id = validate_optional_message_id_arg("--offset-id", args.offset_id)?;
                    let (since_ts, until_ts) =
                        parse_time_filters(args.since.as_deref(), args.until.as_deref(), Utc::now())?;
                    let translation_language = args
                        .translate
                        .as_deref()
                        .map(normalize_translation_language)
                        .transpose()?;
                    let thread_parent = validate_optional_message_id_arg("--thread", args.thread)?;
                    if args.include_threads && args.thread_limit <= 0 {
                        return Err(CliError::invalid_args("--thread-limit must be greater than 0").into());
                    }
                    let parent_peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let peer = match thread_parent {
                        Some(parent_id) => chat_input_peer(
                            resolve_existing_reply_thread(&mut realtime, &parent_peer, parent_id)
                                .await?,
                        ),
                        None => parent_peer,
                    };
                    let peer_summary = peer_summary_from_input(&peer);

                    let mut payload = page_history_result(
                        offset_id,
                        limit,
                        async |offset_id, limit| {
                            fetch_history_page(&mut realtime, &peer, offset_id, limit).await
                        },
                    )
                    .await?;
                    let mut page = MessagePage::new(&payload.messages, since_ts.is_some() || until_ts.is_some() || args.sender_id.is_some() || args.has_media || args.empty_text || args.forwarded)
                        .ends_when_shorter_than(limit.map_or(DEFAULT_HISTORY_COUNT, |limit| limit as usize));
                    if since_ts.is_some_and(|since| all_sent_before(&payload.messages, since)) {
                        page.next_offset_id = None;
                    }

                    filter_messages_by_time(&mut payload.messages, since_ts, until_ts);
                    filter_messages_by_list_options(&mut payload.messages, &args);
                    page.returned_count = payload.messages.len();
                    let next_offset_id = page.next_offset_id;

                    let (thread_replies, threads_skipped) = if args.include_threads {
                        fetch_thread_replies(&mut realtime, &payload.messages, args.thread_limit)
                            .await
                    } else {
                        (Vec::new(), 0)
                    };

                    if args.ids {
                        for message in &payload.messages {
                            println!("{}", message.id);
                        }
                    } else if cli.json && args.include_threads {
                        output::print_json(
                            &MessagePageWithThreadsOutput {
                                payload,
                                page,
                                thread_replies,
                                threads_skipped,
                            },
                            json_format,
                        )?;
                    } else if cli.json {
                        if let Some(language) = translation_language.as_deref() {
                            let message_ids = collect_message_ids(&payload.messages);
                            let translations_by_id = fetch_message_translations(
                                &mut realtime,
                                &peer,
                                &message_ids,
                                language,
                            )
                            .await?;
                            let output = TranslatedChatHistoryOutput {
                                payload,
                                page,
                                translations: translations_in_message_order(
                                    &message_ids,
                                    &translations_by_id,
                                ),
                            };
                            output::print_json(&output, json_format)?;
                        } else {
                            output::print_json(&MessagePageOutput { payload, page }, json_format)?;
                        }
                    } else {
                        let translations_by_id =
                            if let Some(language) = translation_language.as_deref() {
                                let message_ids = collect_message_ids(&payload.messages);
                                fetch_message_translations(
                                    &mut realtime,
                                    &peer,
                                    &message_ids,
                                    language,
                                )
                                .await?
                            } else {
                                HashMap::new()
                            };
                        let (users_by_id, chats_by_id) =
                            fetch_message_names(
                                &mut realtime,
                                &config,
                                &peer,
                                payload
                                    .messages
                                    .iter()
                                    .chain(thread_replies.iter().flat_map(|thread| &thread.messages))
                                    .map(|message| message.from_id),
                            )
                            .await;
                        let current_user_id = local_db.load()?.current_user.map(|user| user.id);
                        let mut output = build_message_list(
                            payload,
                            &users_by_id,
                            current_user_id,
                            peer_summary,
                            peer_name_from_input(&peer, &users_by_id, &chats_by_id),
                            Some(&translations_by_id),
                        );
                        attach_thread_replies(
                            &mut output,
                            &thread_replies,
                            &users_by_id,
                            current_user_id,
                        );
                        output::print_messages(&output, false, json_format)?;
                        if threads_skipped > 0 {
                            println!(
                                "{}",
                                output::style_dim(&threads_skipped_line(threads_skipped))
                            );
                        }
                        if let Some(offset_id) = next_offset_id {
                            println!(
                                "{}",
                                output::style_dim(&format!("Older messages: --offset-id {offset_id}"))
                            );
                        }
                    }
                }
                MessagesCommand::Wait(args) => {
                    handle_messages_wait(args, &config, &auth_store, &local_db, cli.json, json_format).await?;
                }
                MessagesCommand::Search(args) => {
                    handle_messages_search(args, &config, &auth_store, &local_db, cli.json, json_format).await?;
                }
                MessagesCommand::Get(args) => {
                    let message_ids = parse_message_id_selectors("--message-id", &args.message_ids)?;
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let peer_label = peer_label_from_input(&peer);
                    let translation_language = args
                        .translate
                        .as_deref()
                        .map(normalize_translation_language)
                        .transpose()?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let (messages, missing_message_ids) =
                        fetch_messages_by_ids(&mut realtime, &peer, &message_ids).await?;
                    if message_ids.len() == 1 {
                        let message = messages
                            .into_iter()
                            .next()
                            .ok_or_else(|| CliError::not_found_message(message_ids[0]))?;
                        if cli.json {
                            if let Some(language) = translation_language.as_deref() {
                                let message_ids = [message.id];
                                let translations_by_id = fetch_message_translations(
                                    &mut realtime,
                                    &peer,
                                    &message_ids,
                                    language,
                                )
                                .await?;
                                let output = TranslatedMessageOutput {
                                    message,
                                    translations: translations_in_message_order(
                                        &message_ids,
                                        &translations_by_id,
                                    ),
                                };
                                output::print_json(&output, json_format)?;
                            } else {
                                output::print_json(&message, json_format)?;
                            }
                        } else {
                            let translations_by_id =
                                if let Some(language) = translation_language.as_deref() {
                                    fetch_message_translations(
                                        &mut realtime,
                                        &peer,
                                        &[message.id],
                                        language,
                                    )
                                    .await?
                                } else {
                                    HashMap::new()
                                };
                            let (users_by_id, _) =
                                fetch_message_names(&mut realtime, &config, &peer, [message.from_id])
                                    .await;
                            let current_user_id = local_db.load()?.current_user.map(|user| user.id);
                            let summary = message_summary(
                                &message,
                                &users_by_id,
                                current_user_id,
                                current_epoch_seconds() as i64,
                                Some(&translations_by_id),
                            );
                            print_message_detail(&summary, &peer_label);
                        }
                    } else if cli.json {
                        let translations = if let Some(language) = translation_language.as_deref() {
                            let found_ids = collect_message_ids(&messages);
                            let translations_by_id = fetch_message_translations(
                                &mut realtime,
                                &peer,
                                &found_ids,
                                language,
                            )
                            .await?;
                            translations_in_message_order(&found_ids, &translations_by_id)
                        } else {
                            Vec::new()
                        };
                        let none_found = messages.is_empty();
                        let output = MessagesGetBatchOutput {
                            messages,
                            missing_message_ids,
                            translations,
                        };
                        output::print_json(&output, json_format)?;
                        if none_found {
                            return Err(ReportedExit(1).into());
                        }
                    } else {
                        let translations_by_id =
                            if let Some(language) = translation_language.as_deref() {
                                let found_ids = collect_message_ids(&messages);
                                fetch_message_translations(
                                    &mut realtime,
                                    &peer,
                                    &found_ids,
                                    language,
                                )
                                .await?
                            } else {
                                HashMap::new()
                            };
                        let (users_by_id, chats_by_id) =
                            fetch_message_names(
                                &mut realtime,
                                &config,
                                &peer,
                                messages.iter().map(|message| message.from_id),
                            )
                            .await;
                        let current_user_id = local_db.load()?.current_user.map(|user| user.id);
                        let output = build_message_list_from_messages(
                            &messages,
                            &users_by_id,
                            current_user_id,
                            peer_summary_from_input(&peer),
                            peer_name_from_input(&peer, &users_by_id, &chats_by_id),
                            Some(&translations_by_id),
                        );
                        output::print_messages(&output, false, json_format)?;
                        if !missing_message_ids.is_empty() {
                            eprintln!(
                                "Warning: {} message id(s) were not found: {}",
                                missing_message_ids.len(),
                                missing_message_ids
                                    .iter()
                                    .map(ToString::to_string)
                                    .collect::<Vec<_>>()
                                    .join(",")
                            );
                        }
                        if messages.is_empty() {
                            return Err(ReportedExit(1).into());
                        }
                    }
                }
                MessagesCommand::Send(args) => {
                    let reply_to = validate_optional_message_id_arg("--reply-to", args.reply_to)?;
                    let thread_parent = validate_optional_message_id_arg("--thread", args.thread)?;
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let caption = resolve_message_source(args.text, args.stdin, args.text_file.as_deref())?;
                    let mention_entities = parse_mention_entities(&args.mentions)?;
                    let parse_markdown =
                        !args.plain_text && parse_markdown_for_entities(&mention_entities);
                    let via = args.signature.input()?;
                    let via_label = message_via_label(&via);
                    if mention_entities.is_some() && caption.is_none() {
                        return Err(CliError::mentions_require_text().into());
                    }
                    if args.attachments.is_empty() && caption.is_none() {
                        return Err(CliError::invalid_args(
                            "Missing required argument: provide --text/--message/--msg, --stdin, or --attach",
                        )
                        .into());
                    }
                    validate_attachment_inputs(&args.attachments, MAX_ATTACHMENT_BYTES)?;
                    let attachments = prepare_attachments(
                        &args.attachments,
                        &config.data_dir,
                        args.force_file,
                        cli.json,
                    )?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let (peer, reply_thread) = match thread_parent {
                        Some(parent_id) => {
                            let thread = ensure_reply_thread(&mut realtime, &peer, parent_id).await?;
                            if thread.created && !cli.json {
                                println!(
                                    "Started reply thread {} on message {parent_id}.",
                                    thread.chat_id
                                );
                            }
                            (chat_input_peer(thread.chat_id), Some(thread))
                        }
                        None => (peer, None),
                    };
                    if attachments.is_empty() {
                        let text = caption
                            .ok_or_else(|| {
                                CliError::invalid_args(
                                    "Missing required argument: provide --text/--message/--msg, --stdin, or --attach",
                                )
                            })?;
                        let payload = send_message(
                            &mut realtime,
                            &peer,
                            Some(text),
                            None,
                            parse_markdown,
                            reply_to,
                            mention_entities,
                            via,
                            None,
                        )
                        .await?;
                        let signed = via_label.map(|label| format!(" ({label})")).unwrap_or_default();
                        if cli.json {
                            print_send_json(payload, reply_thread, json_format)?;
                        } else if let Some(thread) = reply_thread {
                            println!("Message sent in reply thread {}{signed}.", thread.chat_id);
                        } else {
                            println!("Message sent (updates: {}){signed}.", payload.updates.len());
                        }
                    } else {
                        let output = send_messages_with_attachments(
                            &mut realtime,
                            &peer,
                            caption,
                            parse_markdown,
                            reply_to,
                            mention_entities,
                            via,
                            attachments,
                            cli.json,
                        )
                        .await?;
                        if cli.json {
                            print_send_json(output, reply_thread, json_format)?;
                        } else {
                            if let Some(thread) = reply_thread {
                                println!("Message sent in reply thread {}.", thread.chat_id);
                            }
                            if let Some(label) = via_label {
                                println!("{label}.");
                            }
                        }
                    }
                }
                MessagesCommand::Forward(args) => {
                    let MessagesForwardArgs {
                        from_chat_id,
                        from_user_id,
                        message_ids,
                        to_chat_id,
                        to_user_id,
                        no_header,
                        receipt,
                    } = args;

                    let message_ids = parse_forward_message_id_selectors("--message-id", &message_ids)?;
                    validate_message_ids_arg("--message-id", &message_ids)?;

                    let from_peer = match (from_chat_id, from_user_id) {
                        (Some(_), Some(_)) => {
                            return Err(CliError::invalid_args(
                                "Provide only one of --from-chat-id or --from-user-id",
                            )
                            .into());
                        }
                        (Some(chat_id), None) => {
                            let chat_id = validate_positive_id_arg("--from-chat-id", chat_id)?;
                            proto::InputPeer {
                                r#type: Some(proto::input_peer::Type::Chat(
                                    proto::InputPeerChat { chat_id },
                                )),
                            }
                        }
                        (None, Some(user_id)) => {
                            let user_id = validate_positive_id_arg("--from-user-id", user_id)?;
                            proto::InputPeer {
                                r#type: Some(proto::input_peer::Type::User(
                                    proto::InputPeerUser { user_id },
                                )),
                            }
                        }
                        (None, None) => return Err(CliError::missing_forward_source().into()),
                    };

                    let to_peer = match (to_chat_id, to_user_id) {
                        (Some(_), Some(_)) => {
                            return Err(CliError::invalid_args(
                                "Provide only one of --to-chat-id or --to-user-id",
                            )
                            .into());
                        }
                        (Some(chat_id), None) => {
                            let chat_id = validate_positive_id_arg("--to-chat-id", chat_id)?;
                            proto::InputPeer {
                                r#type: Some(proto::input_peer::Type::Chat(
                                    proto::InputPeerChat { chat_id },
                                )),
                            }
                        }
                        (None, Some(user_id)) => {
                            let user_id = validate_positive_id_arg("--to-user-id", user_id)?;
                            proto::InputPeer {
                                r#type: Some(proto::input_peer::Type::User(
                                    proto::InputPeerUser { user_id },
                                )),
                            }
                        }
                        (None, None) => return Err(CliError::missing_forward_destination().into()),
                    };

                    let from_label = peer_label_from_input(&from_peer);
                    let to_label = peer_label_from_input(&to_peer);
                    let share_forward_header = if no_header { Some(false) } else { None };

                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::ForwardMessagesInput {
                        from_peer_id: Some(from_peer.clone()),
                        message_ids: message_ids.clone(),
                        to_peer_id: Some(to_peer.clone()),
                        share_forward_header,
                    };
                    let payload = realtime.call(input).await.map_err(errors::ForwardAttemptFailed)?;
                    let missing_ids = if forward_output::skipped_some(&message_ids, &payload) {
                        let mut unique_ids = message_ids.clone();
                        unique_ids.sort_unstable();
                        unique_ids.dedup();
                        // Without an answer the receipt stays unverifiable, and says so.
                        fetch_messages_by_ids(&mut realtime, &from_peer, &unique_ids)
                            .await
                            .map(|(_, missing)| missing)
                            .unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    let mapping = forward_output::build_forward_receipt(from_peer, to_peer, &message_ids, &missing_ids, &payload)?;
                    if cli.json {
                        if receipt {
                            output::print_json(&mapping, json_format)?;
                        } else {
                            output::print_json(&forward_output::ForwardOutput { payload: &payload, receipt: &mapping }, json_format)?;
                        }
                    } else {
                        println!(
                            "Forwarded {} message(s) from {} to {} (updates: {}).",
                            mapping.forwarded.len(),
                            from_label,
                            to_label,
                            payload.updates.len()
                        );
                        if !mapping.missing_message_ids.is_empty() {
                            println!(
                                "Skipped, no longer there: {}.",
                                mapping.missing_message_ids.join(", ")
                            );
                        }
                    }
                }
                MessagesCommand::Export(args) => {
                    handle_messages_export(
                        args,
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                        MessageExportFormat::Json,
                    )
                    .await?;
                }
                MessagesCommand::Transcript(args) => {
                    handle_messages_export(
                        args.into(),
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                        MessageExportFormat::Markdown,
                    )
                    .await?;
                }
                MessagesCommand::Download(args) => {
                    if args.message_ids.is_empty() && args.from_msg_id.is_none() {
                        return Err(CliError::missing_message_ids().into());
                    }
                    if args.limit.is_some() && args.from_msg_id.is_none() {
                        return Err(CliError::invalid_args(
                            "--limit requires --from-msg-id for downloads",
                        )
                        .into());
                    }
                    let message_ids = if args.message_ids.is_empty() {
                        Vec::new()
                    } else {
                        parse_message_id_selectors("--message-id", &args.message_ids)?
                    };
                    let from_msg_id =
                        validate_optional_message_id_arg("--from-msg-id", args.from_msg_id)?;
                    let limit = validate_message_limit(args.limit)?;
                    let parallel = validate_download_parallel(args.parallel)?;
                    let history_window_download = from_msg_id.is_some();
                    let batch_download = history_window_download || message_ids.len() > 1;
                    if args.native && batch_download {
                        return Err(CliError::invalid_args(
                            "--native requires one --message-id; batch downloads use HTTP",
                        ).into());
                    }
                    if batch_download && args.output.is_some() {
                        return Err(CliError::invalid_args(
                            "--output can only be used with one --message-id; use --dir for batch or history-window downloads",
                        )
                        .into());
                    }
                    if batch_download && args.dir.is_none() {
                        return Err(CliError::invalid_args(
                            "Batch and history-window downloads require --dir so every file has a destination directory",
                        )
                        .into());
                    }
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    if let Some(output) = args.output.as_ref() {
                        validate_output_file_path_arg("--output", output)?;
                    }
                    if let Some(dir) = args.dir.as_ref() {
                        validate_output_dir_path_arg("--dir", dir)?;
                    }
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let (messages, missing_message_ids) = if let Some(from_msg_id) = from_msg_id {
                        (
                            fetch_history_messages(
                                &mut realtime,
                                &peer,
                                Some(offset_including(from_msg_id)),
                                limit,
                            )
                                .await?,
                            Vec::new(),
                        )
                    } else {
                        fetch_messages_by_ids(&mut realtime, &peer, &message_ids).await?
                    };
                    if !history_window_download && message_ids.len() == 1 {
                        let message = messages
                            .into_iter()
                            .next()
                            .ok_or_else(|| CliError::not_found_message(message_ids[0]))?;
                        let output_path = resolve_download_path(&message, args.output, args.dir)?;
                        let bytes = if args.native {
                            native_download::download_message_document(&mut realtime, &message, &output_path).await?
                        } else {
                            download_message_media(&message, &output_path).await?
                        };
                        if cli.json {
                            let output = DownloadOutput {
                                path: output_path.display().to_string(),
                                bytes,
                            };
                            output::print_json(&output, json_format)?;
                        } else {
                            println!("Downloaded to {}", output_path.display());
                        }
                    } else {
                        let Some(dir) = args.dir else {
                            unreachable!("batch download directory is validated before auth");
                        };
                        let summary = download_messages_media(&messages, &dir, parallel).await?;

                        let output = DownloadBatchOutput {
                            files: summary.files,
                            skipped_message_ids: summary.skipped_message_ids,
                            missing_message_ids,
                            errors: summary.errors,
                        };
                        if cli.json {
                            output::print_json(&output, json_format)?;
                        } else {
                            print_download_batch_summary(&output, &dir);
                        }
                        // A range can name deleted messages; a file that failed, or
                        // nothing found at all, is a failure.
                        let none_found =
                            messages.is_empty() && !output.missing_message_ids.is_empty();
                        if !output.errors.is_empty() || none_found {
                            return Err(ReportedExit(1).into());
                        }
                    }
                }
                MessagesCommand::Delete(args) => {
                    let message_ids = parse_message_id_selectors("--message-id", &args.message_ids)?;
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let message_count = message_ids.len();
                    let prompt = format!(
                        "Delete {} message(s) from {}?",
                        message_count,
                        peer_label_from_input(&peer)
                    );
                    if cli.json && !args.yes {
                        return Err(CliError::confirmation_required().into());
                    }
                    if !confirm_action(&prompt, args.yes)? {
                        println!("Cancelled.");
                        return Ok(());
                    }
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::DeleteMessagesInput {
                        message_ids,
                        peer_id: Some(peer),
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!(
                            "Deleted {} message(s) (updates: {}).",
                            message_count,
                            payload.updates.len()
                        );
                    }
                }
                MessagesCommand::Edit(args) => {
                    let message_id = validate_message_id_arg("--message-id", args.message_id)?;
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let text = resolve_message_source(args.text, args.stdin, args.text_file.as_deref())?
                        .ok_or_else(CliError::missing_text_or_stdin)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = edit_message_input(peer, message_id, text, !args.plain_text);
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("Message edited (updates: {}).", payload.updates.len());
                    }
                }
                MessagesCommand::AddReaction(args) => {
                    let message_id = validate_message_id_arg("--message-id", args.message_id)?;
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let emoji = args.emoji.trim().to_string();
                    if emoji.is_empty() {
                        return Err(CliError::invalid_args("Emoji cannot be empty").into());
                    }
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::AddReactionInput {
                        emoji,
                        message_id,
                        peer_id: Some(peer),
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("Reaction added (updates: {}).", payload.updates.len());
                    }
                }
                MessagesCommand::DeleteReaction(args) => {
                    let message_id = validate_message_id_arg("--message-id", args.message_id)?;
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let emoji = args.emoji.trim().to_string();
                    if emoji.is_empty() {
                        return Err(CliError::invalid_args("Emoji cannot be empty").into());
                    }
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::DeleteReactionInput {
                        emoji,
                        peer_id: Some(peer),
                        message_id,
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("Reaction deleted (updates: {}).", payload.updates.len());
                    }
                }
                MessagesCommand::Pin(args) => {
                    handle_message_pin(
                        args,
                        false,
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                    )
                    .await?;
                }
                MessagesCommand::Unpin(args) => {
                    handle_message_pin(
                        args,
                        true,
                        &config,
                        &auth_store,
                        cli.json,
                        json_format,
                    )
                    .await?;
                }
            },
            Command::Spaces { command } => match command {
                SpacesCommand::List => {
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let mut payload = proto::GetChatsResult {
                        spaces: realtime.call(proto::GetSpacesInput {}).await?.spaces,
                        ..Default::default()
                    };

                    if cli.json {
                        let spaces = std::mem::take(&mut payload.spaces);
                        payload = proto::GetChatsResult { spaces, ..Default::default() };
                        output::print_json(&payload, json_format)?;
                    } else {
                        let output = build_space_list(&payload);
                        output::print_spaces(&output, false, json_format)?;
                    }
                }
                SpacesCommand::Members(args) => {
                    let space_id = validate_positive_id_arg("--space-id", args.space_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::GetSpaceMembersInput { space_id };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        let output = build_space_members_output(payload);
                        output::print_space_members(&output, false, json_format)?;
                    }
                }
                SpacesCommand::Invite(args) => {
                    let space_id = validate_positive_id_arg("--space-id", args.space_id)?;
                    let via = invite_target_from_args(&args)?;
                    let role = invite_role_from_args(args.admin, args.public_chats)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::InviteToSpaceInput {
                        space_id,
                        role,
                        via: Some(via),
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        let name = payload
                            .user
                            .as_ref()
                            .map(user_display_name)
                            .unwrap_or_else(|| "user".to_string());
                        println!("Invited {} to space {}.", output::terminal_text(&name), space_id);
                    }
                }
                SpacesCommand::DeleteMember(args) => {
                    let space_id = validate_positive_id_arg("--space-id", args.space_id)?;
                    let user_id = validate_positive_id_arg("--user-id", args.user_id)?;
                    let prompt = format!("Remove user {} from space {}?", user_id, space_id);
                    if cli.json && !args.yes {
                        return Err(CliError::confirmation_required().into());
                    }
                    if !confirm_action(&prompt, args.yes)? {
                        println!("Cancelled.");
                        return Ok(());
                    }
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::DeleteMemberInput {
                        space_id,
                        user_id,
                        block_join: false,
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("Member removed (updates: {}).", payload.updates.len());
                    }
                }
                SpacesCommand::UpdateMemberAccess(args) => {
                    let space_id = validate_positive_id_arg("--space-id", args.space_id)?;
                    let user_id = validate_positive_id_arg("--user-id", args.user_id)?;
                    let role =
                        require_member_access_role(args.admin, args.member, args.public_chats)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let input = proto::UpdateMemberAccessInput {
                        space_id,
                        user_id,
                        role: Some(role),
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!(
                            "Updated member access (updates: {}).",
                            payload.updates.len()
                        );
                    }
                }
            },
            Command::Notifications { command } => match command {
                NotificationsCommand::Get => {
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let payload = realtime.call(proto::GetUserSettingsInput {}).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        print_notification_settings(payload.user_settings.as_ref());
                    }
                }
                NotificationsCommand::Set(args) => {
                    if args.mode.is_none() && !args.silent && !args.sound {
                        return Err(CliError::invalid_args(
                            "Provide at least one of --mode, --silent, or --sound",
                        )
                        .into());
                    }
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let current = fetch_user_settings(&mut realtime).await?;
                    let mut values = notification_settings_values(
                        current
                            .as_ref()
                            .and_then(|settings| settings.notification_settings.as_ref()),
                    );
                    if let Some(mode) = args.mode {
                        values.mode = notification_mode_from_arg(mode);
                        values.disable_dm_notifications =
                            values.mode == proto::notification_settings::Mode::OnlyMentions;
                    }
                    if args.silent {
                        values.silent = true;
                    } else if args.sound {
                        values.silent = false;
                    }

                    let notification_settings = proto::NotificationSettings {
                        mode: Some(values.mode as i32),
                        silent: Some(values.silent),
                        disable_dm_notifications: Some(values.disable_dm_notifications),
                        ..Default::default()
                    };
                    let user_settings = proto::UserSettings {
                        notification_settings: Some(notification_settings),
                        ..Default::default()
                    };
                    let input = proto::UpdateUserSettingsInput {
                        user_settings: Some(user_settings),
                    };
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!(
                            "Notification settings updated (updates: {}).",
                            payload.updates.len()
                        );
                    }
                }
                NotificationsCommand::GetChat(args) => {
                    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
                    let label = peer_label_from_input(&peer);
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let payload = realtime
                        .call(proto::GetChatInput {
                            peer_id: Some(peer),
                            include_recent_messages: false,
                        })
                        .await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        let settings = payload
                            .dialog
                            .as_ref()
                            .and_then(|dialog| dialog.notification_settings.as_ref());
                        println!(
                            "Notifications for {label}: {}.",
                            dialog_notification_mode_label(settings)
                        );
                    }
                }
                NotificationsCommand::SetChat(args) => {
                    let input = args.input()?;
                    let label = input
                        .peer_id
                        .as_ref()
                        .map(peer_label_from_input)
                        .unwrap_or_else(|| "chat".to_string());
                    let mode = dialog_notification_mode_label(
                        input.notification_settings.as_ref(),
                    );
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let payload = realtime.call(input).await?;
                    if cli.json {
                        output::print_json(&payload, json_format)?;
                    } else {
                        println!("Notifications for {label}: {mode}.");
                    }
                }
            },
            Command::Tasks { command } => match command {
                TasksCommand::CreateLinear(args) => {
                    let chat_id = validate_positive_id_arg("--chat-id", args.chat_id)?;
                    let message_id = validate_message_id_arg("--message-id", args.message_id)?;
                    let requested_space_id =
                        validate_optional_positive_id_arg("--space-id", args.space_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let peer = input_peer_from_args(Some(chat_id), None)?;
                    let space_id = match requested_space_id {
                        Some(space_id) => space_id,
                        None => realtime
                            .call(proto::GetChatInput {
                                peer_id: Some(peer.clone()),
                                include_recent_messages: false,
                            })
                            .await?
                            .chat
                            .and_then(|chat| chat.space_id)
                            .ok_or_else(|| {
                                CliError::invalid_args(
                                    "--space-id is required for a home thread",
                                )
                            })?,
                    };
                    let result = realtime
                        .call(proto::CreateExternalTaskInput {
                            provider: proto::ConnectorProvider::Linear as i32,
                            scope: Some(proto::InputScope {
                                r#type: Some(proto::input_scope::Type::Space(
                                    proto::InputScopeSpace { space_id },
                                )),
                            }),
                            peer_id: Some(peer),
                            message_id,
                        })
                        .await?;

                    if cli.json {
                        output::print_json(&result, json_format)?;
                    } else {
                        println!("Created Linear issue: {}", output::terminal_text(&result.url));
                    }
                }
                TasksCommand::CreateNotion(args) => {
                    let chat_id = validate_positive_id_arg("--chat-id", args.chat_id)?;
                    let message_id = validate_message_id_arg("--message-id", args.message_id)?;
                    let space_id = validate_positive_id_arg("--space-id", args.space_id)?;
                    let mut realtime =
                        connect_authenticated_realtime(&config, &auth_store).await?;
                    let result = realtime
                        .call(proto::CreateExternalTaskInput {
                            provider: proto::ConnectorProvider::Notion as i32,
                            scope: Some(proto::InputScope {
                                r#type: Some(proto::input_scope::Type::Space(
                                    proto::InputScopeSpace { space_id },
                                )),
                            }),
                            peer_id: Some(input_peer_from_args(Some(chat_id), None)?),
                            message_id,
                        })
                        .await?;

                    if cli.json {
                        output::print_json(&result, json_format)?;
                    } else {
                        println!("Created Notion task: {}", output::terminal_text(&result.url));
                    }
                }
            },
        }

        Ok::<(), Box<dyn std::error::Error>>(())
    })
    .await;

    // Auto-update check is informational. Only wait for it when:
    // - stdout is a TTY (interactive use)
    // - the command already took "long enough" (avoid a latency tax on fast commands)
    if update_handle.is_some()
        && !cli.json
        && io::stdout().is_terminal()
        && started_at.elapsed() >= Duration::from_millis(900)
    {
        update::finish_update_check(update_handle).await;
    }
    result
}

/// One `messages wait` connection: RPCs plus the server's pushed updates,
/// subscribed before the first read so a reply cannot slip between the two.
struct WaitSession {
    session: inline_sdk::RealtimeSession,
    events: inline_sdk::RealtimeEventReceiver,
    authority_owner: Option<AuthStore>,
}

impl WaitSession {
    fn new(realtime: AuthenticatedRealtime) -> Self {
        let (session, authority_owner) = realtime.into_session();
        let events = session.subscribe();
        Self {
            session,
            events,
            authority_owner,
        }
    }

    async fn connect(
        config: &Config,
        auth_store: &AuthStore,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        Ok(Self::new(
            connect_authenticated_realtime(config, auth_store).await?,
        ))
    }
}

impl RealtimeRpc for WaitSession {
    async fn rpc<R: RpcRequest>(
        &mut self,
        request: R,
    ) -> Result<R::Response, Box<dyn std::error::Error>> {
        match self.session.call(request).await {
            Ok(response) => Ok(response),
            Err(error) => {
                clear_owned_authority_if_invalidated(
                    self.authority_owner.as_ref(),
                    matches!(&error, inline_sdk::RealtimeError::AuthenticationInvalidated),
                )?;
                Err(error.into())
            }
        }
    }
}

/// Reads newer history over one session, woken by pushed updates about the
/// chat, reconnecting after transport failures.
struct RealtimeHistorySource<'a> {
    config: &'a Config,
    auth_store: &'a AuthStore,
    session: Option<WaitSession>,
    peer: proto::InputPeer,
    target: message_wait::WaitTarget,
}

impl RealtimeHistorySource<'_> {
    async fn session(&mut self) -> Result<&mut WaitSession, Box<dyn std::error::Error>> {
        if self.session.is_none() {
            self.session = Some(WaitSession::connect(self.config, self.auth_store).await?);
        }
        Ok(self.session.as_mut().expect("session was just connected"))
    }
}

/// Messages newer than `after_id`. Zero means the chat was empty, so there is no
/// message to read after and its latest ones are all new.
fn history_after(peer: proto::InputPeer, after_id: i64, limit: i32) -> proto::GetChatHistoryInput {
    let after_id = (after_id > 0).then_some(after_id);
    let mode = match after_id {
        Some(_) => proto::GetChatHistoryMode::HistoryModeNewer,
        None => proto::GetChatHistoryMode::HistoryModeLatest,
    };
    proto::GetChatHistoryInput {
        peer_id: Some(peer),
        mode: Some(mode as i32),
        after_id,
        limit: Some(limit),
        ..Default::default()
    }
}

impl message_wait::HistorySource for RealtimeHistorySource<'_> {
    async fn fetch_newer(
        &mut self,
        after_id: i64,
        limit: i32,
    ) -> Result<Vec<proto::Message>, Box<dyn std::error::Error>> {
        let input = history_after(self.peer.clone(), after_id, limit);
        match self.session().await?.rpc(input).await {
            Ok(payload) => {
                // A DM wait learns its chat ID from the first message it sees.
                if self.target.chat_id.is_none() {
                    self.target.chat_id = payload
                        .messages
                        .iter()
                        .map(|message| message.chat_id)
                        .find(|chat_id| *chat_id != 0);
                }
                Ok(payload.messages)
            }
            Err(error) => {
                if native_download::retryable_transport_failure(error.as_ref()) {
                    self.session = None;
                }
                Err(error)
            }
        }
    }

    fn is_transient(&self, error: &(dyn std::error::Error + 'static)) -> bool {
        native_download::retryable_transport_failure(error)
            || native_download::server_range_retryable(error)
    }

    fn receives_pushes(&self) -> bool {
        self.session
            .as_ref()
            .is_some_and(|session| !session.session.is_closed())
    }

    async fn wait_for_activity(&mut self, until: tokio::time::Instant) -> bool {
        let Some(session) = self.session.as_mut() else {
            tokio::time::sleep_until(until).await;
            return false;
        };
        loop {
            let event = tokio::select! {
                event = session.events.recv() => event,
                () = tokio::time::sleep_until(until) => return false,
            };
            match event {
                Ok(inline_sdk::RealtimeEvent::Updates(updates)) => {
                    if updates.iter().any(|update| self.target.woken_by(update)) {
                        return true;
                    }
                }
                Ok(inline_sdk::RealtimeEvent::AuthenticationInvalidated) => {
                    let _ = clear_owned_authority_if_invalidated(
                        session.authority_owner.as_ref(),
                        true,
                    );
                    // The next read reports the failure.
                    return false;
                }
                Ok(_) => {}
                // Missed events may include this chat's: read now.
                Err(inline_sdk::RealtimeError::EventLagged { .. }) => return true,
                // The socket is gone; the next read reconnects.
                Err(_) => {
                    self.session = None;
                    return false;
                }
            }
        }
    }
}

fn wait_duration_arg(flag: &str, raw: &str) -> Result<Duration, CliError> {
    message_wait::parse_wait_duration(flag, raw).map_err(CliError::invalid_args)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionsOpenOutput {
    agent: &'static str,
    session_id: String,
    /// The thread that has the session, when the bridge named one.
    chat_id: Option<i64>,
    /// The bridge's answer, as it wrote it.
    answer: String,
}

/// Sends the session's resume line to the agent's bot as the owner and waits
/// for the bridge's answer to it.
async fn handle_sessions_open(
    args: SessionsOpenArgs,
    config: &Config,
    auth_store: &AuthStore,
    json: bool,
    json_format: output::JsonFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    let (agent, session_id) =
        session_open::target(args.session.as_deref(), args.current, args.agent, |name| {
            std::env::var(name).ok()
        })
        .map_err(CliError::invalid_args)?;
    let timeout = wait_duration_arg("--timeout", &args.timeout)?;
    if timeout.is_zero() || timeout > Duration::from_secs(15 * 60) {
        return Err(CliError::invalid_args("--timeout must be between 1s and 15m").into());
    }
    let Some(bot_user_id) = bridge::provider_bot_user_id(config, agent.provider_id())
        .map_err(|error| -> Box<dyn std::error::Error> { error })?
    else {
        return Err(CliError {
            code: "bridge_not_set_up",
            message: format!(
                "{} isn't set up as an Inline bot on this machine.",
                agent.product()
            ),
            hint: Some(format!("Run `inline setup {}` first.", agent.provider_id())),
            examples: Vec::new(),
        }
        .into());
    };
    let started = tokio::time::Instant::now();
    let peer = proto::InputPeer {
        r#type: Some(proto::input_peer::Type::User(proto::InputPeerUser {
            user_id: bot_user_id,
        })),
    };
    let mut session = WaitSession::connect(config, auth_store).await?;
    let after_id = session
        .rpc(proto::GetChatHistoryInput {
            peer_id: Some(peer.clone()),
            mode: Some(proto::GetChatHistoryMode::HistoryModeLatest as i32),
            limit: Some(1),
            ..Default::default()
        })
        .await?
        .messages
        .iter()
        .map(|message| message.id)
        .max()
        .unwrap_or(0);
    // Sent plain, as the owner: the bridge opens a pasted resume line only
    // from its owner.
    let random_id = ((rand::random::<u64>() >> 1) as i64).max(1);
    let sent = session
        .rpc(proto::SendMessageInput {
            peer_id: Some(peer.clone()),
            message: Some(agent.resume_line(&session_id)),
            random_id: Some(random_id),
            temporary_send_date: Some(current_epoch_seconds() as i64),
            parse_markdown: Some(false),
            ..Default::default()
        })
        .await?;
    let sent_id = sent.updates.iter().find_map(|update| match &update.update {
        Some(proto::update::Update::NewMessage(new)) => new
            .message
            .as_ref()
            .filter(|message| message.out)
            .map(|message| message.id),
        Some(proto::update::Update::UpdateMessageId(update)) if update.random_id == random_id => {
            Some(update.message_id)
        }
        _ => None,
    });

    let mut plan = message_wait::WaitPlan {
        after_id,
        filter: message_wait::SenderFilter::Sender(bot_user_id),
        started,
        timeout,
        settle: Duration::ZERO,
        poll_interval: Duration::from_secs(2),
    };
    let mut source = RealtimeHistorySource {
        config,
        auth_store,
        session: Some(session),
        peer: peer.clone(),
        target: message_wait::WaitTarget {
            chat_id: None,
            peer_user_id: Some(bot_user_id),
        },
    };
    let answer = loop {
        let result = message_wait::wait_for_messages(&mut source, &plan).await?;
        let found = result.messages.into_iter().find(|message| match sent_id {
            Some(sent_id) => message.reply_to_msg_id == Some(sent_id),
            None => true,
        });
        if let Some(found) = found {
            break Some(found.message.unwrap_or_default());
        }
        if result.timed_out {
            break None;
        }
        plan.after_id = result.cursor;
    };
    let Some(answer) = answer else {
        return Err(CliError {
            code: "bridge_no_answer",
            message: format!(
                "The {} bridge on this machine didn't answer within {}.",
                agent.product(),
                args.timeout
            ),
            hint: Some("Check it with `inline bridge status`.".to_owned()),
            examples: Vec::new(),
        }
        .into());
    };
    let Some(chat_id) = session_open::answered_chat_id(&answer) else {
        // The bridge answered with why it could not open the session.
        return Err(CliError {
            code: "session_not_opened",
            message: answer,
            hint: None,
            examples: Vec::new(),
        }
        .into());
    };
    let chat_id = Some(chat_id);
    if json {
        output::print_json(
            &SessionsOpenOutput {
                agent: agent.provider_id(),
                session_id,
                chat_id,
                answer,
            },
            json_format,
        )?;
    } else {
        println!("{answer}");
    }
    Ok(())
}

async fn handle_messages_wait(
    args: MessagesWaitArgs,
    config: &Config,
    auth_store: &AuthStore,
    local_db: &LocalDb,
    json: bool,
    json_format: output::JsonFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    validate_optional_positive_id_arg("--sender-id", args.sender_id)?;
    let after = validate_optional_message_id_arg("--after", args.after)?;
    let thread_parent = validate_optional_message_id_arg("--thread", args.thread)?;
    let timeout = wait_duration_arg("--timeout", &args.timeout)?;
    if timeout.is_zero() || timeout > message_wait::MAX_WAIT_TIMEOUT {
        return Err(CliError::invalid_args("--timeout must be between 1s and 24h").into());
    }
    let settle = wait_duration_arg("--settle", &args.settle)?;
    let poll_interval = wait_duration_arg("--poll-interval", &args.poll_interval)?;
    if poll_interval < Duration::from_secs(1) {
        return Err(CliError::invalid_args("--poll-interval must be at least 1s").into());
    }
    let filter = match (args.sender_id, args.include_own) {
        (Some(sender_id), _) => message_wait::SenderFilter::Sender(sender_id),
        (None, true) => message_wait::SenderFilter::Anyone,
        (None, false) => message_wait::SenderFilter::Others,
    };

    let parent_peer = input_peer_from_args(args.chat_id, args.user_id)?;
    // --timeout bounds the whole command: connecting and resolving the chat count too.
    let started = tokio::time::Instant::now();
    let deadline = started + timeout;
    let setup = async {
        let mut realtime = connect_authenticated_realtime(config, auth_store).await?;
        let peer = match thread_parent {
            Some(parent_id) => chat_input_peer(
                resolve_existing_reply_thread(&mut realtime, &parent_peer, parent_id).await?,
            ),
            None => parent_peer,
        };
        let target = message_wait::WaitTarget {
            chat_id: match &peer.r#type {
                Some(proto::input_peer::Type::Chat(chat)) => Some(chat.chat_id),
                _ => None,
            },
            peer_user_id: match &peer.r#type {
                Some(proto::input_peer::Type::User(user)) => Some(user.user_id),
                _ => None,
            },
        };
        // Subscribe before the first read, so a reply landing in between still
        // wakes the wait.
        let mut session = WaitSession::new(realtime);
        let after_id = match after {
            Some(after_id) => after_id,
            None => session
                .rpc(proto::GetChatHistoryInput {
                    peer_id: Some(peer.clone()),
                    mode: Some(proto::GetChatHistoryMode::HistoryModeLatest as i32),
                    limit: Some(1),
                    ..Default::default()
                })
                .await?
                .messages
                .iter()
                .map(|message| message.id)
                .max()
                .unwrap_or(0),
        };
        Ok::<_, Box<dyn std::error::Error>>((session, peer, target, after_id))
    };
    let (session, peer, target, after_id) =
        tokio::time::timeout_at(deadline, setup).await.map_err(
            |_| -> Box<dyn std::error::Error> { Box::new(message_wait::WaitReadTimedOut) },
        )??;

    let plan = message_wait::WaitPlan {
        after_id,
        filter,
        started,
        timeout,
        settle,
        poll_interval,
    };
    let mut source = RealtimeHistorySource {
        config,
        auth_store,
        session: Some(session),
        peer: peer.clone(),
        target,
    };
    let result = message_wait::wait_for_messages(&mut source, &plan).await?;
    let timed_out = result.timed_out;

    if json {
        output::print_json(&result, json_format)?;
    } else if timed_out {
        println!(
            "{}",
            output::style_dim(&format!(
                "No new messages within {}. Wait again with --after {}.",
                args.timeout, result.cursor
            ))
        );
    } else {
        let session = source.session().await?;
        let (users_by_id, chats_by_id) = fetch_message_names(
            session,
            config,
            &peer,
            result.messages.iter().map(|message| message.from_id),
        )
        .await;
        let current_user_id = local_db.load()?.current_user.map(|user| user.id);
        let output = build_message_list_from_messages(
            &result.messages,
            &users_by_id,
            current_user_id,
            peer_summary_from_input(&peer),
            peer_name_from_input(&peer, &users_by_id, &chats_by_id),
            None,
        );
        output::print_messages(&output, false, json_format)?;
        println!(
            "{}",
            output::style_dim(&format!("Wait again with --after {}.", result.cursor))
        );
    }

    if timed_out {
        return Err(ReportedExit(message_wait::WAIT_TIMEOUT_EXIT_CODE).into());
    }
    Ok(())
}

/// How many matches the server returns at most in one chat: 50 unless asked for
/// more, and never over 1,000.
fn search_page_size(limit: Option<i32>) -> usize {
    limit.map_or(50, |limit| limit.min(1_000) as usize)
}

async fn handle_messages_search(
    args: MessagesSearchArgs,
    config: &Config,
    auth_store: &AuthStore,
    local_db: &LocalDb,
    json: bool,
    json_format: output::JsonFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    if args.chat_id.is_none() && args.user_id.is_none() {
        return Box::pin(global_search::run(
            args,
            config,
            auth_store,
            json,
            json_format,
        ))
        .await;
    }
    let input = args.input()?;
    validate_optional_positive_id_arg("--sender-id", args.sender_id)?;
    validate_table_only_list_flags(json, args.ids, false)?;
    let (since_ts, until_ts) =
        parse_time_filters(args.since.as_deref(), args.until.as_deref(), Utc::now())?;
    let translation_language = args
        .translate
        .as_deref()
        .map(normalize_translation_language)
        .transpose()?;
    let peer = input.peer_id.clone().ok_or_else(CliError::missing_peer)?;
    let peer_summary = peer_summary_from_input(&peer);
    let limit = input.limit;
    let mut realtime = connect_authenticated_realtime(config, auth_store).await?;

    let mut payload = realtime.call(input).await?;
    let mut page = MessagePage::new(
        &payload.messages,
        since_ts.is_some() || until_ts.is_some() || args.sender_id.is_some(),
    )
    .ends_when_shorter_than(search_page_size(limit));
    filter_messages_by_time(&mut payload.messages, since_ts, until_ts);
    if let Some(sender_id) = args.sender_id {
        payload
            .messages
            .retain(|message| message.from_id == sender_id);
    }
    page.returned_count = payload.messages.len();
    if args.ids {
        for message in &payload.messages {
            println!("{}", message.id);
        }
    } else if json {
        if let Some(language) = translation_language.as_deref() {
            let message_ids = collect_message_ids(&payload.messages);
            let translations_by_id =
                fetch_message_translations(&mut realtime, &peer, &message_ids, language).await?;
            let output = TranslatedSearchMessagesOutput {
                payload,
                page,
                translations: translations_in_message_order(&message_ids, &translations_by_id),
            };
            output::print_json(&output, json_format)?;
        } else {
            output::print_json(&MessagePageOutput { payload, page }, json_format)?;
        }
    } else {
        let translations_by_id = if let Some(language) = translation_language.as_deref() {
            let message_ids = collect_message_ids(&payload.messages);
            fetch_message_translations(&mut realtime, &peer, &message_ids, language).await?
        } else {
            HashMap::new()
        };
        let (users_by_id, chats_by_id) = fetch_message_names(
            &mut realtime,
            config,
            &peer,
            payload.messages.iter().map(|message| message.from_id),
        )
        .await;
        let current_user_id = local_db.load()?.current_user.map(|user| user.id);
        let output = build_message_list_from_messages(
            &payload.messages,
            &users_by_id,
            current_user_id,
            peer_summary,
            peer_name_from_input(&peer, &users_by_id, &chats_by_id),
            Some(&translations_by_id),
        );
        output::print_messages(&output, false, json_format)?;
    }
    Ok(())
}

fn resolve_message_source(
    text: Option<String>,
    stdin: bool,
    text_file: Option<&Path>,
) -> Result<Option<String>, Box<dyn std::error::Error>> {
    if let Some(path) = text_file {
        return text_input::read_text_file(path).map(Some);
    }
    resolve_message_caption(text, stdin)
}

fn confirm_action(prompt: &str, assume_yes: bool) -> Result<bool, Box<dyn std::error::Error>> {
    if assume_yes {
        return Ok(true);
    }
    if !is_interactive_terminal() {
        return Err(CliError::confirmation_required().into());
    }
    let confirmed = Confirm::new()
        .with_prompt(prompt)
        .default(false)
        .interact()?;
    Ok(confirmed)
}

fn require_stdin_pipe(stdin_is_terminal: bool) -> Result<(), Box<dyn std::error::Error>> {
    if stdin_is_terminal {
        Err(CliError::stdin_not_piped().into())
    } else {
        Ok(())
    }
}

fn resolve_message_caption(
    text: Option<String>,
    stdin: bool,
) -> Result<Option<String>, Box<dyn std::error::Error>> {
    if stdin {
        require_stdin_pipe(std::io::stdin().is_terminal())?;
        return text_input::read_stdin().map(Some);
    }

    if let Some(text) = text {
        if text.trim().is_empty() {
            return Err(CliError::invalid_args("message text is empty").into());
        }
        return Ok(Some(text));
    }

    Ok(None)
}

#[allow(clippy::too_many_arguments)]
async fn send_message(
    realtime: &mut AuthenticatedRealtime,
    peer: &proto::InputPeer,
    text: Option<String>,
    media: Option<proto::InputMedia>,
    parse_markdown: bool,
    reply_to_msg_id: Option<i64>,
    entities: Option<proto::MessageEntities>,
    via: Option<proto::InputMessageVia>,
    grouped_id: Option<i64>,
) -> Result<proto::SendMessageResult, Box<dyn std::error::Error>> {
    let mut rng = OsRng;
    let random_id: i64 = rng.next_u64() as i64;
    let send_date = current_epoch_seconds() as i64;

    let input = proto::SendMessageInput {
        peer_id: Some(peer.clone()),
        message: text,
        reply_to_msg_id,
        random_id: Some(random_id),
        media,
        temporary_send_date: Some(send_date),
        is_sticker: None,
        has_link: None,
        entities,
        parse_markdown: Some(parse_markdown),
        send_mode: None,
        actions: None,
        initial_agent_context: None,
        source_chat_id: None,
        via,
        grouped_id,
        ..Default::default()
    };

    let error = match realtime.call(input.clone()).await {
        Err(error) if errors::is_invalid_peer(error.as_ref()) => error,
        result => return result,
    };
    // Inline makes a direct chat when it is opened, not when it is written to:
    // the first message to a person opens it and is sent again.
    if !matches!(peer.r#type, Some(proto::input_peer::Type::User(_))) {
        return Err(error);
    }
    let open = proto::GetChatInput {
        peer_id: Some(peer.clone()),
        include_recent_messages: false,
    };
    realtime.call(open).await?;
    realtime.call(input).await
}

fn parse_markdown_for_entities(entities: &Option<proto::MessageEntities>) -> bool {
    entities.is_none()
}

fn edit_message_input(
    peer: proto::InputPeer,
    message_id: i64,
    text: String,
    parse_markdown: bool,
) -> proto::EditMessageInput {
    proto::EditMessageInput {
        message_id,
        peer_id: Some(peer),
        text,
        entities: None,
        parse_markdown: Some(parse_markdown),
        actions: None,
        ..Default::default()
    }
}

/// The most items one album holds, as in the apps.
const ALBUM_MAX: usize = 10;

/// Album ids for attachments sent together, as the apps give them: each run of
/// photos, videos and files, at most ten, shares one id when it has two or more.
fn album_ids(media: &[proto::InputMedia], mut new_id: impl FnMut() -> i64) -> Vec<Option<i64>> {
    use proto::input_media::Media;
    let fits = |media: &proto::InputMedia| {
        matches!(
            media.media,
            Some(Media::Photo(_) | Media::Video(_) | Media::Document(_))
        )
    };
    let mut ids = Vec::with_capacity(media.len());
    for run in media.chunk_by(|left, right| fits(left) == fits(right)) {
        for album in run.chunks(ALBUM_MAX) {
            let id = (album.len() > 1 && fits(&album[0])).then(&mut new_id);
            ids.extend(std::iter::repeat_n(id, album.len()));
        }
    }
    ids
}

/// Sends the attachments as the apps do: together as an album, with the text
/// and the reply on the first one. Every file is uploaded before anything is
/// sent, so a file that can't be uploaded sends nothing.
#[allow(clippy::too_many_arguments)]
async fn send_messages_with_attachments(
    realtime: &mut AuthenticatedRealtime,
    peer: &proto::InputPeer,
    caption: Option<String>,
    parse_markdown: bool,
    reply_to_msg_id: Option<i64>,
    mention_entities: Option<proto::MessageEntities>,
    via: Option<proto::InputMessageVia>,
    attachments: Vec<PreparedAttachment>,
    json: bool,
) -> Result<proto::SendMessageResult, Box<dyn std::error::Error>> {
    let total = attachments.len();
    let mut media = Vec::with_capacity(total);
    for (idx, attachment) in attachments.iter().enumerate() {
        let progress = format!(
            "Uploading ({}/{}) {}...",
            idx + 1,
            total,
            attachment.display_name
        );
        if !json {
            println!("{}", output::terminal_text(&progress));
        }

        let input = attachment.to_native_upload_input();
        let upload = realtime.upload(input).await?;
        media.push(input_media_from_native_upload(&upload)?);
    }

    let ids = album_ids(&media, || (OsRng.next_u64() >> 1).max(1) as i64);
    let mut updates = Vec::new();
    for (idx, ((attachment, media), grouped_id)) in
        attachments.iter().zip(media).zip(ids).enumerate()
    {
        let first = idx == 0;
        let send = send_message(
            realtime,
            peer,
            caption.clone().filter(|_| first),
            Some(media),
            first && caption.is_some() && parse_markdown,
            reply_to_msg_id.filter(|_| first),
            mention_entities.clone().filter(|_| first),
            via.clone(),
            grouped_id,
        )
        .await;
        let send = match send {
            Ok(send) => send,
            Err(error) if first => return Err(error),
            Err(error) => {
                let names: Vec<&str> = attachments
                    .iter()
                    .map(|file| file.display_name.as_str())
                    .collect();
                return Err(CliError::partly_sent(
                    &names[..idx],
                    names[idx],
                    &names[idx + 1..],
                    error.as_ref(),
                )
                .into());
            }
        };
        let updates_len = send.updates.len();
        updates.extend(send.updates);
        if !json {
            println!(
                "Sent {} (updates: {}).",
                output::terminal_text(&attachment.display_name),
                updates_len
            );
        }
    }

    Ok(proto::SendMessageResult {
        updates,
        ..Default::default()
    })
}

async fn handle_messages_export(
    args: MessagesExportArgs,
    config: &Config,
    auth_store: &AuthStore,
    json: bool,
    json_format: output::JsonFormat,
    default_format: MessageExportFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    let limit = validate_message_limit(args.limit)?;
    let offset_id = validate_optional_message_id_arg("--offset-id", args.offset_id)?;
    let from_msg_id = validate_optional_message_id_arg("--from-msg-id", args.from_msg_id)?;
    let history_offset_id = from_msg_id.map(offset_including).or(offset_id);
    let (since_ts, until_ts) =
        parse_time_filters(args.since.as_deref(), args.until.as_deref(), Utc::now())?;
    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
    let requested_output_path = args.output;
    let output_bundle_dir = requested_output_path
        .as_ref()
        .filter(|path| is_export_output_bundle_dir(path, args.download_media))
        .cloned();
    let format_inference_path = if output_bundle_dir.is_some() {
        None
    } else {
        requested_output_path.as_deref()
    };
    let format = if json && args.format.is_none() && requested_output_path.is_none() {
        MessageExportFormat::Json
    } else {
        infer_export_format(args.format, format_inference_path, default_format)
    };
    let output_path =
        resolve_export_output_path(requested_output_path, output_bundle_dir.as_deref(), format);
    if let Some(output_path) = output_path.as_ref() {
        validate_output_file_path_arg("--output", output_path)?;
    }
    let media_download = resolve_export_media_download(
        args.download_media,
        args.media_dir,
        args.parallel,
        output_path.as_deref(),
        output_bundle_dir.as_deref(),
    )?;
    if let Some((media_dir, _)) = media_download.as_ref() {
        validate_output_dir_path_arg("--media-dir", media_dir)?;
    }
    let mut realtime = connect_authenticated_realtime(config, auth_store).await?;

    let mut messages = if args.message_ids.is_empty() {
        page_history_between(
            history_offset_id,
            limit,
            since_ts,
            until_ts,
            async |offset_id, limit| {
                Ok(fetch_history_page(&mut realtime, &peer, offset_id, limit)
                    .await?
                    .messages)
            },
        )
        .await?
    } else {
        let message_ids = parse_message_id_selectors("--message-id", &args.message_ids)?;
        let (messages, missing_message_ids) =
            fetch_messages_by_ids(&mut realtime, &peer, &message_ids).await?;
        if !missing_message_ids.is_empty() {
            eprintln!(
                "Warning: {} message id(s) were not found: {}",
                missing_message_ids.len(),
                missing_message_ids
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(",")
            );
        }
        messages
    };
    filter_messages_by_time(&mut messages, since_ts, until_ts);

    let (mut users_by_id, chats_by_id, spaces_by_id) = fetch_export_indexes(&mut realtime).await?;
    let mut warnings = Vec::new();
    let (related_messages_by_id, forward_messages_by_key) =
        fetch_export_related_messages(&peer, &messages, &mut warnings, async |peer, ids| {
            fetch_messages_by_ids(&mut realtime, peer, ids).await
        })
        .await;
    fetch_missing_senders(
        &mut realtime,
        &mut users_by_id,
        related_messages_by_id
            .values()
            .chain(forward_messages_by_key.values()),
    )
    .await;

    let export_peer = export_peer_from_input_peer(&peer, &users_by_id, &chats_by_id);
    let message_count = messages.len();
    let media_download_summary = if let Some((media_dir, parallel)) = media_download.as_ref() {
        download_messages_media(&messages, media_dir, *parallel).await?
    } else {
        MediaDownloadSummary::default()
    };
    for error in &media_download_summary.errors {
        warnings.push(format!(
            "Could not download media for message {}: {}",
            error.message_id, error.error
        ));
    }
    let media_paths_by_message_id = media_download_summary
        .files
        .iter()
        .map(|file| (file.message_id, file.path.clone()))
        .collect::<HashMap<_, _>>();
    let mut bundle = build_message_export_bundle(MessageExportBuildInput {
        peer: export_peer,
        messages,
        users_by_id: &users_by_id,
        chats_by_id: &chats_by_id,
        spaces_by_id: &spaces_by_id,
        related_messages_by_id: &related_messages_by_id,
        forward_messages_by_key: &forward_messages_by_key,
        translations: Vec::new(),
        warnings,
    });
    apply_media_local_paths(&mut bundle, &media_paths_by_message_id);
    let payload_text = render_export(
        &bundle,
        format,
        json_format,
        output_path.as_deref().and_then(Path::parent),
    )?;
    let bytes = payload_text.len();
    let media_file_count = media_download_summary.files.len();
    if let Some(output_path) = output_path {
        if let Some(parent) = output_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&output_path, payload_text.as_bytes())?;
        if json {
            let output = ExportOutput {
                path: output_path.display().to_string(),
                format: format.as_str().to_string(),
                messages: message_count,
                bytes,
                media_files: media_download_summary.files.clone(),
                skipped_message_ids: media_download_summary.skipped_message_ids.clone(),
                media_errors: media_download_summary.errors.clone(),
            };
            output::print_json(&output, json_format)?;
        } else if let Some((media_dir, _)) = media_download.as_ref() {
            print_export_media_summary(
                message_count,
                format,
                &output_path,
                media_dir,
                &media_download_summary,
            );
        } else {
            println!(
                "Exported {} message(s) as {} to {}.",
                message_count,
                format.as_str(),
                output_path.display()
            );
        }
    } else {
        print!("{payload_text}");
        if let Some((media_dir, _)) = media_download.as_ref() {
            eprintln!(
                "Downloaded {} media file(s) to {}.{}{}",
                media_file_count,
                media_dir.display(),
                skipped_suffix(media_download_summary.skipped_message_ids.len()),
                failed_suffix(media_download_summary.errors.len())
            );
            print_download_errors(&media_download_summary.errors);
        }
    }
    if !media_download_summary.errors.is_empty() {
        return Err(ReportedExit(1).into());
    }
    Ok(())
}

fn print_download_batch_summary(output: &DownloadBatchOutput, dir: &Path) {
    println!(
        "Downloaded {} file(s) to {}.{}{}{}",
        output.files.len(),
        dir.display(),
        skipped_suffix(output.skipped_message_ids.len()),
        missing_suffix(output.missing_message_ids.len()),
        failed_suffix(output.errors.len())
    );
    if !output.missing_message_ids.is_empty() {
        eprintln!(
            "Warning: {} message id(s) were not found: {}",
            output.missing_message_ids.len(),
            output
                .missing_message_ids
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(",")
        );
    }
    print_download_errors(&output.errors);
}

fn print_export_media_summary(
    message_count: usize,
    format: MessageExportFormat,
    output_path: &Path,
    media_dir: &Path,
    media_download_summary: &MediaDownloadSummary,
) {
    println!(
        "Exported {} message(s) as {} to {}. Downloaded {} media file(s) to {}.{}{}",
        message_count,
        format.as_str(),
        output_path.display(),
        media_download_summary.files.len(),
        media_dir.display(),
        skipped_suffix(media_download_summary.skipped_message_ids.len()),
        failed_suffix(media_download_summary.errors.len())
    );
    print_download_errors(&media_download_summary.errors);
}

fn skipped_suffix(count: usize) -> String {
    if count == 0 {
        String::new()
    } else {
        format!(" Skipped {count} message(s) without media.")
    }
}

fn missing_suffix(count: usize) -> String {
    if count == 0 {
        String::new()
    } else {
        format!(" Missing {count} message(s).")
    }
}

fn failed_suffix(count: usize) -> String {
    if count == 0 {
        String::new()
    } else {
        format!(" Failed {count} media download(s).")
    }
}

fn print_download_errors(errors: &[DownloadErrorOutput]) {
    for error in errors.iter().take(5) {
        eprintln!(
            "Warning: message {} failed: {}",
            error.message_id,
            output::terminal_text(&error.error)
        );
    }
    if errors.len() > 5 {
        eprintln!(
            "Warning: {} additional media download(s) failed.",
            errors.len() - 5
        );
    }
}

/// Gives a bot that was just created the access its flags asked for.
async fn share_new_bot(
    realtime: &mut AuthenticatedRealtime,
    bot_user_id: i64,
    sharing: &bot_sharing::BotSharingArgs,
    open: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    for grant in sharing.grants(bot_user_id)? {
        realtime.call(grant).await?;
    }
    if open {
        realtime
            .call(proto::UpdateAgentSettingsInput {
                bot_user_id,
                default_output_mode: None,
                open_to_everyone: Some(true),
            })
            .await?;
    }
    Ok(())
}

async fn fetch_export_indexes(
    realtime: &mut AuthenticatedRealtime,
) -> Result<
    (
        HashMap<i64, proto::User>,
        HashMap<i64, proto::Chat>,
        HashMap<i64, proto::Space>,
    ),
    Box<dyn std::error::Error>,
> {
    let payload = realtime.call(proto::GetChatsInput::default()).await?;
    let users = payload
        .users
        .into_iter()
        .map(|user| (user.id, user))
        .collect();
    let chats = payload
        .chats
        .into_iter()
        .map(|chat| (chat.id, chat))
        .collect();
    let spaces = payload
        .spaces
        .into_iter()
        .map(|space| (space.id, space))
        .collect();
    Ok((users, chats, spaces))
}

/// Adds people who wrote in the export but have no chat with the reader. A
/// failed lookup leaves them as "user N".
async fn fetch_missing_senders(
    realtime: &mut impl RealtimeRpc,
    users_by_id: &mut HashMap<i64, proto::User>,
    messages: impl IntoIterator<Item = &proto::Message>,
) {
    let missing: BTreeSet<i64> = messages
        .into_iter()
        .map(|message| message.from_id)
        .filter(|id| *id > 0 && !users_by_id.contains_key(id))
        .collect();
    for chunk in missing.into_iter().collect::<Vec<_>>().chunks(50) {
        let Ok(result) = realtime
            .rpc(proto::GetUsersInput {
                user_ids: chunk.to_vec(),
            })
            .await
        else {
            return;
        };
        users_by_id.extend(result.users.into_iter().map(|user| (user.id, user)));
    }
}

type RelatedMessages = (
    HashMap<i64, proto::Message>,
    HashMap<String, proto::Message>,
);
type MessageLookup = Result<(Vec<proto::Message>, Vec<i64>), Box<dyn std::error::Error>>;

/// Reply targets in the exported chat and the sources forwarded messages copy.
/// Best effort: a lookup the viewer can't make becomes a warning, so one
/// unreadable source never fails the whole export.
async fn fetch_export_related_messages(
    peer: &proto::InputPeer,
    messages: &[proto::Message],
    warnings: &mut Vec<String>,
    mut fetch: impl AsyncFnMut(&proto::InputPeer, &[i64]) -> MessageLookup,
) -> RelatedMessages {
    let mut related_messages_by_id = messages
        .iter()
        .cloned()
        .map(|message| (message.id, message))
        .collect::<HashMap<_, _>>();
    let missing_reply_ids = collect_missing_reply_ids(messages, &related_messages_by_id);
    if !missing_reply_ids.is_empty() {
        match fetch(peer, &missing_reply_ids).await {
            Ok((reply_messages, missing_message_ids)) => {
                for message in reply_messages {
                    related_messages_by_id.insert(message.id, message);
                }
                if !missing_message_ids.is_empty() {
                    warnings.push(format!(
                        "Could not resolve {} reply target(s): {}",
                        missing_message_ids.len(),
                        join_message_ids(&missing_message_ids)
                    ));
                }
            }
            Err(error) => warnings.push(format!(
                "Could not resolve {} reply target(s): {error}",
                missing_reply_ids.len()
            )),
        }
    }

    let mut forward_messages_by_key = HashMap::new();
    for (chat_id, message_ids) in collect_forward_source_chats(messages) {
        let (forward_messages, missing_message_ids) =
            match fetch(&chat_input_peer(chat_id), &message_ids).await {
                Ok(result) => result,
                Err(error) => {
                    warnings.push(format!(
                        "Could not read forwarded source chat {chat_id}: {error}"
                    ));
                    continue;
                }
            };
        let source_peer = proto::Peer {
            r#type: Some(proto::peer::Type::Chat(proto::PeerChat { chat_id })),
        };
        for message in forward_messages {
            if let Some(key) = forward_source_key(&source_peer, message.id) {
                forward_messages_by_key.insert(key, message);
            }
        }
        if !missing_message_ids.is_empty() {
            warnings.push(format!(
                "Could not resolve {} forwarded source message(s): {}",
                missing_message_ids.len(),
                join_message_ids(&missing_message_ids)
            ));
        }
    }
    (related_messages_by_id, forward_messages_by_key)
}

fn join_message_ids(ids: &[i64]) -> String {
    ids.iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

fn collect_missing_reply_ids(
    messages: &[proto::Message],
    related_messages_by_id: &HashMap<i64, proto::Message>,
) -> Vec<i64> {
    let mut ids = Vec::new();
    for message in messages {
        let Some(reply_to_msg_id) = message.reply_to_msg_id else {
            continue;
        };
        if related_messages_by_id.contains_key(&reply_to_msg_id) || ids.contains(&reply_to_msg_id) {
            continue;
        }
        ids.push(reply_to_msg_id);
    }
    ids
}

/// Source chats of forwarded messages, with the source message ids to look up.
/// A forward header's user peer names the DM as the forwarder saw it, so
/// reading it as anyone else would open a different DM (or create one).
fn collect_forward_source_chats(messages: &[proto::Message]) -> Vec<(i64, Vec<i64>)> {
    let mut indexes = HashMap::<i64, usize>::new();
    let mut groups = Vec::<(i64, Vec<i64>)>::new();
    for message in messages {
        let Some(forward) = message.fwd_from.as_ref() else {
            continue;
        };
        let Some(proto::peer::Type::Chat(chat)) = forward
            .from_peer_id
            .as_ref()
            .and_then(|peer| peer.r#type.as_ref())
        else {
            continue;
        };
        if forward.from_message_id <= 0 {
            continue;
        }
        let index = *indexes.entry(chat.chat_id).or_insert_with(|| {
            groups.push((chat.chat_id, Vec::new()));
            groups.len() - 1
        });
        let message_ids = &mut groups[index].1;
        if !message_ids.contains(&forward.from_message_id) {
            message_ids.push(forward.from_message_id);
        }
    }
    groups
}

fn export_peer_from_input_peer(
    peer: &proto::InputPeer,
    users_by_id: &HashMap<i64, proto::User>,
    chats_by_id: &HashMap<i64, proto::Chat>,
) -> ExportPeer {
    match &peer.r#type {
        Some(proto::input_peer::Type::Chat(chat)) => ExportPeer {
            peer_type: "chat".to_string(),
            id: chat.chat_id,
            name: chats_by_id
                .get(&chat.chat_id)
                .map(|chat| chat_display_name(chat, users_by_id)),
        },
        Some(proto::input_peer::Type::User(user)) => ExportPeer {
            peer_type: "user".to_string(),
            id: user.user_id,
            name: users_by_id.get(&user.user_id).map(user_display_name),
        },
        Some(proto::input_peer::Type::Self_(_)) => ExportPeer {
            peer_type: "self".to_string(),
            id: 0,
            name: Some("You".to_string()),
        },
        None => ExportPeer {
            peer_type: "unknown".to_string(),
            id: 0,
            name: None,
        },
    }
}

/// The owner's saved sign-in, or the normal interactive login when there is
/// none. Non-interactive runs get login's own guidance instead of a prompt.
async fn owner_credential_or_login(
    config: &Config,
    auth_store: &AuthStore,
    api: &ApiClient,
    local_db: &LocalDb,
    json: bool,
    json_format: output::JsonFormat,
) -> Result<inline_client::AuthCredential, Box<dyn std::error::Error>> {
    if let Some(credential) =
        owner_session::resolve_owner_credential(auth_store).map_err(crate::errors::widen)?
    {
        return Ok(credential);
    }
    // Boxed: two setup paths await this, and an inline login future in each
    // would overflow main's stack in unoptimized builds.
    Box::pin(handle_login(
        AuthLoginArgs {
            browser: false,
            no_open: false,
            email: None,
            phone: None,
            send_code: false,
            code: None,
            code_stdin: false,
            challenge_token: None,
            mac_app_bootstrap: false,
            expected_user_id: None,
        },
        api,
        auth_store,
        &config.realtime_url,
        local_db,
        json,
        json_format,
    ))
    .await?;
    Ok(owner_session::resolve_owner_credential(auth_store)
        .map_err(crate::errors::widen)?
        .ok_or_else(CliError::not_authenticated)?)
}

async fn run_agents_setup_command(
    config: &Config,
    auth_store: &AuthStore,
    api: &ApiClient,
    local_db: &LocalDb,
    args: agents::AgentsSetupArgs,
    json: bool,
    json_format: output::JsonFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut args = args;
    // Plugins install from the release channel this CLI updates from.
    args.channel = update::select_channel(local_db, None).ok();
    let resolved = match agents::resolve_setup(args.clone(), json) {
        Ok(resolved) => resolved,
        Err(error) => {
            return agents::report_setup_preflight_failure(error, &args, json, json_format);
        }
    };
    if resolved.args.dry_run {
        return agents::setup(config, None, resolved, json, json_format).await;
    }
    let owner_auth: Result<_, Box<dyn std::error::Error>> = async {
        match owner_session::resolve_owner_credential(auth_store).map_err(crate::errors::widen)? {
            Some(credential) => Ok(credential),
            None if resolved.non_interactive => Err(CliError::not_authenticated().into()),
            None => {
                handle_login(
                    AuthLoginArgs {
                        browser: false,
                        no_open: false,
                        email: None,
                        phone: None,
                        send_code: false,
                        code: None,
                        code_stdin: false,
                        challenge_token: None,
                        mac_app_bootstrap: false,
                        expected_user_id: None,
                    },
                    api,
                    auth_store,
                    &config.realtime_url,
                    local_db,
                    json,
                    json_format,
                )
                .await?;
                owner_session::resolve_owner_credential(auth_store)
                    .map_err(crate::errors::widen)?
                    .ok_or_else(|| CliError::not_authenticated().into())
            }
        }
    }
    .await;
    let owner_auth = match owner_auth {
        Ok(credential) => credential,
        Err(error) => {
            return agents::report_setup_preflight_failure(
                error,
                &resolved.args,
                json,
                json_format,
            );
        }
    };
    agents::setup(config, Some(owner_auth), resolved, json, json_format).await
}

async fn perform_auth_logout(
    config: &Config,
    auth_store: &AuthStore,
    local_db: &LocalDb,
) -> Result<auth_flow::AuthLogoutOutput, Box<dyn std::error::Error>> {
    let env_token_present = auth::env_token_present();
    let inline_protocol_authorizations = if env_token_present {
        None
    } else {
        auth_store.load_inline_protocol_authorizations()?
    };
    let saved_token = if env_token_present || inline_protocol_authorizations.is_some() {
        None
    } else {
        auth_store.load_saved_token()?
    };
    auth_store.begin_logout()?;
    if !env_token_present {
        let remote_logout = async {
            if let Some((permanent, temporary)) = inline_protocol_authorizations {
                let url = format!("{}/v3", config.realtime_url.trim_end_matches('/'));
                // Expiry is server time, so judge it by the learned server clock.
                let now_seconds = inline_sdk::inline_protocol_estimated_server_unix_seconds();
                let mut connection =
                    if auth::temporary_authorization_needs_regeneration(&temporary, now_seconds) {
                        let keys = identity::resolve_inline_protocol_public_ring()
                            .map_err(crate::errors::widen)?;
                        let mut fresh =
                            identity::connect_inline_protocol_fresh(&url, keys, true).await?;
                        fresh.bind_temporary(&permanent).await?;
                        fresh
                    } else {
                        identity::reconnect_inline_protocol(&url, temporary).await?
                    };
                connection.call(proto::LogOutInput {}).await?;
            } else if let Some(token) = saved_token {
                let mut connection = connect_realtime(&config.realtime_url, &token).await?;
                connection.call(proto::LogOutInput {}).await?;
            }
            Ok::<(), Box<dyn std::error::Error>>(())
        };
        let _ = tokio::time::timeout(Duration::from_secs(3), remote_logout).await;
    }
    local_db.clear_current_user()?;
    auth_store.complete_logout()?;
    Ok(build_auth_logout_output(env_token_present))
}

fn require_token(auth_store: &AuthStore) -> Result<String, Box<dyn std::error::Error>> {
    match auth_store.load_token()? {
        Some(token) => Ok(token),
        None => Err(CliError::not_authenticated().into()),
    }
}

/// A completed login also heals an installed agent bridge that lost its owner
/// sign-in or recorded failures. Never fails the login itself.
async fn heal_bridge_after_login(config: &Config, auth_store: &AuthStore, json: bool) {
    let Ok(owner_auth) = require_owner_credential(auth_store) else {
        return;
    };
    match bridge::heal_after_login(config, owner_auth).await {
        Ok(Some(note)) if !json => eprintln!("{note}"),
        Err(error) if !json => eprintln!(
            "Signed in, but the agent bridge could not be refreshed: {}. Run `inline bridge doctor`.",
            diagnostics::safe_text(&error.to_string())
        ),
        _ => {}
    }
}

fn require_owner_credential(
    auth_store: &AuthStore,
) -> Result<inline_client::AuthCredential, Box<dyn std::error::Error>> {
    owner_session::resolve_owner_credential(auth_store)
        .map_err(crate::errors::widen)?
        .ok_or_else(|| CliError::not_authenticated().into())
}

async fn connect_authenticated_realtime(
    config: &Config,
    auth_store: &AuthStore,
) -> Result<AuthenticatedRealtime, Box<dyn std::error::Error>> {
    Ok(connect_and_identify(config, auth_store).await?.0)
}

/// Connects, and returns the signed-in user when checking the saved session
/// already fetched it.
async fn connect_and_identify(
    config: &Config,
    auth_store: &AuthStore,
) -> Result<(AuthenticatedRealtime, Option<proto::User>), Box<dyn std::error::Error>> {
    if auth::env_token_present() {
        let token = require_token(auth_store)?;
        let realtime = AuthenticatedRealtime::V2 {
            connection: connect_realtime(&config.realtime_url, &token).await?,
            authority_owner: None,
            url: config.realtime_url.clone(),
            token,
        };
        return Ok((realtime, None));
    }

    if let Some((permanent, temporary)) = auth_store.load_inline_protocol_authorizations()? {
        let url = format!("{}/v3", config.realtime_url.trim_end_matches('/'));
        // Expiry is server time, so judge it by the learned server clock.
        let now_seconds = inline_sdk::inline_protocol_estimated_server_unix_seconds();
        if !auth::temporary_authorization_needs_regeneration(&temporary, now_seconds) {
            match identity::reconnect_inline_protocol(&url, temporary).await {
                Ok(mut cached) => match cached.call(proto::GetMeInput {}).await {
                    Ok(me) if !cached.temporary_key_rotation_due() => {
                        let _ = auth_store.store_inline_protocol_server_time_offset_if_moved();
                        let realtime = AuthenticatedRealtime::V3 {
                            connection: cached,
                            auth_store: auth_store.clone(),
                            url,
                        };
                        return Ok((realtime, me.user));
                    }
                    Ok(_) => {
                        // GetMe refreshed the authenticated server clock; refresh
                        // before exposing a session at the 80% boundary.
                        drop(cached);
                    }
                    Err(error) if owner_session::temporary_reconnect_can_regenerate(&error) => {
                        drop(cached);
                    }
                    Err(error) => {
                        if error.is_authorization_invalidated() {
                            auth_store.clear_account_authority()?;
                        }
                        return Err(error.into());
                    }
                },
                Err(error) if owner_session::temporary_reconnect_can_regenerate(&error) => {}
                Err(error) => {
                    if error.is_authorization_invalidated() {
                        auth_store.clear_account_authority()?;
                    }
                    return Err(error.into());
                }
            }
        }

        let regenerated =
            regenerate_inline_protocol_temporary(&url, &permanent, auth_store).await?;
        let realtime = AuthenticatedRealtime::V3 {
            connection: regenerated,
            auth_store: auth_store.clone(),
            url,
        };
        return Ok((realtime, None));
    }

    let token = require_token(auth_store)?;
    let realtime = AuthenticatedRealtime::V2 {
        connection: connect_realtime(&config.realtime_url, &token).await?,
        authority_owner: Some(auth_store.clone()),
        url: config.realtime_url.clone(),
        token,
    };
    Ok((realtime, None))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProtoSchemaFile {
    name: &'static str,
    contents: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProtoSchemaBundle {
    files: Vec<ProtoSchemaFile>,
}

fn bundled_proto_sources() -> ProtoSchemaBundle {
    ProtoSchemaBundle {
        files: vec![ProtoSchemaFile {
            name: "core.proto",
            contents: include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../proto/core.proto")),
        }],
    }
}

fn peer_label_from_input(peer: &proto::InputPeer) -> String {
    match &peer.r#type {
        Some(proto::input_peer::Type::Chat(chat)) => format!("chat {}", chat.chat_id),
        Some(proto::input_peer::Type::User(user)) => format!("user {}", user.user_id),
        Some(proto::input_peer::Type::Self_(_)) => "self".to_string(),
        None => "peer".to_string(),
    }
}

fn trimmed_optional(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let value = value.trim();
        (!value.is_empty()).then(|| value.to_string())
    })
}

async fn handle_dialog_archived(
    args: ChatsGetArgs,
    archived: bool,
    config: &Config,
    auth_store: &AuthStore,
    json: bool,
    json_format: output::JsonFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    let peer = input_peer_from_args(args.chat_id, args.user_id)?;
    let label = peer_label_from_input(&peer);
    let mut realtime = connect_authenticated_realtime(config, auth_store).await?;
    let payload = realtime
        .call(proto::UpdateDialogArchivedInput {
            peer_id: Some(peer),
            archived,
        })
        .await?;
    if json {
        output::print_json(&payload, json_format)?;
    } else if archived {
        println!("Archived {label}.");
    } else {
        println!("Unarchived {label}.");
    }
    Ok(())
}

async fn handle_dialog_follow_mode(
    args: ChatsChatIdArgs,
    follow_mode: Option<proto::DialogFollowMode>,
    config: &Config,
    auth_store: &AuthStore,
    json: bool,
    json_format: output::JsonFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    let peer = input_peer_from_args(Some(args.chat_id), None)?;
    let label = peer_label_from_input(&peer);
    let mut realtime = connect_authenticated_realtime(config, auth_store).await?;
    let payload = realtime
        .call(proto::UpdateDialogFollowModeInput {
            peer_id: Some(peer),
            follow_mode: follow_mode.map(|mode| mode as i32),
        })
        .await?;
    if json {
        output::print_json(&payload, json_format)?;
    } else {
        let action = match follow_mode {
            Some(proto::DialogFollowMode::Following) => "Following",
            Some(proto::DialogFollowMode::Unfollowed) => "Not following",
            Some(proto::DialogFollowMode::Unspecified) | None => "Default follow policy for",
        };
        println!("{action} {label}.");
    }
    Ok(())
}

async fn handle_message_pin(
    args: MessagesPinArgs,
    unpin: bool,
    config: &Config,
    auth_store: &AuthStore,
    json: bool,
    json_format: output::JsonFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    let input = args.input(unpin)?;
    let message_id = input.message_id;
    let mut realtime = connect_authenticated_realtime(config, auth_store).await?;
    let payload = realtime.call(input).await?;
    if json {
        output::print_json(&payload, json_format)?;
    } else if unpin {
        println!("Unpinned message {message_id}.");
    } else {
        println!("Pinned message {message_id}.");
    }
    Ok(())
}

fn dialog_notification_mode_label(
    settings: Option<&proto::DialogNotificationSettings>,
) -> &'static str {
    match settings
        .and_then(|settings| settings.mode)
        .and_then(|mode| proto::dialog_notification_settings::Mode::try_from(mode).ok())
    {
        Some(proto::dialog_notification_settings::Mode::All) => "all",
        Some(proto::dialog_notification_settings::Mode::Mentions) => "mentions",
        Some(proto::dialog_notification_settings::Mode::None) => "none",
        Some(proto::dialog_notification_settings::Mode::Unspecified) | None => "inherit",
    }
}

fn invite_target_from_args(
    args: &SpacesInviteArgs,
) -> Result<proto::invite_to_space_input::Via, Box<dyn std::error::Error>> {
    let mut target = None;
    if let Some(user_id) = args.user_id {
        let user_id = validate_positive_id_arg("--user-id", user_id)?;
        target = Some(proto::invite_to_space_input::Via::UserId(user_id));
    }
    if let Some(email) = args.email.as_ref() {
        if target.is_some() {
            return Err(CliError::invalid_args(
                "Provide only one of --user-id, --email, or --phone",
            )
            .into());
        }
        let trimmed = email.trim();
        if trimmed.is_empty() {
            return Err(CliError::invalid_args("Email cannot be empty").into());
        }
        target = Some(proto::invite_to_space_input::Via::Email(
            trimmed.to_string(),
        ));
    }
    if let Some(phone) = args.phone.as_ref() {
        if target.is_some() {
            return Err(CliError::invalid_args(
                "Provide only one of --user-id, --email, or --phone",
            )
            .into());
        }
        let trimmed = phone.trim();
        if trimmed.is_empty() {
            return Err(CliError::invalid_args("Phone number cannot be empty").into());
        }
        target = Some(proto::invite_to_space_input::Via::PhoneNumber(
            trimmed.to_string(),
        ));
    }
    target.ok_or_else(|| CliError::invalid_args("Provide --user-id, --email, or --phone").into())
}

fn invite_role_from_args(
    admin: bool,
    public_chats: bool,
) -> Result<Option<proto::SpaceMemberRole>, Box<dyn std::error::Error>> {
    if admin && public_chats {
        return Err(CliError::invalid_args("Provide only one of --admin or --public-chats").into());
    }
    if admin {
        return Ok(Some(space_member_role_admin()));
    }
    if public_chats {
        return Ok(Some(space_member_role_member(true)));
    }
    Ok(None)
}

fn require_member_access_role(
    admin: bool,
    member: bool,
    public_chats: bool,
) -> Result<proto::SpaceMemberRole, Box<dyn std::error::Error>> {
    if admin && (member || public_chats) {
        return Err(CliError::invalid_args(
            "Provide only one of --admin or --member/--public-chats",
        )
        .into());
    }
    if admin {
        return Ok(space_member_role_admin());
    }
    if !member && !public_chats {
        return Err(
            CliError::invalid_args("Provide --admin or --member (or --public-chats)").into(),
        );
    }
    Ok(space_member_role_member(public_chats))
}

fn space_member_role_member(can_access_public_chats: bool) -> proto::SpaceMemberRole {
    proto::SpaceMemberRole {
        role: Some(proto::space_member_role::Role::Member(
            proto::SpaceMemberOptions {
                can_access_public_chats,
            },
        )),
    }
}

fn space_member_role_admin() -> proto::SpaceMemberRole {
    proto::SpaceMemberRole {
        role: Some(proto::space_member_role::Role::Admin(
            proto::SpaceAdminOptions {},
        )),
    }
}

async fn fetch_me(
    realtime: &mut RealtimeClient,
) -> Result<proto::User, Box<dyn std::error::Error>> {
    let payload = realtime.call(proto::GetMeInput {}).await?;
    payload
        .user
        .ok_or_else(|| CliError::unexpected_api_response("getMe", "missing user").into())
}

async fn fetch_authenticated_me(
    config: &Config,
    auth_store: &AuthStore,
) -> Result<proto::User, Box<dyn std::error::Error>> {
    let (mut realtime, me) = connect_and_identify(config, auth_store).await?;
    if let Some(me) = me {
        return Ok(me);
    }
    let payload = realtime.call(proto::GetMeInput {}).await?;
    payload
        .user
        .ok_or_else(|| CliError::unexpected_api_response("getMe", "missing user").into())
}

async fn fetch_user_settings(
    realtime: &mut AuthenticatedRealtime,
) -> Result<Option<proto::UserSettings>, Box<dyn std::error::Error>> {
    let payload = realtime.call(proto::GetUserSettingsInput {}).await?;
    Ok(payload.user_settings)
}

fn filter_messages_by_time(
    messages: &mut Vec<proto::Message>,
    since_ts: Option<i64>,
    until_ts: Option<i64>,
) {
    if since_ts.is_none() && until_ts.is_none() {
        return;
    }

    messages.retain(|msg| {
        let msg_ts = msg.date;
        let after_since = since_ts.is_none_or(|ts| msg_ts >= ts);
        let before_until = until_ts.is_none_or(|ts| msg_ts <= ts);
        after_since && before_until
    });
}

fn filter_messages_by_list_options(messages: &mut Vec<proto::Message>, args: &MessagesListArgs) {
    if !args.has_media && !args.empty_text && !args.forwarded && args.sender_id.is_none() {
        return;
    }

    messages.retain(|message| {
        args.sender_id.is_none_or(|id| message.from_id == id)
            && (!args.has_media || message_has_any_media(message))
            && (!args.empty_text || message_has_empty_text(message))
            && (!args.forwarded || message.fwd_from.is_some())
    });
}

fn message_has_any_media(message: &proto::Message) -> bool {
    message
        .media
        .as_ref()
        .and_then(|media| media.media.as_ref())
        .is_some()
}

fn message_has_empty_text(message: &proto::Message) -> bool {
    message
        .message
        .as_deref()
        .is_none_or(|text| text.trim().is_empty())
}

fn parse_mention_entities(
    raw_mentions: &[String],
) -> Result<Option<proto::MessageEntities>, Box<dyn std::error::Error>> {
    if raw_mentions.is_empty() {
        return Ok(None);
    }

    let mut entities = Vec::with_capacity(raw_mentions.len());
    for raw in raw_mentions {
        let parts: Vec<&str> = raw.split(':').collect();
        if parts.len() != 3 {
            return Err(CliError::invalid_args(format!(
                "Invalid mention '{raw}'. Use USER_ID:OFFSET:LENGTH (offset/length are UTF-16 units)."
            ))
            .into());
        }
        let user_id: i64 = parts[0]
            .trim()
            .parse()
            .map_err(|_| CliError::invalid_args(format!("Invalid mention user id in '{raw}'")))?;
        let offset: i64 = parts[1]
            .trim()
            .parse()
            .map_err(|_| CliError::invalid_args(format!("Invalid mention offset in '{raw}'")))?;
        let length: i64 = parts[2]
            .trim()
            .parse()
            .map_err(|_| CliError::invalid_args(format!("Invalid mention length in '{raw}'")))?;

        if user_id <= 0 {
            return Err(CliError::invalid_args(format!(
                "Mention user id must be positive in '{raw}'"
            ))
            .into());
        }
        if offset < 0 {
            return Err(
                CliError::invalid_args(format!("Mention offset must be >= 0 in '{raw}'")).into(),
            );
        }
        if length <= 0 {
            return Err(
                CliError::invalid_args(format!("Mention length must be > 0 in '{raw}'")).into(),
            );
        }

        entities.push(proto::MessageEntity {
            r#type: proto::message_entity::Type::Mention as i32,
            offset,
            length,
            entity: Some(proto::message_entity::Entity::Mention(
                proto::message_entity::MessageEntityMention {
                    user_id,
                    agent_id: None,
                },
            )),
        });
    }

    Ok(Some(proto::MessageEntities { entities }))
}

fn collect_message_ids(messages: &[proto::Message]) -> Vec<i64> {
    messages.iter().map(|message| message.id).collect()
}

fn translations_in_message_order(
    message_ids: &[i64],
    translations_by_id: &HashMap<i64, proto::MessageTranslation>,
) -> Vec<proto::MessageTranslation> {
    message_ids
        .iter()
        .filter_map(|message_id| translations_by_id.get(message_id).cloned())
        .collect()
}

fn validate_download_parallel(value: usize) -> Result<usize, Box<dyn std::error::Error>> {
    if value == 0 {
        return Err(CliError::invalid_args("--parallel must be greater than 0").into());
    }
    if value > 64 {
        return Err(CliError::invalid_args("--parallel must be 64 or less").into());
    }
    Ok(value)
}

fn is_export_output_bundle_dir(path: &Path, download_media: bool) -> bool {
    path.is_dir() || (download_media && path.extension().is_none())
}

fn resolve_export_output_path(
    output_path: Option<PathBuf>,
    output_bundle_dir: Option<&Path>,
    format: MessageExportFormat,
) -> Option<PathBuf> {
    match (output_path, output_bundle_dir) {
        (Some(_), Some(bundle_dir)) => {
            Some(bundle_dir.join(format!("transcript.{}", format.extension())))
        }
        (Some(path), None) => Some(path),
        (None, _) => None,
    }
}

fn resolve_export_media_download(
    download_media: bool,
    media_dir: Option<PathBuf>,
    parallel: Option<usize>,
    output_path: Option<&Path>,
    output_bundle_dir: Option<&Path>,
) -> Result<Option<(PathBuf, usize)>, Box<dyn std::error::Error>> {
    if !download_media {
        if media_dir.is_some() {
            return Err(CliError::invalid_args("--media-dir requires --download-media").into());
        }
        if parallel.is_some() {
            return Err(CliError::invalid_args(
                "--parallel requires --download-media for export/transcript",
            )
            .into());
        }
        return Ok(None);
    }

    let parallel = validate_download_parallel(parallel.unwrap_or(8))?;
    let media_dir = media_dir.unwrap_or_else(|| {
        output_bundle_dir
            .map(|dir| dir.join("media"))
            .unwrap_or_else(|| default_export_media_dir(output_path))
    });
    Ok(Some((media_dir, parallel)))
}

fn default_export_media_dir(output_path: Option<&Path>) -> PathBuf {
    let Some(output_path) = output_path else {
        return PathBuf::from("inline-media");
    };
    let stem = output_path
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("inline");
    let dir_name = format!("{stem}-media");
    output_path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .map(|parent| parent.join(&dir_name))
        .unwrap_or_else(|| PathBuf::from(dir_name))
}

async fn download_messages_media(
    messages: &[proto::Message],
    dir: &Path,
    parallel: usize,
) -> Result<MediaDownloadSummary, Box<dyn std::error::Error>> {
    fs::create_dir_all(dir)?;
    let skipped_message_ids = messages
        .iter()
        .filter(|message| !message_has_downloadable_media(message))
        .map(|message| message.id)
        .collect::<Vec<_>>();
    let downloadable_messages = messages
        .iter()
        .filter(|message| message_has_downloadable_media(message))
        .cloned()
        .collect::<Vec<_>>();
    let requested_order = messages
        .iter()
        .enumerate()
        .map(|(index, message)| (message.id, index))
        .collect::<HashMap<_, _>>();

    let results = stream::iter(downloadable_messages)
        .map(|message| {
            let dir = dir.to_path_buf();
            async move {
                let message_id = message.id;
                let output_path = match resolve_batch_download_path(&message, &dir) {
                    Ok(path) => path,
                    Err(error) => {
                        return Err(DownloadErrorOutput {
                            message_id,
                            error: error.to_string(),
                        });
                    }
                };
                if let Ok(existing) = tokio::fs::metadata(&output_path).await
                    && existing.is_file()
                {
                    return Ok(DownloadedFileOutput {
                        message_id,
                        path: output_path.display().to_string(),
                        bytes: existing.len(),
                    });
                }
                match download_message_media(&message, &output_path).await {
                    Ok(bytes) => Ok(DownloadedFileOutput {
                        message_id,
                        path: output_path.display().to_string(),
                        bytes,
                    }),
                    Err(error) => Err(DownloadErrorOutput {
                        message_id,
                        error: error.to_string(),
                    }),
                }
            }
        })
        .buffer_unordered(parallel)
        .collect::<Vec<_>>()
        .await;

    let mut files = Vec::new();
    let mut errors = Vec::new();
    for result in results {
        match result {
            Ok(file) => files.push(file),
            Err(error) => errors.push(error),
        }
    }

    files.sort_by_key(|file| {
        requested_order
            .get(&file.message_id)
            .copied()
            .unwrap_or(usize::MAX)
    });
    errors.sort_by_key(|error| {
        requested_order
            .get(&error.message_id)
            .copied()
            .unwrap_or(usize::MAX)
    });
    Ok(MediaDownloadSummary {
        files,
        skipped_message_ids,
        errors,
    })
}

fn message_has_downloadable_media(message: &proto::Message) -> bool {
    matches!(
        message
            .media
            .as_ref()
            .and_then(|media| media.media.as_ref()),
        Some(proto::message_media::Media::Document(_))
            | Some(proto::message_media::Media::Video(_))
            | Some(proto::message_media::Media::Photo(_))
            | Some(proto::message_media::Media::Voice(_))
    )
}

async fn fetch_message_translations(
    realtime: &mut AuthenticatedRealtime,
    peer: &proto::InputPeer,
    message_ids: &[i64],
    language: &str,
) -> Result<HashMap<i64, proto::MessageTranslation>, Box<dyn std::error::Error>> {
    if message_ids.is_empty() {
        return Ok(HashMap::new());
    }

    let input = proto::TranslateMessagesInput {
        peer_id: Some(peer.clone()),
        message_ids: message_ids.to_vec(),
        language: language.to_string(),
    };

    let payload = realtime.call(input).await?;

    Ok(payload
        .translations
        .into_iter()
        .map(|translation| (translation.message_id, translation))
        .collect())
}

fn filter_users_output(output: &mut UserListOutput, filter: Option<&str>) {
    let Some(needle) = normalized_filter(filter) else {
        return;
    };
    output
        .users
        .retain(|user| user_summary_matches_filter(user, &needle));
}

fn filter_users_payload(payload: &mut proto::GetChatsResult, filter: Option<&str>) {
    let users = std::mem::take(&mut payload.users);
    *payload = proto::GetChatsResult {
        users,
        ..Default::default()
    };
    let Some(needle) = normalized_filter(filter) else {
        return;
    };
    payload
        .users
        .retain(|user| proto_user_matches_filter(user, &needle));
}

/// The blurred preview bytes are most of a user list's size and no use to a reader.
fn drop_photo_thumbnails(users: &mut [proto::User]) {
    for photo in users
        .iter_mut()
        .filter_map(|user| user.profile_photo.as_mut())
    {
        photo.stripped_thumb = None;
    }
}

fn filter_bots_payload(payload: &mut proto::ListBotsResult, filter: Option<&str>) {
    let Some(needle) = normalized_filter(filter) else {
        return;
    };
    payload
        .bots
        .retain(|bot| proto_user_matches_filter(bot, &needle));
}

fn normalized_filter(filter: Option<&str>) -> Option<String> {
    filter
        .map(str::trim)
        .filter(|filter| !filter.is_empty())
        .map(str::to_lowercase)
}

fn user_summary_matches_filter(user: &UserSummary, needle: &str) -> bool {
    if user.display_name.to_lowercase().contains(needle) {
        return true;
    }
    proto_user_matches_filter(&user.user, needle)
}

/// `needle` is lowercase. Usernames are stored without the `@` people write.
pub(crate) fn username_matches_filter(username: &str, needle: &str) -> bool {
    let needle = needle.strip_prefix('@').unwrap_or(needle);
    !needle.is_empty() && username.to_lowercase().contains(needle)
}

fn proto_user_matches_filter(user: &proto::User, needle: &str) -> bool {
    if user_display_name(user).to_lowercase().contains(needle) {
        return true;
    }
    if user
        .first_name
        .as_deref()
        .is_some_and(|first| first.to_lowercase().contains(needle))
    {
        return true;
    }
    if user
        .last_name
        .as_deref()
        .is_some_and(|last| last.to_lowercase().contains(needle))
    {
        return true;
    }
    if user
        .username
        .as_deref()
        .is_some_and(|username| username_matches_filter(username, needle))
    {
        return true;
    }
    if user
        .email
        .as_deref()
        .is_some_and(|email| email.to_lowercase().contains(needle))
    {
        return true;
    }
    if user
        .phone_number
        .as_deref()
        .is_some_and(|phone| phone.to_lowercase().contains(needle))
    {
        return true;
    }
    false
}

/// The server caps one history page, so longer ranges are fetched in pages.
const HISTORY_PAGE_LIMIT: i32 = 500;

/// Messages older than `offset_id`, newest first, up to `limit`.
async fn fetch_history_messages(
    realtime: &mut AuthenticatedRealtime,
    peer: &proto::InputPeer,
    offset_id: Option<i64>,
    limit: Option<i32>,
) -> Result<Vec<proto::Message>, Box<dyn std::error::Error>> {
    page_history(offset_id, limit, async |offset_id, limit| {
        Ok(fetch_history_page(realtime, peer, offset_id, limit)
            .await?
            .messages)
    })
    .await
}

/// All pages in one result. Its `seq` and acknowledgements are the first page's;
/// `message_acks` belong to each page's messages, so they add up.
async fn page_history_result(
    offset_id: Option<i64>,
    limit: Option<i32>,
    mut fetch_page: impl AsyncFnMut(
        Option<i64>,
        Option<i32>,
    )
        -> Result<proto::GetChatHistoryResult, Box<dyn std::error::Error>>,
) -> Result<proto::GetChatHistoryResult, Box<dyn std::error::Error>> {
    let mut first_page: Option<proto::GetChatHistoryResult> = None;
    let messages = page_history(offset_id, limit, async |offset_id, limit| {
        let mut page = fetch_page(offset_id, limit).await?;
        let messages = std::mem::take(&mut page.messages);
        if let Some(first) = &mut first_page {
            if let Some(more) = page.message_acks {
                let all = first.message_acks.get_or_insert_with(Default::default);
                all.acks.extend(more.acks);
                for user in more.users {
                    if !all.users.iter().any(|known| known.id == user.id) {
                        all.users.push(user);
                    }
                }
            }
        } else {
            first_page = Some(page);
        }
        Ok(messages)
    })
    .await?;
    Ok(proto::GetChatHistoryResult {
        messages,
        ..first_page.unwrap_or_default()
    })
}

async fn page_history(
    offset_id: Option<i64>,
    limit: Option<i32>,
    mut fetch_page: impl AsyncFnMut(
        Option<i64>,
        Option<i32>,
    ) -> Result<Vec<proto::Message>, Box<dyn std::error::Error>>,
) -> Result<Vec<proto::Message>, Box<dyn std::error::Error>> {
    let Some(total) = limit.and_then(|limit| usize::try_from(limit).ok()) else {
        return fetch_page(offset_id, limit).await;
    };
    let mut messages: Vec<proto::Message> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut offset_id = offset_id;
    while messages.len() < total {
        let page_limit = (total - messages.len()).min(HISTORY_PAGE_LIMIT as usize);
        let page = fetch_page(offset_id, Some(page_limit as i32)).await?;
        let page_len = page.len();
        let Some(oldest) = page.iter().map(|message| message.id).min() else {
            break;
        };
        // Album completion can return a few rows past the limit, or repeat one.
        messages.extend(page.into_iter().filter(|message| seen.insert(message.id)));
        if page_len < page_limit || offset_id == Some(oldest) {
            break;
        }
        offset_id = Some(oldest);
    }
    Ok(messages)
}

/// History offsets leave out the message they name; `--from-msg-id` starts at it.
fn offset_including(message_id: i64) -> i64 {
    message_id.saturating_add(1)
}

/// IDs do not always follow dates: turns copied in from a coding agent keep their
/// original times. A read with a start time ends only after this many older
/// messages in a row.
const OLDER_MESSAGES_BEFORE_STOP: usize = 100;

/// Whether a page lies before the start time. One older message among newer ones is no sign
/// of that, see [`OLDER_MESSAGES_BEFORE_STOP`].
fn all_sent_before(page: &[proto::Message], since_ts: i64) -> bool {
    page.iter().all(|message| message.date < since_ts)
}

/// What a history read returns when nobody says how many.
const DEFAULT_HISTORY_COUNT: usize = 60;

/// Messages sent from `since_ts` to `until_ts`, newest first. `limit` counts
/// messages in that range, and a start time without a limit reads all of it.
async fn page_history_between(
    offset_id: Option<i64>,
    limit: Option<i32>,
    since_ts: Option<i64>,
    until_ts: Option<i64>,
    mut fetch_page: impl AsyncFnMut(
        Option<i64>,
        Option<i32>,
    ) -> Result<Vec<proto::Message>, Box<dyn std::error::Error>>,
) -> Result<Vec<proto::Message>, Box<dyn std::error::Error>> {
    if since_ts.is_none() && until_ts.is_none() {
        return page_history(offset_id, limit, fetch_page).await;
    }
    let wanted = match limit.and_then(|limit| usize::try_from(limit).ok()) {
        Some(limit) => limit,
        None if since_ts.is_some() => usize::MAX,
        None => DEFAULT_HISTORY_COUNT,
    };
    let mut messages: Vec<proto::Message> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut offset_id = offset_id;
    let mut older_in_a_row = 0;
    while messages.len() < wanted {
        let page_limit = match until_ts {
            // Newer messages than asked for are read past, not returned.
            Some(_) => HISTORY_PAGE_LIMIT as usize,
            // Room to tell a few older messages from the end.
            None if since_ts.is_some() => (wanted - messages.len())
                .clamp(OLDER_MESSAGES_BEFORE_STOP, HISTORY_PAGE_LIMIT as usize),
            None => (wanted - messages.len()).min(HISTORY_PAGE_LIMIT as usize),
        };
        let mut page = fetch_page(offset_id, Some(page_limit as i32)).await?;
        let full = page.len() >= page_limit;
        page.sort_by_key(|message| std::cmp::Reverse(message.id));
        let Some(oldest) = page.last().map(|message| message.id) else {
            break;
        };
        page.retain(|message| seen.insert(message.id));
        for message in &page {
            let older = since_ts.is_some_and(|since_ts| message.date < since_ts);
            older_in_a_row = if older { older_in_a_row + 1 } else { 0 };
        }
        filter_messages_by_time(&mut page, since_ts, until_ts);
        messages.append(&mut page);
        if !full || offset_id == Some(oldest) || older_in_a_row >= OLDER_MESSAGES_BEFORE_STOP {
            break;
        }
        offset_id = Some(oldest);
    }
    messages.truncate(wanted);
    Ok(messages)
}

async fn fetch_history_page(
    realtime: &mut AuthenticatedRealtime,
    peer: &proto::InputPeer,
    offset_id: Option<i64>,
    limit: Option<i32>,
) -> Result<proto::GetChatHistoryResult, Box<dyn std::error::Error>> {
    let input = proto::GetChatHistoryInput {
        peer_id: Some(peer.clone()),
        offset_id,
        limit,
        ..Default::default()
    };
    realtime.call(input).await
}

async fn fetch_messages_by_ids(
    realtime: &mut AuthenticatedRealtime,
    peer: &proto::InputPeer,
    message_ids: &[i64],
) -> Result<(Vec<proto::Message>, Vec<i64>), Box<dyn std::error::Error>> {
    if message_ids.is_empty() {
        return Err(CliError::missing_message_ids().into());
    }

    let input = get_messages_input_for_ids(peer, message_ids);
    let payload = realtime.call(input).await?;
    let mut messages_by_id = payload
        .messages
        .into_iter()
        .map(|message| (message.id, message))
        .collect::<HashMap<_, _>>();
    let mut messages = Vec::new();
    let mut missing_message_ids = Vec::new();
    for message_id in message_ids {
        if let Some(message) = messages_by_id.remove(message_id) {
            messages.push(message);
        } else {
            missing_message_ids.push(*message_id);
        }
    }
    Ok((messages, missing_message_ids))
}

fn get_messages_input_for_ids(
    peer: &proto::InputPeer,
    message_ids: &[i64],
) -> proto::GetMessagesInput {
    proto::GetMessagesInput {
        peer_id: Some(peer.clone()),
        message_ids: message_ids.to_vec(),
    }
}

fn chat_input_peer(chat_id: i64) -> proto::InputPeer {
    proto::InputPeer {
        r#type: Some(proto::input_peer::Type::Chat(proto::InputPeerChat {
            chat_id,
        })),
    }
}

async fn fetch_thread_parent(
    realtime: &mut AuthenticatedRealtime,
    parent_peer: &proto::InputPeer,
    parent_message_id: i64,
) -> Result<proto::Message, Box<dyn std::error::Error>> {
    let (messages, _) = fetch_messages_by_ids(realtime, parent_peer, &[parent_message_id]).await?;
    messages.into_iter().next().ok_or_else(|| {
        CliError::invalid_args(format!(
            "Message {parent_message_id} was not found in that chat."
        ))
        .into()
    })
}

/// The chat holding an existing reply thread; never creates one.
async fn resolve_existing_reply_thread(
    realtime: &mut AuthenticatedRealtime,
    parent_peer: &proto::InputPeer,
    parent_message_id: i64,
) -> Result<i64, Box<dyn std::error::Error>> {
    let parent = fetch_thread_parent(realtime, parent_peer, parent_message_id).await?;
    existing_thread_chat_id(&parent)
        .ok_or_else(|| CliError::invalid_args(no_reply_thread_message(&parent)).into())
}

fn no_reply_thread_message(parent: &proto::Message) -> String {
    format!(
        "Message {} has no reply thread. Reply in a new thread with: inline messages send --chat-id {} --thread {} --text TEXT",
        parent.id, parent.chat_id, parent.id
    )
}

struct ReplyThreadTarget {
    chat_id: i64,
    created: bool,
}

/// Reuses the parent's reply thread or starts one, like the apps' reply
/// thread navigator.
async fn ensure_reply_thread(
    realtime: &mut AuthenticatedRealtime,
    parent_peer: &proto::InputPeer,
    parent_message_id: i64,
) -> Result<ReplyThreadTarget, Box<dyn std::error::Error>> {
    let parent = fetch_thread_parent(realtime, parent_peer, parent_message_id).await?;
    if let Some(chat_id) = existing_thread_chat_id(&parent) {
        return Ok(ReplyThreadTarget {
            chat_id,
            created: false,
        });
    }
    let parent_chat_id = match (parent.chat_id, &parent_peer.r#type) {
        (chat_id, _) if chat_id > 0 => chat_id,
        (_, Some(proto::input_peer::Type::Chat(chat))) => chat.chat_id,
        _ => return Err(CliError::invalid_args("--thread needs the parent chat id.").into()),
    };
    let payload = realtime
        .call(reply_thread_input(parent_chat_id, parent_message_id))
        .await?;
    let chat_id = payload
        .chat
        .map(|chat| chat.id)
        .filter(|chat_id| *chat_id > 0)
        .ok_or_else(|| CliError::invalid_args("The server did not return the reply thread."))?;
    Ok(ReplyThreadTarget {
        chat_id,
        created: true,
    })
}

fn reply_thread_input(parent_chat_id: i64, parent_message_id: i64) -> proto::CreateSubthreadInput {
    proto::CreateSubthreadInput {
        parent_chat_id,
        parent_message_id: Some(parent_message_id),
        ..Default::default()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ReplyThreadSendOutput<T> {
    #[serde(flatten)]
    payload: T,
    thread_chat_id: i64,
    thread_created: bool,
}

fn print_send_json(
    payload: proto::SendMessageResult,
    reply_thread: Option<ReplyThreadTarget>,
    json_format: output::JsonFormat,
) -> Result<(), Box<dyn std::error::Error>> {
    match reply_thread {
        Some(thread) => output::print_json(
            &ReplyThreadSendOutput {
                payload,
                thread_chat_id: thread.chat_id,
                thread_created: thread.created,
            },
            json_format,
        )?,
        None => output::print_json(&payload, json_format)?,
    }
    Ok(())
}

/// Reads the reply threads of the newest `MAX_INCLUDED_THREADS` threaded
/// messages and returns how many others were skipped. A thread that cannot
/// be read keeps its error instead of failing the whole list.
async fn fetch_thread_replies(
    realtime: &mut AuthenticatedRealtime,
    messages: &[proto::Message],
    limit: i32,
) -> (Vec<FetchedThreadReplies>, usize) {
    let (parents, skipped) = threaded_parents_to_read(messages, MAX_INCLUDED_THREADS);
    let mut threads = Vec::new();
    for (parent_id, thread) in parents {
        let fetched = realtime
            .call(proto::GetChatHistoryInput {
                peer_id: Some(chat_input_peer(thread.chat_id)),
                limit: Some(limit),
                ..Default::default()
            })
            .await
            .map(|payload| payload.messages)
            .map_err(|error| error.to_string());
        threads.push(FetchedThreadReplies::new(
            parent_id,
            &thread,
            fetched,
            usize::try_from(limit).unwrap_or(0),
        ));
    }
    (threads, skipped)
}

fn peer_summary_from_input(peer: &proto::InputPeer) -> Option<PeerSummary> {
    match &peer.r#type {
        Some(proto::input_peer::Type::Chat(chat)) => Some(PeerSummary {
            peer_type: "chat".to_string(),
            id: chat.chat_id,
        }),
        Some(proto::input_peer::Type::User(user)) => Some(PeerSummary {
            peer_type: "user".to_string(),
            id: user.user_id,
        }),
        Some(proto::input_peer::Type::Self_(_)) => Some(PeerSummary {
            peer_type: "self".to_string(),
            id: 0,
        }),
        None => None,
    }
}

/// Names for readable message output without the whole chat catalog: a
/// chat target's title through GetChat, and senders (plus a DM peer) from the
/// on-disk name cache, asking GetUsers (50 per call) only for names not seen
/// in the last day. The messages were already read, so a failed lookup falls
/// back to a stale cached name, then to "user N", instead of failing.
async fn fetch_message_names(
    realtime: &mut impl RealtimeRpc,
    config: &Config,
    peer: &proto::InputPeer,
    sender_ids: impl IntoIterator<Item = i64>,
) -> (HashMap<i64, proto::User>, HashMap<i64, proto::Chat>) {
    let mut user_ids: BTreeSet<i64> = sender_ids.into_iter().filter(|id| *id > 0).collect();
    let mut chats_by_id = HashMap::new();
    match &peer.r#type {
        Some(proto::input_peer::Type::User(user)) => {
            user_ids.insert(user.user_id);
        }
        Some(proto::input_peer::Type::Chat(_)) => {
            let chat = realtime
                .rpc(proto::GetChatInput {
                    peer_id: Some(peer.clone()),
                    include_recent_messages: false,
                })
                .await
                .ok()
                .and_then(|result| result.chat);
            if let Some(chat) = chat {
                if let Some(PeerKey::User(user_id)) =
                    chat.peer_id.as_ref().and_then(peer_key_from_peer)
                {
                    user_ids.insert(user_id);
                }
                chats_by_id.insert(chat.id, chat);
            }
        }
        _ => {}
    }

    let now = current_epoch_seconds() as i64;
    let mut cache = name_cache::NameCache::load(&config.data_dir, &config.api_base_url);
    let mut users_by_id = HashMap::new();
    let mut missing = Vec::new();
    for user_id in user_ids {
        match cache.fresh(user_id, now) {
            Some(user) => {
                users_by_id.insert(user_id, user);
            }
            None => missing.push(user_id),
        }
    }
    for chunk in missing.chunks(50) {
        let Ok(result) = realtime
            .rpc(proto::GetUsersInput {
                user_ids: chunk.to_vec(),
            })
            .await
        else {
            break;
        };
        for user in result.users {
            cache.remember(&user, now);
            users_by_id.insert(user.id, user);
        }
    }
    for user_id in missing {
        if let std::collections::hash_map::Entry::Vacant(slot) = users_by_id.entry(user_id)
            && let Some(user) = cache.any(user_id)
        {
            slot.insert(user);
        }
    }
    cache.save();
    (users_by_id, chats_by_id)
}

fn peer_name_from_input(
    peer: &proto::InputPeer,
    users_by_id: &HashMap<i64, proto::User>,
    chats_by_id: &HashMap<i64, proto::Chat>,
) -> Option<String> {
    match &peer.r#type {
        Some(proto::input_peer::Type::User(user)) => users_by_id
            .get(&user.user_id)
            .map(user_display_name)
            .or_else(|| Some(format!("user {}", user.user_id))),
        Some(proto::input_peer::Type::Chat(chat)) => chats_by_id
            .get(&chat.chat_id)
            .map(|chat| chat_display_name(chat, users_by_id))
            .or_else(|| Some(format!("chat {}", chat.chat_id))),
        Some(proto::input_peer::Type::Self_(_)) => Some("You".to_string()),
        None => None,
    }
}

fn current_epoch_seconds() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(all(test, target_os = "macos"))]
mod installed_message_action_tests {
    use super::*;

    #[tokio::test]
    #[ignore = "invokes one real action using the authenticated local Inline account"]
    async fn installed_user_invokes_a_real_message_action() {
        let chat_id = std::env::var("INLINE_LIVE_ACTION_CHAT_ID")
            .expect("INLINE_LIVE_ACTION_CHAT_ID")
            .parse::<i64>()
            .expect("valid chat id");
        let message_id = std::env::var("INLINE_LIVE_ACTION_MESSAGE_ID")
            .expect("INLINE_LIVE_ACTION_MESSAGE_ID")
            .parse::<i64>()
            .expect("valid message id");
        let action_id = std::env::var("INLINE_LIVE_ACTION_ID").expect("INLINE_LIVE_ACTION_ID");
        assert!(chat_id > 0);
        assert!(message_id > 0);
        assert!(!action_id.trim().is_empty());

        let config = Config::load();
        let auth_store = AuthStore::new(config.secrets_path.clone(), config.api_base_url.clone());
        let mut realtime = connect_authenticated_realtime(&config, &auth_store)
            .await
            .expect("connect authenticated local Inline account");
        let result = realtime
            .call(proto::InvokeMessageActionInput {
                peer_id: Some(proto::InputPeer {
                    r#type: Some(proto::input_peer::Type::Chat(proto::InputPeerChat {
                        chat_id,
                    })),
                }),
                message_id,
                action_id,
                ..Default::default()
            })
            .await
            .expect("invoke real message action");
        assert!(result.interaction_id > 0);
    }
}

#[cfg(test)]
mod cli_parsing_tests {
    use super::*;

    #[test]
    fn sender_filter_is_independent_of_dm_target_and_runs_with_other_filters() {
        let cli =
            Cli::try_parse_from(["inline", "messages", "list", "-u", "42", "--sender-id", "7"])
                .unwrap();
        let Command::Messages {
            command: MessagesCommand::List(args),
        } = cli.command
        else {
            panic!("expected message list")
        };
        let mut messages = vec![
            proto::Message {
                id: 1,
                from_id: 42,
                ..Default::default()
            },
            proto::Message {
                id: 2,
                from_id: 7,
                ..Default::default()
            },
        ];
        filter_messages_by_list_options(&mut messages, &args);
        assert_eq!(messages.iter().map(|m| m.id).collect::<Vec<_>>(), [2]);
    }

    #[test]
    fn update_inspection_flags_cannot_be_ignored_by_a_mutating_subcommand() {
        for args in [
            vec!["inline", "update", "--check", "config", "--auto", "on"],
            vec!["inline", "update", "--channel", "alpha", "status"],
            vec!["inline", "update", "--background", "--check"],
            vec!["inline", "update", "--background", "--channel", "alpha"],
        ] {
            assert!(Cli::try_parse_from(args).is_err());
        }
        assert!(Cli::try_parse_from(["inline", "--json", "update", "status"]).is_ok());
        assert!(
            Cli::try_parse_from(["inline", "update", "config", "--auto", "off", "--json"]).is_ok()
        );
        assert!(Cli::try_parse_from(["inline", "update", "--background", "--json"]).is_ok());
    }

    #[test]
    fn update_defaults_to_install_and_check_is_explicit() {
        let cli = Cli::try_parse_from(["inline", "update"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Update {
                check: false,
                channel: None,
                ..
            }
        ));
        let cli = Cli::try_parse_from(["inline", "upgrade", "--check", "--json"]).unwrap();
        assert!(matches!(cli.command, Command::Update { check: true, .. }));
        assert!(cli.json);
        let cli = Cli::try_parse_from(["inline", "update", "--channel", "alpha"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Update {
                channel: Some(update::UpdateChannel::Alpha),
                ..
            }
        ));
    }

    #[test]
    fn all_intro_examples_parse_with_the_real_cli() {
        for args in intro::example_arguments() {
            Cli::try_parse_from(&args).unwrap_or_else(|error| panic!("{args:?}: {error}"));
        }
    }

    #[test]
    fn command_tree_has_no_alias_or_flag_collisions() {
        Cli::command().debug_assert();
    }

    #[test]
    fn telemetry_command_names_are_stable_and_do_not_include_arguments() {
        for (arguments, expected) in [
            (vec!["inline", "bridge", "restart"], "bridge_restart"),
            (
                vec![
                    "inline",
                    "agents",
                    "setup",
                    "--target",
                    "codex",
                    "--non-interactive",
                ],
                "agents_setup",
            ),
            (vec!["inline", "setup", "claude"], "setup_claude"),
            (vec!["inline", "messages", "list"], "messages"),
        ] {
            let cli = Cli::try_parse_from(arguments).unwrap();
            assert_eq!(cli.command.telemetry_name(), expected);
        }
    }

    #[test]
    fn search_spellings_preserve_query_semantics_and_send_cursor_and_filter() {
        for prefix in [
            vec!["inline", "search"],
            vec!["inline", "message", "search"],
        ] {
            let mut argv = prefix;
            argv.extend([
                "-c",
                "42",
                "-q",
                "first query",
                "-q",
                "second",
                "--offset-id",
                "100",
                "-L",
                "20",
                "--filter",
                "documents",
            ]);
            let cli = Cli::try_parse_from(argv).unwrap();
            let args = match cli.command {
                Command::Search(args)
                | Command::Messages {
                    command: MessagesCommand::Search(args),
                } => args,
                _ => panic!("expected search"),
            };
            let input = args.input().unwrap();
            assert_eq!(input.queries, ["first query", "second"]);
            assert_eq!(input.offset_id, Some(100));
            assert_eq!(input.limit, Some(20));
            assert_eq!(
                input.filter,
                Some(proto::SearchMessagesFilter::FilterDocuments as i32)
            );
            assert!(matches!(
                input.peer_id.unwrap().r#type,
                Some(proto::input_peer::Type::Chat(proto::InputPeerChat {
                    chat_id: 42
                }))
            ));
        }
    }

    #[test]
    fn search_allows_filter_only_but_keeps_missing_query_and_explicit_peer_contracts() {
        for filter in [
            "photos",
            "videos",
            "photo-video",
            "documents",
            "links",
            "voice-memos",
        ] {
            let cli =
                Cli::try_parse_from(["inline", "search", "-u", "42", "--filter", filter, "--ids"])
                    .unwrap();
            let Command::Search(args) = cli.command else {
                panic!("expected search")
            };
            let input = args.input().unwrap();
            assert!(input.queries.is_empty());
            assert!(input.filter.is_some());
            assert!(args.ids);
        }
        for argv in [
            vec!["inline", "search", "-c", "1"],
            vec!["inline", "search", "--filter", "photos"],
        ] {
            let cli = Cli::try_parse_from(argv).unwrap();
            let Command::Search(args) = cli.command else {
                panic!("expected search")
            };
            assert!(args.input().is_err());
        }
        let cli = Cli::try_parse_from(["inline", "search", "-c", "1", "--", "--literal"]).unwrap();
        let Command::Search(args) = cli.command else {
            panic!("expected search")
        };
        assert_eq!(args.input().unwrap().queries, ["--literal"]);
    }

    #[test]
    fn text_sources_are_exclusive_and_preserve_whitespace() {
        assert!(
            Cli::try_parse_from([
                "inline", "message", "send", "-c", "1", "--stdin", "-m", "ignored",
            ])
            .is_err()
        );
        assert_eq!(
            resolve_message_source(Some("  legacy\n".into()), false, None)
                .unwrap()
                .as_deref(),
            Some("  legacy\n")
        );
    }

    fn authority_store() -> (tempfile::TempDir, AuthStore) {
        let directory = tempfile::tempdir().expect("temporary auth directory");
        let store = AuthStore::new(
            directory.path().join("credentials.json"),
            "https://api.inline.test/v1".into(),
        );
        (directory, store)
    }

    fn authorization(seed: u8, temporary: bool) -> inline_sdk::InlineProtocolAuthorization {
        inline_sdk::InlineProtocolAuthorization {
            key: [seed; 256],
            key_id: [seed; 8],
            server_salt: i64::from(seed),
            temporary,
            expires_at: temporary.then_some(2_000_000_000),
        }
    }

    #[test]
    fn request_scoped_auth_failure_preserves_saved_authority() {
        let (_directory, store) = authority_store();
        store
            .store_inline_protocol_authorizations(&authorization(1, false), &authorization(2, true))
            .expect("store V3 authority");

        clear_owned_authority_if_invalidated(Some(&store), false)
            .expect("preserve request-scoped authority");

        assert!(
            store
                .load_inline_protocol_authorizations()
                .expect("load V3 authority")
                .is_some()
        );
    }

    #[test]
    fn invalidated_env_override_does_not_own_saved_authority() {
        let (_directory, store) = authority_store();
        store.store_token("saved-token").expect("store bearer");

        clear_owned_authority_if_invalidated(None, true).expect("ignore unowned env invalidation");

        assert_eq!(
            store.load_saved_token().expect("load bearer").as_deref(),
            Some("saved-token")
        );
    }

    #[test]
    fn authenticated_saved_authority_revocation_purges_credentials() {
        let (_directory, store) = authority_store();
        store
            .store_inline_protocol_authorizations(&authorization(1, false), &authorization(2, true))
            .expect("store V3 authority");

        clear_owned_authority_if_invalidated(Some(&store), true).expect("purge revoked authority");

        assert!(
            store
                .load_inline_protocol_authorizations()
                .expect("load V3 authority")
                .is_none()
        );
    }

    #[test]
    fn parses_whoami_and_me_shortcuts() {
        let cli = Cli::try_parse_from(["inline", "me"]).unwrap();
        assert!(matches!(cli.command, Command::Me));

        let cli = Cli::try_parse_from(["inline", "whoami"]).unwrap();
        assert!(matches!(cli.command, Command::Me));
    }

    #[test]
    fn parses_login_and_logout_shortcuts() {
        let cli = Cli::try_parse_from(["inline", "login", "--email", "agent@example.com"]).unwrap();
        match cli.command {
            Command::Login(args) => assert_eq!(args.email.as_deref(), Some("agent@example.com")),
            _ => panic!("expected login shortcut"),
        }

        let cli = Cli::try_parse_from(["inline", "logout"]).unwrap();
        assert!(matches!(cli.command, Command::Logout));
    }

    #[test]
    fn parses_non_interactive_agents_setup_flags() {
        let cli = Cli::try_parse_from([
            "inline",
            "agents",
            "setup",
            "--target",
            "codex",
            "--folder",
            "/tmp/project",
            "--bot-name",
            "Mo's Builder",
            "--access",
            "allowlist",
            "--allow-user",
            "50",
            "--allow-user",
            "60",
            "--no-install",
            "--no-restart",
            "--non-interactive",
        ])
        .expect("agents setup parses");
        let Command::Agents {
            command: agents::AgentsCommand::Setup(args),
        } = cli.command
        else {
            panic!("expected agents setup command");
        };
        assert_eq!(args.target, Some(agents::AgentTarget::Codex));
        assert_eq!(args.folder, Some(PathBuf::from("/tmp/project")));
        assert_eq!(args.bot_name.as_deref(), Some("Mo's Builder"));
        assert_eq!(args.access, agents::AccessMode::Allowlist);
        assert_eq!(args.allow_users, [50, 60]);
        assert!(args.no_install);
        assert!(args.no_restart);
        assert!(args.non_interactive);
    }

    #[test]
    fn parses_gateway_agents_setup_flags() {
        let cli = Cli::try_parse_from([
            "inline",
            "agents",
            "setup",
            "--target",
            "hermes",
            "--profile",
            "work",
            "--bot-id",
            "42",
            "--bot-username",
            "@work_helper_bot",
            "--replace",
            "--dry-run",
        ])
        .expect("gateway setup parses");
        let Command::Agents {
            command: agents::AgentsCommand::Setup(args),
        } = cli.command
        else {
            panic!("expected agents setup command");
        };
        assert!(matches!(
            *args,
            agents::AgentsSetupArgs {
                target: Some(agents::AgentTarget::Hermes),
                profile: Some(profile),
                bot_id: Some(42),
                bot_username: Some(username),
                replace: true,
                dry_run: true,
                ..
            } if profile == "work" && username == "@work_helper_bot"
        ));
    }

    #[test]
    fn agents_setup_help_describes_every_public_option() {
        let help = match Cli::try_parse_from(["inline", "agents", "setup", "--help"]) {
            Ok(_) => panic!("agents setup help exits before parsing"),
            Err(error) => error.to_string(),
        };

        for description in [
            "Agent harness to configure",
            "Named harness profile",
            "Workspace folder",
            "Reuse an existing Inline bot",
            "Display name for a bot",
            "Username for a bot",
            "Who may invoke",
            "Additional Inline user ID",
            "Refuse to install or upgrade",
            "without restarting",
            "Replace a conflicting",
            "without changing the harness or Inline",
            "Disable prompts",
        ] {
            assert!(
                help.contains(description),
                "missing help text: {description}"
            );
        }
    }

    #[test]
    fn parses_gateway_setup_shortcuts() {
        let hermes = Cli::try_parse_from([
            "inline",
            "setup",
            "hermes",
            "--profile",
            "work",
            "--non-interactive",
            "--dry-run",
        ])
        .expect("Hermes setup shortcut parses");
        assert!(matches!(
            hermes.command,
            Command::Setup {
                command: Some(SetupCommand::Hermes(agents::AgentsSetupArgs {
                    profile: Some(profile),
                    non_interactive: true,
                    dry_run: true,
                    ..
                })),
                ..
            } if profile == "work"
        ));

        let openclaw = Cli::try_parse_from([
            "inline",
            "setup",
            "openclaw",
            "--non-interactive",
            "--dry-run",
        ])
        .expect("OpenClaw setup shortcut parses");
        assert!(matches!(
            openclaw.command,
            Command::Setup {
                command: Some(SetupCommand::Openclaw(agents::AgentsSetupArgs {
                    non_interactive: true,
                    dry_run: true,
                    ..
                })),
                ..
            }
        ));
    }

    #[test]
    fn parses_non_interactive_login_phases() {
        let cli = Cli::try_parse_from([
            "inline",
            "login",
            "--email",
            "agent@example.com",
            "--send-code",
            "--json",
        ])
        .unwrap();
        match cli.command {
            Command::Login(args) => {
                assert!(args.send_code);
                assert!(args.code.is_none());
                assert!(!args.code_stdin);
            }
            _ => panic!("expected login shortcut"),
        }

        let cli = Cli::try_parse_from([
            "inline",
            "auth",
            "login",
            "--phone",
            "+15551234567",
            "--code-stdin",
            "--json",
        ])
        .unwrap();
        match cli.command {
            Command::Auth {
                command: AuthCommand::Login(args),
            } => assert!(args.code_stdin),
            _ => panic!("expected auth login command"),
        }

        let error = Cli::try_parse_from([
            "inline",
            "login",
            "--email",
            "agent@example.com",
            "--send-code",
            "--code",
            "123456",
        ])
        .err()
        .expect("send and verify phases must conflict");
        assert_eq!(error.kind(), clap::error::ErrorKind::ArgumentConflict);

        let error = Cli::try_parse_from([
            "inline",
            "login",
            "--email",
            "agent@example.com",
            "--send-code",
            "--challenge-token",
            "unused-token",
        ])
        .err()
        .expect("send phase must reject a verification challenge token");
        assert_eq!(error.kind(), clap::error::ErrorKind::ArgumentConflict);
    }

    #[test]
    fn parses_hidden_mac_app_bootstrap_without_exposing_it_in_help() {
        let cli = Cli::try_parse_from([
            "inline",
            "auth",
            "login",
            "--mac-app-bootstrap",
            "--expected-user-id",
            "42",
            "--json",
            "--compact",
        ])
        .unwrap();
        match cli.command {
            Command::Auth {
                command: AuthCommand::Login(args),
            } => {
                assert!(args.mac_app_bootstrap);
                assert_eq!(args.expected_user_id, Some(42));
            }
            _ => panic!("expected auth login command"),
        }

        let error = Cli::try_parse_from([
            "inline",
            "auth",
            "login",
            "--expected-user-id",
            "42",
            "--json",
        ])
        .err()
        .expect("expected user id is scoped to Mac app bootstrap");
        assert_eq!(
            error.kind(),
            clap::error::ErrorKind::MissingRequiredArgument
        );

        use clap::CommandFactory;
        let mut command = Cli::command();
        let mut output = Vec::new();
        command.write_long_help(&mut output).unwrap();
        let help = String::from_utf8(output).unwrap();
        assert!(!help.contains("mac-app-bootstrap"));
    }

    #[test]
    fn parses_skill_install_and_plural_alias() {
        let cli = Cli::try_parse_from(["inline", "skill", "install"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Skill {
                command: SkillCommand::Install { force: false }
            }
        ));

        let cli = Cli::try_parse_from(["inline", "skills", "install", "--force"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Skill {
                command: SkillCommand::Install { force: true }
            }
        ));
    }

    #[test]
    fn help_and_version_exit_successfully() {
        let help_err = Cli::try_parse_from(["inline", "--help"]).err().unwrap();
        assert_eq!(help_err.kind(), clap::error::ErrorKind::DisplayHelp);
        assert_eq!(help_err.exit_code(), 0);

        let version_err = Cli::try_parse_from(["inline", "--version"]).err().unwrap();
        assert_eq!(version_err.kind(), clap::error::ErrorKind::DisplayVersion);
        assert_eq!(version_err.exit_code(), 0);
    }

    #[test]
    fn top_level_help_includes_mini_skill_sections() {
        use clap::CommandFactory;

        let mut command = Cli::command();
        let mut output = Vec::new();
        command.write_long_help(&mut output).unwrap();
        let help_text = String::from_utf8(output).unwrap();

        assert!(help_text.contains("Common workflows:"));
        assert!(help_text.contains("inline login"));
        assert!(
            help_text.contains("inline messages get --chat-id 123 --message-id 91,92,100 --json")
        );
        assert!(help_text.contains("Aliases and shortcuts:"));
        assert!(help_text.contains("inline transcript"));
        assert!(help_text.contains("JSON mode:"));
        assert!(
            help_text.contains("https://github.com/inline-chat/inline/tree/main/skills/inline")
        );
    }

    #[test]
    fn logout_output_warns_when_env_token_remains_effective() {
        let output = build_auth_logout_output(true);
        assert!(output.saved_token_cleared);
        assert!(output.effective_token_present);
        assert_eq!(
            output.effective_token_source.as_deref(),
            Some("INLINE_TOKEN")
        );
        assert!(
            output
                .warning
                .as_deref()
                .unwrap_or("")
                .contains("INLINE_TOKEN")
        );
    }

    #[test]
    fn logout_output_reports_no_effective_token_without_env_token() {
        let output = build_auth_logout_output(false);
        assert!(output.saved_token_cleared);
        assert!(!output.effective_token_present);
        assert!(output.effective_token_source.is_none());
        assert!(output.warning.is_none());
    }

    #[tokio::test]
    async fn json_login_fails_before_device_or_state_writes() {
        let root = std::env::temp_dir().join(format!(
            "inline-cli-login-json-test-{}-{}",
            std::process::id(),
            current_epoch_seconds()
        ));
        let secrets_path = root.join("secrets.json");
        let state_path = root.join("state.json");
        let api = ApiClient::try_new("http://127.0.0.1:9/v1".to_string()).unwrap();
        let auth_store = AuthStore::new(secrets_path.clone(), "http://127.0.0.1:9/v1".to_string());
        let local_db = LocalDb::new(state_path.clone(), "http://127.0.0.1:9/v1".to_string());

        let err = handle_login(
            AuthLoginArgs {
                browser: false,
                no_open: false,
                email: Some("agent@example.com".to_string()),
                phone: None,
                send_code: false,
                code: None,
                code_stdin: false,
                challenge_token: None,
                mac_app_bootstrap: false,
                expected_user_id: None,
            },
            &api,
            &auth_store,
            "ws://127.0.0.1:9/realtime",
            &local_db,
            true,
            output::JsonFormat::Compact,
        )
        .await
        .unwrap_err();

        let cli_err = err.downcast_ref::<CliError>().unwrap();
        assert_eq!(cli_err.code, "interactive_required");
        assert!(!root.exists());
        assert!(!secrets_path.exists());
        assert!(!state_path.exists());
    }

    #[test]
    fn login_contact_conflicts_are_structured_invalid_args() {
        let args = AuthLoginArgs {
            browser: false,
            no_open: false,
            email: Some("a@example.com".to_string()),
            phone: Some("+15551234567".to_string()),
            send_code: false,
            code: None,
            code_stdin: false,
            challenge_token: None,
            mac_app_bootstrap: false,
            expected_user_id: None,
        };
        let err = auth_flow::contact_from_args(args)
            .err()
            .expect("expected conflicting contact args to fail");
        let cli_err = err.downcast_ref::<CliError>().unwrap();
        assert_eq!(cli_err.code, "invalid_args");
        assert!(cli_err.message.contains("--email"));
        assert!(cli_err.message.contains("--phone"));
    }

    #[test]
    fn browser_login_flags_are_explicit_and_conflict_with_terminal_phases() {
        let cli = Cli::try_parse_from(["inline", "login", "--browser", "--no-open"]).unwrap();
        let Command::Login(args) = cli.command else {
            panic!("expected login command");
        };
        assert!(args.browser);
        assert!(args.no_open);
        assert!(
            Cli::try_parse_from([
                "inline",
                "login",
                "--browser",
                "--email",
                "agent@example.com",
            ])
            .is_err()
        );
    }

    #[test]
    fn empty_message_text_is_structured_invalid_args() {
        let err = resolve_message_caption(Some("   ".to_string()), false).unwrap_err();
        let cli_err = err.downcast_ref::<CliError>().unwrap();
        assert_eq!(cli_err.code, "invalid_args");
        assert_eq!(cli_err.message, "message text is empty");
    }

    #[test]
    fn message_list_filters_are_composable() {
        let mut messages = vec![
            proto::Message {
                id: 1,
                message: Some("   ".to_string()),
                media: Some(proto::MessageMedia {
                    media: Some(proto::message_media::Media::Document(
                        proto::MessageDocument {
                            document: Some(proto::Document {
                                id: 10,
                                ..Default::default()
                            }),
                        },
                    )),
                }),
                fwd_from: Some(proto::MessageFwdHeader::default()),
                ..Default::default()
            },
            proto::Message {
                id: 2,
                message: Some("caption".to_string()),
                media: Some(proto::MessageMedia {
                    media: Some(proto::message_media::Media::Document(
                        proto::MessageDocument {
                            document: Some(proto::Document {
                                id: 11,
                                ..Default::default()
                            }),
                        },
                    )),
                }),
                ..Default::default()
            },
            proto::Message {
                id: 3,
                message: None,
                ..Default::default()
            },
        ];
        let args = MessagesListArgs {
            chat_id: Some(1),
            user_id: None,
            limit: None,
            offset_id: None,
            has_media: true,
            empty_text: true,
            forwarded: true,
            ids: false,
            translate: None,
            since: None,
            until: None,
            sender_id: None,
            include_threads: false,
            thread_limit: DEFAULT_THREAD_REPLY_LIMIT,
            thread: None,
        };

        filter_messages_by_list_options(&mut messages, &args);

        assert_eq!(
            messages
                .iter()
                .map(|message| message.id)
                .collect::<Vec<_>>(),
            vec![1]
        );
    }

    #[test]
    fn stdin_terminal_is_structured_stdin_not_piped() {
        let err = require_stdin_pipe(true).unwrap_err();
        let cli_err = err.downcast_ref::<CliError>().unwrap();

        assert_eq!(cli_err.code, "stdin_not_piped");
        assert!(cli_err.hint.as_deref().unwrap_or("").contains("--text"));
        require_stdin_pipe(false).unwrap();
    }

    #[test]
    fn invalid_mentions_are_structured_invalid_args() {
        let err = parse_mention_entities(&["not-a-mention".to_string()]).unwrap_err();
        let cli_err = err.downcast_ref::<CliError>().unwrap();
        assert_eq!(cli_err.code, "invalid_args");
        assert!(cli_err.message.contains("Invalid mention"));
    }

    #[test]
    fn translations_follow_requested_message_order() {
        let translations_by_id: HashMap<i64, proto::MessageTranslation> = [
            (
                2,
                proto::MessageTranslation {
                    message_id: 2,
                    language: "en".to_string(),
                    translation: "second".to_string(),
                    ..Default::default()
                },
            ),
            (
                1,
                proto::MessageTranslation {
                    message_id: 1,
                    language: "en".to_string(),
                    translation: "first".to_string(),
                    ..Default::default()
                },
            ),
        ]
        .into_iter()
        .collect();

        let translations = translations_in_message_order(&[1, 3, 2], &translations_by_id);

        let ids: Vec<i64> = translations
            .iter()
            .map(|translation| translation.message_id)
            .collect();
        assert_eq!(ids, vec![1, 2]);
    }

    #[test]
    fn translated_message_json_keeps_raw_message_fields() {
        let output = TranslatedMessageOutput {
            message: proto::Message {
                id: 7,
                message: Some("hello".to_string()),
                ..Default::default()
            },
            translations: vec![proto::MessageTranslation {
                message_id: 7,
                language: "en".to_string(),
                translation: "hello".to_string(),
                ..Default::default()
            }],
        };

        let value = serde_json::to_value(output).unwrap();

        assert_eq!(value["id"], 7);
        assert_eq!(value["message"], "hello");
        assert_eq!(value["translations"].as_array().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn long_history_limits_are_fetched_in_server_sized_pages() {
        // A chat with ids 1..=1200; the fake server returns newest first, older than the offset.
        let mut requests = Vec::new();
        let messages = page_history(None, Some(1100), async |offset_id, limit| {
            requests.push((offset_id, limit));
            let below = offset_id.unwrap_or(1201);
            let limit = i64::from(limit.unwrap());
            Ok((1..below)
                .rev()
                .take(limit as usize)
                .map(|id| proto::Message {
                    id,
                    ..Default::default()
                })
                .collect())
        })
        .await
        .unwrap();

        assert_eq!(
            requests,
            vec![
                (None, Some(500)),
                (Some(701), Some(500)),
                (Some(201), Some(100))
            ]
        );
        assert_eq!(messages.len(), 1100);
        assert_eq!(messages.first().map(|m| m.id), Some(1200));
        assert_eq!(messages.last().map(|m| m.id), Some(101));
    }

    #[tokio::test]
    async fn long_history_keeps_what_the_server_said_with_the_first_page() {
        let mut seq = 7;
        let result = page_history_result(None, Some(1100), async |offset_id, limit| {
            seq += 1;
            Ok(proto::GetChatHistoryResult {
                messages: (1..offset_id.unwrap_or(1201))
                    .rev()
                    .take(limit.unwrap() as usize)
                    .map(|id| proto::Message {
                        id,
                        ..Default::default()
                    })
                    .collect(),
                acknowledgements: Some(Default::default()),
                // One ack per page, all by the same person.
                message_acks: Some(proto::MessageAcks {
                    acks: vec![proto::MessageAck {
                        message_id: offset_id.unwrap_or(1201) - 1,
                        user_id: 5,
                        ..Default::default()
                    }],
                    users: vec![proto::User {
                        id: 5,
                        ..Default::default()
                    }],
                }),
                seq: Some(seq),
            })
        })
        .await
        .unwrap();

        assert_eq!(result.messages.len(), 1100);
        assert_eq!(result.seq, Some(8));
        assert!(result.acknowledgements.is_some());
        let message_acks = result.message_acks.unwrap();
        assert_eq!(
            message_acks
                .acks
                .iter()
                .map(|ack| ack.message_id)
                .collect::<Vec<_>>(),
            [1200, 700, 200]
        );
        assert_eq!(message_acks.users.len(), 1);
    }

    #[test]
    fn a_search_page_is_never_larger_than_the_server_returns() {
        // A larger limit still gets 1,000, which must not read as the last page.
        assert_eq!(search_page_size(None), 50);
        assert_eq!(search_page_size(Some(20)), 20);
        assert_eq!(search_page_size(Some(2_000)), 1_000);
    }

    /// Reads a chat with ids 1..=1200, each sent at the second of its id.
    async fn read_between(
        limit: Option<i32>,
        since: Option<i64>,
        until: Option<i64>,
    ) -> (Vec<i64>, usize) {
        let mut requests = 0;
        let messages = page_history_between(None, limit, since, until, async |offset_id, limit| {
            requests += 1;
            Ok((1..offset_id.unwrap_or(1201))
                .rev()
                .take(limit.unwrap() as usize)
                .map(|id| proto::Message {
                    id,
                    date: id,
                    ..Default::default()
                })
                .collect())
        })
        .await
        .unwrap();
        (
            messages.iter().map(|message| message.id).collect(),
            requests,
        )
    }

    #[tokio::test]
    async fn a_start_time_reads_everything_since_then() {
        let (ids, requests) = read_between(None, Some(401), None).await;
        assert_eq!(ids, (401..=1200).rev().collect::<Vec<_>>());
        assert_eq!(requests, 2);

        // A limit caps it, and nothing past the limit is fetched.
        let (ids, requests) = read_between(Some(3), Some(401), None).await;
        assert_eq!(ids, [1200, 1199, 1198]);
        assert_eq!(requests, 1);
    }

    #[tokio::test]
    async fn an_end_time_finds_older_messages_past_the_first_page() {
        let (ids, _) = read_between(Some(2), None, Some(100)).await;
        assert_eq!(ids, [100, 99]);
        let (ids, _) = read_between(None, None, Some(100)).await;
        assert_eq!(ids.len(), DEFAULT_HISTORY_COUNT);
        let (ids, _) = read_between(None, Some(98), Some(100)).await;
        assert_eq!(ids, [100, 99, 98]);
    }

    #[tokio::test]
    async fn a_start_time_finds_messages_behind_older_ones_added_later() {
        // The prompt, then turns copied in with their original times, then the replies.
        let history = |copied: i64, replies: i64| {
            let mut dates: Vec<i64> = vec![10; 400];
            dates.push(5_000);
            dates.extend((0..copied).map(|_| 20));
            dates.extend((0..replies).map(|_| 5_001));
            dates
        };
        // In the last one, the first page ends among the copied turns.
        for (copied, replies) in [(0, 1), (5, 1), (60, 60)] {
            let dates = history(copied, replies);
            let mut requests = 0;
            let messages = page_history_between(
                None,
                Some(80),
                Some(4_000),
                None,
                async |offset_id, limit| {
                    requests += 1;
                    Ok((1..offset_id.unwrap_or(dates.len() as i64 + 1))
                        .rev()
                        .take(limit.unwrap() as usize)
                        .map(|id| proto::Message {
                            id,
                            date: dates[id as usize - 1],
                            ..Default::default()
                        })
                        .collect())
                },
            )
            .await
            .unwrap();
            let ids: Vec<i64> = messages.iter().map(|message| message.id).collect();
            let mut expected: Vec<i64> = (402 + copied..402 + copied + replies).rev().collect();
            expected.push(401);
            assert_eq!(ids, expected, "{copied} copied turns");
            // It still stops early instead of reading the whole chat.
            assert!(requests <= 3, "{requests} requests");
        }
    }

    #[test]
    fn a_page_with_one_older_message_has_a_next_page() {
        let page = |dates: &[i64]| -> Vec<proto::Message> {
            dates
                .iter()
                .map(|date| proto::Message {
                    date: *date,
                    ..Default::default()
                })
                .collect()
        };
        assert!(!all_sent_before(&page(&[5_001, 20, 5_000]), 4_000));
        assert!(!all_sent_before(&page(&[5_001, 20, 20]), 4_000));
        assert!(all_sent_before(&page(&[20, 20, 10]), 4_000));
    }

    #[tokio::test]
    async fn from_msg_id_starts_at_the_message_it_names() {
        let messages = page_history(
            Some(offset_including(600)),
            Some(2),
            async |offset_id, limit| {
                Ok((1..offset_id.unwrap())
                    .rev()
                    .take(limit.unwrap() as usize)
                    .map(|id| proto::Message {
                        id,
                        ..Default::default()
                    })
                    .collect())
            },
        )
        .await
        .unwrap();
        let ids: Vec<i64> = messages.iter().map(|message| message.id).collect();
        assert_eq!(ids, [600, 599]);
    }

    #[test]
    fn a_wait_in_an_empty_chat_reads_its_first_messages() {
        let first = history_after(proto::InputPeer::default(), 0, 100);
        assert_eq!(first.mode(), proto::GetChatHistoryMode::HistoryModeLatest);
        assert_eq!(first.after_id, None);
        let later = history_after(proto::InputPeer::default(), 12, 100);
        assert_eq!(later.mode(), proto::GetChatHistoryMode::HistoryModeNewer);
        assert_eq!(later.after_id, Some(12));
    }

    #[test]
    fn a_username_matches_with_or_without_its_sign() {
        let maya = proto::User {
            first_name: Some("Maya".to_string()),
            username: Some("Alex".to_string()),
            ..Default::default()
        };
        for needle in ["alex", "@alex", "maya"] {
            assert!(proto_user_matches_filter(&maya, needle), "{needle}");
        }
        for needle in ["@", "@maya", "sam"] {
            assert!(!proto_user_matches_filter(&maya, needle), "{needle}");
        }
    }

    #[test]
    fn attachments_go_out_as_albums_of_at_most_ten() {
        use proto::input_media::Media;
        let photo = || proto::InputMedia {
            media: Some(Media::Photo(proto::InputMediaPhoto { photo_id: 1 })),
        };
        let voice = || proto::InputMedia {
            media: Some(Media::Voice(proto::InputMediaVoice { voice_id: 1 })),
        };
        let ids = |media: &[proto::InputMedia]| {
            let mut next = 0;
            album_ids(media, || {
                next += 1;
                next
            })
        };
        assert_eq!(ids(&[photo()]), [None]);
        assert_eq!(
            ids(&[photo(), photo(), voice(), photo()]),
            [Some(1), Some(1), None, None]
        );
        let many = vec![photo(); 12];
        let mut expected = vec![Some(1); 10];
        expected.extend([Some(2), Some(2)]);
        assert_eq!(ids(&many), expected);
    }

    #[tokio::test]
    async fn history_paging_stops_at_the_start_of_the_chat_and_skips_repeats() {
        let mut calls = 0;
        let messages = page_history(Some(30), Some(1000), async |offset_id, _limit| {
            calls += 1;
            // Ids 1..30 exist; the first page repeats its oldest row as album completion can.
            let below = offset_id.unwrap();
            let mut page: Vec<proto::Message> = (1..below)
                .rev()
                .map(|id| proto::Message {
                    id,
                    ..Default::default()
                })
                .collect();
            if let Some(last) = page.last().cloned() {
                page.push(last);
            }
            Ok(page)
        })
        .await
        .unwrap();

        assert_eq!(calls, 1);
        assert_eq!(messages.len(), 29);
    }

    #[tokio::test]
    async fn export_related_lookups_skip_user_forwards_and_warn_on_unreadable_sources() {
        fn forwarded(id: i64, peer: proto::peer::Type, from_message_id: i64) -> proto::Message {
            proto::Message {
                id,
                fwd_from: Some(proto::MessageFwdHeader {
                    from_peer_id: Some(proto::Peer { r#type: Some(peer) }),
                    from_id: 239200,
                    from_message_id,
                }),
                ..Default::default()
            }
        }
        let user = |user_id| proto::peer::Type::User(proto::PeerUser { user_id });
        let chat = |chat_id| proto::peer::Type::Chat(proto::PeerChat { chat_id });
        let messages = vec![
            // A user peer names the DM as the forwarder saw it, not the viewer's DM.
            forwarded(155, user(239200), 176),
            forwarded(153, user(239200), 153),
            forwarded(150, chat(9681), 6),
            forwarded(149, chat(7), 3),
            proto::Message {
                id: 148,
                reply_to_msg_id: Some(40),
                ..Default::default()
            },
        ];
        let mut lookups = Vec::new();
        let mut warnings = Vec::new();
        let (related, forwards) = fetch_export_related_messages(
            &chat_input_peer(9213),
            &messages,
            &mut warnings,
            async |peer, ids| {
                lookups.push(peer.clone());
                match &peer.r#type {
                    Some(proto::input_peer::Type::User(_)) => Err("User ID is invalid".into()),
                    Some(proto::input_peer::Type::Chat(chat)) if chat.chat_id == 9681 => {
                        Err("Peer ID is invalid".into())
                    }
                    _ => Ok((
                        ids.iter()
                            .map(|&id| proto::Message {
                                id,
                                ..Default::default()
                            })
                            .collect(),
                        Vec::new(),
                    )),
                }
            },
        )
        .await;

        assert_eq!(
            lookups,
            vec![
                chat_input_peer(9213),
                chat_input_peer(9681),
                chat_input_peer(7)
            ]
        );
        assert!(related.contains_key(&40));
        assert!(forwards.contains_key("chat:7:3"));
        assert_eq!(forwards.len(), 1);
        assert_eq!(warnings.len(), 1);
        assert!(warnings[0].contains("chat 9681"), "{warnings:?}");
    }

    #[test]
    fn translated_history_json_keeps_raw_history_fields() {
        let output = TranslatedChatHistoryOutput {
            page: MessagePage::new(&[], false),
            payload: proto::GetChatHistoryResult {
                seq: Some(42),
                messages: vec![proto::Message {
                    id: 7,
                    message: Some("hello".to_string()),
                    ..Default::default()
                }],
                acknowledgements: None,
                message_acks: None,
            },
            translations: vec![proto::MessageTranslation {
                message_id: 7,
                language: "en".to_string(),
                translation: "hello".to_string(),
                ..Default::default()
            }],
        };

        let value = serde_json::to_value(output).unwrap();

        assert_eq!(value["messages"].as_array().unwrap().len(), 1);
        assert_eq!(value["messages"][0]["id"], 7);
        assert_eq!(value["seq"], 42);
        assert_eq!(value["translations"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn translated_search_json_keeps_raw_search_fields() {
        let output = TranslatedSearchMessagesOutput {
            page: MessagePage::new(&[], false),
            payload: proto::SearchMessagesResult {
                total_count: None,
                seq: Some(43),
                messages: vec![proto::Message {
                    id: 8,
                    message: Some("hola".to_string()),
                    ..Default::default()
                }],
            },
            translations: vec![proto::MessageTranslation {
                message_id: 8,
                language: "en".to_string(),
                translation: "hello".to_string(),
                ..Default::default()
            }],
        };

        let value = serde_json::to_value(output).unwrap();

        assert_eq!(value["messages"].as_array().unwrap().len(), 1);
        assert_eq!(value["messages"][0]["id"], 8);
        assert_eq!(value["seq"], 43);
        assert_eq!(value["translations"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn parses_search_shortcut() {
        let cli = Cli::try_parse_from([
            "inline",
            "search",
            "--chat-id",
            "1",
            "--query",
            "foo",
            "--translate",
            "en",
        ])
        .unwrap();
        match cli.command {
            Command::Search(args) => {
                assert_eq!(args.chat_id, Some(1));
                assert_eq!(args.user_id, None);
                assert_eq!(args.query, vec!["foo".to_string()]);
                assert_eq!(args.translate.as_deref(), Some("en"));
            }
            _ => panic!("expected Command::Search"),
        }
    }

    #[test]
    fn parses_transcript_shortcut() {
        let cli = Cli::try_parse_from([
            "inline",
            "transcript",
            "--chat-id",
            "42",
            "--limit",
            "500",
            "--download-media",
            "--media-dir",
            "feedback-media",
            "--parallel",
            "4",
            "--output",
            "feedback.md",
        ])
        .unwrap();

        match cli.command {
            Command::Transcript(args) => {
                assert_eq!(args.chat_id, Some(42));
                assert_eq!(args.limit, Some(500));
                assert_eq!(args.output, Some(PathBuf::from("feedback.md")));
                assert!(args.download_media);
                assert_eq!(args.media_dir, Some(PathBuf::from("feedback-media")));
                assert_eq!(args.parallel, Some(4));
            }
            _ => panic!("expected transcript shortcut"),
        }
    }

    #[test]
    fn parses_schema_proto() {
        let cli = Cli::try_parse_from(["inline", "schema", "proto"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Schema {
                command: SchemaCommand::Proto
            }
        ));
    }

    #[test]
    fn parses_offline_capability_queries_and_plugin_shortcut() {
        let cli = Cli::try_parse_from(["inline", "capabilities", "message", "send", "--compact"])
            .unwrap();
        assert!(matches!(
            cli.command,
            Command::Capabilities { path }
                if path == ["message", "send"]
        ));
        assert!(cli.compact);

        let cli =
            Cli::try_parse_from(["inline", "schema", "commands", "chats", "subthread"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Schema {
                command: SchemaCommand::Commands { path }
            } if path == ["chats", "subthread"]
        ));

        let cli = Cli::try_parse_from(["inline", "plugins", "install", "--dry-run"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Plugin {
                command: PluginCommand::Install {
                    host: None,
                    dry_run: true
                }
            }
        ));

        let cli = Cli::try_parse_from(["inline", "plugin", "install", "--host", "claude"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Plugin {
                command: PluginCommand::Install {
                    host: Some(plugin::PluginHost::Claude),
                    dry_run: false
                }
            }
        ));
    }

    #[test]
    fn user_thread_workflows_build_existing_rpc_inputs() {
        let cli = Cli::try_parse_from([
            "inline",
            "chats",
            "reply-thread",
            "--parent-chat-id",
            "12",
            "--message-id",
            "34",
            "--title",
            "  Follow-up  ",
            "--participant",
            "56",
        ])
        .unwrap();
        let Command::Chats {
            command: ChatsCommand::Subthread(args),
        } = cli.command
        else {
            panic!("expected subthread command");
        };
        let input = args.input().unwrap();
        assert_eq!(input.parent_chat_id, 12);
        assert_eq!(input.parent_message_id, Some(34));
        assert_eq!(input.title.as_deref(), Some("Follow-up"));
        assert_eq!(input.participants[0].user_id, Some(56));

        let cli =
            Cli::try_parse_from(["inline", "chats", "move", "--chat-id", "12", "--home"]).unwrap();
        let Command::Chats {
            command: ChatsCommand::Move(args),
        } = cli.command
        else {
            panic!("expected move command");
        };
        assert_eq!(
            args.input().unwrap(),
            proto::MoveThreadInput {
                chat_id: 12,
                space_id: None,
            }
        );

        for operation in [
            "archive",
            "unarchive",
            "follow",
            "unfollow",
            "follow-default",
        ] {
            let cli = Cli::try_parse_from(["inline", "chats", operation, "-c", "12"])
                .unwrap_or_else(|error| panic!("{operation}: {error}"));
            assert!(matches!(cli.command, Command::Chats { .. }));
        }
        assert!(Cli::try_parse_from(["inline", "chats", "follow", "-u", "12"]).is_err());
    }

    #[test]
    fn notification_pin_and_session_commands_are_agent_safe() {
        let cli = Cli::try_parse_from([
            "inline",
            "notifications",
            "set-chat",
            "-u",
            "42",
            "--mode",
            "inherit",
        ])
        .unwrap();
        let Command::Notifications {
            command: NotificationsCommand::SetChat(args),
        } = cli.command
        else {
            panic!("expected per-chat notifications");
        };
        let input = args.input().unwrap();
        assert!(input.notification_settings.is_none());
        assert!(matches!(
            input.peer_id.unwrap().r#type,
            Some(proto::input_peer::Type::User(proto::InputPeerUser {
                user_id: 42
            }))
        ));

        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "unpin",
            "-c",
            "12",
            "--message-id",
            "34",
        ])
        .unwrap();
        let Command::Messages {
            command: MessagesCommand::Unpin(args),
        } = cli.command
        else {
            panic!("expected unpin command");
        };
        let input = args.input(true).unwrap();
        assert_eq!(input.message_id, 34);
        assert!(input.unpin);

        assert!(matches!(
            Cli::try_parse_from(["inline", "auth", "sessions"])
                .unwrap()
                .command,
            Command::Auth {
                command: AuthCommand::Sessions
            }
        ));
        let cli = Cli::try_parse_from([
            "inline",
            "auth",
            "revoke-session",
            "--session-id",
            "99",
            "--yes",
            "--json",
        ])
        .unwrap();
        assert!(matches!(
            cli.command,
            Command::Auth {
                command: AuthCommand::RevokeSession(AuthRevokeSessionArgs {
                    session_id: 99,
                    yes: true,
                })
            }
        ));
        assert!(cli.json);
    }

    #[test]
    fn parses_thread_aliases_to_chats() {
        for alias in ["chat", "thread", "threads"] {
            let cli = Cli::try_parse_from(["inline", alias, "list"]).unwrap();
            assert!(matches!(
                cli.command,
                Command::Chats {
                    command: ChatsCommand::List(_)
                }
            ));
        }
    }

    #[test]
    fn chats_list_subthread_discovery_is_opt_in() {
        for (argv, expected) in [
            (vec!["inline", "chats", "list"], false),
            (
                vec!["inline", "chats", "list", "--include-subthreads", "--json"],
                true,
            ),
        ] {
            let cli = Cli::try_parse_from(argv).unwrap();
            match cli.command {
                Command::Chats {
                    command: ChatsCommand::List(args),
                } => assert_eq!(args.include_subthreads, expected),
                _ => panic!("expected chats list"),
            }
        }
    }

    #[test]
    fn parses_chats_rename() {
        let cli = Cli::try_parse_from([
            "inline",
            "chats",
            "rename",
            "--chat-id",
            "12",
            "--title",
            "New title",
        ])
        .unwrap();
        match cli.command {
            Command::Chats {
                command: ChatsCommand::Rename(args),
            } => {
                assert_eq!(args.chat_id, 12);
                assert_eq!(args.title, "New title");
                assert_eq!(args.emoji, None);
            }
            _ => panic!("expected chats rename"),
        }
    }

    #[test]
    fn parses_messages_forward() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "forward",
            "--from-chat-id",
            "1",
            "--message-id",
            "10",
            "--message-id",
            "11",
            "--to-chat-id",
            "2",
            "--no-header",
        ])
        .unwrap();
        match cli.command {
            Command::Messages {
                command: MessagesCommand::Forward(args),
            } => {
                assert_eq!(args.from_chat_id, Some(1));
                assert_eq!(args.from_user_id, None);
                assert_eq!(args.message_ids, vec!["10", "11"]);
                assert_eq!(args.to_chat_id, Some(2));
                assert_eq!(args.to_user_id, None);
                assert!(args.no_header);
            }
            _ => panic!("expected messages forward"),
        }
    }

    #[test]
    fn parses_messages_forward_between_user_peers() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "forward",
            "--from-user-id",
            "42",
            "--message-id",
            "10",
            "--to-user-id",
            "84",
        ])
        .unwrap();
        match cli.command {
            Command::Messages {
                command: MessagesCommand::Forward(args),
            } => {
                assert_eq!(args.from_chat_id, None);
                assert_eq!(args.from_user_id, Some(42));
                assert_eq!(args.message_ids, vec!["10"]);
                assert_eq!(args.to_chat_id, None);
                assert_eq!(args.to_user_id, Some(84));
                assert!(!args.no_header);
            }
            _ => panic!("expected messages forward"),
        }
    }

    #[test]
    fn forward_peer_ids_are_structured_invalid_args() {
        let err = validate_positive_id_arg("--from-chat-id", 0).unwrap_err();
        let cli_err = err.downcast_ref::<CliError>().unwrap();
        assert_eq!(cli_err.code, "invalid_args");
        assert!(cli_err.message.contains("--from-chat-id"));

        let err = validate_positive_id_arg("--to-user-id", -1).unwrap_err();
        let cli_err = err.downcast_ref::<CliError>().unwrap();
        assert_eq!(cli_err.code, "invalid_args");
        assert!(cli_err.message.contains("--to-user-id"));
    }

    #[test]
    fn export_media_download_options_validate_and_default() {
        let (media_dir, parallel) = resolve_export_media_download(
            true,
            None,
            None,
            Some(Path::new("out/feedback.md")),
            None,
        )
        .unwrap()
        .unwrap();
        assert_eq!(media_dir, PathBuf::from("out").join("feedback-media"));
        assert_eq!(parallel, 8);

        let (media_dir, parallel) =
            resolve_export_media_download(true, Some(PathBuf::from("media")), Some(4), None, None)
                .unwrap()
                .unwrap();
        assert_eq!(media_dir, PathBuf::from("media"));
        assert_eq!(parallel, 4);

        let bundle_dir = std::env::temp_dir().join(format!(
            "inline-cli-export-bundle-test-{}-{}",
            std::process::id(),
            current_epoch_seconds()
        ));
        fs::create_dir_all(&bundle_dir).unwrap();
        let output_path = resolve_export_output_path(
            Some(bundle_dir.clone()),
            Some(&bundle_dir),
            MessageExportFormat::Markdown,
        )
        .unwrap();
        assert_eq!(output_path, bundle_dir.join("transcript.md"));
        let (media_dir, _) =
            resolve_export_media_download(true, None, None, Some(&output_path), Some(&bundle_dir))
                .unwrap()
                .unwrap();
        assert_eq!(media_dir, bundle_dir.join("media"));

        let bundle_dir = PathBuf::from("feedback-bundle");
        let output_path = resolve_export_output_path(
            Some(bundle_dir.clone()),
            Some(&bundle_dir),
            MessageExportFormat::Markdown,
        )
        .unwrap();
        assert_eq!(output_path, bundle_dir.join("transcript.md"));

        let err =
            resolve_export_media_download(false, Some(PathBuf::from("media")), None, None, None)
                .unwrap_err();
        let cli_err = err.downcast_ref::<CliError>().unwrap();
        assert_eq!(cli_err.code, "invalid_args");
        assert!(cli_err.message.contains("--download-media"));
    }

    #[test]
    fn parses_typing_commands() {
        let cli = Cli::try_parse_from(["inline", "typing", "start", "--chat-id", "1"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Typing {
                command: TypingCommand::Start(_)
            }
        ));

        let cli = Cli::try_parse_from(["inline", "typing", "stop", "--user-id", "2"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Typing {
                command: TypingCommand::Stop(_)
            }
        ));
    }

    #[test]
    fn parses_bots_commands() {
        let cli = Cli::try_parse_from(["inline", "bots", "list"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Bots {
                command: BotsCommand::List(_)
            }
        ));

        let cli = Cli::try_parse_from([
            "inline",
            "bot",
            "create",
            "--name",
            "My Bot",
            "--username",
            "my_bot",
        ])
        .unwrap();
        match cli.command {
            Command::Bots {
                command: BotsCommand::Create(args),
            } => {
                assert_eq!(args.name, "My Bot");
                assert_eq!(args.username, "my_bot");
                assert_eq!(args.add_to_space, None);
            }
            _ => panic!("expected bots create"),
        }

        let cli =
            Cli::try_parse_from(["inline", "bots", "reveal-token", "--bot-user-id", "9"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Bots {
                command: BotsCommand::RevealToken(_)
            }
        ));
    }

    #[test]
    fn parses_bot_management_commands() {
        let cli = Cli::try_parse_from(["inline", "bots", "view", "--bot-user-id", "9"]).unwrap();
        match cli.command {
            Command::Bots {
                command: BotsCommand::Get(args),
            } => assert_eq!(args.bot_user_id, 9),
            _ => panic!("expected bots get"),
        }

        let cli = Cli::try_parse_from([
            "inline",
            "bots",
            "update",
            "--bot-user-id",
            "9",
            "--name",
            "Deploy",
            "--username",
            "deploy_bot",
        ])
        .unwrap();
        match cli.command {
            Command::Bots {
                command: BotsCommand::Update(args),
            } => {
                assert_eq!(args.name.as_deref(), Some("Deploy"));
                assert_eq!(args.username.as_deref(), Some("deploy_bot"));
            }
            _ => panic!("expected bots update"),
        }
        assert!(
            Cli::try_parse_from(["inline", "bots", "update", "--bot-user-id", "9"]).is_err(),
            "update needs --name or --username"
        );

        let cli = Cli::try_parse_from([
            "inline",
            "bots",
            "set-photo",
            "--bot-user-id",
            "9",
            "--file",
            "./avatar.png",
        ])
        .unwrap();
        match cli.command {
            Command::Bots {
                command: BotsCommand::SetPhoto(args),
            } => assert_eq!(args.file, PathBuf::from("./avatar.png")),
            _ => panic!("expected bots set-photo"),
        }
        assert!(
            Cli::try_parse_from(["inline", "bots", "set-photo", "--bot-user-id", "9"]).is_err()
        );

        for (name, expected) in [("remove-photo", 0), ("clear-avatar", 1)] {
            let cli = Cli::try_parse_from(["inline", "bots", name, "--bot-user-id", "9"]).unwrap();
            let matched = match cli.command {
                Command::Bots {
                    command: BotsCommand::RemovePhoto(_),
                } => 0,
                Command::Bots {
                    command: BotsCommand::ClearAvatar(_),
                } => 1,
                _ => -1,
            };
            assert_eq!(matched, expected, "{name}");
        }

        let cli =
            Cli::try_parse_from(["inline", "bots", "rotate-token", "--bot-user-id", "9"]).unwrap();
        match cli.command {
            Command::Bots {
                command: BotsCommand::RotateToken(args),
            } => assert!(!args.yes),
            _ => panic!("expected bots rotate-token"),
        }

        let cli =
            Cli::try_parse_from(["inline", "bots", "settings", "--bot-user-id", "9"]).unwrap();
        match cli.command {
            Command::Bots {
                command: BotsCommand::Settings(args),
            } => assert_eq!(args.output_mode, None),
            _ => panic!("expected bots settings"),
        }
        let cli = Cli::try_parse_from([
            "inline",
            "bots",
            "settings",
            "--bot-user-id",
            "9",
            "--output-mode",
            "friendly",
        ])
        .unwrap();
        match cli.command {
            Command::Bots {
                command: BotsCommand::Settings(args),
            } => assert_eq!(args.output_mode, Some(bots::BotOutputMode::Friendly)),
            _ => panic!("expected bots settings"),
        }
        let cli = Cli::try_parse_from([
            "inline",
            "bots",
            "settings",
            "--bot-user-id",
            "9",
            "--chat-id",
            "7",
            "--output-mode",
            "default",
        ])
        .unwrap();
        match cli.command {
            Command::Bots {
                command: BotsCommand::Settings(args),
            } => {
                assert_eq!(args.chat_id, Some(7));
                assert_eq!(args.output_mode, Some(bots::BotOutputMode::Default));
            }
            _ => panic!("expected bots settings"),
        }
        assert!(
            Cli::try_parse_from([
                "inline",
                "bots",
                "settings",
                "--bot-user-id",
                "9",
                "--output-mode",
                "loud",
            ])
            .is_err()
        );

        let cli =
            Cli::try_parse_from(["inline", "bots", "access", "ls", "--bot-user-id", "9"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Bots {
                command: BotsCommand::Access {
                    command: BotsAccessCommand::List(_)
                }
            }
        ));

        let cli = Cli::try_parse_from([
            "inline",
            "bots",
            "access",
            "grant",
            "--bot-user-id",
            "9",
            "--user-id",
            "7",
        ])
        .unwrap();
        match cli.command {
            Command::Bots {
                command:
                    BotsCommand::Access {
                        command: BotsAccessCommand::Grant(args),
                    },
            } => {
                assert_eq!(args.subject.user_id, Some(7));
                assert!(args.operations.is_empty());
            }
            _ => panic!("expected bots access grant"),
        }

        let cli = Cli::try_parse_from([
            "inline",
            "bots",
            "access",
            "grant",
            "--bot-user-id",
            "9",
            "--user-id",
            "7",
            "--operations",
            "invoke,steer,approve",
        ])
        .unwrap();
        match cli.command {
            Command::Bots {
                command:
                    BotsCommand::Access {
                        command: BotsAccessCommand::Grant(args),
                    },
            } => assert_eq!(
                args.operations,
                vec![
                    bots::BotGrantOperation::Invoke,
                    bots::BotGrantOperation::Steer,
                    bots::BotGrantOperation::Approve
                ]
            ),
            _ => panic!("expected bots access grant"),
        }

        let cli = Cli::try_parse_from([
            "inline",
            "bots",
            "access",
            "revoke",
            "--bot-user-id",
            "9",
            "--user-id",
            "7",
        ])
        .unwrap();
        match cli.command {
            Command::Bots {
                command:
                    BotsCommand::Access {
                        command: BotsAccessCommand::Revoke(args),
                    },
            } => assert_eq!(
                (args.selection.bot_user_ids, args.subject.user_id),
                (vec![9], Some(7))
            ),
            _ => panic!("expected bots access revoke"),
        }
    }

    #[test]
    fn parses_bulk_bot_settings_and_access() {
        let settings = |argv: &[&str]| -> BotsSettingsArgs {
            let mut full = vec!["inline", "bots", "settings"];
            full.extend_from_slice(argv);
            match Cli::try_parse_from(full).unwrap().command {
                Command::Bots {
                    command: BotsCommand::Settings(args),
                } => args,
                _ => panic!("expected bots settings"),
            }
        };

        // No bot named: the overview of every bot you own.
        let args = settings(&[]);
        assert!(args.selection.bot_user_ids.is_empty() && !args.selection.all);

        let args = settings(&["--all", "--output-mode", "friendly"]);
        assert!(args.selection.all);
        assert_eq!(args.output_mode, Some(bots::BotOutputMode::Friendly));

        let args = settings(&[
            "--bot-user-id",
            "1,2",
            "--bot-user-id",
            "3",
            "--output-mode",
            "detailed",
        ]);
        assert_eq!(args.selection.bot_user_ids, vec![1, 2, 3]);

        let args = settings(&[
            "-f",
            "hermes",
            "--except",
            "4,5",
            "--include-managed",
            "--output-mode",
            "friendly",
            "--dry-run",
        ]);
        assert_eq!(args.selection.filter.as_deref(), Some("hermes"));
        assert_eq!(args.selection.except, vec![4, 5]);
        assert!(args.selection.include_managed && args.dry_run);

        for conflicting in [
            &[
                "--bot-user-id",
                "1",
                "--chat-id",
                "7",
                "--output-mode",
                "friendly",
                "--dry-run",
            ][..],
            &["--bot-user-id", "1", "--all"][..],
            &["--bot-user-id", "1", "--filter", "x"][..],
            &["--bot-user-id", "1", "--except", "2"][..],
        ] {
            let mut full = vec!["inline", "bots", "settings"];
            full.extend_from_slice(conflicting);
            assert!(Cli::try_parse_from(full).is_err(), "{conflicting:?}");
        }

        for (name, all) in [("close", true), ("open", false)] {
            let mut argv = vec!["inline", "bots", "access", name];
            if all {
                argv.push("--all");
            } else {
                argv.extend(["--bot-user-id", "9"]);
            }
            let cli = Cli::try_parse_from(argv).unwrap();
            let args = match cli.command {
                Command::Bots {
                    command:
                        BotsCommand::Access {
                            command: BotsAccessCommand::Close(args) | BotsAccessCommand::Open(args),
                        },
                } => args,
                _ => panic!("expected bots access {name}"),
            };
            assert_eq!(args.selection.all, all);
        }

        let cli = Cli::try_parse_from([
            "inline",
            "bots",
            "access",
            "grant",
            "--all",
            "--user-id",
            "7",
            "--admin",
        ])
        .unwrap();
        match cli.command {
            Command::Bots {
                command:
                    BotsCommand::Access {
                        command: BotsAccessCommand::Grant(args),
                    },
            } => assert!(args.selection.all && args.admin && args.subject.user_id == Some(7)),
            _ => panic!("expected bots access grant"),
        }

        let cli = Cli::try_parse_from(["inline", "bots", "access", "ls"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Bots {
                command: BotsCommand::Access {
                    command: BotsAccessCommand::List(_)
                }
            }
        ));
    }

    #[test]
    fn parses_hidden_codex_bridge_dev_command() {
        let cli = Cli::try_parse_from([
            "inline",
            "bridge",
            "dev",
            "codex",
            "--folder",
            "/tmp/project",
        ])
        .unwrap();
        match cli.command {
            Command::Bridge {
                command:
                    BridgeCommand::Dev {
                        command: BridgeDevCommand::Codex(args),
                    },
            } => assert_eq!(args.folder, PathBuf::from("/tmp/project")),
            _ => panic!("expected hidden Codex bridge development command"),
        }
    }

    #[test]
    fn parses_hidden_typing_observer() {
        let cli = Cli::try_parse_from([
            "inline",
            "bridge",
            "dev",
            "observe-typing",
            "--bot-user-id",
            "17",
            "--timeout-seconds",
            "12",
        ])
        .unwrap();
        match cli.command {
            Command::Bridge {
                command:
                    BridgeCommand::Dev {
                        command: BridgeDevCommand::ObserveTyping(args),
                    },
            } => {
                assert_eq!(args.bot_user_id, 17);
                assert_eq!(args.timeout_seconds, 12);
            }
            _ => panic!("expected hidden typing observer development command"),
        }
    }

    #[test]
    fn parses_machine_setup_without_a_target() {
        let cli = Cli::try_parse_from(["inline", "setup"]).unwrap();
        match cli.command {
            Command::Setup {
                command: None,
                machine,
            } => {
                assert!(machine.folder.is_none());
                assert!(machine.only.is_empty());
            }
            _ => panic!("expected machine setup"),
        }
        let cli = Cli::try_parse_from([
            "inline",
            "setup",
            "--only",
            "codex,claude",
            "--folder",
            "/tmp/project",
        ])
        .unwrap();
        match cli.command {
            Command::Setup {
                command: None,
                machine,
            } => {
                assert_eq!(
                    machine.only,
                    vec![agents::AgentTarget::Codex, agents::AgentTarget::Claude]
                );
                assert_eq!(machine.folder, Some(PathBuf::from("/tmp/project")));
            }
            _ => panic!("expected machine setup"),
        }
        // Machine options belong to the no-target form only.
        assert!(Cli::try_parse_from(["inline", "setup", "--only", "codex", "codex"]).is_err());
        assert!(Cli::try_parse_from(["inline", "setup", "--only", "nope"]).is_err());
    }

    #[test]
    fn parses_dots_setup() {
        let cli = Cli::try_parse_from(["inline", "setup", "dots", "--name", "Pip"]).unwrap();
        match cli.command {
            Command::Setup {
                command: Some(SetupCommand::Dots(args)),
                ..
            } => assert_eq!(args.name.as_deref(), Some("Pip")),
            _ => panic!("expected dots setup"),
        }
        assert!(Cli::try_parse_from(["inline", "setup", "dots", "--folder", "/tmp"]).is_err());
        let cli = Cli::try_parse_from(["inline", "setup", "dots", "--no-service"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Setup {
                command: Some(SetupCommand::Dots(SetupDotsArgs {
                    no_service: true,
                    ..
                })),
                ..
            }
        ));
    }

    #[test]
    fn parses_all_provider_setup_and_bridge_lifecycle_commands() {
        for provider in [
            "codex",
            "opencode",
            "claude",
            "amp",
            "antigravity",
            "pi",
            "grok",
        ] {
            let cli = Cli::try_parse_from([
                "inline",
                "setup",
                provider,
                "--folder",
                "/tmp/project",
                "--name",
                "Mo's Builder",
            ])
            .unwrap();
            let args = match cli.command {
                Command::Setup {
                    command: Some(SetupCommand::Codex(args)),
                    ..
                }
                | Command::Setup {
                    command: Some(SetupCommand::Opencode(args)),
                    ..
                }
                | Command::Setup {
                    command: Some(SetupCommand::Claude(args)),
                    ..
                }
                | Command::Setup {
                    command: Some(SetupCommand::Amp(args)),
                    ..
                }
                | Command::Setup {
                    command: Some(SetupCommand::Antigravity(args)),
                    ..
                }
                | Command::Setup {
                    command: Some(SetupCommand::Pi(args)),
                    ..
                }
                | Command::Setup {
                    command: Some(SetupCommand::Grok(args)),
                    ..
                } => args,
                _ => panic!("expected provider setup command"),
            };
            assert_eq!(args.folder, Some(PathBuf::from("/tmp/project")));
            assert_eq!(args.name.as_deref(), Some("Mo's Builder"));
        }
        for (argument, expected) in [
            ("status", "status"),
            ("start", "start"),
            ("stop", "stop"),
            ("restart", "restart"),
            ("refresh", "refresh"),
            ("doctor", "doctor"),
            ("uninstall", "uninstall"),
        ] {
            let cli = Cli::try_parse_from(["inline", "bridge", argument]).unwrap();
            let actual = match cli.command {
                Command::Bridge {
                    command: BridgeCommand::Status,
                } => "status",
                Command::Bridge {
                    command: BridgeCommand::Start,
                } => "start",
                Command::Bridge {
                    command: BridgeCommand::Stop,
                } => "stop",
                Command::Bridge {
                    command: BridgeCommand::Restart,
                } => "restart",
                Command::Bridge {
                    command: BridgeCommand::Refresh,
                } => "refresh",
                Command::Bridge {
                    command: BridgeCommand::Doctor,
                } => "doctor",
                Command::Bridge {
                    command: BridgeCommand::Uninstall,
                } => "uninstall",
                _ => panic!("expected bridge lifecycle command"),
            };
            assert_eq!(actual, expected);
        }

        let cli = Cli::try_parse_from(["inline", "bridge", "run", "--config", "/tmp/config.json"])
            .unwrap();
        assert!(matches!(
            cli.command,
            Command::Bridge {
                command: BridgeCommand::Run(BridgeRunArgs { .. })
            }
        ));

        let cli = Cli::try_parse_from([
            "inline",
            "bridge",
            "provider-host",
            "--provider-id",
            "codex",
            "--lock-file",
            "/tmp/provider.lock",
            "--",
            "/opt/provider",
            "--agent-mode",
        ])
        .unwrap();
        let Command::Bridge {
            command: BridgeCommand::ProviderHost(args),
        } = cli.command
        else {
            panic!("expected hidden provider host command");
        };
        assert_eq!(args.lock_file, PathBuf::from("/tmp/provider.lock"));
        assert_eq!(args.provider_id.as_deref(), Some("codex"));
        assert_eq!(
            args.command,
            [
                OsString::from("/opt/provider"),
                OsString::from("--agent-mode")
            ]
        );

        // An older bridge service may still invoke a newly installed host
        // executable without the attribution flag during an update.
        let legacy = Cli::try_parse_from([
            "inline",
            "bridge",
            "provider-host",
            "--lock-file",
            "/tmp/provider.lock",
            "--",
            "/opt/provider",
        ])
        .expect("legacy provider host invocation parses");
        assert!(matches!(
            legacy.command,
            Command::Bridge {
                command: BridgeCommand::ProviderHost(BridgeProviderHostArgs {
                    provider_id: None,
                    ..
                })
            }
        ));

        let cli = Cli::try_parse_from(["inline", "bridge", "inline-tools-mcp"])
            .expect("hidden Inline tools MCP command parses");
        assert!(matches!(
            cli.command,
            Command::Bridge {
                command: BridgeCommand::InlineToolsMcp
            }
        ));
    }

    #[test]
    fn parses_workspace_add_and_list_without_exposing_a_path_flag() {
        let add = Cli::try_parse_from([
            "inline",
            "bridge",
            "workspace",
            "add",
            "/tmp/project",
            "--provider",
            "codex",
        ])
        .expect("workspace add parses");
        assert!(matches!(
            add.command,
            Command::Bridge {
                command: BridgeCommand::Workspace {
                    command: BridgeWorkspaceCommand::Add { path, provider: Some(provider) }
                }
            } if path.as_path() == std::path::Path::new("/tmp/project") && provider == "codex"
        ));
        let list = Cli::try_parse_from(["inline", "bridge", "workspace", "list"])
            .expect("workspace list parses");
        assert!(matches!(
            list.command,
            Command::Bridge {
                command: BridgeCommand::Workspace {
                    command: BridgeWorkspaceCommand::List { provider: None }
                }
            }
        ));
    }

    fn send_signature(extra: &[&str]) -> Result<MessageSignatureArgs, clap::Error> {
        let mut argv = vec!["inline", "messages", "send", "--chat-id", "1", "-m", "hi"];
        argv.extend_from_slice(extra);
        match Cli::try_parse_from(argv)?.command {
            Command::Messages {
                command: MessagesCommand::Send(args),
            } => Ok(args.signature),
            _ => panic!("expected messages send"),
        }
    }

    fn via_source(via: Option<proto::InputMessageVia>) -> Option<proto::input_message_via::Source> {
        via.and_then(|via| via.source)
    }

    #[test]
    fn signs_sends_with_the_detected_agent_unless_asked_not_to() {
        use proto::input_message_via::Source;
        let plain = send_signature(&[]).unwrap();
        assert_eq!(
            via_source(message_via_input(&plain, Some("claude-code")).unwrap()),
            Some(Source::App("claude-code".into()))
        );
        assert_eq!(
            message_via_input(&plain, None).unwrap(),
            None,
            "a person in a plain terminal"
        );

        let as_me = send_signature(&["--as-me"]).unwrap();
        assert_eq!(message_via_input(&as_me, Some("codex")).unwrap(), None);

        let named = send_signature(&["--via", " Codex "]).unwrap();
        assert_eq!(
            via_source(message_via_input(&named, Some("claude-code")).unwrap()),
            Some(Source::App("codex".into()))
        );

        let bot = send_signature(&["--via-bot", "4521"]).unwrap();
        assert_eq!(
            via_source(message_via_input(&bot, Some("codex")).unwrap()),
            Some(Source::BotUserId(4521))
        );
    }

    #[test]
    fn rejects_conflicting_or_empty_signatures() {
        assert!(send_signature(&["--as-me", "--via", "codex"]).is_err());
        assert!(send_signature(&["--as-me", "--via-bot", "1"]).is_err());
        assert!(send_signature(&["--via", "codex", "--via-bot", "1"]).is_err());
        assert!(message_via_input(&send_signature(&["--via", " "]).unwrap(), None).is_err());
        assert!(message_via_input(&send_signature(&["--via-bot", "0"]).unwrap(), None).is_err());
    }

    #[test]
    fn labels_signed_sends_for_people() {
        use proto::input_message_via::Source;
        let app = |app: &str| {
            Some(proto::InputMessageVia {
                source: Some(Source::App(app.into())),
            })
        };
        assert_eq!(
            message_via_label(&app("claude-code")).as_deref(),
            Some("Sent via Claude Code")
        );
        assert_eq!(
            message_via_label(&app("mystery")).as_deref(),
            Some("Sent via an AI agent")
        );
        assert_eq!(message_via_label(&None), None);
    }

    #[test]
    fn parses_global_and_provider_operator_allowlist_commands() {
        let global = Cli::try_parse_from(["inline", "bridge", "operators", "add", "123"])
            .expect("global operator add parses");
        assert!(matches!(
            global.command,
            Command::Bridge {
                command: BridgeCommand::Operators {
                    command: BridgeOperatorsCommand::Add {
                        user_id: 123,
                        provider: None
                    }
                }
            }
        ));

        let provider = Cli::try_parse_from([
            "inline",
            "bridge",
            "operators",
            "remove",
            "456",
            "--provider",
            "claude",
        ])
        .expect("provider operator remove parses");
        assert!(matches!(
            provider.command,
            Command::Bridge {
                command: BridgeCommand::Operators {
                    command: BridgeOperatorsCommand::Remove {
                        user_id: 456,
                        provider: Some(provider)
                    }
                }
            } if provider == "claude"
        ));

        assert!(Cli::try_parse_from(["inline", "bridge", "operators", "add", "0"]).is_err());
    }

    #[test]
    fn users_search_aliases_to_list() {
        let cli = Cli::try_parse_from(["inline", "users", "search"]).unwrap();
        assert!(matches!(
            cli.command,
            Command::Users {
                command: UsersCommand::List(_)
            }
        ));
    }

    #[test]
    fn message_text_aliases_parse_for_send_and_edit() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "send",
            "--chat-id",
            "1",
            "--message",
            "hi",
        ])
        .unwrap();
        match cli.command {
            Command::Messages {
                command: MessagesCommand::Send(args),
            } => assert_eq!(args.text.as_deref(), Some("hi")),
            _ => panic!("expected messages send"),
        }

        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "send",
            "--chat-id",
            "1",
            "--msg",
            "hi2",
        ])
        .unwrap();
        match cli.command {
            Command::Messages {
                command: MessagesCommand::Send(args),
            } => assert_eq!(args.text.as_deref(), Some("hi2")),
            _ => panic!("expected messages send"),
        }

        let cli = Cli::try_parse_from(["inline", "messages", "send", "--chat-id", "1", "-m", "h"])
            .unwrap();
        match cli.command {
            Command::Messages {
                command: MessagesCommand::Send(args),
            } => assert_eq!(args.text.as_deref(), Some("h")),
            _ => panic!("expected messages send"),
        }

        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "edit",
            "--chat-id",
            "1",
            "--message-id",
            "2",
            "--msg",
            "updated",
        ])
        .unwrap();
        match cli.command {
            Command::Messages {
                command: MessagesCommand::Edit(args),
            } => assert_eq!(args.text.as_deref(), Some("updated")),
            _ => panic!("expected messages edit"),
        }
    }

    #[test]
    fn message_sources_preserve_markdown_indentation_and_mention_offsets() {
        let markdown = "    code();\n\n# Update\n\n**Ready** ~~old~~ ==new== <u>reviewed</u> $x^2$\n\n| Task | Status |\n| --- | --- |\n| Tests | Passed |\n";
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("message.md");
        std::fs::write(&path, markdown).unwrap();
        assert_eq!(
            resolve_message_source(Some(markdown.into()), false, None).unwrap(),
            Some(markdown.into())
        );
        assert_eq!(
            resolve_message_source(None, false, Some(&path)).unwrap(),
            Some(markdown.into())
        );

        let literal = "  😀 @Sam **literal**\n";
        let entities = parse_mention_entities(&["42:5:4".into()]).unwrap();
        let text = resolve_message_caption(Some(literal.into()), false)
            .unwrap()
            .unwrap();
        assert_eq!(text, literal);
        assert!(!parse_markdown_for_entities(&entities));
        let mention = &entities.unwrap().entities[0];
        let utf16: Vec<u16> = text.encode_utf16().collect();
        assert_eq!(
            String::from_utf16(
                &utf16[mention.offset as usize..(mention.offset + mention.length) as usize]
            )
            .unwrap(),
            "@Sam"
        );
    }

    #[test]
    fn message_edit_enables_inline_markdown_parsing() {
        let peer = input_peer_from_args(Some(1), None).unwrap();
        let input = edit_message_input(peer, 2, "updated **Markdown**".to_string(), true);

        assert_eq!(input.parse_markdown, Some(true));
    }

    #[test]
    fn plain_text_sends_and_edits_without_markdown_parsing() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "send",
            "-c",
            "1",
            "--plain-text",
            "--text",
            "> Accept: */*",
        ])
        .unwrap();
        let Command::Messages {
            command: MessagesCommand::Send(args),
        } = cli.command
        else {
            panic!("expected message send")
        };
        assert!(args.plain_text);

        let peer = input_peer_from_args(Some(1), None).unwrap();
        let input = edit_message_input(peer, 2, "> Accept: */*".to_string(), false);
        assert_eq!(input.parse_markdown, Some(false));
    }

    #[test]
    fn explicit_mention_entities_keep_cli_input_literal() {
        assert!(parse_markdown_for_entities(&None));
        assert!(!parse_markdown_for_entities(&Some(
            proto::MessageEntities {
                entities: Vec::new(),
            }
        )));
    }

    #[test]
    fn peer_args_conflict_at_parse_time() {
        let err = Cli::try_parse_from([
            "inline",
            "messages",
            "list",
            "--chat-id",
            "1",
            "--user-id",
            "2",
        ])
        .err()
        .unwrap();
        assert_eq!(err.kind(), clap::error::ErrorKind::ArgumentConflict);
    }

    #[test]
    fn reply_thread_flags_parse_and_conflict() {
        let parse =
            |args: &[&str]| Cli::try_parse_from(["inline", "messages"].iter().chain(args).copied());

        let Command::Messages {
            command: MessagesCommand::List(args),
        } = parse(&["list", "--chat-id", "1", "--include-threads"])
            .unwrap()
            .command
        else {
            panic!("expected messages list");
        };
        assert!(args.include_threads);
        assert_eq!(args.thread_limit, DEFAULT_THREAD_REPLY_LIMIT);

        let Command::Messages {
            command: MessagesCommand::List(args),
        } = parse(&["list", "--chat-id", "1", "--thread", "7"])
            .unwrap()
            .command
        else {
            panic!("expected messages list");
        };
        assert_eq!(args.thread, Some(7));

        let Command::Messages {
            command: MessagesCommand::Send(args),
        } = parse(&[
            "send",
            "--chat-id",
            "1",
            "--thread",
            "7",
            "--reply-to",
            "8",
            "--text",
            "hi",
        ])
        .unwrap()
        .command
        else {
            panic!("expected messages send");
        };
        assert_eq!((args.thread, args.reply_to), (Some(7), Some(8)));

        for (args, kind) in [
            (
                &["list", "--chat-id", "1", "--thread-limit", "3"][..],
                clap::error::ErrorKind::MissingRequiredArgument,
            ),
            (
                &[
                    "list",
                    "--chat-id",
                    "1",
                    "--thread",
                    "7",
                    "--include-threads",
                ][..],
                clap::error::ErrorKind::ArgumentConflict,
            ),
            (
                &["list", "--chat-id", "1", "--include-threads", "--ids"][..],
                clap::error::ErrorKind::ArgumentConflict,
            ),
            (
                &["send", "--user-id", "2", "--thread", "7", "--text", "hi"][..],
                clap::error::ErrorKind::ArgumentConflict,
            ),
        ] {
            assert_eq!(parse(args).err().unwrap().kind(), kind, "{args:?}");
        }
    }

    #[test]
    fn reply_thread_creation_anchors_the_parent_message() {
        let input = reply_thread_input(12, 34);
        assert_eq!(input.parent_chat_id, 12);
        assert_eq!(input.parent_message_id, Some(34));
        assert_eq!(input.title, None);
        assert!(input.participants.is_empty());

        let parent = proto::Message {
            id: 34,
            chat_id: 12,
            ..Default::default()
        };
        assert_eq!(
            no_reply_thread_message(&parent),
            "Message 34 has no reply thread. Reply in a new thread with: inline messages send --chat-id 12 --thread 34 --text TEXT"
        );
    }

    #[test]
    fn included_thread_replies_are_listed_in_json() {
        let parent = proto::Message {
            id: 412,
            replies: Some(proto::MessageReplies {
                chat_id: 11702,
                reply_count: 2,
                ..Default::default()
            }),
            ..Default::default()
        };
        let thread = crate::message_output::message_thread_summary(&parent).unwrap();
        let reply = proto::Message {
            id: 3,
            chat_id: 11702,
            ..Default::default()
        };
        let payload = proto::GetChatHistoryResult {
            messages: vec![parent],
            ..Default::default()
        };
        let output = MessagePageWithThreadsOutput {
            page: MessagePage::new(&payload.messages, false),
            payload,
            thread_replies: vec![
                FetchedThreadReplies::new(412, &thread, Ok(vec![reply]), 10),
                FetchedThreadReplies::new(412, &thread, Err("denied".into()), 10),
            ],
            threads_skipped: 0,
        };
        let value = serde_json::to_value(&output).unwrap();
        assert_eq!(value["messages"][0]["replies"]["chat_id"], 11702);
        let replies = &value["threadReplies"];
        assert_eq!(replies[0]["parentMessageId"], 412);
        assert_eq!(replies[0]["chatId"], 11702);
        assert_eq!(replies[0]["kind"], "reply");
        assert_eq!(replies[0]["hasMore"], true);
        assert_eq!(replies[0]["messages"][0]["id"], 3);
        assert!(replies[0].get("error").is_none());
        assert_eq!(replies[1]["error"], "denied");
        assert_eq!(replies[1]["hasMore"], false);
        assert!(value.get("threadsSkipped").is_none());

        let mut output = output;
        output.threads_skipped = 4;
        let value = serde_json::to_value(&output).unwrap();
        assert_eq!(value["threadsSkipped"], 4);
    }

    #[test]
    fn parses_messages_get_with_user_peer() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "get",
            "--user-id",
            "42",
            "--message-id",
            "99",
            "--translate",
            "en",
        ])
        .unwrap();

        match cli.command {
            Command::Messages {
                command: MessagesCommand::Get(args),
            } => {
                assert_eq!(args.chat_id, None);
                assert_eq!(args.user_id, Some(42));
                assert_eq!(args.message_ids, vec!["99".to_string()]);
                assert_eq!(args.translate.as_deref(), Some("en"));
            }
            _ => panic!("expected messages get"),
        }
    }

    #[test]
    fn parses_messages_get_selector_values() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "get",
            "--chat-id",
            "42",
            "--message-id",
            "1,2,4",
            "--message-id",
            "10-12",
        ])
        .unwrap();

        match cli.command {
            Command::Messages {
                command: MessagesCommand::Get(args),
            } => {
                assert_eq!(args.chat_id, Some(42));
                assert_eq!(
                    args.message_ids,
                    vec!["1,2,4".to_string(), "10-12".to_string()]
                );
            }
            _ => panic!("expected messages get"),
        }
    }

    #[test]
    fn parses_messages_download_selector_values() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "download",
            "--chat-id",
            "42",
            "--message-id",
            "3,7",
            "--message-id",
            "13-14",
            "--dir",
            "./media",
            "--parallel",
            "4",
        ])
        .unwrap();

        match cli.command {
            Command::Messages {
                command: MessagesCommand::Download(args),
            } => {
                assert_eq!(args.chat_id, Some(42));
                assert_eq!(
                    args.message_ids,
                    vec!["3,7".to_string(), "13-14".to_string()]
                );
                assert_eq!(args.dir, Some(PathBuf::from("./media")));
                assert_eq!(args.parallel, 4);
            }
            _ => panic!("expected messages download"),
        }
    }

    #[test]
    fn parses_messages_download_history_window() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "download",
            "--chat-id",
            "42",
            "--from-msg-id",
            "600",
            "--limit",
            "50",
            "--dir",
            "./media",
            "--parallel",
            "4",
        ])
        .unwrap();

        match cli.command {
            Command::Messages {
                command: MessagesCommand::Download(args),
            } => {
                assert_eq!(args.chat_id, Some(42));
                assert!(args.message_ids.is_empty());
                assert_eq!(args.from_msg_id, Some(600));
                assert_eq!(args.limit, Some(50));
                assert_eq!(args.dir, Some(PathBuf::from("./media")));
                assert_eq!(args.parallel, 4);
            }
            _ => panic!("expected messages download"),
        }

        let err = Cli::try_parse_from([
            "inline",
            "messages",
            "download",
            "--chat-id",
            "42",
            "--message-id",
            "1",
            "--from-msg-id",
            "600",
            "--dir",
            "./media",
        ])
        .err()
        .unwrap();
        assert_eq!(err.kind(), clap::error::ErrorKind::ArgumentConflict);
    }

    #[test]
    fn parses_messages_export_formats_and_selectors() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "export",
            "--chat-id",
            "42",
            "--message-id",
            "91,92,100",
            "--format",
            "markdown",
            "--output",
            "feedback.md",
            "--download-media",
            "--media-dir",
            "feedback-media",
            "--parallel",
            "4",
        ])
        .unwrap();

        match cli.command {
            Command::Messages {
                command: MessagesCommand::Export(args),
            } => {
                assert_eq!(args.chat_id, Some(42));
                assert_eq!(args.message_ids, vec!["91,92,100".to_string()]);
                assert_eq!(args.format, Some(MessageExportFormat::Markdown));
                assert_eq!(args.output, Some(PathBuf::from("feedback.md")));
                assert!(args.download_media);
                assert_eq!(args.media_dir, Some(PathBuf::from("feedback-media")));
                assert_eq!(args.parallel, Some(4));
            }
            _ => panic!("expected messages export"),
        }
    }

    #[test]
    fn parses_messages_export_history_window() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "export",
            "--chat-id",
            "42",
            "--from-msg-id",
            "600",
            "--limit",
            "50",
            "--format",
            "markdown",
            "--output",
            "feedback.md",
        ])
        .unwrap();

        match cli.command {
            Command::Messages {
                command: MessagesCommand::Export(args),
            } => {
                assert_eq!(args.chat_id, Some(42));
                assert_eq!(args.from_msg_id, Some(600));
                assert_eq!(args.limit, Some(50));
                assert!(args.message_ids.is_empty());
                assert_eq!(args.format, Some(MessageExportFormat::Markdown));
                assert_eq!(args.output, Some(PathBuf::from("feedback.md")));
            }
            _ => panic!("expected messages export"),
        }
    }

    #[test]
    fn parses_messages_transcript_alias() {
        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "transcript",
            "--chat-id",
            "42",
            "--limit",
            "500",
            "--download-media",
            "--media-dir",
            "feedback-media",
            "--parallel",
            "4",
            "--output",
            "feedback.md",
        ])
        .unwrap();

        match cli.command {
            Command::Messages {
                command: MessagesCommand::Transcript(args),
            } => {
                assert_eq!(args.chat_id, Some(42));
                assert_eq!(args.limit, Some(500));
                assert_eq!(args.from_msg_id, None);
                assert_eq!(args.output, Some(PathBuf::from("feedback.md")));
                assert!(args.download_media);
                assert_eq!(args.media_dir, Some(PathBuf::from("feedback-media")));
                assert_eq!(args.parallel, Some(4));
            }
            _ => panic!("expected messages transcript"),
        }
    }

    #[test]
    fn destructive_yes_short_aliases_parse() {
        let cli =
            Cli::try_parse_from(["inline", "bots", "delete", "--bot-user-id", "1", "-y"]).unwrap();
        match cli.command {
            Command::Bots {
                command: BotsCommand::Delete(args),
            } => assert!(args.yes),
            _ => panic!("expected bots delete"),
        }

        let cli =
            Cli::try_parse_from(["inline", "chats", "delete", "--chat-id", "1", "-y"]).unwrap();
        match cli.command {
            Command::Chats {
                command: ChatsCommand::Delete(args),
            } => assert!(args.yes),
            _ => panic!("expected chats delete"),
        }

        let cli = Cli::try_parse_from([
            "inline",
            "messages",
            "delete",
            "--chat-id",
            "1",
            "--message-id",
            "2",
            "-y",
        ])
        .unwrap();
        match cli.command {
            Command::Messages {
                command: MessagesCommand::Delete(args),
            } => assert!(args.yes),
            _ => panic!("expected messages delete"),
        }

        let cli = Cli::try_parse_from([
            "inline",
            "spaces",
            "delete-member",
            "--space-id",
            "1",
            "--user-id",
            "2",
            "-y",
        ])
        .unwrap();
        match cli.command {
            Command::Spaces {
                command: SpacesCommand::DeleteMember(args),
            } => assert!(args.yes),
            _ => panic!("expected spaces delete-member"),
        }
    }

    #[test]
    fn invite_user_id_is_structured_invalid_args() {
        let args = SpacesInviteArgs {
            space_id: 1,
            user_id: Some(0),
            email: None,
            phone: None,
            admin: false,
            public_chats: false,
        };
        let err = invite_target_from_args(&args).unwrap_err();
        let cli_err = err.downcast_ref::<CliError>().unwrap();

        assert_eq!(cli_err.code, "invalid_args");
        assert!(cli_err.message.contains("--user-id"));
    }

    #[test]
    fn message_get_input_uses_exact_message_id() {
        let peer = input_peer_from_args(Some(123), None).unwrap();
        let input = get_messages_input_for_ids(&peer, &[456]);

        assert_eq!(input.message_ids, vec![456]);
        match input.peer_id.and_then(|peer| peer.r#type) {
            Some(proto::input_peer::Type::Chat(chat)) => assert_eq!(chat.chat_id, 123),
            other => panic!("expected chat peer, got {other:?}"),
        }
    }

    #[test]
    fn message_get_input_accepts_multiple_message_ids() {
        let peer = input_peer_from_args(Some(123), None).unwrap();
        let input = get_messages_input_for_ids(&peer, &[456, 789]);

        assert_eq!(input.message_ids, vec![456, 789]);
        match input.peer_id.and_then(|peer| peer.r#type) {
            Some(proto::input_peer::Type::Chat(chat)) => assert_eq!(chat.chat_id, 123),
            other => panic!("expected chat peer, got {other:?}"),
        }
    }

    #[test]
    fn message_get_input_supports_user_peer() {
        let peer = input_peer_from_args(None, Some(42)).unwrap();
        let input = get_messages_input_for_ids(&peer, &[456]);

        assert_eq!(input.message_ids, vec![456]);
        match input.peer_id.and_then(|peer| peer.r#type) {
            Some(proto::input_peer::Type::User(user)) => assert_eq!(user.user_id, 42),
            other => panic!("expected user peer, got {other:?}"),
        }
    }

    #[test]
    fn user_json_filter_trims_get_chats_payload_users() {
        let mut payload = proto::GetChatsResult {
            chats: vec![proto::Chat {
                id: 7,
                title: "unrelated-private-topic".into(),
                ..Default::default()
            }],
            messages: vec![proto::Message {
                id: 8,
                message: Some("unrelated-private-message".into()),
                ..Default::default()
            }],
            spaces: vec![proto::Space {
                id: 9,
                ..Default::default()
            }],
            dialogs: vec![proto::Dialog::default()],
            folders: vec![proto::DialogFolder::default()],
            users: vec![
                proto::User {
                    id: 1,
                    first_name: Some("Mona".to_string()),
                    username: Some("mona".to_string()),
                    ..Default::default()
                },
                proto::User {
                    id: 2,
                    first_name: Some("Sam".to_string()),
                    username: Some("sam".to_string()),
                    ..Default::default()
                },
            ],
            ..Default::default()
        };

        filter_users_payload(&mut payload, Some("mo"));

        let ids: Vec<i64> = payload.users.iter().map(|user| user.id).collect();
        assert_eq!(ids, vec![1]);
        assert!(
            payload.chats.is_empty()
                && payload.messages.is_empty()
                && payload.dialogs.is_empty()
                && payload.spaces.is_empty()
                && payload.folders.is_empty()
        );
        let json = serde_json::to_string(&payload).unwrap();
        assert!(!json.contains("unrelated-private"));
        // An unfiltered lookup is still only a people lookup.
        payload.chats.push(proto::Chat::default());
        filter_users_payload(&mut payload, None);
        assert!(payload.chats.is_empty());
        assert_eq!(payload.users.len(), 1);
    }

    #[test]
    fn bot_json_filter_trims_list_bots_payload() {
        let mut payload = proto::ListBotsResult {
            bots: vec![
                proto::User {
                    id: 10,
                    first_name: Some("Deploy Bot".to_string()),
                    username: Some("deploy_bot".to_string()),
                    ..Default::default()
                },
                proto::User {
                    id: 11,
                    first_name: Some("Calendar Bot".to_string()),
                    username: Some("calendar_bot".to_string()),
                    ..Default::default()
                },
            ],
        };

        filter_bots_payload(&mut payload, Some("deploy"));

        let ids: Vec<i64> = payload.bots.iter().map(|bot| bot.id).collect();
        assert_eq!(ids, vec![10]);
    }
}

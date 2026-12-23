use std::collections::HashMap;

use agent_client_protocol::schema::v1::{
    ContentBlock, PermissionOption, PermissionOptionKind, PlanEntryStatus,
    RequestPermissionRequest, SessionUpdate, StopReason, ToolCall, ToolCallContent, ToolCallId,
    ToolCallLocation, ToolCallStatus, ToolCallUpdate, ToolCallUpdateFields, ToolKind,
};
use inline_agent_bridge::harness::{EffectiveSettings, SettingsChange};
use inline_agent_bridge::{
    ActivityDetail, ActivitySemanticKind, ActivityStatus, ActivityTextStream, ActivityUpsert,
    AgentEvent, ApprovalOption, DriverCommand, DriverModelOption, DriverSettingOption,
    DriverSettingsCatalog, FileChange, PlanStep, PlanStepStatus, TurnId, TurnOptions, TurnOutcome,
    native_tool_activity, sanitize_visible_command,
};

const MAX_PLAN_STEPS: usize = 32;
const MAX_PLAN_TEXT_CHARS: usize = 512;
const MAX_PERMISSION_OPTIONS: usize = 7;
const MAX_PROVIDER_OPTION_ID_BYTES: usize = 128;
const MAX_PROVIDER_OPTION_LABEL_CHARS: usize = 80;
const MAX_RETAINED_TOOL_CALLS: usize = 64;
const MAX_RETAINED_TOOL_CALL_ID_BYTES: usize = 256;
const MAX_RETAINED_TOOL_LOCATIONS: usize = 8;
const MAX_RETAINED_TOOL_PATH_BYTES: usize = 1_024;
/// Per-turn mapping state: tool-call snapshots, plus the reasoning block the
/// agent is streaming. ACP thought chunks carry no identity, so one block
/// runs from the first chunk until the agent says or does something else.
#[derive(Debug, Default)]
pub(crate) struct ToolCallSnapshots {
    calls: HashMap<String, ToolCall>,
    thought: Option<Thought>,
    thoughts: usize,
}

#[derive(Debug)]
struct Thought {
    id: String,
    text: String,
}

impl ToolCallSnapshots {
    pub(crate) fn new() -> Self {
        Self::default()
    }
}

impl std::ops::Deref for ToolCallSnapshots {
    type Target = HashMap<String, ToolCall>;

    fn deref(&self) -> &Self::Target {
        &self.calls
    }
}

impl std::ops::DerefMut for ToolCallSnapshots {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.calls
    }
}

/// Largest reasoning text kept for one block's completed snapshot.
const MAX_THOUGHT_CHARS: usize = 64_000;

/// Streams one thought chunk into the open reasoning block.
fn thought_events(
    turn_id: &TurnId,
    state: &mut ToolCallSnapshots,
    text: String,
) -> Vec<AgentEvent> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut events = Vec::new();
    if state.thought.is_none() {
        state.thoughts += 1;
        let id = format!("{turn_id}:thought:{}", state.thoughts);
        if let Some(activity) = ActivityUpsert::new(
            id.clone(),
            ActivitySemanticKind::Think,
            ActivityStatus::InProgress,
            "Thinking",
        ) {
            events.push(AgentEvent::ActivityUpsert {
                turn_id: turn_id.clone(),
                activity,
            });
        }
        state.thought = Some(Thought {
            id,
            text: String::new(),
        });
    }
    let thought = state.thought.as_mut().expect("open thought");
    if thought.text.chars().count() < MAX_THOUGHT_CHARS {
        thought.text.push_str(&text);
    }
    events.push(AgentEvent::ActivityTextDelta {
        turn_id: turn_id.clone(),
        activity_id: thought.id.clone(),
        stream: ActivityTextStream::Content,
        index: None,
        delta: text,
    });
    events
}

/// Completes the open reasoning block, if any: the agent moved on or the
/// turn ended.
pub(crate) fn finish_thought(turn_id: &TurnId, state: &mut ToolCallSnapshots) -> Vec<AgentEvent> {
    let Some(thought) = state.thought.take() else {
        return Vec::new();
    };
    ActivityUpsert::new(
        thought.id,
        ActivitySemanticKind::Think,
        ActivityStatus::Completed,
        "Thought",
    )
    .map(|activity| AgentEvent::ActivityUpsert {
        turn_id: turn_id.clone(),
        activity: activity.with_reasoning_content([thought.text]),
    })
    .into_iter()
    .collect()
}

pub(crate) fn available_commands(
    commands: &[agent_client_protocol::schema::v1::AvailableCommand],
) -> Vec<DriverCommand> {
    DriverCommand::catalog(commands.iter().filter_map(|command| {
        let input_hint = match command.input.as_ref() {
            Some(agent_client_protocol::schema::v1::AvailableCommandInput::Unstructured(input)) => {
                Some(input.hint.as_str())
            }
            _ => None,
        };
        DriverCommand::new(&command.name, &command.description, input_hint)
    }))
}

pub(crate) fn permission_options(options: &[PermissionOption]) -> Vec<ApprovalOption> {
    let mut mapped = options
        .iter()
        .filter_map(|option| match option.kind {
            _ if requires_provider_choice(options, option) => safe_provider_option(option),
            PermissionOptionKind::AllowOnce => Some(ApprovalOption::ApproveOnce),
            PermissionOptionKind::AllowAlways => Some(ApprovalOption::ApproveForSession),
            PermissionOptionKind::RejectOnce | PermissionOptionKind::RejectAlways => {
                Some(ApprovalOption::Reject)
            }
            _ => safe_provider_option(option),
        })
        .take(MAX_PERMISSION_OPTIONS)
        .collect::<Vec<_>>();
    mapped.push(ApprovalOption::CancelTurn);
    mapped
}

fn requires_provider_choice(options: &[PermissionOption], option: &PermissionOption) -> bool {
    match option.kind {
        PermissionOptionKind::AllowOnce => {
            options
                .iter()
                .filter(|candidate| candidate.kind == PermissionOptionKind::AllowOnce)
                .count()
                > 1
        }
        PermissionOptionKind::AllowAlways => {
            options
                .iter()
                .filter(|candidate| candidate.kind == PermissionOptionKind::AllowAlways)
                .count()
                > 1
        }
        PermissionOptionKind::RejectOnce | PermissionOptionKind::RejectAlways => {
            options
                .iter()
                .filter(|candidate| {
                    matches!(
                        candidate.kind,
                        PermissionOptionKind::RejectOnce | PermissionOptionKind::RejectAlways
                    )
                })
                .count()
                > 1
        }
        _ => true,
    }
}

fn safe_provider_option(option: &PermissionOption) -> Option<ApprovalOption> {
    let option_id = option.option_id.to_string();
    if option_id.trim().is_empty()
        || option_id.len() > MAX_PROVIDER_OPTION_ID_BYTES
        || option_id.chars().any(char::is_control)
    {
        return None;
    }
    let label = option
        .name
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_PROVIDER_OPTION_LABEL_CHARS)
        .collect::<String>();
    if label.is_empty() {
        return None;
    }
    Some(ApprovalOption::ProviderChoice { option_id, label })
}

/// What an approval asks for: the tool, path or address, never the rest of
/// the tool's input, which can hold file contents and secrets.
pub(crate) fn permission_summary(request: &RequestPermissionRequest) -> String {
    let fields = &request.tool_call.fields;
    let title = fields.title.as_deref().unwrap_or_default();
    // Antigravity can ask a question as a permission: the title is the
    // question and the options are its answers.
    if request.tool_call.tool_call_id.0.starts_with("interaction_")
        && let Some(question) = plan_text(title)
    {
        return question;
    }
    let named = |verb: &str, subject: Option<String>, unnamed: &str| {
        subject.map_or_else(
            || unnamed.to_string(),
            |subject| format!("{verb} {subject}"),
        )
    };
    match fields.kind {
        Some(ToolKind::Read) => named("Read", named_paths(fields), "Read project files"),
        Some(ToolKind::Edit) => "Edit project files".to_string(),
        Some(ToolKind::Delete) => "Delete project files".to_string(),
        Some(ToolKind::Move) => "Move project files".to_string(),
        Some(ToolKind::Search) => named("Search", named_paths(fields), "Search the project"),
        Some(ToolKind::Execute) => "Run a command".to_string(),
        Some(ToolKind::Think) => "Continue reasoning".to_string(),
        Some(ToolKind::Fetch) => named("Fetch", fetch_address(fields), "Fetch external content"),
        Some(ToolKind::SwitchMode) => "Change agent mode".to_string(),
        _ => named(
            "Use",
            agent_tool_name(fields.kind.unwrap_or_default(), title)
                .or_else(|| tool_identifier(title))
                .map(str::to_owned),
            "Use an agent tool",
        ),
    }
}

/// Input keys that name the file or folder a tool works on, where an agent
/// sends no locations (Grok Build, Antigravity).
const PATH_INPUT_KEYS: &[&str] = &[
    "file_path",
    "path",
    "TargetFile",
    "AbsolutePath",
    "DirectoryPath",
    "SearchPath",
    "SearchDirectory",
];

fn tool_paths(fields: &ToolCallUpdateFields) -> Vec<std::path::PathBuf> {
    let mut paths: Vec<std::path::PathBuf> = fields
        .locations
        .iter()
        .flatten()
        .map(|location| location.path.clone())
        .collect();
    if paths.is_empty()
        && let Some(raw) = fields.raw_input.as_ref()
    {
        paths.extend(
            PATH_INPUT_KEYS
                .iter()
                .filter_map(|key| raw.get(*key).and_then(serde_json::Value::as_str))
                .map(std::path::PathBuf::from),
        );
    }
    paths.retain(|path| path.as_os_str().as_encoded_bytes().len() <= MAX_RETAINED_TOOL_PATH_BYTES);
    let mut seen = std::collections::HashSet::new();
    paths.retain(|path| seen.insert(path.clone()));
    paths
}

/// The first path, and how many more there are.
fn named_paths(fields: &ToolCallUpdateFields) -> Option<String> {
    let paths = tool_paths(fields)
        .iter()
        .map(|path| path.to_string_lossy().trim().to_owned())
        .filter(|path| !path.is_empty() && !path.chars().any(char::is_control))
        .collect::<Vec<_>>();
    let first = paths.first()?;
    Some(match paths.len() - 1 {
        0 => first.clone(),
        more => format!("{first} and {more} more"),
    })
}

/// The address a fetch asks for. Sign-in details and the query can carry
/// secrets, so they are left out.
fn fetch_address(fields: &ToolCallUpdateFields) -> Option<String> {
    let raw = fields.raw_input.as_ref()?;
    let text = ["url", "Url"]
        .iter()
        .find_map(|key| raw.get(*key).and_then(serde_json::Value::as_str))?;
    let mut url = url::Url::parse(text.trim()).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_fragment(None);
    let query = url.query().is_some();
    url.set_query(None);
    let address = url.to_string();
    (address.len() <= MAX_RETAINED_TOOL_PATH_BYTES).then(|| {
        if query {
            format!("{address}?…")
        } else {
            address
        }
    })
}

/// The files an edit, delete or move would touch, as the approval names them.
pub(crate) fn permission_paths(request: &RequestPermissionRequest) -> Vec<std::path::PathBuf> {
    let fields = &request.tool_call.fields;
    if !matches!(
        fields.kind,
        Some(ToolKind::Edit | ToolKind::Delete | ToolKind::Move)
    ) {
        return Vec::new();
    }
    let mut paths = tool_paths(fields);
    paths.retain(|path| path.is_absolute());
    paths.truncate(MAX_RETAINED_TOOL_LOCATIONS);
    paths
}

pub(crate) fn permission_command(request: &RequestPermissionRequest) -> Option<String> {
    let fields = &request.tool_call.fields;
    command_preview(fields.raw_input.as_ref()).or_else(|| {
        matches!(fields.kind, Some(ToolKind::Execute))
            .then(|| fields.title.as_deref().and_then(command_title_preview))
            .flatten()
    })
}

fn command_preview(raw: Option<&serde_json::Value>) -> Option<String> {
    let raw = raw?;
    for key in ["command", "cmd", "CommandLine"] {
        if let Some(command) = raw.get(key).and_then(serde_json::Value::as_str)
            && !command.trim().is_empty()
        {
            return sanitize_visible_command(command);
        }
    }
    None
}

fn command_title_preview(title: &str) -> Option<String> {
    let generic = title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    if matches!(
        generic.as_str(),
        "bash" | "command" | "execute" | "run command" | "running command" | "terminal"
    ) {
        return None;
    }
    sanitize_visible_command(title)
}

/// Grok Build's tool call ids hold a newline (`call-…-0\nfc_…`). The id only
/// pairs a call with its updates, so each control character becomes a space.
fn normalize_tool_call_ids(mut update: SessionUpdate) -> SessionUpdate {
    let id = match &mut update {
        SessionUpdate::ToolCall(call) => &mut call.tool_call_id,
        SessionUpdate::ToolCallUpdate(update) => &mut update.tool_call_id,
        _ => return update,
    };
    if id.0.chars().any(char::is_control) {
        let cleaned: String =
            id.0.chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect();
        *id = ToolCallId::new(cleaned);
    }
    update
}

pub(crate) fn session_update_events(
    turn_id: &TurnId,
    tool_calls: &mut ToolCallSnapshots,
    update: SessionUpdate,
) -> Vec<AgentEvent> {
    let update = normalize_tool_call_ids(update);
    if let SessionUpdate::AgentThoughtChunk(chunk) = &update {
        return match &chunk.content {
            ContentBlock::Text(text) => thought_events(turn_id, tool_calls, text.text.clone()),
            _ => Vec::new(),
        };
    }
    // Usage and settings notices do not end a reasoning block.
    if let SessionUpdate::UsageUpdate(usage) = &update {
        return vec![AgentEvent::UsageUpdated {
            turn_id: turn_id.clone(),
            context_used: Some(usage.used),
            context_window: (usage.size > 0).then_some(usage.size),
        }];
    }
    let mut events = match &update {
        SessionUpdate::AgentMessageChunk(_)
        | SessionUpdate::ToolCall(_)
        | SessionUpdate::ToolCallUpdate(_)
        | SessionUpdate::Plan(_) => finish_thought(turn_id, tool_calls),
        _ => Vec::new(),
    };
    events.extend(session_update_body(turn_id, tool_calls, update));
    events
}

fn session_update_body(
    turn_id: &TurnId,
    tool_calls: &mut ToolCallSnapshots,
    update: SessionUpdate,
) -> Vec<AgentEvent> {
    match update {
        SessionUpdate::AgentMessageChunk(chunk) => match chunk.content {
            ContentBlock::Text(text) if !text.text.is_empty() => {
                vec![AgentEvent::AgentTextDelta {
                    turn_id: turn_id.clone(),
                    text: text.text,
                }]
            }
            ContentBlock::Image(_) => vec![activity(turn_id, "Received an image.")],
            ContentBlock::Audio(_) => vec![activity(turn_id, "Received audio.")],
            ContentBlock::ResourceLink(_) | ContentBlock::Resource(_) => {
                vec![activity(turn_id, "Referenced a resource.")]
            }
            _ => Vec::new(),
        },
        SessionUpdate::AgentThoughtChunk(_) => Vec::new(),
        SessionUpdate::ToolCall(call) => {
            if let Some(plan) = steps_plan(turn_id, &call) {
                retain_tool_call(tool_calls, call);
                return vec![plan];
            }
            let mut events = if let Some(activity) = activity_upsert(&call) {
                vec![AgentEvent::ActivityUpsert {
                    turn_id: turn_id.clone(),
                    activity,
                }]
            } else {
                vec![activity(turn_id, "Agent tool activity.")]
            };
            append_completed_file_changes(turn_id, &call, &mut events);
            retain_tool_call(tool_calls, call);
            events
        }
        SessionUpdate::ToolCallUpdate(update) => tool_update_events(turn_id, tool_calls, update),
        SessionUpdate::Plan(plan) => vec![AgentEvent::PlanUpdated {
            turn_id: turn_id.clone(),
            explanation: None,
            steps: plan
                .entries
                .into_iter()
                .take(MAX_PLAN_STEPS)
                .filter_map(|entry| {
                    let text = plan_text(&entry.content)?;
                    let status = match entry.status {
                        PlanEntryStatus::Pending => PlanStepStatus::Pending,
                        PlanEntryStatus::InProgress => PlanStepStatus::InProgress,
                        PlanEntryStatus::Completed => PlanStepStatus::Completed,
                        _ => return None,
                    };
                    Some(PlanStep { text, status })
                })
                .collect(),
        }],
        SessionUpdate::AvailableCommandsUpdate(_)
        | SessionUpdate::CurrentModeUpdate(_)
        | SessionUpdate::ConfigOptionUpdate(_)
        | SessionUpdate::SessionInfoUpdate(_)
        | SessionUpdate::UsageUpdate(_)
        | SessionUpdate::UserMessageChunk(_) => Vec::new(),
        _ => Vec::new(),
    }
}

fn tool_update_events(
    turn_id: &TurnId,
    tool_calls: &mut ToolCallSnapshots,
    update: ToolCallUpdate,
) -> Vec<AgentEvent> {
    let mut events = Vec::new();
    let has_legacy_title = update
        .fields
        .title
        .as_deref()
        .is_some_and(|title| !title.trim().is_empty());
    let tool_call_id = update.tool_call_id.to_string();
    let known = tool_calls.contains_key(&tool_call_id);
    let snapshot = if let Some(mut existing) = tool_calls.get(&tool_call_id).cloned() {
        existing.update(update.fields);
        Some(existing)
    } else {
        ToolCall::try_from(update).ok()
    };
    if let Some(call) = snapshot
        .as_ref()
        .filter(|call| agent_tool_name(call.kind, &call.title) == Some(STEPS_TOOL))
    {
        // The list came with the call; a status patch repeats it.
        let plan = (!known).then(|| steps_plan(turn_id, call)).flatten();
        retain_tool_call(tool_calls, call.clone());
        return plan.into_iter().collect();
    }
    if let Some(activity) = snapshot.as_ref().and_then(activity_upsert) {
        events.push(AgentEvent::ActivityUpsert {
            turn_id: turn_id.clone(),
            activity,
        });
    } else if has_legacy_title {
        // An incomplete ACP patch can still carry useful provider progress, but
        // must not fabricate a replaceable structured snapshot or expose the
        // provider's raw title, which can contain a rendered command.
        events.push(activity(turn_id, "Agent tool activity."));
    }
    if let Some(snapshot) = snapshot.as_ref() {
        append_completed_file_changes(turn_id, snapshot, &mut events);
    }
    if let Some(snapshot) = snapshot {
        retain_tool_call(tool_calls, snapshot);
    }
    events
}

fn retain_tool_call(tool_calls: &mut ToolCallSnapshots, mut call: ToolCall) {
    let tool_call_id = call.tool_call_id.to_string();
    if tool_call_id.trim().is_empty()
        || tool_call_id.len() > MAX_RETAINED_TOOL_CALL_ID_BYTES
        || tool_call_id.chars().any(char::is_control)
    {
        return;
    }
    if matches!(
        call.status,
        ToolCallStatus::Completed | ToolCallStatus::Failed
    ) {
        tool_calls.remove(&tool_call_id);
        return;
    }
    if !tool_calls.contains_key(&tool_call_id) && tool_calls.len() >= MAX_RETAINED_TOOL_CALLS {
        return;
    }

    let presentation = native_tool_activity(&call.title, activity_kind(call.kind));
    let named = agent_tool_name(call.kind, &call.title).map(str::to_owned);
    let command = if named.is_none() && presentation.kind == ActivitySemanticKind::Execute {
        command_preview(call.raw_input.as_ref()).or_else(|| command_title_preview(&call.title))
    } else {
        None
    };
    // A named tool keeps its `Run <tool_name>` title (a bare identifier, no
    // arguments), so a later status-only patch still reads as that tool.
    if named.is_none() {
        call.title = display_tool_title(&call.title, presentation.title);
    }
    call.content.clear();
    // Retain only the already-sanitized, bounded command preview so a later
    // status-only patch can keep verbose progress useful without retaining the
    // provider's raw tool payload.
    call.raw_input = command.map(|command| serde_json::json!({ "command": command }));
    call.raw_output = None;
    call.meta = None;
    call.locations.retain(|location| {
        location.path.is_absolute()
            && location.path.as_os_str().as_encoded_bytes().len() <= MAX_RETAINED_TOOL_PATH_BYTES
    });
    call.locations.truncate(MAX_RETAINED_TOOL_LOCATIONS);
    for location in &mut call.locations {
        location.meta = None;
    }
    tool_calls.insert(tool_call_id, call);
}

fn append_completed_file_changes(turn_id: &TurnId, call: &ToolCall, events: &mut Vec<AgentEvent>) {
    if call.status != ToolCallStatus::Completed {
        return;
    }
    append_file_changes(
        turn_id,
        Some(call.kind),
        &call.content,
        &call.locations,
        events,
    );
}

fn append_file_changes(
    turn_id: &TurnId,
    kind: Option<ToolKind>,
    content: &[ToolCallContent],
    locations: &[ToolCallLocation],
    events: &mut Vec<AgentEvent>,
) {
    let mut files = content
        .iter()
        .filter_map(|content| match content {
            ToolCallContent::Diff(diff) => Some(FileChange {
                path: diff.path.clone(),
                summary: None,
            }),
            _ => None,
        })
        .collect::<Vec<_>>();
    if matches!(
        kind,
        Some(ToolKind::Edit | ToolKind::Delete | ToolKind::Move)
    ) {
        for location in locations {
            if !files.iter().any(|file| file.path == location.path) {
                files.push(FileChange {
                    path: location.path.clone(),
                    summary: None,
                });
            }
        }
    }
    if !files.is_empty() {
        events.push(AgentEvent::FilesChanged {
            turn_id: turn_id.clone(),
            files,
        });
    }
}

fn activity(turn_id: &TurnId, summary: impl Into<String>) -> AgentEvent {
    AgentEvent::Activity {
        turn_id: turn_id.clone(),
        summary: summary.into(),
    }
}

fn activity_upsert(call: &ToolCall) -> Option<ActivityUpsert> {
    if let Some(name) = agent_tool_name(call.kind, &call.title) {
        return ActivityUpsert::new(
            call.tool_call_id.to_string(),
            ActivitySemanticKind::Other,
            activity_status(call.status),
            name,
        )
        .map(|activity| {
            activity.with_paths(call.locations.iter().map(|location| location.path.clone()))
        });
    }
    let presentation = native_tool_activity(&call.title, activity_kind(call.kind));
    ActivityUpsert::new(
        call.tool_call_id.to_string(),
        presentation.kind,
        activity_status(call.status),
        display_tool_title(&call.title, presentation.title),
    )
    // ACP's raw title, input, output, and content can carry sensitive tool data.
    // Only semantic labels, structured status/locations, and the bridge's
    // sanitized bounded command preview reach chat progress.
    .map(|activity| {
        let activity = if presentation.kind == ActivitySemanticKind::Execute {
            match command_preview(call.raw_input.as_ref())
                .or_else(|| command_title_preview(&call.title))
            {
                Some(command) => activity
                    .with_detail(&command)
                    .with_details([ActivityDetail::code("Ran", command)]),
                None => activity,
            }
        } else if presentation.kind == ActivitySemanticKind::Edit {
            let details = call
                .locations
                .iter()
                .filter(|location| {
                    location.path.is_absolute()
                        && location.path.as_os_str().as_encoded_bytes().len()
                            <= MAX_RETAINED_TOOL_PATH_BYTES
                })
                .take(MAX_RETAINED_TOOL_LOCATIONS)
                .map(|location| {
                    ActivityDetail::code("File", location.path.to_string_lossy().into_owned())
                });
            activity.with_details(details)
        } else {
            activity
        };
        activity.with_paths(call.locations.iter().map(|location| location.path.clone()))
    })
}

/// Antigravity's task list tool: its input is the whole list.
const STEPS_TOOL: &str = "update_steps";

/// An agent tool some providers (Antigravity) report as `kind: other` titled
/// `Run <tool_name>`. It names a tool, not a shell command, so it must not
/// read as one.
fn agent_tool_name(kind: ToolKind, title: &str) -> Option<&str> {
    if !matches!(kind, ToolKind::Other) {
        return None;
    }
    let name = title.strip_prefix("Run ")?;
    (!name.is_empty()
        && name.len() <= 96
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')))
    .then_some(name)
}

fn plan_text(text: &str) -> Option<String> {
    let text = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_PLAN_TEXT_CHARS)
        .collect::<String>();
    (!text.is_empty()).then_some(text)
}

/// `update_steps` as a plan update: `{"steps": [{"title", "status"}]}`.
fn steps_plan(turn_id: &TurnId, call: &ToolCall) -> Option<AgentEvent> {
    if agent_tool_name(call.kind, &call.title)? != STEPS_TOOL {
        return None;
    }
    let steps = call
        .raw_input
        .as_ref()?
        .get("steps")?
        .as_array()?
        .iter()
        .take(MAX_PLAN_STEPS)
        .filter_map(|step| {
            let text = plan_text(step.get("title")?.as_str()?)?;
            let status = match step.get("status")?.as_str()? {
                "pending" => PlanStepStatus::Pending,
                "in_progress" => PlanStepStatus::InProgress,
                "completed" | "done" => PlanStepStatus::Completed,
                _ => return None,
            };
            Some(PlanStep { text, status })
        })
        .collect::<Vec<_>>();
    (!steps.is_empty()).then(|| AgentEvent::PlanUpdated {
        turn_id: turn_id.clone(),
        explanation: None,
        steps,
    })
}

fn display_tool_title(provider_title: &str, semantic_title: &str) -> String {
    match tool_identifier(provider_title) {
        Some(name) if semantic_title == "Using an agent tool" => name.to_owned(),
        _ => semantic_title.to_owned(),
    }
}

/// The tool a title names. Generic tool identities are useful, but
/// provider-rendered arguments may contain secrets, so only a short
/// identifier counts, never the title's suffix.
fn tool_identifier(title: &str) -> Option<&str> {
    let name = title.split(':').next().unwrap_or_default();
    (!name.is_empty()
        && name.len() <= 96
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')))
    .then_some(name)
}

fn activity_kind(kind: ToolKind) -> ActivitySemanticKind {
    match kind {
        ToolKind::Read => ActivitySemanticKind::Read,
        ToolKind::Edit => ActivitySemanticKind::Edit,
        ToolKind::Delete => ActivitySemanticKind::Delete,
        ToolKind::Move => ActivitySemanticKind::Move,
        ToolKind::Search => ActivitySemanticKind::Search,
        ToolKind::Execute => ActivitySemanticKind::Execute,
        ToolKind::Think => ActivitySemanticKind::Think,
        ToolKind::Fetch => ActivitySemanticKind::Fetch,
        ToolKind::SwitchMode | ToolKind::Other => ActivitySemanticKind::Other,
        _ => ActivitySemanticKind::Other,
    }
}

fn activity_status(status: ToolCallStatus) -> ActivityStatus {
    match status {
        ToolCallStatus::Pending => ActivityStatus::Pending,
        ToolCallStatus::InProgress => ActivityStatus::InProgress,
        ToolCallStatus::Completed => ActivityStatus::Completed,
        ToolCallStatus::Failed => ActivityStatus::Failed,
        _ => ActivityStatus::Pending,
    }
}

pub(crate) fn turn_outcome(reason: StopReason) -> TurnOutcome {
    match reason {
        StopReason::EndTurn => TurnOutcome::Completed,
        StopReason::MaxTokens => TurnOutcome::TokenLimit,
        StopReason::MaxTurnRequests => TurnOutcome::TurnLimit,
        StopReason::Cancelled => TurnOutcome::Interrupted,
        StopReason::Refusal => TurnOutcome::Failed,
        _ => TurnOutcome::Failed,
    }
}

pub(crate) fn settings_catalog(
    options: &[agent_client_protocol::schema::v1::SessionConfigOption],
    modes: Option<&agent_client_protocol::schema::v1::SessionModeState>,
) -> DriverSettingsCatalog {
    use agent_client_protocol::schema::v1::SessionConfigOptionCategory as Category;

    let reasoning_option = options
        .iter()
        .find(|option| matches!(option.category, Some(Category::ThoughtLevel)));
    let reasoning = reasoning_option
        .and_then(select_setting)
        .unwrap_or_default();
    let default_reasoning = reasoning_option.and_then(current_select_value);
    let models = options
        .iter()
        .find(|option| matches!(option.category, Some(Category::Model)))
        .and_then(|option| {
            let current = current_select_value(option);
            select_setting(option).map(|models| {
                models
                    .into_iter()
                    .map(|model| DriverModelOption {
                        is_default: current.as_deref() == Some(model.value.as_str()),
                        reasoning: reasoning.clone(),
                        default_reasoning: default_reasoning.clone(),
                        value: model.value,
                        label: model.label,
                        description: model.description,
                    })
                    .collect()
            })
        })
        .unwrap_or_default();
    let permissions = modes
        .map(|modes| {
            modes
                .available_modes
                .iter()
                .map(|mode| DriverSettingOption {
                    value: mode.id.to_string(),
                    label: mode.name.clone(),
                    description: mode.description.clone(),
                    disabled: false,
                })
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    DriverSettingsCatalog {
        models,
        permissions,
        default_permissions: None,
    }
}

pub(crate) fn session_modes(
    options: &[agent_client_protocol::schema::v1::SessionConfigOption],
    fallback: Option<&agent_client_protocol::schema::v1::SessionModeState>,
) -> Option<agent_client_protocol::schema::v1::SessionModeState> {
    use agent_client_protocol::schema::v1::{
        SessionConfigOptionCategory as Category, SessionMode, SessionModeState,
    };

    let Some(option) = options
        .iter()
        .find(|option| matches!(option.category, Some(Category::Mode)))
    else {
        return fallback.cloned();
    };
    let current = current_select_value(option)?;
    let available_modes = select_setting(option)?
        .into_iter()
        .map(|option| SessionMode::new(option.value, option.label).description(option.description))
        .collect::<Vec<_>>();
    available_modes
        .iter()
        .any(|mode| mode.id.to_string() == current)
        .then(|| SessionModeState::new(current, available_modes))
}

/// What a turn runs with, and what it asked for that the agent does not offer.
pub(crate) fn effective_settings(
    options: &[agent_client_protocol::schema::v1::SessionConfigOption],
    asked: &TurnOptions,
) -> EffectiveSettings {
    use agent_client_protocol::schema::v1::SessionConfigOptionCategory as Category;

    let listed = |category: Category| {
        let option = options
            .iter()
            .find(|option| option.category.as_ref() == Some(&category));
        (
            option.and_then(select_setting).unwrap_or_default(),
            option.and_then(current_select_value),
        )
    };
    let (models, model) = listed(Category::Model);
    let (levels, level) = listed(Category::ThoughtLevel);
    let missing = |asked: &Option<String>,
                   offered: &[DriverSettingOption],
                   used: &Option<String>| {
        asked.clone().filter(|asked| {
            used.as_ref() != Some(asked) && !offered.iter().any(|offered| offered.value == *asked)
        })
    };
    // An agent that lists no models (signed out, say) has not said what it
    // offers. One that lists them leaves the levels out for a model with none.
    let knows_models = !models.is_empty();
    let knows_levels = knows_models || !levels.is_empty();
    let not_offered = SettingsChange {
        model: missing(&asked.model, &models, &model).filter(|_| knows_models),
        effort: missing(&asked.reasoning, &levels, &level).filter(|_| knows_levels),
        ..SettingsChange::default()
    };
    EffectiveSettings {
        // The current model can be one the agent no longer lists.
        model: model.filter(|model| !model.is_empty()).map(|value| {
            models
                .into_iter()
                .find(|listed| listed.value == value)
                .unwrap_or_else(|| DriverSettingOption {
                    label: value.clone(),
                    value,
                    description: None,
                    disabled: false,
                })
        }),
        effort: level.filter(|level| !level.is_empty()),
        not_offered,
        ..EffectiveSettings::default()
    }
}

/// The option a value belongs to, and whether it is already selected; `None`
/// when the agent does not offer it.
pub(crate) fn select_config_id(
    options: &[agent_client_protocol::schema::v1::SessionConfigOption],
    category: agent_client_protocol::schema::v1::SessionConfigOptionCategory,
    value: &str,
) -> Option<(agent_client_protocol::schema::v1::SessionConfigId, bool)> {
    options
        .iter()
        .find(|option| option.category.as_ref() == Some(&category))
        .filter(|option| {
            select_setting(option)
                .is_some_and(|values| values.iter().any(|candidate| candidate.value == value))
        })
        .map(|option| {
            let selected = current_select_value(option).as_deref() == Some(value);
            (option.id.clone(), selected)
        })
}

fn current_select_value(
    option: &agent_client_protocol::schema::v1::SessionConfigOption,
) -> Option<String> {
    match &option.kind {
        agent_client_protocol::schema::v1::SessionConfigKind::Select(select) => {
            Some(select.current_value.to_string())
        }
        _ => None,
    }
}

fn select_setting(
    option: &agent_client_protocol::schema::v1::SessionConfigOption,
) -> Option<Vec<DriverSettingOption>> {
    use agent_client_protocol::schema::v1::{SessionConfigKind, SessionConfigSelectOptions};
    let SessionConfigKind::Select(select) = &option.kind else {
        return None;
    };
    let values = match &select.options {
        SessionConfigSelectOptions::Ungrouped(options) => options
            .iter()
            .map(|option| (option, None))
            .collect::<Vec<_>>(),
        SessionConfigSelectOptions::Grouped(groups) => groups
            .iter()
            .flat_map(|group| {
                group
                    .options
                    .iter()
                    .map(move |option| (option, Some(group.name.as_str())))
            })
            .collect::<Vec<_>>(),
        _ => Vec::new(),
    };
    Some(
        values
            .into_iter()
            .map(|(value, group)| DriverSettingOption {
                value: value.value.to_string(),
                label: group.map_or_else(
                    || value.name.clone(),
                    |group| format!("{group} · {}", value.name),
                ),
                description: value.description.clone(),
                disabled: false,
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use agent_client_protocol::schema::v1::{
        AvailableCommand, AvailableCommandInput, PermissionOption, PermissionOptionKind, Plan,
        PlanEntry, PlanEntryPriority, PlanEntryStatus, SessionConfigOption,
        SessionConfigOptionCategory, SessionConfigSelectOption, SessionMode, SessionModeState,
        TextContent, ToolCall, ToolCallLocation, ToolCallStatus, ToolCallUpdate,
        ToolCallUpdateFields, ToolKind, UnstructuredCommandInput,
    };

    use super::*;

    #[test]
    fn maps_standard_permission_kinds_without_losing_provider_ids() {
        let options = vec![
            PermissionOption::new("once", "Allow once", PermissionOptionKind::AllowOnce),
            PermissionOption::new("always", "Always allow", PermissionOptionKind::AllowAlways),
            PermissionOption::new("deny", "Deny", PermissionOptionKind::RejectOnce),
        ];
        assert_eq!(
            permission_options(&options),
            vec![
                ApprovalOption::ApproveOnce,
                ApprovalOption::ApproveForSession,
                ApprovalOption::Reject,
                ApprovalOption::CancelTurn,
            ]
        );
    }

    #[test]
    fn preserves_distinct_choices_that_share_an_acp_kind() {
        let options = vec![
            PermissionOption::new(
                "exit-plan-auto",
                "Yes, and use auto mode",
                PermissionOptionKind::AllowAlways,
            ),
            PermissionOption::new(
                "exit-plan-default",
                "Yes, manually approve edits",
                PermissionOptionKind::AllowAlways,
            ),
            PermissionOption::new("reject", "No", PermissionOptionKind::RejectOnce),
        ];
        assert_eq!(
            permission_options(&options),
            vec![
                ApprovalOption::ProviderChoice {
                    option_id: "exit-plan-auto".to_string(),
                    label: "Yes, and use auto mode".to_string(),
                },
                ApprovalOption::ProviderChoice {
                    option_id: "exit-plan-default".to_string(),
                    label: "Yes, manually approve edits".to_string(),
                },
                ApprovalOption::Reject,
                ApprovalOption::CancelTurn,
            ]
        );
    }

    #[test]
    fn maps_only_safe_bounded_provider_commands() {
        let commands = available_commands(&[
            AvailableCommand::new("research_codebase", "Research the selected project").input(
                AvailableCommandInput::Unstructured(UnstructuredCommandInput::new("topic")),
            ),
            AvailableCommand::new("Bad Command", "Unsafe name"),
            AvailableCommand::new("research_codebase", "Duplicate"),
        ]);
        assert_eq!(commands.len(), 1);
        assert_eq!(commands[0].name, "research_codebase");
        assert_eq!(commands[0].input_hint.as_deref(), Some("topic"));
    }

    #[test]
    fn thoughts_stream_as_one_reasoning_block_until_the_agent_moves_on() {
        use agent_client_protocol::schema::v1::ContentChunk;
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut state = ToolCallSnapshots::new();
        let thought = |text: &str| {
            SessionUpdate::AgentThoughtChunk(ContentChunk::new(ContentBlock::Text(
                TextContent::new(text),
            )))
        };
        let first = session_update_events(&turn_id, &mut state, thought("Reading "));
        assert!(matches!(
            &first[0],
            AgentEvent::ActivityUpsert { activity, .. }
                if activity.kind == ActivitySemanticKind::Think && activity.status == ActivityStatus::InProgress
        ));
        assert!(matches!(
            &first[1],
            AgentEvent::ActivityTextDelta { stream: ActivityTextStream::Content, delta, .. } if delta == "Reading "
        ));
        let second = session_update_events(&turn_id, &mut state, thought("the code"));
        assert_eq!(second.len(), 1, "one block, one more delta");
        let moved_on = session_update_events(
            &turn_id,
            &mut state,
            SessionUpdate::AgentMessageChunk(ContentChunk::new(ContentBlock::Text(
                TextContent::new("Done"),
            ))),
        );
        assert!(matches!(
            &moved_on[0],
            AgentEvent::ActivityUpsert { activity, .. }
                if activity.status == ActivityStatus::Completed
                    && activity.reasoning_content == vec!["Reading the code".to_owned()]
        ));
        assert!(matches!(&moved_on[1], AgentEvent::AgentTextDelta { .. }));
        // A later thought is a new block; the turn's end completes it.
        let later = session_update_events(&turn_id, &mut state, thought("Next"));
        assert!(
            matches!(&later[0], AgentEvent::ActivityUpsert { activity, .. } if activity.activity_id == "turn-1:thought:2")
        );
        assert_eq!(finish_thought(&turn_id, &mut state).len(), 1);
        assert!(finish_thought(&turn_id, &mut state).is_empty());
    }

    #[test]
    fn usage_updates_report_the_context_window() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut state = ToolCallSnapshots::new();
        let events = session_update_events(
            &turn_id,
            &mut state,
            SessionUpdate::UsageUpdate(agent_client_protocol::schema::v1::UsageUpdate::new(
                42_000, 200_000,
            )),
        );
        assert_eq!(
            events,
            vec![AgentEvent::UsageUpdated {
                turn_id,
                context_used: Some(42_000),
                context_window: Some(200_000),
            }]
        );
    }

    #[test]
    fn maps_agent_text_to_a_provider_neutral_delta() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::AgentMessageChunk(agent_client_protocol::schema::v1::ContentChunk::new(
                ContentBlock::Text(TextContent::new("hello")),
            )),
        );
        assert_eq!(
            events,
            vec![AgentEvent::AgentTextDelta {
                turn_id,
                text: "hello".to_string(),
            }]
        );
    }

    #[test]
    fn grok_tool_call_ids_with_newlines_still_pair_into_one_command_row() {
        // Captured from Grok Build 2.0.15: the id holds a newline, the first
        // update has no kind, and a later update supplies kind and title.
        let id = "call-8b92-0\nfc_29a9_0";
        let updates = [
            serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": id,
                "title": "run_terminal_command", "rawInput": {"command": "echo hi"}}),
            serde_json::json!({"sessionUpdate": "tool_call_update", "toolCallId": id,
                "kind": "execute", "title": "Execute `echo hi`", "locations": []}),
            serde_json::json!({"sessionUpdate": "tool_call_update", "toolCallId": id,
                "kind": "execute", "status": "completed", "title": "Execute `echo hi`",
                "content": [{"type": "content", "content": {"type": "text", "text": "hi\n"}}]}),
        ];
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let events: Vec<AgentEvent> = updates
            .into_iter()
            .flat_map(|update| {
                let update: SessionUpdate = serde_json::from_value(update).expect("update");
                session_update_events(&turn_id, &mut tool_calls, update)
            })
            .collect();
        assert!(
            !events
                .iter()
                .any(|event| matches!(event, AgentEvent::Activity { .. })),
            "{events:?}"
        );
        let upserts: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                AgentEvent::ActivityUpsert { activity, .. } => Some(activity),
                _ => None,
            })
            .collect();
        assert!(
            upserts
                .iter()
                .all(|activity| !activity.activity_id.contains('\n'))
        );
        let last = upserts.last().expect("activity rows");
        assert_eq!(last.kind, ActivitySemanticKind::Execute);
        assert_eq!(last.status, ActivityStatus::Completed);
        assert_eq!(tool_calls.len(), 0);
    }

    #[test]
    fn read_locations_are_not_reported_as_file_changes() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCall(
                ToolCall::new("tool-1", "Reading a file")
                    .kind(ToolKind::Read)
                    .locations(vec![ToolCallLocation::new("/tmp/read.rs")]),
            ),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }]
                if activity.kind == ActivitySemanticKind::Read
                    && activity.status == ActivityStatus::Pending
                    && activity.paths == [std::path::PathBuf::from("/tmp/read.rs")]
        ));
    }

    #[test]
    fn edit_locations_are_reported_only_after_completion() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCall(
                ToolCall::new("tool-1", "Editing a file")
                    .kind(ToolKind::Edit)
                    .locations(vec![ToolCallLocation::new("/tmp/edit.rs")]),
            ),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }]
                if activity.kind == ActivitySemanticKind::Edit
                    && activity.status == ActivityStatus::Pending
                    && activity.details == [ActivityDetail::code("File", "/tmp/edit.rs")]
        ));

        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
            )),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }, AgentEvent::FilesChanged { files, .. }]
                if files[0].path == std::path::Path::new("/tmp/edit.rs")
                    && activity.kind == ActivitySemanticKind::Edit
                    && activity.status == ActivityStatus::Completed
        ));
    }

    #[test]
    fn failed_or_cancelled_edits_do_not_claim_file_changes() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        for status in [ToolCallStatus::Failed, ToolCallStatus::InProgress] {
            let mut tool_calls = ToolCallSnapshots::new();
            let events = session_update_events(
                &turn_id,
                &mut tool_calls,
                SessionUpdate::ToolCall(
                    ToolCall::new("tool-1", "Editing a file")
                        .kind(ToolKind::Edit)
                        .status(status)
                        .locations(vec![ToolCallLocation::new("/tmp/edit.rs")]),
                ),
            );
            assert!(
                events
                    .iter()
                    .all(|event| !matches!(event, AgentEvent::FilesChanged { .. }))
            );
        }
    }

    #[test]
    fn malformed_tool_identity_does_not_expose_raw_provider_title() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let raw_title = "private\u{1b}[31m provider detail";
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCall(ToolCall::new("x".repeat(300), raw_title)),
        );
        assert_eq!(
            events,
            vec![AgentEvent::Activity {
                turn_id,
                summary: "Agent tool activity.".to_string(),
            }]
        );
        assert!(tool_calls.is_empty());
    }

    #[test]
    fn execute_title_is_exposed_only_as_a_sanitized_command_preview() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let raw_title = "cargo test --token must-not-appear";
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCall(
                ToolCall::new("tool-1", raw_title)
                    .kind(ToolKind::Execute)
                    .status(ToolCallStatus::InProgress),
            ),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }]
                if activity.title == "Running command"
                    && activity.detail.as_deref() == Some("cargo test --token [redacted]")
        ));
        assert_eq!(tool_calls["tool-1"].title, "Running command");
        assert_eq!(
            tool_calls["tool-1"]
                .raw_input
                .as_ref()
                .and_then(|input| input.get("command"))
                .and_then(serde_json::Value::as_str),
            Some("cargo test --token [redacted]")
        );
    }

    #[test]
    fn inferred_amp_shell_commands_keep_their_preview_on_status_only_completion() {
        let turn = TurnId::new("amp-turn").unwrap();
        let mut calls = ToolCallSnapshots::new();
        session_update_events(
            &turn,
            &mut calls,
            SessionUpdate::ToolCall(
                ToolCall::new("shell", "shell_command: ls -la")
                    .kind(ToolKind::Other)
                    .raw_input(serde_json::json!({ "command": "ls -la", "workdir": "/tmp" })),
            ),
        );
        let events = session_update_events(
            &turn,
            &mut calls,
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                "shell",
                agent_client_protocol::schema::v1::ToolCallUpdateFields::new()
                    .status(ToolCallStatus::Completed),
            )),
        );
        assert!(
            matches!(events.as_slice(), [AgentEvent::ActivityUpsert { activity, .. }]
            if activity.kind == ActivitySemanticKind::Execute && activity.detail.as_deref() == Some("ls -la"))
        );
    }

    #[test]
    fn generic_tool_identity_excludes_provider_argument_suffixes() {
        assert_eq!(
            display_tool_title("inspect_project: private content", "Using an agent tool"),
            "inspect_project"
        );
        assert_eq!(
            display_tool_title("private content", "Using an agent tool"),
            "Using an agent tool"
        );
    }

    #[test]
    fn execute_activity_retains_only_a_sanitized_command_preview_across_updates() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCall(
                ToolCall::new("tool-1", "Bash")
                    .kind(ToolKind::Execute)
                    .status(ToolCallStatus::InProgress)
                    .raw_input(serde_json::json!({
                        "command": "TOKEN=private deploy --api-key secret src/main.rs"
                    })),
            ),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }]
                if activity.detail.as_deref()
                    == Some("TOKEN=[redacted] deploy --api-key [redacted] src/main.rs")
                    && activity.details == [ActivityDetail::code(
                        "Ran",
                        "TOKEN=[redacted] deploy --api-key [redacted] src/main.rs"
                    )]
        ));
        let retained = tool_calls["tool-1"]
            .raw_input
            .as_ref()
            .expect("sanitized command preview");
        assert_eq!(
            retained.get("command").and_then(serde_json::Value::as_str),
            Some("TOKEN=[redacted] deploy --api-key [redacted] src/main.rs")
        );
        assert!(!retained.to_string().contains("private"));
        assert!(!retained.to_string().contains("secret"));

        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
            )),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }]
                if activity.status == ActivityStatus::Completed
                    && activity.detail.as_deref()
                        == Some("TOKEN=[redacted] deploy --api-key [redacted] src/main.rs")
        ));
    }

    #[test]
    fn advertised_session_modes_become_permission_settings() {
        let modes = SessionModeState::new(
            "default",
            vec![
                SessionMode::new("default", "Manual")
                    .description("Ask before sensitive operations"),
                SessionMode::new("bypassPermissions", "Bypass Permissions")
                    .description("Run tools without approval prompts"),
            ],
        );
        let catalog = settings_catalog(&[], Some(&modes));
        assert_eq!(catalog.permissions.len(), 2);
        assert_eq!(catalog.permissions[0].value, "default");
        assert_eq!(catalog.permissions[0].label, "Manual");
        assert_eq!(catalog.permissions[1].value, "bypassPermissions");
        assert_eq!(
            catalog.permissions[1].description.as_deref(),
            Some("Run tools without approval prompts")
        );
    }

    #[test]
    fn mode_config_options_replace_stale_legacy_mode_state() {
        use agent_client_protocol::schema::v1::{
            SessionConfigOption, SessionConfigOptionCategory, SessionConfigSelectOption,
        };

        let legacy = SessionModeState::new(
            "auto",
            vec![
                SessionMode::new("default", "Manual"),
                SessionMode::new("auto", "Auto"),
            ],
        );
        let config = SessionConfigOption::select(
            "mode",
            "Mode",
            "default",
            vec![SessionConfigSelectOption::new("default", "Manual")],
        )
        .category(SessionConfigOptionCategory::Mode);

        let reconciled = session_modes(&[config], Some(&legacy)).expect("mode state");
        assert_eq!(reconciled.current_mode_id.to_string(), "default");
        assert_eq!(reconciled.available_modes.len(), 1);
        assert_eq!(reconciled.available_modes[0].id.to_string(), "default");
    }

    #[test]
    fn native_tool_names_map_to_human_activity_without_exposing_identifiers() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCall(
                ToolCall::new("tool-1", "search_web")
                    .kind(ToolKind::Other)
                    .status(ToolCallStatus::InProgress),
            ),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }]
                if activity.kind == ActivitySemanticKind::Search
                    && activity.title == "Searching the web"
                    && activity.detail.is_none()
        ));
        assert_eq!(tool_calls["tool-1"].title, "Searching the web");
    }

    #[test]
    fn retained_tool_state_is_count_bounded_and_payload_free() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        for index in 0..=MAX_RETAINED_TOOL_CALLS {
            session_update_events(
                &turn_id,
                &mut tool_calls,
                SessionUpdate::ToolCall(
                    ToolCall::new(format!("tool-{index}"), "x".repeat(1_000))
                        .status(ToolCallStatus::InProgress)
                        .raw_input(serde_json::json!({ "token": "must-not-be-retained" }))
                        .raw_output(serde_json::json!({ "secret": "must-not-be-retained" })),
                ),
            );
        }

        assert_eq!(tool_calls.len(), MAX_RETAINED_TOOL_CALLS);
        assert!(tool_calls.values().all(|call| {
            call.raw_input.is_none()
                && call.raw_output.is_none()
                && call.content.is_empty()
                && call.meta.is_none()
                && call.title == "Using an agent tool"
        }));
    }

    #[test]
    fn tool_call_updates_emit_complete_replaceable_snapshots() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCall(
                ToolCall::new("tool-1", "Run focused checks")
                    .kind(ToolKind::Execute)
                    .status(ToolCallStatus::Pending)
                    .locations(vec![ToolCallLocation::new("/workspace")]),
            ),
        );
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new()
                    .title("Run bridge tests")
                    .status(ToolCallStatus::Completed),
            )),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }]
                if activity.activity_id == "tool-1"
                    && activity.kind == ActivitySemanticKind::Execute
                    && activity.status == ActivityStatus::Completed
                    && activity.title == "Running command"
                    && activity.paths == [std::path::PathBuf::from("/workspace")]
                    && activity.detail.as_deref() == Some("Run focused checks")
        ));
    }

    #[test]
    fn incomplete_first_acp_patch_does_not_invent_an_activity_snapshot() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new().status(ToolCallStatus::InProgress),
            )),
        );
        assert!(events.is_empty());
    }

    #[test]
    fn maps_stable_acp_plan_as_a_replace_all_snapshot() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::Plan(Plan::new(vec![
                PlanEntry::new(
                    "Inspect",
                    PlanEntryPriority::High,
                    PlanEntryStatus::Completed,
                ),
                PlanEntry::new(
                    "Implement",
                    PlanEntryPriority::Medium,
                    PlanEntryStatus::InProgress,
                ),
            ])),
        );
        assert_eq!(
            events,
            vec![AgentEvent::PlanUpdated {
                turn_id,
                explanation: None,
                steps: vec![
                    PlanStep {
                        text: "Inspect".to_string(),
                        status: PlanStepStatus::Completed,
                    },
                    PlanStep {
                        text: "Implement".to_string(),
                        status: PlanStepStatus::InProgress,
                    },
                ],
            }]
        );
    }

    #[test]
    fn distinguishes_token_and_turn_limits_from_completion() {
        assert_eq!(turn_outcome(StopReason::EndTurn), TurnOutcome::Completed);
        assert_eq!(turn_outcome(StopReason::MaxTokens), TurnOutcome::TokenLimit);
        assert_eq!(
            turn_outcome(StopReason::MaxTurnRequests),
            TurnOutcome::TurnLimit
        );
    }

    #[test]
    fn named_agent_tools_are_not_shell_commands() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCall(
                ToolCall::new("tool-1", "Run invoke_subagent")
                    .kind(ToolKind::Other)
                    .raw_input(serde_json::json!({ "Prompt": "find parse", "Role": "Explore" })),
            ),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }]
                if activity.kind == ActivitySemanticKind::Other
                    && activity.title == "invoke_subagent"
                    && activity.details.is_empty()
        ));
        // A status-only patch keeps reading as the same tool.
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                "tool-1",
                ToolCallUpdateFields::new().status(ToolCallStatus::Completed),
            )),
        );
        assert!(matches!(
            events.as_slice(),
            [AgentEvent::ActivityUpsert { activity, .. }]
                if activity.kind == ActivitySemanticKind::Other
                    && activity.title == "invoke_subagent"
                    && activity.status == ActivityStatus::Completed
        ));
        // A real command titled with arguments is still a command.
        assert_eq!(agent_tool_name(ToolKind::Execute, "Run update_steps"), None);
        assert_eq!(agent_tool_name(ToolKind::Other, "Run cargo test"), None);
    }

    #[test]
    fn update_steps_is_a_task_list() {
        let turn_id = TurnId::new("turn-1").expect("turn id");
        let mut tool_calls = ToolCallSnapshots::new();
        let steps = serde_json::json!({ "steps": [
            { "title": "Fix parse", "status": "completed" },
            { "title": "Run  tests", "status": "in_progress" },
            { "title": "Update NOTES.md", "status": "pending" },
            { "title": "Unknown", "status": "skipped" },
        ]});
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCall(
                ToolCall::new("steps-1", "Run update_steps")
                    .kind(ToolKind::Other)
                    .raw_input(steps.clone()),
            ),
        );
        assert_eq!(
            events,
            vec![AgentEvent::PlanUpdated {
                turn_id: turn_id.clone(),
                explanation: None,
                steps: vec![
                    PlanStep {
                        text: "Fix parse".to_string(),
                        status: PlanStepStatus::Completed,
                    },
                    PlanStep {
                        text: "Run tests".to_string(),
                        status: PlanStepStatus::InProgress,
                    },
                    PlanStep {
                        text: "Update NOTES.md".to_string(),
                        status: PlanStepStatus::Pending,
                    },
                ],
            }]
        );
        // Its completion repeats the list: nothing new to show.
        let events = session_update_events(
            &turn_id,
            &mut tool_calls,
            SessionUpdate::ToolCallUpdate(ToolCallUpdate::new(
                "steps-1",
                ToolCallUpdateFields::new()
                    .status(ToolCallStatus::Completed)
                    .title("Run update_steps")
                    .kind(ToolKind::Other)
                    .raw_input(steps),
            )),
        );
        assert!(events.is_empty(), "{events:?}");
    }

    #[test]
    fn edit_approvals_name_their_files() {
        let request = |kind| {
            RequestPermissionRequest::new(
                "session-1",
                ToolCallUpdate::new(
                    "tool-1",
                    ToolCallUpdateFields::new().kind(kind).locations(vec![
                        ToolCallLocation::new("/repo/NOTES.md"),
                        ToolCallLocation::new("/repo/NOTES.md"),
                        ToolCallLocation::new("relative.md"),
                    ]),
                ),
                Vec::new(),
            )
        };
        assert_eq!(
            permission_paths(&request(ToolKind::Edit)),
            [std::path::PathBuf::from("/repo/NOTES.md")]
        );
        assert!(permission_paths(&request(ToolKind::Read)).is_empty());
    }

    #[test]
    fn edit_approvals_without_locations_name_the_input_file() {
        // What grok 2.0 sends for a write: no locations, the path in rawInput.
        let request = |raw| {
            RequestPermissionRequest::new(
                "session-1",
                ToolCallUpdate::new(
                    "tool-1",
                    ToolCallUpdateFields::new()
                        .kind(ToolKind::Edit)
                        .title("Write `/repo/hello.txt`")
                        .raw_input(raw),
                ),
                Vec::new(),
            )
        };
        assert_eq!(
            permission_paths(&request(serde_json::json!({
                "variant": "Write",
                "file_path": "/repo/hello.txt",
                "content": "hi\n",
            }))),
            [std::path::PathBuf::from("/repo/hello.txt")]
        );
        assert!(
            permission_paths(&request(serde_json::json!({"file_path": "relative.txt"}))).is_empty()
        );
    }

    #[test]
    fn approvals_name_the_tool_path_or_address_and_nothing_else() {
        let summary = |id: &str, kind: Option<ToolKind>, title: &str, raw: serde_json::Value| {
            let mut fields = ToolCallUpdateFields::new().title(title).raw_input(raw);
            fields.kind = kind;
            permission_summary(&RequestPermissionRequest::new(
                "session",
                ToolCallUpdate::new(id.to_string(), fields),
                Vec::new(),
            ))
        };
        for (kind, title, raw, expected) in [
            (
                None,
                "send_mail: to=boss token=hunter2",
                serde_json::json!({ "token": "hunter2" }),
                "Use send_mail",
            ),
            (
                Some(ToolKind::Other),
                "Send the hunter2 letter",
                serde_json::json!({}),
                "Use an agent tool",
            ),
            (
                Some(ToolKind::Read),
                "Read",
                serde_json::json!({ "AbsolutePath": "/work/src/main.rs", "Note": "hunter2" }),
                "Read /work/src/main.rs",
            ),
            (
                Some(ToolKind::Search),
                "Search",
                serde_json::json!({ "SearchPath": "/work", "Query": "hunter2" }),
                "Search /work",
            ),
            (
                Some(ToolKind::Fetch),
                "Fetch",
                serde_json::json!({ "url": "https://me:hunter2@example.com/docs?key=hunter2#x" }),
                "Fetch https://example.com/docs?…",
            ),
            (
                Some(ToolKind::Fetch),
                "Fetch",
                serde_json::json!({ "url": "not an address hunter2" }),
                "Fetch external content",
            ),
        ] {
            let shown = summary("call-1", kind, title, raw);
            assert_eq!(shown, expected);
            assert!(!shown.contains("hunter2"));
        }
        assert_eq!(
            summary(
                "interaction_1",
                None,
                "Deploy to production?",
                serde_json::Value::Null
            ),
            "Deploy to production?"
        );
    }

    #[test]
    fn antigravity_commands_and_targets_are_read_from_its_own_keys() {
        let request = |kind, raw| {
            RequestPermissionRequest::new(
                "session",
                ToolCallUpdate::new(
                    "call-1",
                    ToolCallUpdateFields::new().kind(kind).raw_input(raw),
                ),
                Vec::new(),
            )
        };
        assert_eq!(
            permission_command(&request(
                ToolKind::Execute,
                serde_json::json!({ "CommandLine": "cargo test" })
            ))
            .as_deref(),
            Some("cargo test")
        );
        assert_eq!(
            permission_paths(&request(
                ToolKind::Edit,
                serde_json::json!({ "TargetFile": "/work/a.rs", "CodeContent": "secret" })
            )),
            [std::path::PathBuf::from("/work/a.rs")]
        );
    }

    fn select(
        category: SessionConfigOptionCategory,
        current: &str,
        values: &[&str],
    ) -> SessionConfigOption {
        let values = values
            .iter()
            .map(|value| SessionConfigSelectOption::new(value.to_string(), value.to_string()))
            .collect::<Vec<_>>();
        SessionConfigOption::select("option", "Option", current.to_owned(), values)
            .category(category)
    }

    #[test]
    fn only_a_listing_agent_says_a_saved_value_is_not_offered() {
        use SessionConfigOptionCategory::{Model, ThoughtLevel};
        let asked = TurnOptions {
            model: Some("gone".to_owned()),
            reasoning: Some("max".to_owned()),
            ..TurnOptions::default()
        };
        let report = |options: &[SessionConfigOption]| {
            let report = effective_settings(options, &asked);
            (
                report.model.map(|model| model.value),
                report.effort,
                report.not_offered.model,
                report.not_offered.effort,
            )
        };
        let some = |value: &str| Some(value.to_owned());
        // It lists nothing: signed out, or left out when it resumed.
        assert_eq!(report(&[]), (None, None, None, None));
        assert_eq!(
            report(&[select(Model, "", &[]), select(ThoughtLevel, "", &[])]),
            (None, None, None, None)
        );
        // It lists models, and this one has no levels.
        assert_eq!(
            report(&[select(Model, "a", &["a", "b"])]),
            (some("a"), None, some("gone"), some("max"))
        );
        assert_eq!(
            report(&[
                select(Model, "a", &["a"]),
                select(ThoughtLevel, "low", &["low", "high"])
            ]),
            (some("a"), some("low"), some("gone"), some("max"))
        );
        // Still on the saved model, though it left the list.
        assert_eq!(
            report(&[
                select(Model, "gone", &["a"]),
                select(ThoughtLevel, "max", &["low", "max"])
            ]),
            (some("gone"), some("max"), None, None)
        );
    }
}

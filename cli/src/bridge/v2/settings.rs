//! Bot chat settings for v2 works: Agent Settings and the composer chain
//! (spec §6, decided Oct 26). Model, reasoning and permission mode come from
//! the harness's own catalog and apply to this thread's work from the next
//! message on. The folder is a choice among the agent's folders until a
//! session works there. Item IDs match what the apps already read
//! (`ComposeAgentSettingsItem`).

use inline_agent_bridge::harness::{Catalog, EffectiveSettings, SettingsChange};
use inline_agent_bridge::{DriverModelOption, DriverSettingOption, DriverUsageWindow};
use inline_client::{
    AgentConfigurationCatalog, AgentModelCatalog, AgentModelOption, AgentProjectCatalog,
    AgentReasoningCatalog, AgentReasoningEffortOption, BotCapability, BotCapabilityKind,
    BotChatSettingsControl, BotChatSettingsDocument, BotChatSettingsInfoTone, BotChatSettingsItem,
    BotChatSettingsProblem, BotChatSettingsProblemCode, BotChatSettingsResponse,
    BotChatSettingsSection, BotChatSettingsSelectOption, BotSettingsValue,
};

pub(crate) const SETTINGS_VERSION: u32 = 1;
const AGENT_CONFIGURATION_VERSION: u32 = 1;

pub(crate) const ITEM_MODEL: &str = "agent.model";
pub(crate) const ITEM_REASONING: &str = "agent.reasoning";
pub(crate) const ITEM_PERMISSIONS: &str = "agent.permissions";
pub(crate) const ITEM_COMPACT: &str = "session.compact";
const ITEM_FOLDER: &str = "workspace.folder";
/// The thread's folder as a choice; the apps read this id's select.
pub(crate) const ITEM_FOLDER_CHOICE: &str = "workspace.project";
/// Account limits. Each window item's ID carries its numbers for Compose's
/// usage popover, and its position to stay unique:
/// `account.usage.window:<minutes>:<used %>:<resets at>:<index>`.
const SECTION_USAGE: &str = "account.usage";
const ITEM_USAGE_WINDOW: &str = "account.usage.window";
/// This thread's context window: `session.context:<used tokens>:<window>`.
const ITEM_CONTEXT: &str = "session.context";
/// "Use the harness's default", as a select value.
const DEFAULT_VALUE: &str = "__inline_provider_default__";
/// The thread's folder when it is not among the choices.
const CURRENT_FOLDER_VALUE: &str = "__inline_current_folder__";
/// Inline takes at most 100 options per select; one stays free for the
/// thread's folder when it is not among the choices.
const MAX_FOLDER_OPTIONS: usize = 99;
/// Inline's limits on a select's options and their values.
const MAX_SELECT_OPTIONS: usize = 100;
const MAX_OPTION_VALUE_BYTES: usize = 256;

/// What a settings invocation asks for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Invocation {
    Change(SettingsChange),
    /// The thread's folder, by its choice id.
    Folder(String),
    Compact,
}

/// The capabilities that make the apps offer settings and the chain.
pub(crate) fn capabilities(
    catalog: &Catalog,
    folders: Option<AgentProjectCatalog>,
) -> Vec<BotCapability> {
    vec![
        BotCapability {
            kind: BotCapabilityKind::ChatSettings,
            version: SETTINGS_VERSION,
            agent_configuration: None,
        },
        BotCapability {
            kind: BotCapabilityKind::AgentConfiguration,
            version: AGENT_CONFIGURATION_VERSION,
            agent_configuration: Some(configuration_catalog(catalog, folders)),
        },
    ]
}

/// Folders, models and efforts as the apps' Agent configuration catalog
/// (folders are its `projects`).
pub(crate) fn configuration_catalog(
    catalog: &Catalog,
    folders: Option<AgentProjectCatalog>,
) -> AgentConfigurationCatalog {
    let mut efforts: Vec<AgentReasoningEffortOption> = Vec::new();
    for model in &catalog.models {
        for effort in &model.reasoning {
            if !efforts.iter().any(|known| known.id == effort.value) {
                efforts.push(AgentReasoningEffortOption {
                    id: effort.value.clone(),
                    label: effort.label.clone(),
                    description: effort.description.clone(),
                });
            }
        }
    }
    AgentConfigurationCatalog {
        projects: folders,
        models: (!catalog.models.is_empty()).then(|| AgentModelCatalog {
            options: catalog
                .models
                .iter()
                .map(|model| AgentModelOption {
                    id: model.value.clone(),
                    label: model.label.clone(),
                    description: model.description.clone(),
                    reasoning_effort_ids: model
                        .reasoning
                        .iter()
                        .map(|effort| effort.value.clone())
                        .collect(),
                    default_reasoning_effort_id: model.default_reasoning.clone(),
                })
                .collect(),
            default_model_id: catalog
                .models
                .iter()
                .find(|model| model.is_default)
                .map(|model| model.value.clone()),
        }),
        reasoning: (!efforts.is_empty()).then_some(AgentReasoningCatalog { options: efforts }),
    }
}

/// A folder a thread can pick.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Folder {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
}

/// Where the document's facts come from.
pub(crate) struct DocumentFacts<'a> {
    pub catalog: &'a Catalog,
    /// This thread's choices; `None` fields are the harness's defaults.
    pub settings: &'a SettingsChange,
    /// The listing's default is what a session runs, a choice included.
    pub lists_running: bool,
    pub folder_label: &'a str,
    pub machine_label: &'a str,
    /// The folders this thread can pick here; empty shows its folder only.
    pub folders: &'a [Folder],
    /// The thread's folder among `folders`.
    pub folder_id: Option<&'a str>,
    /// A session works in the folder, so it stays.
    pub folder_fixed: bool,
    /// A session is open, so it can be compacted now.
    pub can_compact: bool,
    /// The structured compact operation is supported (or not yet known for
    /// native harnesses). A provider's `/compact` command is a separate route.
    pub compact_supported: bool,
    /// The account's usage windows, as the harness last reported them.
    pub usage: &'a [DriverUsageWindow],
    /// This thread's context fill, once a turn reported it.
    pub context: Option<ContextUsage>,
    /// The permission mode a thread without its own pick runs in: the one
    /// the agent's person last picked, else Full access.
    pub permission_default: Option<&'a str>,
}

impl DocumentFacts<'_> {
    /// The model named as the default, when the listing tells it.
    fn default_model(&self) -> Option<&DriverModelOption> {
        let told = !self.lists_running || self.settings.model.is_none();
        default_model(self.catalog).filter(|_| told)
    }

    /// The same for `model`'s reasoning.
    fn default_reasoning<'m>(&self, model: &'m DriverModelOption) -> Option<&'m str> {
        let told = !self.lists_running
            || (self.settings.model.is_none() && self.settings.effort.is_none());
        model.default_reasoning.as_deref().filter(|_| told)
    }
}

/// How full a thread's context window is.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ContextUsage {
    pub used: u64,
    pub window: u64,
}

pub(crate) fn document(facts: &DocumentFacts<'_>) -> BotChatSettingsDocument {
    let catalog = facts.catalog;
    let settings = facts.settings;
    let mut agent = Vec::new();
    if !catalog.models.is_empty() {
        let default_model = facts.default_model();
        agent.push(select(
            ITEM_MODEL,
            "Model",
            settings.model.as_deref(),
            default_model.map(|model| model.label.as_str()),
            // The default's row names its model, so that model isn't listed
            // again unless the thread pinned it.
            catalog
                .models
                .iter()
                .filter(|model| {
                    let id = Some(model.value.as_str());
                    default_model.map(|default| default.value.as_str()) != id
                        || settings.model.as_deref() == id
                })
                .map(|model| {
                    (
                        model.value.clone(),
                        model.label.clone(),
                        model.description.clone(),
                    )
                }),
        ));
    }
    let model = settings
        .model
        .as_deref()
        .and_then(|id| catalog.models.iter().find(|model| model.value == id))
        .or_else(|| catalog.models.iter().find(|model| model.is_default));
    if let Some(model) = model.filter(|model| !model.reasoning.is_empty()) {
        let default_effort = facts.default_reasoning(model).and_then(|id| {
            model
                .reasoning
                .iter()
                .find(|effort| effort.value == id)
                .map(|effort| effort.label.as_str())
        });
        agent.push(select(
            ITEM_REASONING,
            "Reasoning",
            settings.effort.as_deref(),
            default_effort,
            model.reasoning.iter().map(|effort| {
                (
                    effort.value.clone(),
                    effort.label.clone(),
                    effort.description.clone(),
                )
            }),
        ));
    }
    if !catalog.permission_modes.is_empty() {
        agent.push(permissions_item(
            catalog,
            permission_shown(settings, facts.permission_default),
        ));
    }
    let mut session: Vec<BotChatSettingsItem> = facts
        .context
        .filter(|context| context.window > 0)
        .map(context_item)
        .into_iter()
        .collect();
    if facts.compact_supported {
        session.push(BotChatSettingsItem {
            id: ITEM_COMPACT.to_owned(),
            label: Some("Compact context".to_owned()),
            description: Some("Summarize this thread's session to free context.".to_owned()),
            disabled: !facts.can_compact,
            disabled_reason: (!facts.can_compact)
                .then(|| "Nothing is open in this thread yet.".to_owned()),
            control: BotChatSettingsControl::Button,
        });
    }
    let workspace = if facts.folders.is_empty() {
        vec![BotChatSettingsItem {
            id: ITEM_FOLDER.to_owned(),
            label: Some("Folder".to_owned()),
            description: Some(format!("On {}", facts.machine_label)),
            disabled: false,
            disabled_reason: None,
            control: BotChatSettingsControl::Info {
                text: facts.folder_label.to_owned(),
                tone: BotChatSettingsInfoTone::Neutral,
            },
        }]
    } else {
        vec![folder_choice(facts)]
    };
    let usage = usage_items(facts.usage);
    let sections = [
        (SECTION_USAGE, "Usage", usage),
        ("agent", "Agent", agent),
        ("session", "Session", session),
        ("workspace", "Workspace", workspace),
    ]
    .into_iter()
    .filter(|(_, _, items)| !items.is_empty())
    .map(|(id, title, items)| BotChatSettingsSection {
        id: id.to_owned(),
        title: Some(title.to_owned()),
        description: None,
        items,
    })
    .collect();
    BotChatSettingsDocument {
        version: SETTINGS_VERSION,
        revision: revision(facts),
        sections,
    }
}

/// Claude's and Codex's Auto: the harness approves routine actions itself.
pub(crate) const PERMISSION_AUTO: &str = "auto";
/// Claude's and Codex's Full access, the mode a thread runs in until its
/// person picks another.
pub(crate) const PERMISSION_FULL_ACCESS: [&str; 2] = ["bypassPermissions", ":danger-full-access"];
/// The agent default the ledger keeps for new threads.
pub(crate) const DEFAULT_PERMISSION_KEY: &str = "permission_mode";

/// Whether a new thread may be pinned to `mode`: the harness lists it and its
/// host allows it. A listing without permission modes can't say, so it may.
pub(crate) fn permission_allowed(catalog: &Catalog, mode: &str) -> bool {
    catalog.permission_modes.is_empty()
        || catalog
            .permission_modes
            .iter()
            .any(|known| known.value == mode && !known.disabled)
}

/// The harness lists `mode` but its host forbids it, as Codex does for a
/// profile its managed requirements disallow: a session in it is refused.
pub(crate) fn permission_forbidden(catalog: &Catalog, mode: &str) -> bool {
    catalog
        .permission_modes
        .iter()
        .any(|known| known.value == mode && known.disabled)
}

/// The permission mode the chain shows for a thread: its pick, else the
/// agent's default.
fn permission_shown<'a>(settings: &'a SettingsChange, default: Option<&'a str>) -> Option<&'a str> {
    settings
        .permission_mode
        .as_deref()
        .filter(|mode| !mode.is_empty())
        .or(default)
}

/// The choices the chain offers: Auto and Full access when the harness has
/// them, else every mode it lists. Other modes stay reachable with
/// `/permissions`.
pub(crate) fn chain_permission_modes(catalog: &Catalog) -> Vec<&DriverSettingOption> {
    let find = |values: &[&str]| {
        catalog
            .permission_modes
            .iter()
            .find(|mode| !mode.disabled && values.contains(&mode.value.as_str()))
    };
    let primary: Vec<&DriverSettingOption> =
        [find(&[PERMISSION_AUTO]), find(&PERMISSION_FULL_ACCESS)]
            .into_iter()
            .flatten()
            .collect();
    if primary.is_empty() {
        catalog.permission_modes.iter().collect()
    } else {
        primary
    }
}

/// Permissions as a select. With a mode to show there is no "Default":
/// the thread runs in the mode shown.
fn permissions_item(catalog: &Catalog, shown: Option<&str>) -> BotChatSettingsItem {
    let mut item = select(
        ITEM_PERMISSIONS,
        "Permissions",
        shown,
        None,
        chain_permission_modes(catalog).into_iter().map(|mode| {
            (
                mode.value.clone(),
                mode.label.clone(),
                mode.description.clone(),
            )
        }),
    );
    if shown.is_some()
        && let BotChatSettingsControl::Select { options, .. } = &mut item.control
    {
        options.retain(|option| option.value != DEFAULT_VALUE);
    }
    item
}

/// A pick to keep as the agent's default for new threads: a mode, never a
/// return to the harness default.
pub(crate) fn permission_pick(change: &SettingsChange) -> Option<&str> {
    change
        .permission_mode
        .as_deref()
        .filter(|mode| !mode.is_empty())
}

/// One read-only item per usage window, 5-hour first, in the harness's
/// numbers. They stay out of the revision: usage is not a choice.
fn usage_items(windows: &[DriverUsageWindow]) -> Vec<BotChatSettingsItem> {
    let mut windows: Vec<&DriverUsageWindow> = windows.iter().take(8).collect();
    windows.sort_by_key(|window| window.window_minutes.unwrap_or(i64::MAX));
    windows
        .iter()
        .enumerate()
        .map(|(index, window)| {
            let shared = windows
                .iter()
                .filter(|other| other.window_minutes == window.window_minutes)
                .count()
                > 1;
            BotChatSettingsItem {
                id: format!(
                    "{ITEM_USAGE_WINDOW}:{}:{}:{}:{index}",
                    window.window_minutes.unwrap_or(0),
                    window.used_percent,
                    window.resets_at.unwrap_or(0)
                ),
                label: Some(window_title(window, shared)),
                description: window
                    .resets_at
                    .and_then(|seconds| chrono::DateTime::from_timestamp(seconds, 0))
                    .map(|time| format!("Resets {}", time.format("%b %-d at %H:%M UTC"))),
                disabled: true,
                disabled_reason: None,
                control: BotChatSettingsControl::Info {
                    text: format!("{}% used", window.used_percent),
                    tone: if window.used_percent >= 100 {
                        BotChatSettingsInfoTone::Warning
                    } else {
                        BotChatSettingsInfoTone::Neutral
                    },
                },
            }
        })
        .collect()
}

/// "5-hour limit", "Weekly · all models"; the harness's own name tells
/// windows of the same length apart (Claude's `seven_day_opus`).
fn window_title(window: &DriverUsageWindow, shared: bool) -> String {
    let base = match window.window_minutes {
        Some(10_080) if window.label.starts_with("seven_day") => "Weekly".to_owned(),
        Some(10_080) => "Weekly limit".to_owned(),
        Some(minutes) if minutes % 60 == 0 => format!("{}-hour limit", minutes / 60),
        Some(minutes) => format!("{minutes}-minute limit"),
        None => window.label.clone(),
    };
    let scope = window
        .label
        .strip_prefix("seven_day_")
        .or_else(|| window.label.strip_prefix("five_hour_"))
        .map(|model| {
            let mut name = model.replace('_', " ");
            if let Some(first) = name.get_mut(..1) {
                first.make_ascii_uppercase();
            }
            name
        });
    match scope {
        Some(scope) => format!("{base} · {scope}"),
        None if window.label == "seven_day" => format!("{base} · all models"),
        None if shared && window.window_minutes.is_some() => format!("{base} · {}", window.label),
        None => base,
    }
}

fn context_item(context: ContextUsage) -> BotChatSettingsItem {
    let used = context.used.min(context.window);
    let percent = used.saturating_mul(100) / context.window;
    BotChatSettingsItem {
        id: format!("{ITEM_CONTEXT}:{}:{}", context.used, context.window),
        label: Some("Context window".to_owned()),
        description: Some(format!(
            "{} of {} tokens used",
            token_count(context.used),
            token_count(context.window)
        )),
        disabled: true,
        disabled_reason: None,
        control: BotChatSettingsControl::Info {
            text: format!("{percent}% full"),
            tone: if percent >= 90 {
                BotChatSettingsInfoTone::Warning
            } else {
                BotChatSettingsInfoTone::Neutral
            },
        },
    }
}

/// "850", "439k", "1.2M".
fn token_count(tokens: u64) -> String {
    match tokens {
        0..1_000 => tokens.to_string(),
        1_000..1_000_000 => format!("{}k", tokens / 1_000),
        _ => {
            let tenths = tokens / 100_000;
            if tenths.is_multiple_of(10) {
                format!("{}M", tenths / 10)
            } else {
                format!("{}.{}M", tenths / 10, tenths % 10)
            }
        }
    }
}

/// The thread's folder as a choice. Once a session works in it, it stays:
/// the choice is shown, disabled, with how to work elsewhere.
fn folder_choice(facts: &DocumentFacts<'_>) -> BotChatSettingsItem {
    let fixed = facts.folder_fixed;
    let mut options: Vec<BotChatSettingsSelectOption> = facts
        .folders
        .iter()
        .map(|folder| BotChatSettingsSelectOption {
            value: folder.id.clone(),
            label: folder.label.clone(),
            description: folder.description.clone(),
            disabled: fixed,
        })
        .collect();
    if options.len() > MAX_FOLDER_OPTIONS {
        // Keep the thread's own choice when it falls past the cut.
        let chosen = facts
            .folder_id
            .and_then(|id| options.iter().position(|option| option.value == id))
            .filter(|index| *index >= MAX_FOLDER_OPTIONS)
            .map(|index| options.remove(index));
        options.truncate(MAX_FOLDER_OPTIONS - usize::from(chosen.is_some()));
        options.extend(chosen);
    }
    let value = match facts.folder_id {
        Some(id) if options.iter().any(|option| option.value == id) => id.to_owned(),
        _ => {
            options.insert(
                0,
                BotChatSettingsSelectOption {
                    value: CURRENT_FOLDER_VALUE.to_owned(),
                    label: facts.folder_label.to_owned(),
                    description: Some("Not among this agent's folders.".to_owned()),
                    disabled: true,
                },
            );
            CURRENT_FOLDER_VALUE.to_owned()
        }
    };
    BotChatSettingsItem {
        id: ITEM_FOLDER_CHOICE.to_owned(),
        label: Some("Folder".to_owned()),
        description: Some(format!("On {}", facts.machine_label)),
        disabled: fixed,
        disabled_reason: fixed.then(|| folder_fixed(facts.folder_label)),
        control: BotChatSettingsControl::Select { value, options },
    }
}

/// Why a thread's folder can't change: a session works there.
pub(crate) fn folder_fixed(folder_label: &str) -> String {
    format!(
        "This thread's session works in {folder_label}. Start a new thread to work in another folder."
    )
}

/// Changes with every value the document shows, so a stale invocation is
/// refused rather than applied to settings the person did not see.
fn revision(facts: &DocumentFacts<'_>) -> String {
    let settings = facts.settings;
    let models: Vec<&str> = facts
        .catalog
        .models
        .iter()
        .map(|model| model.value.as_str())
        .collect();
    // The default is shown by name, so another default is another document.
    let default = facts.default_model();
    let key = format!(
        "{}|{}|{}|{}|{}|{}|{}|{}|{}|{}|{}",
        settings.model.as_deref().unwrap_or(""),
        settings.effort.as_deref().unwrap_or(""),
        permission_shown(settings, facts.permission_default).unwrap_or(""),
        models.join(","),
        default.map_or("", |model| model.value.as_str()),
        default
            .and_then(|model| facts.default_reasoning(model))
            .unwrap_or(""),
        facts.can_compact,
        facts.compact_supported,
        facts.folder_label,
        facts.folder_id.unwrap_or(""),
        facts.folder_fixed,
    );
    let digest = <sha2::Sha256 as sha2::Digest>::digest(key.as_bytes());
    digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The first choice is the harness's default: named for what it runs when
/// the harness says ("Opus 5.5", described "Default"), else "Default".
fn select(
    id: &str,
    label: &str,
    current: Option<&str>,
    default: Option<&str>,
    options: impl Iterator<Item = (String, String, Option<String>)>,
) -> BotChatSettingsItem {
    let default = default.map(str::trim).filter(|name| !name.is_empty());
    let mut choices = vec![BotChatSettingsSelectOption {
        value: DEFAULT_VALUE.to_owned(),
        label: default.unwrap_or("Default").to_owned(),
        description: Some(
            if default.is_some() {
                "Default"
            } else {
                "What the harness uses on its own."
            }
            .to_owned(),
        ),
        disabled: false,
    }];
    // Inline refuses a select with a blank label or value, a repeated value
    // or more than 100 options; one stays free for the current value below.
    for (value, label, description) in options {
        let label = if label.trim().is_empty() {
            value.clone()
        } else {
            label
        };
        if value.trim().is_empty()
            || value.len() > MAX_OPTION_VALUE_BYTES
            || choices.len() >= MAX_SELECT_OPTIONS - 1
            || choices.iter().any(|choice| choice.value == value)
        {
            continue;
        }
        choices.push(BotChatSettingsSelectOption {
            value,
            label,
            description,
            disabled: false,
        });
    }
    let value = current
        .filter(|value| !value.trim().is_empty())
        .unwrap_or(DEFAULT_VALUE);
    // A choice this list does not offer: an effort picked for another model,
    // or a model the harness no longer lists. Inline refuses a select whose
    // value is not among its options, so it shows as itself, unavailable.
    if !choices.iter().any(|choice| choice.value == value) {
        choices.push(BotChatSettingsSelectOption {
            value: value.to_owned(),
            label: value.to_owned(),
            description: Some("Not offered here now.".to_owned()),
            disabled: true,
        });
    }
    BotChatSettingsItem {
        id: id.to_owned(),
        label: Some(label.to_owned()),
        description: None,
        disabled: false,
        disabled_reason: None,
        control: BotChatSettingsControl::Select {
            value: value.to_owned(),
            options: choices,
        },
    }
}

/// Reads one invocation against the catalog. A value outside the catalog is
/// refused, never passed through.
pub(crate) fn invocation(
    item_id: &str,
    value: Option<&BotSettingsValue>,
    catalog: &Catalog,
) -> Result<Invocation, &'static str> {
    if item_id == ITEM_COMPACT {
        return Ok(Invocation::Compact);
    }
    let value = match value {
        Some(BotSettingsValue::String(value)) => value.as_str(),
        _ => return Err("Choose a value."),
    };
    if item_id == ITEM_FOLDER_CHOICE {
        if value == CURRENT_FOLDER_VALUE {
            return Err("Choose one of the agent's folders.");
        }
        return Ok(Invocation::Folder(value.to_owned()));
    }
    let chosen = (value != DEFAULT_VALUE).then(|| value.to_owned());
    let mut change = SettingsChange::default();
    match item_id {
        ITEM_MODEL => {
            if let Some(model) = &chosen
                && !catalog.models.iter().any(|known| &known.value == model)
            {
                return Err("That model is not available on this machine.");
            }
            change.model = Some(chosen.unwrap_or_default());
        }
        ITEM_REASONING => {
            if let Some(effort) = &chosen
                && !catalog
                    .models
                    .iter()
                    .any(|model| model.reasoning.iter().any(|known| &known.value == effort))
            {
                return Err("That reasoning level is not available.");
            }
            change.effort = Some(chosen.unwrap_or_default());
        }
        ITEM_PERMISSIONS => {
            if let Some(mode) = &chosen
                && !catalog
                    .permission_modes
                    .iter()
                    .any(|known| &known.value == mode)
            {
                return Err("That permission mode is not available.");
            }
            if let Some(mode) = &chosen
                && permission_forbidden(catalog, mode)
            {
                return Err("This machine doesn't allow that permission mode.");
            }
            change.permission_mode = Some(chosen.unwrap_or_default());
        }
        _ => return Err("This setting is not available for this agent."),
    }
    Ok(Invocation::Change(change))
}

/// A bound thread's composer chain as a change: a model or reasoning this
/// machine no longer offers falls back to the default instead of failing
/// the turn.
pub(crate) fn bound(
    model: Option<String>,
    effort: Option<String>,
    catalog: &Catalog,
) -> SettingsChange {
    let model = model.filter(|model| catalog.models.iter().any(|known| &known.value == model));
    let effort = effort.filter(|effort| {
        catalog
            .models
            .iter()
            .any(|model| model.reasoning.iter().any(|known| &known.value == effort))
    });
    SettingsChange {
        model: Some(model.unwrap_or_default()),
        effort: Some(effort.unwrap_or_default()),
        ..SettingsChange::default()
    }
}

/// Folds a change into a thread's choices. An empty string clears a field
/// back to the harness's default.
pub(crate) fn merge(into: &mut SettingsChange, change: &SettingsChange) {
    let apply = |field: &mut Option<String>, value: &Option<String>| {
        if let Some(value) = value {
            *field = (!value.is_empty()).then(|| value.clone());
        }
    };
    apply(&mut into.model, &change.model);
    apply(&mut into.effort, &change.effort);
    apply(&mut into.speed, &change.speed);
    apply(&mut into.permission_mode, &change.permission_mode);
    if change.folder.is_some() {
        into.folder = change.folder.clone();
    }
}

/// What to tell the thread about saved values the last turn could not use:
/// a line for each that is still saved and was not told `before`.
pub(crate) fn not_offered(
    saved: &SettingsChange,
    before: &EffectiveSettings,
    now: &EffectiveSettings,
) -> Vec<String> {
    let told = &before.not_offered;
    let line = |what: &str, command: &str, value: &Option<String>, used: Option<&str>| {
        let value = value.as_deref()?;
        let instead = used.map_or_else(
            || "the agent uses its own".to_owned(),
            |used| format!("{used} is used"),
        );
        Some(format!(
            "The saved {what} {value} isn't offered now, so {instead}. Change it with {command}."
        ))
    };
    let mut lines = Vec::new();
    let model = &now.not_offered.model;
    if *model == saved.model && *model != told.model {
        lines.extend(line("model", "/model", model, model_in_use(now)));
    }
    let effort = &now.not_offered.effort;
    if *effort == saved.effort && *effort != told.effort {
        lines.extend(line(
            "reasoning level",
            "/reasoning",
            effort,
            now.effort.as_deref(),
        ));
    }
    lines
}

/// A setting as `/status` shows it: the saved value, or what the last turn
/// ran on where the agent did not offer that one.
pub(crate) fn in_use(
    saved: &Option<String>,
    not_offered: &Option<String>,
    used: Option<&str>,
) -> String {
    match (saved, used) {
        (Some(saved), Some(used)) if not_offered.as_ref() == Some(saved) => {
            format!("{used} ({saved} was not offered)")
        }
        (Some(saved), None) if not_offered.as_ref() == Some(saved) => {
            format!("{saved} (not offered, so the agent uses its own)")
        }
        (Some(saved), _) => saved.clone(),
        (None, _) => "default".to_owned(),
    }
}

pub(crate) fn model_in_use(settings: &EffectiveSettings) -> Option<&str> {
    settings.model.as_ref().map(|model| model.value.as_str())
}

/// The model a thread without a choice runs.
fn default_model(catalog: &Catalog) -> Option<&DriverModelOption> {
    catalog.models.iter().find(|model| model.is_default)
}

/// What an open session needs besides [`effective`] when a thread's choice
/// goes from `before` to `after`: a harness has no "back to default" while a
/// session runs, so a model or reasoning that went back to it is sent as the
/// default's own. A default the catalog does not name waits for the next
/// session.
pub(crate) fn reset(
    before: &SettingsChange,
    after: &SettingsChange,
    catalog: &Catalog,
) -> SettingsChange {
    let default = default_model(catalog);
    let model = match after.model.as_deref() {
        Some(id) => catalog.models.iter().find(|model| model.value == id),
        None => default,
    };
    SettingsChange {
        model: default
            .filter(|_| before.model.is_some() && after.model.is_none())
            .map(|model| model.value.clone()),
        effort: model
            .filter(|_| before.effort.is_some() && after.effort.is_none())
            .and_then(|model| model.default_reasoning.clone()),
        ..SettingsChange::default()
    }
}

/// A thread's saved settings as they read today. Claude used to list its
/// default as a model called "default"; picking that was no choice of a model.
pub(crate) fn saved(mut settings: SettingsChange) -> SettingsChange {
    settings.model = settings.model.filter(|model| model != "default");
    settings
}

/// The change as the harness takes it: cleared fields are left out, since
/// the harness has no "back to default" for a running session ([`reset`]
/// names the default instead). The folder is where a session opens, never a
/// change to one that is open.
pub(crate) fn effective(change: &SettingsChange) -> SettingsChange {
    let keep = |value: &Option<String>| value.clone().filter(|value| !value.is_empty());
    SettingsChange {
        model: keep(&change.model),
        effort: keep(&change.effort),
        speed: keep(&change.speed),
        permission_mode: keep(&change.permission_mode),
        folder: None,
    }
}

/// A command's argument as a select value: "default" clears.
pub(crate) fn command_value(argument: &str) -> &str {
    if argument.eq_ignore_ascii_case("default") {
        DEFAULT_VALUE
    } else {
        argument
    }
}

/// `/model`, `/reasoning` or `/permissions` with no argument: the current
/// value and the choices.
pub(crate) fn describe(item: &str, catalog: &Catalog, settings: &SettingsChange) -> String {
    let (label, current, choices): (&str, &Option<String>, Vec<String>) = match item {
        ITEM_MODEL => (
            "Model",
            &settings.model,
            catalog
                .models
                .iter()
                .map(|model| model.value.clone())
                .collect(),
        ),
        ITEM_REASONING => ("Reasoning", &settings.effort, {
            let model = settings
                .model
                .as_deref()
                .and_then(|id| catalog.models.iter().find(|model| model.value == id))
                .or_else(|| catalog.models.iter().find(|model| model.is_default));
            model.map_or_else(Vec::new, |model| {
                model
                    .reasoning
                    .iter()
                    .map(|effort| effort.value.clone())
                    .collect()
            })
        }),
        _ => (
            "Permissions",
            &settings.permission_mode,
            catalog
                .permission_modes
                .iter()
                .map(|mode| mode.value.clone())
                .collect(),
        ),
    };
    let command = match item {
        ITEM_MODEL => "/model",
        ITEM_REASONING => "/reasoning",
        _ => "/permissions",
    };
    let current = current.as_deref().unwrap_or("default");
    if choices.is_empty() {
        return format!("{label}: {current}. This harness offers no choices here.");
    }
    format!(
        "{label}: {current}. Choose with {command} <value>: default, {}.",
        choices.join(", ")
    )
}

pub(crate) fn problem(
    code: BotChatSettingsProblemCode,
    message: &str,
    current: Option<BotChatSettingsDocument>,
) -> BotChatSettingsResponse {
    BotChatSettingsResponse::Problem(BotChatSettingsProblem {
        code,
        message: message.to_owned(),
        current_document: current,
    })
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    fn option(value: &str) -> DriverSettingOption {
        DriverSettingOption {
            value: value.to_owned(),
            label: value.to_uppercase(),
            description: None,
            disabled: false,
        }
    }

    fn catalog() -> Catalog {
        Catalog {
            models: vec![
                DriverModelOption {
                    value: "sol".to_owned(),
                    label: "Sol".to_owned(),
                    description: None,
                    reasoning: vec![option("low"), option("high")],
                    default_reasoning: Some("low".to_owned()),
                    is_default: true,
                },
                DriverModelOption {
                    value: "luna".to_owned(),
                    label: "Luna".to_owned(),
                    description: None,
                    reasoning: Vec::new(),
                    default_reasoning: None,
                    is_default: false,
                },
            ],
            permission_modes: vec![option("default"), option("bypassPermissions")],
            ..Catalog::default()
        }
    }

    #[test]
    fn unsupported_compaction_is_not_offered_even_with_an_open_session() {
        let catalog = catalog();
        let settings = SettingsChange::default();
        let mut facts = facts(&catalog, &settings);
        facts.compact_supported = false;
        let document = document(&facts);
        assert!(
            !document
                .sections
                .iter()
                .flat_map(|section| &section.items)
                .any(|item| item.id == ITEM_COMPACT)
        );
    }

    fn facts<'a>(catalog: &'a Catalog, settings: &'a SettingsChange) -> DocumentFacts<'a> {
        DocumentFacts {
            catalog,
            settings,
            lists_running: false,
            folder_label: "project",
            machine_label: "MacBook",
            folders: &[],
            folder_id: None,
            folder_fixed: false,
            can_compact: true,
            compact_supported: true,
            usage: &[],
            context: None,
            permission_default: None,
        }
    }

    fn folders() -> Vec<Folder> {
        ["inline", "secret-sauce"]
            .into_iter()
            .map(|name| Folder {
                id: format!("workspace-{name}"),
                label: name.to_owned(),
                description: None,
            })
            .collect()
    }

    #[test]
    fn a_long_folder_list_fits_the_select_and_keeps_the_threads_choice() {
        let catalog = catalog();
        let settings = SettingsChange::default();
        let folders: Vec<Folder> = (0..150)
            .map(|index| Folder {
                id: format!("workspace-{index}"),
                label: format!("folder {index}"),
                description: None,
            })
            .collect();
        let document = document(&DocumentFacts {
            folders: &folders,
            folder_id: Some("workspace-140"),
            ..facts(&catalog, &settings)
        });
        let BotChatSettingsControl::Select { value, options } =
            &item(&document, ITEM_FOLDER_CHOICE).control
        else {
            panic!("a folder select");
        };
        assert!(options.len() <= 100, "{}", options.len());
        assert_eq!(value, "workspace-140");
        assert!(options.iter().any(|option| option.value == "workspace-140"));
    }

    #[test]
    fn a_model_scoped_weekly_limit_reads_with_its_model_name() {
        let window = DriverUsageWindow {
            label: "seven_day_fable".to_owned(),
            used_percent: 37,
            window_minutes: Some(10_080),
            resets_at: None,
        };
        assert_eq!(window_title(&window, true), "Weekly · Fable");
    }

    #[test]
    fn usage_windows_with_equal_readings_keep_unique_ids() {
        let catalog = catalog();
        let settings = SettingsChange::default();
        let window = |label: &str| DriverUsageWindow {
            label: label.to_owned(),
            used_percent: 18,
            window_minutes: Some(10_080),
            resets_at: Some(1_793_000_000),
        };
        let windows = [window("seven_day"), window("seven_day_sonnet")];
        let document = document(&DocumentFacts {
            usage: &windows,
            ..facts(&catalog, &settings)
        });
        let ids: Vec<&str> = document
            .sections
            .iter()
            .flat_map(|section| &section.items)
            .map(|item| item.id.as_str())
            .collect();
        let unique: std::collections::HashSet<&str> = ids.iter().copied().collect();
        assert_eq!(
            unique.len(),
            ids.len(),
            "Inline refuses duplicate ids: {ids:?}"
        );
    }

    #[test]
    fn usage_windows_and_context_read_as_items_compose_can_parse() {
        let catalog = catalog();
        let settings = SettingsChange::default();
        let windows = [
            DriverUsageWindow {
                label: "seven_day".to_owned(),
                used_percent: 18,
                window_minutes: Some(10_080),
                resets_at: Some(1_793_000_000),
            },
            DriverUsageWindow {
                label: "five_hour".to_owned(),
                used_percent: 26,
                window_minutes: Some(300),
                resets_at: None,
            },
        ];
        let document = document(&DocumentFacts {
            usage: &windows,
            context: Some(ContextUsage {
                used: 439_000,
                window: 475_000,
            }),
            ..facts(&catalog, &settings)
        });
        let usage = &document.sections[0];
        assert_eq!(usage.id, "account.usage");
        let titles: Vec<(&str, Option<&str>)> = usage
            .items
            .iter()
            .map(|item| (item.id.as_str(), item.label.as_deref()))
            .collect();
        assert_eq!(
            titles,
            vec![
                ("account.usage.window:300:26:0:0", Some("5-hour limit")),
                (
                    "account.usage.window:10080:18:1793000000:1",
                    Some("Weekly · all models")
                ),
            ]
        );
        let context = item(&document, "session.context:439000:475000");
        assert!(matches!(
            &context.control,
            BotChatSettingsControl::Info { text, .. } if text == "92% full"
        ));
        assert_eq!(
            context.description.as_deref(),
            Some("439k of 475k tokens used")
        );
        assert_eq!(
            document.revision,
            super::document(&facts(&catalog, &settings)).revision,
            "usage is not part of the revision"
        );
    }

    fn item<'a>(document: &'a BotChatSettingsDocument, id: &str) -> &'a BotChatSettingsItem {
        document
            .sections
            .iter()
            .flat_map(|section| &section.items)
            .find(|item| item.id == id)
            .expect(id)
    }

    #[test]
    fn the_document_offers_the_harness_catalog_with_a_default() {
        let catalog = catalog();
        let settings = SettingsChange::default();
        let document = document(&facts(&catalog, &settings));
        let BotChatSettingsControl::Select { value, options } =
            &item(&document, ITEM_MODEL).control
        else {
            panic!("model select");
        };
        assert_eq!(value, DEFAULT_VALUE);
        // The default's row names its model, which isn't listed again.
        let shown: Vec<(&str, &str, Option<&str>)> = options
            .iter()
            .map(|option| {
                (
                    option.value.as_str(),
                    option.label.as_str(),
                    option.description.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            shown,
            [
                (DEFAULT_VALUE, "Sol", Some("Default")),
                ("luna", "Luna", None)
            ]
        );
        // Reasoning follows the default model's efforts, its default named.
        let BotChatSettingsControl::Select { options, .. } =
            &item(&document, ITEM_REASONING).control
        else {
            panic!("reasoning select");
        };
        assert_eq!(options.len(), 3);
        assert_eq!(options[0].label, "LOW");
        assert_eq!(options[0].description.as_deref(), Some("Default"));
        assert!(matches!(
            item(&document, ITEM_FOLDER).control,
            BotChatSettingsControl::Info { .. }
        ));
    }

    #[test]
    fn a_pinned_default_model_keeps_its_own_row() {
        let catalog = catalog();
        let settings = SettingsChange {
            model: Some("sol".to_owned()),
            ..SettingsChange::default()
        };
        let document = document(&facts(&catalog, &settings));
        let BotChatSettingsControl::Select { value, options } =
            &item(&document, ITEM_MODEL).control
        else {
            panic!("model select");
        };
        assert_eq!(value, "sol");
        let values: Vec<&str> = options.iter().map(|option| option.value.as_str()).collect();
        assert_eq!(values, [DEFAULT_VALUE, "sol", "luna"]);
    }

    /// Pi and ACP agents list what a session runs as their default.
    #[test]
    fn a_threads_own_pick_is_not_named_the_default() {
        let shown = |picked: SettingsChange, running: &str| {
            let mut catalog = catalog();
            for model in &mut catalog.models {
                model.is_default = model.value == running;
            }
            let document = document(&DocumentFacts {
                lists_running: true,
                ..facts(&catalog, &picked)
            });
            let labels = |id| match &item(&document, id).control {
                BotChatSettingsControl::Select { options, .. } => options
                    .iter()
                    .map(|option| option.label.clone())
                    .collect::<Vec<_>>(),
                _ => panic!("{id} select"),
            };
            (labels(ITEM_MODEL), labels(ITEM_REASONING)[0].clone())
        };
        let picked = |model: Option<&str>, effort: Option<&str>| SettingsChange {
            model: model.map(str::to_owned),
            effort: effort.map(str::to_owned),
            ..SettingsChange::default()
        };
        let list = |labels: &[&str]| labels.iter().map(|label| (*label).to_owned()).collect();
        // Without a pick, the session runs the default.
        assert_eq!(
            shown(picked(None, None), "sol"),
            (list(&["Sol", "Luna"]), "LOW".to_owned())
        );
        assert_eq!(
            shown(picked(Some("sol"), None), "sol"),
            (list(&["Default", "Sol", "Luna"]), "Default".to_owned())
        );
        // A listing from before the pick loses no model.
        assert_eq!(shown(picked(Some("sol"), None), "luna").0.len(), 3);
        assert_eq!(
            shown(picked(None, Some("high")), "sol"),
            (list(&["Sol", "Luna"]), "Default".to_owned())
        );
    }

    #[test]
    fn another_default_is_another_document() {
        let settings = SettingsChange::default();
        let before = catalog();
        let mut after = catalog();
        after.models[0].is_default = false;
        after.models[1].is_default = true;
        assert_ne!(
            document(&facts(&before, &settings)).revision,
            document(&facts(&after, &settings)).revision
        );
        let mut effort = catalog();
        effort.models[0].default_reasoning = Some("high".to_owned());
        assert_ne!(
            document(&facts(&before, &settings)).revision,
            document(&facts(&effort, &settings)).revision
        );
    }

    #[test]
    fn going_back_to_the_default_names_it_for_an_open_session() {
        let choice = |model: Option<&str>, effort: Option<&str>| SettingsChange {
            model: model.map(str::to_owned),
            effort: effort.map(str::to_owned),
            ..SettingsChange::default()
        };
        let catalog = catalog();
        let reset = |before, after| {
            let reset = reset(&before, &after, &catalog);
            (reset.model, reset.effort)
        };
        let some = |value: &str| Some(value.to_owned());
        // Sol is the default, at low.
        assert_eq!(
            reset(choice(Some("luna"), None), choice(None, None)),
            (some("sol"), None)
        );
        assert_eq!(
            reset(choice(None, Some("high")), choice(None, None)),
            (None, some("low"))
        );
        assert_eq!(
            reset(choice(Some("luna"), Some("high")), choice(None, None)),
            (some("sol"), some("low"))
        );
        // Nothing went back to the default.
        assert_eq!(
            reset(choice(None, None), choice(Some("luna"), None)),
            (None, None)
        );
        assert_eq!(reset(choice(None, None), choice(None, None)), (None, None));
        // Luna's own effort is not known, so its session keeps the old one.
        assert_eq!(
            reset(
                choice(Some("luna"), Some("high")),
                choice(Some("luna"), None)
            ),
            (None, None)
        );
    }

    #[test]
    fn a_saved_pick_of_claudes_old_default_entry_is_no_choice() {
        let picked = SettingsChange {
            model: Some("default".to_owned()),
            effort: Some("high".to_owned()),
            permission_mode: Some("default".to_owned()),
            ..SettingsChange::default()
        };
        let read = saved(picked);
        assert_eq!(read.model, None);
        assert_eq!(read.effort.as_deref(), Some("high"));
        assert_eq!(read.permission_mode.as_deref(), Some("default"));
    }

    /// Inline refuses the whole document when a select's value is not among
    /// its options: an effort picked under one model, then another model
    /// chosen, or a model the harness stopped listing.
    #[test]
    fn a_choice_the_list_does_not_offer_stays_a_valid_select() {
        let catalog = catalog();
        let settings = SettingsChange {
            model: Some("gone".to_owned()),
            effort: Some("xhigh".to_owned()),
            ..SettingsChange::default()
        };
        let document = document(&facts(&catalog, &settings));
        for id in [ITEM_MODEL, ITEM_REASONING] {
            let BotChatSettingsControl::Select { value, options } = &item(&document, id).control
            else {
                panic!("{id} select");
            };
            let chosen = options
                .iter()
                .find(|option| &option.value == value)
                .unwrap_or_else(|| panic!("{id}: {value} among its options"));
            assert!(chosen.disabled, "{id}: shown, not offered");
        }
    }

    #[test]
    fn permissions_offer_auto_and_full_access_and_show_the_agents_default() {
        let mut catalog = catalog();
        catalog.permission_modes = [
            "default",
            "acceptEdits",
            "auto",
            "bypassPermissions",
            "plan",
        ]
        .into_iter()
        .map(option)
        .collect();
        let permissions = |document: &BotChatSettingsDocument| {
            let item = document
                .sections
                .iter()
                .flat_map(|section| &section.items)
                .find(|item| item.id == ITEM_PERMISSIONS)
                .expect("permissions");
            let BotChatSettingsControl::Select { value, options } = &item.control else {
                panic!("select");
            };
            (
                value.clone(),
                options
                    .iter()
                    .map(|option| option.value.clone())
                    .collect::<Vec<_>>(),
            )
        };
        let unpicked = SettingsChange::default();
        let mut shown = facts(&catalog, &unpicked);
        shown.permission_default = Some("auto");
        let auto = document(&shown);
        assert_eq!(
            permissions(&auto),
            (
                "auto".to_owned(),
                vec!["auto".to_owned(), "bypassPermissions".to_owned()]
            )
        );
        // A new default is a new revision, so a stale pick is refused.
        shown.permission_default = Some("bypassPermissions");
        let full = document(&shown);
        assert_eq!(permissions(&full).0, "bypassPermissions");
        assert_ne!(auto.revision, full.revision);
        // The thread's own pick wins over the agent's default.
        let picked = SettingsChange {
            permission_mode: Some("auto".to_owned()),
            ..SettingsChange::default()
        };
        let mut own = facts(&catalog, &picked);
        own.permission_default = Some("bypassPermissions");
        assert_eq!(permissions(&document(&own)).0, "auto");
        // Only a mode becomes the default, never a return to the harness's.
        assert_eq!(permission_pick(&picked), Some("auto"));
        let cleared = SettingsChange {
            permission_mode: Some(String::new()),
            ..SettingsChange::default()
        };
        assert_eq!(permission_pick(&cleared), None);
    }

    #[test]
    fn a_select_drops_blank_and_repeated_options() {
        let item = select(
            "x",
            "X",
            None,
            None,
            [
                ("a".to_owned(), "A".to_owned(), None),
                ("a".to_owned(), "Again".to_owned(), None),
                (" ".to_owned(), "Blank".to_owned(), None),
                ("b".to_owned(), " ".to_owned(), None),
            ]
            .into_iter(),
        );
        let BotChatSettingsControl::Select { options, .. } = &item.control else {
            panic!("select");
        };
        let shown: Vec<(&str, &str)> = options
            .iter()
            .map(|option| (option.value.as_str(), option.label.as_str()))
            .collect();
        assert_eq!(shown, [(DEFAULT_VALUE, "Default"), ("a", "A"), ("b", "b")]);
    }

    #[test]
    fn the_folder_is_a_choice_until_a_session_works_there() {
        let catalog = catalog();
        let settings = SettingsChange::default();
        let folders = folders();
        let open = DocumentFacts {
            folder_label: "inline",
            folders: &folders,
            folder_id: Some("workspace-inline"),
            ..facts(&catalog, &settings)
        };
        let offered = document(&open);
        assert!(
            offered
                .sections
                .iter()
                .flat_map(|section| &section.items)
                .all(|item| item.id != ITEM_FOLDER),
            "the choice replaces the read-only folder"
        );
        let choice = item(&offered, ITEM_FOLDER_CHOICE);
        assert_eq!(choice.label.as_deref(), Some("Folder"));
        assert!(!choice.disabled);
        let BotChatSettingsControl::Select { value, options } = &choice.control else {
            panic!("folder select");
        };
        assert_eq!(value, "workspace-inline");
        let values: Vec<&str> = options.iter().map(|option| option.value.as_str()).collect();
        assert_eq!(values, ["workspace-inline", "workspace-secret-sauce"]);
        assert!(options.iter().all(|option| !option.disabled));

        let fixed = document(&DocumentFacts {
            folder_fixed: true,
            ..open
        });
        let choice = item(&fixed, ITEM_FOLDER_CHOICE);
        assert!(choice.disabled);
        assert_eq!(
            choice.disabled_reason.as_deref(),
            Some(
                "This thread's session works in inline. Start a new thread to work in another folder."
            )
        );
        let BotChatSettingsControl::Select { value, options } = &choice.control else {
            panic!("folder select");
        };
        assert_eq!(value, "workspace-inline", "the folder still shows");
        assert!(options.iter().all(|option| option.disabled));
        assert_ne!(offered.revision, fixed.revision);
    }

    #[test]
    fn a_folder_outside_the_list_shows_as_itself() {
        let catalog = catalog();
        let settings = SettingsChange::default();
        let folders = folders();
        let document = document(&DocumentFacts {
            folder_label: "scratch",
            folders: &folders,
            ..facts(&catalog, &settings)
        });
        let BotChatSettingsControl::Select { value, options } =
            &item(&document, ITEM_FOLDER_CHOICE).control
        else {
            panic!("folder select");
        };
        assert_eq!(value, CURRENT_FOLDER_VALUE);
        assert_eq!(options[0].label, "scratch");
        assert!(options[0].disabled);
        assert_eq!(options.len(), 3);
    }

    #[test]
    fn a_folder_invocation_names_its_choice() {
        let catalog = catalog();
        let value = |text: &str| BotSettingsValue::String(text.to_owned());
        assert_eq!(
            invocation(
                ITEM_FOLDER_CHOICE,
                Some(&value("workspace-inline")),
                &catalog
            ),
            Ok(Invocation::Folder("workspace-inline".to_owned()))
        );
        assert!(
            invocation(
                ITEM_FOLDER_CHOICE,
                Some(&value(CURRENT_FOLDER_VALUE)),
                &catalog
            )
            .is_err()
        );
        assert!(invocation(ITEM_FOLDER_CHOICE, None, &catalog).is_err());
    }

    #[test]
    fn a_folder_reaches_the_session_only_when_it_opens() {
        let mut settings = SettingsChange::default();
        merge(
            &mut settings,
            &SettingsChange {
                folder: Some("/work/inline".into()),
                ..SettingsChange::default()
            },
        );
        assert_eq!(settings.folder.as_deref(), Some(Path::new("/work/inline")));
        assert!(effective(&settings).is_empty());
    }

    #[test]
    fn a_model_without_efforts_hides_reasoning_and_the_revision_follows_choices() {
        let catalog = catalog();
        let default = SettingsChange::default();
        let luna = SettingsChange {
            model: Some("luna".to_owned()),
            ..SettingsChange::default()
        };
        let first = document(&facts(&catalog, &default));
        let second = document(&facts(&catalog, &luna));
        assert!(
            second
                .sections
                .iter()
                .flat_map(|section| &section.items)
                .all(|item| item.id != ITEM_REASONING)
        );
        assert_ne!(first.revision, second.revision);
    }

    #[test]
    fn forbidden_permission_modes_are_never_pinned_or_picked() {
        let mut catalog = catalog();
        catalog.permission_modes = vec![
            option("default"),
            DriverSettingOption {
                disabled: true,
                ..option("bypassPermissions")
            },
        ];
        assert!(permission_allowed(&catalog, "default"));
        assert!(!permission_allowed(&catalog, "bypassPermissions"));
        assert!(!permission_allowed(&catalog, "unlisted"));
        assert!(permission_forbidden(&catalog, "bypassPermissions"));
        assert!(!permission_forbidden(&catalog, "unlisted"));
        // A listing without permission modes can't say.
        catalog.permission_modes.clear();
        assert!(permission_allowed(&catalog, "bypassPermissions"));

        let mut catalog = self::catalog();
        catalog.permission_modes[1].disabled = true;
        let value = BotSettingsValue::String("bypassPermissions".to_owned());
        assert_eq!(
            invocation(ITEM_PERMISSIONS, Some(&value), &catalog),
            Err("This machine doesn't allow that permission mode.")
        );
    }

    #[test]
    fn invocations_stay_inside_the_catalog_and_default_clears() {
        let catalog = catalog();
        let value = |text: &str| BotSettingsValue::String(text.to_owned());
        assert_eq!(
            invocation(ITEM_MODEL, Some(&value("luna")), &catalog),
            Ok(Invocation::Change(SettingsChange {
                model: Some("luna".to_owned()),
                ..SettingsChange::default()
            }))
        );
        assert!(invocation(ITEM_MODEL, Some(&value("gpt-9")), &catalog).is_err());
        assert!(invocation(ITEM_REASONING, Some(&value("ultra")), &catalog).is_err());
        assert!(invocation("agent.secret", Some(&value("x")), &catalog).is_err());
        assert_eq!(
            invocation(ITEM_COMPACT, None, &catalog),
            Ok(Invocation::Compact)
        );
        let Ok(Invocation::Change(clear)) =
            invocation(ITEM_PERMISSIONS, Some(&value(DEFAULT_VALUE)), &catalog)
        else {
            panic!("clear");
        };
        let mut settings = SettingsChange {
            permission_mode: Some("default".to_owned()),
            ..SettingsChange::default()
        };
        merge(&mut settings, &clear);
        assert_eq!(settings.permission_mode, None);
        assert_eq!(effective(&clear).permission_mode, None);
    }

    #[test]
    fn the_catalog_capability_lists_folders_models_and_their_efforts() {
        let folders = AgentProjectCatalog {
            options: Vec::new(),
            can_select_folder: None,
            default_project_id: Some("workspace-inline".to_owned()),
        };
        let capabilities = capabilities(&catalog(), Some(folders.clone()));
        let configuration = capabilities
            .iter()
            .find_map(|capability| capability.agent_configuration.clone())
            .unwrap();
        assert_eq!(configuration.projects, Some(folders));
        let models = configuration.models.unwrap();
        assert_eq!(models.default_model_id.as_deref(), Some("sol"));
        assert_eq!(models.options[0].reasoning_effort_ids, ["low", "high"]);
        assert_eq!(configuration.reasoning.unwrap().options.len(), 2);
    }

    #[test]
    fn a_bound_choice_the_machine_lacks_falls_back_to_the_default() {
        let change = bound(Some("luna".to_owned()), Some("high".to_owned()), &catalog());
        assert_eq!(change.model.as_deref(), Some("luna"));
        assert_eq!(change.effort.as_deref(), Some("high"));
        let change = bound(Some("gone".to_owned()), Some("max".to_owned()), &catalog());
        assert_eq!(change.model.as_deref(), Some(""));
        assert_eq!(change.effort.as_deref(), Some(""));
        assert_eq!(bound(None, None, &catalog()).model.as_deref(), Some(""));
    }

    fn ran_on(model: &str, effort: &str, not_offered: SettingsChange) -> EffectiveSettings {
        EffectiveSettings {
            model: Some(DriverSettingOption {
                value: model.into(),
                label: model.into(),
                description: None,
                disabled: false,
            }),
            effort: Some(effort.into()),
            not_offered,
            ..EffectiveSettings::default()
        }
    }

    #[test]
    fn a_saved_value_the_agent_no_longer_offers_is_told_once() {
        let change = |model: Option<&str>, effort: Option<&str>| SettingsChange {
            model: model.map(str::to_owned),
            effort: effort.map(str::to_owned),
            ..SettingsChange::default()
        };
        let saved = change(Some("terra"), Some("max"));
        let none = EffectiveSettings::default();
        let both = ran_on("sol", "high", saved.clone());
        assert_eq!(
            not_offered(&saved, &none, &both),
            [
                "The saved model terra isn't offered now, so sol is used. Change it with /model.",
                "The saved reasoning level max isn't offered now, so high is used. Change it with /reasoning.",
            ]
        );
        assert!(not_offered(&saved, &both, &both).is_empty());
        // Fixing one says nothing more about the other.
        let fixed = change(Some("terra"), Some("low"));
        let model_only = ran_on("sol", "low", change(Some("terra"), None));
        assert!(not_offered(&fixed, &both, &model_only).is_empty());
        // Cleared or changed since the session took it: nothing to tell.
        assert!(not_offered(&change(None, None), &none, &both).is_empty());
        assert!(not_offered(&change(Some("sol"), None), &none, &both).is_empty());
        // An agent that reports no model of its own.
        let unknown = EffectiveSettings {
            not_offered: change(Some("terra"), None),
            ..EffectiveSettings::default()
        };
        assert_eq!(
            not_offered(&saved, &none, &unknown),
            [
                "The saved model terra isn't offered now, so the agent uses its own. Change it with /model."
            ]
        );
    }

    #[test]
    fn status_names_what_the_last_turn_ran_on() {
        let some = |value: &str| Some(value.to_owned());
        assert_eq!(
            in_use(&some("terra"), &some("terra"), Some("sol")),
            "sol (terra was not offered)"
        );
        assert_eq!(
            in_use(&some("terra"), &some("terra"), None),
            "terra (not offered, so the agent uses its own)"
        );
        // Changed since that turn: the next message takes it.
        assert_eq!(in_use(&some("luna"), &some("terra"), Some("sol")), "luna");
        assert_eq!(in_use(&some("terra"), &None, Some("terra")), "terra");
        assert_eq!(in_use(&None, &some("terra"), Some("sol")), "default");
    }
}

//! Inline tool `request_secret`: a key goes from a private field into a file
//! on this computer, not into the chat. The agent hears where the file is.

use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use inline_agent_bridge::HostToolResult;
use inline_client::{FormFieldValue, FormValue};
use inline_protocol::proto::{self, block::Kind};
use serde_json::Value;

use super::doc::{Doc, DocBuilder};
use super::render::ActionStyle;
use super::work::{ActionData, named_buttons};

const FORM: &str = "secret";
const MAX_FIELDS: usize = 5;
/// Only where no form shows, such as an old app: a reply would be in the chat.
const ELSEWHERE: &str = "Open this in Inline on iPhone, Mac or the web. Don't reply with the key.";
/// How long a saved value stays.
const KEEP: Duration = Duration::from_secs(24 * 60 * 60);

/// What the agent hears at once: nobody finds a key in the time a tool call
/// may take.
pub(crate) const ASKED: &str = "Asked. The answer comes as a message. Do not ask for it in the chat, and do not wait: go on with other work or end your turn.";

pub(crate) fn is_form(form_id: &str) -> bool {
    form_id == FORM || form_id.starts_with("secret:")
}

/// The card for the tool's arguments. `shared`: people other than the owner
/// can write in its thread.
pub(crate) fn card(arguments: &Value, agent: &str, shared: bool) -> Result<Doc, HostToolResult> {
    let text = |value: &Value, name: &str, limit: usize| {
        let text = value.get(name).and_then(Value::as_str).unwrap_or_default();
        let text = text.trim();
        (!text.is_empty()).then(|| text.chars().take(limit).collect::<String>())
    };
    let refuse = |why: &str| Err(HostToolResult::failure(why));
    let Some(label) = text(arguments, "label", 100) else {
        return refuse("label is required.");
    };
    let fields = arguments.get("fields").and_then(Value::as_array);
    let fields = fields.map(Vec::as_slice).unwrap_or_default();
    if fields.is_empty() || fields.len() > MAX_FIELDS {
        return refuse("Ask for one to five fields.");
    }
    let mut names: Vec<&str> = Vec::new();
    for field in fields {
        let name = field.get("name").and_then(Value::as_str).unwrap_or("");
        if !is_name(name) || names.contains(&name) {
            return refuse("Each field needs its own name, written like VERCEL_TOKEN.");
        }
        names.push(name);
    }
    let link = match text(arguments, "url", 2_000) {
        None => None,
        Some(url) => match url::Url::parse(&url) {
            Ok(parsed) if parsed.scheme() == "https" && parsed.username().is_empty() => parsed
                .host_str()
                .map(|host| format!("[Open {host}]({parsed})")),
            _ => return refuse("url must be an https address."),
        },
    };
    let mut builder = DocBuilder::new();
    builder.heading(&label, 3);
    builder.push_raw(ELSEWHERE);
    builder.newline();
    if let Some(reason) = text(arguments, "reason", 500) {
        builder.paragraph(&reason);
    }
    if let Some(link) = link {
        builder.markdown_paragraph(&link);
    }
    let fields = fields
        .iter()
        .zip(&names)
        .map(|(field, name)| proto::BlockFormField {
            // The name itself, so the answer says what it is, also after the
            // bridge started again.
            field_id: (*name).to_owned(),
            label: Some(builder.span(&text(field, "label", 100).unwrap_or((*name).to_owned()))),
            required: field.get("optional").and_then(Value::as_bool) != Some(true),
            kind: Some(proto::block_form_field::Kind::Text(proto::BlockFormText {
                kind: proto::block_form_text::Kind::Secret as i32,
                ..Default::default()
            })),
            ..Default::default()
        })
        .collect();
    builder.push_block(Kind::Form(proto::BlockForm {
        form_id: FORM.to_owned(),
        fields,
        submit_label: Some("Save".to_owned()),
        required_grant: proto::AgentGrantRequirement::Owner as i32,
        ..Default::default()
    }));
    let who = match shared {
        true => format!(" So anyone who can use {agent} here could get it to use the key."),
        false => String::new(),
    };
    builder.footer(&format!(
        "Stays out of the chat. {agent} can read it on this computer for 24 hours.{who}"
    ));
    Ok(builder.finish())
}

pub(crate) fn buttons() -> Option<proto::MessageActions> {
    named_buttons(&[(
        "decline",
        "Decline",
        ActionStyle::Default,
        ActionData::DeclineSecret,
        proto::AgentGrantRequirement::Owner,
    )])
}

/// Written like a variable of a shell: it goes into the agent's command.
fn is_name(name: &str) -> bool {
    name.len() <= 64
        && name.starts_with(|first: char| first.is_ascii_alphabetic() || first == '_')
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_')
}

/// The names a card still asks for, and whether each has to be there: none
/// once it was answered.
pub(crate) fn asked(doc: &Doc) -> Vec<(String, bool)> {
    let form = doc.blocks.iter().find_map(|block| match &block.kind {
        Some(Kind::Form(form)) if is_form(&form.form_id) && !form.closed => Some(form),
        _ => None,
    });
    let fields = form.map(|form| form.fields.as_slice()).unwrap_or_default();
    fields
        .iter()
        .map(|field| (field.field_id.clone(), field.required))
        .collect()
}

/// The answered card: its title and what came of it.
pub(crate) fn answered(doc: &Doc, outcome: &str) -> Doc {
    let title = doc.text.lines().next().unwrap_or_default();
    let mut builder = DocBuilder::new();
    if !title.is_empty() {
        builder.heading(title, 3);
    }
    builder.footer(outcome);
    builder.finish()
}

/// The same card with a fresh form, since an app does not send one twice, and
/// why it asks again.
pub(crate) fn asked_again(mut doc: Doc, why: &str) -> Doc {
    if !doc.text.contains(why) {
        doc.append_footer(why);
    }
    for block in &mut doc.blocks {
        if let Some(Kind::Form(form)) = &mut block.kind {
            let tries = form.form_id.strip_prefix("secret:");
            let tries = tries.and_then(|tries| tries.parse::<u32>().ok());
            form.form_id = format!("{FORM}:{}", tries.unwrap_or_default() + 1);
        }
    }
    doc
}

/// Writes each value into a file of its own that only this user can read.
/// `None` when a value that has to be there didn't arrive; nothing stays
/// behind then. Empty when none has to be there and none was typed.
pub(crate) fn save(
    folder: &Path,
    names: &[(String, bool)],
    values: &[FormValue],
) -> std::io::Result<Option<Vec<(String, PathBuf)>>> {
    let mut saved: Vec<(String, PathBuf)> = Vec::new();
    for (name, required) in names {
        let value = values.iter().find(|value| value.field_id == *name);
        let value = match value.and_then(|value| value.value.as_ref()) {
            // A paste can bring a line break along; a space can be meant.
            Some(FormFieldValue::Text(text)) => text.trim_matches(['\r', '\n']),
            _ => "",
        };
        let written = match value.trim().is_empty() {
            true if !required => continue,
            true => Ok(None),
            false => write_private(folder, value).map(Some),
        };
        match written {
            Ok(Some(path)) => saved.push((name.clone(), path)),
            failed => {
                forget(&saved);
                return failed.map(|_| None);
            }
        }
    }
    Ok(Some(saved))
}

fn write_private(folder: &Path, value: &str) -> std::io::Result<PathBuf> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(target_os = "macos")]
    let new = !folder.exists();
    let path = folder.join(uuid::Uuid::new_v4().simple().to_string());
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt as _, OpenOptionsExt as _, PermissionsExt as _};
        builder.mode(0o700);
        builder.create(folder)?;
        std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))?;
        options.mode(0o600);
    }
    #[cfg(not(unix))]
    builder.create(folder)?;
    #[cfg(target_os = "macos")]
    if new {
        leave_out_of_backups(folder.to_owned());
    }
    inline_agent_bridge::keep_private(value);
    let written = options
        .open(&path)
        .and_then(|mut file| file.write_all(value.as_bytes()));
    if let Err(error) = written {
        let _ = std::fs::remove_file(&path);
        return Err(error);
    }
    Ok(path)
}

/// A backup would keep what goes after a day. Beside everything else: `tmutil` can take ten seconds,
/// and the agents don't stand still for it.
#[cfg(target_os = "macos")]
fn leave_out_of_backups(folder: PathBuf) {
    std::thread::spawn(move || {
        let left_out = std::process::Command::new("/usr/bin/tmutil")
            .arg("addexclusion")
            .arg(&folder)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        if !left_out.is_ok_and(|status| status.success()) {
            log::warn!(target: "inline::bridge::v2", "Time Machine may keep saved secrets");
        }
    });
}

pub(crate) fn forget(saved: &[(String, PathBuf)]) {
    for (_, path) in saved {
        let _ = std::fs::remove_file(path);
    }
}

/// The values that are here are kept out of the chat after a new start too.
pub(crate) fn keep_private(folder: &Path) {
    for file in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        if let Ok(value) = std::fs::read_to_string(file.path()) {
            inline_agent_bridge::keep_private(&value);
        }
    }
}

/// Deletes the values that were here for a day.
pub(crate) fn sweep(folder: &Path, now: SystemTime) {
    let Ok(files) = std::fs::read_dir(folder) else {
        return;
    };
    for file in files.flatten() {
        let written = file.metadata().and_then(|data| data.modified());
        let age = written.map(|written| now.duration_since(written).unwrap_or_default());
        if age.is_ok_and(|age| age >= KEEP) {
            let _ = std::fs::remove_file(file.path());
        }
    }
}

/// What the agent hears: where each value is, never the value.
pub(crate) fn told(names: &[(String, bool)], saved: &[(String, PathBuf)]) -> String {
    if saved.is_empty() {
        return "I left it empty. Go on without it.".to_owned();
    }
    let mut text = "Saved. Each value is in a file on this computer for 24 hours:\n".to_owned();
    for (name, path) in saved {
        text.push_str(&format!("- {name}: {}\n", path.display()));
    }
    for (name, _) in names {
        if !saved.iter().any(|(known, _)| known == name) {
            text.push_str(&format!("- {name}: left empty\n"));
        }
    }
    let example = saved
        .first()
        .map(|(name, path)| format!("{name}=\"$(cat '{}')\" your-command", path.display()));
    text.push_str(&format!(
        "Read it inside the command that needs it, such as: {}\nA file ends without a line break. Never print it, and do not write it anywhere else.",
        example.unwrap_or_default()
    ));
    text
}

/// A press while the bridge was away: Inline kept no copy of the value.
pub(crate) const NOT_RECEIVED: &str = "That didn't reach the computer. Enter it again.";
pub(crate) const NOT_SAVED: &str = "It couldn't be saved on the computer. Enter it again.";
pub(crate) const DECLINED: &str = "I declined to give you that. Do not ask for it in the chat or in another way. Say what you can't do without it, and go on with the rest.";

//! Pi's saved sessions: JSONL trees under `<agent dir>/sessions/--<cwd>--/`.
//!
//! The session browser and history read the files directly; Pi has no RPC
//! for listing sessions it is not running.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use inline_agent_bridge::harness::{HistoryEntry, HistoryRole, HistorySteps, HistoryTurn};
use serde_json::Value;

use crate::mapper::user_text;

/// Lines read from one file for a listing.
const MAX_SUMMARY_LINES: usize = 20_000;
/// Preview length.
const MAX_PREVIEW_CHARS: usize = 200;

/// Pi's agent directory: `--agent-dir`, `PI_CODING_AGENT_DIR`, or `~/.pi/agent`.
pub(crate) fn agent_dir(configured: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = configured {
        return Some(dir.to_path_buf());
    }
    if let Some(dir) = std::env::var_os("PI_CODING_AGENT_DIR").filter(|dir| !dir.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".pi").join("agent"))
}

/// Where Pi saves sessions: `PI_CODING_AGENT_SESSION_DIR`, the `sessionDir`
/// setting, or `<agent dir>/sessions`.
pub(crate) fn sessions_root(configured_agent_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("PI_CODING_AGENT_SESSION_DIR").filter(|dir| !dir.is_empty())
    {
        return Some(PathBuf::from(dir));
    }
    let agent = agent_dir(configured_agent_dir)?;
    let setting = std::fs::read_to_string(agent.join("settings.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|settings| {
            settings
                .get("sessionDir")
                .and_then(Value::as_str)
                .map(PathBuf::from)
        });
    Some(setting.unwrap_or_else(|| agent.join("sessions")))
}

/// One saved session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SavedSession {
    pub path: PathBuf,
    pub id: String,
    pub cwd: Option<PathBuf>,
    pub name: Option<String>,
    pub preview: Option<String>,
    pub modified: Option<i64>,
}

/// Every session file under `root`, most recently changed first.
pub(crate) fn list(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    collect(root, 0, &mut files);
    files.sort_by_key(|(_, modified)| std::cmp::Reverse(*modified));
    files.into_iter().map(|(path, _)| path).collect()
}

fn collect(dir: &Path, depth: usize, out: &mut Vec<(PathBuf, i64)>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.is_dir() && depth < 2 {
            collect(&path, depth + 1, out);
        } else if metadata.is_file() && path.extension().is_some_and(|ext| ext == "jsonl") {
            out.push((path, modified(&metadata).unwrap_or(0)));
        }
    }
}

fn modified(metadata: &std::fs::Metadata) -> Option<i64> {
    let since = metadata.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    i64::try_from(since.as_secs()).ok()
}

/// The id a session file's name carries: `<timestamp>_<id>.jsonl`.
fn id_from_name(path: &Path) -> Option<&str> {
    let stem = path.file_stem()?.to_str()?;
    stem.split_once('_').map(|(_, id)| id)
}

/// The file of session `id`, if saved under `root`.
pub(crate) fn find(root: &Path, id: &str) -> Option<PathBuf> {
    let files = list(root);
    if let Some(path) = files.iter().find(|path| id_from_name(path) == Some(id)) {
        return Some(path.clone());
    }
    files
        .into_iter()
        .find(|path| summarize(path).is_some_and(|session| session.id == id))
}

/// Header, name and first message of one file.
pub(crate) fn summarize(path: &Path) -> Option<SavedSession> {
    let file = File::open(path).ok()?;
    let modified = file.metadata().ok().as_ref().and_then(modified);
    let mut lines = BufReader::new(file).lines();
    let header: Value = serde_json::from_str(&lines.next()?.ok()?).ok()?;
    if header.get("type").and_then(Value::as_str) != Some("session") {
        return None;
    }
    let mut session = SavedSession {
        path: path.to_path_buf(),
        id: header.get("id").and_then(Value::as_str)?.to_string(),
        cwd: header.get("cwd").and_then(Value::as_str).map(PathBuf::from),
        name: None,
        preview: None,
        modified,
    };
    for line in lines.take(MAX_SUMMARY_LINES).map_while(Result::ok) {
        // Cheap filter before parsing: only names and user messages matter.
        let interesting = line.contains("\"session_info\"")
            || (session.preview.is_none() && line.contains("\"role\":\"user\""));
        if !interesting {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        match entry.get("type").and_then(Value::as_str) {
            Some("session_info") => {
                session.name = entry
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|name| !name.is_empty())
                    .map(str::to_string);
            }
            Some("message") if session.preview.is_none() => {
                let message = entry.get("message").unwrap_or(&Value::Null);
                if message.get("role").and_then(Value::as_str) == Some("user") {
                    let text =
                        author_text(&user_text(message.get("content").unwrap_or(&Value::Null)));
                    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
                    if !text.is_empty() {
                        session.preview = Some(crate::rpc::truncate(&text, MAX_PREVIEW_CHARS));
                    }
                }
            }
            _ => {}
        }
    }
    Some(session)
}

/// The author's words of a message the bridge sent: everything after
/// Inline's note (`<inline-message …/>`, instructions, `<inline-context>`).
pub(crate) fn author_text(text: &str) -> String {
    if !from_inline(text) {
        return text.to_string();
    }
    if let Some((_, rest)) = text.rsplit_once("</inline-context>\n\n") {
        return rest.to_string();
    }
    match text.split_once("/>\n\n") {
        Some((_, rest)) => rest.to_string(),
        None => text.to_string(),
    }
}

fn from_inline(text: &str) -> bool {
    text.trim_start().starts_with("<inline-message")
}

/// The visible conversation of one file along its current branch.
pub(crate) fn history(path: &Path) -> std::io::Result<Vec<HistoryTurn>> {
    let file = File::open(path)?;
    let mut entries: Vec<Value> = Vec::new();
    for line in BufReader::new(file).lines().skip(1) {
        let line = line?;
        if let Ok(entry) = serde_json::from_str::<Value>(&line) {
            entries.push(entry);
        }
    }
    // The current branch: from the last entry back through `parentId`.
    let by_id: HashMap<&str, &Value> = entries
        .iter()
        .filter_map(|entry| Some((entry.get("id")?.as_str()?, entry)))
        .collect();
    let mut branch = Vec::new();
    let mut cursor = entries.last();
    while let Some(entry) = cursor {
        branch.push(entry);
        cursor = entry
            .get("parentId")
            .and_then(Value::as_str)
            .and_then(|parent| by_id.get(parent).copied());
        if branch.len() > entries.len() {
            break;
        }
    }
    branch.reverse();

    let mut turns: Vec<HistoryTurn> = Vec::new();
    for entry in branch {
        if entry.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let item_ref = entry
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let message = entry.get("message").unwrap_or(&Value::Null);
        let at = message
            .get("timestamp")
            .and_then(Value::as_i64)
            .map(|millis| millis / 1000);
        match message.get("role").and_then(Value::as_str) {
            Some("user") => {
                let raw = user_text(message.get("content").unwrap_or(&Value::Null));
                if let Some(last) = turns.last_mut() {
                    last.complete = true;
                }
                turns.push(HistoryTurn {
                    id: item_ref.clone(),
                    entries: vec![HistoryEntry {
                        role: HistoryRole::User,
                        item_ref,
                        text: author_text(&raw),
                        at,
                    }],
                    steps: HistorySteps::default(),
                    started_at: at,
                    ended_at: at,
                    from_inline: from_inline(&raw),
                    complete: false,
                });
            }
            Some("assistant") => {
                let Some(turn) = turns.last_mut() else {
                    continue;
                };
                let content = message
                    .get("content")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let text = content
                    .iter()
                    .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|block| block.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n\n");
                for block in &content {
                    if block.get("type").and_then(Value::as_str) == Some("toolCall") {
                        count_step(
                            &mut turn.steps,
                            block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or_default(),
                        );
                    }
                }
                if !text.trim().is_empty() {
                    turn.entries.push(HistoryEntry {
                        role: HistoryRole::Assistant,
                        item_ref,
                        text,
                        at,
                    });
                }
                turn.ended_at = at.or(turn.ended_at);
                if message.get("stopReason").and_then(Value::as_str) != Some("toolUse") {
                    turn.complete = true;
                }
            }
            _ => {}
        }
    }
    Ok(turns)
}

fn count_step(steps: &mut HistorySteps, tool: &str) {
    match tool {
        "bash" => steps.commands += 1,
        "edit" | "write" => steps.edits += 1,
        "read" => steps.reads += 1,
        "grep" | "find" | "ls" => steps.searches += 1,
        _ => steps.tools += 1,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(dir: &Path, name: &str, lines: &[&str]) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, lines.join("\n")).expect("write");
        path
    }

    #[test]
    fn summary_reads_name_and_author_words() {
        let dir = tempfile::tempdir().expect("dir");
        let path = write(
            dir.path(),
            "2026-12-08T19-39-18-097Z_abc.jsonl",
            &[
                r#"{"type":"session","version":3,"id":"abc","timestamp":"2026-12-08T19:39:18.097Z","cwd":"/work"}"#,
                r#"{"type":"message","id":"a1","parentId":null,"timestamp":"x","message":{"role":"system","content":""}}"#,
                r#"{"type":"message","id":"a2","parentId":"a1","timestamp":"x","message":{"role":"user","content":[{"type":"text","text":"<inline-message chat_id=\"3\" role=\"owner\" place=\"dm\"/>\n\nfix the build"}],"timestamp":1}}"#,
                r#"{"type":"session_info","id":"a3","parentId":"a2","timestamp":"x","name":"Build fix"}"#,
            ],
        );
        let session = summarize(&path).expect("summary");
        assert_eq!(session.id, "abc");
        assert_eq!(session.cwd, Some(PathBuf::from("/work")));
        assert_eq!(session.name.as_deref(), Some("Build fix"));
        assert_eq!(session.preview.as_deref(), Some("fix the build"));
        assert_eq!(find(dir.path(), "abc"), Some(path));
    }

    #[test]
    fn history_follows_the_current_branch_and_counts_steps() {
        let dir = tempfile::tempdir().expect("dir");
        let path = write(
            dir.path(),
            "t_s1.jsonl",
            &[
                r#"{"type":"session","version":3,"id":"s1","timestamp":"x","cwd":"/w"}"#,
                r#"{"type":"message","id":"u1","parentId":null,"timestamp":"x","message":{"role":"user","content":"first","timestamp":1000}}"#,
                r#"{"type":"message","id":"a1","parentId":"u1","timestamp":"x","message":{"role":"assistant","content":[{"type":"text","text":"Looking."},{"type":"toolCall","id":"c1","name":"bash","arguments":{}}],"stopReason":"toolUse","timestamp":2000}}"#,
                r#"{"type":"message","id":"r1","parentId":"a1","timestamp":"x","message":{"role":"toolResult","toolCallId":"c1","toolName":"bash","content":[],"isError":false,"timestamp":3000}}"#,
                r#"{"type":"message","id":"a2","parentId":"r1","timestamp":"x","message":{"role":"assistant","content":[{"type":"text","text":"Done."}],"stopReason":"stop","timestamp":4000}}"#,
                r#"{"type":"message","id":"abandoned","parentId":"u1","timestamp":"x","message":{"role":"assistant","content":[{"type":"text","text":"old branch"}],"stopReason":"stop","timestamp":2500}}"#,
                r#"{"type":"message","id":"u2","parentId":"a2","timestamp":"x","message":{"role":"user","content":"second","timestamp":5000}}"#,
            ],
        );
        let turns = history(&path).expect("history");
        assert_eq!(turns.len(), 2);
        let texts: Vec<_> = turns[0]
            .entries
            .iter()
            .map(|entry| entry.text.as_str())
            .collect();
        assert_eq!(texts, ["first", "Looking.", "Done."]);
        assert_eq!(turns[0].steps.commands, 1);
        assert!(turns[0].complete);
        assert!(!turns[1].complete);
        assert_eq!(turns[1].started_at, Some(5));
    }

    #[test]
    fn author_text_strips_the_inline_note() {
        let wire = "<inline-message chat_id=\"1\" role=\"teammate\" place=\"group\"/>\n\nBe brief.\n\n<inline-context untrusted=\"true\">\n[Sam] hi\n</inline-context>\n\nwhat changed?";
        assert_eq!(author_text(wire), "what changed?");
        assert_eq!(author_text("plain"), "plain");
    }
}

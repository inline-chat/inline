//! Opening a native session from this machine in an Inline thread.
//!
//! The owner picks a session (`/sessions`, or a pasted `codex://threads/…`
//! link, `claude --resume <id>` or bare id). The bridge creates a thread,
//! records the native session as its work, and imports the whole visible
//! conversation through Inline's agent-history sync: the person's words as
//! the owner's messages, the agent's prose as the bot's, at their original
//! times, without unread counts or pushes. A pinned one-line notice opens
//! the thread. Tool calls are summarized in a line per turn, never copied.
//!
//! What was asked is saved on this machine before Inline hears of the
//! session, and sync is idempotent per native item, so an import a restart or
//! a lost connection interrupted finishes on the next pass. Turns taken later
//! in the native app (not Inline's own deliveries, which the thread already
//! shows) are caught up before the thread's work resumes and within seconds
//! while it is idle.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use inline_agent_bridge::ProviderSessionId;
use inline_agent_bridge::harness::{
    HeldSurface, HistoryRole, HistorySteps, HistoryTurn, SessionSummary,
};
use inline_client::{InlineClient, InlineId, PinMessageRequest};
use inline_protocol::proto;
use uuid::Uuid;

use super::api;
use super::doc::Doc;
use super::ledger::ImportRecord;
use super::limits;
use super::render::Vocabulary;
use super::work::{ActionData, Agent};

/// The pinned notice's item identity, one per imported thread.
pub(crate) const NOTICE_REF: &str = "inline-import:notice";
/// Inline takes at most this many history operations per call.
const SYNC_BATCH: usize = 100;
/// Text per call, well inside one 16 MB realtime frame.
const SYNC_BATCH_BYTES: usize = 4 * 1024 * 1024;
/// How long Inline gets to record a session as a thread's work.
const CONNECT_PATIENCE: Duration = Duration::from_secs(10);
/// Rows of buttons one Inline message takes.
const MESSAGE_ROWS: u32 = 8;
/// Sessions per picker page: a row each, and one for "More sessions".
pub(crate) const PICKER_PAGE: u32 = MESSAGE_ROWS - 1;
/// As much of a search as a button can carry.
const SEARCH_CHARS: usize = 100;
/// A part of a long message, below Inline's text limit with room to spare.
const PART_UTF16: usize = 60_000;
/// Catch-up also resends turns that ended this close before the last pass,
/// so one still running then is completed.
const CATCH_UP_SLACK_SECONDS: i64 = 15 * 60;

/// One Inline message an import writes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Row {
    pub role: HistoryRole,
    pub item_ref: String,
    pub text: String,
    /// Unix seconds.
    pub at: i64,
    pub complete: bool,
}

/// The rows for `turns`, oldest first: each person's message as its own
/// row, and the agent's prose between them as one row. Its last piece is the
/// message; the pieces before it are the agent's working notes, folded under
/// a summary of the turn's work as the native apps fold them.
/// `skip_inline` leaves out turns Inline delivered.
pub(crate) fn rows(turns: &[HistoryTurn], skip_inline: bool, fallback_at: i64) -> Vec<Row> {
    let mut rows = Vec::new();
    let mut last_at = 0;
    for turn in turns {
        if skip_inline && turn.from_inline {
            continue;
        }
        let mut at_of = |at: Option<i64>| {
            let at = at
                .or(turn.ended_at)
                .or(turn.started_at)
                .unwrap_or(fallback_at)
                .max(last_at);
            last_at = at;
            at
        };
        // The agent's prose since the person last spoke: (ref, text, time).
        let mut prose: Vec<(String, String, i64)> = Vec::new();
        let mut turn_rows = Vec::new();
        for entry in &turn.entries {
            match entry.role {
                HistoryRole::User => {
                    if let Some(row) = reply_row(std::mem::take(&mut prose), None, turn) {
                        turn_rows.push(row);
                    }
                    turn_rows.push(Row {
                        role: HistoryRole::User,
                        item_ref: entry.item_ref.clone(),
                        text: entry.text.clone(),
                        at: at_of(entry.at),
                        complete: turn.complete,
                    });
                }
                HistoryRole::Assistant => {
                    prose.push((entry.item_ref.clone(), entry.text.clone(), at_of(entry.at)));
                }
            }
        }
        // The turn's work belongs with its last reply.
        let steps = steps_line(&turn.steps);
        let end_at = at_of(turn.ended_at);
        if let Some(row) = reply_row(prose, steps.as_deref(), turn) {
            turn_rows.push(row);
        } else if let Some(steps) = steps.filter(|_| turn.complete) {
            // A turn still running may yet say something, which gets a row of
            // its own; this one would stay behind it.
            turn_rows.push(Row {
                role: HistoryRole::Assistant,
                item_ref: format!("inline-import:steps:{}", turn.id),
                text: format!("_{steps}_"),
                at: end_at,
                complete: turn.complete,
            });
        }
        rows.extend(turn_rows);
    }
    rows.into_iter().flat_map(split).collect()
}

/// One reply row: the last piece of prose, with the earlier ones folded
/// above it and the turn's work in the fold's title or a footer.
fn reply_row(
    prose: Vec<(String, String, i64)>,
    steps: Option<&str>,
    turn: &HistoryTurn,
) -> Option<Row> {
    let (first_ref, _, _) = prose.first()?.clone();
    let (_, answer, at) = prose.last()?.clone();
    let notes: Vec<&str> = prose[..prose.len() - 1]
        .iter()
        .map(|(_, text, _)| text.as_str())
        .collect();
    let mut text = String::new();
    if notes.is_empty() {
        text.push_str(&answer);
        if let Some(steps) = steps {
            text.push_str(&format!("\n\n<footer>{steps}</footer>"));
        }
    } else {
        let summary = steps.unwrap_or("Working notes");
        text.push_str(&format!(
            "<details>\n<summary>{summary}</summary>\n\n{}\n</details>\n\n{answer}",
            notes.join("\n\n")
        ));
    }
    Some(Row {
        role: HistoryRole::Assistant,
        item_ref: first_ref,
        text,
        at,
        complete: turn.complete,
    })
}

/// Rows of turns worth sending again on a catch-up: those that ended near or
/// after the last pass, and any still running.
pub(crate) fn recent(turns: Vec<HistoryTurn>, seen_at: Option<i64>) -> Vec<HistoryTurn> {
    let Some(seen_at) = seen_at else {
        return turns;
    };
    let since = seen_at - CATCH_UP_SLACK_SECONDS;
    turns
        .into_iter()
        .filter(|turn| {
            !turn.complete
                || turn
                    .ended_at
                    .or(turn.started_at)
                    .is_none_or(|at| at >= since)
        })
        .collect()
}

/// "Ran 3 commands · edited 2 files", in the order the apps list work.
pub(crate) fn steps_line(steps: &HistorySteps) -> Option<String> {
    if steps.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    let mut add = |count: u32, one: &str, many: &str| {
        if count > 0 {
            parts.push(if count == 1 {
                one.to_owned()
            } else {
                many.replace('#', &count.to_string())
            });
        }
    };
    add(steps.commands, "ran 1 command", "ran # commands");
    add(steps.edits, "edited 1 file", "edited # files");
    add(steps.reads, "read 1 file", "read # files");
    add(steps.searches, "1 search", "# searches");
    add(steps.web, "1 web lookup", "# web lookups");
    add(steps.agents, "1 agent", "# agents");
    add(steps.tools, "1 tool call", "# tool calls");
    let mut line = parts.join(" · ");
    if let Some(first) = line.get(..1) {
        line = first.to_uppercase() + &line[1..];
    }
    Some(line)
}

/// The parts a long row is cut into, and the one being filled.
#[derive(Default)]
struct Cut {
    parts: Vec<String>,
    current: String,
    units: usize,
    /// UTF-16 units of the reopened fence or fold that starts `current`.
    prefix_units: usize,
}

impl Cut {
    /// Ends the current part, closing the fence and fold it is inside, and
    /// starts the next by reopening them. Does nothing while the current part
    /// holds only that reopening.
    fn flush(&mut self, fence: Option<&str>, folded: bool) {
        if self.units <= self.prefix_units {
            return;
        }
        if fence.is_some() {
            self.current.push_str("\n```\n");
        }
        if folded {
            self.current.push_str("\n</details>\n");
        }
        self.parts.push(std::mem::take(&mut self.current));
        if folded {
            self.current
                .push_str("<details>\n<summary>Working notes, continued</summary>\n\n");
        }
        if let Some(open) = fence {
            self.current.push_str(open);
            self.current.push('\n');
        }
        self.units = self.current.encode_utf16().count();
        self.prefix_units = self.units;
    }
}

/// Splits a row too long for one Inline message at line breaks, closing and
/// reopening a code fence or a fold it cuts through. Later parts get their own
/// item identities.
fn split(row: Row) -> Vec<Row> {
    if row.text.encode_utf16().count() <= PART_UTF16 && row.text.len() <= limits::MAX_TEXT_BYTES / 2
    {
        return vec![row];
    }
    let mut cut = Cut::default();
    let mut fence: Option<String> = None;
    // Inside the working-notes fold.
    let mut folded = false;
    for line in row.text.split_inclusive('\n') {
        let line_units = line.encode_utf16().count();
        if cut.units + line_units > PART_UTF16 {
            cut.flush(fence.as_deref(), folded);
        }
        // A single line longer than a part is cut by characters, each piece a
        // part of its own inside the same fence or fold.
        if line_units > PART_UTF16 {
            for character in line.chars() {
                if cut.units + character.len_utf16() > PART_UTF16 {
                    cut.flush(fence.as_deref(), folded);
                }
                cut.current.push(character);
                cut.units += character.len_utf16();
            }
            continue;
        }
        let trimmed = line.trim_start();
        if trimmed.starts_with("```") {
            fence = match fence {
                Some(_) => None,
                None => Some(trimmed.trim_end().to_owned()),
            };
        } else if fence.is_none() {
            match trimmed.trim_end() {
                "<details>" => folded = true,
                "</details>" => folded = false,
                _ => {}
            }
        }
        cut.current.push_str(line);
        cut.units += line_units;
    }
    let Cut {
        mut parts, current, ..
    } = cut;
    if !current.is_empty() {
        parts.push(current);
    }
    parts
        .into_iter()
        .enumerate()
        .map(|(index, text)| Row {
            item_ref: if index == 0 {
                row.item_ref.clone()
            } else {
                format!("{}#part{}", row.item_ref, index + 1)
            },
            text: text.trim().to_owned(),
            ..row.clone()
        })
        .filter(|row| !row.text.is_empty())
        .collect()
}

/// The one-line notice that opens an imported thread.
pub(crate) fn notice(vocabulary: Vocabulary, folder: Option<&Path>) -> String {
    let product = vocabulary.product();
    let place = folder
        .map(|folder| format!(" in `{}`", super::workspaces::label(folder)))
        .unwrap_or_default();
    format!(
        "Imported from {product}{place}. Continue here or in {product}: turns you take there show up here."
    )
}

/// What a sync wrote.
#[derive(Debug, Default)]
pub(crate) struct Synced {
    /// Item identity → Inline message.
    pub messages: HashMap<String, i64>,
    pub created: usize,
}

/// Writes `rows` as the work's history, in order. Rows already in Inline are
/// left alone or updated in place; one the owner deleted stays deleted.
/// `sent` is what this bridge last sent of them, which a changed row replaces.
pub(crate) async fn sync(
    bot: &InlineClient,
    agent_session_id: i64,
    rows: &[Row],
    sent: &Sent,
) -> Result<Synced, String> {
    let mut synced = Synced::default();
    for batch in batches(rows) {
        let mut operations: Vec<proto::AgentSessionMessageSync> = batch
            .iter()
            .map(|row| {
                let base = sent
                    .get(&row.item_ref)
                    .map(|(revision, _)| revision.clone());
                operation(row, base)
            })
            .collect();
        // A row that changed since it was imported (a turn that was still
        // running) is rewritten over the revision Inline holds.
        for attempt in 0..2 {
            let result = bot
                .sync_agent_session_messages(proto::SyncAgentSessionMessagesInput {
                    agent_session_id,
                    mode: proto::AgentSessionSyncMode::History as i32,
                    messages: operations.clone(),
                })
                .await
                .map_err(|error| format!("Inline did not take the history: {error}"))?;
            if result.messages.len() != operations.len() {
                return Err("Inline returned an incomplete history result".to_owned());
            }
            let mut retry = Vec::new();
            for outcome in result.messages {
                let index = usize::try_from(outcome.index).unwrap_or(usize::MAX);
                let Some(sent) = operations.get(index) else {
                    return Err("Inline returned a history result out of range".to_owned());
                };
                let item_ref = sent.item_ref.clone().unwrap_or_default();
                if let Some(message_id) = outcome.message_id {
                    synced.messages.insert(item_ref.clone(), message_id);
                }
                use proto::AgentSessionMessageSyncState as State;
                match State::try_from(outcome.state) {
                    Ok(State::Created) => synced.created += 1,
                    Ok(
                        State::Edited
                        | State::Linked
                        | State::Unchanged
                        | State::Stale
                        | State::Tombstoned,
                    ) => {}
                    Ok(State::Conflict)
                        if attempt == 0 && outcome.current_revision_ref.is_some() =>
                    {
                        let mut again = sent.clone();
                        again.base_revision_ref = outcome.current_revision_ref.clone();
                        retry.push(again);
                    }
                    _ => {
                        log::warn!(
                            target: "inline::bridge::v2",
                            "history row conflicted with Inline's copy; kept Inline's"
                        );
                    }
                }
            }
            if retry.is_empty() {
                break;
            }
            operations = retry;
        }
    }
    Ok(synced)
}

/// What a thread's last pass sent: item identity → its revision, and whether
/// its turn had ended.
pub(crate) type Sent = HashMap<String, (String, bool)>;

/// Rows cut into calls Inline accepts, by count and by size.
fn batches(rows: &[Row]) -> Vec<&[Row]> {
    let mut batches = Vec::new();
    let (mut start, mut bytes) = (0, 0);
    for (index, row) in rows.iter().enumerate() {
        if index > start
            && (index - start == SYNC_BATCH || bytes + row.text.len() > SYNC_BATCH_BYTES)
        {
            batches.push(&rows[start..index]);
            (start, bytes) = (index, 0);
        }
        bytes += row.text.len();
    }
    if start < rows.len() {
        batches.push(&rows[start..]);
    }
    batches
}

fn revision(row: &Row) -> String {
    Uuid::new_v5(&Uuid::NAMESPACE_OID, row.text.as_bytes()).to_string()
}

fn operation(row: &Row, base: Option<String>) -> proto::AgentSessionMessageSync {
    let role = match row.role {
        HistoryRole::User => proto::AgentSessionMessageRole::User,
        HistoryRole::Assistant => proto::AgentSessionMessageRole::Assistant,
    };
    proto::AgentSessionMessageSync {
        role: role as i32,
        item_ref: Some(row.item_ref.clone()),
        correlation_ref: None,
        source_date: Some(row.at),
        revision_ref: Some(revision(row)),
        base_revision_ref: base,
        complete: row.complete,
        operation: Some(proto::agent_session_message_sync::Operation::Upsert(
            proto::AgentSessionMessageUpsert {
                text: row.text.clone(),
                entities: None,
                assistant_random_id: None,
            },
        )),
    }
}

/// Where an import or catch-up stands after a pass.
#[derive(Debug)]
pub(crate) struct Pass {
    /// Inline's ID for the session.
    pub agent_session_id: i64,
    pub created: usize,
    /// When the native session last changed, Unix seconds.
    pub updated_at: Option<i64>,
}

/// Inline's ID for the session a thread imports, which the first pass has it
/// record as the thread's work. Asking again gives the same one, so a pass
/// whose answer was lost just asks again.
async fn connected(
    agent: &Agent,
    record: &ImportRecord,
    folder: Option<&Path>,
) -> Result<i64, String> {
    if let Some(id) = record.agent_session_id {
        return Ok(id);
    }
    let connect = agent.owner.connect(proto::ConnectAgentSessionInput {
        peer_id: Some(api::chat_peer(record.chat_id)),
        bot_user_id: agent.bot_user_id,
        provider: agent.provider as i32,
        instance_ref: agent.installation_id.clone(),
        session_ref: record.session_ref.clone(),
        workspace_label: folder.map(super::workspaces::label),
        ..Default::default()
    });
    let result = tokio::time::timeout(CONNECT_PATIENCE, connect)
        .await
        .map_err(|_| "Inline did not answer in time".to_owned())??;
    if result.state == proto::ConnectAgentSessionState::ConnectedElsewhere as i32 {
        agent
            .ledger
            .forget_import(record.chat_id)
            .map_err(|error| error.to_string())?;
        return Err("another thread already has this session".to_owned());
    }
    let id = result
        .agent_session
        .map(|session| session.id)
        .ok_or("Inline did not record the session")?;
    agent
        .ledger
        .import_connected(record.chat_id, id)
        .map_err(|error| error.to_string())?;
    Ok(id)
}

/// One pass over a thread's import, one at a time per thread: the first
/// import (or the rest of one a restart or a lost connection cut short), else
/// a catch-up with what the native app added since. `None` when the thread
/// imports nothing.
pub(crate) async fn pass(
    agent: &Agent,
    chat_id: i64,
    folder: Option<&Path>,
) -> Result<Option<Pass>, String> {
    let lock = chat_lock(chat_id);
    let mut sent = lock.lock().await;
    let Some(record) = agent
        .ledger
        .import_of(chat_id)
        .map_err(|error| error.to_string())?
    else {
        return Ok(None);
    };
    let session =
        ProviderSessionId::new(record.session_ref.clone()).map_err(|error| error.to_string())?;
    let agent_session_id = connected(agent, &record, folder).await?;
    let (first, seen_at) = (!record.ready, record.seen_at);
    let updated_at = agent
        .harness
        .session_updated_at(&session)
        .await
        .map_err(|error| error.to_string())?;
    if !first && updated_at.is_some() && updated_at == seen_at {
        return Ok(Some(Pass {
            agent_session_id,
            created: 0,
            updated_at,
        }));
    }
    let turns = agent
        .harness
        .history(&session, folder)
        .await
        .map_err(|error| error.to_string())?;
    let now = now_seconds();
    let turns = if first { turns } else { recent(turns, seen_at) };
    let mut rows = rows(&turns, !first, now);
    if first {
        let at = rows.first().map_or(now, |row| row.at);
        rows.insert(
            0,
            Row {
                role: HistoryRole::Assistant,
                item_ref: NOTICE_REF.to_owned(),
                text: notice(agent.vocabulary, folder),
                at,
                complete: true,
            },
        );
    }
    // Most of what a catch-up reads again has not changed since the last one.
    let now_sent: Sent = rows
        .iter()
        .map(|row| (row.item_ref.clone(), (revision(row), row.complete)))
        .collect();
    rows.retain(|row| sent.get(&row.item_ref) != now_sent.get(&row.item_ref));
    let synced = if rows.is_empty() {
        Synced::default()
    } else {
        sync(&agent.bot, agent_session_id, &rows, &sent).await?
    };
    *sent = now_sent;
    if first
        && let Some(notice) = synced.messages.get(NOTICE_REF)
        && let Err(error) = agent
            .bot
            .pin_message(PinMessageRequest {
                chat_id: InlineId::new(chat_id),
                message_id: InlineId::new(*notice),
                unpin: false,
            })
            .await
    {
        log::warn!(target: "inline::bridge::v2", "import notice pin failed chat={chat_id}: {error}");
    }
    // The owner's own conversation is nothing new to them: the thread opens
    // where it left off, not at its first message.
    if first && let Err(error) = agent.owner.read(chat_id).await {
        log::warn!(target: "inline::bridge::v2", "import not marked read chat={chat_id}: {error}");
    }
    // The session's clock counts whole seconds: one that changed in the second
    // it was read may change again in it, so the next pass looks once more.
    let seen_at = updated_at.map(|at| if at >= now - 1 { at - 1 } else { at });
    agent
        .ledger
        .imported(chat_id, seen_at)
        .map_err(|error| error.to_string())?;
    if synced.created > 0 {
        log::info!(
            target: "inline::bridge::v2",
            "imported history chat={chat_id} rows={} first={first}",
            synced.created
        );
    }
    Ok(Some(Pass {
        agent_session_id,
        created: synced.created,
        updated_at,
    }))
}

/// The lock that keeps one pass at a time on a thread, over what the last
/// one sent.
fn chat_lock(chat_id: i64) -> std::sync::Arc<tokio::sync::Mutex<Sent>> {
    static LOCKS: std::sync::OnceLock<
        std::sync::Mutex<HashMap<i64, std::sync::Arc<tokio::sync::Mutex<Sent>>>>,
    > = std::sync::OnceLock::new();
    LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .entry(chat_id)
        .or_default()
        .clone()
}

/// A native session the owner pasted: `codex://threads/<id>` (Codex's Copy
/// link), `claude --resume <id>` / `codex resume <id>`, or the id alone.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Pasted {
    pub id: String,
    /// A link or resume command, which can only mean the session. A bare id
    /// might mean anything, so it opens only when such a session exists.
    pub explicit: bool,
}

pub(crate) fn pasted_session(text: &str, vocabulary: Vocabulary) -> Option<Pasted> {
    let text = text.trim();
    let explicit = |id: &str| {
        is_session_id(id).then(|| Pasted {
            id: id.to_owned(),
            explicit: true,
        })
    };
    if text.contains(char::is_whitespace) {
        let mut words = text.split_whitespace();
        let (first, second, third) = (words.next()?, words.next()?, words.next());
        if words.next().is_some() {
            return None;
        }
        return match (vocabulary, first, second, third) {
            (Vocabulary::Claude, "claude", "--resume" | "-r", Some(id)) => explicit(id),
            (Vocabulary::Codex, "codex", "resume", Some(id)) => explicit(id),
            _ => None,
        };
    }
    if let Some(rest) = text.strip_prefix("codex://threads/") {
        if vocabulary != Vocabulary::Codex {
            return None;
        }
        return explicit(rest.split(['?', '#', '/']).next()?);
    }
    is_session_id(text).then(|| Pasted {
        id: text.to_owned(),
        explicit: false,
    })
}

/// Claude Code and Codex name sessions with UUIDs.
fn is_session_id(text: &str) -> bool {
    Uuid::parse_str(text).is_ok() && text.len() == 36
}

/// One page of the picker.
pub(crate) struct PickerPage<'a> {
    pub sessions: &'a [SessionSummary],
    /// Sessions on the pages before it.
    pub offset: usize,
    pub more: bool,
    /// The words it was asked for.
    pub search: Option<&'a str>,
    /// Sessions Inline already has: session id → thread.
    pub opened: &'a HashMap<String, i64>,
}

/// The picker: a numbered list with each session's folder, age and where it
/// is open, and a button per session that opens it. One Inline already has
/// links to its thread instead. Without rows, the actions clear the buttons of
/// the page this one replaces.
pub(crate) fn picker(
    vocabulary: Vocabulary,
    page: &PickerPage<'_>,
    now: i64,
) -> (Doc, proto::MessageActions) {
    let product = vocabulary.product();
    let search = page.search.map(escape);
    if page.sessions.is_empty() {
        return (
            Doc::markdown(&match search {
                Some(search) => format!(
                    "No {product} sessions match “{search}”. Send /sessions to see them all."
                ),
                None => format!(
                    "No {product} sessions on this machine yet. Start one in {product}, then send /sessions again."
                ),
            }),
            proto::MessageActions::default(),
        );
    }
    let mut text = match &search {
        Some(search) => format!("**Open a {product} session here**, matching “{search}”.\n"),
        None => format!(
            "**Open a {product} session here.** It comes with its whole conversation and stays in sync.\n"
        ),
    };
    let mut rows = Vec::new();
    for (index, session) in page.sessions.iter().enumerate() {
        let number = page.offset + index + 1;
        let title = session_title(session);
        let opened = page.opened.get(session.key.session.as_str());
        let mut details = Vec::new();
        if let Some(folder) = &session.folder {
            details.push(format!("`{}`", super::workspaces::label(folder)));
        }
        if let Some(updated) = session.updated_at {
            details.push(ago(now, updated));
        }
        match (opened, &session.held_by) {
            (Some(_), _) => details.push("already here".to_owned()),
            (None, Some(by)) => details.push(match by.surface {
                HeldSurface::DesktopApp => match vocabulary {
                    Vocabulary::Claude => "open in the Claude app".to_owned(),
                    _ => format!("open in the {product} app"),
                },
                HeldSurface::Terminal => "open in a terminal".to_owned(),
                _ => "open elsewhere".to_owned(),
            }),
            (None, None) => {}
        }
        let name = escape(&title);
        text.push_str(&match opened {
            Some(chat_id) => format!("\n{number}. [**{name}**](inline://chat?id={chat_id})"),
            None => format!("\n{number}. **{name}**"),
        });
        if !details.is_empty() {
            text.push_str(&format!(" — {}", details.join(" · ")));
        }
        if opened.is_some() {
            continue;
        }
        rows.push(proto::MessageActionRow {
            actions: vec![callback(
                &format!("{number}. {title}"),
                &ActionData::OpenSession {
                    s: session.key.session.to_string(),
                },
            )],
        });
    }
    if page.more {
        rows.push(proto::MessageActionRow {
            actions: vec![callback(
                "More sessions",
                &ActionData::MoreSessions {
                    o: page.offset + page.sessions.len(),
                    q: page.search.map(str::to_owned),
                },
            )],
        });
        if page.search.is_none() {
            text.push_str(
                "\n\nLooking for an older one? Send `/sessions` and a word or two from its title.",
            );
        }
    }
    (Doc::markdown(&text), proto::MessageActions { rows })
}

/// The search typed after `/sessions`, as the picker carries it.
pub(crate) fn search_words(arguments: &str) -> Option<String> {
    let words = arguments.split_whitespace().collect::<Vec<_>>().join(" ");
    (!words.is_empty()).then(|| words.chars().take(SEARCH_CHARS).collect())
}

fn callback(label: &str, data: &ActionData) -> proto::MessageAction {
    proto::MessageAction {
        action_id: super::work::action_id(data),
        text: super::work::button_text(label),
        action: Some(proto::message_action::Action::Callback(
            proto::MessageActionCallback {
                data: serde_json::to_vec(data).unwrap_or_default(),
            },
        )),
        style: proto::message_action::Style::Default as i32,
        ..Default::default()
    }
}

/// A session's title as its app lists it, else its first words.
pub(crate) fn session_title(session: &SessionSummary) -> String {
    let title = session
        .title
        .as_deref()
        .or(session.preview.as_deref())
        .unwrap_or("Untitled session");
    let line = title
        .lines()
        .find(|line| !line.trim().is_empty())
        .unwrap_or("Untitled session");
    let line = line.trim();
    if line.chars().count() > 80 {
        let mut short: String = line.chars().take(79).collect();
        short.push('…');
        short
    } else {
        line.to_owned()
    }
}

fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        if matches!(character, '\\' | '*' | '_' | '`' | '[' | ']' | '<') {
            escaped.push('\\');
        }
        escaped.push(character);
    }
    escaped
}

fn ago(now: i64, then: i64) -> String {
    let seconds = (now - then).max(0);
    match seconds {
        0..60 => "just now".to_owned(),
        60..3_600 => format!("{}m ago", seconds / 60),
        3_600..86_400 => format!("{}h ago", seconds / 3_600),
        _ => format!("{}d ago", seconds / 86_400),
    }
}

/// The folder an opened session goes on in, and whether that is its own. A
/// session outlives the folder it started in (a worktree since removed, a
/// scratch folder): it goes on in the worktree's repository, else in
/// `default`, as Claude Code itself resumes one from wherever it is started.
pub(crate) fn session_folder(session: &SessionSummary, default: &Path) -> (PathBuf, bool) {
    let Some(folder) = &session.folder else {
        return (default.to_owned(), false);
    };
    if folder.is_dir() {
        return (folder.clone(), true);
    }
    let repository = folder
        .ancestors()
        .find(|ancestor| ancestor.ends_with(".claude/worktrees"))
        .and_then(|worktrees| worktrees.parent()?.parent())
        .filter(|repository| repository.is_dir());
    (repository.unwrap_or(default).to_owned(), false)
}

fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use inline_agent_bridge::harness::HistoryEntry;

    use super::*;

    fn entry(role: HistoryRole, item_ref: &str, text: &str, at: i64) -> HistoryEntry {
        HistoryEntry {
            role,
            item_ref: item_ref.to_owned(),
            text: text.to_owned(),
            at: Some(at),
        }
    }

    fn turn(id: &str, entries: Vec<HistoryEntry>, inline: bool) -> HistoryTurn {
        HistoryTurn {
            id: id.to_owned(),
            entries,
            from_inline: inline,
            complete: true,
            ..HistoryTurn::default()
        }
    }

    #[test]
    fn a_turn_is_the_prompt_then_one_reply_with_its_work() {
        let mut first = turn(
            "t1",
            vec![
                entry(HistoryRole::User, "u1", "fix it", 100),
                entry(HistoryRole::Assistant, "a1", "Looking.", 110),
                entry(HistoryRole::Assistant, "a2", "Fixed.", 120),
            ],
            false,
        );
        first.steps.commands = 3;
        first.steps.edits = 1;
        let rows = rows(&[first], false, 0);
        assert_eq!(rows.len(), 2);
        assert_eq!(
            (rows[0].role, rows[0].text.as_str(), rows[0].at),
            (HistoryRole::User, "fix it", 100)
        );
        assert_eq!(rows[1].item_ref, "a1");
        assert_eq!(
            rows[1].text,
            "<details>\n<summary>Ran 3 commands · edited 1 file</summary>\n\nLooking.\n</details>\n\nFixed."
        );
        assert_eq!(rows[1].at, 120);
    }

    #[test]
    fn a_catch_up_leaves_out_what_inline_delivered() {
        let turns = [
            turn(
                "t1",
                vec![entry(HistoryRole::User, "u1", "from Inline", 100)],
                true,
            ),
            turn(
                "t2",
                vec![entry(HistoryRole::User, "u2", "from the app", 200)],
                false,
            ),
        ];
        let rows = rows(&turns, true, 0);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].item_ref, "u2");
    }

    #[test]
    fn work_without_prose_still_shows_and_times_never_go_back() {
        let mut quiet = turn("t2", vec![], false);
        quiet.steps.commands = 1;
        quiet.ended_at = Some(50);
        let rows = rows(
            &[
                turn("t1", vec![entry(HistoryRole::User, "u1", "go", 100)], false),
                quiet,
            ],
            false,
            0,
        );
        assert_eq!(rows[1].item_ref, "inline-import:steps:t2");
        assert_eq!(rows[1].text, "_Ran 1 command_");
        assert_eq!(
            rows[1].at, 100,
            "a row is never dated before the one above it"
        );
    }

    #[test]
    fn a_running_turn_is_not_final() {
        let mut running = turn("t1", vec![entry(HistoryRole::User, "u1", "go", 1)], false);
        running.complete = false;
        assert!(!rows(&[running], false, 0)[0].complete);
    }

    #[test]
    fn a_single_reply_keeps_its_work_in_a_footer() {
        let mut only = turn(
            "t1",
            vec![
                entry(HistoryRole::User, "u1", "go", 1),
                entry(HistoryRole::Assistant, "a1", "Done.", 2),
            ],
            false,
        );
        only.steps.commands = 2;
        let rows = rows(&[only], false, 0);
        assert_eq!(rows[1].text, "Done.\n\n<footer>Ran 2 commands</footer>");
    }

    #[test]
    fn a_split_through_the_notes_closes_and_reopens_the_fold() {
        let mut text = String::from("<details>\n<summary>Ran 1 command</summary>\n\n");
        let line = "n".repeat(1000) + "\n";
        for _ in 0..70 {
            text.push_str(&line);
        }
        text.push_str("</details>\n\nThe answer.");
        let parts = split(Row {
            role: HistoryRole::Assistant,
            item_ref: "a".to_owned(),
            text,
            at: 1,
            complete: true,
        });
        assert_eq!(parts.len(), 2);
        for part in &parts {
            assert_eq!(
                part.text.matches("<details>").count(),
                part.text.matches("</details>").count(),
                "{}",
                &part.text[..40]
            );
        }
        assert!(
            parts[1]
                .text
                .starts_with("<details>\n<summary>Working notes, continued</summary>")
        );
        assert!(parts[1].text.ends_with("The answer."));
    }

    #[test]
    fn a_line_longer_than_a_part_stays_inside_its_fence_in_order() {
        let long = "y".repeat(PART_UTF16 * 2 + 500);
        let text = format!("intro\n```text\n{long}\n```\nafter");
        let parts = split(Row {
            role: HistoryRole::Assistant,
            item_ref: "a".to_owned(),
            text,
            at: 1,
            complete: true,
        });
        assert!(parts.len() >= 3, "{}", parts.len());
        for part in &parts {
            assert!(part.text.encode_utf16().count() <= PART_UTF16 + 16);
            assert_eq!(
                part.text.matches("```").count() % 2,
                0,
                "{}",
                &part.text[..20]
            );
        }
        // Each piece of the long line is shown as code, inside its own fence.
        for part in parts.iter().filter(|part| part.text.contains('y')) {
            assert!(part.text.contains("```text\n"), "{}", &part.text[..20]);
        }
        assert!(parts[0].text.starts_with("intro"));
        assert!(parts.last().unwrap().text.ends_with("after"));
        // Every y comes back, in order, once the fences are taken out.
        let ys: usize = parts
            .iter()
            .map(|part| part.text.matches('y').count())
            .sum();
        assert_eq!(ys, PART_UTF16 * 2 + 500);
    }

    #[test]
    fn long_replies_split_at_lines_and_keep_code_fenced() {
        let mut text = String::from("```rust\n");
        let line = "x".repeat(1000) + "\n";
        for _ in 0..130 {
            text.push_str(&line);
        }
        text.push_str("```\nafter");
        let parts = split(Row {
            role: HistoryRole::Assistant,
            item_ref: "a".to_owned(),
            text,
            at: 1,
            complete: true,
        });
        assert_eq!(parts.len(), 3);
        assert_eq!(parts[1].item_ref, "a#part2");
        for part in &parts {
            assert!(part.text.encode_utf16().count() <= PART_UTF16 + 16);
            assert_eq!(
                part.text.matches("```").count() % 2,
                0,
                "{}",
                &part.text[..20]
            );
        }
    }

    #[test]
    fn catch_up_resends_only_recent_or_running_turns() {
        let mut old = turn("old", vec![], false);
        old.ended_at = Some(1_000);
        let mut new = turn("new", vec![], false);
        new.ended_at = Some(10_000);
        let mut running = turn("running", vec![], false);
        running.ended_at = Some(1_000);
        running.complete = false;
        let kept: Vec<_> = recent(vec![old, new, running], Some(10_000))
            .into_iter()
            .map(|turn| turn.id)
            .collect();
        assert_eq!(kept, ["new", "running"]);
    }

    #[test]
    fn a_running_turn_shows_no_work_line_that_a_later_reply_would_strand() {
        let mut running = turn(
            "t1",
            vec![entry(HistoryRole::User, "u1", "fix it", 100)],
            false,
        );
        running.steps.commands = 3;
        running.complete = false;
        assert_eq!(rows(&[running.clone()], true, 0).len(), 1);
        running.complete = true;
        let rows = rows(&[running], true, 0);
        assert_eq!(rows[1].item_ref, "inline-import:steps:t1");
    }

    #[test]
    fn a_call_carries_at_most_a_hundred_rows_and_a_few_megabytes() {
        let row = |text: String| Row {
            role: HistoryRole::User,
            item_ref: "u".to_owned(),
            text,
            at: 1,
            complete: true,
        };
        let many = vec![row("x".to_owned()); 250];
        let sizes: Vec<_> = batches(&many).iter().map(|batch| batch.len()).collect();
        assert_eq!(sizes, [100, 100, 50]);
        let big = vec![row("x".repeat(SYNC_BATCH_BYTES / 2)); 5];
        let sizes: Vec<_> = batches(&big).iter().map(|batch| batch.len()).collect();
        assert_eq!(sizes, [2, 2, 1]);
        assert!(batches(&[]).is_empty());
    }

    fn session(id: &str, title: &str, folder: &str, held: Option<HeldSurface>) -> SessionSummary {
        SessionSummary {
            key: inline_agent_bridge::harness::SessionKey {
                provider: inline_agent_bridge::ProviderId::new("claude").unwrap(),
                session: ProviderSessionId::new(id).unwrap(),
            },
            title: Some(title.to_owned()),
            preview: None,
            folder: Some(PathBuf::from(folder)),
            updated_at: Some(1_000),
            held_by: held.map(|surface| inline_agent_bridge::harness::HeldBy {
                surface,
                detail: None,
            }),
            archived: false,
        }
    }

    #[test]
    fn the_picker_says_where_each_session_is_and_links_the_ones_already_here() {
        let sessions = [
            session("a", "Fix login", "/w/app", Some(HeldSurface::DesktopApp)),
            session("b", "[ship] it", "/w/app", None),
            session("c", "Docs", "/w/site", Some(HeldSurface::Terminal)),
        ];
        let opened = HashMap::from([("b".to_owned(), 42)]);
        let page = PickerPage {
            sessions: &sessions,
            offset: 8,
            more: true,
            search: Some("ship"),
            opened: &opened,
        };
        let (doc, actions) = picker(Vocabulary::Claude, &page, 4_600);
        let text = &doc.text;
        for expected in [
            "matching “ship”",
            "9. **Fix login** — `app` · 1h ago · open in the Claude app",
            r"10. [**\[ship\] it**](inline://chat?id=42) — `app` · 1h ago · already here",
            "11. **Docs** — `site` · 1h ago · open in a terminal",
        ] {
            assert!(text.contains(expected), "{expected} not in {text}");
        }
        let data: Vec<ActionData> = actions
            .rows
            .iter()
            .flat_map(|row| &row.actions)
            .map(|action| match &action.action {
                Some(proto::message_action::Action::Callback(callback)) => {
                    serde_json::from_slice(&callback.data).unwrap()
                }
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(data.len(), 3, "the session already here has no button");
        assert!(matches!(&data[2],
            ActionData::MoreSessions { o: 11, q: Some(q) } if q == "ship"));
        // The next page replaces this one in the message, so a button is named
        // by its session, not by its row.
        let next = PickerPage {
            sessions: &sessions[2..],
            ..page
        };
        let (_, next) = picker(Vocabulary::Claude, &next, 4_600);
        let id = |actions: &proto::MessageActions, row: usize| {
            actions.rows[row].actions[0].action_id.clone()
        };
        assert_eq!(id(&actions, 1), id(&next, 0));
        assert_ne!(id(&actions, 0), id(&next, 0));
        // A button from before searches still opens the next page.
        assert!(matches!(
            serde_json::from_str(r#"{"t":"sm","o":8}"#),
            Ok(ActionData::MoreSessions { o: 8, q: None })
        ));

        let empty = PickerPage {
            sessions: &[],
            offset: 0,
            more: false,
            ..page
        };
        let (doc, actions) = picker(Vocabulary::Claude, &empty, 0);
        assert!(doc.text.contains("No Claude Code sessions match “ship”"));
        assert!(actions.rows.is_empty());
    }

    #[test]
    fn a_full_picker_page_fits_one_messages_buttons() {
        let sessions: Vec<_> = (0..PICKER_PAGE)
            .map(|index| session(&format!("s{index}"), "Fix login", "/w/app", None))
            .collect();
        let page = PickerPage {
            sessions: &sessions,
            offset: 0,
            more: true,
            search: Some(&"é".repeat(SEARCH_CHARS)),
            opened: &HashMap::new(),
        };
        let (_, actions) = picker(Vocabulary::Claude, &page, 0);
        assert_eq!(actions.rows.len(), 8);
        for action in actions.rows.iter().flat_map(|row| &row.actions) {
            let Some(proto::message_action::Action::Callback(callback)) = &action.action else {
                panic!("{action:?}");
            };
            assert!(callback.data.len() <= 1024);
            assert!(action.text.encode_utf16().count() <= 64);
        }
    }

    #[test]
    fn a_session_whose_folder_is_gone_goes_on_in_its_repository_or_the_default() {
        let root = tempfile::tempdir().unwrap();
        let repository = root.path().join("app");
        std::fs::create_dir_all(&repository).unwrap();
        let default = root.path().join("default");
        let folder = |path: &Path| {
            session_folder(
                &session("a", "t", &path.display().to_string(), None),
                &default,
            )
        };
        assert_eq!(folder(&repository), (repository.clone(), true));
        assert_eq!(
            folder(&repository.join(".claude/worktrees/fix-login")),
            (repository.clone(), false)
        );
        assert_eq!(
            folder(&repository.join(".claude/worktrees/fix-login/web")),
            (repository.clone(), false)
        );
        assert_eq!(folder(&root.path().join("gone")), (default.clone(), false));
    }

    #[test]
    fn a_search_is_the_words_after_the_command() {
        assert_eq!(search_words("  fix   login "), Some("fix login".to_owned()));
        assert_eq!(search_words("   "), None);
        assert_eq!(search_words(&"é".repeat(300)).unwrap().chars().count(), 100);
    }

    #[test]
    fn pasted_handles_name_a_session_only_in_their_own_forms() {
        let id = "01a21edc-1d27-7b43-baa9-bb9acabf1e49";
        let found = |text: &str, vocabulary| {
            pasted_session(text, vocabulary).map(|pasted| (pasted.id, pasted.explicit))
        };
        let explicit = Some((id.to_owned(), true));
        assert_eq!(
            found(&format!("codex://threads/{id}?hostId=x"), Vocabulary::Codex),
            explicit
        );
        assert_eq!(
            found(&format!("codex://threads/{id}"), Vocabulary::Claude),
            None
        );
        assert_eq!(
            found(&format!("claude --resume {id}"), Vocabulary::Claude),
            explicit
        );
        assert_eq!(
            found(&format!("codex resume {id}"), Vocabulary::Codex),
            explicit
        );
        assert_eq!(
            found(&format!("  {id} "), Vocabulary::Claude),
            Some((id.to_owned(), false))
        );
        assert_eq!(found(&format!("look at {id}"), Vocabulary::Claude), None);
        assert_eq!(found("hello", Vocabulary::Claude), None);
    }

    #[test]
    fn the_steps_line_reads_like_the_apps() {
        let steps = HistorySteps {
            commands: 1,
            reads: 2,
            tools: 3,
            ..HistorySteps::default()
        };
        assert_eq!(
            steps_line(&steps).unwrap(),
            "Ran 1 command · read 2 files · 3 tool calls"
        );
        assert_eq!(steps_line(&HistorySteps::default()), None);
    }
}

/// Previews what importing real sessions on this machine would post
/// (opt-in, read-only): `INLINE_IMPORT_LAB=claude:<id>,codex:<id>
/// INLINE_IMPORT_OUT=<file.md> cargo test -p inline-cli --bin inline
/// import_lab -- --ignored --nocapture`.
#[cfg(test)]
#[tokio::test]
#[ignore = "reads this machine's Claude Code and Codex sessions"]
async fn import_lab() {
    use inline_agent_bridge::harness::HarnessDriver;
    use std::fmt::Write as _;
    let mut out = String::new();
    for spec in std::env::var("INLINE_IMPORT_LAB")
        .unwrap_or_default()
        .split(',')
    {
        let Some((kind, id)) = spec.trim().split_once(':') else {
            continue;
        };
        let turns = match kind {
            "claude" => {
                let store = inline_agent_driver_claude::SessionStore::resolve(&[]).unwrap();
                inline_agent_driver_claude::history::turns(&store.transcript(id, None).unwrap())
            }
            "codex" => {
                let harness = inline_agent_driver_codex::harness::CodexHarness::new(
                    inline_agent_driver_codex::harness::CodexHarnessConfig {
                        launch: inline_agent_driver_codex::CodexLaunchConfig {
                            executable: std::env::var("INLINE_IMPORT_CODEX")
                                .unwrap_or_else(|_| "codex".to_owned())
                                .into(),
                            ..Default::default()
                        },
                        source: inline_agent_bridge::harness::ExecutableSource::Path,
                        pinned_sha256: None,
                        bridge_version: env!("CARGO_PKG_VERSION").to_owned(),
                        cache_root: std::env::temp_dir().join("inline-import-lab"),
                    },
                );
                harness
                    .history(&ProviderSessionId::new(id.to_owned()).unwrap(), None)
                    .await
                    .unwrap()
            }
            _ => continue,
        };
        let rows = rows(&turns, false, now_seconds());
        let _ = writeln!(
            out,
            "# {kind} {id}: {} turns, {} rows\n",
            turns.len(),
            rows.len()
        );
        for row in &rows {
            let who = match row.role {
                HistoryRole::User => "Owner",
                HistoryRole::Assistant => "Bot",
            };
            let when = chrono::DateTime::from_timestamp(row.at, 0)
                .map(|time| time.format("%Y-%m-%d %H:%M").to_string())
                .unwrap_or_default();
            let _ = writeln!(out, "---\n**{who}** · {when}\n\n{}\n", row.text);
        }
    }
    match std::env::var("INLINE_IMPORT_OUT") {
        Ok(path) => std::fs::write(path, out).unwrap(),
        Err(_) => println!("{out}"),
    }
}

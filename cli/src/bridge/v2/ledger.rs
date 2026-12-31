//! Durable ledger of Inline messages sent to native sessions.
//!
//! An Inline delivery is acknowledged only after its input is recorded here,
//! and every native receipt moves the record forward. After a restart, a
//! record written but never confirmed is settled by its session (what it
//! shows it consumed), and one never written is reported to its sender;
//! nothing is sent again, so input is neither dropped silently nor delivered
//! twice. Pending outbound messages retain their existing stable identity and
//! body here until Inline acknowledges publication.
//!
//! It also keeps each thread's settings (model, reasoning and permission
//! ids), so a choice made in Agent Settings or by a command survives a
//! restart.

use std::path::Path;
use std::sync::Mutex;

use inline_agent_bridge::harness::RewindPoint;
use rusqlite::{Connection, OptionalExtension, params};
use uuid::Uuid;

use super::work::{SignedOut, WaitingLines};

/// Where one input stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum InputState {
    /// Recorded; not yet written to the harness.
    Received,
    /// Held in Inline: acquiring, released or moved out of the queue.
    Pending,
    /// Written; the agent has not shown reading it. It can still be lost with
    /// the turn or the process it went to.
    Sent,
    /// The harness started a turn with it, or absorbed it.
    Accepted,
    /// The harness consumed it in a turn.
    Consumed,
    /// The harness may or may not have it. Never resent automatically.
    Unknown,
    /// Rejected, or given up on; the sender was told.
    Failed,
    /// The sender chose not to run it.
    Discarded,
}

impl InputState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Received => "received",
            Self::Pending => "pending",
            Self::Sent => "sent",
            Self::Accepted => "accepted",
            Self::Consumed => "consumed",
            Self::Unknown => "unknown",
            Self::Failed => "failed",
            Self::Discarded => "discarded",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "received" => Self::Received,
            "pending" => Self::Pending,
            "sent" => Self::Sent,
            "accepted" => Self::Accepted,
            "consumed" => Self::Consumed,
            "unknown" => Self::Unknown,
            "failed" => Self::Failed,
            "discarded" => Self::Discarded,
            _ => return None,
        })
    }

    /// No harness has it, so it can still change or be dropped.
    pub(crate) fn waits(self) -> bool {
        matches!(self, Self::Received | Self::Pending)
    }

    /// The agent may have it, and has not shown reading it: a Stop can give
    /// it back.
    pub(crate) fn unread(self) -> bool {
        self.waits() || self == Self::Sent
    }

    /// The input reached a state that needs nothing more from the bridge.
    pub(crate) fn is_settled(self) -> bool {
        matches!(
            self,
            Self::Accepted | Self::Consumed | Self::Failed | Self::Discarded
        )
    }
}

/// One recorded input.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct InputRecord {
    pub input_id: String,
    pub chat_id: i64,
    pub message_id: i64,
    pub sender_user_id: i64,
    pub state: InputState,
}

/// The outcome of recording an Inline message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Begin {
    /// First time: send it with this input ID.
    New { input_id: String },
    /// Already recorded (a replayed delivery): do not send it again.
    Seen(InputRecord),
}

/// The stable native input ID for one Inline message. Claude requires UUIDs;
/// a name-based UUID gives a replayed delivery the same ID.
pub(crate) fn input_id(bot_user_id: i64, chat_id: i64, message_id: i64, kind: &str) -> String {
    Uuid::new_v5(
        &Uuid::NAMESPACE_OID,
        format!("inline:{kind}:{bot_user_id}:{chat_id}:{message_id}").as_bytes(),
    )
    .to_string()
}

pub(crate) struct Ledger {
    connection: Mutex<Connection>,
}

impl Ledger {
    pub(crate) fn open(path: &Path) -> rusqlite::Result<Self> {
        Self::from_connection(Connection::open(path)?)
    }

    #[cfg(test)]
    pub(crate) fn in_memory() -> rusqlite::Result<Self> {
        Self::from_connection(Connection::open_in_memory()?)
    }

    fn from_connection(connection: Connection) -> rusqlite::Result<Self> {
        connection.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE IF NOT EXISTS v2_inputs (
                 input_id TEXT PRIMARY KEY,
                 chat_id INTEGER NOT NULL,
                 message_id INTEGER NOT NULL,
                 sender_user_id INTEGER NOT NULL,
                 state TEXT NOT NULL,
                 created_at INTEGER NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS v2_inputs_open ON v2_inputs (state, chat_id);
             CREATE TABLE IF NOT EXISTS v2_threads (
                 chat_id INTEGER PRIMARY KEY,
                 settings TEXT NOT NULL,
                 bound TEXT,
                 updated_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS v2_work_moves (
                 source_chat_id INTEGER PRIMARY KEY,
                 destination_chat_id INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS v2_input_work (
                 input_id TEXT PRIMARY KEY,
                 chat_id INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS v2_outputs (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 random_id INTEGER NOT NULL UNIQUE,
                 chat_id INTEGER NOT NULL,
                 payload TEXT NOT NULL,
                 created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS v2_children (
                 child_chat_id INTEGER PRIMARY KEY,
                 lead_chat_id INTEGER NOT NULL,
                 lead_session_id INTEGER,
                 title TEXT NOT NULL,
                 card_message_id INTEGER,
                 status TEXT,
                 created_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS v2_children_lead ON v2_children (lead_chat_id);
             CREATE TABLE IF NOT EXISTS v2_imports (
                 chat_id INTEGER PRIMARY KEY,
                 session_ref TEXT NOT NULL,
                 agent_session_id INTEGER NOT NULL,
                 state TEXT NOT NULL,
                 seen_at INTEGER,
                 updated_at INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS v2_imports_session ON v2_imports (session_ref);
             CREATE TABLE IF NOT EXISTS v2_lead_events (
                 event_id TEXT PRIMARY KEY,
                 lead_chat_id INTEGER NOT NULL,
                 child_chat_id INTEGER NOT NULL,
                 text TEXT NOT NULL,
                 created_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS v2_defaults (
                 key TEXT PRIMARY KEY,
                 value TEXT NOT NULL,
                 updated_at INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS v2_voice_holds (
                 input_id TEXT PRIMARY KEY,
                 chat_id INTEGER NOT NULL,
                 message_id INTEGER NOT NULL,
                 duration_ms INTEGER,
                 deadline_at INTEGER NOT NULL,
                 state TEXT NOT NULL DEFAULT 'waiting',
                 held TEXT NOT NULL,
                 text TEXT,
                 created_at INTEGER NOT NULL
             );",
        )?;
        Ok(Self {
            connection: Mutex::new(connection),
        })
    }

    /// Records an Inline message as received, unless it already was.
    pub(crate) fn begin(
        &self,
        input_id: &str,
        chat_id: i64,
        message_id: i64,
        sender_user_id: i64,
    ) -> rusqlite::Result<Begin> {
        let connection = self.connection.lock().expect("ledger poisoned");
        if let Some(record) = record(&connection, input_id)? {
            return Ok(Begin::Seen(record));
        }
        let now = now_seconds();
        connection.execute(
            "INSERT INTO v2_inputs (input_id, chat_id, message_id, sender_user_id, state, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            params![
                input_id,
                chat_id,
                message_id,
                sender_user_id,
                InputState::Received.as_str(),
                now
            ],
        )?;
        Ok(Begin::New {
            input_id: input_id.to_owned(),
        })
    }

    /// Forgets a message recorded but never written anywhere, and its command
    /// marked done on arrival, so it can be taken again.
    pub(crate) fn forget(&self, input_id: &str, command_id: &str) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "DELETE FROM v2_inputs WHERE (input_id = ?1 AND state IN (?2, ?3))
             OR (input_id = ?4 AND state = ?5)",
            params![
                input_id,
                InputState::Received.as_str(),
                InputState::Pending.as_str(),
                command_id,
                InputState::Consumed.as_str(),
            ],
        )?;
        Ok(())
    }

    pub(crate) fn set(&self, input_id: &str, state: InputState) -> rusqlite::Result<()> {
        let mut connection = self.connection.lock().expect("ledger poisoned");
        let tx = connection.transaction()?;
        // One that was dropped stays dropped, whoever still has it in hand.
        tx.execute(
            "UPDATE v2_inputs SET state = ?2, updated_at = ?3
             WHERE input_id = ?1 AND state != 'discarded'",
            params![input_id, state.as_str(), now_seconds()],
        )?;
        // A voice input handed to the work stays the hold's to deliver until
        // the work writes it or settles it, in this same transaction: a
        // restart before then delivers it again, one after never does.
        match state {
            InputState::Received | InputState::Pending => {}
            InputState::Failed | InputState::Discarded => {
                tx.execute(
                    "DELETE FROM v2_voice_holds WHERE input_id = ?1
                     AND state IN ('transcript', 'audio', 'follow_up')",
                    [input_id],
                )?;
            }
            InputState::Sent
            | InputState::Accepted
            | InputState::Consumed
            | InputState::Unknown => {
                tx.execute(
                    "DELETE FROM v2_voice_holds WHERE input_id = ?1
                     AND state IN ('transcript', 'follow_up')",
                    [input_id],
                )?;
                // The audio went out: a late transcript still follows it.
                tx.execute(
                    "UPDATE v2_voice_holds SET state = 'late' WHERE input_id = ?1 AND state = 'audio'",
                    [input_id],
                )?;
            }
        }
        tx.commit()
    }

    /// Drops an input unless an agent has it by now. Whether it was dropped.
    pub(crate) fn withdraw(&self, input_id: &str) -> rusqlite::Result<bool> {
        let mut connection = self.connection.lock().expect("ledger poisoned");
        let tx = connection.transaction()?;
        let dropped = tx.execute(
            "UPDATE v2_inputs SET state = 'discarded', updated_at = ?2
             WHERE input_id = ?1 AND state IN ('received', 'pending')",
            params![input_id, now_seconds()],
        )? > 0;
        if dropped {
            tx.execute(
                "DELETE FROM v2_voice_holds WHERE input_id = ?1
                 AND state IN ('transcript', 'audio', 'follow_up')",
                [input_id],
            )?;
        }
        tx.commit()?;
        Ok(dropped)
    }

    pub(crate) fn get(&self, input_id: &str) -> rusqlite::Result<Option<InputRecord>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        record(&connection, input_id)
    }

    /// What a message gave the agent that it has not shown reading yet.
    pub(crate) fn unread(
        &self,
        chat_id: i64,
        message_id: i64,
    ) -> rusqlite::Result<Vec<InputRecord>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection.prepare(
            "SELECT input_id, chat_id, message_id, sender_user_id, state FROM v2_inputs
             WHERE state IN ('received', 'pending', 'sent') AND chat_id = ?1 AND message_id = ?2",
        )?;
        let rows = statement.query_map([chat_id, message_id], row_record)?;
        rows.filter_map(Result::transpose).collect()
    }

    /// Inputs a previous run left without a confirmed outcome.
    pub(crate) fn unresolved(&self) -> rusqlite::Result<Vec<InputRecord>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection.prepare(
            "SELECT input_id, chat_id, message_id, sender_user_id, state FROM v2_inputs
             WHERE state IN ('received', 'pending', 'sent', 'unknown') ORDER BY created_at",
        )?;
        let rows = statement.query_map([], row_record)?;
        rows.filter_map(Result::transpose).collect()
    }

    /// Saves a thread's settings and the composer configuration they last
    /// took, both as JSON.
    pub(crate) fn save_thread(
        &self,
        chat_id: i64,
        settings: &str,
        bound: Option<&str>,
    ) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "INSERT INTO v2_threads (chat_id, settings, bound, updated_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (chat_id) DO UPDATE SET settings = ?2, bound = ?3, updated_at = ?4",
            params![chat_id, settings, bound, now_seconds()],
        )?;
        Ok(())
    }

    /// The agent's default for new threads, such as the permission mode a
    /// person last picked.
    pub(crate) fn default_value(&self, key: &str) -> rusqlite::Result<Option<String>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection
            .query_row(
                "SELECT value FROM v2_defaults WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
    }

    pub(crate) fn save_default_value(&self, key: &str, value: &str) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "INSERT INTO v2_defaults (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?3",
            params![key, value, now_seconds()],
        )?;
        Ok(())
    }

    /// The person whose lasting yes to a tool that acts counts in this
    /// thread. Kept beside the thread's settings and not in them: a subthread
    /// or fork that starts from those settings asks for itself.
    pub(crate) fn thread_yes(&self, chat_id: i64) -> rusqlite::Result<Option<i64>> {
        let user = self.default_value(&thread_yes_key(chat_id))?;
        Ok(user.and_then(|user| user.parse().ok()))
    }

    pub(crate) fn save_thread_yes(&self, chat_id: i64, user_id: i64) -> rusqlite::Result<()> {
        self.save_default_value(&thread_yes_key(chat_id), &user_id.to_string())
    }

    pub(crate) fn forget_thread_yes(&self, chat_id: i64) -> rusqlite::Result<()> {
        self.forget_default_value(&thread_yes_key(chat_id))
    }

    /// Whether Claude Code is in plan mode in this thread. Kept beside the
    /// thread's settings, whose mode comes back once the plan is approved.
    pub(crate) fn thread_plans(&self, chat_id: i64) -> rusqlite::Result<bool> {
        Ok(self.default_value(&thread_plan_key(chat_id))?.is_some())
    }

    pub(crate) fn save_thread_plans(&self, chat_id: i64, plans: bool) -> rusqlite::Result<()> {
        let key = thread_plan_key(chat_id);
        if plans {
            self.save_default_value(&key, "on")
        } else {
            self.forget_default_value(&key)
        }
    }

    /// The work that wrote in this chat to ask something, with `message` or
    /// else last: the answer is its.
    pub(crate) fn asked_in(
        &self,
        chat_id: i64,
        message: Option<i64>,
    ) -> rusqlite::Result<Option<i64>> {
        let work = match message {
            Some(message) => self.default_value(&format!("thread_asked:{chat_id}:{message}"))?,
            None => None,
        };
        let work = match work {
            None => self.default_value(&format!("thread_asked:{chat_id}"))?,
            work => work,
        };
        Ok(work.and_then(|work| work.parse().ok()))
    }

    pub(crate) fn save_asked_in(
        &self,
        chat_id: i64,
        message: i64,
        work: i64,
    ) -> rusqlite::Result<()> {
        let work = work.to_string();
        self.save_default_value(&format!("thread_asked:{chat_id}"), &work)?;
        self.save_default_value(&format!("thread_asked:{chat_id}:{message}"), &work)
    }

    /// Someone stopped, released or cleared this thread, and the agent was
    /// given nothing there since.
    pub(crate) fn halted(&self, chat_id: i64) -> bool {
        let known = self.default_value(&format!("thread_halted:{chat_id}"));
        known.is_ok_and(|known| known.is_some())
    }

    pub(crate) fn set_halted(&self, chat_id: i64, halted: bool) {
        let key = format!("thread_halted:{chat_id}");
        let saved = match halted {
            true => self.save_default_value(&key, "on"),
            false if self.halted(chat_id) => self.forget_default_value(&key),
            false => Ok(()),
        };
        if let Err(error) = saved {
            log::warn!(target: "inline::bridge::v2", "chat={chat_id} stop not written down: {error}");
        }
    }

    /// Whether this thread only answers a side question (`/btw`).
    pub(crate) fn is_aside(&self, chat_id: i64) -> bool {
        let known = self.default_value(&format!("thread_aside:{chat_id}"));
        known.is_ok_and(|known| known.is_some())
    }

    pub(crate) fn save_aside(&self, chat_id: i64) -> rusqlite::Result<()> {
        self.save_default_value(&format!("thread_aside:{chat_id}"), "on")
    }

    /// The work of thread `from`, and its plan mode, goes on in thread `to`.
    pub(crate) fn move_thread_plans(&self, from: i64, to: i64) -> rusqlite::Result<()> {
        if self.thread_plans(from)? {
            self.save_thread_plans(to, true)?;
            self.save_thread_plans(from, false)?;
        }
        Ok(())
    }

    /// `/clear`: the next message starts a session that remembers nothing.
    /// What was said up to the last message that came in here, the `/clear`
    /// itself, isn't given to the agent again. Not up to the highest number: a
    /// thread's first task can carry that of the chat it was started from.
    pub(crate) fn clear_thread(&self, chat_id: i64) -> rusqlite::Result<()> {
        let last: Option<i64> = {
            let connection = self.connection.lock().expect("ledger poisoned");
            let last = "SELECT message_id FROM v2_inputs WHERE chat_id = ?1
                        ORDER BY rowid DESC LIMIT 1";
            connection
                .query_row(last, params![chat_id], |row| row.get(0))
                .optional()?
        };
        let last = last.unwrap_or_default().to_string();
        self.save_default_value(&cleared_at_key(chat_id), &last)?;
        self.forget_default_value(&undo_point_key(chat_id))?;
        self.forget_default_value(&format!("thread_aside:{chat_id}"))?;
        // What starts now knows nothing of them.
        self.await_no_tasks(chat_id);
        self.save_default_value(&starts_empty_key(chat_id), "on")
    }

    /// The message that last cleared this thread, 0 if none did.
    pub(crate) fn cleared_at(&self, chat_id: i64) -> rusqlite::Result<i64> {
        let at = self.default_value(&cleared_at_key(chat_id))?;
        Ok(at.and_then(|at| at.parse().ok()).unwrap_or_default())
    }

    /// Whether no message has reached the agent here since `/clear`.
    pub(crate) fn starts_empty(&self, chat_id: i64) -> rusqlite::Result<bool> {
        Ok(self.default_value(&starts_empty_key(chat_id))?.is_some())
    }

    pub(crate) fn has_started(&self, chat_id: i64) -> rusqlite::Result<()> {
        self.forget_default_value(&starts_empty_key(chat_id))
    }

    /// Where `/undo` takes this thread's session back to: before its latest
    /// turn, as `/undo` hands it to the agent. Kept beside the thread's
    /// settings, as it outlives the session's connection and a restart.
    pub(crate) fn undo_point(&self, chat_id: i64) -> rusqlite::Result<Option<RewindPoint>> {
        let point = self.default_value(&undo_point_key(chat_id))?;
        Ok(point.and_then(|point| serde_json::from_str(&point).ok()))
    }

    pub(crate) fn save_undo_point(
        &self,
        chat_id: i64,
        point: &RewindPoint,
    ) -> rusqlite::Result<()> {
        let point = serde_json::to_string(point).unwrap_or_default();
        self.save_default_value(&undo_point_key(chat_id), &point)
    }

    pub(crate) fn forget_undo_point(&self, chat_id: i64) -> rusqlite::Result<()> {
        self.forget_default_value(&undo_point_key(chat_id))
    }

    /// The last turn of thread `from` is thread `to`'s to undo.
    pub(crate) fn move_undo_point(&self, from: i64, to: i64) -> rusqlite::Result<()> {
        if let Some(point) = self.undo_point(from)? {
            self.save_undo_point(to, &point)?;
            self.forget_undo_point(from)?;
        }
        Ok(())
    }

    /// Thread `chat_id` begins with a copy of session `native`, which its
    /// first message makes.
    pub(crate) fn save_copy_of(&self, chat_id: i64, native: &str) -> rusqlite::Result<()> {
        self.save_default_value(&copy_of_key(chat_id), native)
    }

    pub(crate) fn copy_of(
        &self,
        chat_id: i64,
    ) -> rusqlite::Result<Option<inline_agent_bridge::ProviderSessionId>> {
        let native = self.default_value(&copy_of_key(chat_id))?;
        Ok(native.and_then(|native| inline_agent_bridge::ProviderSessionId::new(native).ok()))
    }

    pub(crate) fn forget_copy_of(&self, chat_id: i64) -> rusqlite::Result<()> {
        self.forget_default_value(&copy_of_key(chat_id))
    }

    /// Whether Codex's session `native` was told Inline's guide.
    pub(crate) fn knows_guide(&self, native: &str) -> bool {
        let known = self.default_value(&format!("session_knows_guide:{native}"));
        known.is_ok_and(|known| known.is_some())
    }

    pub(crate) fn save_knows_guide(&self, native: &str, has_tools: bool) -> rusqlite::Result<()> {
        let known = if has_tools { "on" } else { "no tools" };
        self.save_default_value(&format!("session_knows_guide:{native}"), known)
    }

    /// Whether Codex's session `native` began here, with Inline's tools.
    pub(crate) fn began_with_tools(&self, native: &str) -> bool {
        let known = self.default_value(&format!("session_knows_guide:{native}"));
        known.is_ok_and(|known| known.as_deref() == Some("on"))
    }

    pub(crate) fn forget_default_value(&self, key: &str) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute("DELETE FROM v2_defaults WHERE key = ?1", params![key])?;
        Ok(())
    }

    /// A thread's session was gone, and `now` goes on in its place. Inline
    /// keeps one session per thread and agent and goes on calling it `was`,
    /// by one ID. If the thread had imported the one that is gone, it takes in
    /// what is added to `now` from here on.
    pub(crate) fn save_session_now(
        &self,
        chat_id: i64,
        was: &str,
        now: &str,
        agent_session_id: i64,
    ) -> rusqlite::Result<()> {
        let mut connection = self.connection.lock().expect("ledger poisoned");
        let tx = connection.transaction()?;
        let (key, at) = (format!("{SESSION_NOW}{was}"), now_seconds());
        // The one that is gone may have taken another's place itself.
        tx.execute(
            "UPDATE v2_imports SET session_ref = ?3, agent_session_id = ?4, state = 'ready',
                 seen_at = ?5, updated_at = ?5
             WHERE chat_id = ?1 AND session_ref IN
                 (?2, (SELECT value FROM v2_defaults WHERE key = ?6))",
            params![chat_id, was, now, agent_session_id, at, key],
        )?;
        tx.execute(
            "INSERT INTO v2_defaults (key, value, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT (key) DO UPDATE SET value = ?2, updated_at = ?3",
            params![key, now, at],
        )?;
        tx.commit()
    }

    /// The session that goes on in the place of the one Inline names.
    pub(crate) fn session_now(&self, was: &str) -> rusqlite::Result<Option<String>> {
        self.default_value(&format!("{SESSION_NOW}{was}"))
    }

    /// What Inline calls a session that took another's place.
    pub(crate) fn session_was(&self, now: &str) -> rusqlite::Result<Option<String>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection
            .query_row(
                "SELECT substr(key, length(?1) + 1) FROM v2_defaults
                 WHERE value = ?2 AND substr(key, 1, length(?1)) = ?1",
                params![SESSION_NOW, now],
                |row| row.get(0),
            )
            .optional()
    }

    /// Every saved thread: (chat, settings, composer configuration).
    pub(crate) fn threads(&self) -> rusqlite::Result<Vec<(i64, String, Option<String>)>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement =
            connection.prepare("SELECT chat_id, settings, bound FROM v2_threads")?;
        let rows = statement.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        rows.collect()
    }

    /// Records a thread that imports a native session's history, before Inline
    /// is asked to record the session there. It stays `importing` until every
    /// row is in Inline, so a lost connection or a restart finishes it.
    pub(crate) fn begin_import(&self, chat_id: i64, session_ref: &str) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "INSERT INTO v2_imports (chat_id, session_ref, agent_session_id, state, seen_at, updated_at)
             VALUES (?1, ?2, 0, 'importing', NULL, ?3)
             ON CONFLICT (chat_id) DO UPDATE SET session_ref = ?2, agent_session_id = 0,
                 state = 'importing', updated_at = ?3",
            params![chat_id, session_ref, now_seconds()],
        )?;
        Ok(())
    }

    /// Inline recorded the imported session as this thread's work.
    pub(crate) fn import_connected(
        &self,
        chat_id: i64,
        agent_session_id: i64,
    ) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "UPDATE v2_imports SET agent_session_id = ?2, updated_at = ?3 WHERE chat_id = ?1",
            params![chat_id, agent_session_id, now_seconds()],
        )?;
        Ok(())
    }

    /// The session turned out to belong to another thread.
    pub(crate) fn forget_import(&self, chat_id: i64) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "DELETE FROM v2_imports WHERE chat_id = ?1",
            params![chat_id],
        )?;
        Ok(())
    }

    /// The import caught up with the native session as it stood at `seen_at`
    /// (its last update, Unix seconds).
    pub(crate) fn imported(&self, chat_id: i64, seen_at: Option<i64>) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "UPDATE v2_imports SET state = 'ready', seen_at = COALESCE(?2, seen_at), updated_at = ?3
             WHERE chat_id = ?1",
            params![chat_id, seen_at, now_seconds()],
        )?;
        Ok(())
    }

    pub(crate) fn import_of(&self, chat_id: i64) -> rusqlite::Result<Option<ImportRecord>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection
            .query_row(
                "SELECT chat_id, session_ref, agent_session_id, state, seen_at FROM v2_imports
                 WHERE chat_id = ?1",
                params![chat_id],
                import_record,
            )
            .optional()
    }

    /// The thread that imported this native session, if any.
    pub(crate) fn import_by_session(
        &self,
        session_ref: &str,
    ) -> rusqlite::Result<Option<ImportRecord>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection
            .query_row(
                "SELECT chat_id, session_ref, agent_session_id, state, seen_at FROM v2_imports
                 WHERE session_ref = ?1 ORDER BY updated_at DESC LIMIT 1",
                params![session_ref],
                import_record,
            )
            .optional()
    }

    pub(crate) fn imports(&self) -> rusqlite::Result<Vec<ImportRecord>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection.prepare(
            "SELECT chat_id, session_ref, agent_session_id, state, seen_at FROM v2_imports",
        )?;
        let rows = statement.query_map([], import_record)?;
        rows.collect()
    }

    /// Retain a work's choices in its destination before asking Inline to move it.
    /// The source remains intact, including when the operation creates a fork.
    pub(crate) fn copy_thread(&self, from: i64, to: i64) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "INSERT INTO v2_threads (chat_id, settings, bound, updated_at)
             SELECT ?2, settings, bound, ?3 FROM v2_threads WHERE chat_id = ?1
             ON CONFLICT (chat_id) DO UPDATE SET settings = excluded.settings,
                 bound = excluded.bound, updated_at = excluded.updated_at",
            params![from, to, now_seconds()],
        )?;
        Ok(())
    }

    /// Canonical work routing changes; input records keep their physical message chat.
    pub(crate) fn move_thread(&self, from: i64, to: i64) -> rusqlite::Result<()> {
        self.copy_thread(from, to)?;
        let mut connection = self.connection.lock().expect("ledger poisoned");
        let tx = connection.transaction()?;
        tx.execute(
            "INSERT INTO v2_input_work (input_id, chat_id)
                    SELECT input_id, ?2 FROM v2_inputs WHERE chat_id = ?1
                    ON CONFLICT (input_id) DO NOTHING",
            params![from, to],
        )?;
        tx.execute(
            "UPDATE v2_input_work SET chat_id = ?2 WHERE chat_id = ?1",
            params![from, to],
        )?;
        tx.execute(
            "UPDATE v2_work_moves SET destination_chat_id = ?2 WHERE destination_chat_id = ?1",
            params![from, to],
        )?;
        tx.execute(
            "INSERT INTO v2_work_moves (source_chat_id, destination_chat_id) VALUES (?1, ?2)
                    ON CONFLICT (source_chat_id) DO UPDATE SET destination_chat_id = ?2",
            params![from, to],
        )?;
        tx.execute(
            "UPDATE OR REPLACE v2_imports SET chat_id = ?2 WHERE chat_id = ?1",
            params![from, to],
        )?;
        tx.execute(
            "UPDATE v2_outputs SET chat_id = ?2 WHERE chat_id = ?1",
            params![from, to],
        )?;
        // What it asked elsewhere is answered where it is now.
        tx.execute(
            "UPDATE v2_defaults SET value = ?2 WHERE key LIKE 'thread_asked:%' AND value = ?1",
            params![from.to_string(), to.to_string()],
        )?;
        tx.commit()
    }

    /// The work of another chat took this message.
    pub(crate) fn save_input_work(&self, input_id: &str, chat_id: i64) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "INSERT INTO v2_input_work (input_id, chat_id) VALUES (?1, ?2)
                    ON CONFLICT (input_id) DO UPDATE SET chat_id = ?2",
            params![input_id, chat_id],
        )?;
        Ok(())
    }

    pub(crate) fn input_work(&self, input_id: &str, physical_chat: i64) -> rusqlite::Result<i64> {
        let connection = self.connection.lock().expect("ledger poisoned");
        Ok(connection
            .query_row(
                "SELECT chat_id FROM v2_input_work WHERE input_id = ?1",
                [input_id],
                |row| row.get(0),
            )
            .optional()?
            .unwrap_or(physical_chat))
    }

    pub(crate) fn forget_move(&self, chat_id: i64) -> rusqlite::Result<()> {
        self.connection.lock().expect("ledger poisoned").execute(
            "DELETE FROM v2_work_moves WHERE source_chat_id = ?1",
            [chat_id],
        )?;
        Ok(())
    }

    pub(crate) fn moves(&self) -> rusqlite::Result<Vec<(i64, i64)>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement =
            connection.prepare("SELECT source_chat_id, destination_chat_id FROM v2_work_moves")?;
        statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect()
    }

    pub(crate) fn save_output(
        &self,
        chat_id: i64,
        random_id: i64,
        payload: &str,
    ) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute("INSERT INTO v2_outputs (random_id, chat_id, payload, created_at) VALUES (?1, ?2, ?3, ?4)
            ON CONFLICT (random_id) DO UPDATE SET chat_id = ?2, payload = ?3", params![random_id, chat_id, payload, now_seconds()])?;
        Ok(())
    }

    pub(crate) fn outputs(&self, chat_id: i64) -> rusqlite::Result<Vec<String>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement =
            connection.prepare("SELECT payload FROM v2_outputs WHERE chat_id = ?1 ORDER BY id")?;
        statement.query_map([chat_id], |row| row.get(0))?.collect()
    }

    pub(crate) fn output_chats(&self) -> rusqlite::Result<Vec<i64>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection.prepare("SELECT DISTINCT chat_id FROM v2_outputs")?;
        statement.query_map([], |row| row.get(0))?.collect()
    }

    pub(crate) fn remove_output(&self, random_id: i64) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute("DELETE FROM v2_outputs WHERE random_id = ?1", [random_id])?;
        Ok(())
    }

    /// A task subthread the DM's lead started.
    pub(crate) fn add_child(
        &self,
        child_chat_id: i64,
        child: &ChildRecord,
    ) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "INSERT INTO v2_children (child_chat_id, lead_chat_id, lead_session_id, title, card_message_id, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT (child_chat_id) DO UPDATE SET lead_chat_id = ?2, lead_session_id = ?3, title = ?4, card_message_id = ?5, status = ?6",
            params![
                child_chat_id,
                child.lead_chat_id,
                child.lead_session_id,
                child.title,
                child.card_message_id,
                child.status,
                now_seconds()
            ],
        )?;
        Ok(())
    }

    /// The lead a task subthread reports to, if it is one.
    pub(crate) fn child(&self, child_chat_id: i64) -> rusqlite::Result<Option<ChildRecord>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection
            .query_row(
                "SELECT lead_chat_id, lead_session_id, title, card_message_id, status FROM v2_children WHERE child_chat_id = ?1",
                [child_chat_id],
                row_child,
            )
            .optional()
    }

    /// A lead's task subthreads, newest first.
    pub(crate) fn children(&self, lead_chat_id: i64) -> rusqlite::Result<Vec<(i64, ChildRecord)>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection.prepare(
            "SELECT lead_chat_id, lead_session_id, title, card_message_id, status, child_chat_id
             FROM v2_children WHERE lead_chat_id = ?1 ORDER BY created_at DESC, child_chat_id DESC",
        )?;
        statement
            .query_map([lead_chat_id], |row| Ok((row.get(5)?, row_child(row)?)))?
            .collect()
    }

    /// Tasks whose lead's direction was still running.
    pub(crate) fn running_children(&self) -> rusqlite::Result<Vec<i64>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection.prepare(
            "SELECT child_chat_id FROM v2_children WHERE status = ?1 ORDER BY child_chat_id",
        )?;
        statement
            .query_map([super::lead::DIRECTED], |row| row.get(0))?
            .collect()
    }

    /// A lead waits for this task, or stops waiting for it.
    pub(crate) fn set_awaited(&self, child_chat_id: i64, awaited: Option<Awaited>) {
        let key = format!("{TASK_AWAITED}{child_chat_id}");
        let saved = match awaited {
            Some(Awaited::Works) => self.save_default_value(&key, "works"),
            Some(Awaited::Over) => self.save_default_value(&key, "over"),
            None => self.forget_default_value(&key),
        };
        if let Err(error) = saved {
            log::warn!(target: "inline::bridge::v2", "chat={child_chat_id} task not written down: {error}");
        }
    }

    pub(crate) fn awaited(&self, child_chat_id: i64) -> Option<Awaited> {
        let known = self.default_value(&format!("{TASK_AWAITED}{child_chat_id}"));
        known.ok()?.map(|known| Awaited::saved(&known))
    }

    /// The tasks this lead waits for: (thread, status, whether it is over).
    fn awaited_tasks(
        &self,
        lead_chat_id: i64,
    ) -> rusqlite::Result<Vec<(i64, Option<String>, Awaited)>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection.prepare(
            "SELECT child_chat_id, status, value FROM v2_children
             JOIN v2_defaults ON key = ?2 || child_chat_id WHERE lead_chat_id = ?1",
        )?;
        statement
            .query_map(params![lead_chat_id, TASK_AWAITED], |row| {
                let awaited: String = row.get(2)?;
                Ok((row.get(0)?, row.get(1)?, Awaited::saved(&awaited)))
            })?
            .collect()
    }

    /// Whether every task this lead waits for is over, and it hasn't heard
    /// from them all. Never after someone stopped it.
    pub(crate) fn tasks_over(&self, lead_chat_id: i64) -> bool {
        let tasks = self.awaited_tasks(lead_chat_id).unwrap_or_default();
        !tasks.is_empty()
            && tasks.iter().all(|(_, _, it)| *it == Awaited::Over)
            && !self.halted(lead_chat_id)
    }

    /// The lead goes on with the next message, not by itself: what its tasks
    /// report goes with that.
    pub(crate) fn await_no_tasks(&self, lead_chat_id: i64) {
        for (child, _, _) in self.awaited_tasks(lead_chat_id).unwrap_or_default() {
            self.set_awaited(child, None);
        }
    }

    /// The lead heard from `tasks`. With a person's message it also stops
    /// waiting for those that do nothing until someone writes to them.
    pub(crate) fn heard_from_tasks(&self, lead_chat_id: i64, tasks: &[i64], person: bool) {
        for (child, status, awaited) in self.awaited_tasks(lead_chat_id).unwrap_or_default() {
            let done = match awaited {
                Awaited::Over => tasks.contains(&child),
                Awaited::Works => person && status.as_deref() != Some(super::lead::DIRECTED),
            };
            if done {
                self.set_awaited(child, None);
            }
        }
    }

    /// A task goes on in another thread.
    pub(crate) fn move_child(&self, from: i64, to: i64) -> rusqlite::Result<()> {
        {
            let connection = self.connection.lock().expect("ledger poisoned");
            connection.execute(
                "UPDATE OR REPLACE v2_children SET child_chat_id = ?2 WHERE child_chat_id = ?1",
                params![from, to],
            )?;
        }
        if let Some(awaited) = self.awaited(from) {
            self.set_awaited(from, None);
            self.set_awaited(to, Some(awaited));
        }
        let shows = self.task_card(from)?;
        self.save_task_card(from, None)?;
        match shows {
            Some(shows) => self.save_task_card(to, Some(&shows)),
            None => Ok(()),
        }
    }

    /// What waits in this thread for the agent to be signed in again.
    pub(crate) fn signed_out(&self, chat_id: i64) -> rusqlite::Result<Option<SignedOut>> {
        let kept = self.default_value(&format!("{THREAD_SIGNED_OUT}{chat_id}"))?;
        Ok(kept.and_then(|kept| serde_json::from_str(&kept).ok()))
    }

    pub(crate) fn save_signed_out(
        &self,
        chat_id: i64,
        signed_out: Option<&SignedOut>,
    ) -> rusqlite::Result<()> {
        let key = format!("{THREAD_SIGNED_OUT}{chat_id}");
        match signed_out.and_then(|signed_out| serde_json::to_string(signed_out).ok()) {
            Some(signed_out) => self.save_default_value(&key, &signed_out),
            None => self.forget_default_value(&key),
        }
    }

    pub(crate) fn chats_signed_out(&self) -> rusqlite::Result<Vec<i64>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection
            .prepare("SELECT key FROM v2_defaults WHERE key LIKE 'thread_signed_out:%'")?;
        let keys = statement.query_map([], |row| row.get::<_, String>(0))?;
        let keys = keys.collect::<rusqlite::Result<Vec<_>>>()?;
        let chats = keys
            .iter()
            .map(|key| key.trim_start_matches(THREAD_SIGNED_OUT));
        Ok(chats.filter_map(|chat| chat.parse().ok()).collect())
    }

    /// The lines that say a message waits, which a stopped bridge left.
    pub(crate) fn waiting_lines(&self, chat_id: i64) -> rusqlite::Result<WaitingLines> {
        let kept = self.default_value(&format!("{THREAD_WAITS}{chat_id}"))?;
        Ok(kept
            .and_then(|kept| serde_json::from_str(&kept).ok())
            .unwrap_or_default())
    }

    pub(crate) fn save_waiting_lines(
        &self,
        chat_id: i64,
        lines: &WaitingLines,
    ) -> rusqlite::Result<()> {
        let key = format!("{THREAD_WAITS}{chat_id}");
        match serde_json::to_string(lines) {
            Ok(kept) if *lines != WaitingLines::default() => self.save_default_value(&key, &kept),
            _ => self.forget_default_value(&key),
        }
    }

    /// What a task's card says while that is not its status: the task runs
    /// or waits, or the card's last edit did not get through.
    pub(crate) fn task_card(&self, child_chat_id: i64) -> rusqlite::Result<Option<String>> {
        self.default_value(&task_card_key(child_chat_id))
    }

    pub(crate) fn save_task_card(
        &self,
        child_chat_id: i64,
        shows: Option<&str>,
    ) -> rusqlite::Result<()> {
        let key = task_card_key(child_chat_id);
        match shows {
            Some(shows) => self.save_default_value(&key, shows),
            None => self.forget_default_value(&key),
        }
    }

    /// The tasks whose cards say something else than their status.
    pub(crate) fn task_cards(&self) -> rusqlite::Result<Vec<i64>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement =
            connection.prepare("SELECT key FROM v2_defaults WHERE key LIKE 'task_card:%'")?;
        let keys = statement.query_map([], |row| row.get::<_, String>(0))?;
        keys.map(|key| Ok(key?.trim_start_matches(TASK_CARD).parse().ok()))
            .filter_map(Result::transpose)
            .collect()
    }

    pub(crate) fn set_child_status(
        &self,
        child_chat_id: i64,
        status: &str,
    ) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "UPDATE v2_children SET status = ?2 WHERE child_chat_id = ?1",
            params![child_chat_id, status],
        )?;
        Ok(())
    }

    /// A task's report for its lead, kept until the lead's input records it.
    pub(crate) fn add_lead_event(&self, event: &LeadEventRecord) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "INSERT INTO v2_lead_events (event_id, lead_chat_id, child_chat_id, text, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (event_id) DO NOTHING",
            params![
                event.event_id,
                event.lead_chat_id,
                event.child_chat_id,
                event.text,
                now_seconds()
            ],
        )?;
        Ok(())
    }

    /// Reports no lead input took yet, oldest first.
    pub(crate) fn lead_events(&self) -> rusqlite::Result<Vec<LeadEventRecord>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection.prepare(
            "SELECT event_id, lead_chat_id, child_chat_id, text FROM v2_lead_events
             ORDER BY created_at, rowid",
        )?;
        statement
            .query_map([], |row| {
                Ok(LeadEventRecord {
                    event_id: row.get(0)?,
                    lead_chat_id: row.get(1)?,
                    child_chat_id: row.get(2)?,
                    text: row.get(3)?,
                })
            })?
            .collect()
    }

    /// The lead's harness took the report.
    pub(crate) fn remove_lead_event(&self, event_id: &str) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute("DELETE FROM v2_lead_events WHERE event_id = ?1", [event_id])?;
        Ok(())
    }

    /// Holds a recorded voice message until its transcript arrives: the
    /// input becomes `pending` and its hold is saved, in one transaction.
    pub(crate) fn hold_voice(&self, hold: &VoiceHoldRecord) -> rusqlite::Result<()> {
        let mut connection = self.connection.lock().expect("ledger poisoned");
        let tx = connection.transaction()?;
        tx.execute(
            "UPDATE v2_inputs SET state = ?2, updated_at = ?3 WHERE input_id = ?1",
            params![hold.input_id, InputState::Pending.as_str(), now_seconds()],
        )?;
        insert_voice_hold(&tx, hold)?;
        tx.commit()
    }

    /// Every saved voice hold, oldest first.
    pub(crate) fn voice_holds(&self) -> rusqlite::Result<Vec<VoiceHoldRecord>> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let mut statement = connection.prepare(
            "SELECT input_id, chat_id, message_id, duration_ms, deadline_at, state, held, text
             FROM v2_voice_holds ORDER BY created_at, rowid",
        )?;
        statement
            .query_map([], |row| {
                let state: String = row.get(5)?;
                Ok(VoiceHoldRecord {
                    input_id: row.get(0)?,
                    chat_id: row.get(1)?,
                    message_id: row.get(2)?,
                    duration_ms: row.get(3)?,
                    deadline_at_ms: row.get(4)?,
                    state: VoiceHoldState::parse(&state).unwrap_or(VoiceHoldState::Waiting),
                    held: row.get(6)?,
                    text: row.get(7)?,
                })
            })?
            .collect()
    }

    /// A waiting voice message goes to the work: with its transcript as
    /// `text`, or with its audio when `text` is `None`. The hold keeps it
    /// until the work writes it ([`Self::set`]). False when it no longer
    /// waits (stopped, or already going).
    pub(crate) fn voice_handoff(
        &self,
        input_id: &str,
        text: Option<&str>,
    ) -> rusqlite::Result<bool> {
        let connection = self.connection.lock().expect("ledger poisoned");
        let state = if text.is_some() {
            VoiceHoldState::Transcript
        } else {
            VoiceHoldState::Audio
        };
        // `audio`: its audio never reached the work before a restart, so it
        // waited again.
        let changed = connection.execute(
            "UPDATE v2_voice_holds SET state = ?2, text = ?3
             WHERE input_id = ?1 AND state IN ('waiting', 'audio')",
            params![input_id, state.as_str(), text],
        )?;
        Ok(changed > 0)
    }

    /// A late transcript becomes its own input, recorded with its own hold
    /// in one transaction, which ends the audio's hold once the work wrote
    /// the audio. False when it was taken already or the audio's hold is
    /// gone (stopped, or the audio failed).
    pub(crate) fn voice_follow_up(
        &self,
        audio_input_id: &str,
        follow_up: &VoiceHoldRecord,
        sender_user_id: i64,
    ) -> rusqlite::Result<bool> {
        let mut connection = self.connection.lock().expect("ledger poisoned");
        let tx = connection.transaction()?;
        let audio_held = tx
            .query_row(
                "SELECT 1 FROM v2_voice_holds WHERE input_id = ?1 AND state IN ('audio', 'late')",
                [audio_input_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        let taken = record(&tx, &follow_up.input_id)?.is_some();
        if audio_held && !taken {
            let now = now_seconds();
            tx.execute(
                "INSERT INTO v2_inputs (input_id, chat_id, message_id, sender_user_id, state, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
                params![
                    follow_up.input_id,
                    follow_up.chat_id,
                    follow_up.message_id,
                    sender_user_id,
                    InputState::Received.as_str(),
                    now
                ],
            )?;
            insert_voice_hold(&tx, follow_up)?;
        }
        // An audio the work has not written yet keeps its hold, so a restart
        // still delivers it.
        tx.execute(
            "DELETE FROM v2_voice_holds WHERE input_id = ?1 AND state = 'late'",
            [audio_input_id],
        )?;
        tx.commit()?;
        Ok(audio_held && !taken)
    }

    pub(crate) fn remove_voice_hold(&self, input_id: &str) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute("DELETE FROM v2_voice_holds WHERE input_id = ?1", [input_id])?;
        Ok(())
    }

    /// A late transcript's window ended. An audio the work has not written
    /// yet keeps its hold, so a restart still delivers it.
    pub(crate) fn end_voice_window(&self, input_id: &str) -> rusqlite::Result<()> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "DELETE FROM v2_voice_holds WHERE input_id = ?1 AND state = 'late'",
            [input_id],
        )?;
        Ok(())
    }

    /// Drops settled records older than `max_age_secs`.
    pub(crate) fn prune(&self, max_age_secs: i64) -> rusqlite::Result<usize> {
        let connection = self.connection.lock().expect("ledger poisoned");
        connection.execute(
            "DELETE FROM v2_inputs WHERE state IN ('accepted', 'consumed', 'failed', 'discarded')
             AND updated_at < ?1",
            params![now_seconds() - max_age_secs],
        )
    }
}

/// A task its lead waits for, before it goes on by itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Awaited {
    /// What the lead gave it is not over.
    Works,
    /// It is, and the lead hasn't heard yet.
    Over,
}

impl Awaited {
    fn saved(saved: &str) -> Self {
        match saved {
            "over" => Self::Over,
            _ => Self::Works,
        }
    }
}

const TASK_AWAITED: &str = "task_awaited:";

/// A task subthread and the lead it reports to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ChildRecord {
    pub lead_chat_id: i64,
    /// The lead's work in Inline, the child's parent session.
    pub lead_session_id: Option<i64>,
    pub title: String,
    /// The lead's status card for this task.
    pub card_message_id: Option<i64>,
    /// The task's last reported status.
    pub status: Option<String>,
}

fn row_child(row: &rusqlite::Row<'_>) -> rusqlite::Result<ChildRecord> {
    Ok(ChildRecord {
        lead_chat_id: row.get(0)?,
        lead_session_id: row.get(1)?,
        title: row.get(2)?,
        card_message_id: row.get(3)?,
        status: row.get(4)?,
    })
}

fn insert_voice_hold(connection: &Connection, hold: &VoiceHoldRecord) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT INTO v2_voice_holds (input_id, chat_id, message_id, duration_ms, deadline_at, state, held, text, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT (input_id) DO NOTHING",
        params![
            hold.input_id,
            hold.chat_id,
            hold.message_id,
            hold.duration_ms,
            hold.deadline_at_ms,
            hold.state.as_str(),
            hold.held,
            hold.text,
            now_seconds()
        ],
    )?;
    Ok(())
}

/// Where a voice hold stands (`runtime/voice.rs`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum VoiceHoldState {
    /// Waiting for the transcript or the deadline.
    Waiting,
    /// Going to the work with its transcript; the hold ends once the work
    /// writes it.
    Transcript,
    /// Going to the work with its audio; `Late` once the work writes it.
    Audio,
    /// The audio went out; a late transcript still follows it.
    Late,
    /// A late transcript's own input, keyed by its ID, going to the work;
    /// the hold ends once the work writes it.
    FollowUp,
}

impl VoiceHoldState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Waiting => "waiting",
            Self::Transcript => "transcript",
            Self::Audio => "audio",
            Self::Late => "late",
            Self::FollowUp => "follow_up",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "waiting" => Self::Waiting,
            "transcript" => Self::Transcript,
            "audio" => Self::Audio,
            "late" => Self::Late,
            "follow_up" => Self::FollowUp,
            _ => return None,
        })
    }
}

/// A voice message waiting for Inline's transcript, or going to the work
/// once it stopped waiting (`runtime/voice.rs`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VoiceHoldRecord {
    pub input_id: String,
    pub chat_id: i64,
    pub message_id: i64,
    pub duration_ms: Option<i64>,
    /// Unix milliseconds: past it, the audio goes out without a transcript.
    pub deadline_at_ms: i64,
    pub state: VoiceHoldState,
    /// The held input and its routing, as JSON.
    pub held: String,
    /// The input's text once known: the transcript, or the follow-up.
    pub text: Option<String>,
}

/// A task's report waiting for its lead.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LeadEventRecord {
    pub event_id: String,
    pub lead_chat_id: i64,
    pub child_chat_id: i64,
    pub text: String,
}

fn record(connection: &Connection, input_id: &str) -> rusqlite::Result<Option<InputRecord>> {
    connection
        .query_row(
            "SELECT input_id, chat_id, message_id, sender_user_id, state FROM v2_inputs WHERE input_id = ?1",
            params![input_id],
            row_record,
        )
        .optional()
        .map(Option::flatten)
}

fn row_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<InputRecord>> {
    let state: String = row.get(4)?;
    Ok(InputState::parse(&state).map(|state| InputRecord {
        input_id: row.get(0).unwrap_or_default(),
        chat_id: row.get(1).unwrap_or_default(),
        message_id: row.get(2).unwrap_or_default(),
        sender_user_id: row.get(3).unwrap_or_default(),
        state,
    }))
}

/// A thread that imported a native session (see [`Ledger::begin_import`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ImportRecord {
    pub chat_id: i64,
    pub session_ref: String,
    /// Inline's ID for the session, once it recorded it here.
    pub agent_session_id: Option<i64>,
    /// Every row of the first import is in Inline.
    pub ready: bool,
    /// The native session's last update the thread caught up with.
    pub seen_at: Option<i64>,
}

fn import_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<ImportRecord> {
    Ok(ImportRecord {
        chat_id: row.get(0)?,
        session_ref: row.get(1)?,
        agent_session_id: Some(row.get::<_, i64>(2)?).filter(|id| *id > 0),
        ready: row.get::<_, String>(3)? == "ready",
        seen_at: row.get(4)?,
    })
}

fn now_seconds() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or_default()
}

/// Before the name Inline has for a session, in the key of the one that took
/// its place.
const SESSION_NOW: &str = "session_now:";

fn thread_yes_key(chat_id: i64) -> String {
    format!("thread_yes:{chat_id}")
}

fn cleared_at_key(chat_id: i64) -> String {
    format!("thread_cleared_at:{chat_id}")
}

fn starts_empty_key(chat_id: i64) -> String {
    format!("thread_starts_empty:{chat_id}")
}

const THREAD_WAITS: &str = "thread_waits:";
const THREAD_SIGNED_OUT: &str = "thread_signed_out:";

const TASK_CARD: &str = "task_card:";

fn task_card_key(child_chat_id: i64) -> String {
    format!("{TASK_CARD}{child_chat_id}")
}

fn copy_of_key(chat_id: i64) -> String {
    format!("thread_copy_of:{chat_id}")
}

fn undo_point_key(chat_id: i64) -> String {
    format!("thread_undo:{chat_id}")
}

fn thread_plan_key(chat_id: i64) -> String {
    format!("thread_plan:{chat_id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_replayed_delivery_is_seen_not_resent() {
        let ledger = Ledger::in_memory().unwrap();
        let id = input_id(9, 5, 10, "direct");
        assert_eq!(id, input_id(9, 5, 10, "direct"));
        assert!(Uuid::parse_str(&id).is_ok());
        assert_eq!(
            ledger.begin(&id, 5, 10, 7).unwrap(),
            Begin::New {
                input_id: id.clone()
            }
        );
        ledger.set(&id, InputState::Sent).unwrap();
        let Begin::Seen(record) = ledger.begin(&id, 5, 10, 7).unwrap() else {
            panic!("seen");
        };
        assert_eq!(record.state, InputState::Sent);
        assert_eq!(ledger.unresolved().unwrap().len(), 1);
        ledger.set(&id, InputState::Consumed).unwrap();
        assert!(ledger.unresolved().unwrap().is_empty());
    }

    #[test]
    fn an_import_finishes_after_a_restart_and_follows_a_move() {
        let ledger = Ledger::in_memory().unwrap();
        ledger.begin_import(10, "s-1").unwrap();
        let record = ledger.import_of(10).unwrap().unwrap();
        assert!(
            !record.ready,
            "a started import is finished after a restart"
        );
        assert_eq!(record.agent_session_id, None, "Inline has not been asked");
        ledger.import_connected(10, 7).unwrap();
        let record = ledger.import_of(10).unwrap().unwrap();
        assert_eq!(record.agent_session_id, Some(7));
        assert!(!record.ready);
        ledger.imported(10, Some(500)).unwrap();
        let record = ledger.import_by_session("s-1").unwrap().unwrap();
        assert!(record.ready);
        assert_eq!(record.seen_at, Some(500));
        ledger.imported(10, None).unwrap();
        assert_eq!(ledger.import_of(10).unwrap().unwrap().seen_at, Some(500));
        ledger.move_thread(10, 11).unwrap();
        assert!(ledger.import_of(10).unwrap().is_none());
        assert_eq!(ledger.import_of(11).unwrap().unwrap().session_ref, "s-1");
        assert_eq!(ledger.imports().unwrap().len(), 1);
    }

    /// A gone session's import goes on in the next one, also when that one is
    /// gone later. A thread that carries another session's import keeps it.
    #[test]
    fn an_import_follows_the_session_that_takes_its_place() {
        let ledger = Ledger::in_memory().unwrap();
        for chat in [10, 11] {
            ledger.begin_import(chat, "s-1").unwrap();
        }
        for next in ["s-2", "s-3"] {
            ledger.save_session_now(10, "s-1", next, 7).unwrap();
            assert_eq!(ledger.session_now("s-1").unwrap().as_deref(), Some(next));
            assert_eq!(ledger.session_was(next).unwrap().as_deref(), Some("s-1"));
            let record = ledger.import_of(10).unwrap().unwrap();
            assert_eq!(record.session_ref, next);
            assert_eq!(record.agent_session_id, Some(7));
            assert!(record.ready);
        }
        ledger.save_session_now(11, "fork-1", "fork-2", 8).unwrap();
        let other = ledger.import_of(11).unwrap().unwrap();
        assert_eq!(other.session_ref, "s-1");
        assert!(!other.ready);
    }

    #[test]
    fn thread_settings_survive_reopening() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ledger.sqlite");
        {
            let ledger = Ledger::open(&path).unwrap();
            ledger
                .save_thread(7, r#"{"permission_mode":"plan"}"#, None)
                .unwrap();
            ledger
                .save_thread(7, r#"{"permission_mode":"default"}"#, Some(r#"["m",null]"#))
                .unwrap();
        }
        let ledger = Ledger::open(&path).unwrap();
        assert_eq!(
            ledger.threads().unwrap(),
            vec![(
                7,
                r#"{"permission_mode":"default"}"#.to_owned(),
                Some(r#"["m",null]"#.to_owned())
            )]
        );
    }

    #[test]
    fn a_lasting_yes_stays_with_its_own_thread() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ledger.sqlite");
        {
            let ledger = Ledger::open(&path).unwrap();
            ledger.save_thread(7, "{}", None).unwrap();
            ledger.save_thread_yes(7, 42).unwrap();
        }
        let ledger = Ledger::open(&path).unwrap();
        assert_eq!(ledger.thread_yes(7).unwrap(), Some(42));
        // Neither a fork nor the thread its work moves to takes it along.
        ledger.copy_thread(7, 8).unwrap();
        ledger.move_thread(7, 9).unwrap();
        assert_eq!(ledger.thread_yes(8).unwrap(), None);
        assert_eq!(ledger.thread_yes(9).unwrap(), None);
        ledger.forget_thread_yes(7).unwrap();
        assert_eq!(ledger.thread_yes(7).unwrap(), None);
    }

    /// `/clear` counts from the message that asked for it.
    #[test]
    fn a_cleared_thread_starts_empty_until_it_has_a_message() {
        let ledger = Ledger::in_memory().unwrap();
        assert!(!ledger.starts_empty(7).unwrap());
        assert_eq!(ledger.cleared_at(7).unwrap(), 0);
        // Started by message 900 of another chat, and then written in here.
        for (id, message) in [("new", 900), ("first", 3), ("clear", 5)] {
            ledger.begin(id, 7, message, 1).unwrap();
        }
        ledger.begin("elsewhere", 8, 40, 1).unwrap();
        ledger.clear_thread(7).unwrap();
        assert!(ledger.starts_empty(7).unwrap() && !ledger.starts_empty(8).unwrap());
        ledger.has_started(7).unwrap();
        assert!(!ledger.starts_empty(7).unwrap());
        assert_eq!(ledger.cleared_at(7).unwrap(), 5);
    }

    #[test]
    fn plan_mode_goes_where_the_work_goes() {
        let dir = tempfile::tempdir().unwrap();
        let ledger = Ledger::open(&dir.path().join("ledger.sqlite")).unwrap();
        ledger.move_thread_plans(7, 8).unwrap();
        assert!(!ledger.thread_plans(8).unwrap());
        ledger.save_thread_plans(7, true).unwrap();
        ledger.move_thread_plans(7, 8).unwrap();
        assert!(ledger.thread_plans(8).unwrap());
        assert!(!ledger.thread_plans(7).unwrap());
        ledger.save_thread_plans(8, false).unwrap();
        assert!(!ledger.thread_plans(8).unwrap());
    }

    #[test]
    fn agent_defaults_survive_reopening() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ledger.sqlite");
        {
            let ledger = Ledger::open(&path).unwrap();
            assert_eq!(ledger.default_value("permission_mode").unwrap(), None);
            ledger
                .save_default_value("permission_mode", "auto")
                .unwrap();
            ledger
                .save_default_value("permission_mode", "bypassPermissions")
                .unwrap();
        }
        let ledger = Ledger::open(&path).unwrap();
        assert_eq!(
            ledger.default_value("permission_mode").unwrap().as_deref(),
            Some("bypassPermissions")
        );
    }

    #[test]
    fn pending_outputs_and_moved_choices_survive_reopening_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ledger.sqlite");
        {
            let ledger = Ledger::open(&path).unwrap();
            ledger.save_thread(7, "plan", Some("bound-model")).unwrap();
            ledger.begin("original-message", 7, 42, 9).unwrap();
            ledger.set("original-message", InputState::Unknown).unwrap();
            // Random IDs sort in the opposite direction from publication order.
            ledger
                .save_output(7, 90, "final body and target 7")
                .unwrap();
            ledger.save_output(7, 10, "open card").unwrap();
            ledger
                .save_output(7, 10, "closed card with the same ID")
                .unwrap();
            ledger.move_thread(7, 8).unwrap();
            ledger.move_thread(8, 11).unwrap();
        }
        let ledger = Ledger::open(&path).unwrap();
        assert_eq!(
            ledger.outputs(11).unwrap(),
            vec!["final body and target 7", "closed card with the same ID"]
        );
        let choices = ledger.threads().unwrap();
        for chat in [7, 8, 11] {
            assert!(choices.contains(&(chat, "plan".into(), Some("bound-model".into()))));
        }
        assert!(ledger.moves().unwrap().contains(&(7, 11)));
        assert_eq!(ledger.get("original-message").unwrap().unwrap().chat_id, 7);
        ledger.forget_move(7).unwrap();
        ledger.begin("new-source-work", 7, 43, 9).unwrap();
        assert_eq!(ledger.input_work("original-message", 7).unwrap(), 11);
        assert_eq!(ledger.input_work("new-source-work", 7).unwrap(), 7);
        ledger.remove_output(90).unwrap();
        assert_eq!(
            ledger.outputs(11).unwrap(),
            vec!["closed card with the same ID"]
        );
    }

    #[test]
    fn a_voice_hold_survives_reopening_and_keeps_its_input_pending() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ledger.sqlite");
        let hold = VoiceHoldRecord {
            input_id: "voice".to_owned(),
            chat_id: 5,
            message_id: 10,
            duration_ms: Some(42_000),
            deadline_at_ms: 1_700_000_036_000,
            state: VoiceHoldState::Waiting,
            held: r#"{"input":{}}"#.to_owned(),
            text: None,
        };
        {
            let ledger = Ledger::open(&path).unwrap();
            ledger.begin("voice", 5, 10, 7).unwrap();
            ledger.hold_voice(&hold).unwrap();
            // A replayed hold keeps the first one.
            ledger
                .hold_voice(&VoiceHoldRecord {
                    deadline_at_ms: 1,
                    ..hold.clone()
                })
                .unwrap();
        }
        let ledger = Ledger::open(&path).unwrap();
        assert_eq!(ledger.voice_holds().unwrap(), vec![hold.clone()]);
        assert_eq!(
            ledger.get("voice").unwrap().unwrap().state,
            InputState::Pending
        );
        ledger.remove_voice_hold("voice").unwrap();
        assert!(ledger.voice_holds().unwrap().is_empty());
    }

    #[test]
    fn a_voice_hold_keeps_its_input_until_the_work_writes_it() {
        let ledger = Ledger::in_memory().unwrap();
        let hold = |id: &str| VoiceHoldRecord {
            input_id: id.to_owned(),
            chat_id: 5,
            message_id: 10,
            duration_ms: None,
            deadline_at_ms: 1,
            state: VoiceHoldState::Waiting,
            held: "{}".to_owned(),
            text: None,
        };
        let states = |ledger: &Ledger| -> Vec<(String, VoiceHoldState)> {
            ledger
                .voice_holds()
                .unwrap()
                .into_iter()
                .map(|hold| (hold.input_id, hold.state))
                .collect()
        };
        // The transcript: the hold stays through `pending`, and ends with
        // the write.
        ledger.begin("spoken", 5, 10, 7).unwrap();
        ledger.hold_voice(&hold("spoken")).unwrap();
        assert!(ledger.voice_handoff("spoken", Some("words")).unwrap());
        assert!(!ledger.voice_handoff("spoken", Some("words")).unwrap());
        assert_eq!(
            ledger.voice_holds().unwrap()[0].text.as_deref(),
            Some("words")
        );
        ledger.set("spoken", InputState::Pending).unwrap();
        assert_eq!(
            states(&ledger),
            [("spoken".into(), VoiceHoldState::Transcript)]
        );
        ledger.set("spoken", InputState::Sent).unwrap();
        assert!(states(&ledger).is_empty());
        // The audio: written, it waits for a late transcript.
        ledger.begin("heard", 5, 11, 7).unwrap();
        ledger.hold_voice(&hold("heard")).unwrap();
        assert!(ledger.voice_handoff("heard", None).unwrap());
        let follow_up = VoiceHoldRecord {
            state: VoiceHoldState::FollowUp,
            text: Some("late".into()),
            ..hold("heard-late")
        };
        // Taken before the work wrote the audio: the audio keeps its hold.
        assert!(ledger.voice_follow_up("heard", &follow_up, 7).unwrap());
        assert!(!ledger.voice_follow_up("heard", &follow_up, 7).unwrap());
        assert_eq!(
            states(&ledger),
            [
                ("heard".into(), VoiceHoldState::Audio),
                ("heard-late".into(), VoiceHoldState::FollowUp)
            ]
        );
        assert_eq!(
            ledger.get("heard-late").unwrap().unwrap().state,
            InputState::Received
        );
        ledger.set("heard", InputState::Sent).unwrap();
        ledger.set("heard-late", InputState::Sent).unwrap();
        assert_eq!(states(&ledger), [("heard".into(), VoiceHoldState::Late)]);
        ledger.end_voice_window("heard").unwrap();
        assert!(states(&ledger).is_empty());
        // A failed audio takes no late transcript.
        ledger.begin("lost", 5, 12, 7).unwrap();
        ledger.hold_voice(&hold("lost")).unwrap();
        assert!(ledger.voice_handoff("lost", None).unwrap());
        ledger.set("lost", InputState::Failed).unwrap();
        assert!(states(&ledger).is_empty());
        assert!(
            !ledger
                .voice_follow_up("lost", &hold("lost-late"), 7)
                .unwrap()
        );
        assert_eq!(ledger.get("lost-late").unwrap(), None);
    }

    #[test]
    fn task_links_and_lead_reports_survive_reopening() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("ledger.sqlite");
        let child = ChildRecord {
            lead_chat_id: 1,
            lead_session_id: Some(40),
            title: "Fix the build".to_owned(),
            card_message_id: Some(9),
            status: None,
        };
        let event = LeadEventRecord {
            event_id: "e1".to_owned(),
            lead_chat_id: 1,
            child_chat_id: 5,
            text: "done".to_owned(),
        };
        {
            let ledger = Ledger::open(&path).unwrap();
            ledger.add_child(5, &child).unwrap();
            ledger
                .add_child(
                    6,
                    &ChildRecord {
                        title: "Other".to_owned(),
                        ..child.clone()
                    },
                )
                .unwrap();
            ledger.set_child_status(5, "completed").unwrap();
            ledger.add_lead_event(&event).unwrap();
            // A replayed report is kept once.
            ledger.add_lead_event(&event).unwrap();
        }
        let ledger = Ledger::open(&path).unwrap();
        let stored = ledger.child(5).unwrap().unwrap();
        assert_eq!(stored.status.as_deref(), Some("completed"));
        assert_eq!(stored.lead_session_id, Some(40));
        assert_eq!(ledger.child(7).unwrap(), None);
        let chats: Vec<i64> = ledger
            .children(1)
            .unwrap()
            .into_iter()
            .map(|(chat, _)| chat)
            .collect();
        assert_eq!(chats.len(), 2);
        assert!(chats.contains(&5) && chats.contains(&6));
        assert_eq!(ledger.lead_events().unwrap(), vec![event]);
        ledger.remove_lead_event("e1").unwrap();
        assert!(ledger.lead_events().unwrap().is_empty());
    }
}

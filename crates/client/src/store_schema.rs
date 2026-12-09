//! Versioned SQLite schema for [`crate::SqliteStore`].
//!
//! The schema is versioned with `PRAGMA user_version` and an append-only list
//! of migrations. Version 1 lives in its own file next to the legacy store
//! (`name.sqlite` → `name.v1.sqlite`). On first open the legacy file is
//! converted into the new one in a single transaction and is left as it was,
//! so an older binary still runs on it.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension, params};

use crate::store::{StoreError, StoreResult, sqlite_error};

/// Schema version this build writes.
pub(crate) const SCHEMA_VERSION: i64 = 1;

/// Version 1: chats split from per-chat list state, one write per sync step,
/// typed columns for what is keyed, sorted or listed, JSON for the rest.
const V1: &str = "
    CREATE TABLE account (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        auth_json TEXT NOT NULL,
        account_namespace TEXT,
        logout_in_progress INTEGER NOT NULL DEFAULT 0,
        pending_login_json TEXT,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE sync_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_sync_date INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE sync_buckets (
        bucket_kind TEXT NOT NULL,
        entity_id INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        date INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bucket_kind, entity_id)
    );

    CREATE TABLE events (
        delivery_id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT,
        event_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
    );

    CREATE TABLE transactions (
        transaction_id TEXT PRIMARY KEY,
        identity_json TEXT NOT NULL,
        state_json TEXT NOT NULL,
        chat_id INTEGER,
        message_id INTEGER,
        random_id INTEGER NOT NULL,
        external_source TEXT,
        external_id TEXT,
        failure_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_transactions_external ON transactions (external_source, external_id);
    CREATE INDEX idx_transactions_random ON transactions (random_id);

    CREATE TABLE drafts (
        chat_id INTEGER PRIMARY KEY,
        text TEXT NOT NULL,
        entities_json TEXT NOT NULL DEFAULT '[]',
        reply_to_message_id INTEGER,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE account_directory (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        revision INTEGER NOT NULL,
        record_json TEXT NOT NULL
    );

    CREATE TABLE users (
        user_id INTEGER PRIMARY KEY,
        display_name TEXT,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        avatar_url TEXT,
        is_bot INTEGER,
        record_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE chats (
        chat_id INTEGER PRIMARY KEY,
        peer_user_id INTEGER,
        space_id INTEGER,
        parent_chat_id INTEGER,
        parent_message_id INTEGER,
        title TEXT,
        emoji TEXT,
        is_public INTEGER,
        last_message_id INTEGER,
        last_activity_date INTEGER NOT NULL DEFAULT 0,
        history_floor_id INTEGER,
        participants_complete INTEGER NOT NULL DEFAULT 0,
        pinned_message_ids_json TEXT NOT NULL DEFAULT '[]',
        agent_context_json TEXT,
        structure_json TEXT NOT NULL DEFAULT '{}',
        record_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_chats_activity ON chats (last_activity_date DESC, chat_id);
    CREATE INDEX idx_chats_peer ON chats (peer_user_id) WHERE peer_user_id IS NOT NULL;
    CREATE INDEX idx_chats_space ON chats (space_id) WHERE space_id IS NOT NULL;

    CREATE TABLE dialogs (
        chat_id INTEGER PRIMARY KEY,
        unread_count INTEGER,
        unread_mentions INTEGER,
        archived INTEGER,
        pinned INTEGER,
        open INTEGER,
        chat_list_hidden INTEGER,
        list_order TEXT,
        pinned_order TEXT,
        notification_mode TEXT,
        follow_mode TEXT,
        read_max_id INTEGER,
        read_unread_count INTEGER,
        marked_unread INTEGER,
        record_json TEXT NOT NULL DEFAULT '{}',
        updated_at INTEGER NOT NULL
    );
    CREATE INDEX idx_dialogs_pinned ON dialogs (pinned, pinned_order);

    CREATE TABLE chat_tombstones (
        chat_id INTEGER PRIMARY KEY,
        deleted_at INTEGER NOT NULL
    );

    CREATE TABLE spaces (
        space_id INTEGER PRIMARY KEY,
        record_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE space_members (
        space_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        record_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (space_id, user_id)
    );

    CREATE TABLE user_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        settings_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
    );

    CREATE TABLE chat_participants (
        chat_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        date INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, user_id)
    );

    CREATE TABLE messages (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        sender_id INTEGER NOT NULL,
        timestamp INTEGER NOT NULL,
        edit_date INTEGER,
        is_outgoing INTEGER NOT NULL,
        reply_to_message_id INTEGER,
        kind TEXT,
        text TEXT,
        random_id INTEGER,
        status INTEGER NOT NULL DEFAULT 0,
        reactions_complete INTEGER NOT NULL DEFAULT 0,
        content_json TEXT NOT NULL,
        transaction_json TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        PRIMARY KEY (chat_id, message_id)
    );
    CREATE INDEX idx_messages_random ON messages (random_id) WHERE random_id IS NOT NULL;

    CREATE TABLE message_tombstones (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        deleted_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, message_id)
    );

    CREATE TABLE reactions (
        chat_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL,
        reaction TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, message_id, user_id, reaction)
    );
";

/// Path of the version 1 file for a store the host names `path`.
pub(crate) fn v1_path(path: &Path) -> PathBuf {
    let stem = path
        .file_stem()
        .map(|stem| stem.to_string_lossy().into_owned())
        .unwrap_or_else(|| "client".to_owned());
    path.with_file_name(format!("{stem}.v1.sqlite"))
}

/// Removes a store's files: the v1 file with its WAL and the legacy file.
#[cfg(test)]
pub(crate) fn remove_store_files(path: &Path) {
    let v1 = v1_path(path);
    for file in [
        v1.clone(),
        PathBuf::from(format!("{}-wal", v1.display())),
        PathBuf::from(format!("{}-shm", v1.display())),
        path.to_path_buf(),
    ] {
        let _ = std::fs::remove_file(file);
    }
}

/// What a legacy conversion carried over, for logs and tests.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Conversion {
    pub(crate) messages: i64,
    pub(crate) chats: i64,
    pub(crate) skipped_journal_batches: i64,
}

/// Opens the version 1 store for `path`, converting a legacy store at `path`
/// first if the version 1 file does not exist yet.
pub(crate) fn open_file(
    path: &Path,
    prepare: impl Fn(&Path) -> StoreResult<()>,
) -> StoreResult<Connection> {
    let target = v1_path(path);
    if !target.exists() {
        convert_once(path, &target, &prepare)?;
    }
    prepare(&target)?;
    let connection = Connection::open(&target).map_err(sqlite_error)?;
    configure(&connection, true)?;
    migrate(&connection)?;
    Ok(connection)
}

/// Builds the version 1 file once, even when two processes open a new store
/// together: they share one building file, so the second waits on a lock and
/// then finds the store the first installed.
fn convert_once(
    path: &Path,
    target: &Path,
    prepare: &impl Fn(&Path) -> StoreResult<()>,
) -> StoreResult<()> {
    let lock_path = target.with_extension("sqlite.building-lock");
    prepare(&lock_path)?;
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(&lock_path)
        .map_err(|error| StoreError::internal(format!("open store v1 lock: {error}")))?;
    lock.lock()
        .map_err(|error| StoreError::internal(format!("lock store v1 conversion: {error}")))?;
    if !target.exists() {
        let building = target.with_extension("sqlite.building");
        // A build that crashed leaves its file, and now its WAL, behind; a
        // stale WAL must never be replayed into the new file.
        let _ = std::fs::remove_file(&building);
        for suffix in ["building-journal", "building-wal", "building-shm"] {
            let _ = std::fs::remove_file(building.with_extension(suffix));
        }
        prepare(&building)?;
        {
            let connection = Connection::open(&building).map_err(sqlite_error)?;
            connection.execute_batch(V1).map_err(sqlite_error)?;
            if is_legacy_store(path)? {
                let report = convert_legacy(&connection, path)?;
                log::info!(
                    "converted the Inline store to schema v1: {} chats, {} messages, {} journal batches left for sync to fetch again",
                    report.chats,
                    report.messages,
                    report.skipped_journal_batches
                );
            }
            connection
                .pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(sqlite_error)?;
            // Install it already in WAL mode: switching a shared file to WAL
            // fails at once, without waiting, while another opener reads it.
            // Closing the only connection checkpoints and removes the WAL.
            connection
                .pragma_update(None, "journal_mode", "WAL")
                .map_err(sqlite_error)?;
        }
        std::fs::rename(&building, target)
            .map_err(|error| StoreError::internal(format!("install store v1: {error}")))?;
    }
    // Anyone who opens the lock path after this sees the installed store first.
    let _ = std::fs::remove_file(&lock_path);
    Ok(())
}

/// Creates or upgrades the schema on an open connection.
pub(crate) fn migrate(connection: &Connection) -> StoreResult<()> {
    let version: i64 = connection
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(sqlite_error)?;
    if version == 0 {
        connection.execute_batch(V1).map_err(sqlite_error)?;
        connection
            .pragma_update(None, "user_version", SCHEMA_VERSION)
            .map_err(sqlite_error)?;
    } else if version > SCHEMA_VERSION {
        return Err(StoreError::internal(format!(
            "store schema v{version} is newer than this build (v{SCHEMA_VERSION})"
        )));
    }
    // Later versions append steps here: `if version < 2 { ... }`.
    Ok(())
}

/// Connection settings: WAL for files so readers never wait on the writer.
pub(crate) fn configure(connection: &Connection, file: bool) -> StoreResult<()> {
    // First, so switching to WAL waits for another opener instead of failing
    // with "database is locked".
    connection
        .busy_timeout(std::time::Duration::from_secs(5))
        .map_err(sqlite_error)?;
    if file {
        connection
            .pragma_update(None, "journal_mode", "WAL")
            .map_err(sqlite_error)?;
        connection
            .pragma_update(None, "synchronous", "NORMAL")
            .map_err(sqlite_error)?;
    }
    Ok(())
}

fn is_legacy_store(path: &Path) -> StoreResult<bool> {
    if !path.exists() {
        return Ok(false);
    }
    let connection = Connection::open(path).map_err(sqlite_error)?;
    let found = connection
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
            [],
            |_| Ok(()),
        )
        .optional()
        .map_err(sqlite_error)?;
    if found.is_some() {
        // Bring an older legacy file up to the last legacy shape, exactly as
        // an older binary would on open, so the copy below can rely on it.
        crate::store::upgrade_legacy_sqlite(&connection)?;
    }
    Ok(found.is_some())
}

/// Copies a legacy store into a fresh version 1 schema in one transaction.
pub(crate) fn convert_legacy(connection: &Connection, legacy: &Path) -> StoreResult<Conversion> {
    connection
        .execute(
            "ATTACH DATABASE ?1 AS legacy",
            params![legacy.to_string_lossy()],
        )
        .map_err(sqlite_error)?;
    let result = convert_attached(connection);
    let detach = connection
        .execute("DETACH DATABASE legacy", [])
        .map_err(sqlite_error);
    let report = result?;
    detach?;
    Ok(report)
}

fn convert_attached(connection: &Connection) -> StoreResult<Conversion> {
    connection
        .execute_batch("BEGIN IMMEDIATE")
        .map_err(sqlite_error)?;
    let result = (|| {
        connection.execute_batch(CONVERT).map_err(sqlite_error)?;
        let count = |sql: &str| -> StoreResult<i64> {
            connection
                .query_row(sql, [], |row| row.get(0))
                .map_err(sqlite_error)
        };
        Ok(Conversion {
            messages: count("SELECT COUNT(*) FROM main.messages")?,
            chats: count("SELECT COUNT(*) FROM main.chats")?,
            skipped_journal_batches: count("SELECT COUNT(*) FROM legacy.pending_sync_batches")?,
        })
    })();
    match result {
        Ok(report) => {
            connection.execute_batch("COMMIT").map_err(sqlite_error)?;
            Ok(report)
        }
        Err(error) => {
            let _ = connection.execute_batch("ROLLBACK");
            Err(error)
        }
    }
}

/// Legacy → v1. The write-ahead journal (`pending_sync_batches`) is not
/// copied: its cursor never moved, so sync fetches those updates again.
const CONVERT: &str = "
    INSERT INTO main.account (id, auth_json, account_namespace, logout_in_progress, updated_at)
        SELECT id, auth_json, account_namespace, COALESCE(logout_in_progress, 0), updated_at
        FROM legacy.sessions;
    INSERT INTO main.sync_state SELECT id, last_sync_date, updated_at FROM legacy.sync_state;
    INSERT INTO main.sync_buckets
        SELECT bucket_kind, entity_id, seq, date, updated_at FROM legacy.sync_buckets;
    INSERT INTO main.events (delivery_id, event_json, created_at)
        SELECT delivery_id, event_json, created_at FROM legacy.client_event_outbox;
    INSERT INTO main.transactions SELECT
        transaction_id, identity_json, state_json, chat_id, message_id, random_id,
        external_source, external_id, failure_json, created_at, updated_at
        FROM legacy.transactions;
    INSERT INTO main.account_directory SELECT id, revision, record_json FROM legacy.account_directory;
    INSERT INTO main.users
        (user_id, display_name, username, first_name, last_name, avatar_url, is_bot, updated_at)
        SELECT user_id, display_name, username, first_name, last_name, avatar_url, is_bot, updated_at
        FROM legacy.users;
    INSERT INTO main.spaces SELECT space_id, record_json, updated_at FROM legacy.spaces;
    INSERT INTO main.space_members
        SELECT space_id, user_id, record_json, updated_at FROM legacy.space_members;
    INSERT INTO main.user_settings SELECT id, settings_json, updated_at FROM legacy.user_settings;
    INSERT INTO main.chat_participants
        SELECT chat_id, user_id, date, updated_at FROM legacy.chat_participants;
    INSERT INTO main.chat_tombstones SELECT chat_id, deleted_at FROM legacy.chat_tombstones;
    INSERT INTO main.message_tombstones
        SELECT chat_id, message_id, deleted_at FROM legacy.message_tombstones;
    INSERT INTO main.reactions
        SELECT chat_id, message_id, user_id, reaction, updated_at FROM legacy.reactions;

    INSERT INTO main.messages (
        chat_id, message_id, sender_id, timestamp, edit_date, is_outgoing, reply_to_message_id,
        kind, text, random_id, status, reactions_complete, content_json, transaction_json,
        metadata_json
    )
    SELECT m.chat_id, m.message_id, m.sender_id, m.timestamp,
           json_extract(m.metadata_json, '$.edit_timestamp'),
           m.is_outgoing, m.reply_to_message_id,
           json_extract(m.content_json, '$.type'),
           COALESCE(json_extract(m.content_json, '$.text'), json_extract(m.content_json, '$.caption')),
           json_extract(m.transaction_json, '$.random_id'),
           0,
           EXISTS (SELECT 1 FROM legacy.reaction_snapshots s
                   WHERE s.chat_id = m.chat_id AND s.message_id = m.message_id),
           m.content_json, m.transaction_json, COALESCE(m.metadata_json, '{}')
    FROM legacy.messages m;

    -- Every chat the old store listed. Its last_message_id was overwritten by
    -- every stored message, so it is recomputed from the newest stored one.
    INSERT INTO main.chats (
        chat_id, peer_user_id, space_id, parent_chat_id, parent_message_id, title, emoji,
        is_public, last_message_id, last_activity_date, participants_complete,
        pinned_message_ids_json, agent_context_json, structure_json, updated_at
    )
    SELECT d.chat_id, d.peer_user_id, d.space_id, d.parent_chat_id, d.parent_message_id,
           d.title, d.emoji, d.is_public,
           (SELECT MAX(m.message_id) FROM main.messages m WHERE m.chat_id = d.chat_id),
           COALESCE((SELECT m.timestamp FROM main.messages m WHERE m.chat_id = d.chat_id
                     ORDER BY m.message_id DESC LIMIT 1), 0),
           EXISTS (SELECT 1 FROM legacy.chat_participant_snapshots s WHERE s.chat_id = d.chat_id),
           COALESCE(d.pinned_message_ids_json, '[]'), d.agent_context_json,
           COALESCE(d.structure_json, '{}'), d.updated_at
    FROM legacy.dialogs d;

    -- A chat the old store only knew a read state for keeps a dialogs row
    -- and stays off the chat list, as before.
    INSERT INTO main.dialogs (
        chat_id, unread_count, archived, pinned, open, chat_list_hidden, list_order, pinned_order,
        notification_mode, follow_mode, read_max_id, read_unread_count, marked_unread, updated_at
    )
    SELECT k.chat_id, d.unread_count, d.archived, d.pinned, d.open, d.chat_list_hidden,
           d.list_order, d.pinned_order, d.notification_mode, d.follow_mode,
           r.read_max_id, r.unread_count, r.marked_unread, COALESCE(d.updated_at, r.updated_at)
    FROM (SELECT chat_id FROM legacy.dialogs UNION SELECT chat_id FROM legacy.read_states) k
    LEFT JOIN legacy.dialogs d ON d.chat_id = k.chat_id
    LEFT JOIN legacy.read_states r ON r.chat_id = k.chat_id;
";

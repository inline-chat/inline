//! Rows older bridges wrote to bind a provider session to its reply thread.

use rusqlite::{Connection, OptionalExtension, params};

use super::*;
use crate::WorkspaceId;

/// The provider, session and workspace a reply thread belongs to.
pub(super) fn read_by_chat(
    connection: &Connection,
    installation_id: &crate::InstallationId,
    thread_chat_id: i64,
) -> StoreResult<Option<(ProviderId, ProviderSessionId, WorkspaceId)>> {
    let raw = connection
        .query_row(
            "SELECT provider_id, provider_session_id, workspace_id
             FROM session_thread_bindings
             WHERE installation_id = ?1 AND thread_chat_id = ?2",
            params![installation_id.as_str(), thread_chat_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    raw.map(|(provider, session, workspace)| {
        Ok((
            parse_provider_id(provider)?,
            parse_provider_session_id(session)?,
            parse_workspace_id(workspace)?,
        ))
    })
    .transpose()
}

pub(super) fn migrate_v24(connection: &Connection) -> StoreResult<()> {
    connection.execute_batch(
        "BEGIN IMMEDIATE;
         CREATE TABLE session_thread_bindings (
            installation_id TEXT NOT NULL,
            provider_id TEXT NOT NULL,
            provider_session_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL,
            parent_chat_id INTEGER NOT NULL CHECK (parent_chat_id > 0),
            thread_chat_id INTEGER NOT NULL CHECK (thread_chat_id > 0),
            PRIMARY KEY (installation_id, provider_id, provider_session_id),
            UNIQUE (installation_id, thread_chat_id),
            FOREIGN KEY (installation_id, workspace_id)
                REFERENCES workspaces(installation_id, workspace_id)
                ON DELETE RESTRICT
         );
         PRAGMA user_version = 24;
         COMMIT;",
    )?;
    Ok(())
}

pub(super) fn migrate_v25(connection: &Connection) -> StoreResult<()> {
    connection.execute_batch(
        "BEGIN IMMEDIATE;
         CREATE TABLE session_thread_openings (
            installation_id TEXT NOT NULL,
            provider_id TEXT NOT NULL,
            provider_session_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL,
            parent_chat_id INTEGER NOT NULL CHECK (parent_chat_id > 0),
            anchor_message_id INTEGER NOT NULL CHECK (anchor_message_id > 0),
            PRIMARY KEY (installation_id, provider_id, provider_session_id),
            UNIQUE (installation_id, parent_chat_id, anchor_message_id),
            FOREIGN KEY (installation_id, workspace_id)
                REFERENCES workspaces(installation_id, workspace_id)
                ON DELETE RESTRICT
         );
         PRAGMA user_version = 25;
         COMMIT;",
    )?;
    Ok(())
}

/// Binds a session to its reply thread, as an older bridge did.
#[cfg(test)]
pub(super) fn bind(store: &BridgeStore, key: &BindingKey, session: &ProviderSessionId) {
    let connection = store.connection.lock().expect("bridge store poisoned");
    connection
        .execute(
            "INSERT INTO session_thread_bindings (
                installation_id, provider_id, provider_session_id, workspace_id,
                parent_chat_id, thread_chat_id
             ) VALUES (?1, 'codex', ?2, ?3, 10, ?4)",
            params![
                key.installation_id.as_str(),
                session.as_str(),
                key.workspace_id.as_str(),
                key.chat_id,
            ],
        )
        .expect("session thread row");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::InstallationId;

    #[test]
    fn generic_forward_writes_cannot_rotate_a_bound_reply_thread() {
        let store = BridgeStore::open_in_memory().expect("store");
        let key = BindingKey {
            installation_id: InstallationId::new("installation-1").expect("installation"),
            chat_id: 20,
            workspace_id: WorkspaceId::new("workspace-1").expect("workspace"),
        };
        let codex = ProviderId::new("codex").expect("provider");
        store
            .put_installation(&InstallationRecord {
                installation_id: key.installation_id.clone(),
                provider_id: codex.clone(),
                display_name: "Codex".to_string(),
                created_at: 1,
                updated_at: 1,
            })
            .expect("installation");
        let directory = tempfile::tempdir().expect("workspace");
        store
            .select_workspace(&key.installation_id, &key.workspace_id, directory.path(), 1)
            .expect("workspace");
        let session = ProviderSessionId::new("thread-1").expect("session");
        bind(&store, &key, &session);

        store
            .put_binding(&key, &codex, &session, 2)
            .expect("its own session");
        let other = ProviderSessionId::new("replacement-session").expect("session");
        assert!(matches!(
            store.put_binding(&key, &codex, &other, 3),
            Err(StoreError::SessionThreadBindingConflict { thread_chat_id: 20 })
        ));
        assert_eq!(
            store.get_binding(&key).expect("binding"),
            Some((codex, session))
        );
    }
}

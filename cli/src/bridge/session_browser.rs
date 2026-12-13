//! Provider-session browsing and bounded reply-thread hydration.
//!
//! Codex uses a sequential-continuation beta contract: bounded history is hydrated
//! before the exact provider session is resumed by the existing turn driver.

use inline_agent_bridge::{SessionAvailability, SessionSummary, TurnId};
use serde::{Deserialize, Serialize};

use super::*;
#[cfg(test)]
use inline_agent_bridge::{ProviderInstanceRef, ProviderSessionRef};

const CALLBACK_VERSION: u32 = 1;
const ACTION_PREFIX: &str = "bridge_agent_sessions_";
const PICKER_PAGE_SIZE: usize = SESSION_PICKER_PAGE_SIZE;
const MAX_BUTTON_TEXT_UTF16: usize = 64;

#[derive(Clone)]
struct SessionBrowserPicker {
    provider_id: ProviderId,
    workspace_label: String,
    sessions: Vec<SessionSummary>,
    has_older: bool,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SessionBrowserCallbackAction {
    Open { index: usize },
    Confirm { index: usize },
    Page { page: usize },
    LoadOlder { expected_count: usize },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SessionBrowserCallback {
    version: u32,
    token: String,
    action: SessionBrowserCallbackAction,
}

fn presentation_picker(record: &SessionPickerRecord) -> SessionBrowserPicker {
    SessionBrowserPicker {
        provider_id: record.provider_id.clone(),
        workspace_label: record.workspace_label.clone(),
        sessions: record.sessions.clone(),
        has_older: record.catalog_cursor.is_some(),
    }
}

async fn publish_session_picker(
    bot: &InlineClient,
    record: &InboundRecord,
    store: &BridgeStore,
    picker: &SessionPickerRecord,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let presentation = presentation_picker(picker);
    let (text, actions) = session_picker_card(&picker.callback_token, &presentation, picker.page)?;
    let reconcile_text = text.clone();
    let reconcile_actions = actions.clone();
    let mut message = SendTextRequest::new(
        PeerRef::Chat {
            chat_id: InlineId::new(record.binding.chat_id),
        },
        text,
    );
    message.reply_to_message_id = Some(InlineId::new(record.message_id));
    message.external_id = Some(ExternalId::try_new(
        "agent-bridge",
        format!("{}-provider-sessions", record.event_id),
    )?);
    message.random_id = Some(interaction_random_id(
        "provider-sessions",
        &picker.callback_token,
    ));
    message.parse_markdown = true;
    message.notification_mode = SendNotificationMode::Silent;
    let request = SendInteractiveTextRequest { message, actions };
    let mut confirmed = None;
    let mut last_error: Option<Box<dyn std::error::Error + Send + Sync>> = None;
    for attempt in 0..3 {
        match bot.send_interactive_text(request.clone()).await {
            Ok(mutation) if mutation.message_id.is_some() => {
                confirmed = Some(mutation);
                break;
            }
            Ok(_) => {
                last_error = Some(
                    io::Error::other(
                        "session picker send was acknowledged without a message identity",
                    )
                    .into(),
                );
            }
            Err(error) => last_error = Some(error.into()),
        }
        if attempt < 2 {
            tokio::time::sleep(message_retry_delay(attempt)).await;
        }
    }
    let mutation = confirmed.ok_or_else(|| {
        last_error.unwrap_or_else(|| io::Error::other("session picker was not delivered").into())
    })?;
    let message_id = mutation.message_id.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::ConnectionAborted,
            "session picker has no message identity",
        )
    })?;
    if !store.attach_session_picker_message(
        &picker.callback_token,
        message_id.get(),
        now_seconds(),
    )? {
        return Err(io::Error::other("session picker expired before publication").into());
    }
    edit_interactive_message_with_retry(
        bot,
        EditInteractiveMessageRequest {
            message: EditMessageRequest {
                entities: Vec::new(),
                chat_id: InlineId::new(record.binding.chat_id),
                message_id,
                text: reconcile_text,
                external_id: None,
                parse_markdown: true,
            },
            actions: reconcile_actions,
        },
    )
    .await?;
    Ok(())
}

pub(super) async fn recover_session_picker_commands(
    bot: &InlineClient,
    store: &BridgeStore,
    installation_id: &InstallationId,
    bridge_updated: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    for picker in store.session_picker_recovery_cards(installation_id)? {
        if let Err(error) =
            repair_recovered_session_picker_card(bot, store, &picker, bridge_updated).await
        {
            eprintln!(
                "Could not repair an interrupted session picker card: {}",
                safe_diagnostic(&error.to_string())
            );
        }
    }
    for picker in store.recoverable_session_picker_commands(installation_id)? {
        let Some(record) = store.get_inbound(&picker.origin_event_id)? else {
            continue;
        };
        if matches!(
            picker.state,
            SessionPickerState::Publishing | SessionPickerState::Active
        ) && let Err(error) = publish_session_picker(bot, &record, store, &picker).await
        {
            eprintln!(
                "Could not recover a pending session picker publication: {}",
                safe_diagnostic(&error.to_string())
            );
            continue;
        }
        let published_or_terminal = picker.state != SessionPickerState::Publishing
            || store
                .session_picker(&picker.callback_token)?
                .is_some_and(|picker| picker.state == SessionPickerState::Active);
        if published_or_terminal {
            let _ = store.complete_inbound(&picker.origin_event_id)?;
        }
    }
    for picker in store.session_picker_projection_repairs(installation_id)? {
        if let Err(error) = repair_completed_session_picker(bot, store, &picker).await {
            eprintln!(
                "Could not repair a completed session picker projection: {}",
                safe_diagnostic(&error.to_string())
            );
        }
    }
    Ok(())
}

async fn repair_recovered_session_picker_card(
    bot: &InlineClient,
    store: &BridgeStore,
    picker: &SessionPickerRecord,
    bridge_updated: bool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let message_id = picker.picker_message_id.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "session picker recovery is missing its message identity",
        )
    })?;
    let (text, actions, terminal) = match picker.state {
        SessionPickerState::Expired | SessionPickerState::Failed if bridge_updated => (
            "This session picker expired when the bridge was updated. Start a new thread with /new."
                .to_string(),
            MessageActions { rows: Vec::new() },
            true,
        ),
        SessionPickerState::Retryable => {
            let (card, actions) = session_picker_record_card(picker)?;
            (card, actions, false)
        }
        SessionPickerState::Failed => (
            "This session did not finish opening. Run /sessions again before sending more messages in its reply thread."
                .to_string(),
            MessageActions { rows: Vec::new() },
            true,
        ),
        SessionPickerState::Expired => (
            "This session picker expired. Run /sessions to load a fresh list.".to_string(),
            MessageActions { rows: Vec::new() },
            true,
        ),
        _ => return Ok(()),
    };
    edit_interactive_message_with_retry(
        bot,
        EditInteractiveMessageRequest {
            message: EditMessageRequest {
                entities: Vec::new(),
                chat_id: InlineId::new(picker.chat_id),
                message_id: InlineId::new(message_id),
                text,
                external_id: None,
                parse_markdown: true,
            },
            actions,
        },
    )
    .await?;
    if terminal {
        store.mark_session_picker_terminal_projected(&picker.callback_token, now_seconds())?;
    }
    Ok(())
}

async fn repair_completed_session_picker(
    bot: &InlineClient,
    store: &BridgeStore,
    picker: &SessionPickerRecord,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let thread_id = picker
        .thread_chat_id
        .ok_or_else(|| io::Error::other("completed session picker is missing its thread"))?;
    let picker_message_id = picker
        .picker_message_id
        .ok_or_else(|| io::Error::other("completed session picker is missing its card message"))?;
    let mut first_error = None;
    if !picker.status_pinned {
        let status_message_id = picker.status_message_id.ok_or_else(|| {
            io::Error::other("completed session picker is missing its status message")
        })?;
        let pin_result = async {
            bot.pin_message(inline_client::PinMessageRequest {
                chat_id: InlineId::new(thread_id),
                message_id: InlineId::new(status_message_id),
                unpin: false,
            })
            .await?;
            if !store.mark_session_picker_status_pinned(&picker.callback_token, now_seconds())? {
                return Err(
                    io::Error::other("session status pin repair lost its operation").into(),
                );
            }
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
        }
        .await;
        if let Err(error) = pin_result {
            first_error = Some(safe_diagnostic(&error.to_string()));
        }
    }
    if !picker.terminal_projected {
        let projection_result = async {
            edit_session_opened(bot, picker.chat_id, picker_message_id, thread_id).await?;
            if !store
                .mark_session_picker_terminal_projected(&picker.callback_token, now_seconds())?
            {
                return Err(
                    io::Error::other("session picker card repair lost its operation").into(),
                );
            }
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
        }
        .await;
        if let Err(error) = projection_result
            && first_error.is_none()
        {
            first_error = Some(safe_diagnostic(&error.to_string()));
        }
    }
    match first_error {
        Some(error) => Err(io::Error::other(error).into()),
        None => Ok(()),
    }
}

fn session_picker_record_card(
    record: &SessionPickerRecord,
) -> Result<(String, MessageActions), Box<dyn std::error::Error + Send + Sync>> {
    if record.state == SessionPickerState::Retryable {
        let index = record
            .selected_index
            .ok_or_else(|| io::Error::other("retryable picker has no selection"))?;
        let session = record
            .sessions
            .get(index)
            .ok_or_else(|| io::Error::other("retryable picker selection is invalid"))?;
        return retry_session_picker_card(&record.callback_token, session, index);
    }
    session_picker_card(
        &record.callback_token,
        &presentation_picker(record),
        record.page,
    )
}

fn retry_session_picker_card(
    token: &str,
    session: &SessionSummary,
    index: usize,
) -> Result<(String, MessageActions), Box<dyn std::error::Error + Send + Sync>> {
    Ok((
        format!(
            "Opening **{}** did not finish. Tap **Retry Open** to continue with this session. Run /sessions to choose another session.",
            markdown_escape(&session_thread_title(session))
        ),
        MessageActions {
            rows: vec![MessageActionRow {
                actions: vec![MessageActionButton {
                    action_id: session_open_action_id(index),
                    text: "Retry Open".to_string(),
                    kind: MessageActionKind::Callback {
                        data: session_browser_callback_data(
                            token,
                            SessionBrowserCallbackAction::Open { index },
                        )?,
                    },
                }],
            }],
        },
    ))
}

fn session_picker_card(
    token: &str,
    picker: &SessionBrowserPicker,
    page: usize,
) -> Result<(String, MessageActions), Box<dyn std::error::Error + Send + Sync>> {
    let (start, end, page_count) = picker_page(&picker.sessions, page)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "invalid session page"))?;
    let text = format!(
        "Recent {} sessions for **{}** — page {} of {}.\n\nChoose a session to open its recent history, then send a message in the linked thread to continue. Use /projects to switch projects.",
        session_provider_label(&picker.provider_id),
        markdown_escape(&picker.workspace_label),
        page + 1,
        page_count,
    );
    let text = if picker.has_older && picker.sessions.len() >= MAX_SESSION_PICKER_ITEMS {
        format!(
            "{text}\n\nShowing the first {MAX_SESSION_PICKER_ITEMS} sessions for this project; older sessions remain in Codex."
        )
    } else if picker.has_older {
        format!("{text}\n\nOlder sessions are available after the last loaded page.")
    } else {
        text
    };
    let mut rows = picker.sessions[start..end]
        .iter()
        .enumerate()
        .map(|(offset, session)| {
            let index = start + offset;
            Ok(MessageActionRow {
                actions: vec![MessageActionButton {
                    action_id: session_open_action_id(index),
                    text: session_button_text(session, index + 1),
                    kind: MessageActionKind::Callback {
                        data: session_browser_callback_data(
                            token,
                            SessionBrowserCallbackAction::Open { index },
                        )?,
                    },
                }],
            })
        })
        .collect::<Result<Vec<_>, serde_json::Error>>()?;
    let mut navigation = Vec::new();
    if page > 0 {
        navigation.push(MessageActionButton {
            action_id: format!("{ACTION_PREFIX}back"),
            text: "Back".to_string(),
            kind: MessageActionKind::Callback {
                data: session_browser_callback_data(
                    token,
                    SessionBrowserCallbackAction::Page { page: page - 1 },
                )?,
            },
        });
    }
    if end < picker.sessions.len() {
        navigation.push(MessageActionButton {
            action_id: format!("{ACTION_PREFIX}more"),
            text: "Show More".to_string(),
            kind: MessageActionKind::Callback {
                data: session_browser_callback_data(
                    token,
                    SessionBrowserCallbackAction::Page { page: page + 1 },
                )?,
            },
        });
    } else if picker.has_older && picker.sessions.len() < MAX_SESSION_PICKER_ITEMS {
        navigation.push(MessageActionButton {
            action_id: format!("{ACTION_PREFIX}older"),
            text: "Load Older Sessions".to_string(),
            kind: MessageActionKind::Callback {
                data: session_browser_callback_data(
                    token,
                    SessionBrowserCallbackAction::LoadOlder {
                        expected_count: picker.sessions.len(),
                    },
                )?,
            },
        });
    }
    if !navigation.is_empty() {
        rows.push(MessageActionRow {
            actions: navigation,
        });
    }
    Ok((text, MessageActions { rows }))
}

fn picker_page(sessions: &[SessionSummary], page: usize) -> Option<(usize, usize, usize)> {
    if sessions.is_empty() {
        return None;
    }
    let page_count = sessions.len().div_ceil(PICKER_PAGE_SIZE);
    if page >= page_count {
        return None;
    }
    let start = page.checked_mul(PICKER_PAGE_SIZE)?;
    let end = start.saturating_add(PICKER_PAGE_SIZE).min(sessions.len());
    Some((start, end, page_count))
}

fn session_button_text(session: &SessionSummary, ordinal: usize) -> String {
    let label = session
        .title()
        .or_else(|| session.preview())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            format!(
                "{} session {ordinal}",
                session_provider_label(session.session().provider().provider_id())
            )
        });
    let suffix = match session.availability() {
        SessionAvailability::Active => " · Active",
        SessionAvailability::ActiveElsewhere => " · Active elsewhere",
        SessionAvailability::Unavailable => " · Unavailable",
        SessionAvailability::Unknown => " · Status unavailable",
        SessionAvailability::Available => "",
    };
    truncate_utf16(
        &label,
        MAX_BUTTON_TEXT_UTF16.saturating_sub(suffix.encode_utf16().count()),
    ) + suffix
}

fn session_thread_title(session: &SessionSummary) -> String {
    session
        .title()
        .or_else(|| session.preview())
        .map(|title| truncate(title, 90))
        .unwrap_or_else(|| {
            format!(
                "{} session",
                session_provider_label(session.session().provider().provider_id())
            )
        })
}

fn session_provider_label(provider_id: &ProviderId) -> &'static str {
    provider_display_name(provider_id.as_str()).unwrap_or("Agent")
}

fn session_browser_callback_data(
    token: &str,
    action: SessionBrowserCallbackAction,
) -> Result<Vec<u8>, serde_json::Error> {
    serde_json::to_vec(&SessionBrowserCallback {
        version: CALLBACK_VERSION,
        token: token.to_string(),
        action,
    })
}

fn session_open_action_id(index: usize) -> String {
    format!("{ACTION_PREFIX}open_{index}")
}

pub(super) async fn link_agent_session_assistant_output(
    bot: &InlineClient,
    agent_session_id: i64,
    turn_id: &TurnId,
    message_id: i64,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let result = bot
        .sync_agent_session_messages(proto::SyncAgentSessionMessagesInput {
            agent_session_id,
            mode: proto::AgentSessionSyncMode::Live as i32,
            messages: vec![proto::AgentSessionMessageSync {
                role: proto::AgentSessionMessageRole::Assistant as i32,
                item_ref: None,
                correlation_ref: Some(agent_output_correlation(turn_id)),
                source_date: None,
                revision_ref: None,
                base_revision_ref: None,
                complete: true,
                operation: Some(proto::agent_session_message_sync::Operation::Link(
                    proto::AgentSessionMessageLink { message_id },
                )),
            }],
        })
        .await?;
    if result.messages.len() != 1
        || !matches!(
            proto::AgentSessionMessageSyncState::try_from(result.messages[0].state),
            Ok(proto::AgentSessionMessageSyncState::Linked)
                | Ok(proto::AgentSessionMessageSyncState::Unchanged)
        )
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Inline could not link the agent response to its session",
        )
        .into());
    }
    Ok(())
}

fn agent_output_correlation(turn_id: &TurnId) -> String {
    format!("inline-agent-output:v1:{}", turn_id.as_str())
}

async fn edit_session_opened(
    bot: &InlineClient,
    chat_id: i64,
    message_id: i64,
    thread_id: i64,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    edit_interactive_message_with_retry(
        bot,
        EditInteractiveMessageRequest {
            message: EditMessageRequest {
                entities: Vec::new(),
                chat_id: InlineId::new(chat_id),
                message_id: InlineId::new(message_id),
                text: format!(
                    "Session history opened in [Open thread](inline://thread?id={thread_id}). Use /resume there to sync history and enable prompts."
                ),
                external_id: None,
                parse_markdown: true,
            },
            actions: MessageActions::default(),
        },
    )
    .await
}

fn markdown_escape(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('*', "\\*")
        .replace('_', "\\_")
        .replace('[', "\\[")
        .replace(']', "\\]")
        .replace('`', "\\`")
}

fn truncate_utf16(value: &str, maximum: usize) -> String {
    if value.encode_utf16().count() <= maximum {
        return value.to_string();
    }
    if maximum <= 1 {
        return "…".chars().take(maximum).collect();
    }
    let mut output = String::new();
    let mut used = 0usize;
    for character in value.chars() {
        let width = character.len_utf16();
        if used.saturating_add(width) > maximum - 1 {
            break;
        }
        output.push(character);
        used += width;
    }
    output.push('…');
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_agent_bridge::{InstallationId, ProviderId, ProviderSessionId};

    fn provider_session(value: &str) -> ProviderSessionRef {
        ProviderSessionRef::new(
            ProviderInstanceRef::new(
                InstallationId::new("installation-1").expect("installation"),
                ProviderId::new("codex").expect("provider"),
            )
            .expect("provider instance"),
            ProviderSessionId::new(value).expect("session"),
        )
        .expect("session ref")
    }

    fn summary(value: &str, title: &str) -> SessionSummary {
        SessionSummary::new(
            provider_session(value),
            WorkspaceId::new("workspace-1").expect("workspace"),
            Some(title.to_string()),
            None,
            Some(1),
            SessionAvailability::Available,
        )
        .expect("summary")
    }

    #[test]
    fn picker_actions_never_embed_provider_session_identity() {
        let picker = SessionBrowserPicker {
            provider_id: ProviderId::new("codex").expect("provider"),
            workspace_label: "Project".to_string(),
            has_older: false,
            sessions: vec![summary("private-provider-session", "Fix tests")],
        };
        let (text, actions) = session_picker_card("opaque-token", &picker, 0).expect("card");
        let actions = serde_json::to_string(&actions).expect("actions");
        assert!(!text.contains("private-provider-session"));
        assert!(!actions.contains("private-provider-session"));
        assert!(text.starts_with("Recent Codex sessions"));
    }

    #[test]
    fn untitled_picker_rows_remain_distinguishable() {
        let untitled = SessionSummary::new(
            provider_session("private-provider-session"),
            WorkspaceId::new("workspace-1").expect("workspace"),
            None,
            None,
            Some(1),
            SessionAvailability::Available,
        )
        .expect("summary");

        assert_eq!(session_button_text(&untitled, 2), "Codex session 2");
    }
}

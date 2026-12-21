//! Approval cards, callbacks, and shared-thread status projection.

use super::*;

pub(super) async fn clear_approval(
    bot: &InlineClient,
    chat_id: i64,
    message_id: InlineId,
    text: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    edit_interactive_message_with_retry(
        bot,
        EditInteractiveMessageRequest {
            message: EditMessageRequest {
                entities: Vec::new(),
                chat_id: InlineId::new(chat_id),
                message_id,
                text: text.to_string(),
                external_id: None,
                parse_markdown: true,
            },
            actions: MessageActions::default(),
        },
    )
    .await?;
    Ok(())
}

pub(super) async fn clear_shared_approval_status(
    bot: &InlineClient,
    approval: &ApprovalRecord,
    text: &str,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let Some(message_id) = approval.origin_status_message_id else {
        return Ok(());
    };
    edit_message_with_retry(
        bot,
        EditMessageRequest {
            entities: Vec::new(),
            chat_id: InlineId::new(approval.origin_chat_id),
            message_id: InlineId::new(message_id),
            text: text.to_string(),
            external_id: None,
            parse_markdown: true,
        },
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {}

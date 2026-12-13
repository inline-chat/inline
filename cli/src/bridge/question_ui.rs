//! Provider-neutral question rendering and reply parsing for chat.

use super::*;

pub(super) async fn try_update_question_message(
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

#[cfg(test)]
mod tests {}

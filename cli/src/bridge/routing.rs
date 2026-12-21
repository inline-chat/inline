//! Inline-native message addressing for the local agent bridge.

use super::*;
use inline_client::MessageRecord;

/// The server's "Started a subthread: <title>" card. Once a new subthread
/// gets its first message, the server posts this in the parent chat as the
/// subthread's creator. It only announces the subthread: the message itself
/// arrives in the subthread, which is where it is answered.
pub(super) fn is_subthread_parent_card(message: &MessageRecord) -> bool {
    const PREFIX: &str = "Started a subthread: ";
    let MessageContent::Text { text } = &message.content else {
        return false;
    };
    let Some(title) = text.strip_prefix(PREFIX) else {
        return false;
    };
    let offset = PREFIX.encode_utf16().count() as i64;
    let length = title.encode_utf16().count() as i64;
    message.metadata.entities.iter().any(|entity| {
        entity.kind == "TYPE_THREAD"
            && entity.chat_id.is_some()
            && entity.offset == offset
            && entity.length == length
    })
}

#[cfg(test)]
mod tests {}

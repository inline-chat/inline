use inline_protocol::proto;
use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MessagePage {
    pub fetched_count: usize,
    pub returned_count: usize,
    pub next_offset_id: Option<i64>,
    pub filters_applied_to_page: bool,
}

impl MessagePage {
    pub fn new(messages: &[proto::Message], filters_applied_to_page: bool) -> Self {
        Self {
            fetched_count: messages.len(),
            returned_count: messages.len(),
            // Keep the cursor even when local filters remove every message.
            next_offset_id: messages
                .iter()
                .map(|message| message.id)
                .min()
                // Nothing is older than a chat's first message.
                .filter(|id| *id > 1),
            filters_applied_to_page,
        }
    }

    /// Fewer messages than were asked for means the chat's start was reached.
    pub fn ends_when_shorter_than(mut self, requested: usize) -> Self {
        if self.fetched_count < requested {
            self.next_offset_id = None;
        }
        self
    }
}

#[derive(Serialize)]
pub(crate) struct MessagePageOutput<T> {
    #[serde(flatten)]
    pub payload: T,
    pub page: MessagePage,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_short_page_has_nothing_older() {
        let messages = [7, 9].map(|id| proto::Message {
            id,
            ..Default::default()
        });
        let page = MessagePage::new(&messages, false);
        assert_eq!(
            page.clone().ends_when_shorter_than(2).next_offset_id,
            Some(7)
        );
        assert_eq!(page.ends_when_shorter_than(3).next_offset_id, None);
    }

    #[test]
    fn filtered_empty_page_retains_the_scanned_cursor_and_existing_fields() {
        let mut payload = proto::SearchMessagesResult {
            total_count: None,
            seq: Some(41),
            messages: vec![
                proto::Message {
                    id: 20,
                    ..Default::default()
                },
                proto::Message {
                    id: 10,
                    ..Default::default()
                },
            ],
        };
        let mut page = MessagePage::new(&payload.messages, true);
        payload.messages.clear();
        page.returned_count = 0;
        let json = serde_json::to_value(MessagePageOutput { payload, page }).unwrap();
        assert_eq!(json["messages"], serde_json::json!([]));
        assert_eq!(json["seq"], 41);
        assert_eq!(json["page"]["nextOffsetId"], 10);
        assert_eq!(json["page"]["fetchedCount"], 2);
        assert_eq!(json["page"]["returnedCount"], 0);
        assert!(json["page"]["filtersAppliedToPage"].as_bool().unwrap());
    }
}

use inline_protocol::proto;
use serde::Serialize;

use crate::errors::CliError;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ForwardReceipt {
    pub from_peer: proto::InputPeer,
    pub to_peer: proto::InputPeer,
    pub completed: bool,
    pub forwarded: Vec<ForwardedMessage>,
    /// Sources that no longer exist: the server skips them and forwards the rest. Left out when none did.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub missing_message_ids: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ForwardedMessage {
    source_message_id: String,
    destination_message_id: String,
}

#[derive(Serialize)]
pub(crate) struct ForwardOutput<'a> {
    #[serde(flatten)]
    pub payload: &'a proto::ForwardMessagesResult,
    #[serde(flatten)]
    pub receipt: &'a ForwardReceipt,
}

/// The delivered messages: one updateMessageId per source that exists, in request order.
fn destination_ids(payload: &proto::ForwardMessagesResult) -> Vec<i64> {
    payload
        .updates
        .iter()
        .filter_map(|update| match &update.update {
            Some(proto::update::Update::UpdateMessageId(receipt)) => Some(receipt.message_id),
            _ => None,
        })
        .collect()
}

/// Some sources were skipped, and only the server can say which.
pub(crate) fn skipped_some(source_ids: &[i64], payload: &proto::ForwardMessagesResult) -> bool {
    (1..source_ids.len()).contains(&destination_ids(payload).len())
}

/// `missing_ids` are the sources the server no longer has.
pub(crate) fn build_forward_receipt(
    from_peer: proto::InputPeer,
    to_peer: proto::InputPeer,
    source_ids: &[i64],
    missing_ids: &[i64],
    payload: &proto::ForwardMessagesResult,
) -> Result<ForwardReceipt, CliError> {
    let destination_ids = destination_ids(payload);
    let source_ids: Vec<_> = source_ids
        .iter()
        .filter(|id| !missing_ids.contains(id))
        .collect();
    if source_ids.len() != destination_ids.len() || destination_ids.iter().any(|id| *id <= 0) {
        return Err(CliError {
            code: "invalid_forward_receipt",
            message: "Forwarding returned an incomplete receipt".into(),
            hint: Some("Messages may already have been delivered. Inspect the destination before retrying; forwarding is not idempotent.".into()),
            examples: Vec::new(),
        });
    }
    Ok(ForwardReceipt {
        from_peer,
        to_peer,
        completed: true,
        forwarded: source_ids
            .iter()
            .zip(destination_ids)
            .map(|(source, destination)| ForwardedMessage {
                source_message_id: source.to_string(),
                destination_message_id: destination.to_string(),
            })
            .collect(),
        missing_message_ids: missing_ids.iter().map(ToString::to_string).collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(ids: &[i64]) -> proto::ForwardMessagesResult {
        proto::ForwardMessagesResult {
            updates: ids
                .iter()
                .map(|id| proto::Update {
                    update: Some(proto::update::Update::UpdateMessageId(
                        proto::UpdateMessageId {
                            message_id: *id,
                            ..Default::default()
                        },
                    )),
                    ..Default::default()
                })
                .collect(),
        }
    }

    #[test]
    fn maps_duplicate_sources_in_request_order_and_preserves_raw_output() {
        let payload = result(&[100, 101, 102]);
        let receipt = build_forward_receipt(
            Default::default(),
            Default::default(),
            &[9, 3, 9],
            &[],
            &payload,
        )
        .unwrap();
        let json = serde_json::to_value(ForwardOutput {
            payload: &payload,
            receipt: &receipt,
        })
        .unwrap();
        assert_eq!(
            json["updates"],
            serde_json::to_value(&payload).unwrap()["updates"]
        );
        assert_eq!(json["forwarded"][0]["sourceMessageId"], "9");
        assert_eq!(json["forwarded"][1]["destinationMessageId"], "101");
        assert_eq!(json["forwarded"][2]["sourceMessageId"], "9");
        assert!(json.get("missingMessageIds").is_none());
        assert!(
            serde_json::to_value(&receipt)
                .unwrap()
                .get("updates")
                .is_none()
        );
    }

    #[test]
    fn names_the_sources_that_are_gone_and_maps_the_rest() {
        let payload = result(&[100, 101]);
        assert!(skipped_some(&[9, 3, 9], &payload));
        let receipt = build_forward_receipt(
            Default::default(),
            Default::default(),
            &[9, 3, 9],
            &[3],
            &payload,
        )
        .unwrap();
        let json = serde_json::to_value(&receipt).unwrap();
        assert_eq!(json["completed"], true);
        assert_eq!(json["missingMessageIds"], serde_json::json!(["3"]));
        assert_eq!(json["forwarded"][1]["sourceMessageId"], "9");
        assert_eq!(json["forwarded"][1]["destinationMessageId"], "101");
    }

    #[test]
    fn asks_what_is_gone_only_when_some_but_not_all_arrived() {
        assert!(!skipped_some(&[9, 3], &result(&[100, 101])));
        assert!(!skipped_some(&[9, 3], &result(&[])));
        assert!(!skipped_some(&[9], &result(&[100])));
    }

    #[test]
    fn refuses_unverifiable_receipts_after_a_write() {
        for ids in [&[100][..], &[100, 0][..], &[100, 101, 102][..]] {
            let error = build_forward_receipt(
                Default::default(),
                Default::default(),
                &[9, 3],
                &[],
                &result(ids),
            )
            .err()
            .unwrap();
            assert_eq!(error.code, "invalid_forward_receipt");
            assert!(error.hint.unwrap().contains("before retrying"));
        }
    }
}

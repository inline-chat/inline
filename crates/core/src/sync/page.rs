//! `getUpdates` page validation: every advanced sequence is accounted for
//! exactly once, as an update or a classified skip.

use super::RepairReason;
use super::keys::seq_of;
use inline_protocol::proto;
use proto::get_updates_result::ResultType;
use proto::sync_skipped_sequence::Reason;
use std::collections::{BTreeMap, BTreeSet};

/// A server response this client cannot trust.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Malformed(pub &'static str);

/// What a validated page asks for.
#[derive(Debug)]
pub(crate) enum Page {
    /// Only a snapshot covering `through` can bring the bucket there.
    Repair {
        through: i64,
        date: i64,
        reason: RepairReason,
    },
    /// Apply these updates and move the cursor to `through` (which may equal
    /// the start for an empty page).
    Apply {
        through: i64,
        date: i64,
        updates: BTreeMap<i64, proto::Update>,
        skipped: BTreeSet<i64>,
        sidecars: Option<proto::UpdateSidecars>,
        final_page: bool,
    },
}

pub(crate) fn validate(start: i64, response: proto::GetUpdatesResult) -> Result<Page, Malformed> {
    let result_type = ResultType::try_from(response.result_type)
        .map_err(|_| Malformed("unknown page result type"))?;
    if result_type == ResultType::TooLong {
        if response.seq <= start {
            return Err(Malformed("TOO_LONG did not advance"));
        }
        return Ok(Page::Repair {
            through: response.seq,
            date: response.date,
            reason: RepairReason::TooLong,
        });
    }
    if !matches!(result_type, ResultType::Slice | ResultType::Empty) {
        return Err(Malformed("invalid page result type"));
    }
    if response.seq < start {
        return Err(Malformed("page cursor moved backwards"));
    }
    let through = response.seq;
    let in_envelope = |seq: i64| seq > start && seq <= through;

    let mut updates = BTreeMap::new();
    let mut accounted = 0_i64;
    for update in response.updates {
        let seq = seq_of(&update);
        if !in_envelope(seq) {
            return Err(Malformed("page update outside its cursor envelope"));
        }
        if updates.insert(seq, update).is_some() {
            return Err(Malformed("page repeated a sequence"));
        }
        accounted += 1;
    }
    let mut skipped = BTreeSet::new();
    let mut requires_snapshot = false;
    for skip in &response.skipped_sequences {
        if !in_envelope(skip.seq) {
            return Err(Malformed("skipped sequence outside its cursor envelope"));
        }
        match Reason::try_from(skip.reason) {
            Ok(Reason::IrrelevantToBucket) => {}
            // A reason this build does not know: a snapshot is always right.
            _ => requires_snapshot = true,
        }
        if updates.contains_key(&skip.seq) || !skipped.insert(skip.seq) {
            return Err(Malformed("page accounted for a sequence twice"));
        }
        accounted += 1;
    }
    if accounted != through - start {
        return Err(Malformed(
            "page did not account for every advanced sequence",
        ));
    }
    if requires_snapshot {
        return Ok(Page::Repair {
            through,
            date: response.date,
            reason: RepairReason::Skipped,
        });
    }
    // An update this build cannot read is accounted for and not applied: the
    // server is newer than the client.
    updates.retain(|_, update| update.update.is_some());
    // The server marks a page EMPTY whenever it carries no updates, even when
    // skipped sequences moved the cursor; only `final` says the head is reached.
    let empty = result_type == ResultType::Empty && through == start;
    let sidecars = response.sidecars.filter(has_sidecars);
    Ok(Page::Apply {
        through,
        date: response.date,
        updates,
        skipped,
        sidecars,
        final_page: response.r#final.unwrap_or(false) || empty,
    })
}

fn has_sidecars(sidecars: &proto::UpdateSidecars) -> bool {
    !sidecars.users.is_empty()
        || !sidecars.chats.is_empty()
        || !sidecars.dialogs.is_empty()
        || !sidecars.spaces.is_empty()
        || !sidecars.user_groups.is_empty()
}

/// Whether a buffered live update and a fetched one at the same sequence are
/// the same effect. A live copy can name a DM by the sender's peer while the
/// stored copy names it for the viewer.
pub(crate) fn same_effect(left: &proto::Update, right: &proto::Update) -> bool {
    use proto::update::Update;
    if left == right {
        return true;
    }
    let same_message =
        |left: Option<&proto::Message>, right: Option<&proto::Message>| match (left, right) {
            (Some(left), Some(right)) => {
                left.id == right.id
                    && left.chat_id == right.chat_id
                    && left.from_id == right.from_id
            }
            _ => false,
        };
    match (left.update.as_ref(), right.update.as_ref()) {
        (Some(Update::NewMessage(left)), Some(Update::NewMessage(right))) => {
            same_message(left.message.as_ref(), right.message.as_ref())
        }
        (Some(Update::EditMessage(left)), Some(Update::EditMessage(right))) => {
            same_message(left.message.as_ref(), right.message.as_ref())
        }
        (Some(Update::DeleteMessages(left)), Some(Update::DeleteMessages(right))) => {
            !left.message_ids.is_empty() && left.message_ids == right.message_ids
        }
        (Some(Update::MessageActionInvoked(left)), Some(Update::MessageActionInvoked(right))) => {
            left.interaction_id == right.interaction_id
        }
        (Some(Update::MessageActionAnswered(left)), Some(Update::MessageActionAnswered(right))) => {
            left.interaction_id == right.interaction_id
        }
        _ => false,
    }
}

/// Whether the server's stored copy of this update can lack something the live
/// one has: it never keeps a form's secret answers or an answer's private link.
pub(crate) fn stored_without_secrets(update: &proto::Update) -> bool {
    use proto::update::Update;
    matches!(
        update.update,
        Some(Update::MessageActionInvoked(_) | Update::MessageActionAnswered(_))
    )
}

/// Whether a fetched update says something else than the live copy of the same
/// sequence. A skip does not: the server leaves out what a later update
/// replaces.
pub(crate) fn contradicts(fetched: &proto::Update, live: &proto::Update) -> bool {
    !matches!(fetched.update, Some(proto::update::Update::ChatSkipPts(_)))
        && !same_effect(fetched, live)
}

pub(crate) fn max_date<'a>(updates: impl IntoIterator<Item = &'a proto::Update>) -> i64 {
    updates
        .into_iter()
        .filter_map(|update| update.date)
        .max()
        .unwrap_or_default()
}

//! Inline messages and grants in the group layer's terms.

use std::collections::HashMap;

use inline_agent_bridge::group::{
    Author, AuthorKind, Conversation, Grants, GroupMessage, Mention, MessageEntity, ReplyRef,
    SentVia,
};
use inline_client::{MessageContent, MessageRecord};
use inline_protocol::proto;

/// What the runtime knows about the message's chat and authors.
pub(crate) struct MessageFacts<'a> {
    pub bot_user_id: i64,
    pub bot_username: &'a str,
    pub conversation: Conversation,
    /// Author of the replied-to message (0 when unknown); `None` without a
    /// reply.
    pub reply_author: Option<i64>,
    /// The replied-to message mentions this message's author.
    pub reply_mentions_author: bool,
    /// For a bot author, the person it acts for, when known.
    pub author_owner: Option<i64>,
    pub author_name: String,
}

pub(crate) fn message_text(content: &MessageContent) -> &str {
    match content {
        MessageContent::Text { text } => text,
        MessageContent::Media { caption, .. } => caption.as_deref().unwrap_or_default(),
        _ => "",
    }
}

/// An agent wrote it: a bot sent it, or it was signed by an agent writing
/// for its sender (`inline` CLI posts from Codex or Claude Code, "via Codex").
pub(crate) fn is_agent_authored(message: &MessageRecord) -> bool {
    message.metadata.sender_is_bot == Some(true) || message.metadata.via.is_some()
}

pub(crate) fn is_agent_edit(message: &MessageRecord) -> bool {
    is_agent_authored(message)
        && (message
            .metadata
            .revision
            .is_some_and(|revision| revision > 0)
            || message.metadata.edit_timestamp.is_some())
}

pub(crate) fn group_message(message: &MessageRecord, facts: MessageFacts<'_>) -> GroupMessage {
    let text = message_text(&message.content).to_owned();
    let units = text.encode_utf16().collect::<Vec<_>>();
    let entities = message
        .metadata
        .entities
        .iter()
        .filter_map(|entity| {
            let offset = u32::try_from(entity.offset).ok()?;
            let length = u32::try_from(entity.length).ok()?;
            match entity.kind.as_str() {
                "TYPE_MENTION" => Some(MessageEntity::Mention {
                    offset,
                    length,
                    target: Mention::User {
                        user_id: entity.user_id?.get(),
                    },
                }),
                "TYPE_GROUP_MENTION" => Some(MessageEntity::Mention {
                    offset,
                    length,
                    target: Mention::Group,
                }),
                "TYPE_BOT_COMMAND" => {
                    let raw = command_text(message, &units, offset, length)?;
                    let (name, text_target) =
                        command_parts(&raw, facts.bot_user_id, facts.bot_username);
                    // Apps insert a bare `/cmd` when one bot offers it and carry
                    // that bot on the entity; the server fills it in for typed
                    // commands too. Prefer it over the `@bot` text suffix.
                    let target = match entity.user_id.map(|id| id.get()) {
                        Some(id) if id == facts.bot_user_id => Some(facts.bot_user_id),
                        Some(_) => Some(-1),
                        None => text_target,
                    };
                    Some(MessageEntity::Command {
                        offset,
                        length,
                        name,
                        target_user_id: target,
                    })
                }
                "TYPE_THREAD" => Some(MessageEntity::Link {
                    chat_id: entity.chat_id?.get(),
                    message_id: None,
                }),
                _ => None,
            }
        })
        .collect();
    let is_bot = message.metadata.sender_is_bot.unwrap_or(false);
    // A signed message is an agent's, written for the person who sent it: it
    // needs a mention or reply like any agent's, and never wakes its own
    // thread's work by being there.
    let signed = (!is_bot).then_some(message.metadata.via.as_ref()).flatten();
    let display_name = match signed.and_then(|via| via.name.as_deref()) {
        Some(agent) => format!("{} via {agent}", facts.author_name),
        None => facts.author_name,
    };
    GroupMessage {
        chat_id: message.chat_id.get(),
        message_id: message.message_id.get(),
        author: Author {
            user_id: message.sender_id.get(),
            display_name,
            kind: if is_bot {
                AuthorKind::Agent {
                    owner_user_id: facts.author_owner,
                    work: None,
                }
            } else if signed.is_some() {
                AuthorKind::Agent {
                    owner_user_id: Some(message.sender_id.get()),
                    work: None,
                }
            } else {
                AuthorKind::Human
            },
        },
        conversation: facts.conversation,
        via: SentVia::Composer,
        text,
        entities,
        reply_to: message.reply_to_message_id.zip(facts.reply_author).map(
            |(message_id, author)| ReplyRef {
                message_id: message_id.get(),
                author_user_id: author,
                mentions_author: facts.reply_mentions_author,
            },
        ),
        sent_at: message.timestamp,
    }
}

/// The message as the agent reads it: with the Markdown its author typed,
/// which the apps keep beside the text. Whom it is for is decided without.
pub(crate) fn as_typed(message: &MessageRecord, group: &GroupMessage) -> GroupMessage {
    // Formatting over a command is not part of it: the agent runs "/deploy",
    // not "**/deploy".
    let command = group.command().and_then(|_| {
        group.entities.iter().find_map(|entity| match entity {
            MessageEntity::Command { offset, length, .. } => {
                Some((i64::from(*offset), i64::from(*offset + *length)))
            }
            _ => None,
        })
    });
    let mut entities = message.metadata.entities.clone();
    if let Some((start, end)) = command {
        entities.retain(|entity| entity.offset >= end || entity.offset + entity.length <= start);
    }
    let marks = crate::bridge::markdown_marks(&group.text, &entities);
    let mut typed = group.clone();
    if marks.is_empty() {
        return typed;
    }
    typed.text = crate::bridge::with_marks(&group.text, &marks);
    // Marks before an entity move it; those inside make it longer.
    let marks: Vec<(u32, u32)> = marks
        .iter()
        .map(|(byte, mark)| {
            let units = |text: &str| text.encode_utf16().count() as u32;
            (units(&group.text[..*byte]), units(mark))
        })
        .collect();
    let added = |count: &dyn Fn(u32) -> bool| -> u32 {
        let before = marks.iter().filter(|(at, _)| count(*at));
        before.map(|(_, units)| units).sum()
    };
    for entity in &mut typed.entities {
        if let MessageEntity::Mention { offset, length, .. }
        | MessageEntity::Command { offset, length, .. } = entity
        {
            let (start, end) = (*offset, *offset + *length);
            let moved = added(&|at| at <= start);
            *offset += moved;
            *length += added(&|at| at < end) - moved;
        }
    }
    typed
}

/// A message's text as [`as_typed`], for one that is only read.
pub(crate) fn typed_text(message: &MessageRecord) -> String {
    let text = message_text(&message.content);
    let marks = crate::bridge::markdown_marks(text, &message.metadata.entities);
    crate::bridge::with_marks(text, &marks)
}

/// The command a message starts with ("stop"), whichever bot it is for.
pub(crate) fn command_name(message: &MessageRecord) -> Option<String> {
    let units = message_text(&message.content)
        .encode_utf16()
        .collect::<Vec<_>>();
    message
        .metadata
        .entities
        .iter()
        .filter(|entity| entity.kind == "TYPE_BOT_COMMAND")
        .find_map(|entity| {
            let offset = u32::try_from(entity.offset).ok()?;
            let length = u32::try_from(entity.length).ok()?;
            command_text(message, &units, offset, length)
        })
        .map(|raw| command_parts(&raw, 0, "").0)
}

/// A command entity's text. A pasted transcript can carry command entities
/// far inside its tool output: only a command at the start, optionally after
/// structured mentions, is an action.
fn command_text(
    message: &MessageRecord,
    units: &[u16],
    offset: u32,
    length: u32,
) -> Option<String> {
    let start = offset as usize;
    if !has_command_prefix(message, units, start) {
        return None;
    }
    let end = start.checked_add(length as usize)?.min(units.len());
    Some(String::from_utf16_lossy(units.get(start..end)?))
}

fn has_command_prefix(message: &MessageRecord, units: &[u16], start: usize) -> bool {
    let Some(prefix) = units.get(..start) else {
        return false;
    };
    let mut prefix = prefix.to_vec();
    let mut mentioned = false;
    for entity in &message.metadata.entities {
        if matches!(entity.kind.as_str(), "TYPE_CODE" | "TYPE_PRE")
            && entity.offset >= 0
            && entity.length > 0
            && entity.offset as u64 <= start as u64
            && (start as u64) < (entity.offset as u64).saturating_add(entity.length as u64)
        {
            return false;
        }
        if !matches!(entity.kind.as_str(), "TYPE_MENTION" | "TYPE_GROUP_MENTION") {
            continue;
        }
        let (Ok(offset), Ok(length)) = (
            usize::try_from(entity.offset),
            usize::try_from(entity.length),
        ) else {
            continue;
        };
        if let Some(end) = offset.checked_add(length)
            && let Some(mention) = prefix.get_mut(offset..end)
        {
            mention.fill(u16::from(b' '));
            mentioned = true;
        }
    }
    String::from_utf16(&prefix).is_ok_and(|prefix| {
        prefix.chars().all(|character| {
            character.is_whitespace() || (mentioned && matches!(character, ',' | ':' | ';' | '&'))
        })
    })
}

/// How long a request stays open for its answer to come back as a hand-back.
pub(crate) const HAND_BACK_WINDOW_SECS: i64 = 7 * 24 * 3600;

/// Whether this agent's fetched message asked `user_id` something: it starts
/// by mentioning them (the leading run of mentions, as addressing works) and
/// is recent. A mention later in the text ("as @sam said") isn't a request.
pub(crate) fn asked(message: &proto::Message, user_id: i64) -> bool {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs() as i64);
    asked_at(message, user_id, now)
}

fn asked_at(message: &proto::Message, user_id: i64, now: i64) -> bool {
    use proto::message_entity::Entity;
    if message.date <= 0 || now.saturating_sub(message.date) > HAND_BACK_WINDOW_SECS {
        return false;
    }
    let text = message.message.as_deref().unwrap_or_default();
    let units = text.encode_utf16().collect::<Vec<_>>();
    let mut mentions = message
        .entities
        .iter()
        .flat_map(|entities| entities.entities.iter())
        .filter_map(|entity| match &entity.entity {
            Some(Entity::Mention(mention)) => Some((entity.offset, entity.length, mention.user_id)),
            _ => None,
        })
        .collect::<Vec<_>>();
    mentions.sort_by_key(|(offset, _, _)| *offset);
    let mut cursor = 0_usize;
    for (offset, length, mentioned) in mentions {
        let (Ok(offset), Ok(length)) = (usize::try_from(offset), usize::try_from(length)) else {
            break;
        };
        if offset < cursor {
            continue;
        }
        let Some(end) = offset.checked_add(length).filter(|end| *end <= units.len()) else {
            break;
        };
        let gap_ok = char::decode_utf16(units[cursor..offset].iter().copied())
            .all(|unit| unit.is_ok_and(|c| c.is_whitespace() || [',', ':', ';', '&'].contains(&c)));
        if length == 0 || !gap_ok {
            break;
        }
        if mentioned == user_id {
            return true;
        }
        cursor = end;
    }
    false
}

/// `/stop@claude_bot` → (`stop`, target). A suffix naming another bot gets a
/// target that is never this bot, so the command is for someone else.
fn command_parts(raw: &str, bot_user_id: i64, bot_username: &str) -> (String, Option<i64>) {
    let raw = raw.trim().trim_start_matches('/');
    match raw.split_once('@') {
        Some((name, username)) if username.eq_ignore_ascii_case(bot_username) => {
            (name.to_ascii_lowercase(), Some(bot_user_id))
        }
        Some((name, _)) => (name.to_ascii_lowercase(), Some(-1)),
        None => (raw.to_ascii_lowercase(), None),
    }
}

/// Grants by user from `listAgentGrants`. The owner is never in the list.
pub(crate) fn grants_by_user(result: &proto::ListAgentGrantsResult) -> HashMap<i64, Grants> {
    result
        .grants
        .iter()
        .filter(|grant| grant.user_id > 0)
        .map(|grant| (grant.user_id, grants_from_operations(&grant.operations)))
        .collect()
}

/// Whether any grant names a space or a user group: their members can only be
/// resolved by the server (`getAgentAccess`).
pub(crate) fn has_scoped_grants(result: &proto::ListAgentGrantsResult) -> bool {
    result.grants.iter().any(|grant| grant.user_id <= 0)
}

pub(crate) fn grants_from_operations(operations: &[i32]) -> Grants {
    use proto::AgentGrantOperation as Operation;
    let mut grants = Grants::NONE;
    for operation in operations {
        match Operation::try_from(*operation) {
            Ok(Operation::Invoke) => grants.invoke = true,
            Ok(Operation::Steer) => grants.steer = true,
            Ok(Operation::Approve) => grants.approve = true,
            Ok(Operation::Configure) => grants.configure = true,
            _ => {}
        }
    }
    grants
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_agent_bridge::group::{AddresseeKind, DirectReason, classify_addressee};
    use inline_client::{InlineId, MessageEntityRecord, MessageMetadata};

    const BOT: i64 = 99;

    fn record(text: &str, entities: Vec<MessageEntityRecord>) -> MessageRecord {
        MessageRecord {
            chat_id: InlineId::new(5),
            message_id: InlineId::new(10),
            sender_id: InlineId::new(7),
            timestamp: 1,
            is_outgoing: false,
            content: MessageContent::Text {
                text: text.to_owned(),
            },
            reply_to_message_id: None,
            metadata: MessageMetadata {
                entities,
                ..Default::default()
            },
            transaction: None,
        }
    }

    fn entity(kind: &str, offset: i64, length: i64, user_id: Option<i64>) -> MessageEntityRecord {
        MessageEntityRecord {
            kind: kind.to_owned(),
            offset,
            length,
            user_id: user_id.map(InlineId::new),
            agent_id: None,
            group_id: None,
            chat_id: None,
            value: None,
        }
    }

    fn facts() -> MessageFacts<'static> {
        MessageFacts {
            bot_user_id: BOT,
            bot_username: "codex_bot",
            conversation: Conversation::Group,
            reply_author: None,
            reply_mentions_author: false,
            author_owner: None,
            author_name: "Mo".into(),
        }
    }

    #[test]
    fn a_message_names_the_command_it_starts_with() {
        let command = |offset, length| entity("TYPE_BOT_COMMAND", offset, length, None);
        let name = |text: &str, entities| command_name(&record(text, entities));
        assert_eq!(name("/Stop", vec![command(0, 5)]).as_deref(), Some("stop"));
        assert_eq!(
            name("/stop@codex_bot now", vec![command(0, 15)]).as_deref(),
            Some("stop")
        );
        assert_eq!(
            name(
                "@Codex /stop",
                vec![entity("TYPE_MENTION", 0, 6, Some(BOT)), command(7, 5)]
            )
            .as_deref(),
            Some("stop")
        );
        assert_eq!(name("please /stop", vec![command(7, 5)]), None);
        assert_eq!(name("stop", Vec::new()), None);
    }

    #[test]
    fn a_signed_message_is_an_agents_even_in_its_owners_work_thread() {
        let mut message = record("pushed the fix", Vec::new());
        message.metadata.via = Some(inline_client::MessageViaRecord {
            app: Some("codex".into()),
            bot_user_id: None,
            name: Some("Codex".into()),
        });
        let group = group_message(
            &message,
            MessageFacts {
                conversation: Conversation::WorkThread,
                ..facts()
            },
        );
        assert_eq!(group.author.display_name, "Mo via Codex");
        assert!(group.author.kind.is_agent());
        assert_eq!(classify_addressee(&group, BOT), AddresseeKind::Unaddressed);
        assert!(is_agent_authored(&message));
        // Unsigned, the owner's message in the work thread is for this agent.
        message.metadata.via = None;
        let group = group_message(
            &message,
            MessageFacts {
                conversation: Conversation::WorkThread,
                ..facts()
            },
        );
        assert_eq!(
            classify_addressee(&group, BOT),
            AddresseeKind::Me {
                reason: DirectReason::WorkThread
            }
        );
    }

    #[test]
    fn a_leading_mention_of_another_user_is_for_them() {
        let message = group_message(
            &record(
                "@dena can you check @codex",
                vec![
                    entity("TYPE_MENTION", 0, 5, Some(8)),
                    entity("TYPE_MENTION", 20, 6, Some(BOT)),
                ],
            ),
            facts(),
        );
        assert_eq!(classify_addressee(&message, BOT), AddresseeKind::Others);
    }

    #[test]
    fn commands_keep_their_target() {
        let message = group_message(
            &record(
                "/stop@codex_bot",
                vec![entity("TYPE_BOT_COMMAND", 0, 15, None)],
            ),
            facts(),
        );
        assert_eq!(message.command(), Some(("stop", Some(BOT))));
        let other = group_message(
            &record(
                "/stop@claude_bot",
                vec![entity("TYPE_BOT_COMMAND", 0, 16, None)],
            ),
            facts(),
        );
        assert_eq!(classify_addressee(&other, BOT), AddresseeKind::Others);
    }

    #[test]
    fn bare_commands_use_the_entity_target() {
        let text = "/allowlist @dena @vlad";
        let mine = group_message(
            &record(
                text,
                vec![
                    entity("TYPE_BOT_COMMAND", 0, 10, Some(BOT)),
                    entity("TYPE_MENTION", 11, 5, Some(8)),
                    entity("TYPE_MENTION", 17, 5, Some(9)),
                ],
            ),
            facts(),
        );
        assert_eq!(mine.command(), Some(("allowlist", Some(BOT))));
        assert_eq!(
            classify_addressee(&mine, BOT),
            AddresseeKind::Me {
                reason: DirectReason::Command
            }
        );

        let theirs = group_message(
            &record(text, vec![entity("TYPE_BOT_COMMAND", 0, 10, Some(42))]),
            facts(),
        );
        assert_eq!(classify_addressee(&theirs, BOT), AddresseeKind::Others);
    }

    #[test]
    fn pasted_command_examples_are_content() {
        for text in [
            "Working\n2588: * command: /model <name>, the /config Model row",
            "Please explain /stop without stopping this run",
            "```\n/model opus\n```",
        ] {
            let start = text.find('/').unwrap();
            let command = text[start..].split_whitespace().next().unwrap();
            let message = group_message(
                &record(
                    text,
                    vec![entity(
                        "TYPE_BOT_COMMAND",
                        start as i64,
                        command.len() as i64,
                        None,
                    )],
                ),
                facts(),
            );
            assert_eq!(message.command(), None, "{text}");
        }
    }

    #[test]
    fn commands_after_leading_mentions_still_work_with_utf16_offsets() {
        let text = "  @🤖 /model opus";
        let offset = text[..text.find('/').unwrap()].encode_utf16().count() as i64;
        let message = group_message(
            &record(
                text,
                vec![
                    entity("TYPE_MENTION", 2, 3, Some(BOT)),
                    entity("TYPE_BOT_COMMAND", offset, 6, None),
                ],
            ),
            facts(),
        );
        assert_eq!(message.command(), Some(("model", None)));
    }

    #[test]
    fn a_literal_command_in_a_code_block_is_not_an_action() {
        for kind in ["TYPE_CODE", "TYPE_PRE"] {
            let message = group_message(
                &record(
                    "/stop",
                    vec![
                        entity("TYPE_BOT_COMMAND", 0, 5, None),
                        entity(kind, 0, 5, None),
                    ],
                ),
                facts(),
            );
            assert_eq!(message.command(), None);
        }
    }

    #[test]
    fn leading_mention_separators_keep_commands_actionable() {
        for prefix in ["@Codex: ", "@Codex; ", "@Alice, @Codex & "] {
            let text = format!("{prefix}/stop");
            let mentions: Vec<_> = ["@Alice", "@Codex"]
                .into_iter()
                .filter_map(|name| {
                    prefix.find(name).map(|offset| {
                        entity("TYPE_MENTION", offset as i64, name.len() as i64, Some(BOT))
                    })
                })
                .chain(std::iter::once(entity(
                    "TYPE_BOT_COMMAND",
                    prefix.len() as i64,
                    5,
                    None,
                )))
                .collect();
            assert_eq!(
                group_message(&record(&text, mentions), facts()).command(),
                Some(("stop", None))
            );
        }
    }

    #[test]
    fn streamed_agent_edits_are_distinct_from_new_input_and_human_edits() {
        let mut message = record("Working", vec![]);
        message.metadata.sender_is_bot = Some(true);
        assert!(!is_agent_edit(&message));
        message.metadata.revision = Some(90);
        assert!(is_agent_edit(&message));
        message.metadata.revision = Some(0);
        message.metadata.edit_timestamp = Some(1);
        assert!(is_agent_edit(&message));
        message.metadata.sender_is_bot = Some(false);
        assert!(!is_agent_edit(&message));
    }

    #[test]
    fn bot_authors_carry_their_owner_and_replies_their_hand_back_fact() {
        let mut bot_record = record("The tests pass.", Vec::new());
        bot_record.metadata.sender_is_bot = Some(true);
        bot_record.reply_to_message_id = Some(InlineId::new(4));
        let message = group_message(
            &bot_record,
            MessageFacts {
                reply_author: Some(BOT),
                reply_mentions_author: true,
                author_owner: Some(3),
                ..facts()
            },
        );
        assert_eq!(
            message.author.kind,
            AuthorKind::Agent {
                owner_user_id: Some(3),
                work: None
            }
        );
        assert_eq!(
            message.reply_to,
            Some(ReplyRef {
                message_id: 4,
                author_user_id: BOT,
                mentions_author: true,
            })
        );
        assert!(inline_agent_bridge::group::is_hand_back(&message, BOT));
    }

    fn mention_at(offset: i64, length: i64, user_id: i64) -> proto::MessageEntity {
        proto::MessageEntity {
            r#type: proto::message_entity::Type::Mention as i32,
            offset,
            length,
            entity: Some(proto::message_entity::Entity::Mention(
                proto::message_entity::MessageEntityMention {
                    user_id,
                    agent_id: None,
                },
            )),
        }
    }

    fn sent(text: &str, date: i64, entities: Vec<proto::MessageEntity>) -> proto::Message {
        proto::Message {
            id: 4,
            from_id: BOT,
            date,
            message: Some(text.to_owned()),
            entities: Some(proto::MessageEntities { entities }),
            ..Default::default()
        }
    }

    #[test]
    fn only_a_recent_message_that_starts_by_mentioning_them_asked_them() {
        let now = 1_000_000_000;
        let ask = sent(
            "@Dena, @Sam: is it out?",
            now - 60,
            vec![mention_at(0, 5, 41), mention_at(7, 4, 42)],
        );
        assert!(asked_at(&ask, 41, now));
        assert!(asked_at(&ask, 42, now));
        assert!(!asked_at(&ask, 43, now));
        // A mention later in the text is a reference, not a request.
        let reference = sent("as @Dena said, done", now - 60, vec![mention_at(3, 5, 41)]);
        assert!(!asked_at(&reference, 41, now));
        // Old requests don't keep a door open.
        let old = sent(
            "@Dena ok?",
            now - HAND_BACK_WINDOW_SECS - 1,
            vec![mention_at(0, 5, 41)],
        );
        assert!(!asked_at(&old, 41, now));
        assert!(!asked_at(&proto::Message::default(), 41, now));
    }

    #[test]
    fn grants_map_operations() {
        let result = proto::ListAgentGrantsResult {
            grants: vec![proto::AgentGrant {
                user_id: 8,
                operations: vec![
                    proto::AgentGrantOperation::Invoke as i32,
                    proto::AgentGrantOperation::Approve as i32,
                ],
                ..Default::default()
            }],
            ..Default::default()
        };
        let grants = grants_by_user(&result);
        assert!(grants[&8].invoke && grants[&8].approve && !grants[&8].steer);
    }
}

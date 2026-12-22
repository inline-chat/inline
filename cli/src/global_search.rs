//! `inline search` without a chat: every chat the signed-in person can see.

use std::collections::{HashMap, HashSet};

use inline_protocol::proto;
use serde::Serialize;

use crate::auth::{self, AuthStore};
use crate::chat_output::chat_display_name;
use crate::config::Config;
use crate::errors::CliError;
use crate::output::{self, JsonFormat, terminal_text, user_display_name};
use crate::validation::{
    parse_time_filters, validate_message_limit, validate_optional_positive_id_arg,
    validate_table_only_list_flags,
};
use crate::{AuthenticatedRealtime, MessagesSearchArgs, connect_authenticated_realtime};

type CliResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

/// The most results the server returns at once.
const MAX_LIMIT: i32 = 50;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Hit {
    chat_id: i64,
    message_id: i64,
    date: i64,
    from_user_id: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sender_name: Option<String>,
    /// The matching parts of the text, and of an attached file's name.
    excerpts: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    hits: Vec<Hit>,
    /// Pass as `--cursor` for the next results.
    next_cursor: Option<String>,
    /// Some messages in reach are not searchable yet, so results may be missing.
    index_incomplete: bool,
}

pub(crate) fn input(args: &MessagesSearchArgs) -> CliResult<proto::SearchMessagesGlobalInput> {
    let queries = args
        .search_text
        .as_ref()
        .map(std::slice::from_ref)
        .unwrap_or(args.query.as_slice());
    let query = match queries {
        [] => "",
        [query] => query.trim(),
        _ => {
            return Err(CliError::invalid_args(
                "Search across chats takes one query. Run one search per query, or add --chat-id.",
            )
            .into());
        }
    };
    if query.is_empty() {
        return Err(CliError::invalid_args(
            "Search across chats needs words to search for. To list a chat's media, add --chat-id or --user-id.",
        )
        .into());
    }
    if args.offset_id.is_some() || args.translate.is_some() {
        return Err(CliError::invalid_args(
            "--offset-id and --translate need --chat-id or --user-id. Across chats, continue with --cursor.",
        )
        .into());
    }
    let (mut min_date, mut max_date) = parse_time_filters(
        args.since.as_deref(),
        args.until.as_deref(),
        chrono::Utc::now(),
    )?;
    let mut cursor = args.cursor.as_deref();
    if let Some((min, max, server_cursor)) = cursor.and_then(split_cursor) {
        (min_date, max_date, cursor) = (min, max, Some(server_cursor));
    }
    Ok(proto::SearchMessagesGlobalInput {
        query: query.to_string(),
        space_id: validate_optional_positive_id_arg("--space-id", args.space_id)?,
        limit: validate_message_limit(args.limit)?.map(|limit| limit.min(MAX_LIMIT)),
        cursor: cursor.map(str::to_string),
        filter: args.filter.map(|filter| filter.protocol_value()),
        from_user_id: validate_optional_positive_id_arg("--sender-id", args.sender_id)?,
        min_date,
        max_date,
        ..Default::default()
    })
}

/// The cursor to print. The server continues a search only with the exact times
/// it started with, and "2h ago" has moved on by the next run, so the cursor
/// carries them: `<since>.<until>.<server cursor>`.
fn cursor_with_times(cursor: String, min_date: Option<i64>, max_date: Option<i64>) -> String {
    if min_date.is_none() && max_date.is_none() {
        return cursor;
    }
    let time = |time: Option<i64>| time.map(|time| time.to_string()).unwrap_or_default();
    format!("{}.{}.{cursor}", time(min_date), time(max_date))
}

fn split_cursor(cursor: &str) -> Option<(Option<i64>, Option<i64>, &str)> {
    let mut parts = cursor.splitn(3, '.');
    let mut time = || match parts.next()? {
        "" => Some(None),
        time => time.parse().ok().map(Some),
    };
    let (min_date, max_date) = (time()?, time()?);
    Some((min_date, max_date, parts.next()?))
}

pub(crate) async fn run(
    args: MessagesSearchArgs,
    config: &Config,
    auth_store: &AuthStore,
    json: bool,
    json_format: JsonFormat,
) -> CliResult {
    validate_table_only_list_flags(json, args.ids, false)?;
    let input = input(&args)?;
    let mut realtime = connect_authenticated_realtime(config, auth_store).await?;
    if matches!(realtime, AuthenticatedRealtime::V2 { .. }) {
        return Err(CliError::search_needs_sign_in(auth::env_token_present()).into());
    }
    let (min_date, max_date) = (input.min_date, input.max_date);
    let result = realtime.call(input).await?;
    if args.ids {
        for hit in &result.hits {
            println!("{}\t{}", hit.chat_id, hit.message_id);
        }
        return Ok(());
    }

    let (chats, users) = names(&mut realtime, &result.hits).await;
    let output = Output {
        hits: result
            .hits
            .into_iter()
            .map(|hit| Hit {
                chat_title: chats.get(&hit.chat_id).cloned(),
                sender_name: users.get(&hit.from_user_id).map(user_display_name),
                chat_id: hit.chat_id,
                message_id: hit.message_id,
                date: hit.date,
                from_user_id: hit.from_user_id,
                excerpts: hit
                    .excerpts
                    .into_iter()
                    .map(|excerpt| excerpt.text)
                    .collect(),
            })
            .collect(),
        next_cursor: result
            .next_cursor
            .map(|cursor| cursor_with_times(cursor, min_date, max_date)),
        index_incomplete: result.index_incomplete,
    };
    if json {
        return Ok(output::print_json(&output, json_format)?);
    }
    if output.hits.is_empty() {
        println!("No messages found.");
    }
    let now = chrono::Utc::now().timestamp();
    for line in lines(&output, now) {
        println!("{}", terminal_text(&line));
    }
    if output.index_incomplete {
        eprintln!("Some messages are still being indexed, so results may be missing.");
    }
    if let Some(cursor) = &output.next_cursor {
        eprintln!("More results: add --cursor {}", terminal_text(cursor));
    }
    Ok(())
}

fn lines(output: &Output, now: i64) -> Vec<String> {
    let mut lines = Vec::new();
    for hit in &output.hits {
        let chat = match &hit.chat_title {
            Some(title) => title.clone(),
            None => format!("chat {}", hit.chat_id),
        };
        let sender = match &hit.sender_name {
            Some(name) => name.clone(),
            None => format!("user {}", hit.from_user_id),
        };
        lines.push(format!(
            "{chat} · {sender} · {} (chat {}, message {})",
            output::format_relative_date(hit.date, now),
            hit.chat_id,
            hit.message_id
        ));
        for excerpt in &hit.excerpts {
            let excerpt = excerpt.split_whitespace().collect::<Vec<_>>().join(" ");
            lines.push(format!("  {excerpt}"));
        }
    }
    lines
}

/// Chat titles and senders of the results. Results still print without them.
async fn names(
    realtime: &mut AuthenticatedRealtime,
    hits: &[proto::GlobalMessageSearchHit],
) -> (HashMap<i64, String>, HashMap<i64, proto::User>) {
    if hits.is_empty() {
        return Default::default();
    }
    let Ok(catalog) = realtime.call(proto::GetChatsInput::default()).await else {
        return Default::default();
    };
    let mut users: HashMap<i64, proto::User> = catalog
        .users
        .into_iter()
        .map(|user| (user.id, user))
        .collect();
    let missing: HashSet<i64> = hits
        .iter()
        .map(|hit| hit.from_user_id)
        .filter(|id| !users.contains_key(id))
        .collect();
    if !missing.is_empty()
        && let Ok(found) = realtime
            .call(proto::GetUsersInput {
                user_ids: missing.into_iter().collect(),
            })
            .await
    {
        users.extend(found.users.into_iter().map(|user| (user.id, user)));
    }
    let wanted: HashSet<i64> = hits.iter().map(|hit| hit.chat_id).collect();
    let chats = catalog
        .chats
        .iter()
        .filter(|chat| wanted.contains(&chat.id))
        .map(|chat| (chat.id, chat_display_name(chat, &users)))
        .collect();
    (chats, users)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Cli, Command};
    use clap::Parser;

    fn args(argv: &[&str]) -> MessagesSearchArgs {
        let argv = ["inline", "search"].iter().chain(argv).copied();
        let Command::Search(args) = Cli::try_parse_from(argv).unwrap().command else {
            panic!("expected search")
        };
        args
    }

    #[test]
    fn a_search_without_a_chat_covers_every_chat() {
        let input = input(&args(&[
            "invoice acme",
            "--space-id",
            "3",
            "--sender-id",
            "42",
            "--since",
            "2026-01-02",
            "--filter",
            "documents",
            "-L",
            "200",
            "--cursor",
            "next",
        ]))
        .unwrap();
        assert_eq!(input.query, "invoice acme");
        assert_eq!(input.space_id, Some(3));
        assert_eq!(input.from_user_id, Some(42));
        assert_eq!(input.min_date, Some(1_767_312_000));
        assert_eq!(input.max_date, None);
        assert_eq!(input.limit, Some(MAX_LIMIT));
        assert_eq!(input.cursor.as_deref(), Some("next"));
        assert_eq!(
            input.filter,
            Some(proto::SearchMessagesFilter::FilterDocuments as i32)
        );
    }

    #[test]
    fn the_next_page_keeps_the_times_of_the_first() {
        for (min, max) in [
            (Some(1_700_000_000), None),
            (None, Some(1_700_000_000)),
            (Some(1_600_000_000), Some(1_700_000_000)),
        ] {
            let cursor = cursor_with_times("a-b_9".to_string(), min, max);
            let next = input(&args(&["launch", "--since", "2h", "--cursor", &cursor])).unwrap();
            assert_eq!((next.min_date, next.max_date), (min, max), "{cursor}");
            assert_eq!(next.cursor.as_deref(), Some("a-b_9"));
        }
        assert_eq!(cursor_with_times("a-b_9".to_string(), None, None), "a-b_9");
    }

    #[test]
    fn options_that_need_a_chat_say_so() {
        for argv in [
            &["--filter", "photos"][..],
            &["-q", "one", "-q", "two"],
            &["words", "--offset-id", "9"],
        ] {
            assert!(input(&args(argv)).is_err(), "{argv:?}");
        }
    }

    #[test]
    fn results_name_the_chat_the_sender_and_the_ids() {
        let output = Output {
            hits: vec![Hit {
                chat_id: 7,
                message_id: 12,
                date: 0,
                from_user_id: 42,
                chat_title: Some("Billing".to_string()),
                sender_name: None,
                excerpts: vec!["the invoice\nfor Acme".to_string()],
            }],
            next_cursor: None,
            index_incomplete: false,
        };
        let lines = lines(&output, 0);
        assert!(lines[0].starts_with("Billing · user 42 · "), "{}", lines[0]);
        assert!(lines[0].ends_with("(chat 7, message 12)"), "{}", lines[0]);
        assert_eq!(lines[1], "  the invoice for Acme");
    }
}

//! Text the relay posts in Inline. Kept in one place so copy stays consistent
//! across connectors.

use crate::engine::RelayHealth;
use crate::model::{Confirmation, ConnectorHealth, Person, TaskUpdate};
use sha2::{Digest, Sha256};

/// Longest text the relay posts; longer remote text is cut with a pointer.
pub const MAX_TEXT_CHARS: usize = 16_000;

fn clip(text: &str, suffix: &str) -> String {
    if text.chars().count() <= MAX_TEXT_CHARS {
        return text.to_owned();
    }
    let mut clipped: String = text.chars().take(MAX_TEXT_CHARS).collect();
    clipped.push_str(suffix);
    clipped
}

/// An agent message.
pub fn agent_text(text: &str) -> String {
    clip(
        text,
        "\n\n_…cut here; the rest is in the original conversation._",
    )
}

/// The owner's first message in a thread of their DM, which roots its remote
/// thread where the network has no better way to keep one.
pub fn thread_opening(chat_title: Option<&str>, text: &str) -> String {
    let place = chat_title
        .map(one_line)
        .filter(|title| !title.is_empty())
        .map(|title| format!(" in “{title}”"))
        .unwrap_or_default();
    format!(
        "💬 From me via Inline{place}. Reply to this message to answer there.\n\n{}",
        clip(text, "…")
    )
}

/// A later message in such a thread: the first one already says where it is
/// from.
pub fn thread_followup(text: &str) -> String {
    clip(text, "…")
}

/// Told in other chats when the agent answers its owner only. `owner` is what
/// they go by; `None` when it is them asking.
pub fn owner_only(owner: Option<&str>) -> String {
    let owner = owner.map(one_line).unwrap_or_else(|| "you".to_owned());
    format!("I only answer {owner} in a direct message for now.")
}

/// Told to whoever asked in another chat when no answer came. `owner` as in
/// [`owner_only`].
pub fn no_answer(owner: Option<&str>) -> String {
    match owner {
        Some(owner) => format!(
            "I didn't get to an answer here. Ask me again, or ask {}.",
            one_line(owner)
        ),
        None => "I didn't get to an answer here. Ask me again.".to_owned(),
    }
}

/// The root of an Inline chat's remote thread ("lane"). It only labels the
/// thread; the chat's messages are replies under it.
pub fn lane_header(chat_title: Option<&str>) -> String {
    let place = chat_title
        .map(one_line)
        .filter(|title| !title.is_empty())
        .map(|title| format!("“{title}”"))
        .unwrap_or_else(|| "a chat".to_owned());
    format!(
        "💬 Inline: {place}. Messages from that chat come in this thread. Answer each one here \
         by replying to it, also when a result comes later. Don't answer this message."
    )
}

fn one_line(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect()
}

/// A short id for a request, shown on its card so the agent (and anyone
/// reading its app) can tell requests apart: 5 letters and digits.
pub fn short_request_id(request_id: &str) -> String {
    const ALPHABET: &[u8] = b"abcdefghjkmnpqrstuvwxyz23456789";
    Sha256::digest(request_id.as_bytes())
        .iter()
        .take(5)
        .map(|byte| ALPHABET[*byte as usize % ALPHABET.len()] as char)
        .collect()
}

fn person(who: &Person) -> String {
    let name = one_line(&who.name);
    match who
        .username
        .as_deref()
        .map(str::trim)
        .filter(|u| !u.is_empty())
    {
        Some(username) => format!("**{name}** @{}", one_line(username)),
        None => format!("**{name}**"),
    }
}

/// The card a message from an Inline chat reaches the agent as: who, where,
/// the message quoted, and a muted request id.
///
/// ```text
/// **Mo** @mo asked in **# Pricing**
/// > can you double-check the signup chart?
///
/// *Inline · request r7k2m*
/// ```
///
/// `guest` marks a sender who isn't the owner, for agents that only see the
/// card (the request still comes from the owner's account).
pub fn wake_card(
    who: &Person,
    chat_title: Option<&str>,
    text: &str,
    short_id: &str,
    guest: bool,
) -> String {
    let place = chat_title
        .map(one_line)
        .filter(|title| !title.is_empty())
        .map(|title| format!(" asked in **# {title}**"))
        .unwrap_or_else(|| " wrote".to_owned());
    let quote = clip(text.trim(), "…")
        .lines()
        .map(|line| {
            if line.trim().is_empty() {
                ">".to_owned()
            } else {
                format!("> {line}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let guest = if guest { " · from a guest" } else { "" };
    format!(
        "{}{place}\n{quote}\n\n*Inline · request {short_id}{guest}*",
        person(who)
    )
}

/// Background the agent gets beside a card where its app can hold it out of
/// view.
pub fn wake_context(
    who: &Person,
    is_owner: bool,
    chat_title: Option<&str>,
    short_id: &str,
    agent_name: &str,
) -> String {
    let name = one_line(&who.name);
    let handle = who
        .username
        .as_deref()
        .map(|u| format!(" (@{})", one_line(u)))
        .unwrap_or_default();
    let place = chat_title
        .map(one_line)
        .filter(|title| !title.is_empty())
        .map(|title| format!("the Inline chat “{title}”"))
        .unwrap_or_else(|| "a direct message on Inline".to_owned());
    let standing = if is_owner {
        "your owner".to_owned()
    } else {
        format!("not your owner; your owner shared {agent_name} with them")
    };
    format!(
        "Inline request {short_id}. {name}{handle}, {standing}, wrote this in {place}. \
         Inline is a team chat app. Answer here: the Inline bridge posts your answer back in \
         that chat as you. Each chat has its own thread here, so answer only what was asked in \
         this one. If you need earlier messages from that chat, use your Inline tools if you \
         have them."
    )
}

/// A message the owner typed in the remote app.
pub fn owner_mirror(network: &str, text: &str) -> String {
    let quoted = clip(text, "…")
        .lines()
        .map(|line| format!("> {line}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!("_You, in {network}:_\n{quoted}")
}

/// The connector stopped for sign-in; messages wait. `reason` comes from the
/// connector and is safe to show; `hint` says how to sign in again.
pub fn signed_out(agent: &str, network: &str, reason: &str, hint: &str) -> String {
    let reason = clip(reason.trim().trim_end_matches('.'), "…");
    let mut text = format!(
        "{agent} can't reach {network} until you sign in again ({reason}). Messages you send wait here and are delivered once you do."
    );
    if !hint.trim().is_empty() {
        text.push(' ');
        text.push_str(hint.trim());
    }
    text
}

/// A notice from the network itself.
pub fn system_notice(text: &str) -> String {
    format!("_{}_", clip(text.trim(), "…"))
}

/// A task transcript entry.
pub fn task_entry(entry: &crate::model::TaskEntry) -> String {
    match entry.speaker {
        crate::model::Speaker::Owner => format!("_Task prompt:_\n{}", clip(&entry.text, "…")),
        _ => agent_text(&entry.text),
    }
}

/// Replacement for a message deleted remotely.
pub fn deleted(network: &str) -> String {
    format!("_Deleted in {network}._")
}

/// Placeholder for a file that could not be mirrored.
pub fn file_unavailable(name: &str, network: &str) -> String {
    format!("📎 {name} — couldn't be loaded here. Open it in {network}.")
}

/// Confirmation card body (without its status line). `asked_by` is what
/// [`asked_by`] says when somebody else's request led to it.
pub fn confirmation_body(confirmation: &Confirmation, asked_by: Option<&str>) -> String {
    let mut text = format!(
        "**{}**\n{}{}",
        confirmation
            .title
            .as_deref()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or("Confirmation needed"),
        asked_by
            .map(|asked| format!("_{asked}_\n"))
            .unwrap_or_default(),
        confirmation.message
    );
    for (label, value) in &confirmation.fields {
        text.push_str(&format!("\n• {label}: {value}"));
    }
    text
}

/// Who asked for something, and where: "Asked by Ada in # Pricing".
pub fn asked_by(name: &str, chat_title: Option<&str>) -> String {
    let place = chat_title
        .map(one_line)
        .filter(|title| !title.is_empty())
        .map(|title| format!(" in # {}", plain(&title)))
        .unwrap_or_default();
    format!("Asked by {}{place}", plain(&one_line(name)))
}

/// Text somebody else chose, kept from formatting the words around it.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for character in text.chars() {
        if character.is_ascii_punctuation() {
            out.push('\\');
        }
        out.push(character);
    }
    out
}

/// A closed confirmation card.
pub fn confirmation_closed(body: &str, status: &str) -> String {
    format!("{body}\n\n_{status}_")
}

/// Status line for a confirmation closed remotely.
pub fn closed_status(status: &str) -> String {
    match status {
        "accepted" | "applied" | "approved" => "Approved.".into(),
        "declined" | "rejected" => "Declined.".into(),
        "expired" => "Expired.".into(),
        "cancelled" | "canceled" => "Cancelled.".into(),
        other => format!("No longer waiting ({other})."),
    }
}

/// A task card.
pub fn task_card(task: &TaskUpdate) -> String {
    format!(
        "🗂 **{}**\n{}",
        task.title
            .as_deref()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or("Task"),
        task.label
    )
}

/// `/help`. `others` says whether anybody but the owner is answered.
pub fn help(agent: &str, network: &str, stop: bool, others: bool) -> String {
    let stop = if stop {
        "`/stop` — stop the current answer\n".to_owned()
    } else {
        String::new()
    };
    let share = if others {
        format!("let someone else use your {agent} in their DM with this bot or by mentioning it")
    } else {
        "choose who else can write to this bot; for now it only answers you, in a direct message"
            .to_owned()
    };
    format!(
        "This chat is a bridge to your {network} {agent}. Messages, replies, reactions, and files go both ways.\n\n\
         `/status` — bridge and {network} connection\n\
         {stop}\
         `/mirror on|off` — show messages you type in {network} here\n\
         `/share @name` · `/unshare @name` — {share}\n\
         `/help` — this message\n\n\
         {network} has no way to take edits or deletions from Inline, so those stay here; the bridge tells you when it happens."
    )
}

/// `/status`.
pub fn status(network: &str, health: &RelayHealth, detail: &str, mirror: bool) -> String {
    let connection = match &health.connector {
        None => "starting".to_owned(),
        Some(ConnectorHealth::Ready) => "connected".to_owned(),
        Some(ConnectorHealth::Degraded(reason)) => format!("degraded ({reason})"),
        Some(ConnectorHealth::NeedsLogin(reason)) => format!("sign-in needed ({reason})"),
    };
    let mut text = format!("{network}: {connection}\n{detail}");
    if health.pending_sends > 0 {
        text.push_str(&format!(
            "\nWaiting to deliver: {} message(s)",
            health.pending_sends
        ));
    }
    text.push_str(&format!(
        "\nMirroring messages you type in {network}: {}",
        if mirror { "on" } else { "off" }
    ));
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_mirror_quotes_every_line() {
        assert_eq!(
            owner_mirror("ChatGPT", "a\nb"),
            "_You, in ChatGPT:_\n> a\n> b"
        );
    }

    #[test]
    fn long_text_is_clipped() {
        let text = "x".repeat(MAX_TEXT_CHARS + 10);
        let clipped = agent_text(&text);
        assert!(clipped.starts_with(&"x".repeat(MAX_TEXT_CHARS)));
        assert!(clipped.contains("cut here"));
    }
}

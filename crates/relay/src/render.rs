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

/// A message from someone the owner shared the agent with. It reaches the
/// agent as the owner's own message, so the first line says who it is from.
/// `sender: None` is the owner writing in a chat other than their DM.
pub fn guest_request(sender: Option<&str>, chat_title: Option<&str>, text: &str) -> String {
    let place = chat_title
        .map(one_line)
        .filter(|title| !title.is_empty())
        .map(|title| format!(" in “{title}”"))
        .unwrap_or_default();
    let header = match sender {
        Some(sender) => format!(
            "💬 From {} via Inline{place}, not from me. Reply to this message to answer them.",
            one_line(sender)
        ),
        None => format!("💬 From me via Inline{place}. Reply to this message to answer there."),
    };
    format!("{header}\n\n{}", clip(text, "…"))
}

/// Told to whoever asks in a chat other than the owner's DM. `owner` is what
/// they go by, or "you" when it is them asking.
pub fn owner_only(owner: &str) -> String {
    format!(
        "I only answer {} in a direct message for now. Answering here is coming soon with an update.",
        one_line(owner)
    )
}

/// A later message in a guest's remote thread: the thread's first message
/// already says who it is from and where.
pub fn guest_followup(text: &str) -> String {
    clip(text, "…")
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
        "💬 Inline: {place}. Messages from that chat come in this thread. Answer them here, \
         in this thread. Don't answer this message."
    )
}

/// One message in a lane. The owner's go as written; anyone else's say who
/// it is from, so the agent never takes them for the owner.
pub fn lane_message(sender: Option<&str>, text: &str) -> String {
    match sender {
        Some(sender) => format!(
            "💬 From {} via Inline, not from me:\n\n{}",
            one_line(sender),
            clip(text, "…")
        ),
        None => clip(text, "…"),
    }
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

/// Whether `text` is the card of this request. The only trace of a request in
/// a network that keeps no id with a message.
pub fn is_request_card(text: &str, request_id: &str) -> bool {
    text.contains(&format!(
        "Inline · request {}",
        short_request_id(request_id)
    ))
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

/// Confirmation card body (without its status line).
pub fn confirmation_body(confirmation: &Confirmation) -> String {
    let mut text = format!(
        "**{}**\n{}",
        confirmation
            .title
            .as_deref()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or("Confirmation needed"),
        confirmation.message
    );
    for (label, value) in &confirmation.fields {
        text.push_str(&format!("\n• {label}: {value}"));
    }
    text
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

/// `/help`.
pub fn help(agent: &str, network: &str, stop: bool) -> String {
    let stop = if stop {
        "`/stop` — stop the current answer\n".to_owned()
    } else {
        String::new()
    };
    format!(
        "This chat is a bridge to your {network} {agent}. Messages, replies, reactions, and files go both ways.\n\n\
         `/status` — bridge and {network} connection\n\
         {stop}\
         `/mirror on|off` — show messages you type in {network} here\n\
         `/share @name` · `/unshare @name` — choose who else can use your {agent}. For now it only answers you, in a direct message; other people and chats are coming soon with an update\n\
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

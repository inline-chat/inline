//! Live probe: do Dot answers stay in reply threads ("lanes"), show up in the
//! main feed, and keep context apart per thread?
//!
//! Opens two labelled threads in the owner's Dot room, interleaves two
//! messages in each, then watches the room for up to `PROBE_SECS` (default
//! 420) seconds and prints every message created since the start.
//!
//! cargo run -p inline-dots --example lane_probe -- /path/to/codex

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use inline_dots::types::Message;
use inline_dots::{
    CodexAppServerTokenSource, DotsClient, DotsConfig, MessageQuery, SendMessage, discover,
};
use sha2::{Digest, Sha256};

fn uuid(seed: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let hex: String = Sha256::digest(format!("{seed}:{nanos}"))
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!(
        "{}-{}-4{}-8{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[13..16],
        &hex[17..20],
        &hex[20..32]
    )
}

fn short(id: &str) -> String {
    let tail: String = id.chars().rev().take(8).collect();
    tail.chars().rev().collect()
}

fn one_line(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    flat.chars().take(max).collect()
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let codex = std::env::args().nth(1).unwrap_or_else(|| "codex".into());
    let secs: u64 = std::env::var("PROBE_SECS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(420);
    let client = DotsClient::new(
        DotsConfig::default(),
        Arc::new(CodexAppServerTokenSource::new(codex)),
    )?;
    let room = discover(&client).await?;
    println!("dot={} paused={}", room.name, room.paused);
    let baseline = client
        .messages(
            &room.room_id,
            &MessageQuery {
                limit: 1,
                ..Default::default()
            },
        )
        .await?
        .items
        .first()
        .map(|m| m.id.clone());

    let send = |text: String, reply_to: Option<String>| {
        let client = &client;
        let room_id = room.room_id.clone();
        async move {
            let message = client
                .send(
                    &room_id,
                    &SendMessage {
                        text,
                        file_ids: Vec::new(),
                        request_id: uuid("lane-probe"),
                        reply_to,
                    },
                )
                .await?;
            Ok::<_, inline_dots::DotsError>(message.id)
        }
    };
    let header = |lane: &str, title: &str| {
        format!(
            "[Inline lane probe · lane {lane}] Test thread for the Inline chat “{title}”. \
             Don't answer this header. Answer the messages under it, in this thread."
        )
    };

    let mut labels: BTreeMap<String, String> = BTreeMap::new();
    let ha = send(header("A", "Lane A"), None).await?;
    labels.insert(ha.clone(), "HA".into());
    let hb = send(header("B", "Lane B"), None).await?;
    labels.insert(hb.clone(), "HB".into());
    let a1 = send(
        "[lane A · 1] Reply in this thread with just: alpha-1. Remember the number 47 for this thread.".into(),
        Some(ha.clone()),
    )
    .await?;
    labels.insert(a1.clone(), "A1".into());
    let b1 = send(
        "[lane B · 1] Reply in this thread with just: bravo-1. Remember the word pineapple for this thread.".into(),
        Some(hb.clone()),
    )
    .await?;
    labels.insert(b1.clone(), "B1".into());
    println!("sent HA HB A1 B1; waiting 45s before the second round");
    tokio::time::sleep(Duration::from_secs(45)).await;
    let ask = |lane: &str| {
        format!(
            "[lane {lane} · 2] Using only this thread: what number and what word did I ask you to \
             remember here? Say none for any you don't have. One line."
        )
    };
    let a2 = send(ask("A"), Some(ha.clone())).await?;
    labels.insert(a2.clone(), "A2".into());
    let b2 = send(ask("B"), Some(hb.clone())).await?;
    labels.insert(b2.clone(), "B2".into());
    println!("sent A2 B2; watching for up to {secs}s");

    let started = Instant::now();
    let mut printed: HashSet<String> = HashSet::new();
    let mut agent_seen = 0usize;
    let mut quiet = 0u32;
    let mut last_count = 0usize;
    while started.elapsed() < Duration::from_secs(secs) {
        tokio::time::sleep(Duration::from_secs(15)).await;
        // Main feed since the baseline.
        let mut main: Vec<Message> = Vec::new();
        let mut after = baseline.clone();
        for _ in 0..10 {
            let page = client
                .messages(
                    &room.room_id,
                    &MessageQuery {
                        limit: 32,
                        after: after.clone(),
                        ..Default::default()
                    },
                )
                .await?;
            let full = page.items.len() >= 32;
            let last = page
                .items
                .iter()
                .max_by_key(|m| m.created())
                .map(|m| m.id.clone());
            main.extend(page.items);
            if !full {
                break;
            }
            after = page.next_cursor.filter(|c| !c.is_empty()).or(last);
        }
        let main_ids: HashSet<String> = main.iter().map(|m| m.id.clone()).collect();
        // Thread feeds.
        let mut all = main.clone();
        for root in [&ha, &hb] {
            let page = client
                .messages(
                    &room.room_id,
                    &MessageQuery {
                        limit: 32,
                        reply_root_message_id: Some(root.clone()),
                        ..Default::default()
                    },
                )
                .await?;
            all.extend(page.items);
        }
        all.sort_by(|a, b| a.created().cmp(&b.created()).then(a.id.cmp(&b.id)));
        for m in &all {
            if printed.contains(&m.id) {
                continue;
            }
            if baseline.as_deref() == Some(m.id.as_str()) {
                continue;
            }
            let who = if m.account_user_id.as_deref() == Some(room.owner_member.as_str()) {
                "owner"
            } else if m.account_user_id.as_deref() == Some(room.dot_member.as_str()) {
                "dot"
            } else {
                m.role.as_deref().unwrap_or("?")
            };
            if who != "owner" {
                agent_seen += 1;
            }
            let label = |id: &Option<String>| {
                id.as_ref()
                    .map(|id| labels.get(id).cloned().unwrap_or_else(|| short(id)))
                    .unwrap_or_else(|| "-".into())
            };
            println!(
                "{:>4}s {:<5} id={:<8} label={:<3} in_main={:<5} reply_to={:<8} root={:<8} text={}",
                started.elapsed().as_secs(),
                who,
                short(&m.id),
                labels.get(&m.id).cloned().unwrap_or_default(),
                main_ids.contains(&m.id),
                label(&m.reply_to.as_ref().map(|r| r.message_id.clone())),
                label(&m.reply_root_message_id),
                one_line(&m.content.text, 140),
            );
            printed.insert(m.id.clone());
        }
        // Done once the Dot has said four or more things and then stays
        // quiet for three polls.
        if printed.len() == last_count {
            quiet += 1;
        } else {
            quiet = 0;
            last_count = printed.len();
        }
        if agent_seen >= 4 && quiet >= 3 {
            break;
        }
    }
    println!("done after {}s", started.elapsed().as_secs());
    Ok(())
}

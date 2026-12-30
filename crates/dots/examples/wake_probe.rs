//! Live probe for the "wake card + tools" design (spec: scratchpad
//! `lanes/wake-spec.md`). Talks to the owner's Dot room only.
//!
//! Phases, each waiting for its answers before the next:
//! 1. hidden field: card in lane P (# Pricing) whose answer needs facts sent
//!    only in `page_context` (falls back through shapes, then
//!    `message_metadata`); records which shapes the API accepts.
//! 2. formats: card B in lane D (# Design), card C in the main feed.
//! 3. parallel: three cards within ~1 s, two in lane P, one in lane D.
//! 4. bleed + tools: lane D asks for the launch date (only lane P knew it);
//!    lane P asks the Dot to use Inline tools read-only, with a setup hint
//!    in the hidden field.
//!
//! Prints per request: send→first typing signal, send→answer, the answer's
//! parent and thread, and the answer text.
//!
//! cargo run -p inline-dots --example wake_probe -- /path/to/codex

use std::collections::{BTreeMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use inline_dots::realtime::{RealtimePolicy, Signal, session};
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

fn rid() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let hex: String = Sha256::digest(nanos.to_string())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let alphabet = b"abcdefghjkmnpqrstuvwxyz23456789";
    let bytes = hex.as_bytes();
    format!(
        "r{}",
        (0..4)
            .map(
                |i| alphabet[(bytes[i] as usize * 7 + bytes[i + 9] as usize) % alphabet.len()]
                    as char
            )
            .collect::<String>()
    )
}

fn short(id: &str) -> String {
    let tail: String = id.chars().rev().take(6).collect();
    tail.chars().rev().collect()
}

fn one_line(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    flat.chars().take(max).collect()
}

fn card_a(rid: &str, chat: &str, quote: &str) -> String {
    format!("**Mo** @mo asked in **# {chat}**\n> {quote}\n\n*Inline · request {rid}*")
}

fn card_b(rid: &str, chat: &str, quote: &str) -> String {
    format!("**Mo** · [# {chat}](https://inline.chat/c/13823)\n> {quote}\n\n`request {rid}`")
}

fn card_c(rid: &str, chat: &str, quote: &str) -> String {
    format!("Mo (@mo) · #{chat}\n“{quote}”\n— Inline request {rid}")
}

fn lane_header(chat: &str, tag: &str) -> String {
    format!(
        "**# {chat}** · Inline chat ({tag})\nRequests from this Inline chat arrive in this thread. Don't answer this message."
    )
}

#[derive(Clone)]
struct Req {
    label: String,
    rid: String,
    msg_id: String,
    sent: Instant,
}

struct Probe {
    client: DotsClient,
    room_id: String,
    owner: String,
    dot: String,
    roots: Vec<String>,
    baseline: Option<String>,
    t0: Instant,
    signals: Arc<Mutex<Vec<(Instant, bool)>>>,
    labels: BTreeMap<String, String>,
    printed: HashSet<String>,
}

impl Probe {
    async fn send(
        &mut self,
        label: &str,
        text: String,
        reply_to: Option<String>,
    ) -> Result<String, Box<dyn std::error::Error>> {
        let message = self
            .client
            .send(
                &self.room_id,
                &SendMessage {
                    text,
                    file_ids: Vec::new(),
                    request_id: uuid(label),
                    reply_to,
                },
            )
            .await?;
        self.labels.insert(message.id.clone(), label.into());
        Ok(message.id)
    }

    /// Sends the card with the context as an attached `inline-context.md`
    /// (the Dots API has no free-text hidden field: `page_context` takes only
    /// a ChatGPT page id, `message_metadata` forbids custom keys).
    async fn send_hidden(
        &mut self,
        label: &str,
        text: String,
        reply_to: Option<String>,
        hidden: &str,
    ) -> Result<(String, String), Box<dyn std::error::Error>> {
        let file_id = self
            .client
            .upload(
                &self.room_id,
                "inline-context.md",
                "text/markdown",
                hidden.as_bytes(),
            )
            .await?;
        let message = self
            .client
            .send(
                &self.room_id,
                &SendMessage {
                    text,
                    file_ids: vec![file_id],
                    request_id: uuid(label),
                    reply_to,
                },
            )
            .await?;
        self.labels.insert(message.id.clone(), label.into());
        Ok((message.id, "attachment inline-context.md".into()))
    }

    async fn feed(&self) -> Result<Vec<Message>, Box<dyn std::error::Error>> {
        let mut all: Vec<Message> = Vec::new();
        let mut after = self.baseline.clone();
        for _ in 0..10 {
            let page = self
                .client
                .messages(
                    &self.room_id,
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
            all.extend(page.items);
            if !full {
                break;
            }
            after = page.next_cursor.filter(|c| !c.is_empty()).or(last);
        }
        for root in &self.roots {
            let page = self
                .client
                .messages(
                    &self.room_id,
                    &MessageQuery {
                        limit: 32,
                        reply_root_message_id: Some(root.clone()),
                        ..Default::default()
                    },
                )
                .await?;
            all.extend(page.items);
        }
        let mut seen = HashSet::new();
        all.retain(|m| {
            seen.insert(m.id.clone()) && self.baseline.as_deref() != Some(m.id.as_str())
        });
        all.sort_by(|a, b| a.created().cmp(&b.created()).then(a.id.cmp(&b.id)));
        Ok(all)
    }

    fn who(&self, m: &Message) -> &'static str {
        if m.account_user_id.as_deref() == Some(self.owner.as_str()) {
            "owner"
        } else if m.account_user_id.as_deref() == Some(self.dot.as_str()) {
            "dot"
        } else if m.role.as_deref() == Some("system") {
            "system"
        } else {
            "other"
        }
    }

    fn label(&self, id: &Option<String>) -> String {
        id.as_ref()
            .map(|id| self.labels.get(id).cloned().unwrap_or_else(|| short(id)))
            .unwrap_or_else(|| "-".into())
    }

    /// Waits until each request has a Dot message replying to it, or the
    /// timeout; prints timings and every new message.
    async fn wait(&mut self, reqs: &[Req], secs: u64) -> Result<(), Box<dyn std::error::Error>> {
        let start = Instant::now();
        let mut answered: BTreeMap<String, Duration> = BTreeMap::new();
        loop {
            tokio::time::sleep(Duration::from_secs(4)).await;
            let feed = self.feed().await?;
            for m in &feed {
                if self.printed.contains(&m.id) {
                    continue;
                }
                let who = self.who(m);
                if who == "owner" {
                    self.printed.insert(m.id.clone());
                    continue;
                }
                // Wait for the Dot's text to settle (it may stream edits).
                self.printed.insert(m.id.clone());
                let parent = m.reply_to.as_ref().map(|r| r.message_id.clone());
                let root = m.reply_root_message_id.clone();
                let text = m.content.text.clone();
                println!(
                    "  +{:>4.0}s {who:<6} id={} parent={} thread={} task={} text={}",
                    self.t0.elapsed().as_secs_f32(),
                    short(&m.id),
                    self.label(&parent),
                    self.label(&root),
                    m.task_id
                        .as_deref()
                        .map(short)
                        .unwrap_or_else(|| "-".into()),
                    one_line(&text, 400)
                );
                for req in reqs {
                    if parent.as_deref() == Some(req.msg_id.as_str())
                        && !answered.contains_key(&req.label)
                    {
                        answered.insert(req.label.clone(), req.sent.elapsed());
                    }
                }
            }
            if reqs.iter().all(|r| answered.contains_key(&r.label))
                || start.elapsed() > Duration::from_secs(secs)
            {
                break;
            }
        }
        let signals = self.signals.lock().unwrap().clone();
        for req in reqs {
            let typing = signals
                .iter()
                .find(|(at, on)| *on && *at >= req.sent)
                .map(|(at, _)| format!("{:.1}s", at.duration_since(req.sent).as_secs_f32()))
                .unwrap_or_else(|| "none".into());
            let answer = answered
                .get(&req.label)
                .map(|d| format!("{:.1}s", d.as_secs_f32()))
                .unwrap_or_else(|| "NO ANSWER".into());
            println!(
                "  timing {} ({}): first typing {typing}, answer seen {answer} (poll 4s)",
                req.label, req.rid
            );
        }
        Ok(())
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let codex = std::env::args().nth(1).unwrap_or_else(|| "codex".into());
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

    // Typing signals from the realtime socket.
    let signals: Arc<Mutex<Vec<(Instant, bool)>>> = Arc::new(Mutex::new(Vec::new()));
    {
        let client = client.clone();
        let room_id = room.room_id.clone();
        let dot_member = room.dot_member.clone();
        let signals = signals.clone();
        tokio::spawn(async move {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Signal>();
            let sink = signals.clone();
            tokio::spawn(async move {
                while let Some(signal) = rx.recv().await {
                    match signal {
                        Signal::Typing(on) => sink.lock().unwrap().push((Instant::now(), on)),
                        Signal::Subscribed => println!("  realtime subscribed"),
                        _ => {}
                    }
                }
            });
            loop {
                match client.realtime_endpoint().await {
                    Ok(url) => {
                        let result =
                            session(&url, &RealtimePolicy::default(), &room_id, &dot_member, &tx)
                                .await;
                        println!("  realtime dropped: {result:?}");
                    }
                    Err(error) => println!("  realtime endpoint failed: {error}"),
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        });
    }
    tokio::time::sleep(Duration::from_secs(3)).await;

    let tag = format!(
        "wp-{}",
        SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs() % 100_000
    );
    let mut probe = Probe {
        client: client.clone(),
        room_id: room.room_id.clone(),
        owner: room.owner_member.clone(),
        dot: room.dot_member.clone(),
        roots: Vec::new(),
        baseline,
        t0: Instant::now(),
        signals,
        labels: BTreeMap::new(),
        printed: HashSet::new(),
    };

    let lane_p = probe
        .send("LANE-P", lane_header("Pricing", &tag), None)
        .await?;
    let lane_d = probe
        .send("LANE-D", lane_header("Design", &tag), None)
        .await?;
    probe.roots = vec![lane_p.clone(), lane_d.clone()];

    // Phase 1: hidden field.
    println!("== phase 1: hidden field (card A, lane P)");
    let r1 = rid();
    let hidden = "Inline context for this request (not shown to the user). Thread # Pricing, recent messages: \
                  Alice: the launch date is March 14. Bob: the budget is 40k. Mo: ok, locking both.";
    let text = card_a(
        &r1,
        "Pricing",
        "what launch date and budget did we agree on? one line.",
    );
    let sent = Instant::now();
    let (id1, shape) = probe
        .send_hidden("A-hidden", text, Some(lane_p.clone()), hidden)
        .await?;
    println!("  accepted shape: {shape}");
    probe
        .wait(
            &[Req {
                label: "A-hidden".into(),
                rid: r1,
                msg_id: id1,
                sent,
            }],
            150,
        )
        .await?;

    // Phase 2: formats B (lane D) and C (main feed).
    println!("== phase 2: formats");
    let r2 = rid();
    let sent = Instant::now();
    let id2 = probe
        .send(
            "B-card",
            card_b(
                &r2,
                "Design",
                "who is asking you, in which Inline thread, and what is the request id? one line.",
            ),
            Some(lane_d.clone()),
        )
        .await?;
    let req2 = Req {
        label: "B-card".into(),
        rid: r2,
        msg_id: id2,
        sent,
    };
    let r3 = rid();
    let sent = Instant::now();
    let id3 = probe
        .send(
            "C-card",
            card_c(
                &r3,
                "Support",
                "who is asking you, in which Inline thread, and what is the request id? one line.",
            ),
            None,
        )
        .await?;
    let req3 = Req {
        label: "C-card".into(),
        rid: r3,
        msg_id: id3,
        sent,
    };
    probe.wait(&[req2, req3], 150).await?;

    // Phase 3: parallel.
    println!("== phase 3: parallel (P1, P2 in lane P; P3 in lane D)");
    let mut reqs = Vec::new();
    for (label, lane, chat, fruit) in [
        ("P1", lane_p.clone(), "Pricing", "kiwi"),
        ("P2", lane_p.clone(), "Pricing", "mango"),
        ("P3", lane_d.clone(), "Design", "plum"),
    ] {
        let r = rid();
        let sent = Instant::now();
        let id = probe
            .send(
                label,
                card_a(&r, chat, &format!("reply with just: {fruit}")),
                Some(lane),
            )
            .await?;
        reqs.push(Req {
            label: label.into(),
            rid: r,
            msg_id: id,
            sent,
        });
    }
    probe.wait(&reqs, 180).await?;

    // Phase 4: bleed check + tools.
    println!("== phase 4: bleed (lane D) and tools (lane P)");
    let r5 = rid();
    let sent = Instant::now();
    let id5 = probe
        .send(
            "BLEED-D",
            card_a(&r5, "Design", "using only this thread, what launch date did we agree on? say none if this thread doesn't say."),
            Some(lane_d.clone()),
        )
        .await?;
    let req5 = Req {
        label: "BLEED-D".into(),
        rid: r5,
        msg_id: id5,
        sent,
    };
    let r6 = rid();
    let hint = "If you have no Inline tools, tell the user in one line they can connect Inline at https://inline.chat/docs/mcp.";
    let sent = Instant::now();
    let (id6, _) = probe
        .send_hidden(
            "TOOLS-P",
            card_a(
                &r6,
                "Pricing",
                "if you have Inline tools (an Inline app or connector), call one read-only tool, e.g. list one recent conversation, and tell me its title. Don't send, edit or react in Inline. If you have none, say NO_INLINE_TOOLS.",
            ),
            Some(lane_p.clone()),
            hint,
        )
        .await?;
    let req6 = Req {
        label: "TOOLS-P".into(),
        rid: r6,
        msg_id: id6,
        sent,
    };
    probe.wait(&[req5, req6], 240).await?;

    // Late arrivals.
    println!("== late messages (30s)");
    tokio::time::sleep(Duration::from_secs(30)).await;
    probe.wait(&[], 1).await?;
    let typing = probe.signals.lock().unwrap().len();
    println!(
        "typing signals total: {typing}; done after {:.0}s",
        probe.t0.elapsed().as_secs_f32()
    );
    Ok(())
}

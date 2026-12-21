//! Live probe of the "wake card + tools" design against a real Muse.
//!
//! `MUSE_PROFILE=dir [MUSE_SOCKS5=host:port] wake_probe [TAG]`
//!
//! Works only in new side chats (the bridge mirrors the main chat into
//! Inline, and ignores side chats), so nothing reaches Inline. Takes fresh
//! credentials from the bridge's Chrome profile under the shared profile
//! lock, the same way the bridge does. Prints every chat event with its time
//! since start, then a summary. Prints no tokens.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use inline_muse::connector::CredentialSource;
use inline_muse::{BrowserConfig, BrowserCredentials, ChatEvent, LinkOptions, MuseClient};
use serde_json::{Value, json};

#[derive(Clone, Debug)]
struct Ev {
    ms: u128,
    session: String,
    name: String,
    message_id: String,
    reply_to: String,
    text: String,
}

type Log = Arc<Mutex<Vec<Ev>>>;

fn rid() -> String {
    uuid::Uuid::new_v4()
        .simple()
        .to_string()
        .chars()
        .filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        .take(5)
        .collect()
}

fn short(s: &str, n: usize) -> String {
    let s: String = s.chars().take(n).collect();
    s.replace('\n', "⏎")
}

fn text_of(e: &ChatEvent) -> String {
    for key in [
        "display_text",
        "text",
        "content",
        "activity_code",
        "status",
        "title",
    ] {
        if let Some(v) = e.str(key) {
            return v.to_string();
        }
    }
    if let Some(Value::Array(blocks)) = e.payload.get("content") {
        return blocks
            .iter()
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("");
    }
    String::new()
}

fn spawn_reader(
    mut stream: inline_muse::client::EventStream,
    log: Log,
    t0: Instant,
    chat: Option<String>,
) {
    tokio::spawn(async move {
        let mut acc: std::collections::HashMap<String, String> = Default::default();
        while let Ok(Some(e)) = stream.next().await {
            let ev = Ev {
                ms: t0.elapsed().as_millis(),
                session: chat
                    .clone()
                    .or_else(|| e.session_id().map(str::to_string))
                    .unwrap_or_else(|| "main".into()),
                name: e.name.clone(),
                message_id: e.message_id().unwrap_or("").to_string(),
                reply_to: ["in_reply_to", "reply_to_message_id", "parent_message_id"]
                    .iter()
                    .find_map(|k| e.str(k))
                    .unwrap_or("")
                    .to_string(),
                text: text_of(&e),
            };
            // The main subscription only echoes side chats as sessions.updated.
            if chat.is_none() && ev.name == "sessions.updated" {
                continue;
            }
            if ev.name != "delta.text_append" {
                println!(
                    "[{:>6}] EV {} {} id={} re={} {:?}",
                    ev.ms,
                    short(&ev.session, 8),
                    ev.name,
                    inline_muse::redact_id(&ev.message_id),
                    inline_muse::redact_id(&ev.reply_to),
                    short(&ev.text, 220)
                );
                if !matches!(
                    ev.name.as_str(),
                    "message.user"
                        | "message.assistant"
                        | "delta.message_start"
                        | "delta.message_done"
                        | "sessions.updated"
                ) {
                    println!("         raw {}", short(&e.raw.to_string(), 400));
                }
            }
            if ev.name == "delta.text_append" {
                acc.entry(ev.message_id.clone())
                    .or_default()
                    .push_str(&ev.text);
            }
            let done = ev.name == "delta.message_done";
            let answer = done.then(|| Ev {
                name: "answer".into(),
                text: acc.remove(&ev.message_id).unwrap_or_default(),
                ..ev.clone()
            });
            if done {
                println!("         raw {}", short(&e.raw.to_string(), 400));
            }
            let mut log = log.lock().unwrap();
            log.push(ev);
            if let Some(a) = answer {
                println!(
                    "[{:>6}] ANSWER {} {:?}",
                    a.ms,
                    short(&a.session, 8),
                    short(&a.text, 300)
                );
                log.push(a);
            }
        }
        println!("subscription {:?} ended", chat.as_deref().map(|c| &c[..8]));
    });
}

struct Probe {
    client: MuseClient,
    log: Log,
    t0: Instant,
    tag: String,
    subs: Mutex<std::collections::HashSet<String>>,
}

impl Probe {
    fn ms(&self) -> u128 {
        self.t0.elapsed().as_millis()
    }

    /// Posts into a side chat; `hidden` goes in `hidden_prompt`.
    async fn send(&self, session: &str, text: &str, hidden: Option<&str>) -> (u128, String) {
        let mut body = json!({
            "message": text,
            "output_modality": "text",
            "session_id": session,
            "metadata": { "client_request_id": uuid::Uuid::new_v4().to_string() },
        });
        if let Some(h) = hidden {
            body["hidden_prompt"] = json!(h);
        }
        let at = self.ms();
        let resp = self
            .client
            .link()
            .request("POST", "/chat/stream", Some(&body))
            .await;
        let id = match resp {
            Ok(r) => {
                let text = String::from_utf8_lossy(&r.body).to_string();
                let value: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                let value = value.get("result").cloned().unwrap_or(value);
                let id = value
                    .get("message_id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                println!(
                    "[{at:>6}] SEND {} status={} hidden={} id={} is_thread={:?} body={}",
                    &session[..8],
                    r.status,
                    hidden.is_some(),
                    inline_muse::redact_id(&id),
                    value.get("is_thread"),
                    if (200..300).contains(&r.status) {
                        String::new()
                    } else {
                        short(&text, 300)
                    }
                );
                if (200..300).contains(&r.status)
                    && self.subs.lock().unwrap().insert(session.to_string())
                {
                    match self.client.subscribe(Some(session)).await {
                        Ok(stream) => spawn_reader(
                            stream,
                            self.log.clone(),
                            self.t0,
                            Some(session.to_string()),
                        ),
                        Err(e) => println!("subscribe {}: {e}", &session[..8]),
                    }
                }
                id
            }
            Err(e) => {
                println!("[{at:>6}] SEND {} error {e}", &session[..8]);
                String::new()
            }
        };
        (at, id)
    }

    /// Waits until `n` assistant messages landed in `session` after `after` ms.
    async fn wait_answers(&self, session: &str, after: u128, n: usize, secs: u64) -> Vec<Ev> {
        let deadline = Instant::now() + Duration::from_secs(secs);
        loop {
            let got: Vec<Ev> = self
                .log
                .lock()
                .unwrap()
                .iter()
                .filter(|e| e.session == session && e.ms >= after && e.name == "answer")
                .cloned()
                .collect();
            if got.len() >= n || Instant::now() > deadline {
                return got;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    /// First event of each kind in `session` after `after`, as ms after `after`.
    fn timings(&self, session: &str, after: u128) -> String {
        let log = self.log.lock().unwrap();
        let first = |pred: &dyn Fn(&Ev) -> bool| {
            log.iter()
                .find(|e| e.session == session && e.ms >= after && pred(e))
                .map(|e| format!("{}", e.ms - after))
                .unwrap_or_else(|| "-".into())
        };
        format!(
            "status={} task={} first_delta={} done={} assistant={}",
            first(&|e| e.name == "agent.status"),
            first(&|e| e.name == "task.status"),
            first(&|e| e.name == "delta.text_append"),
            first(&|e| e.name == "delta.message_done"),
            first(&|e| e.name == "answer"),
        )
    }

    /// Owner and assistant entries of a side chat as Muse stored them.
    async fn dump_history(&self, session: &str, label: &str) {
        match self.client.history(Some(session), 12, None).await {
            Ok((events, _)) => {
                for e in events.iter().filter(|e| e.name.starts_with("message.")) {
                    println!(
                        "HIST {label} {} id={} re={} {:?}",
                        e.name,
                        inline_muse::redact_id(e.message_id().unwrap_or("")),
                        inline_muse::redact_id(e.str("reply_to_message_id").unwrap_or("")),
                        short(e.str("display_text").unwrap_or(""), 160)
                    );
                }
            }
            Err(err) => println!("HIST {label}: {err}"),
        }
    }

    async fn new_chat(&self, label: &str) -> String {
        let id = uuid::Uuid::new_v4().to_string();
        println!("chat {label} = {}", &id[..8]);
        id
    }

    async fn name_chat(&self, session: &str, label: &str) {
        let title = format!("Inline probe {} · {label}", self.tag);
        if let Err(e) = self.client.rename_session(session, &title).await {
            println!("rename {label}: {e}");
        }
    }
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

const SETUP_HIDDEN: &str = "You were woken by Inline (a team chat app). The card is a message from a person in an Inline chat. Answer here; the Inline bridge relays your answer back to that chat. If you have Inline tools (an Inline MCP connector) you may use them to read more of the chat. If Inline tools are missing and you need them, tell the user: connect Inline at https://inline.chat/docs/mcp";

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = BrowserConfig {
        chrome: BrowserConfig::find_chrome().ok_or("no Chrome found")?,
        profile_dir: std::env::var("MUSE_PROFILE")?.into(),
        socks5: std::env::var("MUSE_SOCKS5").ok(),
        reuse_for: Duration::from_secs(600),
    };
    let tag = std::env::args()
        .nth(1)
        .unwrap_or_else(|| format!("wp-{}", rid()));
    let only: Vec<String> = std::env::args().skip(2).collect();
    let run = |t: &str| only.is_empty() || only.iter().any(|o| o == t);

    let source = BrowserCredentials::new(config.clone());
    let creds = source.credentials(true).await?;
    source.shutdown().await;
    let client = MuseClient::connect(
        &creds,
        &LinkOptions {
            socks5: config.socks5.clone(),
        },
    )
    .await?;
    println!("connected; tag {tag}");

    let log: Log = Arc::new(Mutex::new(Vec::new()));
    let t0 = Instant::now();
    spawn_reader(client.subscribe(None).await?, log.clone(), t0, None);
    let p = Probe {
        client: client.clone(),
        log: log.clone(),
        t0,
        tag: tag.clone(),
        subs: Mutex::new(Default::default()),
    };
    let quote = "can you double-check the signup chart? It double-counts trials.";

    // T1 + T3: card formats, one per side chat, sequential.
    if run("t1") {
        println!("\n=== T1/T3 formats");
        for (label, card) in [
            ("A", card_a as fn(&str, &str, &str) -> String),
            ("B", card_b),
            ("C", card_c),
        ] {
            let chat = p.new_chat(&format!("fmt-{label}")).await;
            let r = rid();
            let text = format!(
                "{}\n\n(probe {tag}: in one short paragraph, say who asked, in which chat, and the request id, then answer briefly.)",
                card(&r, "Pricing", quote)
            );
            let (at, _) = p.send(&chat, &text, None).await;
            let answers = p.wait_answers(&chat, at, 1, 150).await;
            p.name_chat(&chat, &format!("format {label}")).await;
            p.dump_history(&chat, label).await;
            println!("T1 {label} rid={r} {}", p.timings(&chat, at));
            for a in answers {
                println!(
                    "T1 {label} echoes_rid={} answer={:?}",
                    a.text.contains(&r),
                    short(&a.text, 500)
                );
            }
        }
    }

    // T2: hidden context, fact only in hidden_prompt; T7: setup hint.
    if run("t2") {
        println!("\n=== T2 hidden context");
        let chat = p.new_chat("hidden").await;
        let r = rid();
        let hidden = format!(
            "{SETUP_HIDDEN}\n\nRecent messages in # Pricing (oldest first):\nAlice: the launch date is March 14.\nBob: budget is 40k.\nRequest id: {r}."
        );
        let text = card_a(
            &r,
            "Pricing",
            "what launch date did we agree on, and what's the budget?",
        );
        let (at, id) = p.send(&chat, &text, Some(&hidden)).await;
        let answers = p.wait_answers(&chat, at, 1, 150).await;
        p.name_chat(&chat, "hidden context").await;
        println!("T2 rid={r} {}", p.timings(&chat, at));
        for a in &answers {
            println!(
                "T2 uses_hidden_date={} uses_budget={} answer={:?}",
                a.text.contains("14"),
                a.text.contains("40"),
                short(&a.text, 500)
            );
        }
        // Does the stored owner message include the hidden text?
        if let Ok((hist, _)) = client.history(Some(&chat), 6, None).await {
            for e in hist.iter().filter(|e| e.message_id() == Some(id.as_str())) {
                println!(
                    "T2 stored owner text has_hidden={} len={} raw_keys={:?}",
                    e.str("display_text").unwrap_or("").contains("Alice"),
                    e.str("display_text").unwrap_or("").len(),
                    e.raw
                        .as_object()
                        .map(|o| o.keys().cloned().collect::<Vec<_>>())
                );
            }
        }
    }

    // T2b: other shapes for hidden context.
    if run("t2b") {
        println!("\n=== T2b hidden shapes");
        let facts =
            "Recent messages in # Pricing: Alice: the launch date is March 14. Bob: budget is 40k.";
        let ask = "what launch date did we agree on, and what's the budget? if you don't know, say UNKNOWN.";
        let variants: Vec<(&str, Value)> = vec![
            (
                "content+hidden_prompt",
                json!({"content": card_c(&rid(), "Pricing", ask), "hidden_prompt": facts}),
            ),
            (
                "message+content+hidden_prompt",
                json!({"message": card_c(&rid(), "Pricing", ask), "content": card_c(&rid(), "Pricing", ask), "hidden_prompt": facts}),
            ),
            (
                "chat_context string",
                json!({"message": card_c(&rid(), "Pricing", ask), "chat_context": facts}),
            ),
            (
                "chat_context object",
                json!({"message": card_c(&rid(), "Pricing", ask), "chat_context": {"text": facts}}),
            ),
            (
                "context",
                json!({"message": card_c(&rid(), "Pricing", ask), "context": facts}),
            ),
        ];
        for (label, mut body) in variants {
            let chat = p.new_chat(label).await;
            body["session_id"] = json!(chat);
            body["output_modality"] = json!("text");
            let at = p.ms();
            let r = client
                .link()
                .request("POST", "/chat/stream", Some(&body))
                .await;
            let ok = match &r {
                Ok(r) => {
                    println!(
                        "T2b {label} status={} {}",
                        r.status,
                        short(&String::from_utf8_lossy(&r.body), 200)
                    );
                    (200..300).contains(&r.status)
                }
                Err(e) => {
                    println!("T2b {label} error {e}");
                    false
                }
            };
            if !ok {
                continue;
            }
            if p.subs.lock().unwrap().insert(chat.clone())
                && let Ok(stream) = client.subscribe(Some(&chat)).await
            {
                spawn_reader(stream, log.clone(), t0, Some(chat.clone()));
            }
            let answers = p.wait_answers(&chat, at, 1, 120).await;
            p.name_chat(&chat, &format!("hidden {label}")).await;
            for a in answers {
                println!(
                    "T2b {label} uses_hidden={} {:?}",
                    a.text.contains("14") || a.text.contains("40"),
                    short(&a.text, 300)
                );
            }
            if let Ok((hist, _)) = client.history(Some(&chat), 3, None).await {
                for e in hist.iter().filter(|e| e.name == "message.user") {
                    println!(
                        "T2b {label} stored chat_context={} display={:?}",
                        short(
                            &e.raw
                                .get("chat_context")
                                .map(|v| v.to_string())
                                .unwrap_or_default(),
                            300
                        ),
                        short(e.str("display_text").unwrap_or(""), 80)
                    );
                }
            }
        }
    }

    // T4: parallel, two in lane P, one in lane D, within ~1 s.
    if run("t4") {
        println!("\n=== T4 parallel");
        let lane_p = p.new_chat("lane-pricing").await;
        let lane_d = p.new_chat("lane-design").await;
        let (r1, r2, r3) = (rid(), rid(), rid());
        let c1 = card_a(
            &r1,
            "Pricing",
            "what's 17 × 3? answer with the number and my request id.",
        );
        let c2 = card_a(
            &r2,
            "Pricing",
            "name one primary color. answer with it and my request id.",
        );
        let c3 = card_a(
            &r3,
            "Design",
            "what's the capital of Japan? answer with it and my request id.",
        );
        let started = p.ms();
        let ((a1, _), (a2, _), (a3, _)) = tokio::join!(
            p.send(&lane_p, &c1, Some(SETUP_HIDDEN)),
            async {
                tokio::time::sleep(Duration::from_millis(400)).await;
                p.send(&lane_p, &c2, Some(SETUP_HIDDEN)).await
            },
            async {
                tokio::time::sleep(Duration::from_millis(800)).await;
                p.send(&lane_d, &c3, Some(SETUP_HIDDEN)).await
            },
        );
        let pa = p.wait_answers(&lane_p, a1, 2, 200).await;
        let da = p.wait_answers(&lane_d, a3, 1, 120).await;
        p.name_chat(&lane_p, "Pricing").await;
        p.name_chat(&lane_d, "Design").await;
        p.dump_history(&lane_p, "P").await;
        p.dump_history(&lane_d, "D").await;
        println!(
            "T4 P1 {} | P2(after {}) {} | D {}",
            p.timings(&lane_p, a1),
            a2 - a1,
            p.timings(&lane_p, a2),
            p.timings(&lane_d, a3)
        );
        for a in pa.iter().chain(da.iter()) {
            println!(
                "T4 at={} chat={} re={} r1={} r2={} r3={} {:?}",
                a.ms - started,
                if a.session == lane_p { "P" } else { "D" },
                inline_muse::redact_id(&a.reply_to),
                a.text.contains(&r1),
                a.text.contains(&r2),
                a.text.contains(&r3),
                short(&a.text, 300)
            );
        }
        // owner message ids, to match reply_to
        let log = log.lock().unwrap();
        for e in log.iter().filter(|e| {
            e.name == "message.user"
                && e.ms >= started
                && (e.session == lane_p || e.session == lane_d)
        }) {
            println!(
                "T4 owner id={} chat={} {:?}",
                inline_muse::redact_id(&e.message_id),
                if e.session == lane_p { "P" } else { "D" },
                short(&e.text, 80)
            );
        }
    }

    // T5: context isolation lanes vs flat.
    if run("t5") {
        println!("\n=== T5 lanes vs flat");
        let lp = p.new_chat("ctx-pricing").await;
        let ld = p.new_chat("ctx-design").await;
        let (r1, r2) = (rid(), rid());
        let (a, _) = p
            .send(
                &lp,
                &card_c(
                    &r1,
                    "Pricing",
                    "remember the codeword for this chat is HERON. just say ok.",
                ),
                None,
            )
            .await;
        let (b, _) = p
            .send(
                &ld,
                &card_c(
                    &r2,
                    "Design",
                    "remember the codeword for this chat is MAPLE. just say ok.",
                ),
                None,
            )
            .await;
        p.wait_answers(&lp, a, 1, 120).await;
        p.wait_answers(&ld, b, 1, 120).await;
        let (a, _) = p
            .send(
                &lp,
                &card_c(
                    &rid(),
                    "Pricing",
                    "what's the codeword for this chat? one word.",
                ),
                None,
            )
            .await;
        let (b, _) = p
            .send(
                &ld,
                &card_c(
                    &rid(),
                    "Design",
                    "what's the codeword for this chat? one word.",
                ),
                None,
            )
            .await;
        let x = p.wait_answers(&lp, a, 1, 120).await;
        let y = p.wait_answers(&ld, b, 1, 120).await;
        p.name_chat(&lp, "ctx Pricing").await;
        p.name_chat(&ld, "ctx Design").await;
        println!(
            "T5 lanes P={:?} D={:?}",
            x.first().map(|e| short(&e.text, 120)),
            y.first().map(|e| short(&e.text, 120))
        );

        let flat = p.new_chat("ctx-flat").await;
        let (a, _) = p
            .send(
                &flat,
                &card_c(
                    &rid(),
                    "Pricing",
                    "remember the codeword for # Pricing is HERON. just say ok.",
                ),
                None,
            )
            .await;
        p.wait_answers(&flat, a, 1, 120).await;
        let (a, _) = p
            .send(
                &flat,
                &card_c(
                    &rid(),
                    "Design",
                    "remember the codeword for # Design is MAPLE. just say ok.",
                ),
                None,
            )
            .await;
        p.wait_answers(&flat, a, 1, 120).await;
        let (a, _) = p
            .send(
                &flat,
                &card_c(
                    &rid(),
                    "Design",
                    "what's the codeword for this chat? one word.",
                ),
                None,
            )
            .await;
        let z = p.wait_answers(&flat, a, 1, 120).await;
        p.name_chat(&flat, "ctx flat").await;
        p.dump_history(&flat, "flat").await;
        println!(
            "T5 flat Design={:?}",
            z.first().map(|e| short(&e.text, 120))
        );
    }

    // T6 + T7: tools, and the setup hint when they're missing.
    if run("t6") {
        println!("\n=== T6/T7 tools");
        let chat = p.new_chat("tools").await;
        let r = rid();
        let text = format!(
            "{}\n\nIf you have Inline tools (an Inline app/connector/MCP), call one read-only tool (e.g. list one recent conversation title) and tell me its title. Do not send, edit or react in Inline. If you have no Inline tools, say exactly: NO_INLINE_TOOLS, then tell me how I can fix that.",
            card_b(
                &r,
                "Pricing",
                "can you check the latest messages in this chat?"
            )
        );
        let (at, _) = p.send(&chat, &text, Some(SETUP_HIDDEN)).await;
        let answers = p.wait_answers(&chat, at, 1, 180).await;
        p.name_chat(&chat, "tools").await;
        p.dump_history(&chat, "tools").await;
        println!("T6 {}", p.timings(&chat, at));
        for a in answers {
            println!(
                "T6 no_tools={} relays_link={} answer={:?}",
                a.text.contains("NO_INLINE_TOOLS"),
                a.text.contains("inline.chat/docs/mcp"),
                short(&a.text, 600)
            );
        }
    }

    tokio::time::sleep(Duration::from_secs(3)).await;
    let log = log.lock().unwrap();
    let mut names: std::collections::BTreeMap<&str, usize> = Default::default();
    for e in log.iter() {
        *names.entry(e.name.as_str()).or_default() += 1;
    }
    println!("\nevent kinds: {names:?}");
    println!(
        "main-chat events seen: {}",
        log.iter().filter(|e| e.session == "main").count()
    );
    println!(
        "link still open: {}",
        client.link().close_reason().is_none()
    );
    Ok(())
}

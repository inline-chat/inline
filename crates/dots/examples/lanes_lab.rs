//! Live lab: the relay engine with lanes, the real Dots connector and the
//! owner's real Dot, with a recording stand-in for Inline. Two "chats"
//! interleave (a guest and the owner); the lab checks every Dot answer is
//! posted to the chat it belongs to, quoting the message it answers, and
//! nothing reaches the owner DM.
//!
//! cargo run -p inline-dots --example lanes_lab -- /path/to/codex

use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::BoxFuture;
use inline_dots::{
    CodexAppServerTokenSource, ConnectorSettings, DotsClient, DotsConfig, DotsConnector,
};
use inline_relay::{
    Button, FileData, InlineEvent, InlineMedia, InlinePost, InlineResult, InlineSide, Relay,
    RelayConfig, RelayStore,
};
use tokio::sync::watch;

#[derive(Default)]
struct Recorder {
    next: Mutex<i64>,
    /// (chat, quoted message, text); chat 0 is the owner DM.
    posts: Mutex<Vec<(i64, Option<i64>, String)>>,
}

impl Recorder {
    fn record(&self, chat: i64, post: &InlinePost) -> i64 {
        let mut next = self.next.lock().unwrap();
        *next += 1;
        println!(
            "  → {} quote={:?}: {}",
            if chat == 0 {
                "owner DM".to_owned()
            } else {
                format!("chat {chat}")
            },
            post.reply_to,
            post.text.split_whitespace().collect::<Vec<_>>().join(" ")
        );
        self.posts
            .lock()
            .unwrap()
            .push((chat, post.reply_to, post.text.clone()));
        5000 + *next
    }
}

fn ok<'a, T: Send + 'a>(value: T) -> BoxFuture<'a, InlineResult<T>> {
    Box::pin(async move { Ok(value) })
}

impl InlineSide for Recorder {
    fn post<'a>(&'a self, post: &'a InlinePost) -> BoxFuture<'a, InlineResult<i64>> {
        ok(self.record(0, post))
    }
    fn edit<'a>(
        &'a self,
        message_id: i64,
        text: &'a str,
        _buttons: Option<&'a [Vec<Button>]>,
    ) -> BoxFuture<'a, InlineResult<()>> {
        println!("  ✎ owner DM edit {message_id}: {text}");
        ok(())
    }
    fn react<'a>(&'a self, _: i64, _: &'a str, _: bool) -> BoxFuture<'a, InlineResult<()>> {
        ok(())
    }
    fn edit_as_owner<'a>(&'a self, _: i64, _: &'a str) -> BoxFuture<'a, InlineResult<()>> {
        ok(())
    }
    fn react_as_owner<'a>(
        &'a self,
        _: i64,
        _: &'a str,
        _: bool,
    ) -> BoxFuture<'a, InlineResult<()>> {
        ok(())
    }
    fn typing(&self, _: bool) -> BoxFuture<'_, InlineResult<()>> {
        ok(())
    }
    fn answer_action<'a>(&'a self, _: i64, _: Option<&'a str>) -> BoxFuture<'a, InlineResult<()>> {
        ok(())
    }
    fn mark_read(&self, _: i64) -> BoxFuture<'_, InlineResult<()>> {
        ok(())
    }
    fn update_profile<'a>(
        &'a self,
        _: Option<&'a str>,
        _: Option<&'a FileData>,
    ) -> BoxFuture<'a, InlineResult<()>> {
        ok(())
    }
    fn fetch_media<'a>(
        &'a self,
        _: &'a InlineMedia,
        _: usize,
    ) -> BoxFuture<'a, InlineResult<FileData>> {
        Box::pin(async move { Err(inline_relay::InlineError::new("no media in the lab")) })
    }
    fn post_in<'a>(
        &'a self,
        chat_id: i64,
        post: &'a InlinePost,
    ) -> BoxFuture<'a, InlineResult<i64>> {
        ok(self.record(chat_id, post))
    }
    fn edit_in<'a>(
        &'a self,
        chat_id: i64,
        message_id: i64,
        text: &'a str,
    ) -> BoxFuture<'a, InlineResult<()>> {
        println!("  ✎ chat {chat_id} edit {message_id}: {text}");
        ok(())
    }
    fn command<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> BoxFuture<'a, InlineResult<Option<String>>> {
        ok(None)
    }
}

fn guest(
    chat_id: i64,
    message_id: i64,
    sender: Option<&str>,
    title: &str,
    text: &str,
) -> InlineEvent {
    InlineEvent::Guest {
        chat_id,
        message_id,
        sender_name: sender.map(str::to_owned),
        chat_title: Some(title.into()),
        from: Some(inline_relay::Person {
            name: sender.unwrap_or("Mo").to_owned(),
            username: Some(sender.unwrap_or("mo").to_lowercase()),
        }),
        threaded: false,
        text: text.into(),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let codex = std::env::args().nth(1).unwrap_or_else(|| "codex".into());
    let client = DotsClient::new(
        DotsConfig::default(),
        Arc::new(CodexAppServerTokenSource::new(codex)),
    )?;
    let connector = Arc::new(DotsConnector::new(client, ConnectorSettings::default()));
    let inline = Arc::new(Recorder::default());
    let store = Arc::new(RelayStore::open_in_memory()?);
    let relay = Relay::new(
        connector,
        inline.clone(),
        store,
        RelayConfig {
            owner_user_id: 1600,
            agent_name: "Jared".into(),
            network_name: "ChatGPT".into(),
            request_salt: format!("lanes-lab-{}", std::process::id()),
            mirror_owner_default: true,
        },
    );
    let relay = Arc::new(relay.with_other_chats());
    relay.recover().await?;
    let (stop, stopped) = watch::channel(false);
    let runner = {
        let relay = relay.clone();
        tokio::spawn(async move { relay.run_remote(stopped).await })
    };
    let mut health = relay.health();
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if health.borrow().connector.is_some() {
                break;
            }
            if health.changed().await.is_err() {
                break;
            }
        }
    })
    .await?;
    println!("connector: {:?}", relay.health().borrow().connector);
    tokio::time::sleep(Duration::from_secs(3)).await;

    println!("round 1: chat 701 (guest Alice) and chat 702 (owner), interleaved");
    relay
        .handle_inline(guest(
            701,
            1,
            Some("Alice"),
            "Lab Pricing",
            "[lanes lab] Reply with just: lab-alpha. Remember the number 47 for this chat.",
        ))
        .await?;
    relay
        .handle_inline(guest(
            702,
            1,
            None,
            "Lab Launch",
            "[lanes lab] Reply with just: lab-bravo. Remember the word pineapple for this chat.",
        ))
        .await?;
    tokio::time::sleep(Duration::from_secs(45)).await;
    println!("round 2: memory check in both");
    let ask = "[lanes lab] From this chat only: what number and what word did I ask you to remember? \
               Say none for any you don't have. One line.";
    relay
        .handle_inline(guest(702, 2, None, "Lab Launch", ask))
        .await?;
    relay
        .handle_inline(guest(701, 2, Some("Alice"), "Lab Pricing", ask))
        .await?;

    let secs: u64 = std::env::var("LAB_SECS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(240);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(5)).await;
        let posts = inline.posts.lock().unwrap().clone();
        let answered = |chat: i64, quote: i64| {
            posts
                .iter()
                .any(|(c, q, _)| *c == chat && *q == Some(quote))
        };
        if answered(701, 1) && answered(701, 2) && answered(702, 1) && answered(702, 2) {
            tokio::time::sleep(Duration::from_secs(15)).await;
            break;
        }
    }
    let _ = stop.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(10), runner).await;

    let posts = inline.posts.lock().unwrap().clone();
    println!("\nresult:");
    for (chat, quote, text) in &posts {
        println!(
            "  chat={chat} quote={quote:?} text={}",
            text.split_whitespace().collect::<Vec<_>>().join(" ")
        );
    }
    let owner_dm = posts.iter().filter(|(c, _, _)| *c == 0).count();
    let check = |chat: i64, quote: i64, want: &[&str]| {
        posts.iter().any(|(c, q, t)| {
            *c == chat && *q == Some(quote) && want.iter().all(|w| t.to_lowercase().contains(w))
        })
    };
    let results = [
        ("701 #1 lab-alpha", check(701, 1, &["lab-alpha"])),
        ("702 #1 lab-bravo", check(702, 1, &["lab-bravo"])),
        (
            "701 #2 47, not pineapple",
            check(701, 2, &["47"]) && !check(701, 2, &["pineapple"]),
        ),
        (
            "702 #2 pineapple, not 47",
            check(702, 2, &["pineapple"]) && !check(702, 2, &["47"]),
        ),
        ("nothing in owner DM", owner_dm == 0),
    ];
    for (name, passed) in results {
        println!("  {} {name}", if passed { "PASS" } else { "FAIL" });
    }
    Ok(())
}

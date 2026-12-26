//! Live lab: the relay engine with the real Muse connector and the owner's
//! real Muse, with a recording stand-in for Inline. Two "chats" talk to Muse
//! at once (the owner in one, a guest in the other), two of them in parallel
//! in the same chat. Each chat gets its own Muse side chat; the lab checks
//! answers land in their own chat, context stays apart, the hidden context
//! tells Muse who is asking, typing shows in the right chat, and nothing
//! reaches the owner DM.
//!
//! `MUSE_PROFILE=dir [MUSE_SOCKS5=host:port] lanes_lab`

use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::future::BoxFuture;
use inline_muse::{BrowserConfig, BrowserCredentials, LinkOptions, MuseConnector, MuseSettings};
use inline_relay::{
    Button, FileData, InlineEvent, InlineMedia, InlinePost, InlineResult, InlineSide, Person,
    Relay, RelayConfig, RelayStore,
};
use tokio::sync::watch;

static START: OnceLock<Instant> = OnceLock::new();

fn started() -> f32 {
    START.get_or_init(Instant::now).elapsed().as_secs_f32()
}

#[derive(Default)]
struct Recorder {
    next: Mutex<i64>,
    /// (chat, quoted message, text, as last edited); chat 0 is the owner DM.
    posts: Mutex<Vec<(i64, Option<i64>, String)>>,
    ids: Mutex<Vec<i64>>,
    /// (seconds since start, chat, typing).
    typing: Mutex<Vec<(f32, i64, bool)>>,
    edits: Mutex<usize>,
}

impl Recorder {
    fn record(&self, chat: i64, post: &InlinePost) -> i64 {
        let mut next = self.next.lock().unwrap();
        *next += 1;
        println!(
            "  → t={:.1}s {} quote={:?}: {}",
            started(),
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
        self.ids.lock().unwrap().push(5000 + *next);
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
    fn typing(&self, active: bool) -> BoxFuture<'_, InlineResult<()>> {
        self.typing.lock().unwrap().push((started(), 0, active));
        ok(())
    }
    fn typing_in(&self, chat_id: i64, active: bool) -> BoxFuture<'_, InlineResult<()>> {
        println!("  … t={:.1}s chat {chat_id} typing={active}", started());
        self.typing
            .lock()
            .unwrap()
            .push((started(), chat_id, active));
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
        *self.edits.lock().unwrap() += 1;
        if let Some(index) = self
            .ids
            .lock()
            .unwrap()
            .iter()
            .position(|id| *id == message_id)
        {
            self.posts.lock().unwrap()[index].2 = text.to_owned();
        }
        println!(
            "  ✎ chat {chat_id} edit {message_id}: {}",
            text.split_whitespace().collect::<Vec<_>>().join(" ")
        );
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

fn ask(chat_id: i64, message_id: i64, owner: bool, title: &str, text: &str) -> InlineEvent {
    let (name, username) = if owner {
        ("Mo", "mo")
    } else {
        ("Alice", "alice")
    };
    InlineEvent::Guest {
        chat_id,
        message_id,
        sender_name: (!owner).then(|| name.to_owned()),
        chat_title: Some(title.into()),
        from: Some(Person {
            name: name.into(),
            username: Some(username.into()),
        }),
        threaded: false,
        text: text.into(),
    }
}

async fn wait_for(
    inline: &Recorder,
    secs: u64,
    done: impl Fn(&[(i64, Option<i64>, String)]) -> bool,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(2)).await;
        if done(&inline.posts.lock().unwrap()) {
            // Let the streamed answer settle.
            tokio::time::sleep(Duration::from_secs(6)).await;
            return;
        }
    }
    println!("  (timed out waiting)");
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    started();
    let browser = BrowserConfig {
        chrome: BrowserConfig::find_chrome().ok_or("no Chrome found")?,
        profile_dir: std::env::var("MUSE_PROFILE")?.into(),
        socks5: std::env::var("MUSE_SOCKS5").ok(),
        reuse_for: Duration::from_secs(600),
    };
    let connector = Arc::new(MuseConnector::new(
        Arc::new(BrowserCredentials::new(browser.clone())),
        MuseSettings {
            link: LinkOptions {
                socks5: browser.socks5.clone(),
            },
            ..Default::default()
        },
    ));
    // The bridge mirrors Muse's main chat into Inline: never run unless every
    // request goes to a side chat.
    {
        use inline_relay::Connector;
        assert!(
            connector.capabilities().reply_threads
                && connector
                    .open_lane(Some("x"))
                    .await?
                    .is_some_and(|l| l.starts_with("side:")),
            "Muse must open side-chat lanes"
        );
    }
    let inline = Arc::new(Recorder::default());
    let store = Arc::new(RelayStore::open_in_memory()?);
    let relay = Relay::new(
        connector,
        inline.clone(),
        store,
        RelayConfig {
            owner_user_id: 1600,
            agent_name: "Muse".into(),
            network_name: "Muse".into(),
            request_salt: format!("muse-lanes-lab-{}", std::process::id()),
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
    tokio::time::timeout(Duration::from_secs(90), async {
        loop {
            if matches!(
                health.borrow().connector,
                Some(inline_relay::ConnectorHealth::Ready)
            ) {
                break;
            }
            if health.changed().await.is_err() {
                break;
            }
        }
    })
    .await?;
    println!(
        "t={:.1}s connector: {:?}",
        started(),
        relay.health().borrow().connector
    );

    println!("round 1: two at once in Pricing (owner), one in Design (guest)");
    relay
        .handle_inline(ask(701, 1, true, "Lab Pricing", "what's 17 × 3?"))
        .await?;
    relay
        .handle_inline(ask(
            701,
            2,
            true,
            "Lab Pricing",
            "and name one primary color",
        ))
        .await?;
    relay
        .handle_inline(ask(
            702,
            1,
            false,
            "Lab Design",
            "remember the word MAPLE for this chat, and tell me the capital of Japan",
        ))
        .await?;
    wait_for(&inline, 150, |p| {
        p.iter().any(|(c, _, _)| *c == 701) && p.iter().any(|(c, _, _)| *c == 702)
    })
    .await;

    println!("round 2: memory stays in its chat; the guest asks who they are");
    let before = inline.posts.lock().unwrap().len();
    relay
        .handle_inline(ask(
            701,
            3,
            true,
            "Lab Pricing",
            "what word did I ask you to remember in this chat? say none if none. one line",
        ))
        .await?;
    relay
        .handle_inline(ask(702, 2, false, "Lab Design",
            "which word did I ask you to remember here? also: who am I, and am I your owner? one line"))
        .await?;
    wait_for(&inline, 150, |p| {
        p[before..]
            .iter()
            .any(|(c, q, _)| *c == 701 && *q == Some(3))
            && p[before..]
                .iter()
                .any(|(c, q, _)| *c == 702 && *q == Some(2))
    })
    .await;
    let _ = stop.send(true);
    let _ = tokio::time::timeout(Duration::from_secs(10), runner).await;

    let posts = inline.posts.lock().unwrap().clone();
    let typing = inline.typing.lock().unwrap().clone();
    println!("\nresult:");
    for (chat, quote, text) in &posts {
        println!(
            "  chat={chat} quote={quote:?} text={}",
            text.split_whitespace().collect::<Vec<_>>().join(" ")
        );
    }
    println!("  typing: {typing:?}");
    println!("  edits (streaming): {}", inline.edits.lock().unwrap());
    let has = |chat: i64, quote: Option<i64>, want: &[&str], not: &[&str]| {
        posts.iter().any(|(c, q, t)| {
            let t = t.to_lowercase();
            *c == chat
                && (quote.is_none() || *q == quote)
                && want.iter().all(|w| t.contains(w))
                && !not.iter().any(|w| t.contains(w))
        })
    };
    let results = [
        (
            "Pricing: 51 and a color (both requests)",
            has(701, None, &["51"], &[])
                && posts.iter().any(|(c, _, t)| {
                    *c == 701
                        && ["red", "blue", "yellow"]
                            .iter()
                            .any(|w| t.to_lowercase().contains(w))
                }),
        ),
        ("Design: Tokyo", has(702, None, &["tokyo"], &[])),
        (
            "Pricing round 2 quoted, no maple",
            has(701, Some(3), &[], &["maple"]),
        ),
        (
            "Design round 2 quoted, maple",
            has(702, Some(2), &["maple"], &[]),
        ),
        (
            "Design knows Alice is not the owner",
            has(702, Some(2), &["alice"], &[]),
        ),
        (
            "typing in 701",
            typing.iter().any(|(_, c, a)| *c == 701 && *a),
        ),
        (
            "typing in 702",
            typing.iter().any(|(_, c, a)| *c == 702 && *a),
        ),
        ("nothing in owner DM", posts.iter().all(|(c, _, _)| *c != 0)),
    ];
    for (name, passed) in results {
        println!("  {} {name}", if passed { "PASS" } else { "FAIL" });
    }
    Ok(())
}

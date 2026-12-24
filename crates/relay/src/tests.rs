//! Engine tests against in-memory fakes of both sides.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use crate::*;

const OWNER: i64 = 100;

#[derive(Default)]
struct FakeInline {
    fail_next_post: Mutex<bool>,
    fail_next_file_post: Mutex<bool>,
    fail_next_edit: Mutex<bool>,
    /// Edits fail as Inline does for a deleted message.
    edits_gone: Mutex<bool>,
    fail_next_reaction: Mutex<bool>,
    fail_next_button_post: Mutex<bool>,
    fail_post_count: Mutex<u32>,
    /// Posts with exactly this text always fail (a message Inline rejects).
    fail_text: Mutex<Option<String>>,
    outage_post_count: Mutex<u32>,
    /// Posts with exactly this text always time out.
    timeout_text: Mutex<Option<String>>,
    next_id: Mutex<i64>,
    posts: Mutex<Vec<(i64, InlinePost)>>,
    edits: Mutex<Vec<(i64, String, usize)>>,
    reactions: Mutex<Vec<(i64, String, bool)>>,
    typing: Mutex<Vec<bool>>,
    toasts: Mutex<Vec<String>>,
    reads: Mutex<Vec<i64>>,
    profiles: Mutex<Vec<(Option<String>, Option<usize>)>>,
    owner_edits: Mutex<Vec<(i64, String)>>,
    owner_reactions: Mutex<Vec<(i64, String, bool)>>,
    guest_posts: Mutex<Vec<(i64, i64, InlinePost)>>,
    guest_edits: Mutex<Vec<(i64, i64, String)>>,
    /// Typing shown in other chats: (chat, active).
    typing_in: Mutex<Vec<(i64, bool)>>,
}

impl FakeInline {
    fn posts(&self) -> Vec<(i64, InlinePost)> {
        self.posts.lock().unwrap().clone()
    }
    fn texts(&self) -> Vec<String> {
        self.posts()
            .into_iter()
            .map(|(_, post)| post.text)
            .collect()
    }
    /// Fails this post when the test asked for failures or an outage.
    fn refusal(&self) -> InlineResult<()> {
        let mut failures = self.fail_post_count.lock().unwrap();
        if *failures > 0 {
            *failures -= 1;
            return Err(InlineError::new("bad message"));
        }
        let mut outages = self.outage_post_count.lock().unwrap();
        if *outages > 0 {
            *outages -= 1;
            return Err(InlineError::transient("Inline is unreachable"));
        }
        Ok(())
    }
}

impl InlineSide for FakeInline {
    fn post<'a>(&'a self, post: &'a InlinePost) -> BoxFuture<'a, InlineResult<i64>> {
        Box::pin(async move {
            self.refusal()?;
            if self.timeout_text.lock().unwrap().as_deref() == Some(post.text.as_str()) {
                return Err(InlineError::transient("the upload timed out"));
            }
            if self.fail_text.lock().unwrap().as_deref() == Some(post.text.as_str()) {
                return Err(InlineError::new("bad message"));
            }
            if (!post.buttons.is_empty()
                && std::mem::take(&mut *self.fail_next_button_post.lock().unwrap()))
                || std::mem::take(&mut *self.fail_next_post.lock().unwrap())
                || (post.file.is_some()
                    && std::mem::take(&mut *self.fail_next_file_post.lock().unwrap()))
            {
                return Err(InlineError::new("temporary Inline outage"));
            }
            // Inline dedupes by the random id derived from the key: a repost
            // returns the message already sent, whatever its content.
            if let Some((id, _)) = self
                .posts
                .lock()
                .unwrap()
                .iter()
                .find(|(_, earlier)| earlier.key == post.key)
            {
                return Ok(*id);
            }
            let mut next = self.next_id.lock().unwrap();
            *next += 1;
            let id = 1000 + *next;
            self.posts.lock().unwrap().push((id, post.clone()));
            Ok(id)
        })
    }
    fn edit<'a>(
        &'a self,
        message_id: i64,
        text: &'a str,
        buttons: Option<&'a [Vec<Button>]>,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            if std::mem::take(&mut *self.fail_next_edit.lock().unwrap()) {
                return Err(InlineError::new("temporary Inline outage"));
            }
            if *self.edits_gone.lock().unwrap() {
                return Err(InlineError::new("Invalid message id (MESSAGE_ID_INVALID)"));
            }
            self.edits.lock().unwrap().push((
                message_id,
                text.to_owned(),
                buttons.map_or(usize::MAX, <[_]>::len),
            ));
            Ok(())
        })
    }
    fn react<'a>(
        &'a self,
        message_id: i64,
        emoji: &'a str,
        remove: bool,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            if std::mem::take(&mut *self.fail_next_reaction.lock().unwrap()) {
                return Err(InlineError::new("temporary Inline outage"));
            }
            self.reactions
                .lock()
                .unwrap()
                .push((message_id, emoji.to_owned(), remove));
            Ok(())
        })
    }
    fn edit_as_owner<'a>(
        &'a self,
        message_id: i64,
        text: &'a str,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            self.owner_edits
                .lock()
                .unwrap()
                .push((message_id, text.to_owned()));
            Ok(())
        })
    }
    fn react_as_owner<'a>(
        &'a self,
        message_id: i64,
        emoji: &'a str,
        remove: bool,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            self.owner_reactions
                .lock()
                .unwrap()
                .push((message_id, emoji.to_owned(), remove));
            Ok(())
        })
    }
    fn typing(&self, active: bool) -> BoxFuture<'_, InlineResult<()>> {
        Box::pin(async move {
            self.typing.lock().unwrap().push(active);
            Ok(())
        })
    }
    fn typing_in(&self, chat_id: i64, active: bool) -> BoxFuture<'_, InlineResult<()>> {
        Box::pin(async move {
            self.typing_in.lock().unwrap().push((chat_id, active));
            Ok(())
        })
    }
    fn answer_action<'a>(
        &'a self,
        _interaction_id: i64,
        toast: Option<&'a str>,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            self.toasts
                .lock()
                .unwrap()
                .push(toast.unwrap_or_default().to_owned());
            Ok(())
        })
    }
    fn mark_read(&self, message_id: i64) -> BoxFuture<'_, InlineResult<()>> {
        Box::pin(async move {
            self.reads.lock().unwrap().push(message_id);
            Ok(())
        })
    }
    fn update_profile<'a>(
        &'a self,
        name: Option<&'a str>,
        avatar: Option<&'a FileData>,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            self.profiles
                .lock()
                .unwrap()
                .push((name.map(str::to_owned), avatar.map(|a| a.bytes.len())));
            Ok(())
        })
    }
    fn fetch_media<'a>(
        &'a self,
        media: &'a InlineMedia,
        _limit: usize,
    ) -> BoxFuture<'a, InlineResult<FileData>> {
        Box::pin(async move {
            Ok(FileData {
                name: media.name.clone().unwrap_or_default(),
                mime: "image/png".into(),
                bytes: vec![1, 2, 3],
            })
        })
    }
    fn post_in<'a>(
        &'a self,
        chat_id: i64,
        post: &'a InlinePost,
    ) -> BoxFuture<'a, InlineResult<i64>> {
        Box::pin(async move {
            self.refusal()?;
            let mut next = self.next_id.lock().unwrap();
            *next += 1;
            let id = 1000 + *next;
            self.guest_posts
                .lock()
                .unwrap()
                .push((chat_id, id, post.clone()));
            Ok(id)
        })
    }
    fn first_name(&self, user_id: i64) -> BoxFuture<'_, Option<String>> {
        Box::pin(async move { (user_id == OWNER).then(|| "Mo".to_owned()) })
    }
    fn edit_in<'a>(
        &'a self,
        chat_id: i64,
        message_id: i64,
        text: &'a str,
    ) -> BoxFuture<'a, InlineResult<()>> {
        Box::pin(async move {
            self.guest_edits
                .lock()
                .unwrap()
                .push((chat_id, message_id, text.to_owned()));
            Ok(())
        })
    }
    fn command<'a>(
        &'a self,
        name: &'a str,
        arguments: &'a str,
    ) -> BoxFuture<'a, InlineResult<Option<String>>> {
        Box::pin(async move { Ok((name == "share").then(|| format!("shared with {arguments}"))) })
    }
}

#[derive(Default)]
struct FakeConnector {
    run_messages: Mutex<Vec<RemoteMessage>>,
    sends: Mutex<Vec<OutboundMessage>>,
    send_results: Mutex<VecDeque<ConnectorResult<String>>>,
    find_results: Mutex<VecDeque<ConnectorResult<Option<String>>>>,
    finds: Mutex<usize>,
    reactions: Mutex<Vec<(String, Option<String>)>>,
    answers: Mutex<Vec<(String, String, bool)>>,
    file_failures: Mutex<u32>,
    typing: Mutex<u32>,
    read_marks: Mutex<Vec<String>>,
    /// Runs that fail right away, in order, before runs succeed.
    run_errors: Mutex<VecDeque<ConnectorError>>,
    /// How long each failing run stays up first (zero when missing).
    run_error_after: Mutex<VecDeque<std::time::Duration>>,
    runs: Mutex<usize>,
    /// Health a good run reports first (`Ready` when missing).
    start_health: Mutex<Option<ConnectorHealth>>,
    /// Reported as `Capabilities::turns`.
    turns: Mutex<bool>,
    reply_threads: Mutex<bool>,
    exact_replies: Mutex<bool>,
    /// `Some`: `/stop` is supported and answers this.
    interrupt_result: Mutex<Option<ConnectorResult<bool>>>,
    interrupts: Mutex<usize>,
    hang_interrupt: Mutex<bool>,
    /// Opens lanes itself (like Muse side chats): titles asked for.
    side_lanes: Mutex<Option<Vec<Option<String>>>>,
}

impl Connector for FakeConnector {
    fn open_lane<'a>(
        &'a self,
        chat_title: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<Option<String>>> {
        Box::pin(async move {
            let mut lanes = self.side_lanes.lock().unwrap();
            Ok(lanes.as_mut().map(|opened| {
                opened.push(chat_title.map(str::to_owned));
                format!("side:{}", opened.len())
            }))
        })
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            reactions: true,
            send_files: true,
            max_file_bytes: 1024,
            edits: false,
            turns: *self.turns.lock().unwrap(),
            reply_threads: *self.reply_threads.lock().unwrap(),
            exact_replies: *self.exact_replies.lock().unwrap(),
            interrupt: self.interrupt_result.lock().unwrap().is_some(),
        }
    }
    fn run<'a>(
        &'a self,
        _checkpoint: Option<String>,
        _events: tokio::sync::mpsc::Sender<ConnectorEvent>,
    ) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            *self.runs.lock().unwrap() += 1;
            let failure = self.run_errors.lock().unwrap().pop_front();
            if let Some(error) = failure {
                let after = self.run_error_after.lock().unwrap().pop_front();
                if let Some(after) = after.filter(|after| !after.is_zero()) {
                    tokio::time::sleep(after).await;
                }
                return Err(error);
            }
            let messages = self.run_messages.lock().unwrap().clone();
            let health = self
                .start_health
                .lock()
                .unwrap()
                .clone()
                .unwrap_or(ConnectorHealth::Ready);
            _events.send(ConnectorEvent::Health(health)).await.unwrap();
            for message in messages {
                _events
                    .send(ConnectorEvent::Message(message))
                    .await
                    .unwrap();
            }
            _events.closed().await;
            Ok(())
        })
    }
    fn send<'a>(&'a self, message: &'a OutboundMessage) -> BoxFuture<'a, ConnectorResult<String>> {
        Box::pin(async move {
            let count = {
                let mut sends = self.sends.lock().unwrap();
                sends.push(message.clone());
                sends.len()
            };
            self.send_results
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or_else(|| Ok(format!("remote-sent-{count}")))
        })
    }
    fn find_sent<'a>(
        &'a self,
        _request_id: &'a str,
        _reply_to: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<Option<String>>> {
        Box::pin(async move {
            *self.finds.lock().unwrap() += 1;
            self.find_results
                .lock()
                .unwrap()
                .pop_front()
                .unwrap_or(Ok(None))
        })
    }
    fn set_reaction<'a>(
        &'a self,
        message_id: &'a str,
        emoji: Option<&'a str>,
    ) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            self.reactions
                .lock()
                .unwrap()
                .push((message_id.to_owned(), emoji.map(str::to_owned)));
            Ok(())
        })
    }
    fn fetch_file<'a>(
        &'a self,
        _message_id: &'a str,
        file: &'a RemoteFile,
    ) -> BoxFuture<'a, ConnectorResult<Option<FileData>>> {
        Box::pin(async move {
            {
                let mut failures = self.file_failures.lock().unwrap();
                if *failures > 0 {
                    *failures -= 1;
                    return Err(ConnectorError::new(FailureKind::Transient, "storage 503"));
                }
            }
            Ok((file.locator != "gone").then(|| FileData {
                name: file.name.clone().unwrap_or_default(),
                mime: "image/png".into(),
                bytes: vec![9],
            }))
        })
    }
    fn answer_confirmation<'a>(
        &'a self,
        message_id: &'a str,
        key: &'a str,
        accept: bool,
    ) -> BoxFuture<'a, ConnectorResult<ConfirmationAnswer>> {
        Box::pin(async move {
            self.answers
                .lock()
                .unwrap()
                .push((message_id.to_owned(), key.to_owned(), accept));
            Ok(ConfirmationAnswer::Applied)
        })
    }
    fn describe(&self) -> BoxFuture<'_, String> {
        Box::pin(async { "Dot: Test".to_owned() })
    }
    fn owner_typing(&self) -> BoxFuture<'_, ConnectorResult<()>> {
        Box::pin(async move {
            *self.typing.lock().unwrap() += 1;
            Ok(())
        })
    }
    fn interrupt(&self) -> BoxFuture<'_, ConnectorResult<bool>> {
        Box::pin(async move {
            *self.interrupts.lock().unwrap() += 1;
            if *self.hang_interrupt.lock().unwrap() {
                std::future::pending::<()>().await;
            }
            self.interrupt_result
                .lock()
                .unwrap()
                .clone()
                .expect("only called when supported")
        })
    }
    fn mark_read<'a>(&'a self, message_id: &'a str) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            self.read_marks.lock().unwrap().push(message_id.to_owned());
            Ok(())
        })
    }
    fn fetch_avatar<'a>(
        &'a self,
        _locator: &'a str,
    ) -> BoxFuture<'a, ConnectorResult<Option<FileData>>> {
        Box::pin(async {
            Ok(Some(FileData {
                name: "avatar.png".into(),
                mime: "image/png".into(),
                bytes: vec![0; 4],
            }))
        })
    }
}

struct Harness {
    relay: Relay,
    inline: Arc<FakeInline>,
    connector: Arc<FakeConnector>,
    store: Arc<RelayStore>,
}

fn harness() -> Harness {
    harness_with_store(RelayStore::open_in_memory().unwrap())
}

fn harness_with_store(store: RelayStore) -> Harness {
    let inline = Arc::new(FakeInline::default());
    let connector = Arc::new(FakeConnector::default());
    let store = Arc::new(store);
    let relay = Relay::new(
        connector.clone(),
        inline.clone(),
        store.clone(),
        RelayConfig {
            owner_user_id: OWNER,
            agent_name: "Dot".into(),
            network_name: "ChatGPT".into(),
            request_salt: "bot-1".into(),
            mirror_owner_default: true,
        },
    );
    Harness {
        relay,
        inline,
        connector,
        store,
    }
}

/// Shaped like a Dot: a thread per chat, and each answer replies to the
/// message it answers.
fn dot() -> Harness {
    let h = harness();
    *h.connector.reply_threads.lock().unwrap() = true;
    *h.connector.exact_replies.lock().unwrap() = true;
    h
}

/// Shaped like Grok Bot: one conversation, and answers carry their turn.
fn grok() -> Harness {
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    h
}

/// Shaped like Muse: a side chat per chat, which answers name as their
/// parent.
fn muse() -> Harness {
    let h = harness();
    *h.connector.reply_threads.lock().unwrap() = true;
    *h.connector.side_lanes.lock().unwrap() = Some(Vec::new());
    h
}

fn agent(id: &str, text: &str, revision: &str) -> RemoteMessage {
    RemoteMessage {
        id: id.into(),
        speaker: Speaker::Agent,
        client_request_id: None,
        text: text.into(),
        files: Vec::new(),
        reply_to: None,
        deleted: false,
        agent_reaction: None,
        owner_reaction: None,
        task_id: None,
        confirmation: None,
        options: Vec::new(),
        revision: revision.into(),
        turn: None,
    }
}

fn owner_text(message_id: i64, text: &str) -> InlineEvent {
    InlineEvent::Message {
        message_id,
        sender_id: OWNER,
        text: text.into(),
        reply_to: None,
        media: None,
        edited: false,
    }
}

#[tokio::test]
async fn agent_message_posts_once_and_edits_on_change() {
    let h = harness();
    let message = agent("m1", "hello", "r1");
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    assert_eq!(h.inline.texts(), vec!["hello"]);
    let edited = RemoteMessage {
        text: "hello again".into(),
        revision: "r2".into(),
        ..message
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(edited))
        .await
        .unwrap();
    let edits = h.inline.edits.lock().unwrap().clone();
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0].1, "hello again");
    assert_eq!(h.inline.posts().len(), 1);
}

#[tokio::test]
async fn deleted_remote_message_is_replaced() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m1", "x", "r1")))
        .await
        .unwrap();
    let mut deleted = agent("m1", "", "r2");
    deleted.deleted = true;
    h.relay
        .handle_remote(ConnectorEvent::Message(deleted))
        .await
        .unwrap();
    assert_eq!(h.inline.edits.lock().unwrap()[0].1, "_Deleted in ChatGPT._");
}

#[tokio::test]
async fn owner_message_is_sent_once_and_echo_is_not_mirrored() {
    let h = harness();
    h.relay
        .handle_inline(owner_text(7, "hi Dot"))
        .await
        .unwrap();
    // Redelivery of the same Inline event.
    h.relay
        .handle_inline(owner_text(7, "hi Dot"))
        .await
        .unwrap();
    let sends = h.connector.sends.lock().unwrap().clone();
    assert_eq!(sends.len(), 1);
    assert_eq!(sends[0].text, "hi Dot");
    assert_eq!(sends[0].request_id, correlation_id("bot-1", 7));

    // The remote echo of the same message must not be mirrored back.
    let echo = RemoteMessage {
        speaker: Speaker::Owner,
        client_request_id: Some(sends[0].request_id.clone()),
        ..agent("remote-sent-1", "hi Dot", "e1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(echo.clone()))
        .await
        .unwrap();
    assert!(h.inline.posts().is_empty());

    // The Dot reacts to the owner's message: the bot reacts in Inline.
    let reacted = RemoteMessage {
        agent_reaction: Some("👍".into()),
        ..echo
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(reacted))
        .await
        .unwrap();
    assert_eq!(
        h.inline.reactions.lock().unwrap().clone(),
        vec![(7, "👍".to_owned(), false)]
    );
}

#[tokio::test]
async fn replies_map_both_ways() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m1", "question?", "r1")))
        .await
        .unwrap();
    let inline_id = h.inline.posts()[0].0;
    h.relay
        .handle_inline(InlineEvent::Message {
            message_id: 8,
            sender_id: OWNER,
            text: "answer".into(),
            reply_to: Some(inline_id),
            media: None,
            edited: false,
        })
        .await
        .unwrap();
    assert_eq!(
        h.connector.sends.lock().unwrap()[0].reply_to.as_deref(),
        Some("m1")
    );
    let mut reply = agent("m2", "thanks", "r1");
    reply.reply_to = Some("remote-sent-1".into());
    h.relay
        .handle_remote(ConnectorEvent::Message(reply))
        .await
        .unwrap();
    assert_eq!(h.inline.posts()[1].1.reply_to, Some(8));
}

#[tokio::test]
async fn uncertain_send_is_reconciled_before_resending() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(
            FailureKind::Uncertain,
            "timed out",
        )));
    h.relay
        .handle_inline(owner_text(9, "important"))
        .await
        .unwrap();
    assert_eq!(h.store.pending_sends().unwrap().len(), 1);
    assert!(
        h.inline.texts().is_empty(),
        "one blip is retried before the owner hears of it"
    );
    // The earlier attempt landed after all.
    h.connector
        .find_results
        .lock()
        .unwrap()
        .push_back(Ok(Some("m-late".into())));
    h.store
        .defer_send(&correlation_id("bot-1", 9), 1, 0)
        .unwrap();
    h.relay.retry_pending().await.unwrap();
    assert_eq!(h.connector.sends.lock().unwrap().len(), 1, "no second send");
    assert!(h.store.pending_sends().unwrap().is_empty());
    assert_eq!(h.store.inline_for_remote("m-late").unwrap(), Some(9));
}

#[tokio::test]
async fn a_late_message_is_noticed_after_a_failed_retry_and_marked_delivered() {
    let h = harness();
    let request = correlation_id("bot-1", 9);
    // The link drops as the owner sends: no notice for one blip.
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(
            FailureKind::Transient,
            "Grok Bot connection closed",
        )));
    h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
    assert!(h.inline.texts().is_empty());
    // The retry fails too: now the owner is told, once.
    h.connector.find_results.lock().unwrap().push_back(Ok(None));
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "offline")));
    h.store.defer_send(&request, 1, 0).unwrap();
    h.relay.retry_pending().await.unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 1);
    assert_eq!(
        posts[0].1.text,
        "Not delivered yet (offline). The bridge will keep trying."
    );
    let notice_id = posts[0].0;
    // It lands on the next try: the notice says so instead of going stale.
    h.connector.find_results.lock().unwrap().push_back(Ok(None));
    h.store.defer_send(&request, 2, 0).unwrap();
    h.relay.retry_pending().await.unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty());
    assert_eq!(h.inline.texts().len(), 1, "no new message");
    let edits = h.inline.edits.lock().unwrap().clone();
    assert_eq!(
        edits,
        vec![(
            notice_id,
            "Delivered to Dot after a delay.".to_string(),
            usize::MAX
        )]
    );
}

/// Fails the first send and its retry, so the owner gets a
/// "not delivered yet" notice; returns its id.
async fn noticed_send(h: &Harness, request: &str) -> i64 {
    let offline = || Err(ConnectorError::new(FailureKind::Transient, "offline"));
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(offline());
    h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
    h.connector.find_results.lock().unwrap().push_back(Ok(None));
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(offline());
    h.store.defer_send(request, 1, 0).unwrap();
    h.relay.retry_pending().await.unwrap();
    assert_eq!(h.inline.posts().len(), 1);
    h.inline.posts()[0].0
}

#[tokio::test]
async fn a_notice_marker_from_an_older_release_is_not_read_as_a_message_id() {
    let h = harness();
    let request = correlation_id("bot-1", 9);
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(
            FailureKind::NeedsLogin,
            "signed out",
        )));
    h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
    assert_eq!(h.inline.posts().len(), 1);
    // Older releases stored only "1" once the notice was posted.
    let [.., notice_key] = crate::store::send_scratch_keys(9);
    h.store.kv_set(&notice_key, "1").unwrap();
    // It lands after the upgrade: no edit of message 1, no second notice.
    h.connector.find_results.lock().unwrap().push_back(Ok(None));
    h.store.defer_send(&request, 1, 0).unwrap();
    h.relay.retry_pending().await.unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty());
    assert!(h.inline.edits.lock().unwrap().is_empty());
    assert_eq!(h.inline.posts().len(), 1);
}

#[tokio::test]
async fn a_rejection_after_a_notice_replaces_the_notice() {
    let h = harness();
    let request = correlation_id("bot-1", 9);
    let notice_id = noticed_send(&h, &request).await;
    h.connector.find_results.lock().unwrap().push_back(Ok(None));
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Rejected, "too long")));
    h.store.defer_send(&request, 2, 0).unwrap();
    h.relay.retry_pending().await.unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty());
    assert_eq!(h.inline.posts().len(), 1, "no second notice");
    let edits = h.inline.edits.lock().unwrap().clone();
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0].0, notice_id);
    assert!(edits[0].1.contains("didn't accept this message: too long."));
}

#[tokio::test]
async fn deleting_a_message_still_waiting_updates_its_notice() {
    let h = harness();
    let request = correlation_id("bot-1", 9);
    let notice_id = noticed_send(&h, &request).await;
    h.relay
        .handle_inline(InlineEvent::Deleted { message_id: 9 })
        .await
        .unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty());
    let edits = h.inline.edits.lock().unwrap().clone();
    assert_eq!(
        edits,
        vec![(
            notice_id,
            "Not sent: you deleted it before it reached Dot.".to_string(),
            usize::MAX
        )]
    );
}

#[tokio::test]
async fn a_message_that_finally_fails_turns_its_notice_into_the_failure() {
    let h = harness();
    let request = correlation_id("bot-1", 9);
    let offline = || Err(ConnectorError::new(FailureKind::Transient, "offline"));
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(offline());
    h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
    h.connector.find_results.lock().unwrap().push_back(Ok(None));
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(offline());
    h.store.defer_send(&request, 1, 0).unwrap();
    h.relay.retry_pending().await.unwrap();
    let notice_id = h.inline.posts()[0].0;
    // The last allowed try fails too: the bridge gives up.
    h.connector.find_results.lock().unwrap().push_back(Ok(None));
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(offline());
    h.store.defer_send(&request, 7, 0).unwrap();
    h.relay.retry_pending().await.unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty());
    assert_eq!(h.inline.posts().len(), 1, "no second notice");
    let edits = h.inline.edits.lock().unwrap().clone();
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0].0, notice_id);
    assert_eq!(
        edits[0].1,
        "Couldn't deliver this to Dot after several tries (offline). Send it again if it isn't there."
    );
}

#[tokio::test]
async fn sign_in_needed_is_noticed_on_the_first_failure() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(
            FailureKind::NeedsLogin,
            "signed out",
        )));
    h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
    assert_eq!(h.inline.texts().len(), 1);
    assert!(h.inline.texts()[0].contains("sign-in is needed"));
}

#[tokio::test]
async fn retry_resends_with_same_request_id_when_not_found() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "503")));
    h.relay.handle_inline(owner_text(9, "again")).await.unwrap();
    h.store
        .defer_send(&correlation_id("bot-1", 9), 1, 0)
        .unwrap();
    h.relay.retry_pending().await.unwrap();
    let sends = h.connector.sends.lock().unwrap().clone();
    assert_eq!(sends.len(), 2);
    assert_eq!(sends[0].request_id, sends[1].request_id);
    assert_eq!(*h.connector.finds.lock().unwrap(), 1);
    assert!(h.store.pending_sends().unwrap().is_empty());
}

#[tokio::test]
async fn rejected_send_tells_the_owner() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Rejected, "too long")));
    h.relay.handle_inline(owner_text(9, "x")).await.unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty());
    let posts = h.inline.posts();
    assert_eq!(posts[0].1.reply_to, Some(9));
    assert!(posts[0].1.text.contains("too long"));
}

#[tokio::test]
async fn non_owner_input_is_ignored() {
    let h = harness();
    h.relay
        .handle_inline(InlineEvent::Message {
            message_id: 5,
            sender_id: 999,
            text: "let me in".into(),
            reply_to: None,
            media: None,
            edited: false,
        })
        .await
        .unwrap();
    assert!(h.connector.sends.lock().unwrap().is_empty());
    assert!(h.inline.posts().is_empty());
}

#[tokio::test]
async fn owner_typed_in_remote_app_is_mirrored_until_turned_off() {
    let h = harness();
    let typed = RemoteMessage {
        speaker: Speaker::Owner,
        ..agent("o1", "from my phone", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(typed))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts[0].1.text, "from my phone");
    assert!(
        posts[0].1.as_owner,
        "typed in ChatGPT shows as the owner's own message"
    );
    h.relay
        .handle_inline(owner_text(3, "/mirror off"))
        .await
        .unwrap();
    let typed = RemoteMessage {
        speaker: Speaker::Owner,
        ..agent("o2", "quiet", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(typed))
        .await
        .unwrap();
    assert_eq!(
        h.inline.posts().len(),
        2,
        "mirror post plus the command reply"
    );
    assert!(
        h.connector.sends.lock().unwrap().is_empty(),
        "commands stay local"
    );
}

#[tokio::test]
async fn owner_reactions_forward_and_remove_only_matching() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m1", "hi", "r1")))
        .await
        .unwrap();
    let inline_id = h.inline.posts()[0].0;
    let react = |emoji: &str, removed| InlineEvent::Reaction {
        message_id: inline_id,
        user_id: OWNER,
        emoji: emoji.into(),
        removed,
    };
    h.relay.handle_inline(react("👍", false)).await.unwrap();
    h.relay.handle_inline(react("❤️", false)).await.unwrap();
    h.relay.handle_inline(react("👍", true)).await.unwrap();
    h.relay.handle_inline(react("❤️", true)).await.unwrap();
    assert_eq!(
        h.connector.reactions.lock().unwrap().clone(),
        vec![
            ("m1".to_owned(), Some("👍".to_owned())),
            ("m1".to_owned(), Some("❤️".to_owned())),
            ("m1".to_owned(), None),
        ]
    );
}

fn confirmation(status: ConfirmationStatus) -> Confirmation {
    Confirmation {
        key: "def-1".into(),
        title: Some("Send email?".into()),
        message: "Send the draft to Sam".into(),
        fields: vec![("To".into(), "sam@example.com".into())],
        answerable: true,
        status,
    }
}

#[tokio::test]
async fn confirmation_is_answered_once_by_the_owner_only() {
    let h = harness();
    let mut message = agent("m1", "I need your OK", "r1");
    message.confirmation = Some(confirmation(ConfirmationStatus::Pending));
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 2);
    let (card_id, card) = &posts[1];
    assert_eq!(card.reply_to, Some(posts[0].0));
    assert_eq!(card.buttons[0].len(), 2);
    let approve = card.buttons[0][0].data.clone();

    let click = |actor| InlineEvent::Action {
        interaction_id: 1,
        message_id: *card_id,
        actor_id: actor,
        data: approve.clone(),
    };
    h.relay.handle_inline(click(999)).await.unwrap();
    assert!(h.connector.answers.lock().unwrap().is_empty());
    h.relay.handle_inline(click(OWNER)).await.unwrap();
    h.relay.handle_inline(click(OWNER)).await.unwrap();
    assert_eq!(
        h.connector.answers.lock().unwrap().clone(),
        vec![("m1".to_owned(), "def-1".to_owned(), true)]
    );
    let toasts = h.inline.toasts.lock().unwrap().clone();
    assert_eq!(
        toasts,
        vec![
            "Only the bot owner can answer this.",
            "Sending your answer…",
            "This request was already answered."
        ]
    );
    let edits = h.inline.edits.lock().unwrap().clone();
    assert_eq!(edits.last().unwrap().0, *card_id);
    assert!(edits.last().unwrap().1.ends_with("_✅ Approved._"));
    assert_eq!(edits.last().unwrap().2, 0, "buttons removed");
}

#[tokio::test]
async fn reply_options_send_the_picked_text_once() {
    let h = harness();
    let long = "x".repeat(100);
    let mut message = agent("m1", "Did you add a passkey?", "r1");
    message.options = vec![
        "Yes, that was me".into(),
        "No, that wasn’t me".into(),
        long.clone(),
    ];
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 1);
    let (card_id, card) = &posts[0];
    let labels: Vec<_> = card
        .buttons
        .iter()
        .map(|row| row[0].label.clone())
        .collect();
    assert_eq!(labels[..2], ["Yes, that was me", "No, that wasn’t me"]);
    assert!(labels[2].ends_with('…') && labels[2].encode_utf16().count() <= 64);

    let click = |actor, row: usize| InlineEvent::Action {
        interaction_id: 1,
        message_id: *card_id,
        actor_id: actor,
        data: card.buttons[row][0].data.clone(),
    };
    h.relay.handle_inline(click(999, 0)).await.unwrap();
    assert!(h.connector.sends.lock().unwrap().is_empty());
    h.relay.handle_inline(click(OWNER, 2)).await.unwrap();
    h.relay.handle_inline(click(OWNER, 0)).await.unwrap();

    let sends = h.connector.sends.lock().unwrap().clone();
    assert_eq!(sends.len(), 1);
    assert_eq!(
        sends[0].text, long,
        "the full option is sent, not the label"
    );
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 2);
    assert!(posts[1].1.as_owner && posts[1].1.text == long);
    let edits = h.inline.edits.lock().unwrap().clone();
    assert_eq!(
        edits,
        vec![(*card_id, "Did you add a passkey?".to_owned(), 0)]
    );
    assert_eq!(
        h.inline.toasts.lock().unwrap().clone(),
        vec![
            "Only the bot owner can answer this.",
            "",
            "Already answered."
        ]
    );

    // A later edit keeps the buttons off.
    message.text = "Did you add a Claude passkey?".into();
    message.revision = "r2".into();
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    let edits = h.inline.edits.lock().unwrap().clone();
    assert_eq!(edits.last().unwrap().2, usize::MAX, "plain text edit");
}

#[tokio::test]
async fn reply_options_follow_edits_and_deletes() {
    let h = harness();
    let mut message = agent("m1", "Pick one", "r1");
    message.options = vec!["A".into(), "B".into()];
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    let card_id = h.inline.posts()[0].0;

    message.text = "Pick one, please".into();
    message.revision = "r2".into();
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    message.text = "Pick one now".into();
    message.options = vec!["A".into(), "B".into(), "C".into()];
    message.revision = "r3".into();
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    message.deleted = true;
    message.revision = "r4".into();
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();

    let edits: Vec<_> = h
        .inline
        .edits
        .lock()
        .unwrap()
        .iter()
        .map(|(id, _, buttons)| (*id, *buttons))
        .collect();
    assert_eq!(
        edits,
        vec![(card_id, usize::MAX), (card_id, 3), (card_id, 0)],
        "kept, replaced, then cleared"
    );
    let click = InlineEvent::Action {
        interaction_id: 1,
        message_id: card_id,
        actor_id: OWNER,
        data: br#"{"v":1,"o":0}"#.to_vec(),
    };
    h.relay.handle_inline(click).await.unwrap();
    assert!(h.connector.sends.lock().unwrap().is_empty());
}

#[tokio::test]
async fn confirmation_closed_remotely_updates_card() {
    let h = harness();
    let mut message = agent("m1", "ok?", "r1");
    message.confirmation = Some(confirmation(ConfirmationStatus::Pending));
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    message.revision = "r2".into();
    message.confirmation = Some(confirmation(ConfirmationStatus::Closed("accepted".into())));
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    let edits = h.inline.edits.lock().unwrap().clone();
    assert!(
        edits
            .iter()
            .any(|(_, text, buttons)| text.ends_with("_Approved._") && *buttons == 0)
    );
}

#[tokio::test]
async fn unanswerable_confirmation_points_to_remote_app() {
    let h = harness();
    let mut message = agent("m1", "", "r1");
    message.confirmation = Some(Confirmation {
        answerable: false,
        ..confirmation(ConfirmationStatus::Pending)
    });
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 1);
    assert!(posts[0].1.buttons.is_empty());
    assert!(posts[0].1.text.ends_with("_Answer this in ChatGPT._"));
}

#[tokio::test]
async fn restart_settles_in_flight_confirmation_answers() {
    let h = harness();
    h.store
        .put_confirmation(&ConfirmationCard {
            key: "k".into(),
            remote_id: "m".into(),
            inline_id: 55,
            state: ConfirmationState::Answering,
            body: "b".into(),
        })
        .unwrap();
    h.relay.recover().await.unwrap();
    assert_eq!(
        h.store.confirmation("k").unwrap().unwrap().state,
        ConfirmationState::Done
    );
    assert_eq!(h.inline.edits.lock().unwrap()[0].0, 55);
}

#[tokio::test]
async fn task_card_is_posted_once_and_edited_in_place() {
    let h = harness();
    let mut message = agent("m1", "On it.", "r1");
    message.task_id = Some("t1".into());
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    let anchor = h.inline.posts()[0].0;
    let update = |label: &str| {
        ConnectorEvent::Task(TaskUpdate {
            id: "t1".into(),
            title: Some("Book flights".into()),
            label: label.into(),
            terminal: false,
            entries: Vec::new(),
        })
    };
    h.relay.handle_remote(update("Working…")).await.unwrap();
    h.relay.handle_remote(update("Working…")).await.unwrap();
    h.relay.handle_remote(update("Completed")).await.unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 2);
    assert_eq!(posts[1].1.reply_to, Some(anchor));
    assert_eq!(
        posts[1].1.text, "🗂 **Task**\nStarting…",
        "posted with its message"
    );
    let edits = h.inline.edits.lock().unwrap().clone();
    let card = posts[1].0;
    assert_eq!(
        edits,
        vec![
            (card, "🗂 **Book flights**\nWorking…".to_owned(), usize::MAX),
            (card, "🗂 **Book flights**\nCompleted".to_owned(), usize::MAX),
        ],
        "unchanged updates do not edit again"
    );
}

#[tokio::test]
async fn files_mirror_and_missing_files_get_a_placeholder() {
    let h = harness();
    let mut message = agent("m1", "", "r1");
    message.files = vec![
        RemoteFile {
            key: "a".into(),
            locator: "f1".into(),
            name: Some("chart.png".into()),
        },
        RemoteFile {
            key: "b".into(),
            locator: "gone".into(),
            name: Some("old.pdf".into()),
        },
    ];
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    // A later snapshot must not post the files again.
    message.revision = "r2".into();
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 2);
    assert!(posts[0].1.file.is_some());
    assert!(posts[1].1.text.contains("old.pdf"));
}

#[tokio::test]
async fn owner_media_is_fetched_and_sent() {
    let h = harness();
    h.relay
        .handle_inline(InlineEvent::Message {
            message_id: 4,
            sender_id: OWNER,
            text: "look".into(),
            reply_to: None,
            media: Some(InlineMedia {
                url: Some("https://cdn.example/x.png".into()),
                name: Some("x.png".into()),
                mime: Some("image/png".into()),
                size: Some(3),
            }),
            edited: false,
        })
        .await
        .unwrap();
    let sends = h.connector.sends.lock().unwrap().clone();
    assert_eq!(sends[0].file.as_ref().unwrap().bytes, vec![1, 2, 3]);
}

#[tokio::test]
async fn checkpoint_is_persisted() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Checkpoint("{\"c\":1}".into()))
        .await
        .unwrap();
    assert_eq!(
        h.store.kv_get("connector.checkpoint").unwrap().as_deref(),
        Some("{\"c\":1}")
    );
}

#[tokio::test]
async fn help_and_status_stay_local() {
    let h = harness();
    h.relay
        .handle_inline(owner_text(1, "/status"))
        .await
        .unwrap();
    h.relay.handle_inline(owner_text(2, "/help")).await.unwrap();
    h.relay
        .handle_inline(owner_text(3, "/unknown thing"))
        .await
        .unwrap();
    let texts = h.inline.texts();
    assert!(texts[0].contains("Dot: Test"));
    assert!(texts[1].contains("/mirror"));
    assert_eq!(
        h.connector.sends.lock().unwrap().len(),
        1,
        "unknown slash text goes through"
    );
}

#[tokio::test]
async fn help_says_whether_others_are_answered() {
    for (h, others) in [(dot(), true), (muse(), false), (grok(), false)] {
        h.relay.handle_inline(owner_text(1, "/help")).await.unwrap();
        let help = &h.inline.texts()[0];
        assert_eq!(help.contains("let someone else use your"), others, "{help}");
        assert_eq!(help.contains("only answers you"), !others, "{help}");
    }
}

#[tokio::test]
async fn stop_asks_the_agent_to_stop_when_the_network_can() {
    // Without support, /stop goes to the agent as text and help leaves it out.
    let h = harness();
    h.relay.handle_inline(owner_text(1, "/help")).await.unwrap();
    assert!(!h.inline.texts()[0].contains("/stop"));
    h.relay.handle_inline(owner_text(2, "/stop")).await.unwrap();
    assert_eq!(h.connector.sends.lock().unwrap().len(), 1);
    assert_eq!(*h.connector.interrupts.lock().unwrap(), 0);

    let h = harness();
    *h.connector.interrupt_result.lock().unwrap() = Some(Ok(true));
    h.relay.handle_inline(owner_text(1, "/help")).await.unwrap();
    assert!(h.inline.texts()[0].contains("`/stop` — stop the current answer"));
    h.relay.handle_inline(owner_text(2, "/stop")).await.unwrap();
    *h.connector.interrupt_result.lock().unwrap() = Some(Ok(false));
    h.relay.handle_inline(owner_text(3, "/Stop")).await.unwrap();
    *h.connector.interrupt_result.lock().unwrap() =
        Some(Err(ConnectorError::new(FailureKind::Transient, "offline")));
    h.relay.handle_inline(owner_text(4, "/stop")).await.unwrap();
    let texts = h.inline.texts();
    assert_eq!(texts[1], "Stopped the current answer.");
    assert_eq!(texts[2], "Nothing to stop right now.");
    assert_eq!(texts[3], "Couldn't stop Dot: offline");
    assert!(
        h.connector.sends.lock().unwrap().is_empty(),
        "nothing sent as text"
    );
    assert_eq!(*h.connector.interrupts.lock().unwrap(), 3);
}

#[tokio::test]
async fn replay_of_a_stop_retries_only_the_notice() {
    let h = harness();
    *h.connector.interrupt_result.lock().unwrap() = Some(Ok(true));
    *h.inline.outage_post_count.lock().unwrap() = 1;
    let stop = || owner_text(42, "/Stop@dot");
    assert!(h.relay.handle_inline(stop()).await.is_err());
    assert_eq!(*h.connector.interrupts.lock().unwrap(), 1);
    assert!(h.inline.posts().is_empty());

    // A new answer could be running by the time Inline redelivers the stop.
    *h.connector.interrupt_result.lock().unwrap() = Some(Ok(false));
    h.relay.handle_inline(stop()).await.unwrap();
    h.relay.handle_inline(stop()).await.unwrap();
    assert_eq!(*h.connector.interrupts.lock().unwrap(), 1);
    assert_eq!(h.inline.texts(), vec!["Stopped the current answer."]);
    assert_eq!(h.inline.posts()[0].1.reply_to, Some(42));

    h.relay
        .handle_inline(owner_text(43, "/stop"))
        .await
        .unwrap();
    assert_eq!(*h.connector.interrupts.lock().unwrap(), 2);
    assert_eq!(h.inline.texts()[1], "Nothing to stop right now.");
}

#[tokio::test(start_paused = true)]
async fn restart_during_a_stop_does_not_interrupt_again() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("relay.sqlite");
    let stop = || owner_text(42, "/stop");
    {
        let h = harness_with_store(RelayStore::open(&path).unwrap());
        *h.connector.interrupt_result.lock().unwrap() = Some(Ok(true));
        *h.connector.hang_interrupt.lock().unwrap() = true;
        let reply = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            h.relay.handle_inline(stop()),
        )
        .await;
        assert!(reply.is_err());
        assert_eq!(*h.connector.interrupts.lock().unwrap(), 1);
    }

    let h = harness_with_store(RelayStore::open(&path).unwrap());
    *h.connector.interrupt_result.lock().unwrap() = Some(Ok(true));
    h.relay.recover().await.unwrap();
    h.relay.handle_inline(stop()).await.unwrap();
    assert_eq!(*h.connector.interrupts.lock().unwrap(), 0);
    assert!(h.inline.texts()[0].contains("Couldn't confirm"));
    assert!(h.store.kv_get("command:42").unwrap().is_none());
    assert!(h.store.inbound_handled(42).unwrap());
}

#[tokio::test]
async fn system_messages_show_as_silent_notices() {
    let h = harness();
    let notice = RemoteMessage {
        speaker: Speaker::System,
        ..agent("s1", "Pip joined the conversation", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(notice))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts[0].1.text, "_Pip joined the conversation_");
    assert!(posts[0].1.silent);
}

#[tokio::test]
async fn agent_read_receipts_mark_the_dm_read_forward_only() {
    let h = harness();
    h.relay.handle_inline(owner_text(7, "one")).await.unwrap();
    h.relay.handle_inline(owner_text(8, "two")).await.unwrap();
    for remote in ["remote-sent-2", "remote-sent-1", "unknown"] {
        h.relay
            .handle_remote(ConnectorEvent::ReadUpTo(remote.into()))
            .await
            .unwrap();
    }
    assert_eq!(h.inline.reads.lock().unwrap().clone(), vec![8]);
}

#[tokio::test]
async fn sending_marks_the_remote_read_and_typing_is_throttled() {
    let h = harness();
    h.relay.handle_inline(owner_text(7, "hi")).await.unwrap();
    assert_eq!(
        h.connector.read_marks.lock().unwrap().clone(),
        vec!["remote-sent-1"]
    );
    for _ in 0..3 {
        h.relay
            .handle_inline(InlineEvent::Typing {
                user_id: OWNER,
                active: true,
            })
            .await
            .unwrap();
    }
    h.relay
        .handle_inline(InlineEvent::Typing {
            user_id: 999,
            active: true,
        })
        .await
        .unwrap();
    assert_eq!(*h.connector.typing.lock().unwrap(), 1);
}

#[tokio::test]
async fn profile_changes_update_the_bot_once() {
    let h = harness();
    let profile = |name: &str, avatar: &str| {
        ConnectorEvent::Profile(AgentProfile {
            name: name.into(),
            avatar: Some(avatar.into()),
        })
    };
    h.relay.handle_remote(profile("Pip", "a1")).await.unwrap();
    h.relay.handle_remote(profile("Pip", "a1")).await.unwrap();
    h.relay.handle_remote(profile("Pippa", "a1")).await.unwrap();
    h.relay.handle_remote(profile("Pippa", "a2")).await.unwrap();
    assert_eq!(
        h.inline.profiles.lock().unwrap().clone(),
        vec![
            (Some("Pip".to_owned()), None),
            (None, Some(4)),
            (Some("Pippa".to_owned()), None),
            (None, Some(4)),
        ]
    );
}

#[tokio::test]
async fn inline_edits_and_deletes_of_sent_messages_are_explained() {
    let h = harness();
    h.relay.handle_inline(owner_text(7, "typo")).await.unwrap();
    let edited = InlineEvent::Message {
        message_id: 7,
        sender_id: OWNER,
        text: "fixed".into(),
        reply_to: None,
        media: None,
        edited: true,
    };
    h.relay.handle_inline(edited.clone()).await.unwrap();
    h.relay.handle_inline(edited).await.unwrap();
    h.relay
        .handle_inline(InlineEvent::Deleted { message_id: 7 })
        .await
        .unwrap();
    h.relay
        .handle_inline(InlineEvent::Deleted { message_id: 7 })
        .await
        .unwrap();
    assert_eq!(
        h.connector.sends.lock().unwrap().len(),
        1,
        "edits are never resent"
    );
    let texts = h.inline.texts();
    assert_eq!(texts.len(), 2);
    assert!(texts[0].starts_with("Edits stay in Inline"));
    assert!(texts[1].contains("still in ChatGPT"));
}

#[tokio::test]
async fn bridge_edit_of_a_mirrored_owner_message_is_not_explained() {
    let h = harness();
    // A call in ChatGPT: the card comes first, its summary a few seconds later.
    let call = RemoteMessage {
        speaker: Speaker::Owner,
        ..agent("o1", "📞 **1:23 · Call ended**", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(call.clone()))
        .await
        .unwrap();
    let mirrored = h.inline.posts()[0].0;
    let summarized = RemoteMessage {
        text: "📞 **1:23 · Call ended**\n\nYou said hi.".into(),
        revision: "r2".into(),
        ..call
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(summarized))
        .await
        .unwrap();
    assert_eq!(h.inline.owner_edits.lock().unwrap().len(), 1);
    // Inline echoes the bridge's own edit as an owner edit.
    h.relay
        .handle_inline(InlineEvent::Message {
            message_id: mirrored,
            sender_id: OWNER,
            text: "📞 **1:23 · Call ended**\n\nYou said hi.".into(),
            reply_to: None,
            media: None,
            edited: true,
        })
        .await
        .unwrap();
    assert_eq!(h.inline.posts().len(), 1, "no edit notice for a mirror");
    assert!(h.connector.sends.lock().unwrap().is_empty());
}

#[tokio::test]
async fn message_edited_before_delivery_is_sent_with_final_text() {
    let h = harness();
    h.relay
        .handle_inline(InlineEvent::Message {
            message_id: 9,
            sender_id: OWNER,
            text: "final".into(),
            reply_to: None,
            media: None,
            edited: true,
        })
        .await
        .unwrap();
    assert_eq!(h.connector.sends.lock().unwrap()[0].text, "final");
}

#[tokio::test]
async fn unsupported_inline_content_is_explained_once() {
    let h = harness();
    for _ in 0..2 {
        h.relay
            .handle_inline(InlineEvent::Unsupported {
                message_id: 3,
                sender_id: OWNER,
            })
            .await
            .unwrap();
    }
    assert_eq!(h.inline.posts().len(), 1);
    assert!(h.inline.texts()[0].contains("can't be sent"));
}

#[tokio::test]
async fn deleted_in_remote_app_is_flagged_on_owner_message() {
    let h = harness();
    h.relay.handle_inline(owner_text(7, "oops")).await.unwrap();
    let deleted = RemoteMessage {
        speaker: Speaker::Owner,
        deleted: true,
        client_request_id: Some(correlation_id("bot-1", 7)),
        ..agent("remote-sent-1", "", "gone")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(deleted))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts[0].1.reply_to, Some(7));
    assert_eq!(posts[0].1.text, "_Deleted in ChatGPT._");
}

#[tokio::test]
async fn failed_file_downloads_retry_before_a_placeholder() {
    let h = harness();
    *h.connector.file_failures.lock().unwrap() = 2;
    let mut message = agent("m1", "", "r1");
    message.files = vec![RemoteFile {
        key: "a".into(),
        locator: "f1".into(),
        name: Some("chart.png".into()),
    }];
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    assert!(
        h.inline.posts().is_empty(),
        "no placeholder on a transient failure"
    );
    for _ in 0..2 {
        let (key, raw) = h.store.kv_prefix("file_retry").unwrap().remove(0);
        let mut value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        value["next_at"] = 0.into();
        h.store.kv_set(&key, &value.to_string()).unwrap();
        h.relay.retry_pending().await.unwrap();
    }
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 1);
    assert!(posts[0].1.file.is_some());
    assert!(h.store.kv_prefix("file_retry").unwrap().is_empty());
}

#[tokio::test]
async fn task_transcript_entries_post_once_under_the_card() {
    let h = harness();
    let update = |entries: Vec<TaskEntry>| {
        ConnectorEvent::Task(TaskUpdate {
            id: "t1".into(),
            title: Some("Plan trip".into()),
            label: "Completed".into(),
            terminal: true,
            entries,
        })
    };
    let prompt = TaskEntry {
        id: "turn-1:prompt".into(),
        speaker: Speaker::Owner,
        text: "Find flights".into(),
    };
    let answer = TaskEntry {
        id: "turn-1:answer".into(),
        speaker: Speaker::Agent,
        text: "Here are three options.".into(),
    };
    h.relay
        .handle_remote(update(vec![prompt.clone()]))
        .await
        .unwrap();
    h.relay
        .handle_remote(update(vec![prompt, answer]))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 3);
    let card = posts[0].0;
    assert_eq!(posts[1].1.reply_to, Some(card));
    assert_eq!(posts[1].1.text, "_Task prompt:_\nFind flights");
    assert_eq!(posts[2].1.text, "Here are three options.");
    assert!(!posts[2].1.silent);
}

#[tokio::test(start_paused = true)]
async fn review_remote_worker_survives_temporary_inline_outage() {
    let h = harness();
    *h.inline.fail_next_post.lock().unwrap() = true;
    h.connector
        .run_messages
        .lock()
        .unwrap()
        .push(agent("m1", "reply", "r1"));
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay);
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    tokio::task::yield_now().await;
    assert!(h.inline.posts().is_empty());
    tokio::time::advance(std::time::Duration::from_secs(4)).await;
    tokio::task::yield_now().await;
    assert_eq!(h.inline.texts(), vec!["reply"]);
    assert!(!worker.is_finished());
    stop.send(true).unwrap();
    worker.await.unwrap().unwrap();
}

#[tokio::test]
async fn review_replay_finishes_file_after_failed_inline_upload() {
    let h = harness();
    let mut message = agent("m1", "Here is the report", "r1");
    message.files.push(RemoteFile {
        key: "a".into(),
        locator: "file-1".into(),
        name: Some("report.png".into()),
    });
    *h.inline.fail_next_file_post.lock().unwrap() = true;
    assert!(
        h.relay
            .handle_remote(ConnectorEvent::Message(message.clone()))
            .await
            .is_err()
    );
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    assert_eq!(
        h.inline
            .posts()
            .iter()
            .filter(|(_, post)| post.file.is_some())
            .count(),
        1,
        "replaying the snapshot should finish its missing file"
    );
}

#[tokio::test]
async fn review_failed_edit_is_retried_on_next_snapshot() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m1", "original", "r1")))
        .await
        .unwrap();
    let edited = agent("m1", "corrected", "r2");
    *h.inline.fail_next_edit.lock().unwrap() = true;
    assert!(
        h.relay
            .handle_remote(ConnectorEvent::Message(edited.clone()))
            .await
            .is_err()
    );
    h.relay
        .handle_remote(ConnectorEvent::Message(edited))
        .await
        .unwrap();
    assert_eq!(
        h.inline.edits.lock().unwrap().len(),
        1,
        "failed edit should be retried before marking revision applied"
    );
}

#[tokio::test]
async fn review_owner_file_from_chatgpt_is_mirrored() {
    let h = harness();
    let mut message = agent("o1", "", "r1");
    message.speaker = Speaker::Owner;
    message.files.push(RemoteFile {
        key: "a".into(),
        locator: "file-1".into(),
        name: Some("report.png".into()),
    });
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    assert_eq!(
        h.inline.posts().len(),
        1,
        "ChatGPT owner attachment should be mirrored when /mirror is on"
    );
}

fn owner_file_message(remote_id: &str) -> RemoteMessage {
    let mut message = agent(remote_id, "", "r1");
    message.speaker = Speaker::Owner;
    message.files.push(RemoteFile {
        key: "a".into(),
        locator: "file-1".into(),
        name: Some("report.png".into()),
    });
    message
}

fn owner_media_event(message_id: i64) -> InlineEvent {
    InlineEvent::Message {
        message_id,
        sender_id: OWNER,
        text: String::new(),
        reply_to: None,
        media: Some(InlineMedia {
            url: Some("https://cdn.example/report.png".into()),
            name: Some("report.png".into()),
            mime: Some("image/png".into()),
            size: Some(1),
        }),
        edited: false,
    }
}

#[tokio::test]
async fn an_owner_file_mirrored_from_the_remote_is_not_sent_back() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Message(owner_file_message("o1")))
        .await
        .unwrap();
    let mirrored = h.inline.posts()[0].0;
    // The owner's Inline account reports the mirror as a new message.
    h.relay
        .handle_inline(owner_media_event(mirrored))
        .await
        .unwrap();
    assert!(h.connector.sends.lock().unwrap().is_empty());
}

#[tokio::test]
async fn an_owner_file_retried_later_is_not_sent_back_either() {
    let h = harness();
    *h.connector.file_failures.lock().unwrap() = 1;
    h.relay
        .handle_remote(ConnectorEvent::Message(owner_file_message("o1")))
        .await
        .unwrap();
    assert!(h.inline.posts().is_empty());
    let key = h.store.kv_prefix("file_retry").unwrap()[0].0.clone();
    let mut retry: serde_json::Value =
        serde_json::from_str(&h.store.kv_get(&key).unwrap().unwrap()).unwrap();
    retry["next_at"] = 0.into();
    h.store.kv_set(&key, &retry.to_string()).unwrap();
    h.relay.retry_pending().await.unwrap();
    let mirrored = h.inline.posts()[0].0;
    h.relay
        .handle_inline(owner_media_event(mirrored))
        .await
        .unwrap();
    assert!(h.connector.sends.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_crash_between_mirroring_and_marking_does_not_echo_the_owner() {
    let h = harness();
    // A previous run posted the owner's grok.com message and stopped before
    // recording it: the post landed, the intent is still there.
    let key = "remote:o1:text";
    let landed = h
        .inline
        .post(&InlinePost {
            text: "from my phone".into(),
            reply_to: None,
            key: key.into(),
            file: None,
            buttons: Vec::new(),
            silent: true,
            as_owner: true,
        })
        .await
        .unwrap();
    h.store
        .kv_set(
            &format!("{}{key}", crate::engine::MIRROR_INTENT_PREFIX),
            &serde_json::json!({
                "remote_id": "o1",
                "key": key,
                "text": "from my phone",
                "reply_to": null,
                "silent": true,
                "file": null,
            })
            .to_string(),
        )
        .unwrap();
    h.relay
        .handle_inline(owner_text(landed, "from my phone"))
        .await
        .unwrap();
    assert!(h.connector.sends.lock().unwrap().is_empty());
    assert!(
        h.store
            .kv_prefix(crate::engine::MIRROR_INTENT_PREFIX)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        h.inline.posts().len(),
        1,
        "the repost landed on the same message"
    );
    // A genuinely new owner message still goes out.
    h.relay
        .handle_inline(owner_text(landed + 50, "and this"))
        .await
        .unwrap();
    assert_eq!(h.connector.sends.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn an_owner_post_that_keeps_failing_never_blocks_the_owner() {
    let h = harness();
    h.store
        .kv_set(
            &format!("{}remote:o1:text", crate::engine::MIRROR_INTENT_PREFIX),
            &serde_json::json!({
                "remote_id": "o1",
                "key": "remote:o1:text",
                "text": "stuck",
                "reply_to": null,
                "silent": true,
                "file": null,
            })
            .to_string(),
        )
        .unwrap();
    *h.inline.fail_text.lock().unwrap() = Some("stuck".into());
    for id in 1..=3 {
        h.relay
            .handle_inline(owner_text(id, &format!("message {id}")))
            .await
            .unwrap();
    }
    assert_eq!(h.connector.sends.lock().unwrap().len(), 3);
    assert!(
        h.store
            .kv_prefix(crate::engine::MIRROR_INTENT_PREFIX)
            .unwrap()
            .is_empty(),
        "dropped after a few tries"
    );
}

#[tokio::test(start_paused = true)]
async fn poison_message_does_not_block_following_events() {
    let h = harness();
    *h.inline.fail_text.lock().unwrap() = Some("bad".into());
    h.connector
        .run_messages
        .lock()
        .unwrap()
        .extend([agent("bad", "bad", "r1"), agent("good", "good", "r1")]);
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay);
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    // Past both the attempt limit and five minutes of failing.
    for _ in 0..24 {
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(std::time::Duration::from_secs(30)).await;
    }
    assert_eq!(h.inline.texts(), vec!["good"]);
    assert_eq!(h.store.kv_prefix("apply_skipped:").unwrap().len(), 1);
    stop.send(true).unwrap();
    worker.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_waiting_send_is_not_retried_until_the_connector_is_ready() {
    let h = harness();
    let request = correlation_id("bot-1", 9);
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "offline")));
    h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
    assert_eq!(h.connector.sends.lock().unwrap().len(), 1);
    h.store.defer_send(&request, 1, 0).unwrap();
    {
        // Two runs that come up but never get ready, then a good one.
        let mut errors = h.connector.run_errors.lock().unwrap();
        let mut after = h.connector.run_error_after.lock().unwrap();
        for _ in 0..2 {
            errors.push_back(ConnectorError::new(FailureKind::Transient, "reconnecting"));
            after.push_back(std::time::Duration::from_secs(5));
        }
    }
    for _ in 0..4 {
        h.connector.find_results.lock().unwrap().push_back(Ok(None));
    }
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay);
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    let step = |seconds| async move {
        for _ in 0..seconds {
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            tokio::time::advance(std::time::Duration::from_secs(1)).await;
        }
    };
    // Runs at 0s (down at 5s) and 8s (down at 13s): no attempt spent.
    step(12).await;
    assert_eq!(*h.connector.runs.lock().unwrap(), 2);
    assert_eq!(
        h.connector.sends.lock().unwrap().len(),
        1,
        "not retried while not ready"
    );
    // The third run gets ready and delivers it.
    step(30).await;
    assert_eq!(h.connector.sends.lock().unwrap().len(), 2);
    assert!(h.store.pending_sends().unwrap().is_empty());
    stop.send(true).unwrap();
    worker.await.unwrap().unwrap();
}

/// A paused Dot reports itself degraded from its start and never says Ready
/// while it runs; its waiting sends are still retried. One that needs sign-in
/// is not.
#[tokio::test(start_paused = true)]
async fn a_waiting_send_is_retried_by_a_degraded_connector_but_not_one_needing_sign_in() {
    for (health, retried) in [
        (ConnectorHealth::Degraded("your Dot is paused".into()), true),
        (ConnectorHealth::NeedsLogin("signed out".into()), false),
    ] {
        let h = harness();
        let request = correlation_id("bot-1", 9);
        h.connector
            .send_results
            .lock()
            .unwrap()
            .push_back(Err(ConnectorError::new(FailureKind::Transient, "offline")));
        h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
        h.store.defer_send(&request, 1, 0).unwrap();
        *h.connector.start_health.lock().unwrap() = Some(health.clone());
        for _ in 0..4 {
            h.connector.find_results.lock().unwrap().push_back(Ok(None));
        }
        let (stop, stopped) = tokio::sync::watch::channel(false);
        let relay = Arc::new(h.relay);
        let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
        for _ in 0..30 {
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            tokio::time::advance(std::time::Duration::from_secs(1)).await;
        }
        let sends = h.connector.sends.lock().unwrap().len();
        assert_eq!(sends, if retried { 2 } else { 1 }, "{health:?}");
        stop.send(true).unwrap();
        worker.await.unwrap().unwrap();
    }
}

#[tokio::test(start_paused = true)]
async fn a_long_healthy_run_restarts_quickly_after_earlier_quick_failures() {
    let h = harness();
    let dropped = || ConnectorError::new(FailureKind::Transient, "connection closed");
    {
        // Four quick failures grow the wait to 48s; then a run stays up
        // for minutes before the socket drops.
        let mut errors = h.connector.run_errors.lock().unwrap();
        let mut after = h.connector.run_error_after.lock().unwrap();
        for _ in 0..4 {
            errors.push_back(dropped());
            after.push_back(std::time::Duration::ZERO);
        }
        errors.push_back(dropped());
        after.push_back(std::time::Duration::from_secs(200));
    }
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay);
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    // Runs start at 0, 3, 9, 21 and 45s; the long one drops at 245s.
    for _ in 0..252 {
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(std::time::Duration::from_secs(1)).await;
    }
    assert_eq!(
        *h.connector.runs.lock().unwrap(),
        6,
        "restarted 3s after the drop"
    );
    stop.send(true).unwrap();
    worker.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn the_owner_is_told_once_when_the_connector_needs_sign_in() {
    let h = harness();
    {
        let mut errors = h.connector.run_errors.lock().unwrap();
        for _ in 0..3 {
            errors.push_back(ConnectorError::new(
                FailureKind::NeedsLogin,
                "ChatGPT signed you out.",
            ));
        }
    }
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay.with_sign_out_notice("Run `codex login`."));
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    for _ in 0..60 {
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(std::time::Duration::from_secs(60)).await;
    }
    assert_eq!(
        h.inline.texts(),
        vec![
            "Dot can't reach ChatGPT until you sign in again (ChatGPT signed you out). \
             Messages you send wait here and are delivered once you do. Run `codex login`."
        ]
    );
    // Back to ready: the next sign-out is told again.
    assert!(h.store.kv_get("notice.signed_out").unwrap().is_none());
    stop.send(true).unwrap();
    worker.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_sign_out_fixed_by_the_next_try_is_not_told() {
    let h = harness();
    h.connector
        .run_errors
        .lock()
        .unwrap()
        .push_back(ConnectorError::new(
            FailureKind::NeedsLogin,
            "the Muse session is signed out",
        ));
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay.with_sign_out_notice("Run `inline setup muse`."));
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    for _ in 0..5 {
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(std::time::Duration::from_secs(60)).await;
    }
    assert_eq!(*h.connector.runs.lock().unwrap(), 2);
    assert!(h.inline.texts().is_empty());
    stop.send(true).unwrap();
    worker.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_short_inline_outage_delays_messages_without_losing_them() {
    let h = harness();
    // More failures than the attempt limit, but well under five minutes.
    *h.inline.fail_post_count.lock().unwrap() = 6;
    h.connector
        .run_messages
        .lock()
        .unwrap()
        .extend([agent("m1", "first", "r1"), agent("m2", "second", "r1")]);
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay);
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    // Retries back off 3s, 6s, 12s…: the seventh try is about 2½ minutes in.
    for _ in 0..80 {
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(std::time::Duration::from_secs(3)).await;
    }
    assert_eq!(h.inline.texts(), vec!["first", "second"]);
    assert!(h.store.kv_prefix("apply_skipped:").unwrap().is_empty());
    stop.send(true).unwrap();
    worker.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_inline_outage_under_an_hour_never_skips_a_reply() {
    let h = harness();
    // Well past the five attempts and five minutes that skip a message
    // Inline rejects.
    *h.inline.outage_post_count.lock().unwrap() = 12;
    h.connector
        .run_messages
        .lock()
        .unwrap()
        .extend([agent("reply", "reply", "r1")]);
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay);
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    for _ in 0..30 {
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(std::time::Duration::from_secs(60)).await;
    }
    assert_eq!(h.inline.texts(), vec!["reply"]);
    assert!(h.store.kv_prefix("apply_skipped:").unwrap().is_empty());
    stop.send(true).unwrap();
    worker.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn an_event_that_always_times_out_is_skipped_after_an_hour() {
    let h = harness();
    *h.inline.timeout_text.lock().unwrap() = Some("stuck".into());
    h.connector
        .run_messages
        .lock()
        .unwrap()
        .extend([agent("m1", "stuck", "r1"), agent("m2", "next", "r1")]);
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay);
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    let step = |minutes| async move {
        for _ in 0..minutes {
            for _ in 0..4 {
                tokio::task::yield_now().await;
            }
            tokio::time::advance(std::time::Duration::from_secs(60)).await;
        }
    };
    // Within the hour it waits like an outage; nothing behind it moves yet.
    step(50).await;
    assert!(h.inline.texts().is_empty());
    assert!(h.store.kv_prefix("apply_skipped:").unwrap().is_empty());
    // Past the hour its failures count, and the usual five attempts skip it.
    step(30).await;
    assert_eq!(h.inline.texts(), vec!["next"]);
    assert_eq!(h.store.kv_prefix("apply_skipped:").unwrap().len(), 1);
    stop.send(true).unwrap();
    worker.await.unwrap().unwrap();
}

#[tokio::test]
async fn text_added_after_file_only_message_is_posted_once() {
    let h = harness();
    let mut message = agent("m1", "", "r1");
    message.files.push(RemoteFile {
        key: "a".into(),
        locator: "file-1".into(),
        name: Some("report.png".into()),
    });
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    message.text = "Here is the caption".into();
    message.revision = "r2".into();
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    assert_eq!(h.inline.posts().len(), 2);
    assert_eq!(h.inline.texts()[1], "Here is the caption");
}

#[tokio::test]
async fn failed_confirmation_post_is_completed_by_replay() {
    let h = harness();
    let mut message = agent("m1", "Approve this", "r1");
    message.confirmation = Some(confirmation(ConfirmationStatus::Pending));
    *h.inline.fail_next_button_post.lock().unwrap() = true;
    assert!(
        h.relay
            .handle_remote(ConnectorEvent::Message(message.clone()))
            .await
            .is_err()
    );
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    assert_eq!(h.inline.posts().len(), 2);
    assert_eq!(h.inline.posts()[1].1.buttons[0].len(), 2);
}

#[tokio::test]
async fn failed_reaction_replacement_is_completed_by_replay() {
    let h = harness();
    let mut message = agent("m1", "hi", "r1");
    message.agent_reaction = Some("👍".into());
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    *h.inline.fail_next_reaction.lock().unwrap() = true;
    message.agent_reaction = Some("❤️".into());
    assert!(
        h.relay
            .handle_remote(ConnectorEvent::Message(message.clone()))
            .await
            .is_err()
    );
    assert_eq!(
        h.store
            .link("m1", part::TEXT)
            .unwrap()
            .unwrap()
            .agent_reaction
            .as_deref(),
        Some("👍")
    );
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    assert_eq!(
        h.inline
            .reactions
            .lock()
            .unwrap()
            .iter()
            .map(|(_, e, r)| (e.as_str(), *r))
            .collect::<Vec<_>>(),
        vec![("👍", false), ("👍", true), ("❤️", false)]
    );
}

#[tokio::test]
async fn failed_confirmation_close_is_retried_without_answering_twice() {
    let h = harness();
    let mut message = agent("m1", "", "r1");
    message.confirmation = Some(confirmation(ConfirmationStatus::Pending));
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    let (id, card) = &h.inline.posts()[0];
    let click = InlineEvent::Action {
        interaction_id: 1,
        message_id: *id,
        actor_id: OWNER,
        data: card.buttons[0][0].data.clone(),
    };
    *h.inline.fail_next_edit.lock().unwrap() = true;
    assert!(h.relay.handle_inline(click.clone()).await.is_err());
    h.relay.handle_inline(click).await.unwrap();
    assert_eq!(h.connector.answers.lock().unwrap().len(), 1);
    assert_eq!(
        h.store.confirmation("def-1").unwrap().unwrap().state,
        ConfirmationState::Done
    );
    assert!(
        h.inline
            .edits
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .1
            .contains("Approved")
    );
}

#[tokio::test]
async fn remote_confirmation_close_and_task_edit_retry_after_failure() {
    let h = harness();
    let mut message = agent("m1", "", "r1");
    message.confirmation = Some(confirmation(ConfirmationStatus::Pending));
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    message.confirmation = Some(confirmation(ConfirmationStatus::Closed("accepted".into())));
    message.revision = "r2".into();
    *h.inline.fail_next_edit.lock().unwrap() = true;
    assert!(
        h.relay
            .handle_remote(ConnectorEvent::Message(message.clone()))
            .await
            .is_err()
    );
    assert_eq!(
        h.store.confirmation("def-1").unwrap().unwrap().state,
        ConfirmationState::Open
    );
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    let task = |label: &str| {
        ConnectorEvent::Task(TaskUpdate {
            id: "t1".into(),
            title: None,
            label: label.into(),
            terminal: false,
            entries: Vec::new(),
        })
    };
    h.relay.handle_remote(task("Working")).await.unwrap();
    *h.inline.fail_next_edit.lock().unwrap() = true;
    assert!(h.relay.handle_remote(task("Completed")).await.is_err());
    h.relay.handle_remote(task("Completed")).await.unwrap();
    assert!(
        h.inline
            .edits
            .lock()
            .unwrap()
            .last()
            .unwrap()
            .1
            .contains("Completed")
    );
}

#[tokio::test]
async fn task_replies_resolve_to_real_message_after_restart_and_reactions_are_ignored() {
    let h = harness();
    let mut message = agent("m1", "On it", "r1");
    message.task_id = Some("t1".into());
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    // Construct a fresh relay using the persisted store, before the card is posted.
    let relay = Relay::new(
        h.connector.clone(),
        h.inline.clone(),
        h.store.clone(),
        RelayConfig {
            owner_user_id: OWNER,
            agent_name: "Dot".into(),
            network_name: "ChatGPT".into(),
            request_salt: "bot-1".into(),
            mirror_owner_default: true,
        },
    );
    relay
        .handle_remote(ConnectorEvent::Task(TaskUpdate {
            id: "t1".into(),
            title: None,
            label: "Completed".into(),
            terminal: true,
            entries: vec![TaskEntry {
                id: "turn:answer".into(),
                speaker: Speaker::Agent,
                text: "Answer".into(),
            }],
        }))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(posts[1].1.reply_to, Some(posts[0].0));
    for (n, (target, _)) in posts[1..].iter().enumerate() {
        relay
            .handle_inline(InlineEvent::Message {
                message_id: 50 + n as i64,
                sender_id: OWNER,
                text: "follow-up".into(),
                reply_to: Some(*target),
                media: None,
                edited: false,
            })
            .await
            .unwrap();
        relay
            .handle_inline(InlineEvent::Reaction {
                message_id: *target,
                user_id: OWNER,
                emoji: "👍".into(),
                removed: false,
            })
            .await
            .unwrap();
    }
    assert!(
        h.connector
            .sends
            .lock()
            .unwrap()
            .iter()
            .all(|m| m.reply_to.as_deref() == Some("m1"))
    );
    assert_eq!(h.connector.sends.lock().unwrap().len(), 2);
    assert!(h.connector.reactions.lock().unwrap().is_empty());
}

#[tokio::test]
async fn queued_edits_replace_the_text_and_notify_once() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "offline")));
    h.relay
        .handle_inline(owner_text(9, "original"))
        .await
        .unwrap();
    for text in ["edited", "final"] {
        h.relay
            .handle_inline(InlineEvent::Message {
                message_id: 9,
                sender_id: OWNER,
                text: text.into(),
                reply_to: None,
                media: None,
                edited: true,
            })
            .await
            .unwrap();
    }
    assert_eq!(h.store.pending_by_inline(9).unwrap().unwrap().text, "final");
    h.store
        .defer_send(&correlation_id("bot-1", 9), 1, 0)
        .unwrap();
    h.relay.retry_pending().await.unwrap();
    assert_eq!(h.connector.sends.lock().unwrap()[1].text, "final");
    assert_eq!(
        h.inline
            .texts()
            .iter()
            .filter(|t| t.contains("Updated the queued"))
            .count(),
        1
    );
}

#[tokio::test]
async fn recovered_send_reports_delay_once_even_after_first_attempt() {
    let h = harness();
    let request = correlation_id("bot-1", 9);
    h.store
        .reserve_send(&PendingSend {
            request_id: request.clone(),
            inline_id: 9,
            reply_to: None,
            text: "hi".into(),
            media: None,
            attempts: 0,
            next_attempt_at: 0,
        })
        .unwrap();
    for n in 0..2 {
        h.connector
            .find_results
            .lock()
            .unwrap()
            .push_back(Err(ConnectorError::new(FailureKind::Transient, "offline")));
        h.store.defer_send(&request, n, 0).unwrap();
        h.relay.retry_pending().await.unwrap();
    }
    assert_eq!(h.inline.texts().len(), 1);
    assert!(h.inline.texts()[0].starts_with("Not delivered yet"));
}

#[tokio::test]
async fn queued_edit_after_an_uncertain_send_reports_the_version_that_landed() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(
            FailureKind::Uncertain,
            "lost response",
        )));
    h.relay
        .handle_inline(owner_text(9, "original"))
        .await
        .unwrap();
    h.relay
        .handle_inline(InlineEvent::Message {
            message_id: 9,
            sender_id: OWNER,
            text: "edited".into(),
            reply_to: None,
            media: None,
            edited: true,
        })
        .await
        .unwrap();
    h.connector
        .find_results
        .lock()
        .unwrap()
        .push_back(Ok(Some("landed".into())));
    h.store
        .defer_send(&correlation_id("bot-1", 9), 1, 0)
        .unwrap();
    h.relay.retry_pending().await.unwrap();
    assert_eq!(h.connector.sends.lock().unwrap().len(), 1);
    assert!(h.store.pending_sends().unwrap().is_empty());
    assert!(h.inline.texts().last().unwrap().contains("earlier version"));
}

#[tokio::test]
async fn removed_caption_is_reflected_without_removing_its_file() {
    let h = harness();
    let mut message = agent("m1", "caption", "r1");
    message.files.push(RemoteFile {
        key: "a".into(),
        locator: "file-1".into(),
        name: Some("report.png".into()),
    });
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    message.text.clear();
    message.revision = "r2".into();
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
    assert_eq!(h.inline.posts().len(), 2);
    assert_eq!(
        h.inline.edits.lock().unwrap()[0].1,
        "_Text removed in ChatGPT._"
    );
}

#[tokio::test]
async fn owner_message_from_remote_is_not_sent_back() {
    let h = harness();
    let typed = RemoteMessage {
        speaker: Speaker::Owner,
        ..agent("o1", "from my phone", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(typed.clone()))
        .await
        .unwrap();
    let inline_id = h.inline.posts()[0].0;
    // The bot then sees it as a new owner message in the DM.
    h.relay
        .handle_inline(owner_text(inline_id, "from my phone"))
        .await
        .unwrap();
    assert!(h.connector.sends.lock().unwrap().is_empty(), "no echo loop");
    // A remote edit edits the owner's message, not a bot message.
    let edited = RemoteMessage {
        text: "from my phone (edited)".into(),
        revision: "r2".into(),
        ..typed
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(edited))
        .await
        .unwrap();
    assert_eq!(
        h.inline.owner_edits.lock().unwrap().clone(),
        vec![(inline_id, "from my phone (edited)".to_owned())]
    );
    assert!(h.inline.edits.lock().unwrap().is_empty());
}

#[tokio::test]
async fn owner_reaction_in_remote_app_shows_as_owner_and_echo_is_noop() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m1", "hi", "r1")))
        .await
        .unwrap();
    let inline_id = h.inline.posts()[0].0;
    let reacted = RemoteMessage {
        owner_reaction: Some("🔥".into()),
        ..agent("m1", "hi", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(reacted))
        .await
        .unwrap();
    assert_eq!(
        h.inline.owner_reactions.lock().unwrap().clone(),
        vec![(inline_id, "🔥".to_owned(), false)]
    );
    // The bot sees the owner's reaction land in Inline: not sent back.
    h.relay
        .handle_inline(InlineEvent::Reaction {
            message_id: inline_id,
            user_id: OWNER,
            emoji: "🔥".into(),
            removed: false,
        })
        .await
        .unwrap();
    assert!(h.connector.reactions.lock().unwrap().is_empty());
    // Cleared in ChatGPT: cleared in Inline.
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m1", "hi", "r1")))
        .await
        .unwrap();
    assert_eq!(
        h.inline.owner_reactions.lock().unwrap().last().cloned(),
        Some((inline_id, "🔥".to_owned(), true))
    );
}

#[tokio::test]
async fn switching_reaction_in_inline_keeps_one_like_chatgpt() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m1", "hi", "r1")))
        .await
        .unwrap();
    let inline_id = h.inline.posts()[0].0;
    for emoji in ["👍", "❤️"] {
        h.relay
            .handle_inline(InlineEvent::Reaction {
                message_id: inline_id,
                user_id: OWNER,
                emoji: emoji.into(),
                removed: false,
            })
            .await
            .unwrap();
    }
    assert_eq!(
        h.inline.owner_reactions.lock().unwrap().clone(),
        vec![(inline_id, "👍".to_owned(), true)],
        "the replaced reaction is cleared in Inline too"
    );
}

#[tokio::test]
async fn task_only_message_becomes_the_card_in_place() {
    let h = harness();
    let mut started = agent("m1", "", "r1");
    started.task_id = Some("t1".into());
    h.relay
        .handle_remote(ConnectorEvent::Message(started.clone()))
        .await
        .unwrap();
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m2", "I opened it.", "r1")))
        .await
        .unwrap();
    let posts = h.inline.posts();
    assert_eq!(
        posts[0].1.text, "🗂 **Task**\nStarting…",
        "card keeps the message's place"
    );
    assert_eq!(posts[1].1.text, "I opened it.");
    let card = posts[0].0;
    // Replay does not post a second card.
    h.relay
        .handle_remote(ConnectorEvent::Message(started))
        .await
        .unwrap();
    h.relay
        .handle_remote(ConnectorEvent::Task(TaskUpdate {
            id: "t1".into(),
            title: Some("Say hi".into()),
            label: "Completed".into(),
            terminal: true,
            entries: Vec::new(),
        }))
        .await
        .unwrap();
    assert_eq!(h.inline.posts().len(), 2);
    assert_eq!(
        h.inline.edits.lock().unwrap().last().cloned(),
        Some((card, "🗂 **Say hi**\nCompleted".to_owned(), usize::MAX))
    );
    // A reply to the card answers the task's message.
    h.relay
        .handle_inline(InlineEvent::Message {
            message_id: 9,
            sender_id: OWNER,
            text: "thanks".into(),
            reply_to: Some(card),
            media: None,
            edited: false,
        })
        .await
        .unwrap();
    assert_eq!(
        h.connector.sends.lock().unwrap()[0].reply_to.as_deref(),
        Some("m1")
    );
}

#[tokio::test]
async fn unavailable_network_keeps_the_message_queued_past_the_retry_limit() {
    let h = harness();
    let unavailable = || {
        Err(ConnectorError::new(
            FailureKind::Unavailable,
            "not offered in this region",
        ))
    };
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(unavailable());
    h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
    let request = correlation_id("bot-1", 9);
    // Far past MAX_SEND_ATTEMPTS: still queued, one notice, no failure.
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(unavailable());
    h.store.defer_send(&request, 20, 0).unwrap();
    h.relay.retry_pending().await.unwrap();
    assert_eq!(h.store.pending_sends().unwrap().len(), 1);
    let texts = h.inline.texts();
    assert_eq!(texts.len(), 1, "{texts:?}");
    assert!(texts[0].starts_with("Not delivered yet (not offered in this region)"));

    // Back in a supported location: it goes out.
    h.store.defer_send(&request, 21, 0).unwrap();
    h.relay.retry_pending().await.unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty());
    assert_eq!(h.connector.sends.lock().unwrap().len(), 3);
}

fn guest(chat_id: i64, message_id: i64, text: &str) -> InlineEvent {
    InlineEvent::Request {
        chat_id,
        message_id,
        from: Person {
            name: "Alice".into(),
            username: Some("alice".into()),
        },
        from_owner: false,
        chat_title: Some("Pricing".into()),
        text: text.into(),
    }
}

fn owner_subthread(chat_id: i64, message_id: i64, text: &str) -> InlineEvent {
    InlineEvent::Thread {
        chat_id,
        message_id,
        chat_title: Some("Launch".into()),
        text: text.into(),
    }
}

/// Sends an event and applies the echo of what it sent; returns the remote id.
async fn send_and_echo(h: &Harness, event: InlineEvent) -> String {
    h.relay.handle_inline(event).await.unwrap();
    let sent = h.connector.sends.lock().unwrap().last().cloned().unwrap();
    let remote_id = format!("remote-sent-{}", h.connector.sends.lock().unwrap().len());
    let echo = RemoteMessage {
        speaker: Speaker::Owner,
        client_request_id: Some(sent.request_id),
        reply_to: sent.reply_to,
        ..agent(&remote_id, &sent.text, "e1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(echo))
        .await
        .unwrap();
    remote_id
}

#[tokio::test]
async fn an_owner_subthread_is_one_remote_thread_and_answers_go_back_to_it() {
    let h = harness();
    let root = send_and_echo(&h, owner_subthread(90, 1, "plan the launch")).await;
    let second = send_and_echo(&h, owner_subthread(90, 2, "and the date?")).await;
    let sent = h.connector.sends.lock().unwrap().clone();
    assert_eq!(sent.len(), 2);
    assert!(
        sent[0]
            .text
            .starts_with("💬 From me via Inline in “Launch”")
    );
    assert_eq!(sent[0].reply_to, None);
    assert_eq!(sent[1].text, "and the date?");
    assert_eq!(sent[1].reply_to.as_deref(), Some(root.as_str()));
    // Neither request nor echo shows up in the owner DM.
    assert!(h.inline.posts().is_empty());

    let answer = RemoteMessage {
        reply_to: Some(second),
        ..agent("a1", "Next Tuesday.", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(answer))
        .await
        .unwrap();
    // A reply further down the remote thread, to the agent's own answer.
    let more = RemoteMessage {
        reply_to: Some("a1".into()),
        ..agent("a2", "Also the notes.", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(more))
        .await
        .unwrap();
    let posts = h.inline.guest_posts.lock().unwrap().clone();
    let posted: Vec<_> = posts
        .iter()
        .map(|(chat, _, post)| (*chat, post.reply_to, post.text.as_str()))
        .collect();
    assert_eq!(
        posted,
        vec![(90, None, "Next Tuesday."), (90, None, "Also the notes.")]
    );
    assert!(h.inline.posts().is_empty());

    // Another subthread starts its own remote thread.
    send_and_echo(&h, owner_subthread(91, 1, "other topic")).await;
    let sent = h.connector.sends.lock().unwrap().clone();
    assert_eq!(sent[2].reply_to, None);
}

/// Sends a guest message and applies its echo; returns the remote id.
async fn send_guest(h: &Harness, chat_id: i64, message_id: i64, text: &str) -> String {
    let made = guest_with_echoes(h, guest(chat_id, message_id, text)).await;
    made.last().expect("the request was sent").0.clone()
}

/// An agent message that replies to `parent`.
fn reply(id: &str, parent: &str, text: &str) -> RemoteMessage {
    RemoteMessage {
        reply_to: Some(parent.into()),
        ..agent(id, text, "r1")
    }
}

#[tokio::test]
async fn guest_request_is_labelled_and_the_answer_goes_back_to_them() {
    let h = dot();
    let request = send_guest(&h, 77, 5, "signup numbers?").await;
    let sent = h.connector.sends.lock().unwrap().clone();
    assert_eq!(sent.len(), 2, "the thread's header, then the request");
    assert!(
        sent[1]
            .text
            .starts_with("**Alice** @alice asked in **# Pricing**\n> signup numbers?\n"),
        "{}",
        sent[1].text
    );
    assert!(sent[1].text.ends_with(" · from a guest*"));
    // Redelivery doesn't send again; the echo never reaches the owner DM.
    h.relay
        .handle_inline(guest(77, 5, "signup numbers?"))
        .await
        .unwrap();
    assert_eq!(h.connector.sends.lock().unwrap().len(), 2);
    assert!(h.inline.posts().is_empty());

    let answer = reply("a1", &request, "About 420.");
    remote(&h, answer.clone()).await;
    let posts = h.inline.guest_posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 1);
    assert_eq!((posts[0].0, posts[0].2.reply_to), (77, Some(5)));
    assert_eq!(posts[0].2.text, "About 420.");
    assert!(h.inline.posts().is_empty());

    let edited = RemoteMessage {
        text: "About 430.".into(),
        revision: "r2".into(),
        ..answer
    };
    remote(&h, edited).await;
    assert_eq!(
        h.inline.guest_edits.lock().unwrap().clone(),
        vec![(77, posts[0].1, "About 430.".to_owned())]
    );
}

#[tokio::test]
async fn only_what_replies_to_a_request_goes_to_its_chat() {
    let h = dot();
    // The owner asked first and has no answer yet; then Alice asks.
    h.relay
        .handle_inline(owner_text(10, "my turn"))
        .await
        .unwrap();
    let request = send_guest(&h, 77, 5, "hi").await;
    let header = h.connector.sends.lock().unwrap().len() - 1;
    // Everything the agent says that isn't a reply to Alice's request:
    for message in [
        agent("a1", "to nobody", "r1"),
        reply("a2", "remote-sent-1", "to the owner's message"),
        reply("a3", &format!("remote-sent-{header}"), "to the header"),
        reply("a4", "unknown", "to something never seen"),
    ] {
        remote(&h, message).await;
    }
    remote(&h, reply("a5", &request, "for Alice")).await;
    remote(&h, reply("a6", "a5", "to its own answer")).await;
    remote(&h, reply("a7", &request, "more for Alice")).await;
    assert_eq!(
        guest_posts(&h),
        vec![
            (77, Some(5), "for Alice".to_owned()),
            (77, Some(5), "more for Alice".to_owned()),
        ]
    );
    assert_eq!(
        h.inline.texts(),
        [
            "to nobody",
            "to the owner's message",
            "to the header",
            "to something never seen",
            "to its own answer",
        ]
    );
}

#[tokio::test]
async fn a_later_owner_message_waits_behind_an_earlier_one_being_retried() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "blip")));
    h.relay
        .handle_inline(owner_text(10, "first"))
        .await
        .unwrap();
    h.relay
        .handle_inline(owner_text(11, "second"))
        .await
        .unwrap();
    // "second" isn't sent ahead of the retry of "first".
    let texts = |h: &Harness| -> Vec<String> {
        h.connector
            .sends
            .lock()
            .unwrap()
            .iter()
            .map(|m| m.text.clone())
            .collect()
    };
    assert_eq!(texts(&h), vec!["first"]);
    // The retry comes due: "first" goes, then "second".
    for pending in h.store.pending_sends().unwrap() {
        h.store
            .defer_send(&pending.request_id, pending.attempts, 0)
            .unwrap();
    }
    h.relay.retry_pending().await.unwrap();
    assert_eq!(texts(&h), vec!["first", "first", "second"]);
    assert!(h.store.pending_sends().unwrap().is_empty());
}

#[tokio::test]
async fn confirmations_and_tasks_stay_with_the_owner() {
    let h = dot();
    let request = send_guest(&h, 77, 5, "book it").await;
    let task = RemoteMessage {
        task_id: Some("t1".into()),
        ..reply("a1", &request, "Working on it")
    };
    remote(&h, task).await;
    let asks = RemoteMessage {
        confirmation: Some(confirmation(ConfirmationStatus::Pending)),
        ..reply("a2", &request, "May I?")
    };
    remote(&h, asks).await;
    assert!(h.inline.guest_posts.lock().unwrap().is_empty());
    assert!(h.inline.posts().len() >= 3, "{:?}", h.inline.texts());
}

/// The card the owner sees for this confirmation when it replies to `event`.
async fn confirmation_card(h: &Harness, event: InlineEvent) -> String {
    let made = guest_with_echoes(h, event).await;
    let asks = RemoteMessage {
        confirmation: Some(confirmation(ConfirmationStatus::Pending)),
        ..reply("a1", &made.last().unwrap().0, "")
    };
    remote(h, asks).await;
    let posts = h.inline.posts();
    assert_eq!(posts.len(), 1, "{posts:?}");
    assert!(!posts[0].1.buttons.is_empty());
    posts[0].1.text.clone()
}

#[tokio::test]
async fn a_confirmation_says_who_asked_when_it_was_not_the_owner() {
    let asked = |name: &str, title: Option<&str>| InlineEvent::Request {
        chat_id: 77,
        message_id: 5,
        from: Person {
            name: name.into(),
            username: None,
        },
        from_owner: false,
        chat_title: title.map(str::to_owned),
        text: "send it".into(),
    };
    let rest = "Send the draft to Sam\n• To: sam@example.com";
    let h = dot();
    assert_eq!(
        confirmation_card(&h, asked("Ada", Some("Pricing"))).await,
        format!("**Send email?**\n_Asked by Ada in # Pricing_\n{rest}")
    );
    // The line stays once the card is answered.
    h.relay
        .handle_inline(InlineEvent::Action {
            message_id: h.inline.posts()[0].0,
            interaction_id: 1,
            actor_id: OWNER,
            data: h.inline.posts()[0].1.buttons[0][0].data.clone(),
        })
        .await
        .unwrap();
    let edits = h.inline.edits.lock().unwrap().clone();
    assert!(
        edits
            .last()
            .unwrap()
            .1
            .contains("_Asked by Ada in # Pricing_"),
        "{edits:?}"
    );

    // In a DM with the bot there is no title.
    assert_eq!(
        confirmation_card(&dot(), asked("Ada", None)).await,
        format!("**Send email?**\n_Asked by Ada_\n{rest}")
    );
    // A name or a title can't break out of the line.
    assert_eq!(
        confirmation_card(&dot(), asked("A_da_\n\n**Approved**", Some("a*b"))).await,
        format!("**Send email?**\n_Asked by A\\_da\\_ \\*\\*Approved\\*\\* in # a\\*b_\n{rest}")
    );
    // The owner's own request and their own threads need no line.
    for event in [
        owner_mention(88, 9, "Launch", "send it"),
        owner_subthread(90, 1, "send it"),
    ] {
        assert_eq!(
            confirmation_card(&dot(), event).await,
            format!("**Send email?**\n{rest}")
        );
    }
}

#[tokio::test]
async fn failed_guest_send_tells_the_guest() {
    let h = dot();
    h.connector.send_results.lock().unwrap().extend([
        Ok("header".to_owned()),
        Err(ConnectorError::new(FailureKind::Transient, "503")),
    ]);
    h.relay.handle_inline(guest(77, 5, "hi")).await.unwrap();
    let posts = h.inline.guest_posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 1);
    assert!(posts[0].2.text.starts_with("Couldn't send this to Dot"));
}

#[tokio::test]
async fn unknown_owner_commands_go_to_the_inline_side() {
    let h = harness();
    h.relay
        .handle_inline(owner_text(10, "/share @alice"))
        .await
        .unwrap();
    assert_eq!(h.inline.texts(), vec!["shared with @alice"]);
    assert!(h.connector.sends.lock().unwrap().is_empty());
}

/// Applies a remote message.
async fn remote(h: &Harness, message: RemoteMessage) {
    h.relay
        .handle_remote(ConnectorEvent::Message(message))
        .await
        .unwrap();
}

/// Sends the owner's message in a thread of their DM and applies its echo in
/// `turn`.
async fn send_in_turn(h: &Harness, chat_id: i64, message_id: i64, turn: &str) {
    h.relay
        .handle_inline(owner_subthread(chat_id, message_id, "question"))
        .await
        .unwrap();
    let sent = h.connector.sends.lock().unwrap().last().cloned().unwrap();
    remote(
        h,
        RemoteMessage {
            speaker: Speaker::Owner,
            client_request_id: Some(sent.request_id),
            turn: Some(turn.into()),
            ..agent(
                &format!("remote-sent-{}", h.connector.sends.lock().unwrap().len()),
                &sent.text,
                "e1",
            )
        },
    )
    .await;
}

fn answer_in(id: &str, text: &str, turn: &str) -> RemoteMessage {
    RemoteMessage {
        turn: Some(turn.into()),
        ..agent(id, text, "r1")
    }
}

#[tokio::test]
async fn answers_go_to_the_thread_whose_turn_they_answer() {
    let h = grok();
    send_in_turn(&h, 77, 5, "r1").await;
    send_in_turn(&h, 88, 6, "r2").await;
    // Thread 88 was written in last, but the first answer is in 77's turn.
    remote(&h, answer_in("a1", "for 77", "r1")).await;
    remote(&h, answer_in("a2", "for 88", "r2")).await;
    // A later message in 77's turn still goes there.
    remote(&h, answer_in("a3", "more for 77", "r1")).await;
    assert_eq!(
        guest_posts(&h),
        [
            (77, None, "for 77".to_owned()),
            (88, None, "for 88".to_owned()),
            (77, None, "more for 77".to_owned())
        ]
    );
    assert!(h.inline.posts().is_empty());
}

#[tokio::test]
async fn an_answer_to_two_threads_at_once_goes_to_the_dm() {
    let h = grok();
    send_in_turn(&h, 77, 5, "r1").await;
    send_in_turn(&h, 88, 6, "r2").await;
    // The agent was busy and answers both in the later turn.
    remote(&h, answer_in("a1", "alpha", "r2")).await;
    remote(&h, answer_in("a2", "bravo", "r2")).await;
    assert!(guest_posts(&h).is_empty());
    assert_eq!(h.inline.texts(), ["alpha", "bravo"]);
    // 77's turn is answered with 88's, so it goes to the DM too.
    remote(&h, answer_in("a3", "late", "r1")).await;
    assert!(guest_posts(&h).is_empty());
}

#[tokio::test]
async fn a_thread_and_the_dm_answered_together_goes_to_the_dm() {
    let h = grok();
    send_in_turn(&h, 77, 5, "r1").await;
    h.relay.handle_inline(owner_text(10, "mine")).await.unwrap();
    let sent = h.connector.sends.lock().unwrap().last().cloned().unwrap();
    remote(
        &h,
        RemoteMessage {
            speaker: Speaker::Owner,
            client_request_id: Some(sent.request_id),
            turn: Some("r2".into()),
            ..agent("remote-sent-2", "mine", "e1")
        },
    )
    .await;
    remote(&h, answer_in("a1", "both", "r2")).await;
    assert!(guest_posts(&h).is_empty());
    assert_eq!(h.inline.texts(), ["both"]);
}

#[tokio::test]
async fn two_messages_in_a_thread_are_answered_once_together() {
    let h = grok();
    send_in_turn(&h, 77, 5, "r1").await;
    send_in_turn(&h, 77, 6, "r2").await;
    remote(&h, answer_in("a1", "both answered", "r2")).await;
    assert_eq!(guest_posts(&h), [(77, None, "both answered".to_owned())]);
}

#[tokio::test]
async fn with_turns_the_agents_own_messages_go_to_the_dm() {
    let h = grok();
    send_in_turn(&h, 77, 5, "r1").await;
    // No turn (a routine, a reminder), right after the thread's message.
    remote(&h, agent("a1", "daily summary", "r1")).await;
    // A turn nobody here opened.
    remote(&h, answer_in("a2", "scheduled", "r9")).await;
    assert!(guest_posts(&h).is_empty());
    assert_eq!(h.inline.texts(), ["daily summary", "scheduled"]);
    // The thread's own answer still reaches it.
    remote(&h, answer_in("a3", "for 77", "r1")).await;
    assert_eq!(guest_posts(&h), [(77, None, "for 77".to_owned())]);
}

#[tokio::test]
async fn a_remote_reply_in_the_owner_dm_quotes_its_parent() {
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    remote(&h, answer_in("a1", "first", "r0")).await;
    let parent = h.inline.posts()[0].0;
    // The owner replies to it in the remote app; the agent answers under it.
    remote(
        &h,
        RemoteMessage {
            speaker: Speaker::Owner,
            reply_to: Some("a1".into()),
            turn: Some("r1".into()),
            ..agent("u1", "about that", "e1")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some("a1".into()),
            ..answer_in("a2", "sure", "r1")
        },
    )
    .await;
    let posts = h.inline.posts();
    let replies: Vec<_> = posts
        .iter()
        .map(|(_, post)| (post.text.as_str(), post.reply_to))
        .collect();
    assert_eq!(
        replies,
        [
            ("first", None),
            ("about that", Some(parent)),
            ("sure", Some(parent))
        ]
    );
}

#[tokio::test]
async fn an_owner_reply_is_answered_as_a_reply_in_the_dm() {
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    remote(&h, answer_in("a1", "one", "r0")).await;
    let answer = h.inline.posts()[0].0;
    // The owner replies to it in Inline; the agent answers without threading.
    h.relay
        .handle_inline(InlineEvent::Message {
            message_id: 10,
            sender_id: OWNER,
            text: "and two?".into(),
            reply_to: Some(answer),
            media: None,
            edited: false,
        })
        .await
        .unwrap();
    let sent = h.connector.sends.lock().unwrap().last().cloned().unwrap();
    assert_eq!(sent.reply_to.as_deref(), Some("a1"));
    remote(
        &h,
        RemoteMessage {
            speaker: Speaker::Owner,
            client_request_id: Some(sent.request_id),
            reply_to: Some("a1".into()),
            turn: Some("r1".into()),
            ..agent("remote-sent-1", "and two?", "e1")
        },
    )
    .await;
    remote(&h, answer_in("a2", "two", "r1")).await;
    remote(&h, answer_in("a3", "and more", "r1")).await;
    // A plain message gets a plain answer.
    h.relay
        .handle_inline(owner_text(11, "three?"))
        .await
        .unwrap();
    let sent = h.connector.sends.lock().unwrap().last().cloned().unwrap();
    remote(
        &h,
        RemoteMessage {
            speaker: Speaker::Owner,
            client_request_id: Some(sent.request_id),
            turn: Some("r2".into()),
            ..agent("remote-sent-2", "three?", "e1")
        },
    )
    .await;
    remote(&h, answer_in("a4", "three", "r2")).await;
    let replies: Vec<_> = h
        .inline
        .posts()
        .iter()
        .map(|(_, post)| (post.text.clone(), post.reply_to))
        .collect();
    assert_eq!(
        replies,
        [
            ("one".to_owned(), None),
            // Only the turn's first answer quotes the owner's reply.
            ("two".to_owned(), Some(10)),
            ("and more".to_owned(), None),
            ("three".to_owned(), None),
        ]
    );
}

// ------------------------------------------------------------ lanes lab
//
// Shaped by live probes on 2026-12-08:
// - ChatGPT Dot: a message sent as a reply in a thread is answered in that
//   thread, replying to that exact message; it leaves a "don't answer"
//   header alone, and keeps each thread's context apart.
// - Grok Bot: no reply threads; messages sent close together are answered
//   in one turn, in order, and the answers reply to nothing.

/// Handles a guest event, then echoes every send it made (header and/or
/// message) the way the remote side does. Returns the new remote ids.
async fn guest_with_echoes(h: &Harness, event: InlineEvent) -> Vec<(String, OutboundMessage)> {
    let before = h.connector.sends.lock().unwrap().len();
    h.relay.handle_inline(event).await.unwrap();
    let sends = h.connector.sends.lock().unwrap().clone();
    let mut made = Vec::new();
    for (index, sent) in sends.iter().enumerate().skip(before) {
        let remote_id = format!("remote-sent-{}", index + 1);
        let echo = RemoteMessage {
            speaker: Speaker::Owner,
            client_request_id: Some(sent.request_id.clone()),
            reply_to: sent.reply_to.clone(),
            ..agent(&remote_id, &sent.text, "e1")
        };
        h.relay
            .handle_remote(ConnectorEvent::Message(echo))
            .await
            .unwrap();
        made.push((remote_id, sent.clone()));
    }
    made
}

fn owner_mention(chat_id: i64, message_id: i64, title: &str, text: &str) -> InlineEvent {
    InlineEvent::Request {
        chat_id,
        message_id,
        from: Person {
            name: "Mo".into(),
            username: Some("mo".into()),
        },
        from_owner: true,
        chat_title: Some(title.into()),
        text: text.into(),
    }
}

fn guest_posts(h: &Harness) -> Vec<(i64, Option<i64>, String)> {
    h.inline
        .guest_posts
        .lock()
        .unwrap()
        .iter()
        .map(|(chat, _, post)| (*chat, post.reply_to, post.text.clone()))
        .collect()
}

#[tokio::test]
async fn with_lanes_a_main_chat_message_stays_with_the_owner_while_a_guest_waits() {
    let h = dot();
    // Alice's request is waiting in her thread.
    let _ = guest_with_echoes(&h, guest(77, 5, "what's our refund policy?")).await;
    // The agent says something in the owner's main chat (a reminder, a
    // follow-up): no parent, no turn.
    remote(&h, agent("m1", "reminder: dentist at 4", "r")).await;
    assert!(guest_posts(&h).is_empty(), "nothing goes to Alice");
    let texts = h.inline.texts();
    assert_eq!(texts.len(), 1, "{texts:?}");
    assert!(texts[0].contains("dentist"), "{texts:?}");
}

#[tokio::test]
async fn lanes_give_each_chat_one_thread_and_answers_route_exactly() {
    let h = dot();

    // Chat 77 (Alice) and chat 88 (the owner) interleave, as in the probe.
    let a1 = guest_with_echoes(&h, guest(77, 5, "remember 47")).await;
    let b1 = guest_with_echoes(&h, owner_mention(88, 9, "Launch", "remember pineapple")).await;
    let a2 = guest_with_echoes(&h, guest(77, 6, "what did I ask you to remember?")).await;
    let b2 = guest_with_echoes(&h, owner_mention(88, 10, "Launch", "and here?")).await;

    // First message of a chat: a header roots its thread, the message is a
    // reply under it. Later ones reply to the same root. No new header.
    assert_eq!(a1.len(), 2);
    let (root_a, header_a) = &a1[0];
    assert_eq!(header_a.reply_to, None);
    assert!(header_a.text.starts_with("💬 Inline: “Pricing”."));
    assert_eq!(a1[1].1.reply_to.as_deref(), Some(root_a.as_str()));
    let card = &a1[1].1.text;
    assert!(
        card.starts_with(
            "**Alice** @alice asked in **# Pricing**\n> remember 47\n\n*Inline · request "
        ),
        "{card}"
    );
    let context = a1[1].1.context.as_deref().unwrap_or_default();
    assert!(context.contains("not your owner"), "{context}");
    assert_eq!(b1.len(), 2);
    let (root_b, _) = &b1[0];
    assert!(
        b1[1]
            .1
            .text
            .starts_with("**Mo** @mo asked in **# Launch**\n> remember pineapple\n")
    );
    assert!(
        b1[1]
            .1
            .context
            .as_deref()
            .unwrap_or_default()
            .contains("your owner,")
    );
    assert_eq!(a2.len(), 1);
    assert_eq!(a2[0].1.reply_to.as_deref(), Some(root_a.as_str()));
    assert_eq!(b2[0].1.reply_to.as_deref(), Some(root_b.as_str()));
    // Headers and messages are never mirrored to the owner DM.
    assert!(h.inline.posts().is_empty());

    // The Dot answers each message in its thread, out of order.
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(b2[0].0.clone()),
            ..agent("d1", "none here", "r")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a1[1].0.clone()),
            ..agent("d2", "ok 47", "r")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a2[0].0.clone()),
            ..agent("d3", "47", "r")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(b1[1].0.clone()),
            ..agent("d4", "ok pineapple", "r")
        },
    )
    .await;
    assert_eq!(
        guest_posts(&h),
        vec![
            (88, Some(10), "none here".to_owned()),
            (77, Some(5), "ok 47".to_owned()),
            (77, Some(6), "47".to_owned()),
            (88, Some(9), "ok pineapple".to_owned()),
        ]
    );
    assert!(h.inline.posts().is_empty());

    // An unthreaded agent message is the owner's.
    remote(&h, agent("d6", "Reminder: standup", "r")).await;
    assert_eq!(h.inline.texts(), vec!["Reminder: standup"]);
    assert_eq!(guest_posts(&h).len(), 4);
}

#[tokio::test]
async fn a_lane_header_that_fails_tells_the_guest_and_opens_next_time() {
    let h = dot();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "503")));
    h.relay.handle_inline(guest(77, 5, "hi")).await.unwrap();
    let posts = guest_posts(&h);
    assert_eq!(posts.len(), 1);
    assert!(posts[0].2.starts_with("Couldn't send this to Dot"));
    assert_eq!(h.connector.sends.lock().unwrap().len(), 1);

    let next = guest_with_echoes(&h, guest(77, 6, "hi again")).await;
    assert_eq!(next.len(), 2, "header again, then the message");
    assert_eq!(next[0].1.reply_to, None);
    assert_eq!(next[1].1.reply_to.as_deref(), Some(next[0].0.as_str()));
}

#[tokio::test]
async fn parallel_requests_are_each_answered_in_place() {
    let h = dot();
    // Three mentions land before any answer: two in chat 77, one in 88.
    let a1 = send_guest(&h, 77, 5, "fix the chart").await;
    let a2 = send_guest(&h, 77, 6, "and the date").await;
    let b1 = guest_with_echoes(&h, owner_mention(88, 9, "Launch", "status?")).await;
    // Answers arrive out of order, each replying to its own request.
    remote(&h, reply("d1", &a2, "date fixed")).await;
    remote(&h, reply("d2", &b1[1].0, "on track")).await;
    remote(&h, reply("d3", &a1, "chart fixed")).await;
    assert_eq!(
        guest_posts(&h),
        vec![
            (77, Some(6), "date fixed".to_owned()),
            (88, Some(9), "on track".to_owned()),
            (77, Some(5), "chart fixed".to_owned()),
        ]
    );
    assert!(h.inline.posts().is_empty());
}

/// What the owner and the agent say to each other never reaches another chat,
/// whenever they say it, and every answer still lands in its own.
#[tokio::test]
async fn the_owner_can_write_at_any_moment_without_it_reaching_another_chat() {
    enum Step {
        Ask(i64, i64),
        Answer(i64, i64, &'static str),
    }
    use Step::*;
    let steps = [
        Ask(701, 1),
        Answer(701, 1, "Checking."),
        Ask(702, 2),
        Ask(703, 3),
        Answer(702, 2, "in Design"),
        Answer(703, 3, "in Support"),
        Ask(701, 4),
        Ask(701, 5),
        Ask(702, 6),
        Answer(701, 4, "kiwi"),
        Answer(701, 5, "mango"),
        Answer(702, 6, "plum"),
        Answer(701, 1, "the first one, at last"),
    ];
    for at in 0..=steps.len() {
        let h = dot();
        let mut requests = std::collections::HashMap::new();
        let mut last = None;
        let mut expected = Vec::new();
        for (index, step) in steps.iter().enumerate() {
            if index == at {
                owner_and_agent_talk(&h, last.as_ref()).await;
            }
            match step {
                Ask(chat, message) => {
                    let made = guest_with_echoes(&h, guest(*chat, *message, "asked")).await;
                    let (id, sent) = made.last().unwrap().clone();
                    last = sent.reply_to.map(|root| (id.clone(), root));
                    requests.insert(*message, id);
                }
                Answer(chat, message, text) => {
                    remote(&h, reply(&format!("d{index}"), &requests[message], text)).await;
                    expected.push((*chat, Some(*message), (*text).to_owned()));
                }
            }
        }
        if at == steps.len() {
            owner_and_agent_talk(&h, last.as_ref()).await;
        }
        assert_eq!(
            guest_posts(&h),
            expected,
            "the owner wrote before step {at}"
        );
        let private = h.inline.texts();
        assert!(private.len() >= 5, "{private:?}");
        assert!(private.iter().all(|text| text.starts_with("PRIVATE")));
    }
}

/// The owner writes in the agent's app, in the thread of the last request
/// (its id and its thread's root), and the agent answers there in every way
/// it can.
async fn owner_and_agent_talk(h: &Harness, last: Option<&(String, String)>) {
    let root = last.map(|(_, root)| root.clone());
    let said = |id: &str, parent: Option<String>| RemoteMessage {
        reply_to: parent,
        ..agent(id, &format!("PRIVATE {id}"), "r1")
    };
    remote(
        h,
        RemoteMessage {
            speaker: Speaker::Owner,
            ..said("mine", root.clone())
        },
    )
    .await;
    remote(h, said("p1", Some("mine".into()))).await;
    remote(h, said("p2", Some("p1".into()))).await;
    remote(h, said("p3", root)).await;
    remote(h, said("p4", None)).await;
}

/// Makes every waiting request `seconds` older.
fn age_requests(h: &Harness, seconds: i64) {
    for (key, value) in h.store.kv_prefix("guest.waiting:").unwrap() {
        let mut request: serde_json::Value = serde_json::from_str(&value).unwrap();
        request["at"] = (request["at"].as_i64().unwrap() - seconds).into();
        h.store.kv_set(&key, &request.to_string()).unwrap();
    }
}

#[tokio::test]
async fn whoever_waits_ten_minutes_is_told_once_and_a_late_answer_still_comes() {
    let h = dot();
    let request = send_guest(&h, 77, 5, "numbers?").await;
    guest_with_echoes(&h, owner_mention(88, 9, "Launch", "status?")).await;
    let answered = send_guest(&h, 77, 6, "and this?").await;
    remote(&h, reply("a1", &answered, "Yes.")).await;
    age_requests(&h, 9 * 60);
    h.relay.tell_unanswered().await.unwrap();
    assert_eq!(guest_posts(&h).len(), 1, "too early");

    age_requests(&h, 60);
    // While the agent types, an answer may be on its way.
    h.relay
        .handle_remote(ConnectorEvent::Typing(true))
        .await
        .unwrap();
    h.relay.tell_unanswered().await.unwrap();
    assert_eq!(guest_posts(&h).len(), 1, "it is typing");
    h.relay
        .handle_remote(ConnectorEvent::Typing(false))
        .await
        .unwrap();
    h.relay.tell_unanswered().await.unwrap();
    h.relay.tell_unanswered().await.unwrap();
    let mut told = guest_posts(&h).split_off(1);
    told.sort();
    assert_eq!(
        told,
        vec![
            (
                77,
                Some(5),
                "I didn't get to an answer here. Ask me again, or ask Mo.".to_owned()
            ),
            (
                88,
                Some(9),
                "I didn't get to an answer here. Ask me again.".to_owned()
            ),
        ]
    );

    remote(&h, reply("a2", &request, "About 420.")).await;
    assert_eq!(
        guest_posts(&h).last(),
        Some(&(77, Some(5), "About 420.".to_owned()))
    );
}

#[tokio::test]
async fn telling_somebody_who_waited_is_retried_through_an_outage() {
    let h = dot();
    send_guest(&h, 77, 5, "numbers?").await;
    age_requests(&h, 10 * 60);
    *h.inline.outage_post_count.lock().unwrap() = 1;
    assert!(h.relay.tell_unanswered().await.is_err());
    h.relay.tell_unanswered().await.unwrap();
    assert_eq!(guest_posts(&h).len(), 1);

    // One Inline won't take (the chat is gone) isn't tried forever.
    send_guest(&h, 77, 6, "and this?").await;
    age_requests(&h, 10 * 60);
    *h.inline.fail_post_count.lock().unwrap() = 1;
    h.relay.tell_unanswered().await.unwrap();
    h.relay.tell_unanswered().await.unwrap();
    assert_eq!(guest_posts(&h).len(), 1);
}

#[tokio::test]
async fn an_asker_sees_the_agent_type_until_they_are_answered() {
    let h = dot();
    let request = send_guest(&h, 77, 5, "numbers?").await;
    let typing = |active| ConnectorEvent::Typing(active);
    h.relay.handle_remote(typing(true)).await.unwrap();
    assert_eq!(*h.inline.typing_in.lock().unwrap(), vec![(77, true)]);
    h.relay.handle_remote(typing(false)).await.unwrap();
    remote(&h, reply("a1", &request, "About 420.")).await;
    // It types to the owner only from here on.
    h.relay.handle_remote(typing(true)).await.unwrap();
    assert_eq!(
        *h.inline.typing_in.lock().unwrap(),
        vec![(77, true), (77, false)]
    );
    assert_eq!(h.inline.typing.lock().unwrap().first(), Some(&true));
    assert_eq!(h.inline.typing.lock().unwrap().last(), Some(&true));
}

/// Grok Bot and Muse don't say which message an answer is for.
#[tokio::test]
async fn without_exact_replies_other_chats_are_told_it_only_answers_its_owner() {
    for h in [grok(), muse(), harness()] {
        h.relay
            .handle_inline(guest(77, 5, "numbers?"))
            .await
            .unwrap();
        h.relay
            .handle_inline(guest(77, 5, "numbers?"))
            .await
            .unwrap();
        h.relay
            .handle_inline(owner_mention(88, 9, "Launch", "and mine?"))
            .await
            .unwrap();
        assert_eq!(
            guest_posts(&h),
            vec![
                (
                    77,
                    Some(5),
                    "I only answer Mo in a direct message for now.".to_owned()
                ),
                (
                    88,
                    Some(9),
                    "I only answer you in a direct message for now.".to_owned()
                ),
            ]
        );
        assert!(h.connector.sends.lock().unwrap().is_empty());
        // What it says next is the owner's, and nobody is told they waited.
        remote(&h, agent("a1", "for the owner", "r1")).await;
        age_requests(&h, 60 * 60);
        h.relay.tell_unanswered().await.unwrap();
        assert_eq!(guest_posts(&h).len(), 2);
        assert_eq!(h.inline.texts(), ["for the owner"]);
    }
}

/// What an older version noted about requests from other chats doesn't bring
/// its way of choosing a chat back.
#[tokio::test]
async fn notes_of_an_older_version_never_send_an_answer_to_another_chat() {
    let asked = r#"{"chat_id":77,"message_id":5,"at":4000000000,"threaded":false}"#;
    let turns =
        format!(r#"{{"open":[{{"turn":"r1","guest":{asked},"at":4000000000}}],"answered":[]}}"#);
    let posted = r#"{"chat_id":77,"inline_id":9,"rendered":"x"}"#;
    // One answer to two requests from a chat was noted like a thread's.
    let to_two = r#"{"chat_id":77,"message_id":0,"at":4000000000,"threaded":true}"#;
    for h in [dot(), grok(), muse()] {
        for (key, value) in [
            ("guest.root:side:1", "77"),
            ("guest.thread:77", "side:1"),
            ("guest.remote:side:1", asked),
            ("guest.remote:answer", asked),
            ("guest.remote:answer-to-two", to_two),
            ("guest.reply:answer", posted),
            ("guest.pending:request", asked),
            ("guest.turns", turns.as_str()),
        ] {
            h.store.kv_set(key, value).unwrap();
        }
        remote(&h, reply("a1", "side:1", "in the side chat")).await;
        remote(&h, reply("a2", "answer", "to its own answer")).await;
        remote(&h, reply("a5", "answer-to-two", "to its answer to two")).await;
        remote(&h, answer_in("a3", "in the turn", "r1")).await;
        remote(&h, agent("a4", "to nothing", "r1")).await;
        h.relay
            .handle_remote(ConnectorEvent::LaneTyping {
                lane: "side:1".into(),
                active: true,
            })
            .await
            .unwrap();
        h.relay.tell_unanswered().await.unwrap();
        assert!(guest_posts(&h).is_empty(), "{:?}", guest_posts(&h));
        assert!(h.inline.typing_in.lock().unwrap().is_empty());
        assert_eq!(h.inline.texts().len(), 5);
    }
}

#[tokio::test]
async fn an_older_versions_notes_keep_the_owners_threads_whole() {
    let thread = r#"{"chat_id":90,"message_id":1,"at":1,"threaded":true}"#;
    let to_two = r#"{"chat_id":90,"message_id":0,"at":1,"threaded":true}"#;
    // Somebody else wrote in this thread before the owner did.
    let by_ada = r#"{"chat_id":91,"message_id":1,"at":1,"threaded":false}"#;
    for h in [dot(), muse()] {
        for (key, value) in [
            ("guest.root:side:90", "90"),
            ("guest.thread:90", "side:90"),
            ("guest.remote:side:90", thread),
            ("guest.remote:answer-to-two", to_two),
            ("guest.root:side:91", "91"),
            ("guest.thread:91", "side:91"),
            ("guest.remote:side:91", by_ada),
        ] {
            h.store.kv_set(key, value).unwrap();
        }
        remote(&h, reply("a1", "answer-to-two", "one more thing")).await;
        remote(&h, reply("a2", "side:91", "before the owner wrote")).await;
        guest_with_echoes(&h, owner_subthread(91, 2, "now me")).await;
        remote(&h, reply("a3", "side:91", "for the owner's thread")).await;
        assert_eq!(
            guest_posts(&h),
            vec![
                (90, None, "one more thing".to_owned()),
                (91, None, "for the owner's thread".to_owned()),
            ]
        );
        assert_eq!(h.inline.texts(), ["before the owner wrote"]);
    }
}

#[tokio::test]
async fn a_header_that_arrived_though_its_send_failed_is_still_a_header() {
    let h = dot();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Uncertain, "timeout")));
    // The header's echo comes after all; the request itself was never sent.
    let made = guest_with_echoes(&h, guest(77, 5, "numbers?")).await;
    assert_eq!(made.len(), 1);
    assert_eq!(guest_posts(&h).len(), 1, "told that it wasn't sent");
    remote(&h, reply("a1", &made[0].0, "to the header")).await;
    assert_eq!(guest_posts(&h).len(), 1);
    assert_eq!(h.inline.texts(), ["to the header"]);
    // The next request goes under it, and is answered in its chat.
    let next = guest_with_echoes(&h, guest(77, 6, "and now?")).await;
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].1.reply_to.as_deref(), Some(made[0].0.as_str()));
    remote(&h, reply("a2", &next[0].0, "About 420.")).await;
    assert_eq!(
        guest_posts(&h).last(),
        Some(&(77, Some(6), "About 420.".to_owned()))
    );
}

/// After a restart or an outage the answer may be in what was missed.
#[tokio::test]
async fn nobody_is_told_no_answer_came_before_the_missed_messages_are_read() {
    let h = dot();
    let request = send_guest(&h, 77, 5, "numbers?").await;
    age_requests(&h, 60 * 60);
    let (_stop, stopped) = tokio::sync::watch::channel(false);
    tokio::select! {
        _ = h.relay.run_remote(stopped) => panic!("the bridge stopped"),
        _ = tokio::time::sleep(std::time::Duration::from_millis(300)) => {}
    }
    assert_eq!(
        h.relay.health().borrow().connector,
        Some(ConnectorHealth::Ready)
    );
    assert!(guest_posts(&h).is_empty(), "{:?}", guest_posts(&h));
    remote(&h, reply("a1", &request, "About 420.")).await;
    h.relay.tell_unanswered().await.unwrap();
    assert_eq!(
        guest_posts(&h),
        vec![(77, Some(5), "About 420.".to_owned())]
    );
}

#[test]
fn caught_up_means_two_minutes_without_a_break() {
    let ticks = |state: &mut crate::engine::CaughtUp, from: i64, to: i64| {
        (from..=to)
            .step_by(15)
            .map(|now| state.tick(now))
            .collect::<Vec<_>>()
    };
    let mut state = crate::engine::CaughtUp::new(1000);
    let first = ticks(&mut state, 1000, 1120);
    assert_eq!(first.iter().filter(|told| **told).count(), 1, "{first:?}");
    // The connection failed or came back.
    state.restart(1121);
    assert!(!ticks(&mut state, 1135, 1225).contains(&true));
    assert!(ticks(&mut state, 1240, 1255).contains(&true));
    // The computer slept for an hour.
    assert!(!ticks(&mut state, 4855, 4960).contains(&true));
    assert!(ticks(&mut state, 4975, 4990).contains(&true));
}

#[tokio::test]
async fn side_chat_lanes_need_no_header_and_type_in_their_chat() {
    let h = muse();
    let a1 = guest_with_echoes(&h, owner_subthread(77, 5, "first")).await;
    let b1 = guest_with_echoes(&h, owner_subthread(88, 9, "other thread")).await;
    let a2 = guest_with_echoes(&h, owner_subthread(77, 6, "second")).await;
    // No header message: the connector opened each lane itself.
    assert_eq!((a1.len(), b1.len(), a2.len()), (1, 1, 1));
    assert_eq!(a1[0].1.reply_to.as_deref(), Some("side:1"));
    assert_eq!(b1[0].1.reply_to.as_deref(), Some("side:2"));
    assert_eq!(a2[0].1.reply_to.as_deref(), Some("side:1"));
    assert_eq!(
        h.connector.side_lanes.lock().unwrap().clone().unwrap(),
        vec![Some("Launch".to_owned()), Some("Launch".to_owned())]
    );
    assert_ne!(a1[0].1.text, a2[0].1.text, "each message gets its own id");

    // Working in a lane shows typing in that lane's thread.
    for lane in ["side:2", "side:9"] {
        h.relay
            .handle_remote(ConnectorEvent::LaneTyping {
                lane: lane.into(),
                active: true,
            })
            .await
            .unwrap();
    }
    assert_eq!(h.inline.typing_in.lock().unwrap().clone(), vec![(88, true)]);

    // Whatever the lane says goes to its thread, unquoted.
    remote(&h, reply("m1", "side:1", "both answered")).await;
    remote(&h, reply("m2", "side:2", "the other one")).await;
    remote(&h, reply("m3", "side:1", "and one more thing")).await;
    assert_eq!(
        guest_posts(&h),
        vec![
            (77, None, "both answered".to_owned()),
            (88, None, "the other one".to_owned()),
            (77, None, "and one more thing".to_owned()),
        ]
    );
    assert!(h.inline.posts().is_empty());
}

/// A thread of the owner's DM with a Dot keeps everything said in its remote
/// thread, whatever each message replies to.
#[tokio::test]
async fn an_owner_thread_with_a_dot_gets_all_its_remote_thread_says() {
    let h = dot();
    let made = guest_with_echoes(&h, owner_subthread(90, 1, "plan the launch")).await;
    let (header, message) = (made[0].0.clone(), made[1].0.clone());
    remote(&h, reply("a1", &message, "On it.")).await;
    remote(&h, reply("a2", &header, "Tuesday.")).await;
    remote(&h, reply("a3", "a1", "Also the notes.")).await;
    assert_eq!(
        guest_posts(&h),
        vec![
            (90, None, "On it.".to_owned()),
            (90, None, "Tuesday.".to_owned()),
            (90, None, "Also the notes.".to_owned()),
        ]
    );
    // It is the owner's own thread: nobody is told they waited.
    age_requests(&h, 60 * 60);
    h.relay.tell_unanswered().await.unwrap();
    assert_eq!(guest_posts(&h).len(), 3);
    assert!(h.inline.posts().is_empty());
}

#[test]
fn wake_card_quotes_every_line_and_handles_dms() {
    let mo = Person {
        name: "Mo".into(),
        username: Some("mo".into()),
    };
    assert_eq!(
        render::wake_card(&mo, Some("Pricing"), "line one\n\nline two", "r7k2m", false),
        "**Mo** @mo asked in **# Pricing**\n> line one\n>\n> line two\n\n*Inline · request r7k2m*"
    );
    let alice = Person {
        name: "Alice".into(),
        username: None,
    };
    assert_eq!(
        render::wake_card(&alice, None, "hi", "abcde", true),
        "**Alice** wrote\n> hi\n\n*Inline · request abcde · from a guest*"
    );
    let id = render::short_request_id("x");
    assert_eq!(id.len(), 5);
    assert_eq!(id, render::short_request_id("x"));
}

#[tokio::test]
async fn with_turns_typing_shows_in_the_chat_whose_turn_is_open() {
    let h = grok();
    send_in_turn(&h, 77, 5, "r1").await;
    h.relay
        .handle_remote(ConnectorEvent::Typing(true))
        .await
        .unwrap();
    assert_eq!(*h.inline.typing_in.lock().unwrap(), vec![(77, true)]);
    assert_eq!(*h.inline.typing.lock().unwrap(), vec![false]);
    remote(&h, answer_in("a1", "for 77", "r1")).await;
    h.relay
        .handle_remote(ConnectorEvent::Typing(false))
        .await
        .unwrap();
    assert_eq!(
        *h.inline.typing_in.lock().unwrap(),
        vec![(77, true), (77, false)]
    );
    assert_eq!(*h.inline.typing.lock().unwrap(), vec![false, false]);

    // The owner's own turn types in the DM only.
    h.relay.handle_inline(owner_text(10, "mine")).await.unwrap();
    let sent = h.connector.sends.lock().unwrap().last().cloned().unwrap();
    remote(
        &h,
        RemoteMessage {
            speaker: Speaker::Owner,
            client_request_id: Some(sent.request_id),
            turn: Some("r2".into()),
            ..agent("remote-sent-2", "mine", "e1")
        },
    )
    .await;
    h.relay
        .handle_remote(ConnectorEvent::Typing(true))
        .await
        .unwrap();
    assert_eq!(h.inline.typing_in.lock().unwrap().len(), 2);
    assert_eq!(*h.inline.typing.lock().unwrap(), vec![false, false, true]);
}

#[tokio::test]
async fn an_edit_of_a_message_deleted_in_inline_is_dropped() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m1", "first", "r1")))
        .await
        .unwrap();
    *h.inline.edits_gone.lock().unwrap() = true;
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("m1", "first, longer", "r2")))
        .await
        .expect("a gone message doesn't stall the relay");
}

#[tokio::test]
async fn a_queued_message_deleted_before_delivery_is_never_sent() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(
            FailureKind::NeedsLogin,
            "signed out",
        )));
    h.relay.handle_inline(owner_text(7, "hello")).await.unwrap();
    assert_eq!(h.store.pending_sends().unwrap().len(), 1);
    h.relay
        .handle_inline(InlineEvent::Deleted { message_id: 7 })
        .await
        .unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty());
    h.relay.retry_pending().await.unwrap();
    assert_eq!(
        h.connector.sends.lock().unwrap().len(),
        1,
        "only the first try"
    );
}

#[tokio::test]
async fn queued_messages_go_as_soon_as_the_connector_is_ready() {
    let h = harness();
    {
        let mut results = h.connector.send_results.lock().unwrap();
        for _ in 0..4 {
            results.push_back(Err(ConnectorError::new(
                FailureKind::NeedsLogin,
                "signed out",
            )));
        }
    }
    h.relay.handle_inline(owner_text(7, "hello")).await.unwrap();
    let wall = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
    };
    assert!(h.store.pending_sends().unwrap()[0].next_attempt_at > wall());
    h.relay
        .handle_remote(ConnectorEvent::Health(ConnectorHealth::Ready))
        .await
        .unwrap();
    assert!(h.store.pending_sends().unwrap()[0].next_attempt_at <= wall());
}

#[tokio::test]
async fn typing_is_sent_again_while_the_agent_works() {
    let h = harness();
    h.relay
        .handle_remote(ConnectorEvent::Typing(true))
        .await
        .unwrap();
    h.relay.refresh_typing().await.unwrap();
    h.relay.refresh_typing().await.unwrap();
    assert_eq!(*h.inline.typing.lock().unwrap(), vec![true, true, true]);
    h.relay
        .handle_remote(ConnectorEvent::Typing(false))
        .await
        .unwrap();
    h.relay.refresh_typing().await.unwrap();
    assert_eq!(
        *h.inline.typing.lock().unwrap(),
        vec![true, true, true, false]
    );
}

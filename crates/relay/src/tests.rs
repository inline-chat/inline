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
    /// Messages the agent sent with its own Inline tools: (chat, id, reply_to).
    tool_messages: Mutex<Vec<(i64, i64, Option<i64>)>>,
    /// Typing shown in other chats: (chat, active).
    typing_in: Mutex<Vec<(i64, bool)>>,
    fail_next_post_in: Mutex<Option<InlineError>>,
    /// Deleted, or the bot was removed: refuses everything.
    gone_chat: Mutex<Option<i64>>,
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
}

impl InlineSide for FakeInline {
    fn post<'a>(&'a self, post: &'a InlinePost) -> BoxFuture<'a, InlineResult<i64>> {
        Box::pin(async move {
            {
                let mut failures = self.fail_post_count.lock().unwrap();
                if *failures > 0 {
                    *failures -= 1;
                    return Err(InlineError::new("bad message"));
                }
            }
            {
                let mut outages = self.outage_post_count.lock().unwrap();
                if *outages > 0 {
                    *outages -= 1;
                    return Err(InlineError::transient("Inline is unreachable"));
                }
            }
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
    fn first_name(&self, user_id: i64) -> BoxFuture<'_, Option<String>> {
        Box::pin(async move { (user_id == OWNER).then(|| "Mo".to_owned()) })
    }
    fn post_in<'a>(
        &'a self,
        chat_id: i64,
        post: &'a InlinePost,
    ) -> BoxFuture<'a, InlineResult<i64>> {
        Box::pin(async move {
            if *self.gone_chat.lock().unwrap() == Some(chat_id) {
                return Err(chat_gone());
            }
            if let Some(error) = self.fail_next_post_in.lock().unwrap().take() {
                return Err(error);
            }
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
    fn agent_messages_after<'a>(
        &'a self,
        chat_id: i64,
        after: i64,
    ) -> BoxFuture<'a, InlineResult<Vec<(i64, Option<i64>)>>> {
        Box::pin(async move {
            // The bot's own posts count too, as they would in Inline.
            let mut found: Vec<(i64, Option<i64>)> = self
                .guest_posts
                .lock()
                .unwrap()
                .iter()
                .filter(|(chat, id, _)| *chat == chat_id && *id > after)
                .map(|(_, id, post)| (*id, post.reply_to))
                .collect();
            found.extend(
                self.tool_messages
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|(chat, id, _)| *chat == chat_id && *id > after)
                    .map(|(_, id, reply_to)| (*id, *reply_to)),
            );
            Ok(found)
        })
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
    /// The next send arrives but never returns, as when the bridge is killed.
    hang_send: Mutex<bool>,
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
    /// `Some`: `/stop` is supported and answers this.
    interrupt_result: Mutex<Option<ConnectorResult<bool>>>,
    interrupts: Mutex<usize>,
    hang_interrupt: Mutex<bool>,
    /// Opens lanes itself (like Muse side chats): titles asked for.
    side_lanes: Mutex<Option<Vec<Option<String>>>>,
    followed: Mutex<Vec<String>>,
    /// The next run renews its sign-in for this long once it is ready.
    renews: Mutex<Option<std::time::Duration>>,
    /// Held while the sign-in is renewed. `find_sent` needs it.
    sign_in: tokio::sync::Mutex<()>,
    /// The next run panics.
    run_panics: Mutex<bool>,
}

impl Connector for FakeConnector {
    fn follow_lane(&self, root: &str) {
        self.followed.lock().unwrap().push(root.to_owned());
    }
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
            interrupt: self.interrupt_result.lock().unwrap().is_some(),
            request_ids: self.side_lanes.lock().unwrap().is_none(),
        }
    }
    fn run<'a>(
        &'a self,
        _checkpoint: Option<String>,
        _events: tokio::sync::mpsc::Sender<ConnectorEvent>,
    ) -> BoxFuture<'a, ConnectorResult<()>> {
        Box::pin(async move {
            *self.runs.lock().unwrap() += 1;
            if std::mem::take(&mut *self.run_panics.lock().unwrap()) {
                panic!("a fault in the connector");
            }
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
            let renews = self.renews.lock().unwrap().take();
            if let Some(takes) = renews {
                let _sign_in = self.sign_in.lock().await;
                tokio::time::sleep(takes).await;
            }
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
            if std::mem::take(&mut *self.hang_send.lock().unwrap()) {
                std::future::pending::<()>().await;
            }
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
            let _sign_in = self.sign_in.lock().await;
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

/// The rules for other chats are tested with other chats on; every bridge has
/// them off for now (see `owner_only`).
fn harness_with_store(store: RelayStore) -> Harness {
    let (inline, connector, store) = (Arc::default(), Arc::default(), Arc::new(store));
    let relay = relay_over(&inline, &connector, &store).with_other_chats();
    Harness {
        relay,
        inline,
        connector,
        store,
    }
}

/// The same bridge after an update to what every bridge runs for now: the
/// agent answers its owner only.
fn owner_only(h: Harness) -> Harness {
    Harness {
        relay: relay_over(&h.inline, &h.connector, &h.store),
        ..h
    }
}

fn relay_over(
    inline: &Arc<FakeInline>,
    connector: &Arc<FakeConnector>,
    store: &Arc<RelayStore>,
) -> Relay {
    Relay::new(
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
    )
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
    let files = || {
        let posts = h.inline.posts();
        posts.iter().filter(|(_, post)| post.file.is_some()).count()
    };
    // The snapshot often comes again. The file waits for its own next try.
    for _ in 0..2 {
        h.relay
            .handle_remote(ConnectorEvent::Message(message.clone()))
            .await
            .unwrap();
        assert_eq!(files(), 0);
    }
    let key = file_key("m1", "a");
    let raw = h.store.kv_get(&key).unwrap().unwrap();
    let mut row: serde_json::Value = serde_json::from_str(&raw).unwrap();
    row["next_at"] = 0.into();
    h.store.kv_set(&key, &row.to_string()).unwrap();
    h.relay.retry_pending().await.unwrap();
    h.relay
        .handle_remote(ConnectorEvent::Message(message.clone()))
        .await
        .unwrap();
    h.relay.retry_pending().await.unwrap();
    assert_eq!(files(), 1, "posted late, and once");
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

/// The relay's own work can need what the connector holds at that moment: a
/// sign-in being renewed. The connector has to go on meanwhile, or both wait
/// for each other for good.
#[tokio::test(start_paused = true)]
async fn a_sign_in_renewed_during_a_retry_does_not_stop_the_bridge() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "offline")));
    h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
    h.store
        .defer_send(&correlation_id("bot-1", 9), 1, 0)
        .unwrap();
    *h.connector.renews.lock().unwrap() = Some(std::time::Duration::from_secs(6));
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay);
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    assert_eq!(*h.connector.finds.lock().unwrap(), 0, "still renewing");
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    assert_eq!(h.connector.sends.lock().unwrap().len(), 2);
    assert!(h.store.pending_sends().unwrap().is_empty());
    stop.send(true).unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), worker)
        .await
        .expect("stops when asked")
        .unwrap()
        .unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_connector_that_panics_is_started_again() {
    let h = harness();
    *h.connector.run_panics.lock().unwrap() = true;
    h.connector
        .run_messages
        .lock()
        .unwrap()
        .push(agent("m1", "reply", "r1"));
    let (stop, stopped) = tokio::sync::watch::channel(false);
    let relay = Arc::new(h.relay);
    let worker = tokio::spawn(async move { relay.run_remote(stopped).await });
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
    assert_eq!(*h.connector.runs.lock().unwrap(), 2);
    assert_eq!(h.inline.texts(), vec!["reply"]);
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

/// The connector was down and works again.
async fn back(h: &Harness) {
    for health in [
        ConnectorHealth::Degraded("down".into()),
        ConnectorHealth::Ready,
    ] {
        h.relay
            .handle_remote(ConnectorEvent::Health(health))
            .await
            .unwrap();
    }
}

fn guest(chat_id: i64, message_id: i64, text: &str) -> InlineEvent {
    InlineEvent::Guest {
        chat_id,
        message_id,
        sender_name: Some("Alice".into()),
        chat_title: Some("Pricing".into()),
        from: Some(Person {
            name: "Alice".into(),
            username: Some("alice".into()),
        }),
        threaded: false,
        text: text.into(),
    }
}

fn owner_subthread(chat_id: i64, message_id: i64, text: &str) -> InlineEvent {
    InlineEvent::Guest {
        chat_id,
        message_id,
        sender_name: None,
        chat_title: Some("Launch".into()),
        from: None,
        threaded: true,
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
    h.relay
        .handle_inline(guest(chat_id, message_id, text))
        .await
        .unwrap();
    let sent = h.connector.sends.lock().unwrap().last().cloned().unwrap();
    let remote_id = format!("remote-sent-{}", h.connector.sends.lock().unwrap().len());
    let echo = RemoteMessage {
        speaker: Speaker::Owner,
        client_request_id: Some(sent.request_id),
        ..agent(&remote_id, &sent.text, "e1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(echo))
        .await
        .unwrap();
    remote_id
}

#[tokio::test]
async fn guest_request_is_labelled_and_the_answer_goes_back_to_them() {
    let h = harness();
    send_guest(&h, 77, 5, "signup numbers?").await;
    let sent = h.connector.sends.lock().unwrap().clone();
    assert_eq!(sent.len(), 1);
    assert!(
        sent[0]
            .text
            .starts_with("**Alice** @alice asked in **# Pricing**\n> signup numbers?\n"),
        "{}",
        sent[0].text
    );
    assert!(sent[0].text.ends_with(" · from a guest*"));
    // Redelivery doesn't send again; the echo never reaches the owner DM.
    h.relay
        .handle_inline(guest(77, 5, "signup numbers?"))
        .await
        .unwrap();
    assert_eq!(h.connector.sends.lock().unwrap().len(), 1);
    assert!(h.inline.posts().is_empty());

    let answer = agent("a1", "About 420.", "r1");
    h.relay
        .handle_remote(ConnectorEvent::Message(answer.clone()))
        .await
        .unwrap();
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
    h.relay
        .handle_remote(ConnectorEvent::Message(edited))
        .await
        .unwrap();
    assert_eq!(
        h.inline.guest_edits.lock().unwrap().clone(),
        vec![(77, posts[0].1, "About 430.".to_owned())]
    );
}

#[tokio::test]
async fn owner_takes_answers_back_but_replies_still_reach_the_guest() {
    let h = harness();
    let request = send_guest(&h, 77, 5, "hi").await;
    h.relay
        .handle_inline(owner_text(10, "my turn"))
        .await
        .unwrap();
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("a1", "for the owner", "r1")))
        .await
        .unwrap();
    assert_eq!(h.inline.texts(), vec!["for the owner"]);
    let threaded = RemoteMessage {
        reply_to: Some(request),
        ..agent("a2", "for Alice", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(threaded))
        .await
        .unwrap();
    let posts = h.inline.guest_posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 1);
    assert_eq!((posts[0].0, posts[0].2.text.as_str()), (77, "for Alice"));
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
async fn a_guest_writing_while_the_owner_waits_never_gets_the_owners_answer() {
    let h = harness();
    h.relay
        .handle_inline(owner_text(10, "my question"))
        .await
        .unwrap();
    // A guest writes before the agent has answered the owner.
    let request = send_guest(&h, 77, 5, "hi").await;
    h.relay
        .handle_remote(ConnectorEvent::Message(agent("a1", "for the owner", "r1")))
        .await
        .unwrap();
    assert_eq!(h.inline.texts(), vec!["for the owner"]);
    assert!(h.inline.guest_posts.lock().unwrap().is_empty());
    // An answer threaded to the guest's request still reaches them.
    let threaded = RemoteMessage {
        reply_to: Some(request),
        ..agent("a2", "for Alice", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(threaded))
        .await
        .unwrap();
    let posts = h.inline.guest_posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 1);
    assert_eq!((posts[0].0, posts[0].2.text.as_str()), (77, "for Alice"));
}

#[tokio::test]
async fn confirmations_and_tasks_stay_with_the_owner() {
    let h = harness();
    send_guest(&h, 77, 5, "book it").await;
    let task = RemoteMessage {
        task_id: Some("t1".into()),
        ..agent("a1", "Working on it", "r1")
    };
    h.relay
        .handle_remote(ConnectorEvent::Message(task))
        .await
        .unwrap();
    assert!(h.inline.guest_posts.lock().unwrap().is_empty());
    assert!(!h.inline.posts().is_empty());
}

#[tokio::test]
async fn failed_guest_send_tells_the_guest() {
    let h = harness();
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "503")));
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

/// Sends a guest message and applies its echo in `turn`.
async fn send_guest_in_turn(h: &Harness, chat_id: i64, message_id: i64, turn: &str) {
    h.relay
        .handle_inline(guest(chat_id, message_id, "question"))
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

fn guest_texts(h: &Harness) -> Vec<(i64, String)> {
    h.inline
        .guest_posts
        .lock()
        .unwrap()
        .iter()
        .map(|(chat, _, post)| (*chat, post.text.clone()))
        .collect()
}

#[tokio::test]
async fn answers_go_to_the_guest_whose_turn_they_answer() {
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    send_guest_in_turn(&h, 77, 5, "r1").await;
    send_guest_in_turn(&h, 88, 6, "r2").await;
    // Bob (88) wrote last, but the first answer is in Alice's turn.
    remote(&h, answer_in("a1", "for Alice", "r1")).await;
    remote(&h, answer_in("a2", "for Bob", "r2")).await;
    // A later message in Alice's turn still reaches her.
    remote(&h, answer_in("a3", "more for Alice", "r1")).await;
    assert_eq!(
        guest_texts(&h),
        [
            (77, "for Alice".to_owned()),
            (88, "for Bob".to_owned()),
            (77, "more for Alice".to_owned())
        ]
    );
    assert!(h.inline.posts().is_empty());
}

#[tokio::test]
async fn an_answer_to_two_guests_at_once_goes_to_neither() {
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    send_guest_in_turn(&h, 77, 5, "r1").await;
    send_guest_in_turn(&h, 88, 6, "r2").await;
    // The agent was busy and answers both in the later turn.
    remote(&h, answer_in("a1", "alpha", "r2")).await;
    remote(&h, answer_in("a2", "bravo", "r2")).await;
    assert!(guest_texts(&h).is_empty());
    assert_eq!(h.inline.texts(), ["alpha", "bravo"]);
    // Alice's turn is answered with Bob's, so it stays with the owner too.
    remote(&h, answer_in("a3", "late", "r1")).await;
    assert!(guest_texts(&h).is_empty());
}

#[tokio::test]
async fn a_guest_and_the_owner_answered_together_stays_with_the_owner() {
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    send_guest_in_turn(&h, 77, 5, "r1").await;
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
    assert!(guest_texts(&h).is_empty());
    assert_eq!(h.inline.texts(), ["both"]);
}

#[tokio::test]
async fn a_guest_writing_twice_is_answered_once_together() {
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    send_guest_in_turn(&h, 77, 5, "r1").await;
    send_guest_in_turn(&h, 77, 6, "r2").await;
    remote(&h, answer_in("a1", "both answered", "r2")).await;
    let posts = h.inline.guest_posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 1);
    // Quoting the latest message, the one whose turn it is.
    assert_eq!((posts[0].0, posts[0].2.reply_to), (77, Some(6)));
}

#[tokio::test]
async fn with_turns_the_agents_own_messages_stay_with_the_owner() {
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    send_guest_in_turn(&h, 77, 5, "r1").await;
    // No turn (a routine, a reminder), right after a guest wrote.
    remote(&h, agent("a1", "daily summary", "r1")).await;
    // A turn nobody here opened.
    remote(&h, answer_in("a2", "scheduled", "r9")).await;
    assert!(guest_texts(&h).is_empty());
    assert_eq!(h.inline.texts(), ["daily summary", "scheduled"]);
    // Alice's own answer still reaches her.
    remote(&h, answer_in("a3", "for Alice", "r1")).await;
    assert_eq!(guest_texts(&h), [(77, "for Alice".to_owned())]);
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
    InlineEvent::Guest {
        chat_id,
        message_id,
        sender_name: None,
        chat_title: Some(title.into()),
        from: Some(Person {
            name: "Mo".into(),
            username: Some("mo".into()),
        }),
        threaded: false,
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
    let h = harness();
    *h.connector.reply_threads.lock().unwrap() = true;
    // Alice's request is waiting in her thread; the owner's flag is clear.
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
    let h = harness();
    *h.connector.reply_threads.lock().unwrap() = true;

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
    // A further answer replying to the Dot's own message in thread B.
    remote(
        &h,
        RemoteMessage {
            reply_to: Some("d4".into()),
            ..agent("d5", "also noted", "r")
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
            (88, Some(9), "also noted".to_owned()),
        ]
    );
    assert!(h.inline.posts().is_empty());

    // Nothing is waiting any more: an unthreaded agent message is the owner's.
    remote(&h, agent("d6", "Reminder: standup", "r")).await;
    assert_eq!(h.inline.texts(), vec!["Reminder: standup"]);
    assert_eq!(guest_posts(&h).len(), 5);
}

#[tokio::test]
async fn a_lane_header_that_fails_tells_the_guest_and_opens_next_time() {
    let h = harness();
    *h.connector.reply_threads.lock().unwrap() = true;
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
async fn without_threads_an_unthreaded_answer_with_two_waiting_goes_to_the_owner() {
    // Grok-shaped: both requests go out, one turn answers both, the answers
    // reply to nothing. The old "last asker" rule sent both to chat 88.
    let h = harness();
    send_guest(&h, 77, 5, "alpha?").await;
    send_guest(&h, 88, 9, "bravo?").await;
    remote(&h, agent("g1", "alpha-1", "r")).await;
    remote(&h, agent("g2", "bravo-1", "r")).await;
    assert!(guest_posts(&h).is_empty(), "{:?}", guest_posts(&h));
    assert_eq!(h.inline.texts(), vec!["alpha-1", "bravo-1"]);
}

#[tokio::test]
async fn without_threads_one_waiting_request_takes_one_answer_then_the_owner_gets_the_rest() {
    let h = harness();
    send_guest(&h, 77, 5, "numbers?").await;
    remote(&h, agent("g1", "About 420.", "r")).await;
    // A reminder minutes later used to land in the guest chat too.
    remote(&h, agent("g2", "Reminder: invoice due", "r")).await;
    assert_eq!(
        guest_posts(&h),
        vec![(77, Some(5), "About 420.".to_owned())]
    );
    assert_eq!(h.inline.texts(), vec!["Reminder: invoice due"]);
}

#[tokio::test]
async fn a_turn_tagged_answer_routes_exactly_without_threads() {
    // Grok-shaped with turn ids: the connector names the request a turn
    // answers as `reply_to` (one request per turn), so routing is exact
    // even with several waiting.
    let h = harness();
    let first = send_guest(&h, 77, 5, "alpha?").await;
    let second = send_guest(&h, 88, 9, "bravo?").await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(second),
            ..agent("g2", "bravo-1", "r")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(first),
            ..agent("g1", "alpha-1", "r")
        },
    )
    .await;
    assert_eq!(
        guest_posts(&h),
        vec![
            (88, Some(9), "bravo-1".to_owned()),
            (77, Some(5), "alpha-1".to_owned()),
        ]
    );
    assert!(h.inline.posts().is_empty());
}

#[tokio::test]
async fn parallel_requests_route_exactly_and_header_answers_stay_in_their_chat() {
    let h = harness();
    *h.connector.reply_threads.lock().unwrap() = true;

    // Three mentions land before any answer: two in chat 77, one in 88.
    let a1 = guest_with_echoes(&h, guest(77, 5, "fix the chart")).await;
    let a2 = guest_with_echoes(&h, guest(77, 6, "and the date")).await;
    let b1 = guest_with_echoes(&h, owner_mention(88, 9, "Launch", "status?")).await;
    let (root_a, _) = a1[0].clone();
    let (root_b, _) = b1[0].clone();
    assert_eq!(a2.len(), 1);

    // Answers arrive out of order, each replying to its own request.
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a2[0].0.clone()),
            ..agent("d1", "date fixed", "r")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a1[1].0.clone()),
            ..agent("d2", "chart fixed", "r")
        },
    )
    .await;
    // An answer to chat 88's header: one request waits there, so it quotes it.
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(root_b.clone()),
            ..agent("d3", "on track", "r")
        },
    )
    .await;
    // Two more mentions in 77, then an answer to 77's header: the chat is
    // certain, the request isn't, so it is posted unquoted in 77.
    guest_with_echoes(&h, guest(77, 7, "one more")).await;
    guest_with_echoes(&h, guest(77, 8, "and another")).await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(root_a.clone()),
            ..agent("d4", "on both", "r")
        },
    )
    .await;

    assert_eq!(
        guest_posts(&h),
        vec![
            (77, Some(6), "date fixed".to_owned()),
            (77, Some(5), "chart fixed".to_owned()),
            (88, Some(9), "on track".to_owned()),
            (77, None, "on both".to_owned()),
        ]
    );
    assert!(h.inline.posts().is_empty());
}

#[tokio::test]
async fn an_answer_the_agent_already_posted_with_tools_stays_in_its_app() {
    let h = harness();
    *h.connector.reply_threads.lock().unwrap() = true;

    let a1 = guest_with_echoes(&h, guest(77, 5, "fix the chart")).await;
    // The agent answers in Inline itself, replying to the request...
    h.inline
        .tool_messages
        .lock()
        .unwrap()
        .push((77, 50, Some(5)));
    // ...then notes it in its own app, in two parts.
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a1[1].0.clone()),
            ..agent("d1", "Replied in # Pricing", "r")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some("d1".into()),
            ..agent("d2", "(the chart query)", "r")
        },
    )
    .await;
    assert!(guest_posts(&h).is_empty());
    assert!(h.inline.posts().is_empty());

    // Next request, answered only in the agent's app: posted, in two parts;
    // the relay's own first part doesn't hide the second.
    let a2 = guest_with_echoes(&h, guest(77, 60, "and the date")).await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a2[0].0.clone()),
            ..agent("d3", "March 14", "r")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a2[0].0.clone()),
            ..agent("d4", "budget 40k", "r")
        },
    )
    .await;
    assert_eq!(
        guest_posts(&h),
        vec![
            (77, Some(60), "March 14".to_owned()),
            (77, Some(60), "budget 40k".to_owned()),
        ]
    );
}

#[tokio::test]
async fn a_tool_answer_to_one_parallel_request_does_not_hide_the_other() {
    let h = harness();
    *h.connector.reply_threads.lock().unwrap() = true;

    let a1 = guest_with_echoes(&h, guest(77, 5, "fix the chart")).await;
    let a2 = guest_with_echoes(&h, guest(77, 6, "and the date")).await;
    // Tools answer request 6, after both were asked.
    h.inline
        .tool_messages
        .lock()
        .unwrap()
        .push((77, 50, Some(6)));
    // A tool message that quotes nothing can't be told apart while two wait.
    h.inline.tool_messages.lock().unwrap().push((77, 51, None));
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a1[1].0.clone()),
            ..agent("d1", "chart fixed", "r")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a2[0].0.clone()),
            ..agent("d2", "Replied in # Pricing", "r")
        },
    )
    .await;
    assert_eq!(
        guest_posts(&h),
        vec![(77, Some(5), "chart fixed".to_owned())]
    );

    // With one request waiting, an unquoted tool message answers it.
    let a3 = guest_with_echoes(&h, guest(77, 70, "budget?")).await;
    h.inline.tool_messages.lock().unwrap().push((77, 71, None));
    remote(
        &h,
        RemoteMessage {
            reply_to: Some(a3[0].0.clone()),
            ..agent("d3", "Replied in # Pricing", "r")
        },
    )
    .await;
    assert_eq!(guest_posts(&h).len(), 1);
}

#[tokio::test]
async fn side_chat_lanes_need_no_header_and_type_in_their_chat() {
    let h = harness();
    *h.connector.reply_threads.lock().unwrap() = true;
    *h.connector.side_lanes.lock().unwrap() = Some(Vec::new());

    let a1 = guest_with_echoes(&h, guest(77, 5, "first")).await;
    let b1 = guest_with_echoes(&h, owner_mention(88, 9, "Launch", "other chat")).await;
    let a2 = guest_with_echoes(&h, guest(77, 6, "second")).await;
    // No header message: the connector opened each lane itself.
    assert_eq!((a1.len(), b1.len(), a2.len()), (1, 1, 1));
    assert_eq!(a1[0].1.reply_to.as_deref(), Some("side:1"));
    assert_eq!(b1[0].1.reply_to.as_deref(), Some("side:2"));
    assert_eq!(a2[0].1.reply_to.as_deref(), Some("side:1"));
    assert_eq!(
        h.connector.side_lanes.lock().unwrap().clone().unwrap(),
        vec![Some("Pricing".to_owned()), Some("Launch".to_owned())]
    );
    let ids: Vec<String> = [&a1[0].1.text, &a2[0].1.text]
        .iter()
        .map(|t| {
            t.rsplit("request ")
                .next()
                .unwrap()
                .trim_end_matches('*')
                .to_owned()
        })
        .collect();
    assert_ne!(ids[0], ids[1], "each request gets its own id");

    // Working in a lane shows typing in that lane's chat.
    h.relay
        .handle_remote(ConnectorEvent::LaneTyping {
            lane: "side:2".into(),
            active: true,
        })
        .await
        .unwrap();
    h.relay
        .handle_remote(ConnectorEvent::LaneTyping {
            lane: "side:9".into(),
            active: true,
        })
        .await
        .unwrap();
    assert_eq!(h.inline.typing_in.lock().unwrap().clone(), vec![(88, true)]);

    // Two requests wait in chat 77; the agent answers both in one message
    // in the lane: posted once, unquoted, and both are done.
    remote(
        &h,
        RemoteMessage {
            reply_to: Some("side:1".into()),
            ..agent("m1", "both answered", "r")
        },
    )
    .await;
    // A later single request is quoted again.
    let a3 = guest_with_echoes(&h, guest(77, 7, "third")).await;
    assert_eq!(a3[0].1.reply_to.as_deref(), Some("side:1"));
    remote(
        &h,
        RemoteMessage {
            reply_to: Some("side:1".into()),
            ..agent("m2", "third answered", "r")
        },
    )
    .await;
    remote(
        &h,
        RemoteMessage {
            reply_to: Some("side:2".into()),
            ..agent("m3", "launch answered", "r")
        },
    )
    .await;
    assert_eq!(
        guest_posts(&h),
        vec![
            (77, None, "both answered".to_owned()),
            (77, Some(7), "third answered".to_owned()),
            (88, Some(9), "launch answered".to_owned()),
        ]
    );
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
async fn without_threads_a_guest_gets_a_flat_request_card_marked_as_a_guest() {
    // Grok-shaped: no threads, no hidden field. The card says who and where,
    // and that the sender isn't the owner.
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    h.relay
        .handle_inline(guest(77, 5, "numbers?"))
        .await
        .unwrap();
    h.relay
        .handle_inline(owner_mention(88, 9, "Launch", "and mine?"))
        .await
        .unwrap();
    let sends = h.connector.sends.lock().unwrap().clone();
    assert_eq!(sends.len(), 2);
    assert_eq!(sends[0].reply_to, None);
    assert!(
        sends[0].text.starts_with(
            "**Alice** @alice asked in **# Pricing**\n> numbers?\n\n*Inline · request "
        ) && sends[0].text.ends_with(" · from a guest*"),
        "{}",
        sends[0].text
    );
    assert!(sends[0].context.is_some());
    assert!(
        sends[1]
            .text
            .starts_with("**Mo** @mo asked in **# Launch**")
    );
    assert!(!sends[1].text.contains("guest"), "{}", sends[1].text);
}

#[tokio::test]
async fn with_turns_typing_shows_in_the_chat_whose_turn_is_open() {
    let h = harness();
    *h.connector.turns.lock().unwrap() = true;
    send_guest_in_turn(&h, 77, 5, "r1").await;
    h.relay
        .handle_remote(ConnectorEvent::Typing(true))
        .await
        .unwrap();
    assert_eq!(*h.inline.typing_in.lock().unwrap(), vec![(77, true)]);
    assert_eq!(*h.inline.typing.lock().unwrap(), vec![false]);
    remote(&h, answer_in("a1", "for Alice", "r1")).await;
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

const TO_ALICE: &str =
    "I only answer Mo in a direct message for now. Answering here is coming soon with an update.";
const TO_OWNER: &str =
    "I only answer you in a direct message for now. Answering here is coming soon with an update.";

/// How each network relates an answer to what it answers: the Dot by thread,
/// Muse by side chat, Grok by turn, and one that says nothing.
fn network(h: &Harness, kind: &str) {
    *h.connector.reply_threads.lock().unwrap() = matches!(kind, "dot" | "muse");
    *h.connector.side_lanes.lock().unwrap() = (kind == "muse").then(Vec::new);
    *h.connector.turns.lock().unwrap() = kind == "grok";
}

#[tokio::test]
async fn whoever_asks_in_another_chat_is_told_so_and_the_agent_is_not_asked() {
    for kind in ["dot", "muse", "grok", "plain"] {
        let h = owner_only(harness());
        network(&h, kind);
        h.relay
            .handle_inline(guest(77, 5, "what do we charge?"))
            .await
            .unwrap();
        let mention = owner_mention(88, 9, "Launch", "what's left?");
        h.relay.handle_inline(mention.clone()).await.unwrap();
        // Delivered again after a reconnect: said once.
        h.relay.handle_inline(mention).await.unwrap();
        // The bot may be out of a chat by then: the owner's messages don't
        // wait for that. When Inline can't be reached, it is said later.
        *h.inline.fail_next_post_in.lock().unwrap() = Some(InlineError::new("not a member"));
        h.relay.handle_inline(guest(79, 1, "hello?")).await.unwrap();
        *h.inline.fail_next_post_in.lock().unwrap() = Some(InlineError::transient("offline"));
        let late = guest(77, 6, "and in May?");
        assert!(h.relay.handle_inline(late.clone()).await.is_err());
        h.relay.handle_inline(late).await.unwrap();
        assert_eq!(
            guest_posts(&h),
            [
                (77, Some(5), TO_ALICE.to_owned()),
                (88, Some(9), TO_OWNER.to_owned()),
                (77, Some(6), TO_ALICE.to_owned()),
            ],
            "{kind}"
        );
        assert!(h.connector.sends.lock().unwrap().is_empty(), "{kind}");
        assert!(h.inline.posts().is_empty(), "{kind}");
    }
}

/// Asked by a version that answered in other chats, answered after the update.
#[tokio::test]
async fn an_answer_on_its_way_to_another_chat_stays_with_the_owner_after_an_update() {
    for kind in ["dot", "muse", "grok", "plain"] {
        let h = harness();
        network(&h, kind);
        let turn = |id: &str| (kind == "grok").then(|| id.to_owned());
        let echo = |sent: &OutboundMessage, id: &str| RemoteMessage {
            speaker: Speaker::Owner,
            client_request_id: Some(sent.request_id.clone()),
            reply_to: sent.reply_to.clone(),
            turn: turn(id),
            ..agent(id, &sent.text, "e1")
        };
        // One question is answered before the update, two aren't.
        let mut asked = Vec::new();
        for id in [5, 6, 7] {
            let before = h.connector.sends.lock().unwrap().len();
            h.relay.handle_inline(guest(77, id, "q")).await.unwrap();
            let sent = h.connector.sends.lock().unwrap()[before..].to_vec();
            for one in &sent {
                let id = format!("asked-{}", asked.len());
                remote(&h, echo(one, &id)).await;
                asked.push((id, one.reply_to.clone()));
            }
            if id == 5 {
                let (question, _) = asked.last().unwrap().clone();
                let answer = RemoteMessage {
                    reply_to: (kind != "grok").then(|| question.clone()),
                    turn: turn(&question),
                    ..agent("early", "Checking…", "r1")
                };
                remote(&h, answer).await;
            }
        }
        let early = vec![(77, Some(5), "Checking…".to_owned())];
        assert_eq!(guest_posts(&h), early, "{kind}");
        let typed = h.inline.typing_in.lock().unwrap().len();

        let h = owner_only(h);
        // Two questions are still open, and it works on them.
        let typing = ConnectorEvent::Typing(true);
        h.relay.handle_remote(typing.clone()).await.unwrap();
        // What was posted there already is read again: nothing new in it.
        remote(&h, agent("early", "Checking…", "r1")).await;
        assert!(h.inline.posts().is_empty(), "{kind}");
        // The rest of the early answer, and answers to a question, to the
        // chat's thread, to an answer, and to nothing.
        let (last, thread) = asked.last().unwrap().clone();
        let parents = [
            Some(last.clone()),
            thread.clone(),
            Some("early".into()),
            None,
        ];
        let edited = agent("early", "Checking… it was 40.", "r2");
        remote(&h, edited.clone()).await;
        remote(&h, edited).await;
        for (n, parent) in parents.into_iter().enumerate() {
            let answer = RemoteMessage {
                reply_to: parent,
                turn: turn(&last),
                ..agent(&format!("late-{n}"), &format!("answer {n}"), "r1")
            };
            remote(&h, answer.clone()).await;
            // Read again after a reconnect, and then finished.
            remote(&h, answer.clone()).await;
            let text = format!("answer {n}, done");
            let finished = RemoteMessage {
                text,
                revision: "r2".into(),
                ..answer
            };
            remote(&h, finished).await;
        }
        let lane = thread.unwrap_or(last);
        for event in [ConnectorEvent::LaneTyping { lane, active: true }, typing] {
            h.relay.handle_remote(event).await.unwrap();
        }
        assert_eq!(guest_posts(&h), early, "{kind}: nothing new goes there");
        assert!(h.inline.guest_edits.lock().unwrap().is_empty(), "{kind}");
        let typing = h.inline.typing_in.lock().unwrap()[typed..].to_vec();
        assert!(
            typing.iter().all(|(_, active)| !active),
            "{kind}: {typing:?}"
        );
        // The owner gets each answer, once.
        assert_eq!(
            h.inline.texts(),
            [
                "Checking… it was 40.",
                "answer 0",
                "answer 1",
                "answer 2",
                "answer 3"
            ],
            "{kind}"
        );
    }
}

/// Someone else wrote first in a thread of the owner's DM, before the update.
#[tokio::test]
async fn the_owners_own_thread_is_theirs_whoever_opened_it() {
    for kind in ["dot", "muse"] {
        let h = harness();
        network(&h, kind);
        h.relay
            .handle_inline(guest(91, 1, "me first"))
            .await
            .unwrap();
        let h = owner_only(h);
        let asked = h.connector.sends.lock().unwrap().len();
        h.relay
            .handle_inline(owner_subthread(91, 2, "and now me"))
            .await
            .unwrap();
        let sent = h.connector.sends.lock().unwrap()[asked].clone();
        let lane = sent.reply_to.clone().expect("the thread's own");
        for n in 0..3 {
            let answer = RemoteMessage {
                reply_to: Some(lane.clone()),
                ..agent(&format!("a{n}"), &format!("answer {n}"), "r1")
            };
            remote(&h, answer).await;
        }
        let typing = ConnectorEvent::LaneTyping { lane, active: true };
        h.relay.handle_remote(typing).await.unwrap();
        let chats: Vec<i64> = guest_posts(&h).iter().map(|(chat, _, _)| *chat).collect();
        assert_eq!(chats, [91, 91, 91], "{kind}");
        assert!(h.inline.posts().is_empty(), "{kind}");
        assert_eq!(h.inline.typing_in.lock().unwrap().last(), Some(&(91, true)));
    }
}

#[tokio::test]
async fn threads_of_the_owners_dm_go_on_across_the_update() {
    for kind in ["dot", "muse", "grok"] {
        let h = harness();
        network(&h, kind);
        let turn = |id: &str| (kind == "grok").then(|| id.to_owned());
        let ask = async |h: &Harness, message_id: i64| {
            let before = h.connector.sends.lock().unwrap().len();
            h.relay
                .handle_inline(owner_subthread(91, message_id, "go on"))
                .await
                .unwrap();
            let sent = h.connector.sends.lock().unwrap()[before..].to_vec();
            let mut last = None;
            for (n, one) in sent.iter().enumerate() {
                let id = format!("asked-{message_id}-{n}");
                let echo = RemoteMessage {
                    speaker: Speaker::Owner,
                    client_request_id: Some(one.request_id.clone()),
                    reply_to: one.reply_to.clone(),
                    turn: turn(&id),
                    ..agent(&id, &one.text, "e1")
                };
                remote(h, echo).await;
                last = Some((id, one.reply_to.clone()));
            }
            last.expect("the agent is asked")
        };
        let answer = |n: i64, (question, thread): (String, Option<String>), whole: bool| {
            let parent = if whole {
                thread
            } else {
                Some(question.clone())
            };
            RemoteMessage {
                reply_to: parent.filter(|_| kind != "grok"),
                turn: turn(&question),
                ..agent(&format!("a{n}"), &format!("answer {n}"), "r1")
            }
        };
        let first = ask(&h, 1).await;
        remote(&h, answer(1, first, false)).await;
        // Asked before the update, answered after it.
        let second = ask(&h, 2).await;
        let h = owner_only(h);
        remote(&h, answer(2, second, false)).await;
        // An answer to the thread as a whole, first with several waiting.
        let (_, _) = (ask(&h, 3).await, ask(&h, 4).await);
        let both = ask(&h, 5).await;
        remote(&h, answer(3, both, true)).await;
        let next = ask(&h, 6).await;
        remote(&h, answer(4, next, true)).await;
        let longer = RemoteMessage {
            text: "answer 1, and more".into(),
            revision: "r2".into(),
            ..agent("a1", "", "")
        };
        remote(&h, longer).await;
        let posted: Vec<(i64, String)> = guest_posts(&h)
            .into_iter()
            .map(|(chat, _, text)| (chat, text))
            .collect();
        let expected: Vec<(i64, String)> = (1..=4).map(|n| (91, format!("answer {n}"))).collect();
        assert_eq!(posted, expected, "{kind}");
        assert_eq!(h.inline.guest_edits.lock().unwrap().len(), 1, "{kind}");
        assert!(h.inline.posts().is_empty(), "{kind}");
    }
}

/// The bridge was killed while a question from a thread or a group was being
/// sent. Inline delivers it again; the agent is asked once.
#[tokio::test]
async fn a_question_cut_off_by_a_crash_is_asked_once() {
    for kind in ["dot", "muse", "grok", "plain"] {
        for (arrived, event) in [
            (true, guest(77, 5, "numbers?")),
            (true, owner_subthread(77, 5, "numbers?")),
            (false, guest(77, 5, "numbers?")),
            (false, owner_subthread(77, 5, "numbers?")),
        ] {
            let h = harness();
            network(&h, kind);
            // The Dot's thread is opened by a message of its own first.
            let opener = usize::from(kind == "dot");
            if kind == "dot" {
                let root = "opened".to_owned();
                h.connector.send_results.lock().unwrap().push_back(Ok(root));
                h.relay.handle_inline(guest(77, 4, "first")).await.unwrap();
                h.connector.sends.lock().unwrap().truncate(1);
            }
            *h.connector.hang_send.lock().unwrap() = true;
            let cut = tokio::time::timeout(
                std::time::Duration::from_millis(20),
                h.relay.handle_inline(event.clone()),
            )
            .await;
            assert!(cut.is_err(), "{kind}");
            let asked = h.connector.sends.lock().unwrap().last().cloned().unwrap();

            let h = Harness {
                relay: relay_over(&h.inline, &h.connector, &h.store).with_other_chats(),
                ..h
            };
            h.relay.handle_inline(event).await.unwrap();
            assert_eq!(h.connector.sends.lock().unwrap().len(), opener + 1);
            h.connector
                .find_results
                .lock()
                .unwrap()
                .push_back(Ok(arrived.then(|| "asked".to_owned())));
            h.relay.retry_pending().await.unwrap();
            h.relay.retry_pending().await.unwrap();
            let sends = h.connector.sends.lock().unwrap().clone();
            let again = usize::from(!arrived);
            assert_eq!(sends.len(), opener + 1 + again, "{kind} {arrived}");
            assert_eq!(sends.last().unwrap().request_id, asked.request_id);
            assert_eq!(*h.connector.finds.lock().unwrap(), 1, "{kind}");

            let question = if arrived {
                "asked".to_owned()
            } else {
                format!("remote-sent-{}", sends.len())
            };
            let turn = (kind == "grok").then(|| "t1".to_owned());
            let echo = RemoteMessage {
                speaker: Speaker::Owner,
                client_request_id: Some(asked.request_id.clone()),
                reply_to: asked.reply_to.clone(),
                turn: turn.clone(),
                ..agent(&question, &asked.text, "e1")
            };
            remote(&h, echo).await;
            let answer = RemoteMessage {
                reply_to: (kind != "grok").then_some(question),
                turn,
                ..agent("a1", "About 420.", "r1")
            };
            remote(&h, answer).await;
            let posts = guest_posts(&h);
            assert_eq!(posts.len(), 1, "{kind} {arrived}: {posts:?}");
            assert_eq!((posts[0].0, posts[0].2.as_str()), (77, "About 420."));
            assert!(h.inline.posts().is_empty(), "{kind}");
        }
    }
}

/// The remote shows the question again, and its answer, before the bridge
/// asks whether it arrived.
#[tokio::test]
async fn the_echo_of_a_cut_off_question_settles_it() {
    for kind in ["muse", "grok"] {
        let h = harness();
        network(&h, kind);
        h.connector
            .send_results
            .lock()
            .unwrap()
            .push_back(Err(ConnectorError::new(FailureKind::Uncertain, "timeout")));
        h.relay
            .handle_inline(owner_subthread(91, 5, "numbers?"))
            .await
            .unwrap();
        assert!(guest_posts(&h).is_empty(), "nobody is told to try again");
        let asked = h.connector.sends.lock().unwrap()[0].clone();
        let turn = (kind == "grok").then(|| "t1".to_owned());
        let echo = RemoteMessage {
            speaker: Speaker::Owner,
            client_request_id: Some(asked.request_id.clone()),
            reply_to: asked.reply_to.clone(),
            turn: turn.clone(),
            ..agent("asked", &asked.text, "e1")
        };
        remote(&h, echo).await;
        let answer = RemoteMessage {
            reply_to: asked.reply_to.clone(),
            turn,
            ..agent("a1", "About 420.", "r1")
        };
        remote(&h, answer).await;
        h.relay
            .handle_remote(ConnectorEvent::Health(ConnectorHealth::Ready))
            .await
            .unwrap();
        h.relay.retry_pending().await.unwrap();
        assert_eq!(h.connector.sends.lock().unwrap().len(), 1, "{kind}");
        assert_eq!(*h.connector.finds.lock().unwrap(), 0, "{kind}");
        assert_eq!(guest_posts(&h), [(91, None, "About 420.".to_owned())]);
        // Without lanes the next question goes in the thread it opened.
        h.relay
            .handle_inline(owner_subthread(91, 6, "and May?"))
            .await
            .unwrap();
        let next = h.connector.sends.lock().unwrap()[1].clone();
        let thread = if kind == "grok" { "asked" } else { "side:1" };
        assert_eq!(next.reply_to.as_deref(), Some(thread));
    }
}

#[tokio::test]
async fn a_question_that_keeps_failing_is_given_up_on_and_said_once() {
    let h = harness();
    network(&h, "muse");
    let down = || ConnectorError::new(FailureKind::Uncertain, "timeout");
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(down()));
    // A check that fails says nothing about the question, whatever its kind.
    for kind in [
        FailureKind::Rejected,
        FailureKind::Transient,
        FailureKind::Uncertain,
        FailureKind::Transient,
    ] {
        let failed = Err(ConnectorError::new(kind, "down"));
        h.connector.find_results.lock().unwrap().push_back(failed);
    }
    h.relay.handle_inline(guest(77, 5, "hi")).await.unwrap();
    for _ in 0..8 {
        assert_eq!(h.connector.sends.lock().unwrap().len(), 1);
        // Ready again: due now, not when its wait runs out.
        back(&h).await;
        h.relay.retry_pending().await.unwrap();
    }
    assert_eq!(*h.connector.finds.lock().unwrap(), 4);
    let posts = guest_posts(&h);
    assert_eq!(posts.len(), 1, "{posts:?}");
    assert!(posts[0].2.starts_with("Couldn't send this to Dot"));
}

fn with_file(message: RemoteMessage, key: &str) -> RemoteMessage {
    let mut message = message;
    message.files.push(RemoteFile {
        key: key.into(),
        locator: key.into(),
        name: Some(format!("{key}.png")),
    });
    message
}

/// Chat, whether it has a file, and text of everything posted outside the
/// owner's DM.
fn guest_files(h: &Harness) -> Vec<(i64, bool, String)> {
    h.inline
        .guest_posts
        .lock()
        .unwrap()
        .iter()
        .map(|(chat, _, post)| (*chat, post.file.is_some(), post.text.clone()))
        .collect()
}

#[tokio::test]
async fn files_go_where_the_answer_goes() {
    for kind in ["dot", "muse", "grok", "plain"] {
        for event in [guest(77, 5, "a chart?"), owner_subthread(77, 5, "a chart?")] {
            let h = harness();
            network(&h, kind);
            h.relay.handle_inline(event).await.unwrap();
            let sends = h.connector.sends.lock().unwrap().clone();
            let asked = sends.last().unwrap().clone();
            let question = format!("remote-sent-{}", sends.len());
            let turn = (kind == "grok").then(|| "t1".to_owned());
            let echo = RemoteMessage {
                speaker: Speaker::Owner,
                client_request_id: Some(asked.request_id),
                reply_to: asked.reply_to.clone(),
                turn: turn.clone(),
                ..agent(&question, &asked.text, "e1")
            };
            remote(&h, echo).await;
            // Muse answers its side chat, the others the question.
            let parent = match kind {
                "grok" => None,
                "muse" => asked.reply_to,
                _ => Some(question),
            };
            let answer = |id: &str, text: &str, revision: &str| RemoteMessage {
                reply_to: parent.clone(),
                turn: turn.clone(),
                ..agent(id, text, revision)
            };
            // Only a file; then text with a file whose download fails once.
            let alone = with_file(answer("a1", "", "r1"), "chart");
            remote(&h, alone.clone()).await;
            remote(&h, alone.clone()).await;
            *h.connector.file_failures.lock().unwrap() = 1;
            let both = with_file(answer("a2", "And the table.", "r1"), "table");
            remote(&h, both.clone()).await;
            let mut late: serde_json::Value =
                serde_json::from_str(&h.store.kv_get(&file_key("a2", "table")).unwrap().unwrap())
                    .unwrap();
            late["next_at"] = 0.into();
            h.store
                .kv_set(&file_key("a2", "table"), &late.to_string())
                .unwrap();
            h.relay.retry_pending().await.unwrap();
            // Read again after a reconnect.
            remote(&h, both.clone()).await;
            // The first one gets a text, the second one more file and one
            // that is gone.
            remote(&h, with_file(answer("a1", "The chart.", "r2"), "chart")).await;
            let more = RemoteMessage {
                revision: "r2".into(),
                ..with_file(with_file(both, "notes"), "gone")
            };
            remote(&h, more.clone()).await;
            remote(&h, more).await;
            assert_eq!(
                guest_files(&h),
                [
                    (77, true, String::new()),
                    (77, false, "And the table.".into()),
                    (77, true, String::new()),
                    (77, false, "The chart.".into()),
                    (77, true, String::new()),
                    (77, false, render::file_unavailable("gone.png", "ChatGPT")),
                ],
                "{kind}"
            );
            assert!(h.inline.posts().is_empty(), "{kind}");
        }
    }
}

fn file_key(remote_id: &str, key: &str) -> String {
    format!("file_retry\u{1f}{remote_id}\u{1f}{key}")
}

/// An answer an older version posted with a note instead of its file.
#[tokio::test]
async fn old_answers_keep_their_note_about_files() {
    let h = harness();
    network(&h, "muse");
    let asked = send_and_echo(&h, owner_subthread(91, 5, "a chart?")).await;
    let answer = RemoteMessage {
        reply_to: Some(asked),
        ..agent("a1", "The chart.", "r1")
    };
    remote(&h, answer.clone()).await;
    let mut reply: serde_json::Value =
        serde_json::from_str(&h.store.kv_get("guest.reply:a1").unwrap().unwrap()).unwrap();
    reply.as_object_mut().unwrap().remove("files");
    h.store
        .kv_set("guest.reply:a1", &reply.to_string())
        .unwrap();
    for text in ["The chart.", "The chart, by month."] {
        let revision = RemoteMessage {
            text: text.into(),
            ..with_file(answer.clone(), "chart")
        };
        remote(&h, revision).await;
    }
    assert_eq!(guest_files(&h), [(91, false, "The chart.".to_owned())]);
    let edits = h.inline.guest_edits.lock().unwrap().clone();
    assert!(
        edits
            .iter()
            .all(|(_, _, text)| text.ends_with("_Files from Dot aren't shared here._")),
        "{edits:?}"
    );
    assert!(h.inline.posts().is_empty());
}

/// A deleted thread refuses every post. The owner's own messages go on.
#[tokio::test]
async fn a_chat_that_refuses_the_agent_does_not_hold_up_the_owner() {
    let h = harness();
    network(&h, "muse");
    let asked = send_and_echo(&h, owner_subthread(91, 5, "a chart?")).await;
    *h.connector.file_failures.lock().unwrap() = 1;
    let answer = RemoteMessage {
        reply_to: Some(asked),
        ..with_file(agent("a1", "", "r1"), "chart")
    };
    remote(&h, answer).await;
    let raw = h.store.kv_get(&file_key("a1", "chart")).unwrap().unwrap();
    let mut late: serde_json::Value = serde_json::from_str(&raw).unwrap();
    late["next_at"] = 0.into();
    h.store
        .kv_set(&file_key("a1", "chart"), &late.to_string())
        .unwrap();

    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "503")));
    h.relay
        .handle_inline(owner_text(10, "in my own chat"))
        .await
        .unwrap();
    h.store.pending_due_by(0).unwrap();
    *h.inline.gone_chat.lock().unwrap() = Some(91);
    h.relay.retry_pending().await.unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty());
    let raw = h.store.kv_get(&file_key("a1", "chart")).unwrap();
    assert_eq!(raw, None, "not tried forever");

    // A server error is no refusal: the file comes later, and nothing waits
    // for it.
    let late = |remote: &str| {
        let key = file_key(remote, "chart");
        let raw = h.store.kv_get(&key).unwrap().unwrap();
        let mut late: serde_json::Value = serde_json::from_str(&raw).unwrap();
        late["next_at"] = 0.into();
        h.store.kv_set(&key, &late.to_string()).unwrap();
    };
    let answer = RemoteMessage {
        reply_to: Some(send_and_echo(&h, owner_subthread(92, 6, "again?")).await),
        ..with_file(agent("a2", "", "r1"), "chart")
    };
    *h.inline.fail_next_post_in.lock().unwrap() = Some(InlineError::new("internal error"));
    remote(&h, answer).await;
    assert!(guest_files(&h).is_empty());
    // Being out of reach doesn't count as an answer.
    for error in [
        InlineError::transient("offline"),
        InlineError::transient("offline"),
        InlineError::new("internal error"),
    ] {
        late("a2");
        *h.inline.fail_next_post_in.lock().unwrap() = Some(error);
        h.relay.retry_pending().await.unwrap();
        assert!(guest_files(&h).is_empty());
    }
    late("a2");
    h.relay.retry_pending().await.unwrap();
    assert_eq!(guest_files(&h), [(92, true, String::new())]);
}

/// The agent answered in the thread itself and notes that in its own app,
/// with a file only that message has.
#[tokio::test]
async fn files_come_through_when_the_agent_answered_with_its_tools() {
    let h = harness();
    network(&h, "muse");
    let asked = send_and_echo(&h, owner_subthread(91, 5, "a chart?")).await;
    h.inline.tool_messages.lock().unwrap().push((91, 50, None));
    let note = |text: &str, revision: &str| RemoteMessage {
        reply_to: Some(asked.clone()),
        ..agent("a1", text, revision)
    };
    remote(&h, note("Replied in Launch", "r1")).await;
    remote(&h, with_file(note("Replied in Launch", "r2"), "chart")).await;
    remote(&h, with_file(note("Replied in Launch.", "r3"), "chart")).await;
    assert_eq!(guest_files(&h), [(91, true, String::new())]);
    assert!(h.inline.guest_edits.lock().unwrap().is_empty());
    assert!(h.inline.posts().is_empty());
}

/// Muse keeps no request id. A send whose reply was lost, or that a crash cut
/// off, is known by the text of its echo.
#[tokio::test]
async fn an_echo_without_an_id_settles_the_owners_send() {
    let h = harness();
    network(&h, "muse");
    let typed = |id: &str, text: &str| RemoteMessage {
        speaker: Speaker::Owner,
        ..agent(id, text, "r1")
    };
    // Said in Muse itself earlier, and again there now: not the echo.
    remote(&h, typed("m1", "ok")).await;
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Uncertain, "502")));
    h.relay.handle_inline(owner_text(9, "ok")).await.unwrap();
    remote(&h, typed("m1", "ok")).await;
    remote(&h, typed("m2", "something else")).await;
    assert_eq!(h.store.pending_sends().unwrap().len(), 1);
    let posts = h.inline.posts().len();

    remote(&h, typed("m3", "ok")).await;
    assert!(h.store.pending_sends().unwrap().is_empty());
    assert_eq!(h.store.inline_for_remote("m3").unwrap(), Some(9));
    assert_eq!(h.inline.posts().len(), posts, "not shown a second time");
    h.relay.retry_pending().await.unwrap();
    assert_eq!(h.connector.sends.lock().unwrap().len(), 1, "sent once");

    // This one surely didn't arrive, so the same words said in Muse are the
    // owner's own.
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "down")));
    h.relay.handle_inline(owner_text(10, "ok")).await.unwrap();
    remote(&h, typed("m4", "ok")).await;
    assert_eq!(
        h.store.pending_sends().unwrap().len(),
        1,
        "still to be sent"
    );

    // Networks that keep the id go by it alone.
    let h = harness();
    network(&h, "dot");
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Uncertain, "502")));
    h.relay.handle_inline(owner_text(9, "ok")).await.unwrap();
    remote(&h, typed("m1", "ok")).await;
    assert_eq!(h.store.pending_sends().unwrap().len(), 1);
}

/// What Inline answers for a deleted chat or one the bot isn't in.
fn chat_gone() -> InlineError {
    InlineError::new("Inline RPC error 5 (status 400): Peer ID is invalid")
}

/// Someone asks in a thread and deletes it before the answer comes.
#[tokio::test]
async fn an_answer_for_a_deleted_thread_holds_up_nobody() {
    let h = harness();
    network(&h, "muse");
    let asked = send_and_echo(&h, owner_subthread(91, 5, "a chart?")).await;
    let other = send_and_echo(&h, owner_subthread(92, 6, "and here?")).await;
    *h.inline.gone_chat.lock().unwrap() = Some(91);
    let gone = RemoteMessage {
        reply_to: Some(asked),
        ..agent("a1", "Here.", "r1")
    };
    remote(&h, gone).await;
    let there = RemoteMessage {
        reply_to: Some(other),
        ..agent("a2", "There.", "r1")
    };
    remote(&h, there).await;
    assert_eq!(guest_posts(&h), [(92, None, "There.".to_owned())]);
    assert!(h.inline.posts().is_empty(), "not the owner's either");
}

/// "Couldn't send" comes when Inline is back, and nothing is asked again.
#[tokio::test]
async fn a_failed_question_is_told_once_inline_works_again() {
    let h = harness();
    network(&h, "muse");
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Rejected, "too long")));
    for error in [
        InlineError::new("internal error"),
        InlineError::transient("offline"),
    ] {
        *h.inline.fail_next_post_in.lock().unwrap() = Some(error);
        h.relay
            .handle_inline(owner_subthread(91, 5, "hi"))
            .await
            .unwrap();
        back(&h).await;
        h.relay.retry_pending().await.unwrap();
    }
    back(&h).await;
    h.relay.retry_pending().await.unwrap();
    let told = guest_posts(&h);
    assert_eq!(told.len(), 1, "{told:?}");
    assert!(told[0].2.starts_with("Couldn't send this"));
    assert_eq!(h.connector.sends.lock().unwrap().len(), 1, "sent once");
}

/// A crash can come before the connector noted the lane it just opened.
#[tokio::test]
async fn lanes_with_an_answer_due_are_followed_again() {
    let h = harness();
    network(&h, "muse");
    send_and_echo(&h, owner_subthread(91, 5, "hi")).await;
    h.connector.followed.lock().unwrap().clear();
    h.relay
        .handle_remote(ConnectorEvent::Health(ConnectorHealth::Ready))
        .await
        .unwrap();
    let root = h.store.kv_get("guest.thread:91").unwrap().unwrap();
    assert_eq!(*h.connector.followed.lock().unwrap(), [root]);
}

/// ChatGPT refuses a request id it knows when the text differs, for good.
#[tokio::test]
async fn a_thread_renamed_before_its_header_arrived_can_still_be_opened() {
    let h = harness();
    network(&h, "dot");
    let ask = |id: i64, title: &str| {
        let mut event = owner_subthread(91, id, "hi");
        if let InlineEvent::Guest { chat_title, .. } = &mut event {
            *chat_title = Some(title.to_owned());
        }
        event
    };
    // Refused the second time, so the next message doesn't wait for it.
    for kind in [
        FailureKind::Uncertain,
        FailureKind::Rejected,
        FailureKind::Uncertain,
    ] {
        h.connector
            .send_results
            .lock()
            .unwrap()
            .push_back(Err(ConnectorError::new(kind, "no")));
    }
    h.relay.handle_inline(ask(5, "New thread")).await.unwrap();
    h.relay
        .handle_remote(ConnectorEvent::Health(ConnectorHealth::Ready))
        .await
        .unwrap();
    h.relay.retry_pending().await.unwrap();
    h.relay.handle_inline(ask(6, "Pricing")).await.unwrap();
    let sends = h.connector.sends.lock().unwrap();
    let ids: Vec<&str> = sends.iter().map(|s| s.request_id.as_str()).collect();
    assert_eq!(ids.len(), 3);
    assert_eq!(ids[0], ids[1], "the same header can't arrive twice");
    assert_ne!(ids[1], ids[2], "another title is another header");
}

/// A question written while an earlier one from the same thread may still be on
/// its way goes after it. Other threads don't wait.
#[tokio::test]
async fn a_later_question_waits_for_the_earlier_one() {
    let h = harness();
    network(&h, "grok");
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Uncertain, "timeout")));
    for event in [
        owner_subthread(91, 5, "first"),
        owner_subthread(91, 6, "second"),
        owner_subthread(92, 5, "elsewhere"),
    ] {
        h.relay.handle_inline(event).await.unwrap();
    }
    let sent = || -> Vec<&str> {
        let sends = h.connector.sends.lock().unwrap();
        let words = ["first", "second", "elsewhere"];
        let word = |text: &str| words.into_iter().find(|word| text.contains(word));
        sends.iter().filter_map(|send| word(&send.text)).collect()
    };
    assert_eq!(sent(), ["first", "elsewhere"]);
    back(&h).await;
    h.relay.retry_pending().await.unwrap();
    assert_eq!(sent(), ["first", "elsewhere", "first", "second"]);
}

/// After a reconnect every thread is listened to again, also one whose answer
/// is still due when the owner has written in the DM since.
#[tokio::test]
async fn a_message_in_the_dm_does_not_make_a_thread_forgotten() {
    let h = harness();
    network(&h, "muse");
    send_and_echo(&h, owner_subthread(91, 5, "a question")).await;
    h.relay
        .handle_inline(owner_text(10, "something else"))
        .await
        .unwrap();
    back(&h).await;
    let root = h.store.kv_get("guest.thread:91").unwrap().unwrap();
    assert_eq!(*h.connector.followed.lock().unwrap(), [root]);
}

/// Muse doesn't tell our request ids, so after a reconnect a message that may
/// have arrived waits a moment for its copy. One that surely didn't goes now.
#[tokio::test]
async fn a_message_that_may_have_arrived_waits_for_its_copy() {
    for (kind, waits) in [
        (FailureKind::Uncertain, true),
        (FailureKind::Transient, false),
    ] {
        let h = harness();
        network(&h, "muse");
        h.connector
            .send_results
            .lock()
            .unwrap()
            .push_back(Err(ConnectorError::new(kind, "closed")));
        h.relay.handle_inline(owner_text(9, "hi")).await.unwrap();
        back(&h).await;
        h.relay.retry_pending().await.unwrap();
        let sends = h.connector.sends.lock().unwrap().len();
        assert_eq!(sends, if waits { 1 } else { 2 }, "{kind:?}");
        if waits {
            // Its copy never came: it goes again.
            h.store
                .defer_send(&correlation_id("bot-1", 9), 1, 0)
                .unwrap();
            h.relay.retry_pending().await.unwrap();
            assert_eq!(h.connector.sends.lock().unwrap().len(), 2);
        }
    }
}

/// Inline won't take a file (a picture too wide, say). That is said once, and
/// neither the owner's own messages nor other answers wait for it.
#[tokio::test]
async fn a_file_inline_never_takes_holds_up_nobody() {
    let h = harness();
    network(&h, "muse");
    let wide = || InlineError::new("api error: PHOTO_INVALID_DIMENSIONS");
    let note = "couldn't be loaded here";
    let due = |remote: &str| {
        let key = file_key(remote, "chart");
        let raw = h.store.kv_get(&key).unwrap().unwrap();
        let mut row: serde_json::Value = serde_json::from_str(&raw).unwrap();
        row["next_at"] = 0.into();
        h.store.kv_set(&key, &row.to_string()).unwrap();
    };
    // In a thread.
    let asked = send_and_echo(&h, owner_subthread(91, 5, "a chart?")).await;
    *h.inline.fail_next_post_in.lock().unwrap() = Some(wide());
    let answer = RemoteMessage {
        reply_to: Some(asked),
        ..with_file(agent("a1", "", "r1"), "chart")
    };
    remote(&h, answer).await;
    for _ in 0..2 {
        due("a1");
        *h.inline.fail_next_post_in.lock().unwrap() = Some(wide());
        h.relay.retry_pending().await.unwrap();
    }
    assert!(guest_posts(&h).is_empty());
    h.relay.retry_pending().await.unwrap();
    let posts = guest_posts(&h);
    assert_eq!(posts.len(), 1, "{posts:?}");
    assert!(posts[0].2.contains(note));

    // In the owner's DM, with a message of theirs waiting behind it.
    *h.inline.fail_next_file_post.lock().unwrap() = true;
    remote(&h, with_file(agent("a2", "", "r1"), "chart")).await;
    h.connector
        .send_results
        .lock()
        .unwrap()
        .push_back(Err(ConnectorError::new(FailureKind::Transient, "503")));
    h.relay
        .handle_inline(owner_text(10, "hello"))
        .await
        .unwrap();
    h.store.pending_due_by(0).unwrap();
    due("a2");
    *h.inline.fail_next_file_post.lock().unwrap() = true;
    h.relay.retry_pending().await.unwrap();
    assert!(h.store.pending_sends().unwrap().is_empty(), "went out");
    due("a2");
    *h.inline.fail_next_file_post.lock().unwrap() = true;
    h.relay.retry_pending().await.unwrap();
    h.relay.retry_pending().await.unwrap();
    let said = h.inline.texts();
    assert_eq!(said.iter().filter(|text| text.contains(note)).count(), 1);
}

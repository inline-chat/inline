//! The account driver over fake links and an in-process bucket server, on a
//! paused clock.

use std::{
    collections::HashSet,
    sync::{Mutex as StdMutex, MutexGuard},
};

use inline_core::testing::{BucketServer, EPOCH, hint_for, update_for};
use inline_sdk::{LinkPeer, LinkRequest};
use tokio::sync::Notify;

use super::*;
use crate::{
    ClientEventDelivery, ClientStore, InMemoryStore, InlineId, MessageContent, MessageMetadata,
    MessageRecord, PendingSyncBatch, SqliteStore, SyncBucketKey, SyncBucketState, SyncState,
    sync::{SyncBucketRepair, SyncWrites, encode_pending_payload, sync_bucket_key},
};
use inline_core::sync::ChatPeer;

const CHAT: BucketKey = BucketKey::Chat(ChatPeer::Chat(10));
const OTHER: BucketKey = BucketKey::Chat(ChatPeer::Chat(11));

/// What a call that is not about sync gets.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
enum Manner {
    #[default]
    Answer,
    /// Takes the call and says nothing.
    Silent,
    /// Neither answers nor pongs: the other side is gone without a word.
    Dead,
}

#[derive(Default)]
struct World {
    server: BucketServer,
    /// Why no link opens.
    down: Option<ClientErrorCategory>,
    opens: usize,
    link: Option<mpsc::UnboundedSender<LinkEvent>>,
    open_calls: HashSet<u64>,
    manner: Manner,
    state_fails: bool,
    /// Methods the server saw, but for sync's own.
    seen: Vec<proto::Method>,
    forgotten: usize,
    fetches: usize,

    applied: Vec<(BucketKey, i64)>,
    repairs: Vec<(SyncBucketKey, i64)>,
    repair_events: Vec<ClientEvent>,
    apply_error: Option<ClientErrorCategory>,
    unknown_people: HashSet<i64>,
    fetched_people: Vec<i64>,
    committed: Vec<ClientEvent>,
    revoked: usize,
}

#[derive(Clone, Default)]
struct Host {
    world: Arc<StdMutex<World>>,
    /// Where a connection attempt reads the session, as the real one does.
    store: Option<Arc<dyn ClientStore>>,
    /// Lets a repair's or a direct chat's fetch end. One permit each.
    gate: Option<Arc<Notify>>,
    account: Option<Account>,
}

impl Host {
    fn world(&self) -> MutexGuard<'_, World> {
        self.world.lock().unwrap()
    }

    fn write(&self, bucket: BucketKey) -> proto::Update {
        self.world().server.write(bucket, EPOCH)
    }

    fn push(&self, updates: Vec<proto::Update>) {
        let link = self.world().link.clone().expect("a link");
        link.send(LinkEvent::Updates(updates)).unwrap();
    }

    /// The link breaks; what it carried may or may not have run.
    fn cut(&self, end: LinkEnd) {
        let mut world = self.world();
        let link = world.link.take().expect("a link");
        link.send(LinkEvent::Closed(end)).unwrap();
        for call in std::mem::take(&mut world.open_calls) {
            let _ = link.send(LinkEvent::Released {
                call,
                transmitted: true,
            });
        }
    }

    /// Takes calls and answers them, until the link is dropped or cut.
    async fn serve(self, mut peer: LinkPeer) {
        while let Some(request) = peer.next().await {
            let mut world = self.world();
            match request {
                LinkRequest::Ping if world.manner == Manner::Dead => {}
                LinkRequest::Ping => {
                    let _ = peer.events.send(LinkEvent::Pong);
                }
                LinkRequest::Forget(call) => {
                    world.forgotten += 1;
                    world.open_calls.remove(&call);
                }
                LinkRequest::Close => {
                    world.link = None;
                    for call in std::mem::take(&mut world.open_calls) {
                        let _ = peer.events.send(LinkEvent::Released {
                            call,
                            transmitted: true,
                        });
                    }
                    return;
                }
                LinkRequest::Send(call, request) => {
                    let method = proto::Method::try_from(request.method).unwrap();
                    let answer = match request.input.unwrap() {
                        proto::rpc_call::Input::GetUpdatesState(input) => {
                            if world.state_fails {
                                Err(proto::RpcError {
                                    code: 500,
                                    ..Default::default()
                                })
                            } else {
                                let (hints, state) =
                                    world.server.updates_state(&input, EPOCH + 100);
                                let _ = peer.events.send(LinkEvent::Updates(hints));
                                Ok(proto::rpc_result::Result::GetUpdatesState(state))
                            }
                        }
                        proto::rpc_call::Input::GetUpdates(input) => {
                            world.fetches += 1;
                            Ok(proto::rpc_result::Result::GetUpdates(
                                world.server.updates(&input),
                            ))
                        }
                        input => {
                            world.seen.push(method);
                            if world.manner == Manner::Silent {
                                world.open_calls.insert(call);
                                continue;
                            }
                            Ok(match input {
                                proto::rpc_call::Input::SendMessage(_) => {
                                    proto::rpc_result::Result::SendMessage(Default::default())
                                }
                                proto::rpc_call::Input::EditMessage(_) => {
                                    proto::rpc_result::Result::EditMessage(Default::default())
                                }
                                _ => proto::rpc_result::Result::GetMe(Default::default()),
                            })
                        }
                    };
                    let answer = answer.map(|result| proto::RpcResult {
                        result: Some(result),
                        ..Default::default()
                    });
                    let _ = peer
                        .events
                        .send(LinkEvent::Answered(call, Box::new(answer)));
                }
            }
        }
    }
}

fn event(update: &proto::Update) -> ClientEvent {
    ClientEvent::MessageDeleted {
        chat_id: InlineId::new(10),
        message_id: InlineId::new(i64::from(update.seq.unwrap_or_default())),
    }
}

fn announced(seqs: &[i64]) -> Vec<ClientEvent> {
    seqs.iter()
        .map(|seq| ClientEvent::MessageDeleted {
            chat_id: InlineId::new(10),
            message_id: InlineId::new(*seq),
        })
        .collect()
}

impl SyncHost for Host {
    fn apply_sync_batch(
        &self,
        updates: Vec<proto::Update>,
        _sidecars: Option<proto::UpdateSidecars>,
    ) -> BoxFuture<'static, BackendResult<Vec<ClientEvent>>> {
        let host = self.clone();
        Box::pin(async move {
            let mut world = host.world();
            if let Some(category) = world.apply_error {
                return Err(BackendError::new(category, "refused"));
            }
            for update in &updates {
                if let Some(key) = inline_core::sync::sequence_of(update) {
                    world.applied.push(key);
                }
            }
            Ok(updates.iter().map(event).collect())
        })
    }

    fn unknown_direct_chats(
        &self,
        updates: &[proto::Update],
    ) -> BoxFuture<'static, BackendResult<Vec<InlineId>>> {
        let world = self.world();
        let unknown = updates
            .iter()
            .filter_map(inline_core::sync::bucket_of)
            .filter_map(|bucket| match bucket {
                BucketKey::Chat(ChatPeer::User(user)) if world.unknown_people.contains(&user) => {
                    Some(InlineId::new(user))
                }
                _ => None,
            })
            .collect();
        Box::pin(async move { Ok(unknown) })
    }

    fn fetch_direct_chat(&self, user_id: InlineId) -> BoxFuture<'static, BackendResult<()>> {
        let host = self.clone();
        Box::pin(async move {
            if let Some(gate) = &host.gate {
                gate.notified().await;
            }
            let mut world = host.world();
            world.fetched_people.push(user_id.get());
            world.unknown_people.remove(&user_id.get());
            Ok(())
        })
    }

    fn direct_chats(&self) -> BoxFuture<'static, BackendResult<Vec<(i64, i64)>>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn repair_bucket(
        &self,
        key: SyncBucketKey,
        target_seq: i64,
        writes: Option<SyncWrites>,
    ) -> BoxFuture<'static, BackendResult<SyncBucketRepair>> {
        let host = self.clone();
        Box::pin(async move {
            if let Some(gate) = &host.gate {
                gate.notified().await;
            }
            let events = {
                let mut world = host.world();
                world.repairs.push((key, target_seq));
                world.repair_events.clone()
            };
            let held = match writes {
                Some(writes) => Some(writes.lock_owned().await),
                None => None,
            };
            Ok(SyncBucketRepair {
                events,
                checkpoint: None,
                held,
            })
        })
    }

    fn events_committed(&self, deliveries: Vec<ClientEventDelivery>) {
        self.world()
            .committed
            .extend(deliveries.into_iter().map(|delivery| delivery.event));
    }
}

impl AccountHost for Host {
    fn open(&self, progress: Progress) -> BoxFuture<'static, Result<RealtimeLink, OpenError>> {
        let host = self.clone();
        Box::pin(async move {
            progress.step();
            if let Some(store) = &host.store {
                store.load_session().await.unwrap();
            }
            let (link, peer) = LinkPeer::pair();
            {
                let mut world = host.world();
                world.opens += 1;
                if let Some(category) = world.down {
                    return Err(OpenError::Failed(BackendError::new(category, "down")));
                }
                world.link = Some(peer.events.clone());
            }
            tokio::spawn(host.serve(peer));
            Ok(link)
        })
    }

    fn revoked(&self) -> BoxFuture<'static, ()> {
        self.world().revoked += 1;
        Box::pin(async {})
    }

    fn bot_event(&self, _event: proto::BotEvent) {}
}

struct Lab {
    store: Arc<dyn ClientStore>,
    host: Host,
    account: Account,
}

impl Lab {
    /// An account that has synced before.
    async fn new() -> Self {
        Self::with(Host::default(), Start::default(), EPOCH - 10).await
    }

    async fn with(host: Host, start: Start, last_sync_date: i64) -> Self {
        let store = Arc::new(InMemoryStore::default());
        store
            .save_sync_state(SyncState { last_sync_date })
            .await
            .unwrap();
        Self::over(store, host, start)
    }

    fn over(store: Arc<dyn ClientStore>, mut host: Host, start: Start) -> Self {
        host.store = Some(store.clone());
        let inner = host.clone();
        let account = Account::start(store.clone(), SyncConfig::default(), start, |handle| Host {
            account: Some(handle),
            ..inner
        });
        host.account = None;
        Self {
            store,
            host,
            account,
        }
    }

    /// Long enough for whatever needs no timer but the shortest.
    async fn rest(&self) {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    async fn cursor(&self, bucket: BucketKey) -> i64 {
        let key = sync_bucket_key(bucket);
        self.store.sync_bucket_state(key).await.unwrap().seq
    }

    async fn call(&self, input: proto::rpc_call::Input) -> CallResult {
        let method = match &input {
            proto::rpc_call::Input::SendMessage(_) => proto::Method::SendMessage,
            proto::rpc_call::Input::EditMessage(_) => proto::Method::EditMessage,
            _ => proto::Method::GetMe,
        };
        self.account.invoke(method, input).await
    }
}

fn read() -> proto::rpc_call::Input {
    proto::rpc_call::Input::GetMe(proto::GetMeInput {})
}

fn change() -> proto::rpc_call::Input {
    proto::rpc_call::Input::EditMessage(proto::EditMessageInput::default())
}

fn send() -> proto::rpc_call::Input {
    proto::rpc_call::Input::SendMessage(proto::SendMessageInput {
        random_id: Some(7),
        ..Default::default()
    })
}

// ---- calls and links ------------------------------------------------------

#[tokio::test(start_paused = true)]
async fn calls_share_one_connection_attempt_and_wait_for_it() {
    let lab = Lab::new().await;
    lab.host.world().down = Some(ClientErrorCategory::Network);
    let calls = async { tokio::join!(lab.call(read()), lab.call(read())) };
    let up = async {
        lab.rest().await;
        assert_eq!(lab.host.world().opens, 1);
        lab.host.world().down = None;
    };
    let ((first, second), ()) = tokio::join!(calls, up);
    assert!(first.is_ok() && second.is_ok());
    assert_eq!(lab.host.world().opens, 2);
}

#[tokio::test(start_paused = true)]
async fn a_call_without_a_connection_gives_up() {
    let lab = Lab::new().await;
    lab.host.world().down = Some(ClientErrorCategory::Network);
    let asked = tokio::time::Instant::now();
    let error = lab.call(change()).await.unwrap_err();
    assert!(matches!(error, RealtimeError::ConnectionClosed));
    assert_eq!(asked.elapsed().as_secs(), OFFLINE_PATIENCE.as_secs());
    let status = lab.account.status();
    let failure = status.borrow().failure.clone().unwrap();
    assert_eq!(failure.message, "down");
    assert!(lab.host.world().opens > 3, "it keeps trying");
}

#[tokio::test(start_paused = true)]
async fn nobody_waits_for_a_connection_that_cannot_come() {
    let lab = Lab::new().await;
    lab.host.world().down = Some(ClientErrorCategory::InvalidInput);
    let asked = tokio::time::Instant::now();
    assert!(lab.call(read()).await.is_err());
    let waited = lab.account.wait_for(|status| status.online).await;
    assert_eq!(
        waited.unwrap_err().category,
        ClientErrorCategory::InvalidInput
    );
    assert!(asked.elapsed() < Duration::from_secs(1));
}

#[tokio::test(start_paused = true)]
async fn a_lost_link_repeats_only_what_is_safe_to_repeat() {
    let lab = Lab::new().await;
    lab.host.world().manner = Manner::Silent;
    let calls = async { tokio::join!(lab.call(read()), lab.call(send()), lab.call(change())) };
    let cut = async {
        lab.rest().await;
        assert_eq!(lab.host.world().seen.len(), 3);
        lab.host.world().manner = Manner::Answer;
        lab.host.cut(LinkEnd::Error);
    };
    let ((read, send, change), ()) = tokio::join!(calls, cut);
    assert!(read.is_ok());
    assert!(send.is_ok());
    assert!(matches!(change, Err(RealtimeError::CommitOutcomeUnknown)));
    assert_eq!(lab.host.world().seen.len(), 5);
}

#[test]
fn deletes_and_reactions_go_again_only_when_their_answer_is_lost() {
    use proto::{Method, rpc_call::Input};
    let changes = [
        (
            Method::DeleteMessages,
            Input::DeleteMessages(Default::default()),
        ),
        (Method::AddReaction, Input::AddReaction(Default::default())),
        (
            Method::DeleteReaction,
            Input::DeleteReaction(Default::default()),
        ),
    ];
    for (method, input) in changes {
        assert_eq!(replay_of(method, &input), Replay::IfLost, "{method:?}");
    }
    // It could undo a newer edit.
    assert_eq!(replay_of(Method::EditMessage, &change()), Replay::Once);
}

#[tokio::test(start_paused = true)]
async fn a_lost_call_waits_no_longer_for_a_connection_than_a_new_one() {
    let lab = Lab::new().await;
    lab.host.world().manner = Manner::Silent;
    let calls = async { tokio::join!(lab.call(read()), lab.call(send())) };
    let cut = async {
        lab.rest().await;
        lab.host.world().down = Some(ClientErrorCategory::Network);
        lab.host.cut(LinkEnd::Error);
        tokio::time::Instant::now()
    };
    let ((read, send), lost) = tokio::join!(calls, cut);
    assert_eq!(lost.elapsed().as_secs(), OFFLINE_PATIENCE.as_secs());
    assert!(matches!(read, Err(RealtimeError::ConnectionClosed)));
    // The server may have run this one.
    assert!(matches!(send, Err(RealtimeError::CommitOutcomeUnknown)));
}

#[tokio::test(start_paused = true)]
async fn stopping_does_not_hide_that_a_change_may_have_run() {
    let lab = Lab::new().await;
    lab.host.world().manner = Manner::Silent;
    let calls = async { tokio::join!(lab.call(read()), lab.call(send())) };
    let stop = async {
        lab.rest().await;
        lab.host.world().down = Some(ClientErrorCategory::Network);
        lab.host.cut(LinkEnd::Error);
        lab.rest().await;
        lab.account.stop();
    };
    let ((read, send), ()) = tokio::join!(calls, stop);
    assert!(matches!(read, Err(RealtimeError::ConnectionClosed)));
    assert!(matches!(send, Err(RealtimeError::CommitOutcomeUnknown)));
}

#[tokio::test(start_paused = true)]
async fn a_caller_that_gives_up_takes_its_call_along() {
    let lab = Lab::new().await;
    lab.host.world().manner = Manner::Silent;
    let gone = tokio::time::timeout(Duration::from_secs(1), lab.call(read())).await;
    assert!(gone.is_err());
    // Noticed with the next event.
    lab.host.world().manner = Manner::Answer;
    lab.call(read()).await.unwrap();
    assert_eq!(lab.host.world().forgotten, 1);
}

#[tokio::test(start_paused = true)]
async fn a_revoked_session_ends_the_account() {
    let lab = Lab::new().await;
    lab.host.world().manner = Manner::Silent;
    let cut = async {
        lab.rest().await;
        lab.host.cut(LinkEnd::Revoked);
    };
    let (answer, ()) = tokio::join!(lab.call(read()), cut);
    assert!(matches!(
        answer,
        Err(RealtimeError::AuthenticationInvalidated)
    ));
    assert_eq!(lab.host.world().revoked, 1);
    let waited = lab.account.wait_for(|_| false).await.unwrap_err();
    assert_eq!(waited.category, ClientErrorCategory::AuthExpired);
    assert!(matches!(
        lab.call(read()).await,
        Err(RealtimeError::AuthenticationInvalidated)
    ));
    assert_eq!(lab.host.world().opens, 1);
}

#[tokio::test(start_paused = true)]
async fn an_account_nobody_holds_ends() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.online).await.unwrap();
    let mut status = lab.account.status();
    drop(lab.account);
    tokio::time::timeout(
        Duration::from_secs(1),
        status.wait_for(|status| status.over),
    )
    .await
    .expect("the account ended")
    .unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_check_finds_a_dead_link() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.online).await.unwrap();
    lab.account.check();
    lab.rest().await;
    assert_eq!(lab.host.world().opens, 1, "a live link stays");

    lab.host.world().manner = Manner::Dead;
    lab.account.check();
    tokio::time::sleep(Duration::from_secs(3)).await;
    lab.host.world().manner = Manner::Answer;
    lab.account.wait_for(|status| status.online).await.unwrap();
    assert_eq!(lab.host.world().opens, 2, "a dead one is replaced");
}

// ---- sync -----------------------------------------------------------------

#[tokio::test(start_paused = true)]
async fn discovery_catches_up_hinted_buckets_and_saves_the_checkpoint() {
    let host = Host::default();
    for _ in 0..3 {
        host.write(CHAT);
    }
    host.write(BucketKey::User);
    let lab = Lab::with(host, Start::default(), EPOCH - 10).await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    assert_eq!(lab.cursor(CHAT).await, 3);
    assert_eq!(lab.cursor(BucketKey::User).await, 1);
    assert_eq!(
        lab.store.sync_state().await.unwrap().last_sync_date,
        EPOCH + 100 - 15
    );
    assert_eq!(lab.host.world().applied.len(), 4);
}

#[tokio::test(start_paused = true)]
async fn contiguous_live_updates_apply_without_a_fetch() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    let fetches = lab.host.world().fetches;
    let updates = vec![lab.host.write(CHAT), lab.host.write(CHAT)];
    lab.host.push(updates);
    lab.rest().await;
    assert_eq!(lab.cursor(CHAT).await, 2);
    assert_eq!(lab.host.world().fetches, fetches);
    assert_eq!(lab.host.world().committed, announced(&[1, 2]));
}

#[tokio::test(start_paused = true)]
async fn an_applied_send_result_moves_the_cursor_without_applying_again() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    let fetches = lab.host.world().fetches;
    let own = lab.host.write(CHAT);
    lab.account.applied(vec![own]);
    lab.rest().await;
    assert_eq!(lab.cursor(CHAT).await, 1);
    assert!(lab.host.world().applied.is_empty(), "not applied twice");
    // The next push is contiguous: no gap grace, no fetch.
    let reply = lab.host.write(CHAT);
    lab.host.push(vec![reply]);
    lab.rest().await;
    assert_eq!(lab.cursor(CHAT).await, 2);
    assert_eq!(lab.host.world().committed, announced(&[2]));
    assert_eq!(lab.host.world().fetches, fetches);
}

#[tokio::test(start_paused = true)]
async fn a_fetched_page_skips_a_send_result_the_host_applied() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    lab.host.write(CHAT);
    // Our send lands at seq 2 while seq 1 is still unseen: a gap.
    let own = lab.host.write(CHAT);
    lab.account.applied(vec![own]);
    lab.rest().await;
    assert_eq!(lab.cursor(CHAT).await, 0);
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(lab.cursor(CHAT).await, 2);
    assert_eq!(lab.host.world().applied, [(CHAT, 1)], "seq 2 was ours");
}

#[tokio::test(start_paused = true)]
async fn a_change_waits_its_turn_and_its_events_go_to_the_caller() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    // Somebody else's update is still on its way when ours returns.
    lab.host.write(CHAT);
    let own = lab.host.write(CHAT);
    let events = lab.account.apply(vec![own]).await;
    assert_eq!(events, announced(&[2]));
    assert_eq!(lab.host.world().applied, [(CHAT, 1), (CHAT, 2)]);
    assert_eq!(lab.host.world().committed, announced(&[1]));
}

#[tokio::test(start_paused = true)]
async fn a_change_that_cannot_be_applied_soon_is_announced_later() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    lab.host.world().apply_error = Some(ClientErrorCategory::Internal);
    let own = lab.host.write(CHAT);
    let asked = tokio::time::Instant::now();
    assert!(lab.account.apply(vec![own]).await.is_empty());
    assert_eq!(asked.elapsed().as_secs(), APPLY_TIMEOUT.as_secs());
    lab.host.world().apply_error = None;
    tokio::time::sleep(Duration::from_secs(60)).await;
    assert_eq!(lab.host.world().committed, announced(&[1]));
}

#[tokio::test(start_paused = true)]
async fn a_hint_fetches_and_history_past_the_limit_is_repaired() {
    let host = Host::default();
    host.world().server.replay_limit = 2;
    let lab = Lab::with(host, Start::default(), EPOCH - 10).await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    for _ in 0..5 {
        lab.host.write(CHAT);
    }
    lab.host.push(vec![hint_for(CHAT, 5)]);
    lab.rest().await;
    assert_eq!(lab.cursor(CHAT).await, 5);
    assert_eq!(lab.host.world().repairs, [(sync_bucket_key(CHAT), 5)]);
}

#[tokio::test(start_paused = true)]
async fn a_chat_being_rebuilt_does_not_hold_up_another() {
    let gate = Arc::new(Notify::new());
    let host = Host {
        gate: Some(gate.clone()),
        ..Default::default()
    };
    host.world().server.replay_limit = 2;
    let lab = Lab::with(host, Start::default(), EPOCH - 10).await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    for _ in 0..5 {
        lab.host.write(CHAT);
    }
    lab.host.push(vec![hint_for(CHAT, 5)]);
    lab.rest().await;
    let update = lab.host.write(OTHER);
    lab.host.push(vec![update]);
    lab.rest().await;
    assert_eq!(lab.cursor(OTHER).await, 1);
    assert_eq!(lab.cursor(CHAT).await, 0);
    gate.notify_one();
    lab.rest().await;
    assert_eq!(lab.cursor(CHAT).await, 5);
}

#[tokio::test(start_paused = true)]
async fn updates_wait_while_the_account_is_rebuilt() {
    let gate = Arc::new(Notify::new());
    let host = Host {
        gate: Some(gate.clone()),
        ..Default::default()
    };
    host.world().server.replay_limit = 2;
    let lab = Lab::with(host, Start::default(), EPOCH - 10).await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    for _ in 0..5 {
        lab.host.write(BucketKey::User);
    }
    lab.host.push(vec![hint_for(BucketKey::User, 5)]);
    lab.rest().await;
    // Newer than the snapshot being fetched, which must not overwrite it.
    let update = lab.host.write(CHAT);
    lab.host.push(vec![update]);
    lab.rest().await;
    assert_eq!(lab.cursor(CHAT).await, 0);
    gate.notify_one();
    lab.rest().await;
    assert_eq!(lab.cursor(BucketKey::User).await, 5);
    assert_eq!(lab.cursor(CHAT).await, 1);
}

#[tokio::test(start_paused = true)]
async fn an_unknown_direct_chat_is_fetched_before_its_update_is_applied() {
    let gate = Arc::new(Notify::new());
    let host = Host {
        gate: Some(gate.clone()),
        ..Default::default()
    };
    host.world().unknown_people.insert(5);
    let lab = Lab::with(host, Start::default(), EPOCH - 10).await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    let direct = BucketKey::Chat(ChatPeer::User(5));
    let updates = vec![lab.host.write(direct), lab.host.write(OTHER)];
    lab.host.push(updates);
    lab.rest().await;
    assert_eq!(lab.host.world().applied, [(OTHER, 1)]);
    gate.notify_one();
    lab.rest().await;
    assert_eq!(lab.host.world().applied, [(OTHER, 1), (direct, 1)]);
    assert_eq!(lab.host.world().fetched_people, [5]);
}

#[tokio::test(start_paused = true)]
async fn a_permanent_apply_failure_rebuilds_the_bucket() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    lab.host.world().apply_error = Some(ClientErrorCategory::ProtocolMismatch);
    let update = lab.host.write(CHAT);
    lab.host.push(vec![update]);
    lab.rest().await;
    assert_eq!(lab.cursor(CHAT).await, 0);
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(lab.cursor(CHAT).await, 1);
    assert_eq!(lab.host.world().repairs.len(), 1);
    assert!(lab.store.pending_sync_batches().await.unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_crash_between_journal_and_cursor_replays_on_start() {
    let host = Host::default();
    let update = host.write(CHAT);
    let store = Arc::new(InMemoryStore::default());
    store
        .save_pending_sync_batch(PendingSyncBatch {
            key: sync_bucket_key(CHAT),
            committed_state: SyncBucketState { seq: 1, date: 1 },
            payload: encode_pending_payload(&[update], None).unwrap(),
        })
        .await
        .unwrap();
    let lab = Lab::over(store, host, Start::default());
    lab.account.wait_for(|status| status.online).await.unwrap();
    assert_eq!(lab.cursor(CHAT).await, 1);
    assert!(lab.store.pending_sync_batches().await.unwrap().is_empty());
    assert_eq!(lab.host.world().applied, [(CHAT, 1)]);
    assert_eq!(lab.host.world().committed, announced(&[1]));
}

#[tokio::test(start_paused = true)]
async fn a_journal_that_cannot_be_replayed_is_fetched_again() {
    let host = Host::default();
    host.write(CHAT);
    host.write(CHAT);
    let store = Arc::new(InMemoryStore::default());
    store
        .save_pending_sync_batch(PendingSyncBatch {
            key: sync_bucket_key(CHAT),
            committed_state: SyncBucketState { seq: 2, date: 1 },
            payload: b"not a journal".to_vec(),
        })
        .await
        .unwrap();
    let lab = Lab::over(store, host, Start::default());
    lab.account.wait_for(|status| status.settled).await.unwrap();
    lab.rest().await;
    assert!(lab.store.pending_sync_batches().await.unwrap().is_empty());
    assert_eq!(lab.cursor(CHAT).await, 2);
}

#[tokio::test(start_paused = true)]
async fn a_start_at_the_current_position_skips_user_history() {
    let host = Host::default();
    for _ in 0..20 {
        host.write(BucketKey::User);
    }
    let start = Start {
        seed_current: true,
        quiet: true,
        ..Default::default()
    };
    let lab = Lab::with(host, start, 0).await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    assert_eq!(lab.cursor(BucketKey::User).await, 20);
    assert!(lab.host.world().applied.is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_quiet_start_takes_history_in_without_a_word() {
    let host = Host::default();
    host.write(CHAT);
    host.write(BucketKey::User);
    let start = Start {
        quiet: true,
        ..Default::default()
    };
    let lab = Lab::with(host, start, 0).await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    assert!(!lab.host.world().applied.is_empty());
    assert!(lab.host.world().committed.is_empty());
    let update = lab.host.write(CHAT);
    let seq = i64::from(update.seq.unwrap());
    lab.host.push(vec![update]);
    tokio::time::sleep(Duration::from_secs(2)).await;
    let news = announced(&[seq]);
    assert!(lab.host.world().committed.ends_with(&news));
}

#[tokio::test(start_paused = true)]
async fn what_arrives_live_during_a_quiet_start_is_news() {
    let host = Host::default();
    host.world().state_fails = true;
    let start = Start {
        quiet: true,
        ..Default::default()
    };
    let lab = Lab::with(host, start, 0).await;
    lab.account.wait_for(|status| status.online).await.unwrap();
    let update = lab.host.write(CHAT);
    lab.host.push(vec![update]);
    lab.rest().await;
    assert!(!lab.account.status().borrow().settled);
    assert_eq!(lab.host.world().committed, announced(&[1]));
    lab.host.world().state_fails = false;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    assert_eq!(lab.host.world().committed, announced(&[1]), "once");
}

#[tokio::test(start_paused = true)]
async fn news_behind_a_chats_history_is_told_without_the_history() {
    let host = Host::default();
    for _ in 0..3 {
        host.write(CHAT);
    }
    host.world().state_fails = true;
    let start = Start {
        quiet: true,
        ..Default::default()
    };
    let lab = Lab::with(host, start, 0).await;
    lab.account.wait_for(|status| status.online).await.unwrap();
    // It cannot be stored before the history it follows, so a page brings it.
    let update = lab.host.write(CHAT);
    lab.host.push(vec![update]);
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!lab.account.status().borrow().settled);
    assert_eq!(lab.cursor(CHAT).await, 4);
    assert_eq!(lab.host.world().committed, announced(&[4]));
}

#[tokio::test(start_paused = true)]
async fn news_in_a_chat_that_is_rebuilt_is_told_without_the_rest() {
    let stored = |id| ClientEvent::MessageStored {
        message: MessageRecord {
            chat_id: InlineId::new(10),
            message_id: InlineId::new(id),
            sender_id: InlineId::new(1),
            timestamp: id,
            is_outgoing: false,
            content: MessageContent::Text { text: "hi".into() },
            reply_to_message_id: None,
            metadata: MessageMetadata::default(),
            transaction: None,
        },
    };
    for edits in [false, true] {
        let host = Host::default();
        for _ in 0..3 {
            host.write(CHAT);
        }
        {
            let mut world = host.world();
            world.state_fails = true;
            world.server.replay_limit = 2;
            world.repair_events = vec![stored(3), stored(4)];
        }
        let start = Start {
            quiet: true,
            ..Default::default()
        };
        let lab = Lab::with(host, start, 0).await;
        lab.account.wait_for(|status| status.online).await.unwrap();
        let mut update = lab.host.write(CHAT);
        if edits && let Some(proto::update::Update::NewMessage(new)) = update.update.take() {
            update.update = Some(proto::update::Update::EditMessage(
                proto::UpdateEditMessage {
                    message: new.message,
                },
            ));
        }
        lab.host.push(vec![update]);
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(!lab.account.status().borrow().settled);
        assert_eq!(lab.host.world().repairs.len(), 1);
        assert_eq!(lab.host.world().committed, [stored(4)]);
    }
}

#[tokio::test(start_paused = true)]
async fn a_server_whose_date_went_back_is_followed() {
    // The server says EPOCH + 100.
    let lab = Lab::with(Host::default(), Start::default(), EPOCH + 5_000).await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    lab.rest().await;
    let saved = lab.store.sync_state().await.unwrap().last_sync_date;
    assert_eq!(saved, EPOCH + 100 - 15, "the next start asks from here");
}

#[tokio::test(start_paused = true)]
async fn a_call_does_not_wait_forever_for_a_store_that_fails() {
    let host = Host::default();
    let update = host.write(CHAT);
    host.world().apply_error = Some(ClientErrorCategory::Internal);
    let store = Arc::new(InMemoryStore::default());
    store
        .save_pending_sync_batch(PendingSyncBatch {
            key: sync_bucket_key(CHAT),
            committed_state: SyncBucketState { seq: 1, date: 1 },
            payload: encode_pending_payload(&[update], None).unwrap(),
        })
        .await
        .unwrap();
    let lab = Lab::over(store, host, Start::default());
    let asked = tokio::time::Instant::now();
    let error = lab.call(read()).await.unwrap_err();
    assert!(matches!(error, RealtimeError::ConnectionClosed));
    assert_eq!(asked.elapsed().as_secs(), OFFLINE_PATIENCE.as_secs());
    assert!(lab.account.status().borrow().failure.is_some());
    // It works once the store does.
    lab.host.world().apply_error = None;
    assert!(lab.call(read()).await.is_ok());
    assert_eq!(lab.cursor(CHAT).await, 1);
}

#[tokio::test(start_paused = true)]
async fn a_failed_discovery_is_retried() {
    let host = Host::default();
    host.world().state_fails = true;
    let lab = Lab::with(host, Start::default(), 0).await;
    lab.account.wait_for(|status| status.online).await.unwrap();
    lab.rest().await;
    assert!(!lab.account.status().borrow().settled);
    lab.host.world().state_fails = false;
    lab.host.write(BucketKey::User);
    lab.account.wait_for(|status| status.settled).await.unwrap();
    assert_eq!(lab.cursor(BucketKey::User).await, 1);
}

#[tokio::test(start_paused = true)]
async fn a_first_start_that_gets_nowhere_says_so() {
    let host = Host::default();
    host.world().state_fails = true;
    let lab = Lab::with(host, Start::default(), 0).await;
    lab.account
        .wait_for(|status| status.settled || status.stalled)
        .await
        .unwrap();
    assert!(lab.account.status().borrow().stalled);
}

#[tokio::test(start_paused = true)]
async fn a_cursor_moved_elsewhere_is_respected() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    let first = lab.host.write(CHAT);
    // Something else committed seq 1 under this account.
    lab.store
        .save_sync_bucket_state(sync_bucket_key(CHAT), SyncBucketState { seq: 1, date: 1 })
        .await
        .unwrap();
    lab.host.write(CHAT);
    lab.host.push(vec![first, hint_for(CHAT, 2)]);
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert_eq!(lab.cursor(CHAT).await, 2);
    assert_eq!(lab.host.world().applied, [(CHAT, 2)]);
}

#[tokio::test(start_paused = true)]
async fn an_account_starts_from_every_stored_cursor() {
    let host = Host::default();
    for _ in 0..3 {
        host.write(CHAT);
    }
    let store = Arc::new(InMemoryStore::default());
    store
        .save_sync_state(SyncState {
            last_sync_date: EPOCH + 90,
        })
        .await
        .unwrap();
    store
        .save_sync_bucket_state(sync_bucket_key(CHAT), SyncBucketState { seq: 2, date: 1 })
        .await
        .unwrap();
    let lab = Lab::over(store, host, Start::default());
    lab.account.wait_for(|status| status.settled).await.unwrap();
    let fetches = lab.host.world().fetches;
    let fourth = lab.host.write(CHAT);
    lab.host.push(vec![update_for(CHAT, 3, EPOCH), fourth]);
    lab.rest().await;
    assert_eq!(lab.cursor(CHAT).await, 4);
    assert_eq!(lab.host.world().fetches, fetches, "no refetch");
}

/// A button press as the server pushes it: numbered in the bot's bucket.
fn press(host: &Host) -> proto::Update {
    let mut update = host.write(BucketKey::User);
    update.update = Some(proto::update::Update::MessageActionInvoked(
        proto::UpdateMessageActionInvoked {
            interaction_id: i64::from(update.seq.unwrap()),
            chat_id: 7,
            message_id: 3,
            actor_user_id: 1600,
            action_id: "open".to_owned(),
            ..Default::default()
        },
    ));
    update
}

#[tokio::test(start_paused = true)]
async fn a_button_press_runs_once_across_a_restart() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    lab.host.push(vec![press(&lab.host)]);
    lab.rest().await;
    assert_eq!(lab.host.world().applied, [(BucketKey::User, 1)]);
    let Lab {
        store,
        host,
        account,
    } = lab;
    drop(account);
    let lab = Lab::over(store, host, Start::default());
    lab.account.wait_for(|status| status.settled).await.unwrap();
    assert_eq!(lab.host.world().applied, [(BucketKey::User, 1)]);
    assert_eq!(lab.cursor(BucketKey::User).await, 1);
}

#[tokio::test(start_paused = true)]
async fn a_button_press_does_not_run_again_with_the_next_update() {
    let lab = Lab::new().await;
    lab.account.wait_for(|status| status.settled).await.unwrap();
    lab.host.push(vec![press(&lab.host)]);
    lab.rest().await;
    lab.host.write(BucketKey::User);
    lab.host.push(vec![hint_for(BucketKey::User, 2)]);
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        lab.host.world().applied,
        [(BucketKey::User, 1), (BucketKey::User, 2)]
    );
}

// ---- waiting for the store ------------------------------------------------

/// Another task's write holds the store for a while.
async fn hold_store(store: &Arc<dyn ClientStore>, time: Duration) {
    store
        .save_pending_sync_batch(PendingSyncBatch {
            key: SyncBucketKey::User,
            committed_state: SyncBucketState::default(),
            payload: Vec::new(),
        })
        .await
        .unwrap();
    let store = store.clone();
    tokio::spawn(async move {
        tokio::time::sleep(time).await;
        store.abandon_sync_batch();
    });
}

/// An account over a store that serves its waiters in order.
async fn over_sqlite() -> Lab {
    let store: Arc<dyn ClientStore> = Arc::new(SqliteStore::open_in_memory().unwrap());
    store
        .save_sync_state(SyncState {
            last_sync_date: EPOCH - 10,
        })
        .await
        .unwrap();
    let lab = Lab::over(store, Host::default(), Start::default());
    lab.account.wait_for(|status| status.settled).await.unwrap();
    lab
}

/// Everything that asks the store for something waits in one queue. Whoever
/// has the next place has to take it, or the account hangs for good.
#[tokio::test(start_paused = true)]
async fn a_connection_and_a_page_that_wait_for_the_store_let_each_other_through() {
    let lab = over_sqlite().await;
    let live = lab.host.write(CHAT);
    // After the last checkpoint, so the next connection is told of it.
    lab.host.world().server.write(OTHER, EPOCH + 200);
    hold_store(&lab.store, Duration::from_millis(60)).await;
    // The first waits to be written, the next connection to read the session.
    lab.host.push(vec![live]);
    lab.host.cut(LinkEnd::Error);
    let caught_up = async {
        while lab.cursor(CHAT).await < 1 || lab.cursor(OTHER).await < 1 {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), caught_up)
        .await
        .expect("catch-up hung");
    let mut applied = lab.host.world().applied.clone();
    applied.sort_unstable();
    assert_eq!(applied, [(CHAT, 1), (OTHER, 1)]);
    tokio::time::timeout(Duration::from_secs(1), lab.store.load_session())
        .await
        .expect("the store stayed locked")
        .unwrap();
}

/// An account that ends while its write waits for the store leaves the next
/// one nothing to repeat and nothing to miss.
#[tokio::test(start_paused = true)]
async fn an_account_that_ends_while_it_waits_for_the_store_is_made_up_once() {
    let lab = over_sqlite().await;
    let live = lab.host.write(CHAT);
    // After the last checkpoint, so the next connection is told of it.
    lab.host.world().server.write(OTHER, EPOCH + 200);
    hold_store(&lab.store, Duration::from_millis(60)).await;
    lab.host.push(vec![live]);
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert!(lab.host.world().applied.is_empty());
    let Lab {
        store,
        host,
        account,
    } = lab;
    drop(account);
    let lab = Lab::over(store, host, Start::default());
    tokio::time::timeout(
        Duration::from_secs(20),
        lab.account.wait_for(|status| status.settled),
    )
    .await
    .expect("the next account hung")
    .unwrap();
    let mut applied = lab.host.world().applied.clone();
    applied.sort_unstable();
    assert_eq!(applied, [(CHAT, 1), (OTHER, 1)]);
    assert_eq!(lab.cursor(CHAT).await, 1);
    assert_eq!(lab.cursor(OTHER).await, 1);
}

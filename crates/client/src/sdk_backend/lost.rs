//! What the account lost while nobody could tell it. A rebuild of the account
//! goes past changes that were never applied, and some of those may have taken
//! chats and spaces away.

use super::*;
use futures_util::{StreamExt, TryStreamExt};

/// Chats asked about at once.
const ASKED_AT_ONCE: usize = 8;

/// What is stored of the account's chats and spaces.
#[derive(Debug)]
pub(super) struct StoredCatalog {
    /// Each chat, with the one it is a reply thread of.
    chats: HashMap<InlineId, Option<InlineId>>,
    spaces: Vec<InlineId>,
}

/// See [`SdkBackend::find_lost`].
#[derive(Debug, Default)]
pub(super) struct Lost {
    chats: Vec<InlineId>,
    spaces: Vec<InlineId>,
}

impl SdkBackend {
    pub(super) async fn stored_catalog(&self) -> BackendResult<StoredCatalog> {
        let every = DialogsRequest {
            limit: Some(u32::MAX),
            cursor: None,
            order: DialogsOrder::StableChatId,
        };
        let stored = self.store.dialogs(every).await;
        let directory = self.store.account_directory().await;
        Ok(StoredCatalog {
            chats: stored
                .map_err(store_error_to_backend)?
                .dialogs
                .iter()
                .map(|dialog| (dialog.chat_id, dialog.parent_chat_id))
                .collect(),
            spaces: directory
                .map_err(store_error_to_backend)?
                .snapshot
                .spaces
                .iter()
                .map(|space| space.space_id)
                .collect(),
        })
    }

    /// Finds the stored chats and spaces that the account cannot reach anymore,
    /// given the server's list, made since, of everything it can.
    ///
    /// That list leaves out reply threads that are hidden from it, and losing a
    /// chat deletes its messages here. So the server is asked about each chat
    /// that is not listed. A reply thread is as reachable as the chat it hangs
    /// from: it is only asked about when that one is lost.
    pub(super) async fn find_lost(
        &self,
        session: &StoredSession,
        stored: StoredCatalog,
        listed: &proto::GetChatsResult,
    ) -> BackendResult<Lost> {
        let root = |chat_id: InlineId| {
            let mut root = chat_id;
            // Bounded, in case parents ever go in a circle.
            for _ in 0..16 {
                match stored.chats.get(&root) {
                    Some(Some(parent)) if stored.chats.contains_key(parent) => root = *parent,
                    _ => break,
                }
            }
            root
        };
        let listed_chats: HashSet<_> = listed.chats.iter().map(|chat| chat.id).collect();
        let (roots, threads): (Vec<_>, Vec<_>) = stored
            .chats
            .keys()
            .copied()
            .filter(|chat_id| !listed_chats.contains(&chat_id.get()))
            .partition(|chat_id| root(*chat_id) == *chat_id);
        let mut chats = self.unreachable(session, roots).await?;
        let orphans = threads
            .into_iter()
            .filter(|chat_id| chats.contains(&root(*chat_id)))
            .collect();
        chats.extend(self.unreachable(session, orphans).await?);

        let listed_spaces: HashSet<_> = listed.spaces.iter().map(|space| space.id).collect();
        let spaces = stored
            .spaces
            .into_iter()
            .filter(|space_id| !listed_spaces.contains(&space_id.get()))
            .collect();
        Ok(Lost { chats, spaces })
    }

    /// Which of these chats the server says are not there for this account. One
    /// that it can only read through a bot it manages is not its own.
    async fn unreachable(
        &self,
        session: &StoredSession,
        chats: Vec<InlineId>,
    ) -> BackendResult<Vec<InlineId>> {
        futures_util::stream::iter(chats)
            .map(|chat_id| async move {
                let peer = crate::SyncBucketPeer::Chat { chat_id };
                let request = proto::GetChatInput {
                    peer_id: Some(input_peer_for_sync_bucket_peer(peer)),
                    include_recent_messages: false,
                };
                match self.call_realtime(session, request).await {
                    Ok(chat) => Ok(chat.read_only_via_bot_user_id.map(|_| chat_id)),
                    Err(error) => match error.category {
                        ClientErrorCategory::NotFound => Ok(Some(chat_id)),
                        // The server cannot tell for this one. It stays, and does
                        // not hold up the account.
                        ClientErrorCategory::Internal
                        | ClientErrorCategory::InvalidInput
                        | ClientErrorCategory::Unsupported => {
                            log::warn!(
                                "could not find out whether an unlisted chat is lost: {}",
                                error.message
                            );
                            Ok(None)
                        }
                        _ => Err(error),
                    },
                }
            })
            .buffer_unordered(ASKED_AT_ONCE)
            .try_filter_map(|lost| async move { Ok(lost) })
            .try_collect()
            .await
    }

    /// Does what the changes that took these away would have done.
    pub(super) async fn forget_lost(
        &self,
        account: InlineId,
        lost: Lost,
    ) -> BackendResult<Vec<ClientEvent>> {
        let mut events = Vec::new();
        for chat_id in lost.chats {
            self.store
                .remove_dialog(chat_id)
                .await
                .map_err(store_error_to_backend)?;
            events.push(ClientEvent::ChatDeleted { chat_id });
        }
        for space_id in lost.spaces {
            self.update_directory_membership(None, space_id, account)
                .await?;
            self.store
                .remove_space_member(space_id, account)
                .await
                .map_err(store_error_to_backend)?;
            events.push(ClientEvent::SpaceMemberChanged {
                space_id,
                user_id: account,
                removed: true,
            });
        }
        Ok(events)
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::*;
    use super::*;
    use crate::{AccountDirectoryState, InMemoryStore};
    use proto::rpc_call::Input;
    use proto::rpc_result::Result as Reply;
    use proto::server_protocol_message::Body;
    use std::sync::Mutex;
    use tokio::net::TcpListener;

    const ME: InlineId = InlineId::new(42);

    /// An account whose server lists some chats, and answers for the others.
    struct Server {
        listed: Vec<i64>,
        spaces: Vec<i64>,
        /// What it says about a chat that it does not list, and the bot that the
        /// account reads it through.
        other: fn(i64) -> Result<Option<i64>, proto::rpc_error::Code>,
        asked: Mutex<Vec<i64>>,
    }

    impl Server {
        fn answer(&self, input: Input) -> Result<Reply, proto::rpc_error::Code> {
            Ok(match input {
                Input::GetUpdatesState(_) => Reply::GetUpdatesState(proto::GetUpdatesStateResult {
                    date: 95,
                    updates_found: Some(true),
                    seq: Some(5),
                }),
                Input::GetChats(_) => Reply::GetChats(proto::GetChatsResult {
                    chats: self.listed.iter().map(|id| chat(*id)).collect(),
                    spaces: self
                        .spaces
                        .iter()
                        .map(|id| proto::Space {
                            id: *id,
                            ..Default::default()
                        })
                        .collect(),
                    ..Default::default()
                }),
                Input::GetMe(_) => Reply::GetMe(proto::GetMeResult {
                    user: Some(proto::User {
                        id: ME.get(),
                        ..Default::default()
                    }),
                }),
                Input::GetUserSettings(_) => Reply::GetUserSettings(proto::GetUserSettingsResult {
                    user_settings: Some(proto::UserSettings::default()),
                }),
                Input::GetChat(input) => {
                    let Some(proto::input_peer::Type::Chat(peer)) =
                        input.peer_id.and_then(|peer| peer.r#type)
                    else {
                        panic!("asked by person");
                    };
                    self.asked.lock().unwrap().push(peer.chat_id);
                    Reply::GetChat(proto::GetChatResult {
                        read_only_via_bot_user_id: (self.other)(peer.chat_id)?,
                        chat: Some(chat(peer.chat_id)),
                        ..Default::default()
                    })
                }
                other => panic!("unexpected request {other:?}"),
            })
        }
    }

    fn chat(id: i64) -> proto::Chat {
        proto::Chat {
            id,
            peer_id: Some(peer_for_sync_bucket_peer(crate::SyncBucketPeer::Chat {
                chat_id: InlineId::new(id),
            })),
            ..Default::default()
        }
    }

    /// Rebuilds an account that has these chats, given with their parents, and
    /// these spaces. Returns the chats it has then, what it was told, and what the
    /// server was asked.
    async fn rebuild(
        store: &InMemoryStore,
        chats: &[(i64, Option<i64>)],
        server: Server,
    ) -> (BackendResult<Vec<ClientEvent>>, Vec<i64>, Vec<i64>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = Arc::new(server);
        let serving = server.clone();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            loop {
                let message = read_any_client_message(&mut ws).await;
                let body = match message.body {
                    Some(proto::client_message::Body::ConnectionInit(_)) => {
                        Body::ConnectionOpen(proto::ConnectionOpen::default())
                    }
                    Some(proto::client_message::Body::RpcCall(proto::RpcCall {
                        input: Some(input),
                        ..
                    })) if !matches!(
                        input,
                        Input::GetUpdates(_)
                            | Input::GetUpdatesState(proto::GetUpdatesStateInput { date: Some(_) })
                    ) =>
                    {
                        match serving.answer(input) {
                            Ok(result) => Body::RpcResult(proto::RpcResult {
                                req_msg_id: message.id,
                                result: Some(result),
                            }),
                            Err(kind) => Body::RpcError(proto::RpcError {
                                req_msg_id: message.id,
                                error_code: kind as i32,
                                code: if kind == proto::rpc_error::Code::InternalError {
                                    500
                                } else {
                                    400
                                },
                                ..Default::default()
                            }),
                        }
                    }
                    _ => {
                        assert!(answer_routine_message(&mut ws, &message).await);
                        continue;
                    }
                };
                let answer = proto::ServerProtocolMessage {
                    id: message.id,
                    body: Some(body),
                };
                send_test_server_message(&mut ws, answer).await;
            }
        });
        store.save_session(connect_session()).await.unwrap();
        for (id, parent) in chats {
            let dialog = DialogRecord {
                parent_chat_id: parent.map(InlineId::new),
                ..DialogRecord::new(InlineId::new(*id))
            };
            store.record_dialog(dialog).await.unwrap();
        }
        let backend = SdkBackend::builder()
            .store(store.clone())
            .realtime_url(format!("ws://{address}/realtime"))
            .without_realtime_handshake()
            .build()
            .unwrap();
        let repair = backend.repair_user_bucket(1).await;
        let left = store
            .dialogs(DialogsRequest {
                limit: Some(u32::MAX),
                cursor: None,
                order: DialogsOrder::StableChatId,
            })
            .await
            .unwrap();
        let mut left: Vec<_> = left.dialogs.iter().map(|d| d.chat_id.get()).collect();
        left.sort_unstable();
        let mut asked = server.asked.lock().unwrap().clone();
        asked.sort_unstable();
        (repair.map(|repair| repair.events), left, asked)
    }

    fn deleted(events: &[ClientEvent]) -> Vec<i64> {
        let mut deleted: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                ClientEvent::ChatDeleted { chat_id } => Some(chat_id.get()),
                _ => None,
            })
            .collect();
        deleted.sort_unstable();
        deleted
    }

    #[tokio::test]
    async fn a_rebuilt_account_loses_the_chats_it_was_removed_from() {
        let server = Server {
            listed: vec![7],
            spaces: Vec::new(),
            other: |chat| match chat {
                // Lost: a chat, one that no longer exists, a reply thread, one in a
                // space it left, and one that only a bot of its is in.
                8 => Err(proto::rpc_error::Code::PeerIdInvalid),
                9 | 81 => Err(proto::rpc_error::Code::ChatIdInvalid),
                13 => Err(proto::rpc_error::Code::SpaceIdInvalid),
                14 => Ok(Some(5)),
                // The server lists no hidden ones, and may be in trouble.
                10 | 82 => Ok(None),
                _ => Err(proto::rpc_error::Code::InternalError),
            },
            asked: Mutex::default(),
        };
        let chats = [
            (7, None),
            (71, Some(7)),
            (711, Some(71)),
            (8, None),
            (81, Some(8)),
            (82, Some(81)),
            (9, None),
            (10, None),
            (101, Some(10)),
            (11, None),
            // Its chat was never seen here.
            (121, Some(12)),
            (13, None),
            (14, None),
        ];
        let (events, left, asked) = rebuild(&InMemoryStore::new(), &chats, server).await;
        assert_eq!(deleted(&events.unwrap()), [8, 9, 13, 14, 81]);
        assert_eq!(left, [7, 10, 11, 71, 82, 101, 121, 711]);
        assert_eq!(
            asked,
            [8, 9, 10, 11, 13, 14, 81, 82, 121],
            "nothing under a reachable chat"
        );
    }

    #[tokio::test]
    async fn a_rebuild_that_cannot_ask_changes_nothing() {
        let server = Server {
            listed: vec![7],
            spaces: Vec::new(),
            other: |_| Err(proto::rpc_error::Code::RateLimit),
            asked: Mutex::default(),
        };
        let store = InMemoryStore::new();
        let (events, left, _) = rebuild(&store, &[(8, None)], server).await;
        assert!(events.is_err(), "it is tried again");
        assert_eq!(left, [8], "and nothing of the list is in yet");
    }

    #[tokio::test]
    async fn a_rebuilt_account_loses_the_spaces_it_left() {
        let store = InMemoryStore::new();
        let mut directory = AccountDirectoryState {
            account_user_id: Some(ME),
            ..Default::default()
        };
        for id in [5, 6] {
            let space = space_record_from_proto(&proto::Space {
                id,
                ..Default::default()
            });
            store.record_space(space.clone()).await.unwrap();
            directory.snapshot.spaces.push(space);
        }
        assert!(store.record_account_directory(0, directory).await.unwrap());
        let server = Server {
            listed: Vec::new(),
            spaces: vec![5],
            other: |_| Ok(None),
            asked: Mutex::default(),
        };
        let (events, _, asked) = rebuild(&store, &[], server).await;
        let removed: Vec<_> = events
            .unwrap()
            .into_iter()
            .filter(|event| matches!(event, ClientEvent::SpaceMemberChanged { .. }))
            .collect();
        assert_eq!(
            removed,
            [ClientEvent::SpaceMemberChanged {
                space_id: InlineId::new(6),
                user_id: ME,
                removed: true,
            }]
        );
        let snapshot = store.account_directory().await.unwrap().snapshot;
        let spaces: Vec<_> = snapshot.spaces.iter().map(|s| s.space_id.get()).collect();
        assert_eq!(spaces, [5]);
        assert_eq!(snapshot.removed_space_ids, [InlineId::new(6)]);
        assert!(asked.is_empty());
    }
}

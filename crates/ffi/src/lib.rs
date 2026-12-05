#![doc = include_str!("../README.md")]
#![warn(missing_docs)]

use std::{
    future::Future,
    path::Path,
    sync::{Arc, Mutex, mpsc},
    thread::JoinHandle,
    time::Duration,
};

use inline_client::{
    AuthContactKind, AuthStartRequest, AuthVerifyRequest, ClientIdentity, ClientStore,
    CreateDmRequest, DeleteMessageRequest, DialogsRequest, EditMessageRequest, EventReliability,
    HistoryRequest, InlineClient, InlineId, LosslessEventDelivery, LosslessEventReceiver, PeerRef,
    ReactRequest, ReadRequest, SdkBackend, SendTextRequest, SqliteStore,
};
use tokio::sync::{broadcast, oneshot};

mod types;

pub use types::{
    Account, ConnectionStatus, CoreConfig, CoreError, CoreEvent, Dialog, DialogKind, DialogList,
    ErrorCategory, LoginChallenge, Message, MessageKind, MessagePage, SendState, SentMessage,
    ServerKey, User,
};

uniffi::setup_scaffolding!();

/// Name of the thread that runs the core. The event sink is called on it.
pub const CORE_THREAD_NAME: &str = "inline-core";

const DATABASE_FILE: &str = "inline.sqlite";
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

/// Receives every event the core commits, in order, on the core thread.
///
/// Return quickly: hop to your own thread or queue before doing work. Never
/// call `shutdown` from inside the callback.
#[uniffi::export(with_foreign)]
pub trait EventSink: Send + Sync {
    /// Called once per event.
    fn on_event(&self, event: CoreEvent);
}

/// One signed-in (or signing-in) Inline account: network, sync and the local
/// database, run on a dedicated thread.
///
/// Readers (`dialogs`, `messages`, `user`) are synchronous and read the local
/// database, so a host can draw its first frame before connecting. Everything
/// that talks to the server is async. Events arrive on the `EventSink`.
#[derive(uniffi::Object)]
pub struct InlineCore {
    handle: tokio::runtime::Handle,
    client: InlineClient,
    store: SqliteStore,
    device_name: Option<String>,
    stop: Mutex<Option<oneshot::Sender<()>>>,
    thread: Mutex<Option<(JoinHandle<()>, mpsc::Receiver<()>)>>,
}

#[uniffi::export]
impl InlineCore {
    /// Opens (or creates) the account database in `config.data_dir` and
    /// starts the core thread. Does not connect: call `resume` when a session
    /// is stored, or sign in with `start_email_login` / `finish_email_login`.
    #[uniffi::constructor]
    pub fn new(config: CoreConfig, sink: Arc<dyn EventSink>) -> Result<Arc<Self>, CoreError> {
        let store = SqliteStore::open(Path::new(&config.data_dir).join(DATABASE_FILE))?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| CoreError::internal(format!("start runtime: {error}")))?;
        let handle = runtime.handle().clone();

        let server_keys = if config.server_keys.is_empty() {
            inline_sdk::inline_protocol_production_public_key_ring()
                .map_err(|error| CoreError::internal(format!("production key ring: {error}")))?
        } else {
            config
                .server_keys
                .into_iter()
                .map(|key| inline_sdk::InlineProtocolPublicKey {
                    modulus: key.modulus,
                    exponent: key.exponent,
                    fingerprint: key.fingerprint,
                })
                .collect()
        };
        let shared_store: Arc<dyn ClientStore> = Arc::new(store.clone());
        let (client, runner) = {
            let _entered = handle.enter();
            let backend = SdkBackend::builder()
                .api_base_url(config.api_base_url)
                .realtime_url(config.realtime_url)
                .identity(ClientIdentity::new(
                    config.client_name,
                    config.client_version,
                ))
                .enable_realtime_handshake()
                .inline_protocol_login(server_keys)
                .device_id(config.device_id)
                .shared_store(shared_store)
                .build()
                .map_err(|error| CoreError::invalid(error.to_string()))?;
            InlineClient::builder().backend(backend).build().split()
        };
        let lossless = client.take_lossless_events();
        let broadcast = client.subscribe();

        let (stop, stopped) = oneshot::channel::<()>();
        let (exited, exit) = mpsc::channel::<()>();
        let thread = std::thread::Builder::new()
            .name(CORE_THREAD_NAME.to_owned())
            .spawn(move || {
                let _exited = ExitSignal(exited);
                runtime.spawn(runner.run());
                runtime.spawn(pump_events(lossless, broadcast, sink));
                runtime.block_on(async {
                    let _ = stopped.await;
                });
                // Dropping the runtime cancels the runner and the pump.
            })
            .map_err(|error| CoreError::internal(format!("start core thread: {error}")))?;

        Ok(Arc::new(Self {
            handle,
            client,
            store,
            device_name: config.device_name,
            stop: Mutex::new(Some(stop)),
            thread: Mutex::new(Some((thread, exit))),
        }))
    }

    /// Current connection status.
    pub fn status(&self) -> ConnectionStatus {
        self.client.status().into()
    }

    /// Reconnects with the session stored in the database.
    pub async fn resume(&self) -> Result<ConnectionStatus, CoreError> {
        let client = self.client.clone();
        let status = self
            .run(async move { client.resume_session().await })
            .await??;
        Ok(status.status.into())
    }

    /// Sends a login code to `email`.
    pub async fn start_email_login(&self, email: String) -> Result<LoginChallenge, CoreError> {
        let client = self.client.clone();
        let device_name = self.device_name.clone();
        let result = self
            .run(async move {
                client
                    .auth_start(AuthStartRequest {
                        contact: email,
                        kind: AuthContactKind::Email,
                        device_name,
                    })
                    .await
            })
            .await??;
        Ok(LoginChallenge {
            existing_user: result.existing_user,
            needs_invite_code: result.needs_invite_code,
            challenge_token: result.challenge_token,
        })
    }

    /// Verifies the code, stores the session and connects.
    pub async fn finish_email_login(
        &self,
        email: String,
        code: String,
        challenge_token: Option<String>,
    ) -> Result<Account, CoreError> {
        let client = self.client.clone();
        let device_name = self.device_name.clone();
        let result = self
            .run(async move {
                client
                    .auth_verify(AuthVerifyRequest {
                        contact: email,
                        kind: AuthContactKind::Email,
                        code,
                        challenge_token,
                        device_name,
                        account_namespace: None,
                    })
                    .await
            })
            .await??;
        Ok(Account {
            user_id: result.user_id.get(),
        })
    }

    /// Signs out and clears the account's local data.
    pub async fn logout(&self) -> Result<(), CoreError> {
        let client = self.client.clone();
        self.run(async move { client.logout().await }).await??;
        Ok(())
    }

    /// Cached chat list, newest activity first. Synchronous.
    pub fn dialogs(&self, limit: u32) -> Result<DialogList, CoreError> {
        let page = self.store.read_dialogs(DialogsRequest {
            limit: Some(limit),
            ..DialogsRequest::default()
        })?;
        Ok(types::dialog_list(page))
    }

    /// Cached messages of a chat, oldest first, ending before
    /// `before_message_id` when given. Synchronous.
    pub fn messages(
        &self,
        chat_id: i64,
        before_message_id: Option<i64>,
        limit: u32,
    ) -> Result<MessagePage, CoreError> {
        let page = self.store.read_history(HistoryRequest {
            chat_id: InlineId::new(chat_id),
            limit: Some(limit),
            before_message_id: before_message_id.map(InlineId::new),
            after_message_id: None,
        })?;
        Ok(types::message_page(page))
    }

    /// One cached user. Synchronous.
    pub fn user(&self, user_id: i64) -> Result<Option<User>, CoreError> {
        Ok(self
            .store
            .read_user(InlineId::new(user_id))?
            .as_ref()
            .map(types::user))
    }

    /// Fetches the chat list from the server and stores it.
    pub async fn refresh_dialogs(&self, limit: u32) -> Result<DialogList, CoreError> {
        let client = self.client.clone();
        let page = self
            .run(async move {
                client
                    .dialogs(DialogsRequest {
                        limit: Some(limit),
                        ..DialogsRequest::default()
                    })
                    .await
            })
            .await??;
        Ok(types::dialog_list(page))
    }

    /// Fetches a page of history from the server and stores it.
    pub async fn load_history(
        &self,
        chat_id: i64,
        before_message_id: Option<i64>,
        limit: u32,
    ) -> Result<MessagePage, CoreError> {
        let client = self.client.clone();
        let page = self
            .run(async move {
                client
                    .history(HistoryRequest {
                        chat_id: InlineId::new(chat_id),
                        limit: Some(limit),
                        before_message_id: before_message_id.map(InlineId::new),
                        after_message_id: None,
                    })
                    .await
            })
            .await??;
        Ok(types::message_page(page))
    }

    /// Opens (or creates) the direct-message chat with `user_id`.
    pub async fn open_direct_chat(&self, user_id: i64) -> Result<i64, CoreError> {
        let client = self.client.clone();
        let chat = self
            .run(async move {
                client
                    .create_dm(CreateDmRequest {
                        user_id: InlineId::new(user_id),
                    })
                    .await
            })
            .await??;
        Ok(chat.chat_id.get())
    }

    /// Sends a text message to a chat. Progress also arrives as
    /// `SendStateChanged` and `MessageStored` events.
    pub async fn send_text(&self, chat_id: i64, text: String) -> Result<SentMessage, CoreError> {
        let client = self.client.clone();
        let mutation = self
            .run(async move {
                client
                    .send_text(SendTextRequest::new(
                        PeerRef::Chat {
                            chat_id: InlineId::new(chat_id),
                        },
                        text,
                    ))
                    .await
            })
            .await??;
        Ok(mutation.into())
    }

    /// Replaces a message's text. The new text also arrives as a
    /// `MessageStored` event.
    pub async fn edit_text(
        &self,
        chat_id: i64,
        message_id: i64,
        text: String,
    ) -> Result<(), CoreError> {
        let client = self.client.clone();
        self.run(async move {
            client
                .edit_message(EditMessageRequest {
                    chat_id: InlineId::new(chat_id),
                    message_id: InlineId::new(message_id),
                    text,
                    entities: Vec::new(),
                    external_id: None,
                    parse_markdown: false,
                })
                .await
        })
        .await??;
        Ok(())
    }

    /// Deletes a message for everyone. Arrives as a `MessageDeleted` event.
    pub async fn delete_message(&self, chat_id: i64, message_id: i64) -> Result<(), CoreError> {
        let client = self.client.clone();
        self.run(async move {
            client
                .delete_message(DeleteMessageRequest {
                    chat_id: InlineId::new(chat_id),
                    message_id: InlineId::new(message_id),
                    external_id: None,
                })
                .await
        })
        .await??;
        Ok(())
    }

    /// Adds or removes one reaction of the signed-in user. Arrives as a
    /// `ReactionChanged` event.
    pub async fn react(
        &self,
        chat_id: i64,
        message_id: i64,
        reaction: String,
        remove: bool,
    ) -> Result<(), CoreError> {
        let client = self.client.clone();
        self.run(async move {
            client
                .react(ReactRequest {
                    chat_id: InlineId::new(chat_id),
                    message_id: InlineId::new(message_id),
                    reaction,
                    remove,
                    external_id: None,
                })
                .await
        })
        .await??;
        Ok(())
    }

    /// Marks a chat read up to `max_message_id`, or to its newest message
    /// when `None`. Arrives as a `ReadStateChanged` event.
    pub async fn mark_read(
        &self,
        chat_id: i64,
        max_message_id: Option<i64>,
    ) -> Result<(), CoreError> {
        let client = self.client.clone();
        self.run(async move {
            client
                .read(ReadRequest {
                    chat_id: InlineId::new(chat_id),
                    max_message_id: max_message_id.map(InlineId::new),
                })
                .await
        })
        .await??;
        Ok(())
    }

    /// Stops the core: closes the connection and ends the core thread.
    /// Later calls fail with `Closed`. Idempotent. Must not be called from the
    /// event sink.
    pub fn shutdown(&self) -> Result<(), CoreError> {
        if std::thread::current().name() == Some(CORE_THREAD_NAME) {
            return Err(CoreError::invalid(
                "shutdown was called on the core thread (from the event sink)",
            ));
        }
        let Some(stop) = self.stop.lock().expect("stop lock").take() else {
            return Ok(());
        };
        let (done, wait) = mpsc::channel();
        let client = self.client.clone();
        self.handle.spawn(async move {
            let _ = client.shutdown().await;
            let _ = done.send(());
        });
        let _ = wait.recv_timeout(SHUTDOWN_TIMEOUT);
        let _ = stop.send(());
        if let Some((thread, exit)) = self.thread.lock().expect("thread lock").take() {
            // A sink blocked on the caller's thread would never return: give
            // up waiting and leave the core thread to finish on its own.
            if exit.recv_timeout(SHUTDOWN_TIMEOUT) != Err(mpsc::RecvTimeoutError::Timeout) {
                let _ = thread.join();
            }
        }
        Ok(())
    }
}

impl InlineCore {
    /// Runs `work` on the core thread and waits for it from any executor
    /// (a Kotlin coroutine, a Swift task).
    async fn run<T: Send + 'static>(
        &self,
        work: impl Future<Output = T> + Send + 'static,
    ) -> Result<T, CoreError> {
        if self.stop.lock().expect("stop lock").is_none() {
            return Err(CoreError::Closed);
        }
        self.handle.spawn(work).await.map_err(|_| CoreError::Closed)
    }
}

impl Drop for InlineCore {
    fn drop(&mut self) {
        // Never join here: the last reference may drop on the core thread.
        if let Some(stop) = self.stop.lock().ok().and_then(|mut stop| stop.take()) {
            let _ = stop.send(());
        }
    }
}

/// Forwards committed events to the host on one task, so the sink sees one
/// order. Lossless events are acknowledged after the sink returns; best-effort
/// ones (typing, presence) come from the broadcast stream.
async fn pump_events(
    mut lossless: Option<LosslessEventReceiver>,
    mut broadcast: broadcast::Receiver<inline_client::ClientEvent>,
    sink: Arc<dyn EventSink>,
) {
    let mut broadcast_open = true;
    loop {
        if lossless.is_none() && !broadcast_open {
            return;
        }
        tokio::select! {
            biased;
            delivery = next_lossless(&mut lossless) => match delivery {
                Some(delivery) => deliver(&*sink, delivery).await,
                None => lossless = None,
            },
            event = broadcast.recv(), if broadcast_open => match event {
                Ok(event) if event.reliability() != EventReliability::Lossless => {
                    sink.on_event(types::event(&event));
                }
                Ok(_) => {}
                // The broadcast also carries copies of lossless events, so a
                // lag mostly drops copies; best-effort losses are acceptable.
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(broadcast::error::RecvError::Closed) => broadcast_open = false,
            },
        }
    }
}

/// Signals when the core thread ends, even by unwinding.
struct ExitSignal(mpsc::Sender<()>);

impl Drop for ExitSignal {
    fn drop(&mut self) {
        let _ = self.0.send(());
    }
}

async fn next_lossless(
    receiver: &mut Option<LosslessEventReceiver>,
) -> Option<LosslessEventDelivery> {
    match receiver {
        Some(receiver) => receiver.recv_delivery().await,
        None => std::future::pending().await,
    }
}

async fn deliver(sink: &dyn EventSink, delivery: LosslessEventDelivery) {
    sink.on_event(types::event(delivery.event()));
    let _ = delivery.ack().await;
}

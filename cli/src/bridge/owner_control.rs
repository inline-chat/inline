//! Narrow owner-authenticated control plane for viewer-owned bridge state.
//!
//! This required connection authorizes session links and keeps owner-scoped
//! dialog/follow state synchronized. It never dispatches provider work or
//! authors bot messages.

use super::*;
use inline_client::{ClientStatus, ClientStore, DialogFollowMode};

/// A change in the owner connection that the service must act on.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum OwnerConnectionEnd {
    /// The event stream or a connect/resume failed authentication without
    /// proof of revocation. The client has stopped listening; verify the
    /// session with a probe, then park or rebuild the connection.
    Suspect,
    /// The client signed out locally; retrying cannot help.
    Revoked,
    /// The client stopped reconnecting for another reason; rebuild it.
    Lost,
}

type OwnerConnectionEnds = tokio::sync::mpsc::UnboundedReceiver<OwnerConnectionEnd>;
type OwnerConnectionEndSender = tokio::sync::mpsc::UnboundedSender<OwnerConnectionEnd>;

/// One owner client and the store it syncs into. `reconnect` swaps both, so
/// every holder of the control keeps working across a rebuilt connection.
struct OwnerLink {
    client: InlineClient,
    store: SqliteStore,
}

pub(super) struct OwnerControl {
    link: std::sync::RwLock<OwnerLink>,
    drain: tokio::sync::Mutex<Option<tokio::task::JoinHandle<()>>>,
    connection_end_tx: OwnerConnectionEndSender,
    connection_end: std::sync::Mutex<Option<OwnerConnectionEnds>>,
}

impl OwnerControl {
    fn new(
        link: OwnerLink,
        drain: Option<tokio::task::JoinHandle<()>>,
        connection_end_tx: OwnerConnectionEndSender,
        connection_end: OwnerConnectionEnds,
    ) -> Self {
        Self {
            link: std::sync::RwLock::new(link),
            drain: tokio::sync::Mutex::new(drain),
            connection_end_tx,
            connection_end: std::sync::Mutex::new(Some(connection_end)),
        }
    }

    /// The owner's own Inline client. Bridges use it to show messages the
    /// owner wrote on another network as sent by the owner.
    pub(super) fn client(&self) -> InlineClient {
        self.link
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .client
            .clone()
    }

    fn store(&self) -> SqliteStore {
        self.link
            .read()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .store
            .clone()
    }

    #[cfg(test)]
    pub(super) fn for_test(client: InlineClient, store: SqliteStore) -> Self {
        let (connection_end_tx, connection_end) = tokio::sync::mpsc::unbounded_channel();
        Self::new(
            OwnerLink { client, store },
            None,
            connection_end_tx,
            connection_end,
        )
    }

    pub(super) async fn connect(
        config: &Config,
        paths: &BridgePaths,
        owner_user_id: i64,
        owner_auth: &AuthCredential,
        start_after_current: bool,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        retry_owner_control_connection(|| {
            Self::connect_once(
                config,
                paths,
                owner_user_id,
                owner_auth,
                start_after_current,
            )
        })
        .await
    }

    async fn connect_once(
        config: &Config,
        paths: &BridgePaths,
        owner_user_id: i64,
        owner_auth: &AuthCredential,
        start_after_current: bool,
    ) -> Result<Self, Box<dyn std::error::Error + Send + Sync>> {
        let (connection_end_tx, connection_end) = tokio::sync::mpsc::unbounded_channel();
        let (link, drain) = Self::open_link(
            config,
            paths,
            owner_user_id,
            owner_auth,
            start_after_current,
            connection_end_tx.clone(),
        )
        .await?;
        Ok(Self::new(
            link,
            Some(drain),
            connection_end_tx,
            connection_end,
        ))
    }

    /// Replaces a connection that stopped receiving with a fresh client on
    /// the same database and sync cursor, as a service restart would, but
    /// without stopping the agents that hold this control. One attempt; the
    /// caller paces retries.
    pub(super) async fn reconnect(
        &self,
        config: &Config,
        paths: &BridgePaths,
        owner_user_id: i64,
        owner_auth: &AuthCredential,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        // Retire the stopped client first: never two owner clients on one store.
        let stale = self.client();
        let _ = tokio::time::timeout(Duration::from_secs(3), stale.shutdown()).await;
        if let Some(drain) = self.drain.lock().await.take() {
            drain.abort();
        }
        let (link, drain) = Self::open_link(
            config,
            paths,
            owner_user_id,
            owner_auth,
            false,
            self.connection_end_tx.clone(),
        )
        .await?;
        *self
            .link
            .write()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = link;
        *self.drain.lock().await = Some(drain);
        Ok(())
    }

    async fn open_link(
        config: &Config,
        paths: &BridgePaths,
        owner_user_id: i64,
        owner_auth: &AuthCredential,
        start_after_current: bool,
        connection_end_tx: OwnerConnectionEndSender,
    ) -> Result<(OwnerLink, tokio::task::JoinHandle<()>), Box<dyn std::error::Error + Send + Sync>>
    {
        let store = SqliteStore::open(&paths.owner_client_db)?;
        let backend = SdkBackend::builder()
            .api_base_url(config.api_base_url.clone())
            .realtime_url(config.realtime_url.clone())
            .identity(ClientIdentity::new(
                "agent-bridge-owner-control",
                env!("CARGO_PKG_VERSION"),
            ))
            .enable_realtime_handshake()
            .store(store.clone())
            .build()?;
        let client = InlineClient::builder().backend(backend).build().spawn();
        let mut events = client.take_lossless_events().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::AlreadyExists,
                "owner control event stream was already claimed",
            )
        })?;
        let mut request = ConnectRequest::new(owner_auth.clone())
            .with_account_namespace(format!("agent-bridge-owner-{owner_user_id}"));
        if start_after_current {
            request = request.start_after_current();
        }
        if let Err(error) = client.connect(request).await {
            // Retire this attempt before retrying; never leave a failed owner
            // client alongside the account's eventual shared connection.
            let _ = tokio::time::timeout(Duration::from_secs(3), client.shutdown()).await;
            return Err(error.into());
        }

        let drain = tokio::spawn(async move {
            while let Some(delivery) = events.recv_delivery().await {
                let end = owner_event_connection_end(delivery.event());
                if let Err(error) = delivery.ack().await {
                    eprintln!(
                        "Owner control event acknowledgement failed: {}",
                        safe_diagnostic(&error.to_string())
                    );
                    // Nothing reads this client's events from here on, so it
                    // would stop syncing in silence: have it rebuilt.
                    let _ = connection_end_tx.send(end.unwrap_or(OwnerConnectionEnd::Lost));
                    break;
                }
                if let Some(end) = end {
                    // Every end stops the client's event receiver.
                    let _ = connection_end_tx.send(end);
                    break;
                }
            }
        });
        Ok((OwnerLink { client, store }, drain))
    }

    /// The single consumer of owner connection changes.
    pub(super) fn take_connection_end_receiver(&self) -> Option<OwnerConnectionEnds> {
        self.connection_end
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
    }

    pub(super) async fn follow_mode(
        &self,
        chat_id: i64,
    ) -> Result<Option<DialogFollowMode>, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .store()
            .dialog(InlineId::new(chat_id))
            .await?
            .and_then(|dialog| dialog.follow_mode))
    }

    pub(super) async fn resolve_owner_dm_chat_id(
        &self,
        bot_user_id: i64,
    ) -> Result<i64, Box<dyn std::error::Error + Send + Sync>> {
        let direct_message = self
            .client()
            .create_dm(inline_client::CreateDmRequest {
                user_id: InlineId::new(bot_user_id),
            })
            .await?;
        if direct_message.chat_id.get() <= 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Inline returned an invalid owner direct message",
            )
            .into());
        }
        Ok(direct_message.chat_id.get())
    }

    pub(super) async fn connect_agent_session(
        &self,
        request: proto::ConnectAgentSessionInput,
    ) -> Result<proto::ConnectAgentSessionResult, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self.client().connect_agent_session(request).await?)
    }

    pub(super) async fn get_agent_session(
        &self,
        request: proto::GetAgentSessionInput,
    ) -> Result<proto::GetAgentSessionResult, Box<dyn std::error::Error + Send + Sync>> {
        Ok(self.client().get_agent_session(request).await?)
    }

    /// Marks everything in a chat read by the owner.
    pub(super) async fn read(
        &self,
        chat_id: i64,
    ) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        Ok(self
            .client()
            .read(inline_client::ReadRequest {
                chat_id: InlineId::new(chat_id),
                max_message_id: None,
            })
            .await?)
    }

    pub(super) async fn shutdown(&self) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
        // A client stuck on its store must not keep the process, and with it
        // the account's lock, from the next one.
        tokio::time::timeout(Duration::from_secs(3), self.client().shutdown()).await??;
        let Some(drain) = self.drain.lock().await.take() else {
            return Ok(());
        };
        match tokio::time::timeout(Duration::from_secs(3), drain).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(error)) => Err(io::Error::other(format!(
                "owner control task failed: {}",
                safe_diagnostic(&error.to_string())
            ))
            .into()),
            Err(_) => Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "owner control task did not stop",
            )
            .into()),
        }
    }
}

pub(super) async fn retry_owner_control_connection<T, F, Fut>(
    mut connect: F,
) -> Result<T, Box<dyn std::error::Error + Send + Sync>>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, Box<dyn std::error::Error + Send + Sync>>>,
{
    let mut failures = 0_u32;
    loop {
        match connect().await {
            Ok(control) => return Ok(control),
            Err(error) => {
                failures += 1;
                if owner_control_error_invalidates_authentication(error.as_ref()) || failures >= 3 {
                    return Err(error);
                }
                eprintln!(
                    "Owner connection failed; retrying before starting agents: {}",
                    safe_diagnostic(&error.to_string())
                );
                tokio::time::sleep(provider_restart_delay(failures)).await;
            }
        }
    }
}

/// Only an explicit server revocation (see the table in `backoff.rs`). A
/// bare 401/403 or `AuthRequired` is verified or retried instead.
pub(super) fn owner_control_error_invalidates_authentication(
    error: &(dyn std::error::Error + 'static),
) -> bool {
    matches!(
        error.downcast_ref::<ClientRequestError>(),
        Some(ClientRequestError::Backend(backend))
            if classify_backend_error(backend) == FailureClass::NeedsSetup
    )
}

fn owner_event_connection_end(event: &ClientEvent) -> Option<OwnerConnectionEnd> {
    match event {
        // Set only by the event stream or connect/resume (not by ordinary
        // request failures), possibly for a recoverable rejection; the client
        // stops receiving either way, and the service verifies before acting.
        ClientEvent::StatusChanged {
            status: ClientStatus::AuthExpired,
            ..
        } => Some(OwnerConnectionEnd::Suspect),
        ClientEvent::StatusChanged {
            status: ClientStatus::LoggedOut,
            ..
        } => Some(OwnerConnectionEnd::Revoked),
        // The client stops reconnecting here without proof of revocation.
        ClientEvent::StatusChanged {
            status: ClientStatus::AuthRequired,
            ..
        } => Some(OwnerConnectionEnd::Lost),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_client::BackendError;

    #[tokio::test]
    async fn seeded_owner_requires_a_real_handshake_before_becoming_ready() {
        let directory = tempfile::tempdir().unwrap();
        let paths = BridgePaths::from_root(
            directory.path().to_path_buf(),
            directory.path().join("unused-inline"),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            drop(stream);
        });
        let config = Config {
            api_base_url: format!("http://{address}/v1"),
            realtime_url: format!("ws://{address}/realtime"),
            data_dir: directory.path().to_path_buf(),
            secrets_path: directory.path().join("unused-auth"),
            state_path: directory.path().join("unused-state"),
            release_manifest_url: None,
            release_install_url: None,
        };
        let auth = AuthCredential::AccessToken {
            token: AuthToken::try_new("synthetic-loopback-owner").unwrap(),
        };
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            OwnerControl::connect_once(&config, &paths, 42, &auth, false),
        )
        .await
        .expect("closed loopback handshake must finish");
        let connected = result.is_ok();
        if let Ok(control) = result {
            let _ = control.shutdown().await;
        }
        server.abort();
        let _ = server.await;
        assert!(
            !connected,
            "an already-seeded owner cannot become ready offline"
        );
    }

    #[tokio::test]
    async fn a_failed_owner_reconnect_retires_the_stopped_client_and_keeps_ends_wired() {
        let directory = tempfile::tempdir().unwrap();
        let paths = BridgePaths::from_root(
            directory.path().to_path_buf(),
            directory.path().join("unused-inline"),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                drop(stream);
            }
        });
        let config = Config {
            api_base_url: format!("http://{address}/v1"),
            realtime_url: format!("ws://{address}/realtime"),
            data_dir: directory.path().to_path_buf(),
            secrets_path: directory.path().join("unused-auth"),
            state_path: directory.path().join("unused-state"),
            release_manifest_url: None,
            release_install_url: None,
        };
        let auth = AuthCredential::AccessToken {
            token: AuthToken::try_new("synthetic-loopback-owner").unwrap(),
        };
        let stopped = InlineClient::builder()
            .backend(inline_client::InMemoryBackend::new())
            .build()
            .spawn();
        stopped
            .connect(ConnectRequest::new(auth.clone()))
            .await
            .unwrap();
        let control =
            OwnerControl::for_test(stopped.clone(), SqliteStore::open_in_memory().unwrap());
        let mut ends = control.take_connection_end_receiver().unwrap();

        // Offline: each attempt fails on its own and can be retried.
        for _ in 0..2 {
            let attempt = tokio::time::timeout(
                Duration::from_secs(10),
                control.reconnect(&config, &paths, 42, &auth),
            )
            .await
            .expect("an offline reconnect attempt must finish");
            assert!(attempt.is_err());
        }
        assert!(
            stopped
                .create_dm(inline_client::CreateDmRequest {
                    user_id: InlineId::new(7),
                })
                .await
                .is_err(),
            "the stopped client is retired before a new one is built"
        );
        // A rebuilt connection reports its end to the same receiver.
        control
            .connection_end_tx
            .send(OwnerConnectionEnd::Lost)
            .unwrap();
        assert_eq!(ends.recv().await, Some(OwnerConnectionEnd::Lost));
        server.abort();
        let _ = server.await;
    }

    /// A bridge that never ends keeps the account's lock, and every next one
    /// waits behind it.
    #[tokio::test(start_paused = true)]
    async fn a_store_that_never_answers_does_not_keep_the_bridge_running() {
        let store = SqliteStore::open_in_memory().unwrap();
        // A sync step that never ends holds the store.
        store
            .save_pending_sync_batch(inline_client::PendingSyncBatch {
                key: inline_client::SyncBucketKey::User,
                committed_state: inline_client::SyncBucketState::default(),
                payload: Vec::new(),
            })
            .await
            .unwrap();
        let backend = SdkBackend::builder().store(store.clone()).build().unwrap();
        let client = InlineClient::builder().backend(backend).build().spawn();
        let control = OwnerControl::for_test(client, store);
        let stopped = tokio::time::timeout(Duration::from_secs(10), control.shutdown()).await;
        assert!(
            stopped
                .expect("the owner connection's stop never ended")
                .is_err()
        );
    }

    #[tokio::test]
    async fn owner_startup_recovers_transient_failure_without_a_service_restart() {
        let mut attempts = 0;
        let connected = retry_owner_control_connection(|| {
            attempts += 1;
            let attempt = attempts;
            async move {
                if attempt == 1 {
                    Err(ClientRequestError::Backend(BackendError::new(
                        ClientErrorCategory::Network,
                        "synthetic initial timeout",
                    ))
                    .into())
                } else {
                    Ok("connected owner")
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(attempts, 2);
        assert_eq!(connected, "connected owner");
    }

    #[tokio::test]
    async fn owner_startup_does_not_retry_revoked_authority() {
        for category in [
            ClientErrorCategory::AuthExpired,
            ClientErrorCategory::ReloginRequired,
        ] {
            let mut attempts = 0;
            let result: Result<(), _> = retry_owner_control_connection(|| {
                attempts += 1;
                async move {
                    Err(ClientRequestError::Backend(
                        BackendError::new(category, "revoked").with_session_invalidated(),
                    )
                    .into())
                }
            })
            .await;
            assert_eq!(attempts, 1);
            assert!(owner_control_error_invalidates_authentication(
                result.unwrap_err().as_ref()
            ));
        }
    }

    #[tokio::test]
    async fn owner_startup_exhaustion_returns_failure_instead_of_missing_control() {
        let mut attempts = 0;
        let result: Result<(), _> = retry_owner_control_connection(|| {
            attempts += 1;
            async {
                Err(ClientRequestError::Backend(BackendError::new(
                    ClientErrorCategory::Network,
                    "synthetic persistent timeout",
                ))
                .into())
            }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(attempts, 3);
    }

    #[test]
    fn owner_control_classifies_terminal_authentication_failures() {
        for category in [
            ClientErrorCategory::AuthExpired,
            ClientErrorCategory::ReloginRequired,
        ] {
            let error = ClientRequestError::Backend(
                BackendError::new(category, "redacted").with_session_invalidated(),
            );
            assert!(owner_control_error_invalidates_authentication(&error));
            // A bare 401/403 is not proof of revocation.
            let denied = ClientRequestError::Backend(BackendError::new(category, "redacted"));
            assert!(!owner_control_error_invalidates_authentication(&denied));
        }

        for category in [
            ClientErrorCategory::AuthRequired,
            ClientErrorCategory::Network,
            ClientErrorCategory::RateLimited,
            ClientErrorCategory::ProtocolMismatch,
        ] {
            let error = ClientRequestError::Backend(BackendError::new(category, "redacted"));
            assert!(!owner_control_error_invalidates_authentication(&error));
        }
    }

    #[test]
    fn owner_control_only_stops_for_terminal_authentication_status() {
        assert_eq!(
            owner_event_connection_end(&ClientEvent::StatusChanged {
                status: ClientStatus::AuthExpired,
                failure: None,
            }),
            Some(OwnerConnectionEnd::Suspect)
        );
        assert_eq!(
            owner_event_connection_end(&ClientEvent::StatusChanged {
                status: ClientStatus::LoggedOut,
                failure: None,
            }),
            Some(OwnerConnectionEnd::Revoked)
        );
        assert_eq!(
            owner_event_connection_end(&ClientEvent::StatusChanged {
                status: ClientStatus::AuthRequired,
                failure: None,
            }),
            Some(OwnerConnectionEnd::Lost)
        );

        assert_eq!(
            owner_event_connection_end(&ClientEvent::StatusChanged {
                status: ClientStatus::Reconnecting,
                failure: None,
            }),
            None
        );
    }
}

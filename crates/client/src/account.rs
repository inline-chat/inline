//! One signed-in account: its connection, its calls and its updates.
//!
//! The decisions live in [`inline_core::client::Core`], a pure state machine.
//! This module runs it: one task owns the core and the link, opens links,
//! moves calls and updates between them, and hands writes to a store worker
//! ([`crate::sync::SyncStore`]). Nothing here waits for a call, a write or a
//! reconnection while another event could be handled.
//!
//! An [`Account`] lives from sign-in (or start) until sign-out. It reconnects
//! by itself; nobody else opens connections.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use futures_util::future::BoxFuture;
use inline_core::{
    calls::{CallId, Class, Outcome, Replay},
    client::{Answer, CallOptions, Config, Core, Input, Output, WaitEnd, WaitId},
    link::{self, Attempt, Close},
    sync::{BucketKey, OpId, Problem, StoreOp, StoreResult},
};
use inline_sdk::{
    LinkEnd, LinkEvent, RealtimeError, RealtimeLink, RpcChannel, proto, rejected_before_execution,
    rpc_method_is_read_only, rpc_result_from_answer,
};
use inline_session::{Instant, OsRng};
use tokio::{
    sync::{mpsc, oneshot, watch},
    task::AbortHandle,
};

use crate::{
    BackendError, BackendResult, ClientErrorCategory, ClientEvent, ClientStore, SyncConfig,
    sync::{Claims, SyncHost, SyncStore},
};

/// Longest a call may take, connected or not.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// A call that could not be sent fails after this long without a connection:
/// long enough for a server restart, short enough for somebody waiting.
const OFFLINE_PATIENCE: Duration = Duration::from_secs(15);
/// Longest a change's caller waits until its own updates are stored.
const APPLY_TIMEOUT: Duration = Duration::from_secs(5);
/// Unsequenced updates (typing, presence) that may wait for the store. Past
/// this they are dropped: they are stale by then.
const MAX_WAITING_DIRECT_WRITES: usize = 1_024;
/// A problem that repeats within this long is logged at debug level.
const PROBLEM_WARN_EVERY: Duration = Duration::from_secs(60);
/// Being offline this long is no longer just a bad moment.
const OFFLINE_WARN_AFTER: Duration = Duration::from_secs(60);

/// What the account needs from its owner, beside [`SyncHost`].
pub(crate) trait AccountHost: SyncHost {
    /// Opens an authenticated link with the stored credentials, reporting each
    /// completed step to `progress`.
    fn open(&self, progress: Progress) -> BoxFuture<'static, Result<RealtimeLink, OpenError>>;

    /// The server revoked the account's session: forget the account.
    fn revoked(&self) -> BoxFuture<'static, ()>;

    /// The server pushed a bot event.
    fn bot_event(&self, event: proto::BotEvent);
}

/// Why a link could not be opened.
#[derive(Debug)]
pub(crate) enum OpenError {
    /// The account's session is gone for good.
    Revoked,
    /// There is no account to connect with any more.
    SignedOut,
    /// Anything another attempt may get past.
    Failed(BackendError),
}

/// Tells the account that an attempt is getting somewhere, so a slow one is
/// not mistaken for a dead one.
#[derive(Clone, Debug)]
pub(crate) struct Progress(Attempt, mpsc::UnboundedSender<(Attempt, Opening)>);

impl Progress {
    pub(crate) fn step(&self) {
        let _ = self.1.send((self.0, Opening::Step));
    }
}

#[derive(Debug)]
enum Opening {
    Step,
    Done(Box<Result<RealtimeLink, OpenError>>),
}

/// How an account starts.
#[derive(Debug, Default)]
pub(crate) struct Start {
    /// A link that is already open.
    pub(crate) link: Option<RealtimeLink>,
    /// Start the user bucket at the server's current position instead of
    /// replaying it.
    pub(crate) seed_current: bool,
    /// Announce nothing until the first catch-up is done.
    pub(crate) quiet: bool,
}

/// The state worth telling.
#[derive(Clone, Debug, Default)]
pub(crate) struct AccountStatus {
    /// Whether calls can be sent.
    pub(crate) online: bool,
    /// Why not, once an attempt or a link failed.
    pub(crate) failure: Option<BackendError>,
    /// Whether missed updates are still being fetched.
    pub(crate) catching_up: bool,
    /// How many attempts and links failed so far.
    pub(crate) failures: u64,
    /// Whether the first catch-up is done.
    pub(crate) settled: bool,
    /// Whether catching up stopped short of that. It is still retried.
    pub(crate) stalled: bool,
    /// Whether the server revoked the session.
    pub(crate) revoked: bool,
    /// Whether the account is over: nothing will ever happen again.
    pub(crate) over: bool,
}

impl AccountStatus {
    /// How long somebody waits for a connection. Not at all for one that no
    /// further attempt can bring.
    fn patience(&self) -> Duration {
        use ClientErrorCategory as C;
        match &self.failure {
            Some(failure) if matches!(failure.category, C::InvalidInput | C::Unsupported) => {
                Duration::ZERO
            }
            _ => OFFLINE_PATIENCE,
        }
    }
}

enum Command {
    Call {
        method: proto::Method,
        input: Box<proto::rpc_call::Input>,
        reply: oneshot::Sender<CallResult>,
    },
    Updates(Vec<proto::Update>),
    Apply {
        updates: Vec<proto::Update>,
        done: oneshot::Sender<WaitEnd>,
    },
    DirectChat {
        chat_id: i64,
        user_id: i64,
    },
    Check,
    Stop,
}

type CallResult = Result<proto::rpc_result::Result, RealtimeError>;

#[derive(Clone)]
enum Commands {
    Strong(mpsc::UnboundedSender<Command>),
    /// The account's own handle: it must not keep itself alive.
    Weak(mpsc::WeakUnboundedSender<Command>),
}

/// A handle to a running account. The account stops when the last handle
/// outside it is gone.
#[derive(Clone)]
pub(crate) struct Account {
    commands: Commands,
    status: watch::Receiver<AccountStatus>,
    claims: Arc<Claims>,
}

impl std::fmt::Debug for Account {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Account")
            .field("status", &*self.status.borrow())
            .finish_non_exhaustive()
    }
}

impl Account {
    /// Starts an account. `host` gets a handle for its own calls.
    pub(crate) fn start<H: AccountHost>(
        store: Arc<dyn ClientStore>,
        config: SyncConfig,
        start: Start,
        host: impl FnOnce(Account) -> H,
    ) -> Self {
        let (command_tx, commands) = mpsc::unbounded_channel();
        let (status_tx, status) = watch::channel(AccountStatus::default());
        let claims = Arc::new(Claims::default());
        let inner = Self {
            commands: Commands::Weak(command_tx.downgrade()),
            status: status.clone(),
            claims: claims.clone(),
        };
        let host = host(inner);
        let sync = Arc::new(SyncStore::new(
            store,
            host.clone(),
            claims.clone(),
            start.quiet,
        ));
        tokio::spawn(run(host, sync, config, start, commands, status_tx));
        Self {
            commands: Commands::Strong(command_tx),
            status,
            claims,
        }
    }

    /// Whether this is the account's own handle.
    pub(crate) fn is_inner(&self) -> bool {
        matches!(self.commands, Commands::Weak(_))
    }

    fn command(&self, command: Command) -> bool {
        match &self.commands {
            Commands::Strong(commands) => commands.send(command).is_ok(),
            Commands::Weak(commands) => commands
                .upgrade()
                .is_some_and(|commands| commands.send(command).is_ok()),
        }
    }

    /// Runs one call. It waits for the connection if there is none, and
    /// survives its loss as far as repeating it is safe.
    pub(crate) async fn invoke(
        &self,
        method: proto::Method,
        input: proto::rpc_call::Input,
    ) -> CallResult {
        let (reply, answer) = oneshot::channel();
        let sent = self.command(Command::Call {
            method,
            input: Box::new(input),
            reply,
        });
        if sent && let Ok(result) = answer.await {
            return result;
        }
        Err(if self.status.borrow().revoked {
            RealtimeError::AuthenticationInvalidated
        } else {
            RealtimeError::ConnectionClosed
        })
    }

    /// Applies the updates a change returned, in their place among all others,
    /// and returns the events they caused. Those events are the caller's to
    /// announce. Gives up waiting after a while; the updates still arrive.
    pub(crate) async fn apply(&self, updates: Vec<proto::Update>) -> Vec<ClientEvent> {
        let claim = self.claims.announce(&updates);
        let (done, end) = oneshot::channel();
        if self.command(Command::Apply { updates, done }) {
            let _ = end.await;
        }
        claim.events()
    }

    /// Moves the cursors past updates the caller has stored and announced.
    pub(crate) fn applied(&self, updates: Vec<proto::Update>) {
        let updates = self.claims.applied(updates);
        if !updates.is_empty() {
            self.command(Command::Updates(updates));
        }
    }

    /// This chat is a direct message with this user.
    pub(crate) fn direct_chat(&self, chat_id: i64, user_id: i64) {
        self.command(Command::DirectChat { chat_id, user_id });
    }

    /// Finds out soon whether the connection still works.
    pub(crate) fn check(&self) {
        self.command(Command::Check);
    }

    /// Ends the account. Calls in flight fail.
    pub(crate) fn stop(&self) {
        self.command(Command::Stop);
    }

    /// The state now, and whenever it changes.
    pub(crate) fn status(&self) -> watch::Receiver<AccountStatus> {
        self.status.clone()
    }

    /// Waits until `done` holds. Fails when the account ends or stays without
    /// a connection.
    pub(crate) async fn wait_for(
        &self,
        done: impl Fn(&AccountStatus) -> bool,
    ) -> BackendResult<()> {
        let mut status = self.status.clone();
        let mut offline_since = None;
        loop {
            {
                let status = status.borrow_and_update();
                if status.revoked {
                    return Err(revoked_error());
                }
                if status.over {
                    return Err(stopped_error());
                }
                if done(&status) {
                    return Ok(());
                }
                offline_since = (!status.online)
                    .then(|| offline_since.unwrap_or_else(tokio::time::Instant::now));
            }
            let patience = offline_since.map(|since| since + status.borrow().patience());
            tokio::select! {
                changed = status.changed() => if changed.is_err() {
                    return Err(stopped_error());
                },
                () = sleep_until(patience) => {
                    return Err(status.borrow().failure.clone().unwrap_or_else(|| {
                        BackendError::new(ClientErrorCategory::Timeout, "no realtime connection")
                    }));
                }
            }
        }
    }
}

impl RpcChannel for Account {
    async fn invoke_rpc(&self, method: proto::Method, input: proto::rpc_call::Input) -> CallResult {
        self.invoke(method, input).await
    }
}

/// The server ended the account's session.
pub(crate) fn revoked_error() -> BackendError {
    BackendError::new(
        ClientErrorCategory::AuthExpired,
        "Inline session was revoked",
    )
}

fn stopped_error() -> BackendError {
    BackendError::new(ClientErrorCategory::AuthRequired, "source account changed")
}

/// What may happen to a call whose answer was lost.
fn replay_of(method: proto::Method, input: &proto::rpc_call::Input) -> Replay {
    match input {
        _ if rpc_method_is_read_only(method) => Replay::Read,
        // The server keeps one message per random ID.
        proto::rpc_call::Input::SendMessage(send) if send.random_id.is_some() => Replay::Safe,
        // A second time these find nothing left to change.
        proto::rpc_call::Input::DeleteMessages(_)
        | proto::rpc_call::Input::AddReaction(_)
        | proto::rpc_call::Input::DeleteReaction(_) => Replay::IfLost,
        _ => Replay::Once,
    }
}

// ---- the task -------------------------------------------------------------

struct Asked {
    method: proto::Method,
    reply: oneshot::Sender<CallResult>,
    /// Since when it waits to be sent, for the first time or again.
    waiting: Option<tokio::time::Instant>,
    /// An earlier connection sent it and brought no answer.
    was_sent: bool,
}

struct Driver<H> {
    host: H,
    core: Core,
    origin: tokio::time::Instant,
    deadline: Option<tokio::time::Instant>,

    first: Option<RealtimeLink>,
    opening: Option<(Attempt, Option<AbortHandle>)>,
    link: Option<(Attempt, RealtimeLink)>,
    /// A link that ended or was given up; it still has calls to release.
    closing: Option<RealtimeLink>,
    /// Calls the link would not take: it was over, and has yet to say so.
    not_taken: Vec<CallId>,

    calls: HashMap<CallId, Asked>,
    waits: HashMap<WaitId, oneshot::Sender<WaitEnd>>,

    openings: mpsc::UnboundedSender<(Attempt, Opening)>,
    jobs: mpsc::UnboundedSender<Job>,
    direct_writes: Arc<AtomicUsize>,
    refused_writes: Vec<OpId>,
    sync: Arc<SyncStore<H>>,

    status: AccountStatus,
    status_tx: watch::Sender<AccountStatus>,
    warned: HashMap<String, tokio::time::Instant>,
    /// What the server last said to a request of sync that it did not serve.
    sync_refusal: Option<String>,
    /// Since when connecting fails, and whether that was told.
    offline: Option<(tokio::time::Instant, bool)>,
}

async fn run<H: AccountHost>(
    host: H,
    sync: Arc<SyncStore<H>>,
    config: SyncConfig,
    start: Start,
    mut commands: mpsc::UnboundedReceiver<Command>,
    status_tx: watch::Sender<AccountStatus>,
) {
    // Nothing happens before the store says where the account left off.
    let mut early: VecDeque<(tokio::time::Instant, Command)> = VecDeque::new();
    let restored = loop {
        let error = match sync.restore().await {
            Ok(restored) => break restored,
            Err(error) => error,
        };
        log::error!("could not restore Inline sync state: {}", error.message);
        status_tx.send_modify(|status| status.failure = Some(error));
        let retry = tokio::time::sleep(Duration::from_secs(5));
        tokio::pin!(retry);
        loop {
            // Nobody waits for the store longer than for a connection.
            let given_up = early
                .iter()
                .position(|(_, command)| matches!(command, Command::Call { .. }))
                .map(|index| (index, early[index].0 + OFFLINE_PATIENCE));
            tokio::select! {
                command = commands.recv() => match command {
                    None | Some(Command::Stop) => return over(&status_tx, false),
                    Some(command) => early.push_back((tokio::time::Instant::now(), command)),
                },
                () = sleep_until(given_up.map(|(_, at)| at)) => {
                    if let Some((_, Command::Call { reply, .. })) =
                        given_up.and_then(|(index, _)| early.remove(index))
                    {
                        let _ = reply.send(Err(RealtimeError::ConnectionClosed));
                    }
                }
                () = &mut retry => break,
            }
        }
    };

    let (openings, mut opened) = mpsc::unbounded_channel();
    let (jobs, job_rx) = mpsc::unbounded_channel();
    let (stored_tx, mut stored) = mpsc::unbounded_channel();
    let direct_writes = Arc::new(AtomicUsize::new(0));
    tokio::spawn(run_store(
        sync.clone(),
        job_rx,
        stored_tx,
        direct_writes.clone(),
    ));
    let mut driver = Driver {
        host,
        core: Core::new(
            Config {
                sync: config.engine(),
                ..Config::default()
            },
            restored.state,
            Instant::ZERO,
            Box::new(OsRng),
        ),
        origin: tokio::time::Instant::now(),
        deadline: None,
        first: start.link,
        opening: None,
        link: None,
        closing: None,
        not_taken: Vec::new(),
        calls: HashMap::new(),
        waits: HashMap::new(),
        openings,
        jobs,
        direct_writes,
        refused_writes: Vec::new(),
        sync,
        status: AccountStatus::default(),
        status_tx,
        warned: HashMap::new(),
        sync_refusal: None,
        offline: None,
    };
    if start.seed_current {
        driver.core.seed_current(Instant::ZERO);
    }
    for (bucket, through) in restored.fetch_again {
        // Nobody waits for it.
        driver.core.reach(Instant::ZERO, bucket, through, None);
    }
    driver.input(Input::SignedIn(true));
    for (_, command) in early {
        driver.command(command);
    }

    loop {
        driver.pump().await;
        if driver.status.over {
            break;
        }
        tokio::select! {
            biased;
            event = next_event(&mut driver.link) => driver.link_event(event),
            Some((attempt, opening)) = opened.recv() => driver.opening(attempt, opening),
            Some((op, result)) = stored.recv() => driver.input(Input::Stored(op, result)),
            command = commands.recv() => match command {
                None | Some(Command::Stop) => break,
                Some(command) => driver.command(command),
            },
            () = sleep_until(driver.deadline) => driver.timeout(),
        }
    }
    driver.end().await;
}

async fn next_event(link: &mut Option<(Attempt, RealtimeLink)>) -> Option<LinkEvent> {
    match link {
        Some((_, link)) => link.next().await,
        None => std::future::pending().await,
    }
}

async fn sleep_until(at: Option<tokio::time::Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

fn over(status: &watch::Sender<AccountStatus>, revoked: bool) {
    status.send_modify(|status| {
        status.online = false;
        status.revoked = revoked;
        status.over = true;
    });
}

impl<H: AccountHost> Driver<H> {
    fn now(&self) -> Instant {
        Instant::from_millis(self.origin.elapsed().as_millis() as u64)
    }

    fn input(&mut self, input: Input) {
        self.core.handle_input(self.now(), input);
    }

    fn command(&mut self, command: Command) {
        let now = self.now();
        match command {
            Command::Call {
                method,
                input,
                reply,
            } => {
                let options = CallOptions {
                    class: Class::Direct,
                    replay: replay_of(method, &input),
                    timeout: Some(CALL_TIMEOUT),
                };
                let request = proto::RpcCall {
                    method: method as i32,
                    input: Some(*input),
                };
                let call = self.core.call(now, request, options);
                self.calls.insert(
                    call,
                    Asked {
                        method,
                        reply,
                        waiting: Some(tokio::time::Instant::now()),
                        was_sent: false,
                    },
                );
            }
            Command::Updates(updates) => self.input(Input::Updates(updates)),
            Command::Apply { updates, done } => {
                let wait = self.core.apply(now, updates, Some(APPLY_TIMEOUT));
                self.waits.insert(wait, done);
            }
            Command::DirectChat { chat_id, user_id } => {
                self.core.direct_chat(now, chat_id, user_id);
            }
            Command::Check => self.input(Input::Wake),
            // The loop ends on it.
            Command::Stop => {}
        }
    }

    fn timeout(&mut self) {
        self.input(Input::Timeout);
        if self.status.online {
            return;
        }
        let now = tokio::time::Instant::now();
        let patience = self.status.patience();
        let tired: Vec<CallId> = self
            .calls
            .iter()
            .filter(|(_, asked)| asked.waiting.is_some_and(|since| since + patience <= now))
            .map(|(call, _)| *call)
            .collect();
        for call in tired {
            self.core.cancel_call(self.now(), call);
        }
    }

    // ---- what the core wants ----------------------------------------------

    /// Does everything the core asks for. Returns when it waits for the next
    /// event.
    async fn pump(&mut self) {
        loop {
            // A caller that gave up drops its receiver.
            let gone: Vec<CallId> = self
                .calls
                .iter()
                .filter(|(_, asked)| asked.reply.is_closed())
                .map(|(call, _)| *call)
                .collect();
            for call in gone {
                self.core.cancel_call(self.now(), call);
            }
            let deadline = loop {
                match self.core.poll_output() {
                    Output::Timeout(deadline) => break deadline,
                    output => self.output(output),
                }
            };
            for op in std::mem::take(&mut self.refused_writes) {
                self.input(Input::Stored(op, StoreResult::Failed { permanent: false }));
            }
            if let Some(link) = self.closing.take() {
                self.let_go(link).await;
            } else {
                self.plan(deadline);
                return;
            }
        }
    }

    fn plan(&mut self, deadline: Option<Instant>) {
        let core = deadline.map(|at| self.origin + Duration::from_millis(at.as_millis()));
        let patience = self.status.patience();
        let patience = (!self.status.online)
            .then(|| {
                self.calls
                    .values()
                    .filter_map(|asked| Some(asked.waiting? + patience))
                    .min()
            })
            .flatten();
        self.deadline = [core, patience].into_iter().flatten().min();
    }

    fn output(&mut self, output: Output) {
        match output {
            Output::Open(attempt) => self.open(attempt),
            Output::Close(attempt, why) => {
                log::debug!("closing Inline link {attempt:?}: {why:?}");
                if let Some((opening, task)) = self.opening.take_if(|(at, _)| *at == attempt) {
                    debug_assert_eq!(opening, attempt);
                    if let Some(task) = task {
                        task.abort();
                    }
                    self.failed(BackendError::new(
                        ClientErrorCategory::Timeout,
                        "realtime connection timed out",
                    ));
                }
                if let Some((_, link)) = self.link.take_if(|(at, _)| *at == attempt) {
                    self.closing = Some(link);
                    self.failed(BackendError::new(
                        ClientErrorCategory::Network,
                        "realtime connection was lost",
                    ));
                }
            }
            Output::Ping(_) => {
                if let Some((_, link)) = &self.link {
                    link.handle().ping();
                }
            }
            Output::Send(call, request) => {
                if let Some(asked) = self.calls.get_mut(&call) {
                    asked.waiting = None;
                }
                let taken = self
                    .link
                    .as_ref()
                    .is_some_and(|(_, link)| link.handle().send(call.0, request));
                if !taken {
                    self.not_taken.push(call);
                }
            }
            Output::Forget(call) => {
                self.not_taken.retain(|kept| *kept != call);
                if let Some((_, link)) = &self.link {
                    link.handle().forget(call.0);
                }
            }
            Output::Finished(call, outcome) => self.finished(call, outcome),
            Output::Store(op, write) => self.store(op, write),
            Output::Reached(wait, end) => {
                if let Some(done) = self.waits.remove(&wait) {
                    let _ = done.send(end);
                }
            }
            Output::Status(status) => {
                self.status.online = status.link == link::Status::Online;
                if self.status.online {
                    self.status.failure = None;
                    self.offline = None;
                }
                let caught_up = self.status.online && !status.catching_up;
                if caught_up && self.core.last_sync_date() > 0 {
                    self.status.settled = true;
                    self.sync.announce_from_now_on();
                }
                self.status.stalled = caught_up && self.status.catching_up && !self.status.settled;
                self.status.catching_up = status.catching_up;
                self.status_tx.send_replace(self.status.clone());
            }
            Output::Problem { bucket, problem } => self.problem(bucket, problem),
            // Sends are not queued here yet.
            Output::Prepare(_) | Output::Apply(..) | Output::Unsent(_) | Output::Settled(..) => {
                debug_assert!(false, "nothing was submitted");
            }
            Output::Timeout(_) => {}
        }
    }

    fn store(&mut self, op: OpId, write: StoreOp) {
        if matches!(write, StoreOp::ApplyDirect { .. }) {
            if self.direct_writes.load(Ordering::Relaxed) >= MAX_WAITING_DIRECT_WRITES {
                self.refused_writes.push(op);
                return;
            }
            self.direct_writes.fetch_add(1, Ordering::Relaxed);
        }
        let _ = self.jobs.send(Job::Write(op, Box::new(write)));
    }

    fn finished(&mut self, call: CallId, outcome: Outcome<Answer>) {
        let Some(asked) = self.calls.remove(&call) else {
            return;
        };
        let changes = !rpc_method_is_read_only(asked.method);
        let _ = asked.reply.send(match outcome {
            Outcome::Answered(answer) => rpc_result_from_answer(asked.method, answer),
            Outcome::Unknown => Err(RealtimeError::CommitOutcomeUnknown),
            Outcome::Expired { sent: true } | Outcome::Cancelled { sent: true } if changes => {
                Err(RealtimeError::CommitOutcomeUnknown)
            }
            Outcome::Expired { .. } => Err(RealtimeError::Timeout {
                operation: "rpc",
                timeout: CALL_TIMEOUT,
            }),
            Outcome::Refused | Outcome::Unsent | Outcome::Full => Err(rejected_before_execution()),
            Outcome::Cancelled { .. } => Err(RealtimeError::ConnectionClosed),
        });
    }

    fn problem(&mut self, bucket: Option<BucketKey>, problem: Problem) {
        let mut text = format!("Inline sync problem bucket={bucket:?}: {problem:?}");
        let refusal = self.sync_refusal.take();
        if problem == Problem::RequestFailed
            && let Some(refusal) = refusal
        {
            text += &format!(" ({refusal})");
        }
        let now = tokio::time::Instant::now();
        if self
            .warned
            .get(&text)
            .is_some_and(|at| now.duration_since(*at) < PROBLEM_WARN_EVERY)
        {
            log::debug!("{text}");
            return;
        }
        log::warn!("{text}");
        if self.warned.len() >= 32 {
            self.warned.clear();
        }
        self.warned.insert(text, now);
    }

    // ---- links ------------------------------------------------------------

    fn open(&mut self, attempt: Attempt) {
        if let Some(link) = self.first.take() {
            self.opening = Some((attempt, None));
            let _ = self
                .openings
                .send((attempt, Opening::Done(Box::new(Ok(link)))));
            return;
        }
        let openings = self.openings.clone();
        let opening = self.host.open(Progress(attempt, openings.clone()));
        let task = tokio::spawn(async move {
            let result = opening.await;
            let _ = openings.send((attempt, Opening::Done(Box::new(result))));
        });
        self.opening = Some((attempt, Some(task.abort_handle())));
    }

    fn opening(&mut self, attempt: Attempt, opening: Opening) {
        if self.opening.as_ref().is_none_or(|(at, _)| *at != attempt) {
            return;
        }
        let result = match opening {
            Opening::Step => return self.input(Input::Progress(attempt)),
            Opening::Done(result) => *result,
        };
        self.opening = None;
        match result {
            Ok(link) => {
                self.link = Some((attempt, link));
                self.input(Input::Ready {
                    attempt,
                    // The server runs calls side by side.
                    ordered: false,
                });
            }
            Err(OpenError::Failed(error)) => {
                let close = if error.category == ClientErrorCategory::RateLimited {
                    Close::Server(TRY_AGAIN_LATER)
                } else {
                    Close::Error
                };
                self.failed(error);
                self.input(Input::Closed(attempt, close));
            }
            Err(OpenError::Revoked) => self.revoked(),
            Err(OpenError::SignedOut) => self.status.over = true,
        }
    }

    fn failed(&mut self, error: BackendError) {
        log::info!("Inline connection failed: {}", error.message);
        let (since, told) = self
            .offline
            .get_or_insert_with(|| (tokio::time::Instant::now(), false));
        if !*told && since.elapsed() >= OFFLINE_WARN_AFTER {
            *told = true;
            log::warn!(
                "Inline cannot connect for {} s: {}",
                since.elapsed().as_secs(),
                error.message
            );
        }
        self.status.online = false;
        self.status.failures += 1;
        self.status.failure = Some(error);
        self.status_tx.send_replace(self.status.clone());
    }

    fn revoked(&mut self) {
        self.status.revoked = true;
        self.status.over = true;
    }

    fn link_event(&mut self, event: Option<LinkEvent>) {
        let Some((attempt, _)) = &self.link else {
            return;
        };
        let attempt = *attempt;
        match event {
            Some(LinkEvent::Heard) => self.input(Input::Heard(attempt)),
            Some(LinkEvent::Progress) => self.input(Input::Progress(attempt)),
            Some(LinkEvent::Pong) => self.input(Input::Pong(attempt)),
            Some(LinkEvent::Updates(updates)) => {
                self.sync.heard(&updates);
                self.input(Input::Updates(updates));
            }
            Some(LinkEvent::Bot(event)) => {
                // Behind the updates that came before it.
                let _ = self.jobs.send(Job::Bot(event));
            }
            Some(LinkEvent::Grid(_)) => {}
            Some(LinkEvent::Closed(end)) => self.closed(attempt, end),
            None => self.closed(attempt, LinkEnd::Error),
            Some(event) => self.call_event(event),
        }
    }

    fn closed(&mut self, attempt: Attempt, end: LinkEnd) {
        self.closing = self.link.take().map(|(_, link)| link);
        let close = match end {
            LinkEnd::Revoked => return self.revoked(),
            LinkEnd::KeyLost | LinkEnd::KeyAged => Close::KeyLost,
            LinkEnd::Server(code) => Close::Server(code),
            LinkEnd::Error | LinkEnd::Requested => Close::Error,
        };
        self.failed(BackendError::new(
            ClientErrorCategory::Network,
            "realtime connection closed",
        ));
        self.input(Input::Closed(attempt, close));
    }

    fn call_event(&mut self, event: LinkEvent) {
        match event {
            LinkEvent::Acked(call) => self.input(Input::Acked(CallId(call))),
            LinkEvent::Answered(call, answer) => {
                if let Err(error) = &*answer
                    && !self.calls.contains_key(&CallId(call))
                {
                    self.sync_refusal = Some(format!("{:?} {}", error.error_code(), error.code));
                }
                self.input(Input::Answered(CallId(call), *answer));
            }
            LinkEvent::Refused(call) => {
                self.waits_again(CallId(call));
                self.input(Input::Refused(CallId(call)));
            }
            LinkEvent::Released { call, transmitted } => self.released(CallId(call), transmitted),
            _ => {}
        }
    }

    fn released(&mut self, call: CallId, transmitted: bool) {
        if let Some(asked) = self.calls.get_mut(&call) {
            asked.was_sent |= transmitted;
        }
        self.waits_again(call);
        self.input(Input::Released { call, transmitted });
    }

    fn waits_again(&mut self, call: CallId) {
        if let Some(asked) = self.calls.get_mut(&call) {
            asked.waiting = Some(tokio::time::Instant::now());
        }
    }

    /// Hears a link out: it releases its calls and falls silent at once.
    async fn let_go(&mut self, mut link: RealtimeLink) {
        link.handle().close();
        while let Some(event) = link.next().await {
            self.call_event(event);
        }
        for call in std::mem::take(&mut self.not_taken) {
            self.released(call, false);
        }
    }

    // ---- the end ----------------------------------------------------------

    async fn end(mut self) {
        if let Some((_, Some(task))) = self.opening.take() {
            task.abort();
        }
        let revoked = self.status.revoked;
        if revoked {
            self.host.revoked().await;
        }
        over(&self.status_tx, revoked);
        for (_, asked) in self.calls.drain() {
            let _ = asked.reply.send(Err(if revoked {
                RealtimeError::AuthenticationInvalidated
            } else if (asked.was_sent || asked.waiting.is_none())
                && !rpc_method_is_read_only(asked.method)
            {
                RealtimeError::CommitOutcomeUnknown
            } else {
                RealtimeError::ConnectionClosed
            }));
        }
    }
}

/// WebSocket close code of an overloaded server.
const TRY_AGAIN_LATER: u16 = 1013;

// ---- the store worker -----------------------------------------------------

enum Job {
    Write(OpId, Box<StoreOp>),
    Bot(Box<proto::BotEvent>),
}

/// Commits writes in order. Only what needs the network first steps aside: the
/// core never has two writes of one bucket open, so nothing overtakes it there.
async fn run_store<H: AccountHost>(
    sync: Arc<SyncStore<H>>,
    mut jobs: mpsc::UnboundedReceiver<Job>,
    stored: mpsc::UnboundedSender<(OpId, StoreResult)>,
    direct_writes: Arc<AtomicUsize>,
) {
    while let Some(job) = jobs.recv().await {
        let (op, write) = match job {
            Job::Write(op, write) => (op, *write),
            Job::Bot(event) => {
                sync.host().bot_event(*event);
                continue;
            }
        };
        if stored.is_closed() {
            return;
        }
        let direct = matches!(write, StoreOp::ApplyDirect { .. });
        if sync.needs_network(&write).await {
            let (sync, stored, direct_writes) =
                (sync.clone(), stored.clone(), direct_writes.clone());
            tokio::spawn(async move {
                let result = sync.execute(write).await;
                if direct {
                    direct_writes.fetch_sub(1, Ordering::Relaxed);
                }
                let _ = stored.send((op, result));
            });
        } else {
            let result = sync.execute(write).await;
            if direct {
                direct_writes.fetch_sub(1, Ordering::Relaxed);
            }
            let _ = stored.send((op, result));
        }
    }
}

#[cfg(test)]
mod tests;

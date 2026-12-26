//! Several clients write at once against a real server while their connections
//! are cut or frozen, clients are killed and the server restarts. At the end
//! every client's stored copy must equal the server's.
//!
//! `cargo run -p inline-client --example soak -- <origin> <codes-dir> <work-dir> [seconds] [seed]`
//!
//! `<codes-dir>` is where a development server writes its sign-in codes
//! (`bun run verify up`: `.verify/outbox/codes`). With `SOAK_RESTART` set, that
//! command runs twice along the way and must bring the server back.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use inline_client::*;
use inline_sdk::InlineProtocolPublicKey;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

type Failure = Box<dyn std::error::Error + Send + Sync>;

struct Dice(u64);

impl Dice {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, limit: u64) -> u64 {
        self.next() % limit
    }
}

// The road between a client and the server.

#[derive(Clone, Copy, Default)]
struct Weather {
    /// Counts up to end every connection there is.
    cuts: u64,
    frozen: bool,
    refusing: bool,
}

struct Road {
    port: u16,
    weather: watch::Sender<Weather>,
}

impl Road {
    async fn new(server: String) -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let (weather, now) = watch::channel(Weather::default());
        tokio::spawn(async move {
            while let Ok((near, _)) = listener.accept().await {
                if now.borrow().refusing {
                    continue;
                }
                let (server, weather) = (server.clone(), now.clone());
                tokio::spawn(async move {
                    let Ok(far) = TcpStream::connect(server).await else {
                        return;
                    };
                    let cuts = weather.borrow().cuts;
                    let (near_in, near_out) = near.into_split();
                    let (far_in, far_out) = far.into_split();
                    tokio::select! {
                        () = carry(near_in, far_out, weather.clone(), cuts) => {}
                        () = carry(far_in, near_out, weather, cuts) => {}
                    }
                });
            }
        });
        Ok(Self { port, weather })
    }
}

/// Moves bytes one way until the connection is cut. What was read by then is
/// delivered in half, like a real cut would.
async fn carry(
    mut from: impl AsyncReadExt + Unpin,
    mut to: impl AsyncWriteExt + Unpin,
    mut weather: watch::Receiver<Weather>,
    cuts: u64,
) {
    let mut bytes = vec![0; 16 * 1024];
    loop {
        let read = tokio::select! {
            read = from.read(&mut bytes) => read.unwrap_or(0),
            _ = weather.wait_for(|now| now.cuts != cuts) => return,
        };
        if read == 0 {
            return;
        }
        let Ok(now) = weather
            .wait_for(|now| !now.frozen || now.cuts != cuts)
            .await
            .map(|now| *now)
        else {
            return;
        };
        let cut = now.cuts != cuts;
        let sent = if cut { read / 2 } else { read };
        if to.write_all(&bytes[..sent]).await.is_err() || cut {
            return;
        }
    }
}

// One installed app: its store outlives the process that uses it.

#[derive(Default)]
struct Seen {
    /// When each text of a message was announced.
    stored: HashMap<(InlineId, String), Vec<Instant>>,
    deleted: HashSet<InlineId>,
    last: Option<Instant>,
}

struct Running {
    client: InlineClient,
    runtime: Option<tokio::runtime::Runtime>,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

struct App {
    name: &'static str,
    folder: PathBuf,
    /// The permanent-key protocol, or a bearer token if there are none.
    keys: Vec<InlineProtocolPublicKey>,
    road: Road,
    origin: String,
    seen: Arc<Mutex<Seen>>,
    running: Mutex<Option<Running>>,
}

impl App {
    fn store(&self) -> SqliteStore {
        SqliteStore::open(self.folder.join("account.db")).expect("the store opens")
    }

    fn start(&self) -> InlineClient {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .expect("a runtime");
        let _inside = runtime.enter();
        let mut backend = SdkBackend::builder()
            .api_base_url(format!("{}/v1", self.origin))
            .realtime_url(format!("ws://127.0.0.1:{}/realtime", self.road.port))
            .identity(ClientIdentity::new("inline-soak", "0.1"))
            .enable_realtime_handshake()
            .device_id(format!("soak-{}", self.name))
            .store(self.store());
        if !self.keys.is_empty() {
            backend = backend.inline_protocol_login(self.keys.clone());
        }
        let backend = backend.build().expect("a backend");
        let client = InlineClient::builder().backend(backend).build().spawn();
        let mut events = client.take_lossless_events().expect("the event stream");
        let seen = self.seen.clone();
        runtime.spawn(async move {
            while let Some(delivery) = events.recv_delivery().await {
                {
                    let mut seen = seen.lock().unwrap();
                    match delivery.event() {
                        ClientEvent::MessageStored { message } => {
                            let key = (message.message_id, text(message));
                            seen.stored.entry(key).or_default().push(Instant::now());
                            seen.last = Some(Instant::now());
                        }
                        ClientEvent::MessageDeleted { message_id, .. } => {
                            seen.deleted.insert(*message_id);
                            seen.last = Some(Instant::now());
                        }
                        _ => {}
                    }
                }
                let _ = delivery.ack().await;
            }
        });
        drop(_inside);
        *self.running.lock().unwrap() = Some(Running {
            client: client.clone(),
            runtime: Some(runtime),
        });
        client
    }

    fn client(&self) -> InlineClient {
        let running = self.running.lock().unwrap();
        running.as_ref().expect("the app runs").client.clone()
    }

    /// Ends the process without a word, and starts it again.
    async fn kill(&self) {
        // Writers keep what is left of it until the next one runs.
        let runtime = (self.running.lock().unwrap().as_mut()).and_then(|app| app.runtime.take());
        if let Some(runtime) = runtime {
            runtime.shutdown_background();
        }
        let client = self.start();
        let _ = client.resume_session().await;
    }

    /// Signs in, or resumes what an earlier run left: a server sends one
    /// address few codes.
    async fn enter(&self, email: &str, codes: &Path) -> Result<InlineId, Failure> {
        let account = self.folder.join("user");
        let client = self.start();
        if let Ok(user) = std::fs::read_to_string(&account) {
            client.resume_session().await?;
            return Ok(InlineId::new(user.parse()?));
        }
        let user = self.sign_in(&client, email, codes).await?;
        std::fs::write(account, user.get().to_string())?;
        Ok(user)
    }

    async fn sign_in(
        &self,
        client: &InlineClient,
        email: &str,
        codes: &Path,
    ) -> Result<InlineId, Failure> {
        let file = codes.join(format!("{email}.txt"));
        let _ = std::fs::remove_file(&file);
        let started = loop {
            let request = AuthStartRequest {
                contact: email.to_owned(),
                kind: AuthContactKind::Email,
                device_name: Some(self.name.to_owned()),
            };
            match client.auth_start(request).await {
                Err(ClientRequestError::Backend(error))
                    if error.category == ClientErrorCategory::RateLimited =>
                {
                    println!("{}: waiting for another code", self.name);
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
                started => break started?,
            }
        };
        let code = loop {
            if let Ok(code) = std::fs::read_to_string(&file) {
                break code.trim().to_owned();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        let verified = client
            .auth_verify(AuthVerifyRequest {
                contact: email.to_owned(),
                kind: AuthContactKind::Email,
                code,
                challenge_token: started.challenge_token,
                device_name: Some(self.name.to_owned()),
                account_namespace: None,
            })
            .await?;
        Ok(verified.user_id)
    }

    /// Everything the store holds of a chat.
    fn copy(&self, chat: InlineId) -> BTreeMap<i64, String> {
        let page = self
            .store()
            .read_history(HistoryRequest {
                chat_id: chat,
                limit: Some(100_000),
                before_message_id: None,
                after_message_id: None,
            })
            .expect("stored history");
        let messages = page.messages.iter();
        messages.map(|m| (m.message_id.get(), text(m))).collect()
    }
}

fn text(message: &MessageRecord) -> String {
    match &message.content {
        MessageContent::Text { text } => text.clone(),
        other => format!("{other:?}"),
    }
}

// What the writers know they did.

#[derive(Clone, Debug)]
struct Written {
    tag: String,
    chat: InlineId,
    id: Option<InlineId>,
    /// Texts it may have by now: one, unless an edit's outcome is unknown.
    texts: Vec<String>,
    /// `None`: a delete's outcome is unknown.
    deleted: Option<bool>,
    /// The error of a send that reported one.
    error: Option<String>,
}

#[derive(Default)]
struct Tally {
    ok: AtomicU64,
    failed: AtomicU64,
    slowest_ms: AtomicU64,
}

impl Tally {
    fn note(&self, started: Instant, ok: bool) {
        if ok { &self.ok } else { &self.failed }.fetch_add(1, Ordering::Relaxed);
        self.slowest_ms
            .fetch_max(started.elapsed().as_millis() as u64, Ordering::Relaxed);
    }
}

async fn write(
    app: Arc<App>,
    chats: Vec<InlineId>,
    until: Instant,
    mut dice: Dice,
    name: String,
    tally: Arc<Tally>,
) -> Vec<Written> {
    let mut written: Vec<Written> = Vec::new();
    let mut count = 0;
    while Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(20 + dice.below(180))).await;
        let client = app.client();
        let pick = dice.below(written.len().max(1) as u64) as usize;
        let known = written
            .get(pick)
            .filter(|w| w.id.is_some() && w.deleted == Some(false))
            .cloned();
        let started = Instant::now();
        match (dice.below(100), known) {
            (60..75, Some(known)) => {
                count += 1;
                let text = format!("{} e{count}", known.tag);
                let edit = client.edit_message(EditMessageRequest {
                    chat_id: known.chat,
                    message_id: known.id.unwrap(),
                    text: text.clone(),
                    entities: Vec::new(),
                    external_id: None,
                    parse_markdown: false,
                });
                let done = edit.await;
                tally.note(started, done.is_ok());
                let texts = &mut written[pick].texts;
                if done.is_ok() {
                    texts.clear();
                }
                texts.push(text);
            }
            (75..82, Some(known)) => {
                let delete = client.delete_message(DeleteMessageRequest {
                    chat_id: known.chat,
                    message_id: known.id.unwrap(),
                    external_id: None,
                });
                let done = delete.await;
                tally.note(started, done.is_ok());
                written[pick].deleted = done.is_ok().then_some(true);
            }
            (82..92, Some(known)) => {
                let react = client.react(ReactRequest {
                    chat_id: known.chat,
                    message_id: known.id.unwrap(),
                    reaction: "👍".to_owned(),
                    remove: dice.below(3) == 0,
                    external_id: None,
                });
                tally.note(started, react.await.is_ok());
            }
            (92.., Some(known)) => {
                let read = client.read(ReadRequest {
                    chat_id: known.chat,
                    max_message_id: None,
                });
                tally.note(started, read.await.is_ok());
            }
            _ => {
                count += 1;
                let tag = format!("{name}.{count}");
                let chat = chats[dice.below(chats.len() as u64) as usize];
                let send = client.send_text(SendTextRequest::new(
                    PeerRef::Chat { chat_id: chat },
                    tag.clone(),
                ));
                let sent = send.await;
                tally.note(started, sent.is_ok());
                written.push(Written {
                    texts: vec![tag.clone()],
                    tag,
                    chat,
                    id: sent.as_ref().ok().and_then(|sent| sent.message_id),
                    deleted: Some(false),
                    error: sent.err().map(|error| error.to_string()),
                });
            }
        }
    }
    written
}

/// Makes trouble until the end, then clears up.
async fn storm(apps: Vec<Arc<App>>, until: Instant, mut dice: Dice) -> BTreeMap<&'static str, u32> {
    let mut made = BTreeMap::new();
    let started = Instant::now();
    while Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(500 + dice.below(2_500))).await;
        let app = apps[dice.below(apps.len() as u64) as usize].clone();
        let weather = &app.road.weather;
        let (what, lasts) = match dice.below(10) {
            0..4 => {
                weather.send_modify(|now| now.cuts += 1);
                ("cut", 0)
            }
            4..6 => {
                weather.send_modify(|now| now.frozen = true);
                ("frozen", 500 + dice.below(6_000))
            }
            6..8 => {
                weather.send_modify(|now| {
                    now.cuts += 1;
                    now.refusing = true;
                });
                ("refused", 500 + dice.below(8_000))
            }
            _ => {
                app.kill().await;
                ("killed", 0)
            }
        };
        *made.entry(what).or_default() += 1;
        if std::env::var_os("SOAK_REPEATS").is_some() {
            println!("{:?} {what} {} for {lasts} ms", started.elapsed(), app.name);
        }
        let app = app.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(lasts)).await;
            app.road.weather.send_modify(|now| {
                now.frozen = false;
                now.refusing = false;
            });
        });
    }
    made
}

/// The server's history of a chat, read by a client that keeps none of it.
async fn truth(client: &InlineClient, chat: InlineId) -> Result<BTreeMap<i64, String>, Failure> {
    let mut all = BTreeMap::new();
    let mut before = None;
    loop {
        let page = client
            .history(HistoryRequest {
                chat_id: chat,
                limit: Some(100),
                before_message_id: before,
                after_message_id: None,
            })
            .await?;
        let known = all.len();
        all.extend(page.messages.iter().map(|m| (m.message_id.get(), text(m))));
        if all.len() == known {
            return Ok(all);
        }
        before = all.keys().next().copied().map(InlineId::new);
    }
}

struct Log(Mutex<std::fs::File>, Instant);

impl log::Log for Log {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.target().starts_with("inline") && metadata.level() <= log::Level::Debug
    }

    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            use std::io::Write as _;
            let at = self.1.elapsed().as_secs_f32();
            let mut file = self.0.lock().unwrap();
            let _ = writeln!(
                file,
                "{at:8.3} {} {} {}",
                record.level(),
                record.target(),
                record.args()
            );
        }
    }

    fn flush(&self) {}
}

fn server_keys(origin: &str) -> Result<Vec<InlineProtocolPublicKey>, Failure> {
    let output = std::process::Command::new("curl")
        .args(["-sf", &format!("{origin}/.well-known/inline-protocol")])
        .output()?;
    let document: serde_json::Value = serde_json::from_slice(&output.stdout)?;
    let ring = document["rsaPublicKeyRing"].as_array().ok_or("no keys")?;
    let part = |key: &serde_json::Value, name: &str| {
        key[name].as_str().map(str::to_owned).unwrap_or_default()
    };
    Ok(ring
        .iter()
        .map(|key| InlineProtocolPublicKey {
            modulus: part(key, "modulus"),
            exponent: part(key, "exponent"),
            fingerprint: part(key, "fingerprint"),
        })
        .collect())
}

#[tokio::main]
async fn main() {
    if let Err(error) = soak().await {
        eprintln!("{error}");
        std::process::exit(2);
    }
}

async fn soak() -> Result<(), Failure> {
    let mut args = std::env::args().skip(1);
    let usage = "usage: soak <origin> <codes-dir> <work-dir> [seconds] [seed]";
    let origin = args.next().ok_or(usage)?;
    let codes = PathBuf::from(args.next().ok_or(usage)?);
    let work = PathBuf::from(args.next().ok_or(usage)?);
    let seconds: u64 = args.next().map_or(Ok(60), |s| s.parse())?;
    let seed: u64 = args.next().map_or(Ok(1), |s| s.parse())?;
    std::fs::create_dir_all(&work)?;
    let log = Log(
        Mutex::new(std::fs::File::create(work.join("clients.log"))?),
        Instant::now(),
    );
    log::set_logger(Box::leak(Box::new(log))).map_err(|error| error.to_string())?;
    log::set_max_level(log::LevelFilter::Debug);

    let keys = server_keys(&origin)?;
    let server = origin.trim_start_matches("http://").to_owned();
    let run = std::time::UNIX_EPOCH.elapsed()?.as_secs();
    // Ada has two devices, one per protocol.
    let cast = [
        ("ada", "ada", true),
        ("ada-old", "ada", false),
        ("bob", "bob", true),
        ("cyd-old", "cyd", false),
        ("reader", "ada", true),
    ];
    let mut apps = Vec::new();
    let mut users = Vec::new();
    for (name, person, permanent_key) in cast {
        let folder = work.join(name);
        std::fs::create_dir_all(&folder)?;
        let app = Arc::new(App {
            name,
            folder,
            keys: if permanent_key {
                keys.clone()
            } else {
                Vec::new()
            },
            road: Road::new(server.clone()).await?,
            origin: origin.clone(),
            seen: Arc::default(),
            running: Mutex::default(),
        });
        let email = format!("soak-{person}@inline.test");
        users.push(app.enter(&email, &codes).await?);
        apps.push(app);
    }
    let reader = apps.pop().expect("the reader");
    let ada = apps[0].client();
    let dm = ada
        .create_dm(CreateDmRequest { user_id: users[2] })
        .await?
        .chat_id;
    let group = ada
        .create_thread(CreateThreadRequest {
            title: Some("Soak".to_owned()),
            space_id: None,
            description: None,
            emoji: None,
            is_public: false,
            participants: vec![users[2].into(), users[3].into()],
        })
        .await?
        .chat_id;
    println!("users {users:?}, dm {dm:?}, group {group:?}");

    let started = Instant::now();
    let until = started + Duration::from_secs(seconds);
    let tally = Arc::new(Tally::default());
    let mut writers = Vec::new();
    for (index, app) in apps.iter().enumerate() {
        let chats = if app.name == "cyd-old" {
            vec![group]
        } else {
            vec![dm, group]
        };
        for worker in 0..3 {
            let dice = Dice(seed * 1_000_003 + (index * 10 + worker) as u64 + 7);
            let name = format!("{run}.{}.{worker}", app.name);
            let task = write(app.clone(), chats.clone(), until, dice, name, tally.clone());
            writers.push(tokio::spawn(task));
        }
    }
    let storm = tokio::spawn(storm(apps.clone(), until, Dice(seed * 77_777 + 5)));
    if let Ok(command) = std::env::var("SOAK_RESTART") {
        for part in [1, 2] {
            tokio::time::sleep_until((started + Duration::from_secs(seconds * part / 3)).into())
                .await;
            println!(
                "{:6.1}s restarting the server",
                started.elapsed().as_secs_f32()
            );
            let restarted = tokio::process::Command::new("sh")
                .args(["-c", &command])
                .output()
                .await?;
            println!(
                "{:6.1}s server back: {}",
                started.elapsed().as_secs_f32(),
                restarted.status
            );
        }
    }
    let made = storm.await?;
    let mut written = Vec::new();
    for writer in writers {
        written.extend(writer.await?);
    }
    println!(
        "{:6.1}s writers done: {} ok, {} failed, slowest {} ms; trouble {made:?}",
        started.elapsed().as_secs_f32(),
        tally.ok.load(Ordering::Relaxed),
        tally.failed.load(Ordering::Relaxed),
        tally.slowest_ms.load(Ordering::Relaxed),
    );
    // The last trouble passes by itself.
    tokio::time::sleep(Duration::from_secs(9)).await;

    let mut wrong = Vec::new();
    let mut calm = Duration::ZERO;
    let server = loop {
        let mut server = HashMap::new();
        for chat in [dm, group] {
            server.insert(chat, truth(&reader.client(), chat).await?);
        }
        wrong.clear();
        for app in &apps {
            for (&chat, truth) in &server {
                if app.name == "cyd-old" && chat == dm {
                    continue;
                }
                let copy = app.copy(chat);
                let missing = truth.iter().filter(|(id, text)| copy.get(id) != Some(text));
                let extra = copy.keys().filter(|id| !truth.contains_key(id));
                let (missing, extra): (Vec<_>, Vec<_>) = (missing.collect(), extra.collect());
                if !missing.is_empty() || !extra.is_empty() {
                    wrong.push(format!(
                        "{} {chat:?}: {} missing or different {:?}, {} extra {:?}",
                        app.name,
                        missing.len(),
                        &missing[..missing.len().min(5)],
                        extra.len(),
                        &extra[..extra.len().min(5)],
                    ));
                }
            }
        }
        if wrong.is_empty() || calm > Duration::from_secs(30) {
            break server;
        }
        calm += Duration::from_secs(1);
        tokio::time::sleep(Duration::from_secs(1)).await;
    };
    println!("copies settled {} s after the last trouble", calm.as_secs());

    // What writers were told against what the server has.
    let everything: Vec<(InlineId, i64, &String)> = server
        .iter()
        .flat_map(|(&chat, all)| all.iter().map(move |(&id, text)| (chat, id, text)))
        .collect();
    let (mut unsure, mut landed) = (0, 0);
    for write in &written {
        let found: Vec<_> = everything
            .iter()
            .filter(|(chat, _, text)| {
                *chat == write.chat
                    && (**text == write.tag || text.starts_with(&format!("{} e", write.tag)))
            })
            .collect();
        if found.len() > 1 {
            wrong.push(format!("sent twice: {write:?} {found:?}"));
        }
        match (&write.id, write.deleted, found.first()) {
            (None, _, found) => {
                unsure += 1;
                landed += usize::from(found.is_some());
            }
            (Some(_), Some(true), Some(found)) => {
                wrong.push(format!("deleted but there: {write:?} {found:?}"));
            }
            (Some(_), Some(false), None) => wrong.push(format!("lost: {write:?}")),
            (Some(id), _, Some((_, there, text))) => {
                if id.get() != *there || !write.texts.contains(text) {
                    wrong.push(format!("differs: {write:?} {there} {text}"));
                }
            }
            (Some(_), _, None) => {}
        }
    }
    println!("{unsure} sends reported an error, {landed} of them are on the server");
    let mut errors = BTreeMap::<&str, u32>::new();
    for error in written.iter().filter_map(|write| write.error.as_deref()) {
        *errors.entry(error).or_default() += 1;
    }
    println!("{errors:#?}");

    // Every message reached every host, and as a rule once.
    for app in &apps {
        let seen = app.seen.lock().unwrap();
        let mut repeated = 0;
        for &(chat, id, text) in &everything {
            let now = text.starts_with(&run.to_string());
            if !now || (app.name == "cyd-old" && chat == dm) {
                continue;
            }
            let times = seen.stored.get(&(InlineId::new(id), text.clone()));
            match times.map_or(&[][..], Vec::as_slice) {
                [] => wrong.push(format!("{} never announced {id} {text:?}", app.name)),
                [_] => {}
                times => {
                    repeated += 1;
                    if std::env::var_os("SOAK_REPEATS").is_some() {
                        let times: Vec<_> = times
                            .iter()
                            .map(|at| at.saturating_duration_since(started).as_millis())
                            .collect();
                        println!("{} announced at {times:?}: {id} {text:?}", app.name);
                    }
                }
            }
        }
        println!(
            "{}: {} texts announced, {repeated} more than once",
            app.name,
            seen.stored.len()
        );
    }

    println!("{} messages on the server", everything.len());
    for line in &wrong {
        println!("WRONG {line}");
    }
    println!(
        "{}",
        if wrong.is_empty() {
            "ALL RIGHT"
        } else {
            "FAILED"
        }
    );
    std::process::exit(i32::from(!wrong.is_empty()));
}

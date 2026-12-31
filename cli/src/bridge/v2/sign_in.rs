//! Signing the agent in again from its chat with the owner. The agent's own
//! sign-in runs on this computer as it is; one card there passes its page on,
//! and the code either way.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use inline_agent_bridge::sanitize_shared_output;
use inline_protocol::proto::{self, block::Kind as Block};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::process::Command;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

use super::api::{self, Notify};
use super::doc::{Doc, DocBuilder};
use super::render::{ActionStyle, Vocabulary};
use super::work::{ActionData, Agent, named_buttons};

/// As long as Codex's code works.
const LASTS: Duration = Duration::from_secs(15 * 60);
/// How long Claude may take to say that a code is no good.
const SETTLES: Duration = Duration::from_millis(if cfg!(test) { 200 } else { 3_000 });
const FORM: &str = "sign-in";
const ENDED: &str = "That sign-in ended.";
/// The open card, kept so that a restarted bridge posts no second one.
const CARD: &str = "sign_in_card";
/// Cards with a sign-in on them, until they show how it ended.
const STARTED: &str = "sign_in_started";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Program {
    /// Shows a page that ends in a code, which it takes back.
    Claude,
    /// Shows a page and a code to enter there, and hears of it by itself.
    Codex,
}

impl Program {
    fn command(self, path: &Path) -> Command {
        let mut command = Command::new(path);
        match self {
            Self::Claude => command.args(["auth", "login"]),
            // `codex login` signs out before anyone did anything.
            Self::Codex => command.arg("app-server"),
        };
        // The same surroundings as its sessions have.
        for (name, _) in std::env::vars_os() {
            let scrub = match self {
                Self::Claude => {
                    inline_agent_driver_claude::options::should_scrub_environment_name(&name, &[])
                }
                Self::Codex => {
                    inline_agent_driver_codex::should_scrub_codex_environment_name(&name)
                }
            };
            if scrub {
                command.env_remove(name);
            }
        }
        // The page is for the phone: no browser opens on the computer.
        command.env("BROWSER", "/usr/bin/true").kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        command
    }

    /// The owner signs in on the agent's own site only.
    fn owns(self, page: &url::Url) -> bool {
        let hosts: &[&str] = match self {
            Self::Claude => &["claude.ai", "claude.com", "anthropic.com"],
            Self::Codex => &["openai.com", "chatgpt.com"],
        };
        let own = |host: &str| {
            hosts.iter().any(|own| {
                host.strip_suffix(own)
                    .is_some_and(|sub| sub.is_empty() || sub.ends_with('.'))
            })
        };
        page.scheme() == "https" && page.host_str().is_some_and(own)
    }
}

pub(crate) struct SignIn {
    /// None for an agent that can't be signed in from a phone.
    pub program: std::sync::Mutex<Option<(Program, PathBuf)>>,
    machine: String,
    /// By card.
    running: std::sync::Mutex<HashMap<i64, Running>>,
    posting: tokio::sync::Mutex<()>,
    /// How often it was signed in, for the threads that wait for it.
    pub(crate) done: watch::Sender<u64>,
}

/// A sign-in someone started, by its card.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Started {
    card: i64,
    #[serde(default)]
    signed_in: bool,
}

struct Running {
    codes: mpsc::UnboundedSender<String>,
    task: tokio::task::AbortHandle,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// The program and what it started itself. They end with the card's task.
struct Group(Option<i32>);

impl Drop for Group {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(group) = self.0 {
            // SAFETY: only sends a signal. The group is the program's own, and
            // nobody waited for the program yet, so its number is still its.
            unsafe { libc::killpg(group, libc::SIGKILL) };
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Page {
    url: String,
    code: Option<String>,
}

enum Step<'a> {
    Out {
        why: Option<&'a str>,
    },
    Starting,
    Page {
        page: &'a Page,
        tries: u32,
        why: Option<&'a str>,
    },
    In,
    /// A newer card took over.
    Moved,
}

pub(crate) fn is_form(form_id: &str) -> bool {
    form_id.split(':').next() == Some(FORM)
}

impl SignIn {
    pub(crate) fn new(vocabulary: Vocabulary, path: Option<&str>, machine: &str) -> Self {
        let program = match vocabulary {
            Vocabulary::Claude => Some(Program::Claude),
            Vocabulary::Codex => Some(Program::Codex),
            _ => None,
        };
        Self {
            program: std::sync::Mutex::new(program.zip(path.map(PathBuf::from))),
            machine: machine.to_owned(),
            running: std::sync::Mutex::default(),
            posting: tokio::sync::Mutex::new(()),
            done: watch::Sender::new(0),
        }
    }

    pub(crate) fn machine(&self) -> &str {
        &self.machine
    }

    pub(crate) fn works_here(&self) -> bool {
        self.program().is_some()
    }

    pub(crate) fn times(&self) -> watch::Receiver<u64> {
        self.done.subscribe()
    }

    fn program(&self) -> Option<(Program, PathBuf)> {
        let program = self.program.lock();
        program.unwrap_or_else(|error| error.into_inner()).clone()
    }

    fn running(&self) -> std::sync::MutexGuard<'_, HashMap<i64, Running>> {
        self.running
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    /// The card that waits in the owner's chat.
    pub(crate) fn open_card(agent: &Agent) -> Option<i64> {
        let kept = agent.ledger.default_value(CARD).ok().flatten();
        kept.and_then(|card| card.parse().ok())
    }

    /// Posts the card in the owner's chat, or finds the open one there. Asked
    /// for with `/login`, it comes again at the end of that chat.
    pub(crate) async fn ask(agent: &Arc<Agent>, asked_for: bool) -> Option<i64> {
        let this = &agent.sign_in;
        let _one = this.posting.lock().await;
        let open = Self::open_card(agent);
        if open.is_some() && !asked_for {
            return open;
        }
        // The thread that asks isn't written down yet.
        let out = !asked_for || is_signed_out(agent);
        let (doc, actions) = this.shows(&agent.agent_name, &Step::Out { why: None }, out);
        let chat = agent.dm_chat_id;
        let posted = api::send_doc(&agent.bot, chat, None, &doc, actions, Notify::Normal).await;
        let card = match posted {
            Ok(card) => card,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "sign-in card not posted: {error}");
                return open;
            }
        };
        if let Some(open) = open {
            this.running().remove(&open);
            note(agent, open, None);
            show(agent, open, Step::Moved).await;
        }
        if let Err(error) = agent.ledger.save_default_value(CARD, &card.to_string()) {
            log::warn!(target: "inline::bridge::v2", "sign-in card not saved: {error}");
        }
        Some(card)
    }

    /// The card's button: the agent's own sign-in starts, never before.
    pub(crate) fn start(agent: &Arc<Agent>, card: i64) {
        let Some((program, path)) = agent.sign_in.program() else {
            return;
        };
        let (codes, taken) = mpsc::unbounded_channel();
        let mut running = agent.sign_in.running();
        // Pressed again: a new page takes the place of the old one.
        running.remove(&card);
        let started = Started {
            card,
            signed_in: false,
        };
        note(agent, card, Some(started));
        let work = Arc::clone(agent);
        let task = tokio::spawn(async move {
            show(&work, card, Step::Starting).await;
            let command = program.command(&path);
            let runs = run(&work, card, program, command, taken);
            let why = match tokio::time::timeout(LASTS, runs).await {
                Ok(Ok(())) => {
                    // It may be another account than the one in use.
                    work.harness.signed_in();
                    return signed_in(&work, card).await;
                }
                Ok(Err(why)) => why,
                Err(_) => "That sign-in took too long.".to_owned(),
            };
            over(&work, card, &why).await;
        });
        let task = task.abort_handle();
        running.insert(card, Running { codes, task });
    }

    /// The code from the page, on its way to the agent. False when nothing
    /// waits for it any more.
    pub(crate) fn code(&self, card: i64, code: &str) -> bool {
        let running = self.running();
        running
            .get(&card)
            .is_some_and(|running| running.codes.send(code.to_owned()).is_ok())
    }

    /// A code came for a sign-in that is over.
    pub(crate) async fn ended(agent: &Agent, card: i64) {
        // Any other card said how it ended, and says so still.
        if Self::open_card(agent) == Some(card) || started(agent).iter().any(|it| it.card == card) {
            over(agent, card, ENDED).await;
        }
    }

    /// Cards left with a sign-in that no longer runs, such as by a bridge that
    /// stopped, say so and can start another.
    pub(crate) async fn tidy(agent: &Agent) {
        for started in started(agent) {
            let runs = |it: &Running| !it.task.is_finished();
            if agent.sign_in.running().get(&started.card).is_some_and(runs) {
                continue;
            }
            if !started.signed_in {
                over(agent, started.card, ENDED).await;
            } else if show(agent, started.card, Step::In).await {
                note(agent, started.card, None);
            }
        }
    }

    /// The agent answered, so someone signed it in, maybe on the computer.
    pub(crate) async fn answers_again(agent: &Arc<Agent>) {
        if let Some(card) = Self::open_card(agent) {
            agent.sign_in.running().remove(&card);
            signed_in(agent, card).await;
        }
    }

    fn shows(
        &self,
        agent: &str,
        step: &Step<'_>,
        signed_out: bool,
    ) -> (Doc, Option<proto::MessageActions>) {
        let machine = &self.machine;
        let sign_in = format!("Sign in to {agent}");
        let mut builder = DocBuilder::new();
        let again = named_buttons(&[(
            FORM,
            "Sign in",
            ActionStyle::Primary,
            ActionData::SignIn,
            proto::AgentGrantRequirement::Owner,
        )]);
        let none = Some(proto::MessageActions::default());
        let actions = match step {
            Step::Out { why } => {
                if signed_out {
                    builder.heading(&format!("{agent} is signed out on {machine}"), 3);
                } else {
                    builder.heading(&sign_in, 3);
                }
                if let Some(why) = why {
                    builder.paragraph(why);
                }
                builder.paragraph(&match signed_out {
                    true => "Sign in here, and the work that waits goes on.".to_owned(),
                    false => {
                        format!("{agent} on {machine} will use the account you sign in with.")
                    }
                });
                again
            }
            Step::Starting => {
                builder.heading(&sign_in, 3);
                builder.paragraph("Getting the sign-in page…");
                none
            }
            Step::Page { page, tries, why } => {
                builder.heading(&sign_in, 3);
                if let Some(why) = why {
                    builder.paragraph(why);
                }
                let mut buttons = vec![button(
                    "open",
                    "Open sign-in page",
                    proto::message_action::Action::OpenUrl(proto::MessageActionOpenUrl {
                        url: page.url.clone(),
                    }),
                )];
                match &page.code {
                    Some(code) => {
                        builder.paragraph("Open the page and enter this code:");
                        builder.code(code, None);
                        builder.footer(
                            "Works for 15 minutes. Never enter a code someone else sent you.",
                        );
                        buttons.push(button(
                            "copy",
                            "Copy code",
                            proto::message_action::Action::CopyText(proto::MessageActionCopyText {
                                text: code.clone(),
                            }),
                        ));
                    }
                    None => {
                        builder.paragraph(
                            "Open the page and sign in. It shows a code at the end: paste it here.",
                        );
                        let label = builder.span("Code from the page");
                        builder.push_block(Block::Form(proto::BlockForm {
                            form_id: format!("{FORM}:{tries}"),
                            fields: vec![proto::BlockFormField {
                                field_id: "code".to_owned(),
                                label: Some(label),
                                required: true,
                                kind: Some(proto::block_form_field::Kind::Text(
                                    proto::BlockFormText {
                                        kind: proto::block_form_text::Kind::Secret as i32,
                                        ..Default::default()
                                    },
                                )),
                                ..Default::default()
                            }],
                            submit_label: Some("Finish".to_owned()),
                            required_grant: proto::AgentGrantRequirement::Owner as i32,
                            ..Default::default()
                        }));
                    }
                }
                Some(proto::MessageActions {
                    rows: vec![proto::MessageActionRow { actions: buttons }],
                })
            }
            Step::In => {
                builder.paragraph(&format!("Signed in to {agent} on {machine}."));
                none
            }
            Step::Moved => {
                builder.paragraph(&format!("{sign_in} below."));
                none
            }
        };
        (builder.finish(), actions)
    }
}

fn button(id: &str, label: &str, action: proto::message_action::Action) -> proto::MessageAction {
    proto::MessageAction {
        action_id: id.to_owned(),
        text: label.to_owned(),
        action: Some(action),
        required_grant: proto::AgentGrantRequirement::Owner as i32,
        ..Default::default()
    }
}

/// Whether some thread waits for the owner to sign the agent in.
fn is_signed_out(agent: &Agent) -> bool {
    let threads = agent.ledger.chats_signed_out();
    threads.is_ok_and(|threads| !threads.is_empty())
}

/// False when Inline could not be reached: the card still shows what it did.
async fn show(agent: &Agent, card: i64, step: Step<'_>) -> bool {
    let out = is_signed_out(agent);
    let (doc, actions) = agent.sign_in.shows(&agent.agent_name, &step, out);
    let edited = api::edit_doc(&agent.bot, agent.dm_chat_id, card, &doc, actions).await;
    let Err(error) = edited else {
        return true;
    };
    log::warn!(target: "inline::bridge::v2", "sign-in card not changed: {error}");
    !matches!(error.failure(), api::Failure::Retry(_))
}

/// It ended without the sign-in.
async fn over(agent: &Agent, card: i64, why: &str) {
    if show(agent, card, Step::Out { why: Some(why) }).await {
        note(agent, card, None);
    }
}

fn started(agent: &Agent) -> Vec<Started> {
    let kept = agent.ledger.default_value(STARTED).ok().flatten();
    kept.and_then(|kept| serde_json::from_str(&kept).ok())
        .unwrap_or_default()
}

/// Writes down what is on a card, or that nothing is left to say there.
fn note(agent: &Agent, card: i64, now: Option<Started>) {
    static ONE: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|error| error.into_inner());
    let mut all = started(agent);
    let before = all.len();
    all.retain(|it| it.card != card);
    if now.is_none() && all.len() == before {
        return;
    }
    all.extend(now);
    let saved = match serde_json::to_string(&all) {
        Ok(kept) if !all.is_empty() => agent.ledger.save_default_value(STARTED, &kept),
        _ => agent.ledger.forget_default_value(STARTED),
    };
    if let Err(error) = saved {
        log::warn!(target: "inline::bridge::v2", "sign-in not written down: {error}");
    }
}

pub(super) async fn signed_in(agent: &Agent, card: i64) {
    // A button of an earlier card works too: the open one is over as well.
    let open = SignIn::open_card(agent).filter(|open| *open != card);
    for card in std::iter::once(card).chain(open) {
        let started = Started {
            card,
            signed_in: true,
        };
        note(agent, card, Some(started));
        if show(agent, card, Step::In).await {
            note(agent, card, None);
        }
    }
    if let Err(error) = agent.ledger.forget_default_value(CARD) {
        log::warn!(target: "inline::bridge::v2", "sign-in card not forgotten: {error}");
    }
    // One opened ahead still has the last account.
    agent.spare.discard();
    agent.sign_in.done.send_modify(|times| *times += 1);
}

/// The agent's own sign-in, from its page to its end. An error is what the
/// card says.
async fn run(
    agent: &Agent,
    card: i64,
    program: Program,
    mut command: Command,
    mut codes: mpsc::UnboundedReceiver<String>,
) -> Result<(), String> {
    let not_shown = || "The sign-in page couldn't be shown here.".to_owned();
    let (heard, mut hears) = mpsc::unbounded_channel();
    let in_messages = program == Program::Codex;
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(match in_messages {
            true => Stdio::null(),
            false => Stdio::piped(),
        });
    let mut child = command
        .spawn()
        .map_err(|error| format!("It couldn't start: {error}."))?;
    let mut group = Group(child.id().and_then(|id| i32::try_from(id).ok()));
    let mut stdin = child.stdin.take();
    if let Some(out) = child.stdout.take() {
        tokio::spawn(listen(out, heard.clone()));
    }
    if let Some(out) = child.stderr.take() {
        tokio::spawn(listen(out, heard.clone()));
    }
    drop(heard);
    if let Some(stdin) = stdin.as_mut().filter(|_| in_messages) {
        let _ = stdin.write_all(CODEX_ASKS.as_bytes()).await;
        let _ = stdin.flush().await;
    }
    let mut said = String::new();
    let mut read = 0;
    let mut open: Option<Page> = None;
    let mut tries = 0;
    // What was said before a code was handed over, and when to look again.
    let mut sent: Option<(usize, Instant)> = None;
    loop {
        let look = sent.map_or_else(Instant::now, |(_, at)| at);
        tokio::select! {
            more = hears.recv() => {
                let Some(more) = more else { break };
                said.push_str(&more);
                let mut shown = None;
                while in_messages && let Some(end) = said[read..].find('\n') {
                    match codex_says(&said[read..read + end]) {
                        Some(Says::Page(page)) => shown = Some(page),
                        Some(Says::Over(ended)) => return ended,
                        None => {}
                    }
                    read += end + 1;
                }
                if !in_messages {
                    shown = page(program, &plain(&said));
                }
                if open.is_none() && let Some(page) = shown {
                    let step = Step::Page { page: &page, tries, why: None };
                    if !show(agent, card, step).await {
                        return Err(not_shown());
                    }
                    open = Some(page);
                }
            }
            Some(code) = codes.recv() => {
                sent = Some((said.len(), Instant::now() + SETTLES));
                if let Some(stdin) = &mut stdin {
                    let _ = stdin.write_all(format!("{}\n", code.trim()).as_bytes()).await;
                    let _ = stdin.flush().await;
                }
            }
            // It still runs: it did not take the code, and says why.
            _ = tokio::time::sleep_until(look), if sent.is_some() => {
                let from = sent.take().map_or(0, |(from, _)| from);
                match (last_words(&plain(&said[from..])), &open) {
                    (Some(why), Some(page)) => {
                        tries += 1;
                        let step = Step::Page { page, tries, why: Some(&why) };
                        if !show(agent, card, step).await {
                            return Err(not_shown());
                        }
                    }
                    _ => sent = Some((from, Instant::now() + SETTLES)),
                }
            }
        }
    }
    let ended = child.wait().await;
    group.0 = None;
    match ended {
        _ if in_messages => Err("That didn't work.".to_owned()),
        Ok(status) if status.success() => Ok(()),
        _ => Err(last_words(&plain(&said)).map_or_else(
            || "That didn't work.".to_owned(),
            |why| format!("That didn't work: {why}"),
        )),
    }
}

/// What Codex's app-server is asked, and its own app asks: a code to enter on
/// its page. The sign-in it has stays until the new one is there.
const CODEX_ASKS: &str = concat!(
    r#"{"id":1,"method":"initialize","params":{"clientInfo":{"name":"inline","version":"1"}}}"#,
    "\n",
    r#"{"method":"initialized"}"#,
    "\n",
    r#"{"id":2,"method":"account/login/start","params":{"type":"chatgptDeviceCode"}}"#,
    "\n",
);

enum Says {
    Page(Page),
    Over(Result<(), String>),
}

fn codex_says(line: &str) -> Option<Says> {
    let said: serde_json::Value = serde_json::from_str(line).ok()?;
    let refused = |why: &serde_json::Value| {
        let why = why.as_str().and_then(last_words);
        let text = why.map_or("That didn't work.".to_owned(), |why| {
            format!("That didn't work: {why}")
        });
        Some(Says::Over(Err(text)))
    };
    if !said["error"].is_null() {
        return refused(&said["error"]["message"]);
    }
    if said["id"] == 2 {
        let url = said["result"]["verificationUrl"].as_str();
        let url = url.and_then(|url| url::Url::parse(url).ok());
        let code = said["result"]["userCode"].as_str().map(str::to_owned);
        let page = url
            .filter(|url| Program::Codex.owns(url))
            .zip(code)
            .map(|(url, code)| Page {
                url: url.to_string(),
                code: Some(code),
            });
        return match page {
            Some(page) => Some(Says::Page(page)),
            None => refused(&serde_json::Value::Null),
        };
    }
    let ended = &said["params"];
    match said["method"] == "account/login/completed" {
        true if ended["success"] == true => Some(Says::Over(Ok(()))),
        true => refused(&ended["error"]),
        false => None,
    }
}

async fn listen(mut out: impl tokio::io::AsyncRead + Unpin, heard: mpsc::UnboundedSender<String>) {
    let mut chunk = [0; 4096];
    while let Ok(count @ 1..) = out.read(&mut chunk).await {
        let more = String::from_utf8_lossy(&chunk[..count]).into_owned();
        if heard.send(more).is_err() {
            return;
        }
    }
}

/// Without the colors and links a terminal would show.
fn plain(said: &str) -> String {
    // A link's address comes before its text, which is the address here.
    let mut links = said.split("\u{1b}]");
    let mut said = links.next().unwrap_or_default().to_owned();
    for link in links {
        said.push_str(link.split_once('\u{7}').map_or("", |(_, text)| text));
    }
    let mut parts = said.split("\u{1b}[");
    let mut plain = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let end = part.find(|end: char| ('@'..='~').contains(&end));
        plain.push_str(end.map_or("", |end| &part[end + 1..]));
    }
    plain
}

/// The sign-in page the agent names, once it said all of it.
fn page(program: Program, said: &str) -> Option<Page> {
    let whole = &said[..said.rfind(char::is_whitespace)?];
    let url = whole.split_whitespace().find_map(|word| {
        let url = url::Url::parse(word).ok()?;
        program.owns(&url).then(|| url.to_string())
    })?;
    Some(Page { url, code: None })
}

/// The agent's last line, as the card repeats it.
fn last_words(said: &str) -> Option<String> {
    let mut lines = said.lines().rev().map(str::trim);
    let line = lines.find(|line| !line.is_empty())?;
    let line = line.rsplit("prompted >").next().unwrap_or(line).trim();
    let shown = sanitize_shared_output(line)?;
    (!shown.is_empty()).then(|| shown.chars().take(300).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_agents_own_page_is_passed_on_and_only_once_it_is_whole() {
        let found = |said: &str| page(Program::Claude, said).map(|page| page.url);
        let own = "https://claude.ai/oauth/authorize?state=1";
        assert_eq!(found(&format!("visit:\n{own}\n")).as_deref(), Some(own));
        assert_eq!(found(&format!("visit:\n{own}")), None);
        for other in [
            "https://claude.ai.evil.com/",
            "https://notclaude.ai/",
            "http://claude.ai/",
        ] {
            assert_eq!(found(&format!("{other}\n")), None, "{other}");
        }
    }

    #[test]
    fn codex_gives_a_code_for_its_own_page_only() {
        let given = |url: &str| {
            let line = format!(
                r#"{{"id":2,"result":{{"type":"chatgptDeviceCode","loginId":"1","verificationUrl":"{url}","userCode":"AB12-CD345"}}}}"#
            );
            match codex_says(&line) {
                Some(Says::Page(page)) => page.code,
                _ => None,
            }
        };
        let own = "https://auth.openai.com/codex/device";
        assert_eq!(given(own).as_deref(), Some("AB12-CD345"));
        assert_eq!(given("https://auth.openai.com.evil.com/device"), None);
        // Whatever else it reports meanwhile is not about the sign-in.
        assert!(codex_says(r#"{"id":1,"result":{}}"#).is_none());
        assert!(codex_says(r#"{"method":"warning","params":{}}"#).is_none());
    }

    #[test]
    fn colors_go_and_other_characters_stay() {
        let said = "\u{1b}[90mPlease run · codex\u{1b}[0m …";
        assert_eq!(plain(said), "Please run · codex …");
        let link = "\u{1b}]8;;https://a.b/c\u{7}https://a.b/c\u{1b}]8;;\u{7}\r\n";
        assert_eq!(plain(link), "https://a.b/c\r\n");
        let said = "Paste code here if prompted > Not the full code.\n\n";
        assert_eq!(last_words(said).as_deref(), Some("Not the full code."));
    }
}

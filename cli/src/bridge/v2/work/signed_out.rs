//! A thread whose agent is signed out: it says so once, and goes on when the
//! owner signed in again.

use super::*;
use crate::bridge::v2::sign_in::SignIn;

/// Kept in the bridge's own file, so the thread also goes on when the sign-in
/// comes after a restart.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct SignedOut {
    /// Where the line is, and the line. None in the chat with the card.
    pub line: Option<(i64, i64)>,
    pub card: i64,
    /// The message it refused, with its chat.
    #[serde(default)]
    pub refused: Option<(i64, i64)>,
    /// Who the agent worked for.
    pub by: i64,
    /// A task the DM's lead gave: the lead still gets its answer.
    #[serde(default)]
    pub directed: bool,
    /// Someone stopped it: it stays signed out, and nothing goes on.
    #[serde(default)]
    pub stopped: bool,
}

const LEFT: &str = " What you had left running in the background was stopped.";
const GO_ON: &str = "You were signed out and are signed in again. Continue with what I last asked. Don't repeat finished work.";

impl Actor {
    /// The agent refused a turn because it is signed out here.
    pub(super) async fn refused_sign_in(&mut self) {
        if !self.agent.sign_in.works_here() {
            return;
        }
        let message = self.turn_origin.as_ref().map(|(_, _, message)| *message);
        // Someone can have answered in another chat: it is still theirs.
        let sender = self.turn_sender.filter(|sender| *sender != 0);
        let ended = (self.turn_ended.as_ref()).is_some_and(|(_, _, directed)| *directed);
        // Signed in while it ran: it began with the old sign-in.
        if self.opens_anew {
            self.renderer.limit_told();
            self.refused_before = Some(SignedOut {
                line: None,
                // None was needed. The time keeps its input apart.
                card: -(now_ms() as i64),
                refused: message.map(|message| (self.chat_id, message)),
                by: sender.unwrap_or(self.agent.owner_user_id),
                directed: ended,
                stopped: self.turn_stopped,
            });
            return;
        }
        let agent = self.agent.agent_name.clone();
        let open = SignIn::open_card(&self.agent);
        let Some(card) = SignIn::ask(&self.agent, false).await else {
            return;
        };
        self.renderer.limit_told();
        // The next sign-in goes on with that turn too.
        self.refused_before = None;
        let here = self.chat_id == self.agent.dm_chat_id;
        let before = self.signed_out.take();
        let line = match &before {
            // Written meanwhile: all of it goes on after the sign-in.
            Some(before) => {
                if let Some(message) = message.filter(|_| sender.is_some()) {
                    let text = format!("{agent} is still signed out. This goes on after that.");
                    self.reply_quietly(message, &text).await;
                }
                before.line
            }
            // The card has just come right below.
            None if here && open != Some(card) => None,
            None => {
                let line = paragraph(&self.sign_in_line(here));
                let link = self.sign_in_link(card);
                let alert = if here { Notify::Silent } else { Notify::Normal };
                let reply_to = message.filter(|_| here);
                let line = self.send_in_reply(&line, reply_to, link, alert).await;
                line.map(|line| (self.chat_id, line))
            }
        };
        let shown = line.map_or(0, |(_, line)| line);
        self.waiting = Some((proto::AgentWaitingReason::Setup, shown));
        // Stopped, it stays so until someone writes.
        let stopped = self.turn_stopped
            || sender.is_none() && before.as_ref().is_some_and(|before| before.stopped);
        let directed = ended || before.as_ref().is_some_and(|before| before.directed);
        self.save_signed_out(Some(SignedOut {
            line,
            card,
            refused: message.map(|message| (self.chat_id, message)),
            by: sender.unwrap_or(self.agent.owner_user_id),
            directed,
            stopped,
        }));
        self.report().await;
    }

    fn sign_in_line(&self, here: bool) -> String {
        let who = if here {
            "you sign in"
        } else {
            "its owner signs in"
        };
        format!("{} This goes on once {who}.", self.is_signed_out())
    }

    fn is_signed_out(&self) -> String {
        format!(
            "{} is signed out on {}.",
            self.agent.agent_name,
            self.agent.sign_in.machine()
        )
    }

    /// Leads the owner to the card.
    fn sign_in_link(&self, card: i64) -> Option<proto::MessageActions> {
        let peer = proto::Peer {
            r#type: Some(proto::peer::Type::User(proto::PeerUser {
                user_id: self.agent.bot_user_id,
            })),
        };
        let link = proto::MessageActionOpenLink {
            peer_id: Some(peer),
            message_id: Some(card),
        };
        Some(proto::MessageActions {
            rows: vec![proto::MessageActionRow {
                actions: vec![proto::MessageAction {
                    action_id: "sign-in".to_owned(),
                    text: "Sign in".to_owned(),
                    action: Some(proto::message_action::Action::OpenLink(link)),
                    required_grant: proto::AgentGrantRequirement::Owner as i32,
                    ..Default::default()
                }],
            }],
        })
    }

    fn save_signed_out(&mut self, signed_out: Option<SignedOut>) {
        let saved = self
            .agent
            .ledger
            .save_signed_out(self.chat_id, signed_out.as_ref());
        if let Err(error) = saved {
            log::warn!(target: "inline::bridge::v2", "chat={} signed out not saved: {error}", self.chat_id);
        }
        self.signed_out = signed_out;
    }

    pub(super) fn restore_signed_out(&mut self) {
        self.signed_out = self
            .agent
            .ledger
            .signed_out(self.chat_id)
            .unwrap_or_default();
        if let Some(signed_out) = &self.signed_out {
            let line = signed_out.line.map_or(0, |(_, line)| line);
            self.waiting = Some((proto::AgentWaitingReason::Setup, line));
        }
    }

    /// Someone signed the agent in. What it runs on still has the old
    /// sign-in, so it opens again first.
    pub(super) async fn signed_in_again(&mut self) {
        let Some(signed_out) = self.signed_out.clone() else {
            // It may be another account: the session still has the last.
            self.opens_anew = true;
            return;
        };
        if self.turn.is_some() {
            // So does this turn. What it leaves open opens again after it.
            self.opens_anew = true;
            self.no_longer_signed_out().await;
            return;
        }
        let left = self.held_session().is_some_and(|session| {
            let live = session.live_work();
            !live.children.is_empty() || !live.wakeups.is_empty()
        });
        self.let_go_for(ReleaseCause::SignedIn).await;
        if !signed_out.stopped {
            // Written down until its input is, for a bridge that stops here.
            self.goes_on_signed_in(&signed_out, left).await;
        }
        self.no_longer_signed_out().await;
        self.report().await;
    }

    async fn goes_on_signed_in(&mut self, signed_out: &SignedOut, left: bool) {
        let (chat, message, id) = self.goes_on_as(signed_out);
        let text = format!("{GO_ON}{}", if left { LEFT } else { "" });
        let (by, directed) = (signed_out.by, signed_out.directed);
        self.go_on(id, chat, message, by, &text, directed, true)
            .await;
    }

    /// A turn that was refused although there was a new sign-in by then: once
    /// the session is closed, and after what waited for the turn.
    pub(super) async fn go_on_signed_in(&mut self) {
        if self.opens_anew || self.turn.is_some() || !self.inputs.is_empty() {
            return;
        }
        if let Some(refused) = self.refused_before.take().filter(|it| !it.stopped) {
            self.goes_on_signed_in(&refused, false).await;
        }
    }

    /// The input that goes on after the sign-in, and the message it answers.
    fn goes_on_as(&self, signed_out: &SignedOut) -> (i64, i64, String) {
        let at = signed_out.line.or(signed_out.refused);
        let (chat, message) = at.unwrap_or((self.agent.dm_chat_id, signed_out.card));
        let bot = self.agent.bot_user_id;
        // Each sign-in goes on once, also when the last didn't help.
        let kind = format!("signed-in-{}", signed_out.card);
        let id = crate::bridge::v2::ledger::input_id(bot, chat, message, &kind);
        (chat, message, id)
    }

    /// Also when a turn went through without it: signed in on the computer.
    pub(super) async fn no_longer_signed_out(&mut self) {
        let Some(signed_out) = self.signed_out.take() else {
            return;
        };
        self.save_signed_out(None);
        if matches!(self.waiting, Some((proto::AgentWaitingReason::Setup, _))) {
            self.waiting = self.next_card();
        }
        if let Some((chat, line)) = signed_out.line {
            let agent = &self.agent.agent_name;
            let doc = paragraph(&format!("{agent} is signed in again."));
            let none = Some(proto::MessageActions::default());
            self.edit_in(chat, line, &doc, none).await;
        }
    }

    pub(super) fn waits_for_sign_in(&self) -> bool {
        self.signed_out.as_ref().is_some_and(|it| !it.stopped)
    }

    /// A task that waited for the sign-in and was stopped is over. No turn's
    /// end says so.
    pub(super) fn stopped_waiting(&self, waited: bool, by_lead: bool) {
        if waited && !self.waits_for_sign_in() && self.turn.is_none() && self.is_task() {
            self.send_task_state(TaskState::Stopped { by_lead });
        }
    }

    /// Stop while it waits for the sign-in, whatever runs meanwhile.
    pub(super) fn stop_waiting_for_sign_in(&mut self) -> Option<String> {
        // Signed in by now, it only waits for the turn that runs.
        if let Some(refused) = &mut self.refused_before {
            refused.stopped = true;
        }
        let mut signed_out = self.signed_out.clone().filter(|it| !it.stopped)?;
        signed_out.stopped = true;
        self.save_signed_out(Some(signed_out));
        let agent = &self.agent.agent_name;
        Some(format!(
            "{agent} won't go on here by itself after the sign-in."
        ))
    }

    /// The work goes on in another thread, and so does what waits for the
    /// sign-in. The line stays where it is.
    pub(super) fn move_signed_out(&mut self, from: i64) {
        if let Some(signed_out) = self.signed_out.clone() {
            self.save_signed_out(Some(signed_out));
            let _ = self.agent.ledger.save_signed_out(from, None);
        }
    }

    /// The thread starts over or is let go: nothing goes on here after the
    /// sign-in.
    pub(super) async fn forget_signed_out(&mut self) {
        self.refused_before = None;
        let Some(signed_out) = self.signed_out.take() else {
            return;
        };
        self.save_signed_out(None);
        if matches!(self.waiting, Some((proto::AgentWaitingReason::Setup, _))) {
            self.waiting = None;
        }
        let (_, _, id) = self.goes_on_as(&signed_out);
        self.drop_unsent(&id);
        if let Some((chat, line)) = signed_out.line {
            let link = self.sign_in_link(signed_out.card);
            let line_is = paragraph(&self.is_signed_out());
            self.edit_in(chat, line, &line_is, link).await;
        }
    }
}

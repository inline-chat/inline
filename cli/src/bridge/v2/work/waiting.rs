//! A message that waits for the running turn says so until the agent has it.

use super::*;

const RUNS_AFTER: &str = "Runs after this turn.";

const GONE: &str = "This message no longer waits.";

/// The quiet line under each message that waits, by input.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct WaitingLines(BTreeMap<String, Line>);

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Line {
    chat: i64,
    /// 0 until Inline said which one it is.
    message: i64,
    /// The same post again finds a line whose answer was lost.
    #[serde(default)]
    random_id: i64,
    #[serde(default)]
    reply_to: i64,
    /// Inline did not take its removal yet: the next tick tries again.
    #[serde(skip)]
    tried: bool,
}

impl WaitingLines {
    pub(super) fn try_again(&mut self) {
        for line in self.0.values_mut() {
            line.tried = false;
        }
    }
}

impl Actor {
    /// The lines a stopped bridge left.
    pub(super) fn restore_waiting(&mut self) {
        match self.agent.ledger.waiting_lines(self.chat_id) {
            Ok(lines) => self.waiting_lines = lines,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={} waiting lines not read: {error}", self.chat_id);
            }
        }
    }

    /// Posts a line for each message that waits for the turn, and takes away
    /// those of messages that no longer do.
    pub(super) async fn show_waiting(&mut self) {
        if self.held.is_empty() && self.waiting_lines.0.is_empty() {
            return;
        }
        let waiting = self.wait_for_the_turn();
        let mut changed = false;
        for (id, message_id) in &waiting {
            if self.waiting_lines.0.contains_key(id.as_str()) {
                continue;
            }
            // The turn is part of it: a line taken away is not found again.
            let turn = self.turn.as_ref().map_or("", |turn| turn.as_str());
            let random_id = crate::bridge::helpers::interaction_random_id(
                "v2-waits",
                &format!("{}:{turn}", id.as_str()),
            )
            .get();
            let line = Line {
                chat: self.chat_id,
                message: 0,
                random_id,
                reply_to: *message_id,
                tried: false,
            };
            self.waiting_lines.0.insert(id.as_str().to_owned(), line);
            changed = true;
        }
        // Written down first: a bridge that stops here still finds them.
        if changed {
            self.save_waiting_lines();
        }
        for (id, line) in self.waiting_lines.0.clone() {
            if line.message == 0 && !line.tried && waiting.iter().any(|(it, _)| it.as_str() == id) {
                changed |= self.post_line(&id, &line).await;
            }
        }
        let gone: Vec<(String, Line)> = self
            .waiting_lines
            .0
            .iter()
            .filter(|(id, line)| {
                !line.tried
                    && !waiting.iter().any(|(waits, _)| waits.as_str() == *id)
                    && !self.still_to_come(id)
            })
            .map(|(id, line)| (id.clone(), *line))
            .collect();
        for (id, mut line) in gone {
            if line.message == 0 {
                // Nobody knows whether it arrived.
                changed |= self.post_line(&id, &line).await;
                match self.waiting_lines.0.get(&id) {
                    Some(posted) if posted.message != 0 => line = *posted,
                    _ => continue,
                }
            }
            let deleted = async {
                match line.message {
                    // It never came.
                    ..0 => Ok(()),
                    line_is => api::delete_message(&self.agent.bot, line.chat, line_is).await,
                }
            };
            let done = match tokio::time::timeout(LINE_PATIENCE, deleted).await {
                Ok(Ok(())) => true,
                Ok(Err(error)) => !matches!(error.failure(), Failure::Retry(_)),
                Err(_) => false,
            };
            if done {
                self.waiting_lines.0.remove(&id);
                changed = true;
            } else if let Some(line) = self.waiting_lines.0.get_mut(&id) {
                line.tried = true;
            }
        }
        if changed {
            self.save_waiting_lines();
        }
    }

    fn save_waiting_lines(&self) {
        let saved = self
            .agent
            .ledger
            .save_waiting_lines(self.chat_id, &self.waiting_lines);
        if let Err(error) = saved {
            log::warn!(target: "inline::bridge::v2", "chat={} waiting lines not saved: {error}", self.chat_id);
        }
    }

    /// Whether that changed what is known of the line.
    async fn post_line(&mut self, id: &str, line: &Line) -> bool {
        let doc = paragraph(RUNS_AFTER);
        let send_now = self.can_be_sent_now(id).then(|| {
            named_buttons(&[(
                "send-now",
                "Send now",
                ActionStyle::Default,
                ActionData::SendNow { m: line.reply_to },
                proto::AgentGrantRequirement::Steer,
            )])
        });
        let posted = api::send_doc_as(
            &self.agent.bot,
            line.chat,
            Some(line.reply_to),
            &doc,
            send_now.flatten(),
            Notify::Silent,
            line.random_id,
        );
        let posted = tokio::time::timeout(LINE_PATIENCE, posted).await;
        let refused =
            matches!(&posted, Ok(Err(error)) if !matches!(error.failure(), Failure::Retry(_)));
        let Some(kept) = self.waiting_lines.0.get_mut(id) else {
            return false;
        };
        match posted {
            Ok(Ok(message)) => kept.message = message,
            // It stays without one while its message waits.
            _ if refused => kept.message = -1,
            _ => {
                kept.tried = true;
                return false;
            }
        }
        true
    }

    /// Whether the running turn would take this message if it were an ordinary
    /// one. A command, such as `/queue /compact`, is a turn of its own.
    fn can_be_sent_now(&self, id: &str) -> bool {
        let Some(session) = self.held_session() else {
            return false;
        };
        let input = InputId::new(id).ok().and_then(|id| self.inputs.get(&id));
        let command = input.is_none_or(|(input, _, _)| {
            input.content.native_command || input.content.text.trim_start().starts_with('/')
        });
        let turn = live_turn(&session);
        let refused = turn.is_some() && turn == self.refused_in;
        !command && !refused && takes_mid_turn(&session, &Delivery::Turn)
    }

    /// Someone wants the agent to read this one now. The others keep waiting,
    /// in their order. Its line goes once the agent has it, which says enough.
    pub(super) async fn send_waiting_now(&mut self, message_id: i64) -> Option<String> {
        let waits = |work: &Self| {
            let found = work.held.iter().find(|id| {
                let input = work.inputs.get(*id);
                input.is_some_and(|(_, _, message)| *message == message_id)
            });
            found.cloned()
        };
        let Some(id) = waits(self) else {
            return Some(GONE.to_owned());
        };
        self.send_now.retain(|id| self.inputs.contains_key(id));
        self.send_now.insert(id.clone());
        if let Some((input, _, _)) = self.inputs.get_mut(&id)
            && input.delivery == Delivery::Queue
        {
            input.delivery = Delivery::Turn;
        }
        self.release_held().await;
        // It can have begun to review or to shorten its history since.
        waits(self).map(|_| {
            format!(
                "{} can't take it right now. It runs after this turn.",
                self.agent.agent_name
            )
        })
    }

    fn wait_for_the_turn(&self) -> Vec<(InputId, i64)> {
        let Some(session) = self.held_session() else {
            return Vec::new();
        };
        let turn = live_turn(&session);
        if self.turn.is_none() && turn.is_none() {
            return Vec::new();
        }
        let refused = turn.is_some() && turn == self.refused_in;
        self.held
            .iter()
            .filter_map(|id| Some((id, self.inputs.get(id)?)))
            .filter(|(_, (input, _, _))| refused || !takes_mid_turn(&session, &input.delivery))
            .map(|(id, (_, _, message_id))| (id.clone(), *message_id))
            .filter(|(_, message_id)| *message_id > 0)
            .collect()
    }

    /// Just after a start, its message has yet to come back from the ledger.
    fn still_to_come(&self, id: &str) -> bool {
        if InputId::new(id).is_ok_and(|id| self.inputs.contains_key(&id)) {
            return false;
        }
        self.agent.ledger.get(id).is_ok_and(|record| {
            record.is_some_and(|record| {
                matches!(record.state, InputState::Received | InputState::Pending)
            })
        })
    }
}

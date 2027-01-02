//! Who gets the answer to something this agent asked in a reply thread: the
//! work that asked, not a second one that knows nothing of it.

use super::*;

impl Runtime {
    /// Somebody answers this agent where one of its works asked something, in
    /// a thread with no work of its own: the answer goes to the work that
    /// asked. Someone it didn't ask and who may not steer it leaves its
    /// running turn alone.
    pub(super) async fn asked_from(
        &mut self,
        group: &GroupMessage,
        required: Operation,
        grants: Grants,
    ) -> Result<Option<i64>, LookupError> {
        let chat_id = group.chat_id;
        if group.command().is_some() || self.works_here(chat_id) {
            return Ok(None);
        }
        let reply = group.reply_to.as_ref().map(|reply| reply.message_id);
        let Some(work) = self.work_that_asked_in(chat_id, reply) else {
            return Ok(None);
        };
        let replies = group
            .reply_to
            .as_ref()
            .is_some_and(|reply| reply.author_user_id == self.config.bot_user_id);
        // In a thread it made for the question, any message answers it.
        let answers_us = replies
            || required == Operation::HandBack
            || matches!(self.is_own_thread(chat_id).await, Ok(true));
        if !answers_us || self.has_kept_session(chat_id).await? {
            return Ok(None);
        }
        if !self.works_here(work) && !self.has_kept_session(work).await? {
            return Ok(None);
        }
        let may = required == Operation::HandBack
            || grants.permits(Operation::Steer)
            || !self.turn_runs(work);
        Ok(may.then_some(work))
    }

    /// Also one that has not opened its session yet.
    fn works_here(&self, chat_id: i64) -> bool {
        let work = self.works.get(&chat_id);
        work.is_some_and(|work| !work.task.is_finished())
    }

    /// Asked like a message's own work is: one Inline can't answer for yet
    /// comes back with its message.
    pub(super) async fn has_kept_session(&mut self, chat_id: i64) -> Result<bool, LookupError> {
        self.look_up_for_message(chat_id).await?;
        let known = self.session_known(chat_id).await;
        known.map_err(LookupError::Passing)
    }

    /// The work that asked something in this chat: with that message, or the
    /// last one that did.
    pub(super) fn work_that_asked_in(&self, chat_id: i64, message: Option<i64>) -> Option<i64> {
        let ledger = &self.agent.ledger;
        let work = ledger.asked_in(chat_id, message).ok().flatten()?;
        // It may have moved on into a subthread since.
        Some(self.moved.get(&work).copied().unwrap_or(work))
    }

    /// This agent's answer is only kept, as [`Self::keeps_for_later`] does.
    pub(super) fn only_keeps(
        &self,
        work_chat: i64,
        group: &GroupMessage,
        required: Operation,
    ) -> bool {
        required == Operation::HandBack
            && group.author.kind.is_agent()
            && self.agent.ledger.halted(work_chat)
    }

    /// Someone stopped the work that asked: another agent's answer doesn't
    /// start it again. It reads the answer with their next message.
    pub(super) async fn keeps_for_later(
        &mut self,
        work_chat: i64,
        group: &GroupMessage,
        text: &str,
    ) -> bool {
        if !group.author.kind.is_agent() || !self.agent.ledger.halted(work_chat) {
            return false;
        }
        let Some(work) = self.works.get(&work_chat) else {
            return false;
        };
        let author_name = self.agent.names.of(group.author.user_id).await;
        let message = ContextMessage {
            message_id: group.message_id,
            author_name,
            role: ContextAuthorRole::Agent,
            reply_to: None,
            text: text.to_owned(),
        };
        work.tx.send(Command::Passive { message }).await.is_ok()
    }
}

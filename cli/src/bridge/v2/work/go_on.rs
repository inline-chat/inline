//! Work that was cut short goes on by itself.

use super::*;

impl Actor {
    /// Goes on with work that was cut short, as if `by` had written `text`
    /// under `message_id`: their access is checked again and it is recorded,
    /// so it runs once. Whether the agent has it, or it still waits its turn.
    /// `directed`: it was the lead's, who waits for the answer.
    pub(super) async fn go_on(
        &mut self,
        id: String,
        chat_id: i64,
        message_id: i64,
        by: i64,
        text: &str,
        directed: bool,
    ) -> bool {
        let begun = self.agent.ledger.begin(&id, chat_id, message_id, by);
        let Ok(crate::bridge::v2::ledger::Begin::New { .. }) = begun else {
            log::warn!(target: "inline::bridge::v2", "chat={} not continued: {begun:?}", self.chat_id);
            return false;
        };
        let Ok(input_id) = InputId::new(id.clone()) else {
            return false;
        };
        // What it answers can be in the chat this work moved out of.
        if chat_id != self.chat_id {
            let _ = self.agent.ledger.save_input_work(&id, self.chat_id);
        }
        if directed {
            self.lead_inputs.insert(input_id.clone());
        }
        self.went_on_by_itself.insert(input_id.clone());
        let origin = if by == self.agent.owner_user_id {
            Origin::Owner { user: UserId(by) }
        } else {
            Origin::Teammate { user: UserId(by) }
        };
        let input = Input {
            id: input_id.clone(),
            content: InputContent::text(text),
            origin,
            delivery: Delivery::Turn,
        };
        let pending = PendingInput {
            id: input_id.clone(),
            sender: UserId(by),
            required: Operation::StartWork,
        };
        self.consider.supersede();
        self.consider_lines.clear();
        self.inputs
            .insert(input_id, (input, pending.clone(), message_id));
        self.read_ready().await;
        Box::pin(self.run_input(pending)).await;
        let record = self.agent.ledger.get(&id).ok().flatten();
        record.is_some_and(|it| it.state != InputState::Failed)
    }

    /// What should go on still waits for its session: it doesn't any more.
    pub(super) fn drop_unsent(&mut self, id: &str) {
        if let Ok(id) = InputId::new(id)
            && self.held.contains(&id)
        {
            self.forget_input(&id);
            self.mark(&id, InputState::Discarded);
        }
    }
}

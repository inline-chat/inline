//! Voice messages wait for Inline's transcript (voice transcription, phase 0).
//!
//! The server transcribes a voice message sent without text in the
//! background, and edits the transcript into the message's text seconds
//! later. When it skips one (the sender turned transcription off, audio over
//! ten minutes, a failure), nothing arrives. So once the runtime decides to
//! act on a voice message with no text, it holds the input, saved in the
//! ledger, until the transcript edit or a deadline set by the audio's length:
//!
//! - the transcript first: the agent gets it as the message's text, and the
//!   audio is never downloaded;
//! - the deadline first: the agent gets the audio, as before, and a later
//!   transcript follows as its own input;
//! - a restart: each hold resumes from the ledger, and Inline is asked for
//!   the message again.
//!
//! A hold that stopped waiting keeps its input, saved with its text, until
//! the work writes it to the harness or settles it (`Ledger::set`, in the
//! same transaction). A restart in between hands it to the work again, so
//! no input is lost between the hold and the work, and none goes twice.
//!
//! `/stop` and the apps' Stop drop the thread's holds.

use inline_agent_bridge::InputAttachment;
use serde::{Deserialize, Serialize};

use super::*;
use crate::bridge::v2::ledger::{VoiceHoldRecord, VoiceHoldState};

/// The shortest wait: the server usually answers within a few seconds.
const BASE_WAIT_MS: u64 = 15_000;
const MAX_WAIT_MS: u64 = 90_000;
/// The server never transcribes longer audio.
const MAX_TRANSCRIBED_MS: u64 = 600_000;
/// After the audio went out, how long a transcript still follows it.
const LATE_TRANSCRIPT_WINDOW_MS: i64 = 10 * 60 * 1000;
/// Like v1: past this many open holds, voice goes out right away.
const MAX_OPEN_HOLDS: usize = 64;
/// The apps drop "working" after a few seconds unless it is repeated.
const WORKING_REFRESH: Duration = Duration::from_secs(3);
const WORKING_SEND_TIMEOUT: Duration = Duration::from_secs(2);

/// What a message's text is, for voice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum VoiceText {
    /// Not a voice message.
    NotVoice,
    /// No text and never edited: a transcript may still come.
    Awaiting { duration_ms: Option<u64> },
    /// No text, and none will come: too long to transcribe, or edited and
    /// still empty.
    Missing,
    /// Text the server edited in: the transcript.
    Transcript { duration_ms: Option<u64> },
    /// Sent with text: the sender's own caption, so the audio matters.
    Caption,
}

impl VoiceText {
    pub(super) fn of(message: &MessageRecord) -> Self {
        let inline_client::MessageContent::Media {
            kind: inline_client::MediaKind::Voice,
            caption,
            duration_ms,
            ..
        } = &message.content
        else {
            return Self::NotVoice;
        };
        let duration_ms = *duration_ms;
        let has_text = caption
            .as_deref()
            .is_some_and(|caption| !caption.trim().is_empty());
        // The server only transcribes voice sent without text, and writes
        // the transcript with an edit.
        match (has_text, message.metadata.edit_timestamp.is_some()) {
            (true, true) => Self::Transcript { duration_ms },
            (true, false) => Self::Caption,
            (false, true) => Self::Missing,
            (false, false) if duration_ms.is_some_and(|ms| ms > MAX_TRANSCRIBED_MS) => {
                Self::Missing
            }
            (false, false) => Self::Awaiting { duration_ms },
        }
    }
}

/// How long a voice message waits for its transcript: 15 s plus half its
/// length, at most 90 s.
pub(super) fn wait_ms(duration_ms: Option<u64>) -> u64 {
    BASE_WAIT_MS
        .saturating_add(duration_ms.unwrap_or_default() / 2)
        .min(MAX_WAIT_MS)
}

/// " (1:05)", or nothing when the length is unknown.
fn length(duration_ms: Option<u64>) -> String {
    duration_ms.map_or_else(String::new, |ms| {
        let seconds = ms.div_ceil(1000);
        format!(" ({}:{:02})", seconds / 60, seconds % 60)
    })
}

pub(super) fn transcript_text(duration_ms: Option<u64>, transcript: &str) -> String {
    format!(
        "Voice message{}, transcribed by Inline:\n\n{transcript}",
        length(duration_ms)
    )
}

const REVIEW_AUDIO: &str = "Review the attached voice message";
const NO_TRANSCRIPT: &str =
    "Inline hasn't transcribed it yet; if a transcript arrives, it follows as a separate message.";

fn audio_text(duration_ms: Option<u64>) -> String {
    format!("{REVIEW_AUDIO}{}. {NO_TRANSCRIPT}", length(duration_ms))
}

/// Whether a voice message's text is ours, not its sender's.
pub(in crate::bridge::v2) fn is_audio_text(text: &str) -> bool {
    text.starts_with(REVIEW_AUDIO) && text.ends_with(NO_TRANSCRIPT)
}

fn follow_up_text(message_id: i64, transcript: &str) -> String {
    format!(
        "Transcript of the voice message you received earlier (message {message_id}), transcribed by Inline:\n\n{transcript}"
    )
}

pub(super) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

/// A held input and how it goes to the work once its text is known.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct Held {
    /// Without text; the audio's attachment is not downloaded yet.
    pub input: Input,
    pub sender: i64,
    pub required: Operation,
    pub answer_reply: bool,
    pub reply_to: Option<i64>,
    /// The Skilled Agent the input runs as, applied once its text is known.
    pub agent_id: Option<i64>,
    /// The work that asked for it, in another chat.
    #[serde(default)]
    pub work: Option<i64>,
}

impl VoiceHoldRecord {
    fn held(&self) -> Option<Held> {
        serde_json::from_str(&self.held)
            .map_err(|error| {
                log::warn!(target: "inline::bridge::v2", "voice hold {} unreadable: {error}", self.input_id);
            })
            .ok()
    }

    fn duration(&self) -> Option<u64> {
        self.duration_ms.and_then(|ms| u64::try_from(ms).ok())
    }

    fn waiting(&self) -> bool {
        self.state == VoiceHoldState::Waiting
    }

    /// When the hold next needs attention: its deadline, or the end of the
    /// late-transcript window once the audio went out.
    fn due_ms(&self) -> i64 {
        if self.waiting() {
            self.deadline_at_ms
        } else {
            self.deadline_at_ms
                .saturating_add(LATE_TRANSCRIPT_WINDOW_MS)
        }
    }
}

impl Runtime {
    /// Holds an acted-on voice message until its transcript or deadline.
    /// False when it should go out now instead.
    pub(super) async fn hold_voice(
        &mut self,
        chat_id: i64,
        message_id: i64,
        duration_ms: Option<u64>,
        held: &Held,
    ) -> bool {
        let open = self
            .voice_holds
            .values()
            .filter(|hold| hold.waiting())
            .count();
        if open >= MAX_OPEN_HOLDS {
            log::warn!(target: "inline::bridge::v2", "chat={chat_id} message={message_id} voice not held: {open} already waiting");
            return false;
        }
        let record = VoiceHoldRecord {
            input_id: held.input.id.as_str().to_owned(),
            chat_id,
            message_id,
            duration_ms: duration_ms.and_then(|ms| i64::try_from(ms).ok()),
            deadline_at_ms: now_ms().saturating_add(wait_ms(duration_ms) as i64),
            state: VoiceHoldState::Waiting,
            held: match serde_json::to_string(held) {
                Ok(held) => held,
                Err(error) => {
                    log::warn!(target: "inline::bridge::v2", "chat={chat_id} voice not held: {error}");
                    return false;
                }
            },
            text: None,
        };
        if let Err(error) = self.agent.ledger.hold_voice(&record) {
            log::warn!(target: "inline::bridge::v2", "chat={chat_id} voice not held: {error}");
            return false;
        }
        log::debug!(
            target: "inline::bridge::v2",
            "chat={chat_id} message={message_id} voice held for its transcript, {} ms",
            record.deadline_at_ms - now_ms()
        );
        self.voice_holds.insert(record.input_id.clone(), record);
        // Show the sender the agent has it while it waits.
        self.voice_working_due = None;
        self.refresh_voice_working();
        true
    }

    /// A later copy of a message (its transcript edit, a replay). True when
    /// it belonged to a hold and needs nothing more.
    pub(super) async fn voice_update(&mut self, message: &MessageRecord) -> bool {
        if self.voice_holds.is_empty() || VoiceText::of(message) == VoiceText::NotVoice {
            return false;
        }
        let id = input_id(
            self.config.bot_user_id,
            message.chat_id.get(),
            message.message_id.get(),
            "direct",
        );
        let Some(hold) = self.voice_holds.get(&id).cloned() else {
            return false;
        };
        if let VoiceText::Transcript { .. } = VoiceText::of(message)
            && let Some(content) = crate::bridge::runtime::normalize_inbound_content(
                &message.content,
                &message.metadata.entities,
                self.config.bot_user_id,
            )
        {
            self.transcribed(hold, &content.text).await;
        }
        true
    }

    /// The transcript arrived: it goes out as the held input, or after the
    /// audio as a follow-up.
    async fn transcribed(&mut self, hold: VoiceHoldRecord, transcript: &str) {
        self.voice_holds.remove(&hold.input_id);
        if hold.waiting() {
            let text = transcript_text(hold.duration(), transcript);
            match self.agent.ledger.voice_handoff(&hold.input_id, Some(&text)) {
                Ok(true) => {}
                // Stopped meanwhile.
                Ok(false) => return,
                // It still goes out, just not again after a restart.
                Err(error) => {
                    log::warn!(target: "inline::bridge::v2", "chat={} voice transcript not saved: {error}", hold.chat_id);
                }
            }
            self.deliver_voice(VoiceHoldRecord {
                state: VoiceHoldState::Transcript,
                text: Some(text),
                ..hold
            })
            .await;
            return;
        }
        let Some(mut held) = hold.held() else {
            self.forget_voice_hold(&hold.input_id);
            return;
        };
        let id = input_id(
            self.config.bot_user_id,
            hold.chat_id,
            hold.message_id,
            "voice-transcript",
        );
        let Ok(follow_up_id) = InputId::new(id.clone()) else {
            return;
        };
        held.input.id = follow_up_id;
        held.input.content.context = None;
        held.input.delivery = Delivery::Turn;
        let Ok(saved) = serde_json::to_string(&held) else {
            return;
        };
        let follow_up = VoiceHoldRecord {
            input_id: id,
            state: VoiceHoldState::FollowUp,
            held: saved,
            text: Some(follow_up_text(hold.message_id, transcript)),
            ..hold.clone()
        };
        match self
            .agent
            .ledger
            .voice_follow_up(&hold.input_id, &follow_up, held.sender)
        {
            Ok(true) => self.deliver_voice(follow_up).await,
            Ok(false) => {}
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={} voice transcript not recorded: {error}", hold.chat_id);
            }
        }
    }

    /// The deadline passed first: the audio goes out, and the hold stays for
    /// a late transcript.
    async fn voice_deadline(&mut self, hold: VoiceHoldRecord) {
        match self.agent.ledger.voice_handoff(&hold.input_id, None) {
            Ok(true) => {}
            // Stopped meanwhile.
            Ok(false) => {
                self.voice_holds.remove(&hold.input_id);
                return;
            }
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={} voice audio not saved: {error}", hold.chat_id);
            }
        }
        if let Some(open) = self.voice_holds.get_mut(&hold.input_id) {
            open.state = VoiceHoldState::Audio;
        }
        self.deliver_voice(VoiceHoldRecord {
            state: VoiceHoldState::Audio,
            ..hold
        })
        .await;
    }

    /// Hands a hold's input to the work as the ledger saved it: with its
    /// audio, or with its text. Until the work writes it, a restart does
    /// this again.
    async fn deliver_voice(&mut self, hold: VoiceHoldRecord) {
        let Some(held) = hold.held() else {
            self.forget_voice_hold(&hold.input_id);
            return;
        };
        let (text, attachments) = if hold.state == VoiceHoldState::Audio {
            let attachments = crate::bridge::runtime::materialize_inbound_attachments(
                &held.input.content.attachments,
                &self.config.attachments_dir,
            )
            .await;
            (audio_text(hold.duration()), attachments)
        } else {
            (hold.text.clone().unwrap_or_default(), Vec::new())
        };
        // Tests: the bridge stops right here.
        #[cfg(test)]
        if self.voice_stops_before_handoff {
            return;
        }
        self.send_held(&hold, held, text, attachments).await;
    }

    async fn send_held(
        &mut self,
        hold: &VoiceHoldRecord,
        mut held: Held,
        text: String,
        attachments: Vec<InputAttachment>,
    ) {
        held.input.content.text = self.as_skilled_agent(held.agent_id, text).await;
        held.input.content.attachments = attachments;
        let pending = PendingInput {
            id: held.input.id.clone(),
            sender: UserId(held.sender),
            required: held.required,
        };
        let id = held.input.id.as_str().to_owned();
        // Its message is in the other chat: nothing there replies to it.
        let work = held.work.unwrap_or(hold.chat_id);
        let message_id = held.work.map_or(hold.message_id, |_| 0);
        let opened = self
            .ensure_work(work, None)
            .await
            .map_err(|error| error.to_string());
        let sent = match opened {
            Ok(()) => self
                .send_input(
                    work,
                    held.input,
                    pending,
                    message_id,
                    held.answer_reply,
                    held.reply_to,
                )
                .await
                .map_err(|error| error.to_string()),
            Err(error) => {
                let _ = self.agent.ledger.set(&id, InputState::Failed);
                Err(error)
            }
        };
        if let Err(error) = sent {
            // Nothing reached the agent, so no late transcript follows it.
            self.forget_voice_hold(&hold.input_id);
            log::warn!(target: "inline::bridge::v2", "chat={} voice message not delivered: {error}", hold.chat_id);
            self.reply(
                hold.chat_id,
                hold.message_id,
                &format!(
                    "{} could not take this voice message: {error}",
                    self.config.agent_name
                ),
            )
            .await;
        }
    }

    /// The Skilled Agent's instructions around `text`, as the input had them
    /// when it was held.
    pub(super) async fn as_skilled_agent(&self, agent_id: Option<i64>, text: String) -> String {
        let (Some(agent_id), Some((resolver, _))) = (agent_id, &self.agent_profiles) else {
            return text;
        };
        match resolver.resolve(agent_id).await {
            Some(agent) if agent.bot_user_id == self.config.bot_user_id => {
                skills::specialized_task(self.config.vocabulary, &agent, &text)
            }
            _ => text,
        }
    }

    fn forget_voice_hold(&mut self, input_id: &str) {
        self.voice_holds.remove(input_id);
        if let Err(error) = self.agent.ledger.remove_voice_hold(input_id) {
            log::warn!(target: "inline::bridge::v2", "voice hold not removed: {error}");
        }
    }

    /// A voice message was deleted while it waited for its transcript.
    pub(super) async fn cancel_voice_hold(&mut self, input_id: &str) {
        let Some(hold) = self.voice_holds.get(input_id).cloned() else {
            return;
        };
        let chat_id = hold.chat_id;
        self.forget_voice_hold(input_id);
        self.drop_voice(&hold).await;
        self.send_voice_working(chat_id, false);
        self.voice_working_due = None;
        self.refresh_voice_working();
    }

    /// The thread's work hears of one that no longer goes out.
    async fn drop_voice(&self, hold: &VoiceHoldRecord) {
        if hold.waiting()
            && let Some(held) = hold.held()
        {
            self.drop_input(hold.chat_id, held.input, hold.message_id)
                .await;
        }
    }

    /// `/stop` and the apps' Stop: the thread's voice messages stop waiting
    /// and their late transcripts no longer follow. How many were still
    /// waiting.
    pub(super) async fn cancel_voice_holds(&mut self, chat_id: i64) -> usize {
        let holds: Vec<VoiceHoldRecord> = self
            .voice_holds
            .values()
            .filter(|hold| hold.chat_id == chat_id)
            .cloned()
            .collect();
        for hold in &holds {
            if hold.waiting() {
                let _ = self.agent.ledger.set(&hold.input_id, InputState::Discarded);
            }
            self.forget_voice_hold(&hold.input_id);
            self.drop_voice(hold).await;
        }
        let waiting = holds.iter().filter(|hold| hold.waiting()).count();
        if waiting > 0 {
            self.send_voice_working(chat_id, false);
        }
        waiting
    }

    pub(super) fn waits_for_voice(&self, chat_id: i64) -> bool {
        let mut holds = self.voice_holds.values();
        holds.any(|hold| hold.chat_id == chat_id && hold.waiting())
    }

    /// When the run loop next calls [`Self::voice_tick`].
    pub(super) fn voice_wake(&self) -> Option<tokio::time::Instant> {
        let due_ms = self
            .voice_holds
            .values()
            .map(VoiceHoldRecord::due_ms)
            .min()?;
        let wait = u64::try_from(due_ms.saturating_sub(now_ms())).unwrap_or_default();
        let due = tokio::time::Instant::now() + Duration::from_millis(wait);
        Some(match self.voice_working_due {
            Some(working) if self.awaiting_voice() => due.min(working),
            _ => due,
        })
    }

    /// Delivers holds past their deadline, drops late-transcript windows that
    /// ended, and keeps "working" showing for the rest.
    pub(super) async fn voice_tick(&mut self, now_ms: i64) {
        let mut due: Vec<VoiceHoldRecord> = self
            .voice_holds
            .values()
            .filter(|hold| hold.due_ms() <= now_ms)
            .cloned()
            .collect();
        due.sort_by_key(|hold| hold.deadline_at_ms);
        for hold in due {
            if hold.waiting() {
                self.voice_deadline(hold).await;
            } else {
                self.voice_holds.remove(&hold.input_id);
                if let Err(error) = self.agent.ledger.end_voice_window(&hold.input_id) {
                    log::warn!(target: "inline::bridge::v2", "voice hold not removed: {error}");
                }
            }
        }
        self.refresh_voice_working();
    }

    fn awaiting_voice(&self) -> bool {
        self.voice_holds.values().any(VoiceHoldRecord::waiting)
    }

    fn refresh_voice_working(&mut self) {
        let now = tokio::time::Instant::now();
        if self.voice_working_due.is_some_and(|due| due > now) {
            return;
        }
        let chats: HashSet<i64> = self
            .voice_holds
            .values()
            .filter(|hold| hold.waiting())
            .map(|hold| hold.chat_id)
            .collect();
        if chats.is_empty() {
            self.voice_working_due = None;
            return;
        }
        self.voice_working_due = Some(now + WORKING_REFRESH);
        for chat_id in chats {
            self.send_voice_working(chat_id, true);
        }
    }

    /// Best effort and off the run loop, like the work's own "working".
    fn send_voice_working(&mut self, chat_id: i64, working: bool) {
        #[cfg(test)]
        self.voice_working_sent.push((chat_id, working));
        let bot = self.agent.bot.clone();
        tokio::spawn(async move {
            let _ = tokio::time::timeout(
                WORKING_SEND_TIMEOUT,
                api::send_working(&bot, chat_id, working),
            )
            .await;
        });
    }

    /// Inputs a previous run saved in a hold, waiting or going to the work:
    /// `recover` must not report them as lost.
    pub(super) fn saved_voice_holds(&self) -> HashSet<String> {
        self.agent
            .ledger
            .voice_holds()
            .unwrap_or_default()
            .into_iter()
            .filter(|hold| hold.state != VoiceHoldState::Late)
            .map(|hold| hold.input_id)
            .collect()
    }

    /// After a restart: an input that was going to the work, which never
    /// wrote it, goes again. Each other saved hold looks its message up
    /// again. A transcript goes out now; otherwise the hold waits out its
    /// original deadline, or goes out with its audio if that passed.
    pub(super) async fn resume_voice_holds(&mut self) {
        let holds = match self.agent.ledger.voice_holds() {
            Ok(holds) => holds,
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "voice holds unreadable: {error}");
                return;
            }
        };
        let now = now_ms();
        for mut hold in holds {
            let unwritten = self
                .agent
                .ledger
                .get(&hold.input_id)
                .ok()
                .flatten()
                .is_some_and(|record| {
                    matches!(record.state, InputState::Received | InputState::Pending)
                });
            match hold.state {
                VoiceHoldState::Transcript | VoiceHoldState::FollowUp if unwritten => {
                    self.deliver_voice(hold).await;
                    continue;
                }
                // Audio the work never wrote waits again, past its deadline:
                // a transcript Inline has by now stands in for it.
                VoiceHoldState::Waiting | VoiceHoldState::Audio if unwritten => {
                    hold.state = VoiceHoldState::Waiting;
                }
                VoiceHoldState::Audio | VoiceHoldState::Late if hold.due_ms() > now => {
                    hold.state = VoiceHoldState::Late;
                }
                _ => {
                    self.forget_voice_hold(&hold.input_id);
                    continue;
                }
            }
            self.voice_holds.insert(hold.input_id.clone(), hold.clone());
            if let Some(transcript) = self
                .voice_transcript_in_inline(hold.chat_id, hold.message_id)
                .await
            {
                self.transcribed(hold, &transcript).await;
            }
        }
        self.voice_tick(now_ms()).await;
    }

    /// The message's text as Inline holds it now.
    async fn voice_transcript_in_inline(&self, chat_id: i64, message_id: i64) -> Option<String> {
        #[cfg(test)]
        let fetched: Result<Vec<proto::Message>, String> = self
            .voice_lookups
            .get(&(chat_id, message_id))
            .cloned()
            .map(|message| vec![message])
            .ok_or_else(|| "not in this test's Inline".to_owned());
        #[cfg(not(test))]
        let fetched = api::get_messages(&self.agent.bot, chat_id, vec![message_id])
            .await
            .map_err(|error| error.to_string());
        match fetched {
            Ok(messages) => text_of(messages, message_id),
            Err(error) => {
                log::warn!(target: "inline::bridge::v2", "chat={chat_id} voice message lookup failed: {error}");
                None
            }
        }
    }
}

/// A looked-up message's text, when it has any.
fn text_of(messages: Vec<proto::Message>, message_id: i64) -> Option<String> {
    messages
        .into_iter()
        .find(|message| message.id == message_id)
        .and_then(|message| message.message)
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn voice(caption: Option<&str>, edited: bool, duration_ms: Option<u64>) -> MessageRecord {
        MessageRecord {
            chat_id: InlineId::new(9),
            message_id: InlineId::new(1),
            sender_id: InlineId::new(1),
            timestamp: 1,
            is_outgoing: false,
            reply_to_message_id: None,
            transaction: None,
            content: inline_client::MessageContent::Media {
                kind: inline_client::MediaKind::Voice,
                file_id: "v".into(),
                url: None,
                mime_type: None,
                file_name: None,
                caption: caption.map(str::to_owned),
                size_bytes: None,
                width: None,
                height: None,
                duration_ms,
            },
            metadata: inline_client::MessageMetadata {
                edit_timestamp: edited.then_some(2),
                ..Default::default()
            },
        }
    }

    #[test]
    fn the_wait_grows_with_the_audio_and_stops_at_ninety_seconds() {
        assert_eq!(wait_ms(None), 15_000);
        assert_eq!(wait_ms(Some(0)), 15_000);
        assert_eq!(wait_ms(Some(42_000)), 36_000);
        assert_eq!(wait_ms(Some(150_000)), 90_000);
        assert_eq!(wait_ms(Some(600_000)), 90_000);
    }

    #[test]
    fn only_voice_without_text_that_can_be_transcribed_waits() {
        assert_eq!(
            VoiceText::of(&voice(None, false, Some(42_000))),
            VoiceText::Awaiting {
                duration_ms: Some(42_000)
            }
        );
        assert_eq!(
            VoiceText::of(&voice(Some("  "), false, None)),
            VoiceText::Awaiting { duration_ms: None }
        );
        assert_eq!(
            VoiceText::of(&voice(None, false, Some(600_000))),
            VoiceText::Awaiting {
                duration_ms: Some(600_000)
            }
        );
        assert_eq!(
            VoiceText::of(&voice(None, false, Some(600_001))),
            VoiceText::Missing
        );
        assert_eq!(VoiceText::of(&voice(None, true, None)), VoiceText::Missing);
        assert_eq!(
            VoiceText::of(&voice(Some("hello"), true, Some(3_000))),
            VoiceText::Transcript {
                duration_ms: Some(3_000)
            }
        );
        assert_eq!(
            VoiceText::of(&voice(Some("listen"), false, None)),
            VoiceText::Caption
        );
        let mut text = voice(None, false, None);
        text.content = inline_client::MessageContent::Text { text: "hi".into() };
        assert_eq!(VoiceText::of(&text), VoiceText::NotVoice);
    }

    #[test]
    fn a_looked_up_message_gives_its_own_text() {
        let message = |id: i64, text: Option<&str>| proto::Message {
            id,
            message: text.map(str::to_owned),
            ..Default::default()
        };
        assert_eq!(
            text_of(
                vec![message(4, Some("other")), message(5, Some(" Hello. \n"))],
                5
            )
            .as_deref(),
            Some("Hello.")
        );
        assert_eq!(text_of(vec![message(5, Some("  "))], 5), None);
        assert_eq!(text_of(vec![message(5, None)], 5), None);
        assert_eq!(text_of(vec![message(4, Some("other"))], 5), None);
    }

    #[test]
    fn texts_name_the_voice_message_and_its_length() {
        assert_eq!(
            transcript_text(Some(65_000), "Ship it."),
            "Voice message (1:05), transcribed by Inline:\n\nShip it."
        );
        assert_eq!(
            transcript_text(None, "Ship it."),
            "Voice message, transcribed by Inline:\n\nShip it."
        );
        assert!(audio_text(Some(1_200)).starts_with("Review the attached voice message (0:02)."));
        assert!(follow_up_text(12, "Ship it.").contains("(message 12)"));
    }
}

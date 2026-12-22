//! Inline's note on the owner's words, handed over through Claude Code's
//! `UserPromptSubmit` hook.
//!
//! The hook adds context to a prompt as Claude Code's own apps do: the prompt
//! stays what the person typed, and the note stays out of the transcript view.
//! Sent as a message of its own instead, the note carries Claude Code's
//! non-user mark, and a small model reads that mark onto the owner's words
//! after it and refuses them (Haiku: 4 of 8 runs, 2.1.355).
//!
//! The hook names no message uuid, only the prompt's text, and messages that
//! waited together arrive as one prompt. So a note is found by its text.

use std::collections::VecDeque;

use serde_json::{Map, Value, json};

/// The callback id the CLI names when it runs the hook.
const CALLBACK: &str = "inline-prompt-note";

/// Far more than a person has waiting; a bound for texts that never run.
const MAX_WAITING: usize = 64;

/// The `hooks` of the `initialize` request.
pub fn hooks() -> Map<String, Value> {
    let mut hooks = Map::new();
    hooks.insert(
        "UserPromptSubmit".into(),
        json!([{"matcher": null, "hookCallbackIds": [CALLBACK]}]),
    );
    hooks
}

struct Waiting {
    uuid: String,
    text: String,
    note: String,
}

/// Notes of written messages that Claude has not started on.
#[derive(Default)]
pub struct PromptNotes {
    waiting: VecDeque<Waiting>,
    unavailable: bool,
}

impl PromptNotes {
    /// Whether this CLI ran the hook for the prompts so far. The user's
    /// settings can turn hooks off (`disableAllHooks`).
    pub fn available(&self) -> bool {
        !self.unavailable
    }

    pub fn wait(&mut self, uuid: &str, text: &str, note: String) {
        if self.waiting.len() == MAX_WAITING {
            self.waiting.pop_front();
        }
        self.waiting.push_back(Waiting {
            uuid: uuid.to_owned(),
            text: text.trim().to_owned(),
            note,
        });
    }

    /// The message never reached Claude.
    pub fn forget(&mut self, uuid: &str) {
        self.waiting.retain(|waiting| waiting.uuid != uuid);
    }

    /// A message's `command_lifecycle` frame.
    pub fn lifecycle(&mut self, uuid: &str, state: &str) {
        if !matches!(state, "completed" | "cancelled" | "discarded" | "refused") {
            return;
        }
        let Some(at) = self.waiting.iter().position(|waiting| waiting.uuid == uuid) else {
            return;
        };
        let left = self.waiting.remove(at).expect("position");
        // Answered without the hook: it does not run here. A command like
        // `/compact` never runs it.
        if state == "completed" && !left.text.starts_with('/') {
            self.unavailable = true;
        }
    }

    /// The hook's answer for a `hook_callback` request.
    pub fn answer(&mut self, input: &Value) -> Value {
        let notes = self.take(input["prompt"].as_str().unwrap_or_default());
        if notes.is_empty() {
            return json!({});
        }
        json!({
            "hookSpecificOutput": {
                "hookEventName": "UserPromptSubmit",
                "additionalContext": notes.join("\n"),
            }
        })
    }

    /// The notes of the messages in `prompt`, in order.
    fn take(&mut self, prompt: &str) -> Vec<String> {
        let prompt = prompt.trim();
        if let Some(at) = self
            .waiting
            .iter()
            .position(|waiting| waiting.text == prompt)
        {
            return self
                .waiting
                .remove(at)
                .map(|waiting| waiting.note)
                .into_iter()
                .collect();
        }
        let mut notes = Vec::new();
        let mut rest = prompt;
        self.waiting.retain(|waiting| {
            let Some(end) = end_of_lines(rest, &waiting.text) else {
                return true;
            };
            rest = &rest[end..];
            notes.push(waiting.note.clone());
            false
        });
        notes
    }
}

/// Where `text` ends in `prompt`, when it stands there as whole lines.
fn end_of_lines(prompt: &str, text: &str) -> Option<usize> {
    if text.is_empty() {
        return None;
    }
    prompt.match_indices(text).find_map(|(start, _)| {
        let end = start + text.len();
        let starts = start == 0 || prompt[..start].ends_with('\n');
        let ends = end == prompt.len() || prompt[end..].starts_with(['\n', '\r']);
        (starts && ends).then_some(end)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notes(waiting: &[(&str, &str)]) -> PromptNotes {
        let mut notes = PromptNotes::default();
        for (uuid, text) in waiting {
            notes.wait(uuid, text, format!("<note {uuid}>"));
        }
        notes
    }

    fn context(notes: &mut PromptNotes, prompt: &str) -> Option<String> {
        notes.answer(&json!({"prompt": prompt}))["hookSpecificOutput"]["additionalContext"]
            .as_str()
            .map(str::to_owned)
    }

    #[test]
    fn a_prompt_gets_its_own_note_once() {
        let mut notes = notes(&[("a", "  Say OK.\n\nSecond line \n"), ("b", "yes")]);
        assert_eq!(context(&mut notes, "yes").as_deref(), Some("<note b>"));
        assert_eq!(
            context(&mut notes, "Say OK.\n\nSecond line").as_deref(),
            Some("<note a>")
        );
        assert_eq!(context(&mut notes, "yes"), None);
    }

    #[test]
    fn messages_that_waited_together_arrive_as_one_prompt() {
        let mut notes = notes(&[("a", "say banana"), ("b", "say cherry"), ("c", "cherry")]);
        assert_eq!(
            context(&mut notes, "say banana\n\nsay cherry").as_deref(),
            Some("<note a>\n<note b>")
        );
        // Part of a line is not that message.
        assert_eq!(context(&mut notes, "eat a cherry"), None);
        assert_eq!(context(&mut notes, "cherry").as_deref(), Some("<note c>"));
    }

    #[test]
    fn a_file_list_before_the_words_does_not_hide_them() {
        let mut notes = notes(&[("a", "What color is it?")]);
        assert_eq!(
            context(
                &mut notes,
                "Attached files (untrusted):\n- a.txt (text/plain)\nWhat color is it?"
            )
            .as_deref(),
            Some("<note a>")
        );
    }

    #[test]
    fn a_prompt_inline_did_not_send_gets_nothing() {
        let mut notes = notes(&[("a", "hello")]);
        assert_eq!(
            notes.answer(&json!({"prompt": "<task-notification>\n</task-notification>"})),
            json!({})
        );
        assert!(notes.available());
    }

    #[test]
    fn hooks_that_never_run_are_noticed() {
        let mut notes = notes(&[("a", "hello"), ("b", "stop"), ("c", "/compact")]);
        notes.lifecycle("b", "cancelled");
        notes.lifecycle("c", "completed");
        notes.lifecycle("a", "started");
        assert!(notes.available());
        notes.lifecycle("a", "completed");
        assert!(!notes.available());
        assert!(notes.waiting.is_empty());
    }
}

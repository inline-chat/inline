//! Every file a turn's own edits changed, in one row above its answer. Counts
//! add up the edits: a line written twice counts twice.

use super::*;

/// How much of the diffs the row shows; the counts cover all of each.
const MAX_CHARS: usize = 24_000;
/// Files the row lists, only for safety: Inline refuses larger messages.
const MAX_FILES: usize = 300;

#[derive(Default)]
pub(super) struct Edits {
    files: Vec<Edited>,
}

struct Edited {
    path: String,
    /// The path before a move.
    before: Option<String>,
    change: DiffChange,
    diff: Option<String>,
    counts: (usize, usize),
}

impl Edited {
    fn add_diff(&mut self, diff: Option<String>) {
        let Some(diff) = diff else { return };
        let text = self.diff.get_or_insert_default();
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(&diff);
    }
}

/// What Claude and Codex plan and remember in their own folders: no part of
/// the work.
fn is_note_to_self(path: &Path) -> bool {
    let parts: Vec<_> = path.iter().filter_map(|part| part.to_str()).collect();
    let within = |a: &str, b: &str| parts.windows(2).any(|at| at == [a, b]);
    let own = [
        (".claude", "projects"),
        (".claude", "plans"),
        (".codex", "memories"),
    ];
    own.iter().any(|(a, b)| within(a, b))
}

impl Edits {
    pub(super) fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    pub(super) fn add(&mut self, changes: &[FileDiff], folder: Option<&Path>) {
        for change in changes {
            if !is_note_to_self(&change.path) {
                self.add_one(change, folder);
            }
        }
    }

    fn add_one(&mut self, change: &FileDiff, folder: Option<&Path>) {
        let path = |path: &Path| relative(&path.display().to_string(), folder);
        let at = path(&change.path);
        let known = self.files.iter().position(|file| file.path == at);
        let index = known.unwrap_or_else(|| {
            self.files.push(Edited {
                path: at,
                before: None,
                change: match change.change {
                    FileChangeKind::Add => DiffChange::Added,
                    _ => DiffChange::Modified,
                },
                diff: None,
                counts: (0, 0),
            });
            self.files.len() - 1
        });
        let file = &mut self.files[index];
        match &change.change {
            // Made and gone again in one turn: nothing is left of it.
            FileChangeKind::Delete if file.change == DiffChange::Added => {
                self.files.remove(index);
                return;
            }
            FileChangeKind::Delete => file.change = DiffChange::Deleted,
            FileChangeKind::Update { moved_to: Some(to) } => {
                let old = std::mem::replace(&mut file.path, path(to));
                if file.before.as_ref() == Some(&file.path) {
                    // Back where it was.
                    file.before = None;
                    file.change = DiffChange::Modified;
                } else if file.change != DiffChange::Added {
                    file.change = DiffChange::Renamed;
                    file.before.get_or_insert(old);
                }
            }
            // Written again after it was deleted.
            _ if file.change == DiffChange::Deleted => file.change = DiffChange::Modified,
            _ => {}
        }
        let (added, removed) = line_counts(change);
        file.counts = (file.counts.0 + added, file.counts.1 + removed);
        file.add_diff(display_diff(change));
        if matches!(change.change, FileChangeKind::Update { moved_to: Some(_) }) {
            self.moved(index);
        }
    }

    /// The file moved to where the row has another: they are one now.
    fn moved(&mut self, index: usize) {
        let moved = self.files.remove(index);
        let there = self.files.iter_mut().find(|file| file.path == moved.path);
        let Some(there) = there else {
            self.files.insert(index, moved);
            return;
        };
        there.change = match (moved.change, there.change) {
            (DiffChange::Added, DiffChange::Added) => DiffChange::Added,
            (DiffChange::Added, _) => DiffChange::Modified,
            (change, _) => change,
        };
        there.before = moved.before;
        there.counts.0 += moved.counts.0;
        there.counts.1 += moved.counts.1;
        there.add_diff(moved.diff);
    }

    /// "Edited 4 files · +61 −12", with a diff per file in it. Without
    /// `diffs`, for a message that is full already, only names and counts.
    pub(super) fn write(&self, builder: &mut DocBuilder, diffs: bool) {
        if self.is_empty() {
            return;
        }
        let count = self.files.len();
        let noun = if count == 1 { "file" } else { "files" };
        let sum = |of: fn(&Edited) -> usize| self.files.iter().map(of).sum();
        let meta = counts_meta(sum(|file| file.counts.0), sum(|file| file.counts.1));
        builder.disclosure(
            &format!("Edited {count} {noun}"),
            meta.as_deref(),
            ActivityKind::Edit,
            Status::Done,
            |inner| {
                let mut left = if diffs { MAX_CHARS } else { 0 };
                for file in self.files.iter().take(MAX_FILES) {
                    let shown = file.diff.as_deref().map(|diff| head(diff, left));
                    left -= shown.as_ref().map_or(0, |(text, _)| text.chars().count());
                    inner.edited_file(EditedFile {
                        path: &file.path,
                        before: file.before.as_deref(),
                        change: file.change,
                        diff: shown.as_ref().map(|(text, _)| text.as_str()),
                        cut: shown.as_ref().is_some_and(|(_, cut)| *cut),
                        counts: file.diff.is_some().then_some(file.counts),
                    });
                }
                if count > MAX_FILES {
                    inner.paragraph(&format!("And {} more files.", count - MAX_FILES));
                }
            },
        );
    }
}

/// The first whole lines of a diff, and whether it goes on after them. One
/// file takes at most half of what is left, so the next ones show too.
pub(super) fn head(diff: &str, left: usize) -> (String, bool) {
    let room = left.div_ceil(2);
    let diff = diff.trim_end();
    if diff.chars().count() <= room {
        return (scrub(diff), false);
    }
    let end = diff.char_indices().nth(room).map_or(0, |(at, _)| at);
    let end = diff[..end].rfind('\n').unwrap_or_default();
    (scrub(&diff[..end]), true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_agent_bridge::harness::{EventHub, Item, ItemId, SessionKey};
    use inline_agent_bridge::{ProviderId, ProviderSessionId};
    use inline_protocol::proto::{self, block::Kind};

    fn update(path: &str, diff: &str) -> FileDiff {
        FileDiff {
            path: path.into(),
            change: FileChangeKind::Update { moved_to: None },
            diff: (!diff.is_empty()).then(|| diff.to_owned()),
        }
    }

    fn done(id: &str, body: ItemBody, status: ItemStatus) -> Event {
        let update = ItemUpdate::Completed { body, status };
        Event::Item(Item::new(
            ItemId::new(id).unwrap(),
            None,
            update,
            Value::Null,
        ))
    }

    fn edit(id: &str, changes: Vec<FileDiff>) -> Event {
        done(id, ItemBody::FileChange { changes }, ItemStatus::Completed)
    }

    fn answer(text: &str) -> Event {
        let body = ItemBody::Message {
            role: MessageRole::Assistant,
            text: text.to_owned(),
            input: None,
        };
        done("answer", body, ItemStatus::Completed)
    }

    fn started() -> Event {
        Event::Turn {
            turn: TurnId::new("t1").unwrap(),
            phase: TurnPhase::Started { inputs: Vec::new() },
        }
    }

    fn ended(outcome: TurnOutcome) -> Event {
        Event::Turn {
            turn: TurnId::new("t1").unwrap(),
            phase: TurnPhase::Completed {
                outcome,
                inputs_consumed: Vec::new(),
                error: None,
                duration_ms: Some(9_000),
            },
        }
    }

    fn drawn(mode: OutputMode, events: Vec<Event>) -> Vec<RenderOp> {
        let hub = EventHub::new(
            SessionKey {
                provider: ProviderId::new("claude").unwrap(),
                session: ProviderSessionId::new("s").unwrap(),
            },
            32,
        );
        let mut renderer = Renderer::new(mode, Vocabulary::Claude, "Claude");
        renderer.set_folder("/work".into());
        let mut ops = Vec::new();
        for event in events {
            ops.extend(renderer.apply(&hub.emit(event)));
        }
        ops
    }

    /// The last block of the turn's last progress message, with its text.
    fn row(ops: &[RenderOp]) -> Option<(proto::BlockDisclosure, Doc)> {
        let doc = ops.iter().rev().find_map(|op| match op {
            RenderOp::EndProgress { doc, .. } => Some(doc.clone()),
            _ => None,
        })?;
        match doc.blocks.last()?.kind.clone()? {
            Kind::Disclosure(row) => Some((row, doc)),
            _ => None,
        }
    }

    /// Whether the turn ended with the row: of the outermost ones, only it
    /// holds the diffs themselves.
    fn has_row(ops: &[RenderOp]) -> bool {
        row(ops).is_some_and(|(row, doc)| !files(&row, &doc).is_empty())
    }

    fn text(doc: &Doc, at: &proto::BlockText) -> String {
        let units: Vec<u16> = doc.text.encode_utf16().collect();
        let (from, length) = (at.offset as usize, at.length as usize);
        String::from_utf16(&units[from..from + length]).unwrap()
    }

    fn files(row: &proto::BlockDisclosure, doc: &Doc) -> Vec<(String, Option<u32>, Option<u32>)> {
        let diff = |block: &proto::Block| match &block.kind {
            Some(Kind::Diff(diff)) => Some((
                text(doc, diff.path.as_ref().unwrap()),
                diff.additions,
                diff.deletions,
            )),
            _ => None,
        };
        row.children.iter().filter_map(diff).collect()
    }

    #[test]
    fn one_row_holds_every_edit_of_the_turn_by_file() {
        let ops = drawn(
            OutputMode::Detailed,
            vec![
                started(),
                edit(
                    "e1",
                    vec![update("/work/a.rs", "@@ -1 +1,2 @@\n-x\n+y\n+z")],
                ),
                edit("e2", vec![update("/work/b.rs", "@@ -1 +0,0 @@\n-x")]),
                // Told twice, and one that never happened.
                edit("e2", vec![update("/work/b.rs", "@@ -1 +0,0 @@\n-x")]),
                done(
                    "e3",
                    ItemBody::FileChange {
                        changes: vec![update("/work/c.rs", "+no")],
                    },
                    ItemStatus::Declined,
                ),
                edit("e4", vec![update("/work/a.rs", "@@ -9 +9 @@\n-o\n+n")]),
                answer("Done."),
                ended(TurnOutcome::Completed),
            ],
        );
        let (row, doc) = row(&ops).unwrap();
        assert_eq!(text(&doc, row.summary.as_ref().unwrap()), "Edited 2 files");
        assert_eq!(text(&doc, row.meta.as_ref().unwrap()), "+3 −3");
        assert_eq!(
            files(&row, &doc),
            [
                ("a.rs".to_owned(), Some(3), Some(2)),
                ("b.rs".to_owned(), Some(0), Some(1))
            ]
        );
        // The answer stays last.
        assert!(matches!(ops.last(), Some(RenderOp::Final { .. })));
    }

    #[test]
    fn what_the_agent_remembers_is_no_change() {
        let memory = "/Users/me/.claude/projects/-work/memory/name.md";
        let worktree = "/work/.claude/worktrees/one/a.rs";
        let turn = |paths: &[&str]| {
            let changes = paths.iter().map(|path| update(path, "+y")).collect();
            let ended = ended(TurnOutcome::Completed);
            drawn(
                OutputMode::Detailed,
                vec![started(), edit("e1", changes), answer("Done."), ended],
            )
        };
        let plan = "/Users/me/.claude/plans/name-of-a-plan.md";
        assert!(!has_row(&turn(&[memory, plan])));
        let (row, doc) = row(&turn(&[memory, worktree])).unwrap();
        assert_eq!(files(&row, &doc).len(), 1);
    }

    #[test]
    fn a_file_moved_over_another_is_one_file() {
        let change = |path: &str, change| FileDiff {
            path: path.into(),
            change,
            diff: Some("+y".to_owned()),
        };
        let to = |path: &str| FileChangeKind::Update {
            moved_to: Some(path.into()),
        };
        let shown = |changes: &[FileDiff]| {
            let mut edits = Edits::default();
            edits.add(changes, None);
            let one = |file: Edited| (file.path, file.before, file.change, file.counts.0);
            edits.files.into_iter().map(one).collect::<Vec<_>>()
        };
        let config = || "config.yaml".to_owned();
        for (changes, before, is) in [
            // Written anew beside it, then put in its place.
            (
                [
                    change("new.yaml", FileChangeKind::Add),
                    change("config.yaml", FileChangeKind::Delete),
                    change("new.yaml", to("config.yaml")),
                ],
                None,
                DiffChange::Modified,
            ),
            // Another one takes its place.
            (
                [
                    change("other.yaml", FileChangeKind::Update { moved_to: None }),
                    change("config.yaml", FileChangeKind::Delete),
                    change("other.yaml", to("config.yaml")),
                ],
                Some("other.yaml".to_owned()),
                DiffChange::Renamed,
            ),
            // Away and back.
            (
                [
                    change("config.yaml", to("old.yaml")),
                    change("old.yaml", FileChangeKind::Update { moved_to: None }),
                    change("old.yaml", to("config.yaml")),
                ],
                None,
                DiffChange::Modified,
            ),
        ] {
            let shown = shown(&changes);
            assert_eq!(shown.len(), 1, "{shown:?}");
            let (path, was, change, _) = &shown[0];
            assert_eq!((path, was, change), (&config(), &before, &is));
        }
    }

    #[test]
    fn no_row_without_edits_in_friendly_or_for_a_turn_joined_midway() {
        let edited = || edit("e1", vec![update("/work/a.rs", "+y")]);
        let end = || ended(TurnOutcome::Completed);
        for (mode, events) in [
            (OutputMode::Detailed, vec![started(), answer("Hi."), end()]),
            (OutputMode::Friendly, vec![started(), edited(), end()]),
            (OutputMode::Detailed, vec![edited(), answer("Done."), end()]),
        ] {
            let ops = drawn(mode, events);
            assert!(!has_row(&ops), "{ops:?}");
        }
    }

    #[test]
    fn what_a_stopped_turn_changed_still_shows() {
        let ops = drawn(
            OutputMode::Detailed,
            vec![
                started(),
                edit("e1", vec![update("/work/a.rs", "")]),
                ended(TurnOutcome::Interrupted),
            ],
        );
        let (row, doc) = row(&ops).unwrap();
        assert!(doc.text.contains("Stopped after 9s"), "{}", doc.text);
        // An agent that gives no diff gives no numbers.
        assert!(row.meta.is_none());
        assert_eq!(files(&row, &doc), [("a.rs".to_owned(), None, None)]);
    }

    #[test]
    fn a_long_diff_shows_its_start_and_counts_all_of_it() {
        let long: String = (0..20_000).map(|line| format!("+line {line}\n")).collect();
        let ops = drawn(
            OutputMode::Detailed,
            vec![
                started(),
                edit("e1", vec![update("/work/a.rs", &long)]),
                edit("e2", vec![update("/work/b.rs", "+y")]),
                answer("Done."),
                ended(TurnOutcome::Completed),
            ],
        );
        let (row, doc) = row(&ops).unwrap();
        assert_eq!(text(&doc, row.meta.as_ref().unwrap()), "+20001 −0");
        let Some(Kind::Diff(first)) = &row.children[0].kind else {
            panic!("{row:?}");
        };
        assert_eq!(
            (first.additions, first.truncated),
            (Some(20_000), Some(true))
        );
        let shown = text(&doc, first.text.as_ref().unwrap());
        assert!(shown.starts_with("+line 0\n+line 1\n"));
        assert!(shown.lines().last().unwrap().starts_with("+line "));
        assert!(limits::progress_fits(&doc));
    }

    #[test]
    fn a_file_is_listed_as_the_turn_left_it() {
        let change = |path: &str, change| FileDiff {
            path: path.into(),
            change,
            diff: Some("+x".to_owned()),
        };
        let moved = |to: &str| FileChangeKind::Update {
            moved_to: Some(to.into()),
        };
        let mut edits = Edits::default();
        edits.add(
            &[
                change("new.rs", FileChangeKind::Add),
                change("new.rs", FileChangeKind::Update { moved_to: None }),
                change("gone.rs", FileChangeKind::Add),
                change("gone.rs", FileChangeKind::Delete),
                change("old.rs", moved("kept.rs")),
                change("kept.rs", FileChangeKind::Update { moved_to: None }),
            ],
            None,
        );
        let listed: Vec<_> = edits
            .files
            .iter()
            .map(|file| (file.path.as_str(), file.before.as_deref(), file.change))
            .collect();
        assert_eq!(
            listed,
            [
                ("new.rs", None, DiffChange::Added),
                ("kept.rs", Some("old.rs"), DiffChange::Renamed),
            ]
        );
    }
}

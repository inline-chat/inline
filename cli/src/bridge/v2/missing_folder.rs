//! A thread whose folder is gone (a worktree since removed, a project moved
//! away) asks once where to go on, its repository first. Messages wait until
//! someone picks, and it never moves to another folder by itself.

use std::path::{Component, Path, PathBuf};

use inline_protocol::proto;

use super::doc::Doc;
use super::folders;
use super::render::ActionStyle;
use super::settings::Folder;
use super::work::{ActionData, action_id, named_buttons};
use super::workspaces;

/// Folders on one page of the list. A message holds 8 rows of buttons: the
/// repository's and the next page's take the other two.
const PAGE: usize = 6;

/// Whether work can no longer run in `folder`. A No project folder is made
/// again when it is needed.
pub(crate) fn is_gone(folder: &Path) -> bool {
    !folder.is_dir() && !workspaces::is_managed(folder)
}

/// The main folder of the repository `gone` belonged to: the one among
/// `known` that git still lists a worktree there for, else the one around it.
pub(crate) fn repository(gone: &Path, known: &[PathBuf]) -> Option<PathBuf> {
    let home = std::env::var_os("HOME").and_then(|home| std::fs::canonicalize(home).ok());
    repository_in(gone, known, home.as_deref())
}

fn repository_in(gone: &Path, known: &[PathBuf], home: Option<&Path>) -> Option<PathBuf> {
    let gone = settled(gone);
    let mut repositories: Vec<PathBuf> = known
        .iter()
        .filter_map(|folder| main_folder(folder))
        .map(|folder| settled(&folder))
        .collect();
    repositories.sort();
    repositories.dedup();
    // The innermost worktree. Two repositories that both list the same one
    // (an old entry nobody pruned) don't tell which it was.
    let mut found: Vec<(usize, PathBuf)> = repositories
        .into_iter()
        .filter_map(|repository| Some((worktree_depth(&repository, &gone)?, repository)))
        .collect();
    let deepest = found.iter().map(|(depth, _)| *depth).max();
    found.retain(|(depth, _)| Some(*depth) == deepest);
    match found.len() {
        0 => around(&gone, home),
        1 => found.pop().map(|(_, repository)| repository),
        _ => None,
    }
}

/// The main folder of the repository `folder` is in, also from a worktree.
fn main_folder(folder: &Path) -> Option<PathBuf> {
    let checkout = folder
        .ancestors()
        .find(|ancestor| ancestor.join(".git").exists())?;
    let git = checkout.join(".git");
    if git.is_dir() {
        return Some(checkout.to_owned());
    }
    // A worktree's `.git` names `<repository>/.git/worktrees/<name>`.
    let text = std::fs::read_to_string(&git).ok()?;
    let kept = settled(&checkout.join(text.strip_prefix("gitdir:")?.trim()));
    let worktrees = kept.parent().filter(|path| path.ends_with("worktrees"))?;
    let git = worktrees.parent().filter(|path| path.ends_with(".git"))?;
    git.parent().map(Path::to_owned)
}

/// How deep the worktree of `repository` at `gone` or above it lies, when git
/// lists one. It does until the worktree is pruned, also after its folder was
/// deleted.
fn worktree_depth(repository: &Path, gone: &Path) -> Option<usize> {
    std::fs::read_dir(repository.join(".git/worktrees"))
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let git = std::fs::read_to_string(entry.path().join("gitdir")).ok()?;
            let git = settled(&entry.path().join(git.trim()));
            let worktree = git.parent()?;
            gone.starts_with(worktree)
                .then(|| worktree.components().count())
        })
        .max()
}

/// The checkout `gone` was inside of. The home folder may be one too (kept
/// settings); that is not the repository of a project in it.
fn around(gone: &Path, home: Option<&Path>) -> Option<PathBuf> {
    gone.ancestors()
        .skip(1)
        .take_while(|ancestor| home.is_none_or(|home| !home.starts_with(ancestor)))
        .find(|ancestor| ancestor.join(".git").exists())
        .map(Path::to_owned)
}

/// `path` with links resolved as far as it still exists, so a folder that is
/// gone compares with one that is not.
fn settled(path: &Path) -> PathBuf {
    let mut plain = PathBuf::new();
    for component in path.components() {
        match component {
            Component::ParentDir => {
                plain.pop();
            }
            Component::CurDir => {}
            other => plain.push(other),
        }
    }
    for ancestor in plain.ancestors() {
        if let Ok(real) = std::fs::canonicalize(ancestor) {
            return match plain.strip_prefix(ancestor) {
                Ok(rest) if !rest.as_os_str().is_empty() => real.join(rest),
                _ => real,
            };
        }
    }
    plain
}

/// A folder as the question writes it.
fn code(folder: &Path) -> String {
    format!(
        "`{}`",
        folders::home_relative(&settled(folder)).replace('`', "'")
    )
}

/// `gone` in a sentence of its own.
fn gone_line(gone: &Path) -> String {
    format!("This thread's folder is gone: {}.", code(gone))
}

/// Why nothing can open here now, as a clause.
pub(crate) fn reason(gone: &Path) -> String {
    format!("its folder {} is gone", code(gone))
}

/// The question itself.
pub(crate) fn question(agent_name: &str, gone: &Path, repository: Option<&Path>) -> Doc {
    let ask = match repository {
        Some(repository) => format!(
            "Should {agent_name} go on in its repository, {}, or in another folder?",
            code(repository)
        ),
        None => format!("Where should {agent_name} go on?"),
    };
    Doc::markdown(&format!(
        "{} {ask} Your messages wait until you pick.",
        gone_line(gone)
    ))
}

/// The question's first buttons: the repository, then any other folder.
pub(crate) fn choices(repository: Option<&Path>) -> Option<proto::MessageActions> {
    let mut buttons: Vec<Button> = repository.and_then(go_on_in).into_iter().collect();
    buttons.push((
        "Another folder".to_owned(),
        ActionData::OtherFolders { o: 0 },
        ActionStyle::Default,
    ));
    // Side by side, unlike the list of folders.
    let actions = rows(&buttons)
        .rows
        .into_iter()
        .flat_map(|row| row.actions)
        .collect();
    Some(proto::MessageActions {
        rows: vec![proto::MessageActionRow { actions }],
    })
}

type Button = (String, ActionData, ActionStyle);

fn go_on_in(repository: &Path) -> Option<Button> {
    let id = folders::folder_id(repository)?;
    let label = format!("Continue in {}", folders::folder_name(repository));
    Some((
        label,
        ActionData::ContinueIn { f: id },
        ActionStyle::Primary,
    ))
}

/// A row for each button, for those who may set this agent up.
fn rows(buttons: &[Button]) -> proto::MessageActions {
    let ids: Vec<String> = buttons.iter().map(|(_, data, _)| action_id(data)).collect();
    let named: Vec<_> = buttons
        .iter()
        .zip(&ids)
        .map(|((label, data, style), id)| {
            (
                id.as_str(),
                label.as_str(),
                *style,
                data.clone(),
                proto::AgentGrantRequirement::Configure,
            )
        })
        .collect();
    named_buttons(&named).unwrap_or_default()
}

/// The buttons after "Another folder": the repository still first, a page of
/// the agent's folders from `offset`, and the next page. The last page leads
/// back to the first.
pub(crate) fn folder_choices(
    repository: Option<&Path>,
    options: &[Folder],
    offset: usize,
) -> proto::MessageActions {
    let repository_id = repository.and_then(folders::folder_id);
    // No project suits a session that has one least.
    let (none, listed): (Vec<&Folder>, Vec<&Folder>) = options
        .iter()
        .filter(|folder| Some(&folder.id) != repository_id.as_ref())
        .partition(|folder| folder.id == workspaces::NO_PROJECT_ID);
    let listed: Vec<&Folder> = listed.into_iter().chain(none).collect();
    let offset = if offset < listed.len() { offset } else { 0 };
    let mut buttons: Vec<Button> = repository.and_then(go_on_in).into_iter().collect();
    buttons.extend(listed.iter().skip(offset).take(PAGE).map(|folder| {
        let label = match &folder.description {
            // Another folder has this name too.
            Some(place) if folder.id != workspaces::NO_PROJECT_ID => {
                format!("{} ({place})", folder.label)
            }
            _ => folder.label.clone(),
        };
        let data = ActionData::ContinueIn {
            f: folder.id.clone(),
        };
        (label, data, ActionStyle::Default)
    }));
    if listed.len() > PAGE {
        buttons.push((
            "More folders".to_owned(),
            ActionData::OtherFolders { o: offset + PAGE },
            ActionStyle::Default,
        ));
    }
    rows(&buttons)
}

/// The question once it is settled: where the thread goes on now.
pub(crate) fn settled_on(gone: &Path, folder: &Path) -> Doc {
    let place = place(folder);
    let before = if gone == folder {
        "This thread's folder is back. ".to_owned()
    } else if is_gone(gone) {
        format!("{} ", gone_line(gone))
    } else {
        String::new()
    };
    Doc::markdown(&format!("{before}Continuing in {place}."))
}

/// An old question in a thread that has a folder by now.
pub(crate) fn already_in(folder: &Path) -> Doc {
    Doc::markdown(&format!("This thread works in {}.", place(folder)))
}

fn place(folder: &Path) -> String {
    if workspaces::is_managed(folder) {
        "a folder with no project".to_owned()
    } else {
        code(folder)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(folder: &Path, arguments: &[&str]) {
        let done = std::process::Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(arguments)
            .current_dir(folder)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .output()
            .unwrap();
        assert!(
            done.status.success(),
            "git {arguments:?}: {}",
            String::from_utf8_lossy(&done.stderr)
        );
    }

    fn project(root: &Path, name: &str) -> PathBuf {
        let folder = root.join(name);
        std::fs::create_dir_all(&folder).unwrap();
        git(&folder, &["init", "-q"]);
        git(&folder, &["commit", "-q", "--allow-empty", "-m", "first"]);
        folder
    }

    #[test]
    fn a_removed_worktree_is_found_wherever_it_was() {
        let root = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(root.path()).unwrap();
        let app = project(&root, "app");
        let other = project(&root, "other");
        let inside = app.join(".claude/worktrees/fix-login");
        let outside = root.join("agent/worktrees/4f2a/app");
        for (branch, path) in [("inside", &inside), ("outside", &outside)] {
            let path = path.display().to_string();
            git(&app, &["worktree", "add", "-q", "-b", branch, &path]);
        }
        let known = [other.clone(), app.clone()];
        // From a worktree still here, git names the main folder too.
        assert_eq!(main_folder(&outside), Some(app.clone()));
        std::fs::remove_dir_all(&inside).unwrap();
        std::fs::remove_dir_all(&outside).unwrap();
        for gone in [&inside, &inside.join("web"), &outside, &outside.join("web")] {
            assert_eq!(
                repository_in(gone, &known, None),
                Some(app.clone()),
                "{}",
                gone.display()
            );
        }
        // Another repository has an old entry for the same place: either could
        // be it. For a worktree inside that one, the inner one is meant.
        let stale = other.join(".git/worktrees/app");
        std::fs::create_dir_all(&stale).unwrap();
        let entry = |folder: &Path| {
            let git = folder.join(".git").display().to_string();
            std::fs::write(stale.join("gitdir"), git).unwrap();
        };
        entry(&outside);
        assert_eq!(repository_in(&outside, &known, None), None);
        let inner = outside.join("web");
        entry(&inner);
        assert_eq!(repository_in(&inner, &known, None), Some(other.clone()));
        assert_eq!(repository_in(&outside, &known, None), Some(app.clone()));
        std::fs::remove_dir_all(&stale).unwrap();
        // Nothing the agent knows names it, and nothing is around it.
        assert_eq!(
            repository_in(&outside, std::slice::from_ref(&other), None),
            None
        );
        // Pruned: only one inside the repository can still be told.
        git(&app, &["worktree", "prune"]);
        assert_eq!(repository_in(&inside, &known, None), Some(app));
        assert_eq!(repository_in(&outside, &known, None), None);
    }

    #[test]
    fn a_repository_that_is_gone_too_or_only_the_home_folder_is_none() {
        let root = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(root.path()).unwrap();
        let home = project(&root, "home");
        let app = project(&home, "dev/app");
        let worktree = app.join(".claude/worktrees/fix");
        assert_eq!(
            repository_in(&worktree, std::slice::from_ref(&app), Some(&home)),
            Some(app.clone())
        );
        std::fs::remove_dir_all(&app).unwrap();
        assert_eq!(
            repository_in(&worktree, std::slice::from_ref(&app), Some(&home)),
            None,
            "the home folder's own repository is not the project's"
        );
        // A subfolder deleted from a repository that is still here.
        let other = project(&home, "dev/other");
        assert_eq!(
            repository_in(&other.join("packages/gone"), &[], Some(&home)),
            Some(other)
        );
    }

    fn labels(actions: &proto::MessageActions) -> Vec<Vec<&str>> {
        actions
            .rows
            .iter()
            .map(|row| {
                row.actions
                    .iter()
                    .map(|action| action.text.as_str())
                    .collect()
            })
            .collect()
    }

    #[test]
    fn the_question_names_both_folders_and_offers_the_repository_first() {
        let gone = Path::new("/srv/app/.claude/worktrees/fix");
        let app = Path::new("/srv/app");
        let asked = question("Claude", gone, Some(app));
        assert_eq!(
            asked.text,
            "This thread's folder is gone: `/srv/app/.claude/worktrees/fix`. Should Claude go on in its repository, `/srv/app`, or in another folder? Your messages wait until you pick."
        );
        assert_eq!(
            labels(&choices(Some(app)).unwrap()),
            [["Continue in app", "Another folder"]]
        );
        // The repository is gone too.
        assert_eq!(
            question("Claude", gone, None).text,
            "This thread's folder is gone: `/srv/app/.claude/worktrees/fix`. Where should Claude go on? Your messages wait until you pick."
        );
        assert_eq!(labels(&choices(None).unwrap()), [["Another folder"]]);
        assert_eq!(
            settled_on(gone, app).text,
            "This thread's folder is gone: `/srv/app/.claude/worktrees/fix`. Continuing in `/srv/app`."
        );
        assert_eq!(
            settled_on(app, app).text,
            "This thread's folder is back. Continuing in `/srv/app`."
        );
    }

    #[test]
    fn other_folders_come_a_page_at_a_time_within_the_rows_a_message_holds() {
        let app = Path::new("/srv/app");
        let folder = |id: String, label: String, description: Option<String>| Folder {
            id,
            label,
            description,
        };
        let mut options = vec![
            workspaces::choice(),
            folder(folders::folder_id(app).unwrap(), "app".into(), None),
            folder("same".into(), "web".into(), Some("~/dev".into())),
        ];
        options.extend((0..8).map(|n| folder(format!("f{n}"), format!("project {n}"), None)));
        let first = folder_choices(Some(app), &options, 0);
        assert_eq!(
            labels(&first).concat(),
            [
                "Continue in app",
                "web (~/dev)",
                "project 0",
                "project 1",
                "project 2",
                "project 3",
                "project 4",
                "More folders"
            ]
        );
        let ids: std::collections::HashSet<&str> = first
            .rows
            .iter()
            .flat_map(|row| &row.actions)
            .map(|action| action.action_id.as_str())
            .collect();
        assert_eq!(ids.len(), 8);
        let second = folder_choices(Some(app), &options, PAGE);
        assert_eq!(
            labels(&second).concat(),
            [
                "Continue in app",
                "project 5",
                "project 6",
                "project 7",
                "No project",
                "More folders"
            ]
        );
        assert_eq!(folder_choices(Some(app), &options, 2 * PAGE), first);
        // The pages replace each other in one message: a tap meant for the
        // first never gets another folder of the second.
        let named = |actions: &proto::MessageActions| -> std::collections::HashMap<_, _> {
            let all = actions.rows.iter().flat_map(|row| &row.actions);
            all.map(|action| (action.action_id.clone(), action.text.clone()))
                .collect()
        };
        let second = named(&second);
        let kept: Vec<_> = named(&first)
            .into_iter()
            .filter_map(|(id, text)| Some((text, second.get(&id)?.clone())))
            .collect();
        assert_eq!(
            kept,
            [("Continue in app".to_owned(), "Continue in app".to_owned())]
        );
        // Few folders need no second page.
        assert_eq!(
            labels(&folder_choices(None, &options[..3], 0)).concat(),
            ["app", "web (~/dev)", "No project"]
        );
    }
}

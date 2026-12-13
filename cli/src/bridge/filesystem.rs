//! Owner-only metadata browser. Never reads file contents or runs shell commands.
use inline_sdk::proto::bot_filesystem_entry::Kind;
use inline_sdk::proto::{BotFilesystemEntry, BotFilesystemListing};
use std::path::Path;

fn safe_path(path: &Path) -> bool {
    // No contents are read, and sensitive environment files are not inspected.
    !path.components().any(|part| {
        part.as_os_str()
            .to_str()
            .is_some_and(|s| s == ".env" || s.starts_with(".env."))
    })
}

/// `LIST_WORK_FILES`: relative entries from the work's folder, already free of
/// absolute paths, `~` and `..` (the server rejects any that are not).
pub(super) fn work_files_listing(
    folder: &Path,
    path: &str,
    query: Option<&str>,
    after: &str,
    limit: usize,
) -> Result<BotFilesystemListing, &'static str> {
    if path.len() > 4096 || path.chars().any(char::is_control) || path.starts_with('~') {
        return Err("That path is not supported.");
    }
    let page = super::v2::files::list_work_files(folder, path, query, Some(after), limit).map_err(
        |error| match error {
            super::v2::files::FileListError::OutsideFolder => "That folder is not in this work.",
            super::v2::files::FileListError::FolderUnavailable => {
                "The work's folder is missing on this machine."
            }
        },
    )?;
    let path = path.trim_matches('/').to_owned();
    let parent_path = (!path.is_empty()).then(|| {
        path.rsplit_once('/')
            .map_or(String::new(), |(parent, _)| parent.to_owned())
    });
    Ok(BotFilesystemListing {
        path,
        parent_path,
        entries: page
            .entries
            .into_iter()
            .filter(|entry| safe_path(Path::new(&entry.path)))
            .map(|entry| BotFilesystemEntry {
                name: entry.path,
                kind: if entry.is_dir {
                    Kind::Directory
                } else {
                    Kind::File
                } as i32,
                size: 0,
            })
            .collect(),
        next_after: page.next,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn work_files_are_relative_and_contained() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("src")).unwrap();
        std::fs::write(dir.path().join("src/lib.rs"), b"x").unwrap();
        std::fs::write(dir.path().join(".env"), b"secret").unwrap();
        let listing = work_files_listing(dir.path(), "", None, "", 50).unwrap();
        assert_eq!(listing.path, "");
        assert_eq!(listing.parent_path, None);
        let names: Vec<_> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["src"]);
        assert_eq!(listing.entries[0].kind, Kind::Directory as i32);
        let nested = work_files_listing(dir.path(), "src", None, "", 50).unwrap();
        assert_eq!(nested.parent_path.as_deref(), Some(""));
        assert_eq!(nested.entries[0].name, "src/lib.rs");
        assert!(work_files_listing(dir.path(), "../", None, "", 50).is_err());
        assert!(work_files_listing(dir.path(), "~", None, "", 50).is_err());
    }
}

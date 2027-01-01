//! `show_files`: what the agent made or was asked for, in the chat before its
//! answer. The bridge looks at each file and decides how it goes: a photo, a
//! video, a page drawn in the chat, or a file.

use std::io::Read as _;
use std::path::{Path, PathBuf};

use inline_agent_bridge::HostToolResult;
use inline_client::InlineClient;
use inline_protocol::proto;
use serde_json::{Value, json};

use super::doc::{Doc, DocBuilder};
use crate::bridge::inline_tools::{
    ReturnFile, Returned, bool_arg, local_file_argument, picture_type, return_files, string_arg,
    validated_return_attachment_path,
};

pub(crate) const MAX_FILES: usize = 10;
/// Each file is read into memory.
const MAX_CALL_BYTES: u64 = crate::attachments::MAX_ATTACHMENT_BYTES;
/// What Inline takes as a photo.
const MAX_PHOTO_BYTES: u64 = 40 * 1024 * 1024;
const MAX_PHOTO_SIDES: u32 = 15_000;
const MAX_PHOTO_RATIO: u32 = 20;
/// A text file up to here is read for a key someone gave the agent.
const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;
/// What Inline draws in a message.
pub(crate) const PAGE_HEIGHT: std::ops::RangeInclusive<u32> = 80..=2_000;
const MAX_PAGE_BYTES: u64 = 256 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Goes {
    Photo,
    Video,
    Page,
    File,
}

#[derive(Debug, PartialEq, Eq)]
struct Looked {
    path: PathBuf,
    name: String,
    bytes: u64,
    goes: Goes,
    /// Why it goes as a file though it is a page.
    problem: Option<String>,
}

/// Where files may come from.
pub(crate) struct Places {
    /// The thread's folder.
    pub folder: PathBuf,
    /// The files people sent in Inline.
    pub attachments: PathBuf,
    /// Where tools put a screenshot unless told otherwise.
    pub temporary: Vec<PathBuf>,
}

impl Places {
    /// The bridge keeps its sign-in and records next to people's files.
    fn own(&self, path: &Path) -> bool {
        let there = |path: &Path| path.canonicalize().ok();
        let (Some(files), Some(own)) = (
            there(&self.attachments),
            self.attachments.parent().and_then(there),
        ) else {
            return false;
        };
        path.starts_with(own) && !path.starts_with(files)
    }

    fn look(&self, typed: &str, as_file: bool) -> Result<Looked, String> {
        let requested = match local_file_argument(typed) {
            Ok(path) => path,
            Err(_) if !typed.contains("://") => self.folder.join(typed),
            Err(why) => return Err(why.to_owned()),
        };
        let mut roots = vec![self.folder.as_path(), self.attachments.as_path()];
        let settled = roots.len();
        roots.extend(self.temporary.iter().map(PathBuf::as_path));
        let (path, bytes) = validated_return_attachment_path(&requested, &roots)?;
        let kind = kind_of(&path).map_err(|_| "The local file is unavailable.")?;
        let inside = |root: &&Path| {
            let root = root.canonicalize().ok()?;
            path.strip_prefix(root).ok().map(Path::to_owned)
        };
        let project = roots[..settled].iter().find_map(inside);
        // Those are made to be looked at, and say what they are inside.
        if kind.is_none() || self.own(&path) {
            let private = project.as_deref().is_none_or(is_private);
            if project.is_none() {
                return Err(
                    "Only pictures, videos and pages can come from the temporary folder. Put other files in your folder first."
                        .to_owned(),
                );
            }
            if private || self.own(&path) {
                return Err(
                    "Hidden files, .env files and the bridge's own files are never sent."
                        .to_owned(),
                );
            }
        }
        if matches!(kind, None | Some(Goes::Page)) && holds_a_key(&path, bytes) {
            return Err(
                "A key your owner gave you is in it, so it stays on this computer. Take the key out first."
                    .to_owned(),
            );
        }
        let mut problem = None;
        let goes = match kind {
            _ if as_file => Goes::File,
            Some(Goes::Photo) if bytes > MAX_PHOTO_BYTES || !fits_as_photo(&path) => Goes::File,
            Some(Goes::Page) => {
                problem = page_problem(&path, bytes);
                match problem {
                    Some(_) => Goes::File,
                    None => Goes::Page,
                }
            }
            kind => kind.unwrap_or(Goes::File),
        };
        let name = path.file_name().unwrap_or(path.as_os_str());
        let name = name.to_string_lossy().into_owned();
        Ok(Looked {
            path,
            name,
            bytes,
            goes,
            problem,
        })
    }
}

/// Keys and sign-ins are in those. Claude Code keeps its sub-agents' copies
/// of a project in one of them.
fn is_private(path: &Path) -> bool {
    let copies = [".claude", "worktrees"].map(std::ffi::OsStr::new);
    let copy = path
        .components()
        .zip(copies)
        .all(|(part, name)| part.as_os_str() == name);
    path.components()
        .skip(if copy { copies.len() } else { 0 })
        .any(|part| {
            let part = part.as_os_str().to_string_lossy().to_lowercase();
            part.starts_with('.') && part != ".github" || part.contains(".env")
        })
}

/// Whether a key someone typed into a private field is in this text.
fn holds_a_key(path: &Path, bytes: u64) -> bool {
    if bytes > MAX_READ_BYTES {
        return false;
    }
    let text = std::fs::read(path).unwrap_or_default();
    let text = String::from_utf8_lossy(&text).into_owned();
    inline_agent_bridge::hide_private_values(text.clone()) != text
}

/// Inline refuses a photo that is very long, or not named like one.
fn fits_as_photo(path: &Path) -> bool {
    let ending = path.extension().unwrap_or_default().to_string_lossy();
    let named = ["png", "jpg", "jpeg"];
    if !named.iter().any(|it| ending.eq_ignore_ascii_case(it)) {
        return false;
    }
    let read = image::ImageReader::open(path).and_then(|it| it.with_guessed_format());
    let Some((width, height)) = read.ok().and_then(|it| it.into_dimensions().ok()) else {
        return true;
    };
    let (short, long) = (width.min(height), width.max(height));
    width.saturating_add(height) <= MAX_PHOTO_SIDES && long <= short.saturating_mul(MAX_PHOTO_RATIO)
}

/// What the file is, by what is in it; `None` for one to be read, not seen.
fn kind_of(path: &Path) -> std::io::Result<Option<Goes>> {
    let mut start = Vec::new();
    std::fs::File::open(path)?
        .take(1_024)
        .read_to_end(&mut start)?;
    let ending = path.extension().unwrap_or_default().to_string_lossy();
    let is = |endings: &[&str]| endings.iter().any(|it| ending.eq_ignore_ascii_case(it));
    if picture_type(&start).is_some() {
        return Ok(Some(Goes::Photo));
    }
    // Its last character can be cut.
    let text = String::from_utf8_lossy(&start);
    let text = text.trim_start();
    let movie = start.get(4..8) == Some(b"ftyp");
    if movie && is(&["mp4"]) {
        return Ok(Some(Goes::Video));
    }
    // Inline shows those as files. They are pictures and videos all the same.
    let webp = start.starts_with(b"RIFF") && start.get(8..12) == Some(b"WEBP");
    let svg = is(&["svg"]) && text.starts_with('<');
    let webm = start.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]) && is(&["webm", "mkv"]);
    if start.starts_with(b"GIF8") || webp || svg || webm || movie && is(&["mov", "m4v"]) {
        return Ok(Some(Goes::File));
    }
    Ok((is(&["html", "htm"]) && text.starts_with('<')).then_some(Goes::Page))
}

/// Why Inline would not draw this page. It has the same rules.
fn page_problem(path: &Path, bytes: u64) -> Option<String> {
    if bytes > MAX_PAGE_BYTES {
        return Some("it is over 256 KiB".to_owned());
    }
    let Ok(html) = std::fs::read_to_string(path) else {
        return Some("it is not UTF-8 text".to_owned());
    };
    let rules = [
        (
            r"(?i)\d(?:\.\d+)?[sld]?vh\b",
            "it uses `vh` units; use px or let the content set the height",
        ),
        (
            r"(?i)<(?:iframe|frame|object|embed)\b",
            "it has a frame, object or embed in it",
        ),
        (
            r#"(?i)<input\b[^>]*\btype\s*=\s*["']?password\b"#,
            "it has a password field",
        ),
    ];
    rules.iter().find_map(|(rule, says)| {
        let found = regex::Regex::new(rule).ok()?.find(&html)?;
        let line = html[..found.start()].matches('\n').count() + 1;
        Some(format!("{says} (line {line})"))
    })
}

/// The page as a message: its title, and the caption above it.
fn page(html: &str, title: &str, caption: Option<&str>, height: Option<u32>) -> Doc {
    let mut doc = DocBuilder::new();
    if let Some(caption) = caption {
        doc.paragraph(caption);
    }
    let title = doc.span(title);
    doc.push_block(proto::block::Kind::Widget(proto::BlockWidget {
        widget_id: "page".to_owned(),
        title: Some(title),
        html: html.to_owned(),
        height,
        ..Default::default()
    }));
    doc.finish()
}

fn title_of(html: &str) -> Option<String> {
    let title = regex::Regex::new(r"(?is)<title[^>]*>(.*?)</title>").ok()?;
    let title = title.captures(html)?.get(1)?.as_str();
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let entities = [
        ("&lt;", "<"),
        ("&gt;", ">"),
        ("&quot;", "\""),
        ("&#39;", "'"),
        ("&amp;", "&"),
    ];
    let title = (entities.iter()).fold(title, |title, (from, to)| title.replace(from, to));
    let title: String = title.chars().take(200).collect();
    (!title.is_empty()).then_some(title)
}

/// Sends them one after another, all checked first.
pub(crate) async fn show_files(
    bot: &InlineClient,
    chat_id: i64,
    places: Places,
    arguments: &Value,
    seed: &str,
) -> HostToolResult {
    let typed: Vec<String> = arguments["paths"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|path| Some(path.as_str()?.trim().to_owned()))
        .filter(|path| !path.is_empty())
        .collect();
    if typed.is_empty() || typed.len() > MAX_FILES {
        return HostToolResult::failure(format!("paths takes 1 to {MAX_FILES} files."));
    }
    let as_file = bool_arg(arguments, "as_file");
    let attachments = places.attachments.clone();
    let looked = tokio::task::spawn_blocking(move || {
        let look = |path: &String| {
            places
                .look(path, as_file)
                .map_err(|why| (path.clone(), why))
        };
        typed.iter().map(look).collect::<Result<Vec<_>, _>>()
    });
    let looked = match looked.await {
        Ok(Ok(looked)) => looked,
        Ok(Err((path, why))) => {
            return HostToolResult::failure(format!("Nothing was sent. {path}: {why}"));
        }
        Err(_) => return HostToolResult::failure("The files could not be read."),
    };
    if looked.iter().map(|file| file.bytes).sum::<u64>() > MAX_CALL_BYTES {
        return HostToolResult::failure("Nothing was sent: together they are over 500 MB.");
    }
    // An older bridge's tool names the one file it sends.
    let name = string_arg(arguments, "file_name", 240).filter(|_| looked.len() == 1);
    let mut caption = string_arg(arguments, "caption", 2_000);
    let title = string_arg(arguments, "title", 200);
    let height = arguments["height"]
        .as_u64()
        .and_then(|it| u32::try_from(it).ok());
    let height = height.map(|it| it.clamp(*PAGE_HEIGHT.start(), *PAGE_HEIGHT.end()));
    let mut sends: Vec<futures_util::future::BoxFuture<'static, Returned>> = Vec::new();
    for file in looked {
        let caption = caption.take();
        if file.goes == Goes::Page {
            let (bot, title, seed) = (bot.clone(), title.clone(), seed.to_owned());
            sends.push(Box::pin(async move {
                send_page(&bot, chat_id, file, title, caption, height, &seed).await
            }));
            continue;
        }
        let kind = match file.goes {
            Goes::Photo => "image",
            Goes::Video => "video",
            Goes::Page | Goes::File => "file",
        };
        let root = file.path.parent().unwrap_or(&file.path).to_owned();
        let request = ReturnFile {
            chat_id,
            arguments: &json!({ "path": file.path, "kind": kind, "caption": caption, "file_name": name }),
            roots: &[&root],
            attachments: &[],
            attachment_cache_dir: &attachments,
            idempotency_seed: seed,
        };
        let sent = request.upload(bot);
        sends.push(Box::pin(async move {
            let mut sent = sent.await;
            if let Some(problem) = &file.problem {
                sent.result.content += &format!(" It is not drawn in the chat: {problem}.");
            }
            sent
        }));
    }
    let mut result = return_files(bot, chat_id, sends).await;
    if result.success {
        result.content += "\nPeople see it above your answer: don't link it or describe it again.";
    }
    result
}

async fn send_page(
    bot: &InlineClient,
    chat_id: i64,
    file: Looked,
    title: Option<String>,
    caption: Option<String>,
    height: Option<u32>,
    seed: &str,
) -> Returned {
    let Ok(html) = tokio::fs::read_to_string(&file.path).await else {
        return Returned::failed("The page changed before Inline could send it.", &file.name);
    };
    let name = || Some(file.path.file_stem()?.to_string_lossy().into_owned());
    let title = title.or_else(|| title_of(&html)).or_else(name);
    let title = title.unwrap_or_else(|| file.name.clone());
    let doc = page(&html, &title, caption.as_deref(), height);
    // The same page with another title or height is another message.
    let what = format!("{seed}:{height:?}:{title}:{caption:?}:{html}");
    let id = crate::bridge::helpers::interaction_random_id("show-page", &what);
    let silent = super::api::Notify::Silent;
    match super::api::send_doc_as(bot, chat_id, None, &doc, None, silent, id.get()).await {
        Ok(_) => Returned::done(HostToolResult::success(format!(
            "{} is drawn in the chat.",
            file.name
        ))),
        Err(error) => {
            log::warn!(target: "inline::bridge::tool", "phase=show_page_failed chat={chat_id}: {error}");
            Returned::failed(format!("Inline did not take {}.", file.name), &file.name)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR";

    struct Place {
        _dir: tempfile::TempDir,
        places: Places,
    }

    impl Place {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let there = |name: &str| dir.path().join(name);
            for name in ["project", "data/attachments", "temporary"] {
                std::fs::create_dir_all(there(name)).unwrap();
            }
            let places = Places {
                folder: there("project"),
                attachments: there("data/attachments"),
                temporary: vec![there("temporary")],
            };
            Self { _dir: dir, places }
        }

        fn write(&self, path: &str, bytes: &[u8]) -> String {
            let path = self._dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, bytes).unwrap();
            path.to_string_lossy().into_owned()
        }

        fn goes(&self, path: &str, bytes: &[u8]) -> Result<Goes, String> {
            let path = self.write(path, bytes);
            self.places.look(&path, false).map(|looked| looked.goes)
        }
    }

    #[test]
    fn a_file_goes_as_what_is_in_it() {
        let place = Place::new();
        for (name, bytes, goes) in [
            ("shot.png", PNG, Goes::Photo),
            ("photo.JPG", &[0xff, 0xd8, 0xff, 0xe0][..], Goes::Photo),
            ("photo", &[0xff, 0xd8, 0xff, 0xe0], Goes::File),
            ("moves.gif", b"GIF89a", Goes::File),
            ("demo.mp4", b"\0\0\0\x20ftypisom", Goes::Video),
            ("demo.mov", b"\0\0\0\x20ftypqt  ", Goes::File),
            ("demo.webm", b"\x1a\x45\xdf\xa3", Goes::File),
            ("chart.html", b"<div>42</div>", Goes::Page),
            ("notes.html", b"not a page", Goes::File),
            ("report.pdf", b"%PDF-1.7", Goes::File),
            ("song.m4a", b"\0\0\0\x20ftypM4A ", Goes::File),
        ] {
            assert_eq!(
                place.goes(&format!("project/{name}"), bytes),
                Ok(goes),
                "{name}"
            );
        }
        // One it is asked to send as a file, and one written from the folder.
        let looked = place.places.look("shot.png", true).unwrap();
        assert_eq!(
            (looked.goes, looked.name.as_str()),
            (Goes::File, "shot.png")
        );
    }

    /// Inline would refuse it as a photo, and the agent would only hear that
    /// it could not be uploaded.
    #[test]
    fn a_very_long_screenshot_goes_as_a_file() {
        let place = Place::new();
        for (width, height, goes) in [
            (1_280, 900, Goes::Photo),
            (1_280, 14_000, Goes::File),
            (10, 400, Goes::File),
        ] {
            let mut png = std::io::Cursor::new(Vec::new());
            let picture = image::GrayImage::new(width, height);
            picture.write_to(&mut png, image::ImageFormat::Png).unwrap();
            assert_eq!(place.goes("project/long.png", png.get_ref()), Ok(goes));
        }
    }

    #[test]
    fn a_page_in_any_language_is_a_page() {
        let place = Place::new();
        for spaces in 0..4 {
            let page = format!("<p>{}{}</p>", " ".repeat(spaces), "سلام—".repeat(300));
            let goes = place.goes("temporary/page.html", page.as_bytes());
            assert_eq!(goes, Ok(Goes::Page), "{spaces}");
        }
    }

    #[test]
    fn a_page_or_text_with_a_given_key_is_not_sent() {
        let place = Place::new();
        inline_agent_bridge::keep_private("maps-key-Zk41x9");
        for name in ["map.html", "config.json"] {
            let text = "<script>let key = 'maps-key-Zk41x9'</script>";
            let refused = place.goes(&format!("project/{name}"), text.as_bytes());
            assert!(refused.unwrap_err().contains("A key your owner gave you"));
        }
    }

    #[test]
    fn keys_and_files_from_elsewhere_stay_on_the_computer() {
        let place = Place::new();
        for path in [
            "project/.env.local",
            "project/config/prod.env",
            "project/.ssh/id_ed25519",
            "project/.claude/settings.json",
            "temporary/notes.txt",
            "data/ledger.sqlite",
            "elsewhere/shot.png",
        ] {
            assert!(place.goes(path, b"secret").is_err(), "{path}");
        }
        // Named like a picture, it is still none.
        assert!(place.goes("temporary/key.png", b"secret").is_err());
        assert!(place.goes("elsewhere/shot.png", PNG).is_err());
        for (path, bytes) in [
            ("temporary/shot.png", PNG),
            ("project/.playwright/shot.png", PNG),
            ("project/.github/workflows/ci.yml", b"on: push"),
            ("project/.claude/worktrees/one/app.ts", b"let a"),
            ("data/attachments/sent.txt", b"hello"),
        ] {
            assert!(place.goes(path, bytes).is_ok(), "{path}");
        }
        let link = place._dir.path().join("project/link.png");
        let target = place.write("elsewhere/shot.png", PNG);
        std::os::unix::fs::symlink(target, &link).unwrap();
        assert!(place.places.look(&link.to_string_lossy(), false).is_err());
    }

    #[test]
    fn a_page_inline_would_not_draw_goes_as_a_file_and_says_why() {
        let place = Place::new();
        for (html, says) in [
            ("<p>\n<style>a { height: 100vh }</style>", "`vh` units"),
            ("<div><iframe src='x'></iframe></div>", "frame"),
            ("<input type=\"password\">", "password"),
        ] {
            let path = place.write("project/page.html", html.as_bytes());
            let looked = place.places.look(&path, false).unwrap();
            assert_eq!(looked.goes, Goes::File, "{html}");
            assert!(looked.problem.unwrap().contains(says), "{html}");
        }
        let path = place.write(
            "project/page.html",
            b"<p>\n<style>a { height: 100vh }</style>",
        );
        let looked = place.places.look(&path, false).unwrap();
        assert!(looked.problem.unwrap().ends_with("(line 2)"));
    }

    #[test]
    fn a_page_is_a_message_with_its_title() {
        let html = "<html><title>Signups &amp;\n visits</title><p>42</p></html>";
        assert_eq!(title_of(html).as_deref(), Some("Signups & visits"));
        assert_eq!(title_of("<p>42</p>"), None);
        let doc = page(html, "Signups", Some("This week"), Some(300));
        assert_eq!(doc.text, "This week\nSignups");
        let Some(proto::block::Kind::Widget(widget)) = &doc.blocks[1].kind else {
            panic!("{:?}", doc.blocks)
        };
        let title = widget.title.as_ref().unwrap();
        assert_eq!((title.offset, title.length), (10, 7));
        assert_eq!((widget.html.as_str(), widget.height), (html, Some(300)));
    }
}

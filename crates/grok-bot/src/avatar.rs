//! Bot avatars.
//!
//! A Grok bot's avatar is a named shape with eyes in a named color, drawn
//! by Grok's web app (or a picture the owner uploaded). The bridge doesn't
//! carry Grok's artwork: once signed in, it reads the shapes and colors
//! from Grok's own avatar picker in the bridge's Chrome profile
//! ([`crate::browser::capture_avatar_kit`]) and keeps them as an
//! [`AvatarKit`] in the owner's bridge state. Avatars are drawn from that
//! kit; a shape the kit lacks is drawn approximately until the kit is
//! refreshed.

use std::collections::BTreeMap;
use std::f64::consts::{PI, TAU};
use std::path::{Path, PathBuf};
use std::time::Duration;

use inline_relay::FileData;
use serde::{Deserialize, Serialize};

use crate::wire::Agent;

/// Avatar size in pixels.
pub const SIZE: u32 = 512;
const SAMPLES: u32 = 4;
const KIT_VERSION: u32 = 1;
/// Bump when drawing changes, so cached avatars are drawn again.
const RENDER_VERSION: u32 = 1;
/// Don't relaunch Chrome for a missing shape more often than this.
const CAPTURE_RETRY: Duration = Duration::from_secs(6 * 60 * 60);

/// Shapes and colors read from Grok's avatar picker.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct AvatarKit {
    /// Format version.
    #[serde(default)]
    pub version: u32,
    /// Milliseconds since the epoch when it was read; part of every avatar
    /// locator so a refreshed kit redraws the avatars.
    #[serde(default)]
    pub captured_at: i64,
    /// Shape name (as `avatarShape` names it) → drawing.
    pub shapes: BTreeMap<String, ShapeMark>,
    /// Color name, lowercase (as `avatarColor` names it) → `#rrggbb`.
    pub colors: BTreeMap<String, String>,
    /// Eye and background color, `#rrggbb`.
    pub eye: String,
}

/// One shape as Grok's picker draws it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ShapeMark {
    /// SVG `viewBox`: x, y, width, height.
    pub view_box: [f64; 4],
    /// SVG transform of the group holding the paths.
    #[serde(default)]
    pub transform: Option<String>,
    /// The body path.
    pub head: String,
    /// The eye paths.
    pub eyes: Vec<String>,
}

impl AvatarKit {
    /// Loads a saved kit; `None` when missing, unreadable or outdated.
    pub fn load(path: &Path) -> Option<Self> {
        let kit: AvatarKit = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
        (kit.version == KIT_VERSION && !kit.shapes.is_empty()).then_some(kit)
    }

    /// Saves owner-only, replacing the file atomically.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("tmp");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&serde_json::to_vec(self)?)?;
        file.sync_all()?;
        std::fs::rename(tmp, path)
    }

    /// Builds a kit from what the picker capture returned, checking it.
    pub fn from_capture(value: &serde_json::Value, captured_at: i64) -> Option<Self> {
        let mut kit: AvatarKit = serde_json::from_value(value.clone()).ok()?;
        kit.version = KIT_VERSION;
        kit.captured_at = captured_at;
        kit.colors = kit
            .colors
            .into_iter()
            .filter_map(|(name, color)| Some((name.to_ascii_lowercase(), css_hex(&color)?)))
            .collect();
        kit.eye = css_hex(&kit.eye)?;
        kit.shapes.retain(|_, shape| {
            shape.view_box[2] > 0.0
                && shape.view_box[3] > 0.0
                && parse_path(&shape.head).is_some()
                && shape.eyes.iter().all(|eye| parse_path(eye).is_some())
                && shape
                    .transform
                    .as_deref()
                    .is_none_or(|t| parse_transform(t).is_some())
        });
        (!kit.shapes.is_empty() && !kit.colors.is_empty()).then_some(kit)
    }

    /// Identifies the drawing of one look: unchanged when a re-read kit
    /// draws it the same, so an identical avatar isn't uploaded again.
    pub fn look_hash(&self, shape: &str, color: &str) -> Option<String> {
        let mark = serde_json::to_string(self.shapes.get(shape)?).ok()?;
        let color = self.colors.get(&color.to_ascii_lowercase())?;
        let text = format!("{RENDER_VERSION}|{SIZE}|{mark}|{color}|{}", self.eye);
        Some(format!("{:016x}", fnv1a(text.as_bytes())))
    }

    /// Whether the kit can draw this look.
    pub fn has(&self, shape: &str, color: &str) -> bool {
        self.shapes.contains_key(shape) && self.colors.contains_key(&color.to_ascii_lowercase())
    }

    /// Draws one avatar as a PNG.
    pub fn render(&self, shape: &str, color: &str) -> Option<Vec<u8>> {
        let mark = self.shapes.get(shape)?;
        let body = parse_hex(self.colors.get(&color.to_ascii_lowercase())?)?;
        let eye = parse_hex(&self.eye)?;
        let transform = match &mark.transform {
            Some(text) => parse_transform(text)?,
            None => Affine::IDENTITY,
        };
        let head = flatten(&parse_path(&mark.head)?, transform);
        let eyes: Vec<Vec<Vec<(f64, f64)>>> = mark
            .eyes
            .iter()
            .map(|d| Some(flatten(&parse_path(d)?, transform)))
            .collect::<Option<_>>()?;
        // Fit the body inside the circle Inline crops avatars to.
        let points: Vec<(f64, f64)> = head.iter().flatten().copied().collect();
        let (min_x, max_x, min_y, max_y) = bounds(&points)?;
        let center = ((min_x + max_x) / 2.0, (min_y + max_y) / 2.0);
        let reach = points
            .iter()
            .map(|(x, y)| ((x - center.0).powi(2) + (y - center.1).powi(2)).sqrt())
            .fold(0.0, f64::max);
        if reach <= 0.0 {
            return None;
        }
        let scale = SIZE as f64 * 0.40 / reach;
        let half = SIZE as f64 / 2.0;
        let place = |rings: &Vec<Vec<(f64, f64)>>| -> Vec<Vec<(f64, f64)>> {
            rings
                .iter()
                .map(|ring| {
                    ring.iter()
                        .map(|(x, y)| {
                            ((x - center.0) * scale + half, (y - center.1) * scale + half)
                        })
                        .collect()
                })
                .collect()
        };
        let mut canvas = Canvas::new(SIZE, eye);
        canvas.fill(&place(&head), body);
        for rings in &eyes {
            canvas.fill(&place(rings), eye);
        }
        canvas.png()
    }
}

/// Avatars for every bot of one owner.
///
/// In order of preference: the bot's uploaded picture; its look drawn from
/// the kit; the same look as last drawn from a kit (kept in `avatars/`, so
/// a bot never drops back to an approximation); an approximation of the
/// look until the kit can draw it; the bundled default.
pub struct Avatars {
    kit_path: PathBuf,
    /// Avatars drawn from a kit, one PNG per look and drawing.
    cache_dir: PathBuf,
    capture: Option<crate::browser::CaptureConfig>,
    default: Option<Vec<u8>>,
    kit: std::sync::Mutex<Option<AvatarKit>>,
    /// One capture at a time, and the last attempt per missing look.
    capturing: tokio::sync::Mutex<BTreeMap<String, std::time::Instant>>,
}

/// Locator of the bundled default avatar.
pub const DEFAULT_LOCATOR: &str = "default";

impl Avatars {
    /// Uses the kit at `kit_path` and caches drawn avatars beside it; with
    /// `capture`, a shape or color the kit lacks is read again from Grok's
    /// picker (headless, rate-limited).
    pub fn new(kit_path: PathBuf, capture: Option<crate::browser::CaptureConfig>) -> Self {
        let kit = AvatarKit::load(&kit_path);
        let cache_dir = kit_path
            .parent()
            .map_or_else(|| PathBuf::from("avatars"), |dir| dir.join("avatars"));
        Self {
            kit_path,
            cache_dir,
            capture,
            default: None,
            kit: std::sync::Mutex::new(kit),
            capturing: tokio::sync::Mutex::new(BTreeMap::new()),
        }
    }

    /// The PNG to show when nothing better can be drawn.
    pub fn with_default(mut self, png: Vec<u8>) -> Self {
        self.default = Some(png);
        self
    }

    fn kit(&self) -> Option<AvatarKit> {
        let mut kit = self.kit.lock().ok()?;
        // Setup may have saved a newer kit while the bridge ran.
        if let Some(saved) = AvatarKit::load(&self.kit_path)
            && kit
                .as_ref()
                .is_none_or(|k| k.captured_at < saved.captured_at)
        {
            *kit = Some(saved);
        }
        kit.clone()
    }

    /// Locator for the agent's current avatar; changes whenever the shown
    /// avatar would.
    pub fn locator(&self, agent: &Agent) -> Option<String> {
        if let Some(version) = agent.picture_version() {
            return Some(format!("picture:{version}"));
        }
        let Some(color) = agent.avatar_color.as_deref().filter(|c| !c.is_empty()) else {
            return self.default.as_ref().map(|_| DEFAULT_LOCATOR.to_string());
        };
        let color = color.to_ascii_lowercase();
        let shape = agent
            .avatar_shape
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("blob");
        if let Some(hash) = self.kit().and_then(|kit| kit.look_hash(shape, &color)) {
            return Some(format!("grok:{shape}:{color}:{hash}"));
        }
        if let Some(hash) = self.cached_hash(shape, &color) {
            return Some(format!("grok:{shape}:{color}:{hash}"));
        }
        Some(format!("drawn:{shape}:{color}"))
    }

    /// The look an approximate locator stands for, so the kit can be
    /// refreshed for it.
    pub fn approximate_look(locator: &str) -> Option<(&str, &str)> {
        let mut parts = locator.strip_prefix("drawn:")?.split(':');
        Some((parts.next()?, parts.next()?))
    }

    /// Reads the picker again when the kit lacks this look. Returns whether
    /// the kit now has it.
    pub async fn refresh_for(&self, agent_id: &str, shape: &str, color: &str) -> bool {
        let Some(capture) = &self.capture else {
            return false;
        };
        let key = format!("{shape}:{color}");
        let mut attempts = self.capturing.lock().await;
        if self.kit().is_some_and(|kit| kit.has(shape, color)) {
            return true;
        }
        if attempts
            .get(&key)
            .is_some_and(|at| at.elapsed() < CAPTURE_RETRY)
        {
            return false;
        }
        attempts.insert(key, std::time::Instant::now());
        match crate::browser::capture_avatar_kit(capture, agent_id).await {
            Ok(kit) => {
                if let Err(error) = kit.save(&self.kit_path) {
                    log::warn!(target: "inline::bridge::grokbot", "avatar kit not saved: {error}");
                }
                let has = kit.has(shape, color);
                if let Ok(mut current) = self.kit.lock() {
                    *current = Some(kit);
                }
                has
            }
            Err(error) => {
                log::warn!(target: "inline::bridge::grokbot", "avatar kit not read: {error}");
                false
            }
        }
    }

    /// The avatar a [`Avatars::locator`] names. Pictures are fetched by the
    /// connector; anything that can't be drawn gets the default.
    pub fn render(&self, locator: &str) -> Option<FileData> {
        let mut parts = locator.split(':');
        let source = parts.next()?;
        let look = parts.next().zip(parts.next());
        let bytes = match (source, look) {
            ("grok", Some((shape, color))) => self
                .render_grok(shape, color, parts.next())
                .or_else(|| render_drawn(shape, color)),
            ("drawn", Some((shape, color))) => render_drawn(shape, color),
            _ => None,
        };
        Some(FileData {
            name: "avatar.png".into(),
            mime: "image/png".into(),
            bytes: bytes.or_else(|| self.default.clone())?,
        })
    }

    /// The bundled default avatar, when there is one.
    pub fn default_avatar(&self) -> Option<FileData> {
        Some(FileData {
            name: "avatar.png".into(),
            mime: "image/png".into(),
            bytes: self.default.clone()?,
        })
    }

    /// A look drawn from the kit: the cached drawing when it has it, else
    /// drawn now and cached.
    fn render_grok(&self, shape: &str, color: &str, hash: Option<&str>) -> Option<Vec<u8>> {
        if let Some(hash) = hash
            && let Ok(bytes) = std::fs::read(self.cache_path(shape, color, hash))
        {
            return Some(bytes);
        }
        let kit = self.kit()?;
        let bytes = kit.render(shape, color)?;
        if let Some(hash) = kit.look_hash(shape, color)
            && let Err(error) = self.cache(shape, color, &hash, &bytes)
        {
            log::info!(target: "inline::bridge::grokbot", "avatar not cached: {error}");
        }
        Some(bytes)
    }

    fn cache_path(&self, shape: &str, color: &str, hash: &str) -> PathBuf {
        self.cache_dir.join(format!(
            "{}~{}~{}.png",
            file_part(shape),
            file_part(color),
            file_part(hash)
        ))
    }

    fn cache(&self, shape: &str, color: &str, hash: &str, bytes: &[u8]) -> std::io::Result<()> {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        std::fs::create_dir_all(&self.cache_dir)?;
        std::fs::set_permissions(&self.cache_dir, std::fs::Permissions::from_mode(0o700))?;
        let path = self.cache_path(shape, color, hash);
        let tmp = path.with_extension("tmp");
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        std::fs::rename(tmp, path)
    }

    /// The newest cached drawing of a look, by its hash.
    fn cached_hash(&self, shape: &str, color: &str) -> Option<String> {
        let prefix = format!("{}~{}~", file_part(shape), file_part(color));
        std::fs::read_dir(&self.cache_dir)
            .ok()?
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let name = entry.file_name().into_string().ok()?;
                let hash = name.strip_prefix(&prefix)?.strip_suffix(".png")?.to_owned();
                let modified = entry.metadata().ok()?.modified().ok()?;
                Some((modified, hash))
            })
            .max()
            .map(|(_, hash)| hash)
    }
}

/// A name made safe for a file name.
fn file_part(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect()
}

fn fnv1a(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf29ce484222325u64, |hash, b| {
        (hash ^ *b as u64).wrapping_mul(0x100000001b3)
    })
}

/// Decodes an uploaded picture's `data:image/…;base64,` URL.
pub fn decode_data_url(url: &str) -> Option<FileData> {
    use base64::Engine;
    let rest = url.strip_prefix("data:")?;
    let (header, data) = rest.split_once(',')?;
    let mime = header.strip_suffix(";base64")?;
    let extension = match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => return None,
    };
    if data.len() > 8 * 1024 * 1024 {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .ok()?;
    Some(FileData {
        name: format!("avatar.{extension}"),
        mime: mime.to_string(),
        bytes,
    })
}

// ------------------------------------------------------------------ drawing

struct Canvas {
    size: u32,
    pixels: Vec<[f64; 3]>,
}

impl Canvas {
    fn new(size: u32, background: [u8; 3]) -> Self {
        Self {
            size,
            pixels: vec![background.map(f64::from); (size * size) as usize],
        }
    }

    /// Fills rings with the nonzero rule, antialiased (vertical
    /// supersampling, exact horizontal coverage).
    fn fill(&mut self, rings: &[Vec<(f64, f64)>], color: [u8; 3]) {
        let size = self.size as usize;
        let color = color.map(f64::from);
        let mut edges = Vec::new();
        for ring in rings {
            for i in 0..ring.len() {
                let a = ring[i];
                let b = ring[(i + 1) % ring.len()];
                if a.1 != b.1 {
                    edges.push((a, b));
                }
            }
        }
        let mut coverage = vec![0f64; size];
        let mut crossings: Vec<(f64, i32)> = Vec::new();
        for row in 0..size {
            coverage.iter_mut().for_each(|c| *c = 0.0);
            for sample in 0..SAMPLES {
                let y = row as f64 + (sample as f64 + 0.5) / SAMPLES as f64;
                crossings.clear();
                for &((x0, y0), (x1, y1)) in &edges {
                    if (y0 <= y && y < y1) || (y1 <= y && y < y0) {
                        let x = x0 + (y - y0) * (x1 - x0) / (y1 - y0);
                        crossings.push((x, if y1 > y0 { 1 } else { -1 }));
                    }
                }
                crossings.sort_by(|a, b| a.0.total_cmp(&b.0));
                let mut winding = 0;
                for pair in crossings.windows(2) {
                    winding += pair[0].1;
                    if winding != 0 {
                        add_span(&mut coverage, pair[0].0, pair[1].0, 1.0 / SAMPLES as f64);
                    }
                }
            }
            for (x, amount) in coverage.iter().enumerate() {
                if *amount > 0.0 {
                    let amount = amount.min(1.0);
                    let pixel = &mut self.pixels[row * size + x];
                    for channel in 0..3 {
                        pixel[channel] = pixel[channel] * (1.0 - amount) + color[channel] * amount;
                    }
                }
            }
        }
    }

    fn png(&self) -> Option<Vec<u8>> {
        let mut image = image::RgbImage::new(self.size, self.size);
        for (index, pixel) in image.pixels_mut().enumerate() {
            *pixel = image::Rgb(self.pixels[index].map(|v| v.round().clamp(0.0, 255.0) as u8));
        }
        let mut out = std::io::Cursor::new(Vec::new());
        image.write_to(&mut out, image::ImageFormat::Png).ok()?;
        Some(out.into_inner())
    }
}

fn add_span(coverage: &mut [f64], from: f64, to: f64, weight: f64) {
    let width = coverage.len() as f64;
    let (from, to) = (from.clamp(0.0, width), to.clamp(0.0, width));
    if to <= from {
        return;
    }
    let first = from.floor() as usize;
    let last = (to.ceil() as usize).min(coverage.len());
    for (x, cell) in coverage.iter_mut().enumerate().take(last).skip(first) {
        let left = from.max(x as f64);
        let right = to.min(x as f64 + 1.0);
        if right > left {
            *cell += (right - left) * weight;
        }
    }
}

fn bounds(points: &[(f64, f64)]) -> Option<(f64, f64, f64, f64)> {
    if points.is_empty() {
        return None;
    }
    Some(points.iter().fold(
        (f64::MAX, f64::MIN, f64::MAX, f64::MIN),
        |(a, b, c, d), (x, y)| (a.min(*x), b.max(*x), c.min(*y), d.max(*y)),
    ))
}

/// 2D affine matrix `[a b c d e f]`, as SVG writes it.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Affine([f64; 6]);

impl Affine {
    const IDENTITY: Affine = Affine([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);

    /// `self × next`: `next` applies to a point first. Folding an SVG
    /// transform list left to right therefore gives the list's meaning.
    fn then(self, next: Affine) -> Affine {
        let [a, b, c, d, e, f] = self.0;
        let [g, h, i, j, k, l] = next.0;
        Affine([
            a * g + c * h,
            b * g + d * h,
            a * i + c * j,
            b * i + d * j,
            a * k + c * l + e,
            b * k + d * l + f,
        ])
    }

    fn apply(self, (x, y): (f64, f64)) -> (f64, f64) {
        let [a, b, c, d, e, f] = self.0;
        (a * x + c * y + e, b * x + d * y + f)
    }
}

/// Parses an SVG transform list (`translate`, `scale`, `rotate`, `matrix`).
fn parse_transform(text: &str) -> Option<Affine> {
    let mut result = Affine::IDENTITY;
    let mut rest = text.trim();
    while !rest.is_empty() {
        let open = rest.find('(')?;
        let close = open + rest[open..].find(')')?;
        let name = rest[..open].trim().trim_start_matches(',').trim();
        let args: Vec<f64> = rest[open + 1..close]
            .split(|c: char| c == ',' || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .map(|s| s.parse().ok())
            .collect::<Option<_>>()?;
        let step = match (name, args.as_slice()) {
            ("translate", [x]) => Affine([1.0, 0.0, 0.0, 1.0, *x, 0.0]),
            ("translate", [x, y]) => Affine([1.0, 0.0, 0.0, 1.0, *x, *y]),
            ("scale", [s]) => Affine([*s, 0.0, 0.0, *s, 0.0, 0.0]),
            ("scale", [x, y]) => Affine([*x, 0.0, 0.0, *y, 0.0, 0.0]),
            ("rotate", [deg]) => {
                let (s, c) = deg.to_radians().sin_cos();
                Affine([c, s, -s, c, 0.0, 0.0])
            }
            ("matrix", [a, b, c, d, e, f]) => Affine([*a, *b, *c, *d, *e, *f]),
            _ => return None,
        };
        result = result.then(step);
        rest = rest[close + 1..].trim();
    }
    Some(result)
}

#[derive(Clone, Debug, PartialEq)]
enum Segment {
    Move((f64, f64)),
    Line((f64, f64)),
    Cubic((f64, f64), (f64, f64), (f64, f64)),
    Quad((f64, f64), (f64, f64)),
    Close,
}

/// Parses SVG path data (M, L, H, V, C, S, Q, T, Z; absolute and relative)
/// into absolute segments. Arcs are not supported: `None`.
fn parse_path(d: &str) -> Option<Vec<Segment>> {
    let mut tokens = PathTokens::new(d);
    let mut out = Vec::new();
    let (mut current, mut start) = ((0.0, 0.0), (0.0, 0.0));
    let mut last_control: Option<(f64, f64)> = None;
    let mut command: Option<char> = None;
    loop {
        let next = match tokens.peek_command() {
            Some(c) => {
                tokens.take_command();
                c
            }
            None if tokens.at_end() => break,
            None => match command? {
                'M' => 'L',
                'm' => 'l',
                'Z' | 'z' => return None,
                c => c,
            },
        };
        command = Some(next);
        let relative = next.is_ascii_lowercase();
        let base = if relative { current } else { (0.0, 0.0) };
        let point = |t: &mut PathTokens| -> Option<(f64, f64)> {
            Some((t.number()? + base.0, t.number()? + base.1))
        };
        match next.to_ascii_uppercase() {
            'M' => {
                current = point(&mut tokens)?;
                start = current;
                out.push(Segment::Move(current));
                last_control = None;
            }
            'L' => {
                current = point(&mut tokens)?;
                out.push(Segment::Line(current));
                last_control = None;
            }
            'H' => {
                let x = tokens.number()? + if relative { current.0 } else { 0.0 };
                current = (x, current.1);
                out.push(Segment::Line(current));
                last_control = None;
            }
            'V' => {
                let y = tokens.number()? + if relative { current.1 } else { 0.0 };
                current = (current.0, y);
                out.push(Segment::Line(current));
                last_control = None;
            }
            'C' => {
                let (c1, c2, end) = (
                    point(&mut tokens)?,
                    point(&mut tokens)?,
                    point(&mut tokens)?,
                );
                out.push(Segment::Cubic(c1, c2, end));
                last_control = Some(c2);
                current = end;
            }
            'S' => {
                let c1 = reflect(last_control, current);
                let (c2, end) = (point(&mut tokens)?, point(&mut tokens)?);
                out.push(Segment::Cubic(c1, c2, end));
                last_control = Some(c2);
                current = end;
            }
            'Q' => {
                let (c, end) = (point(&mut tokens)?, point(&mut tokens)?);
                out.push(Segment::Quad(c, end));
                last_control = Some(c);
                current = end;
            }
            'T' => {
                let c = reflect(last_control, current);
                let end = point(&mut tokens)?;
                out.push(Segment::Quad(c, end));
                last_control = Some(c);
                current = end;
            }
            'Z' => {
                out.push(Segment::Close);
                current = start;
                last_control = None;
            }
            _ => return None,
        }
    }
    (!out.is_empty()).then_some(out)
}

fn reflect(control: Option<(f64, f64)>, current: (f64, f64)) -> (f64, f64) {
    control.map_or(current, |(x, y)| (2.0 * current.0 - x, 2.0 * current.1 - y))
}

struct PathTokens<'a> {
    text: &'a [u8],
    at: usize,
}

impl<'a> PathTokens<'a> {
    fn new(text: &'a str) -> Self {
        Self {
            text: text.as_bytes(),
            at: 0,
        }
    }

    fn skip_separators(&mut self) {
        while self.at < self.text.len()
            && (self.text[self.at].is_ascii_whitespace() || self.text[self.at] == b',')
        {
            self.at += 1;
        }
    }

    fn at_end(&mut self) -> bool {
        self.skip_separators();
        self.at >= self.text.len()
    }

    fn peek_command(&mut self) -> Option<char> {
        self.skip_separators();
        let c = *self.text.get(self.at)? as char;
        (c.is_ascii_alphabetic() && c != 'e' && c != 'E').then_some(c)
    }

    fn take_command(&mut self) {
        self.at += 1;
    }

    fn number(&mut self) -> Option<f64> {
        self.skip_separators();
        let start = self.at;
        let bytes = self.text;
        if matches!(bytes.get(self.at), Some(b'+' | b'-')) {
            self.at += 1;
        }
        let mut dot = false;
        while let Some(&b) = bytes.get(self.at) {
            if b.is_ascii_digit() {
                self.at += 1;
            } else if b == b'.' && !dot {
                dot = true;
                self.at += 1;
            } else {
                break;
            }
        }
        if matches!(bytes.get(self.at), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(bytes.get(self.at), Some(b'+' | b'-')) {
                self.at += 1;
            }
            while bytes.get(self.at).is_some_and(u8::is_ascii_digit) {
                self.at += 1;
            }
        }
        std::str::from_utf8(&bytes[start..self.at])
            .ok()?
            .parse()
            .ok()
    }
}

/// Segments → closed rings of points (curves flattened), transformed.
fn flatten(path: &[Segment], transform: Affine) -> Vec<Vec<(f64, f64)>> {
    const STEPS: usize = 16;
    let mut rings: Vec<Vec<(f64, f64)>> = Vec::new();
    let mut ring: Vec<(f64, f64)> = Vec::new();
    let mut current = (0.0, 0.0);
    let finish = |ring: &mut Vec<(f64, f64)>, rings: &mut Vec<Vec<(f64, f64)>>| {
        if ring.len() > 2 {
            rings.push(ring.iter().map(|p| transform.apply(*p)).collect());
        }
        ring.clear();
    };
    for segment in path {
        match *segment {
            Segment::Move(p) => {
                finish(&mut ring, &mut rings);
                ring.push(p);
                current = p;
            }
            Segment::Line(p) => {
                ring.push(p);
                current = p;
            }
            Segment::Cubic(c1, c2, end) => {
                for step in 1..=STEPS {
                    let t = step as f64 / STEPS as f64;
                    let u = 1.0 - t;
                    let x = u * u * u * current.0
                        + 3.0 * u * u * t * c1.0
                        + 3.0 * u * t * t * c2.0
                        + t * t * t * end.0;
                    let y = u * u * u * current.1
                        + 3.0 * u * u * t * c1.1
                        + 3.0 * u * t * t * c2.1
                        + t * t * t * end.1;
                    ring.push((x, y));
                }
                current = end;
            }
            Segment::Quad(c, end) => {
                for step in 1..=STEPS {
                    let t = step as f64 / STEPS as f64;
                    let u = 1.0 - t;
                    ring.push((
                        u * u * current.0 + 2.0 * u * t * c.0 + t * t * end.0,
                        u * u * current.1 + 2.0 * u * t * c.1 + t * t * end.1,
                    ));
                }
                current = end;
            }
            Segment::Close => {
                let first = ring.first().copied();
                finish(&mut ring, &mut rings);
                // A path continuing after Z starts again where the ring began.
                if let Some(first) = first {
                    current = first;
                    ring.push(first);
                }
            }
        }
    }
    finish(&mut ring, &mut rings);
    rings
}

/// `#rgb`, `#rrggbb`, `rgb(r, g, b)` or `rgba(…)` → `#rrggbb`.
fn css_hex(text: &str) -> Option<String> {
    let text = text.trim();
    let rgb = if text.starts_with('#') {
        parse_hex(text)?
    } else {
        let inner = text
            .strip_prefix("rgba(")
            .or_else(|| text.strip_prefix("rgb("))?
            .strip_suffix(')')?;
        let parts: Vec<u8> = inner
            .split(|c: char| c == ',' || c.is_whitespace() || c == '/')
            .filter(|s| !s.is_empty())
            .take(3)
            .map(|s| {
                s.parse::<f64>()
                    .ok()
                    .map(|v| v.round().clamp(0.0, 255.0) as u8)
            })
            .collect::<Option<_>>()?;
        <[u8; 3]>::try_from(parts).ok()?
    };
    Some(format!("#{:02x}{:02x}{:02x}", rgb[0], rgb[1], rgb[2]))
}

fn parse_hex(text: &str) -> Option<[u8; 3]> {
    let hex = text.strip_prefix('#').filter(|hex| hex.is_ascii())?;
    let byte = |s: &str| u8::from_str_radix(s, 16).ok();
    match hex.len() {
        3 => {
            let v: Vec<u8> = hex
                .chars()
                .map(|c| byte(&format!("{c}{c}")))
                .collect::<Option<_>>()?;
            <[u8; 3]>::try_from(v).ok()
        }
        6 => Some([byte(&hex[0..2])?, byte(&hex[2..4])?, byte(&hex[4..6])?]),
        _ => None,
    }
}

// --------------------------------------------------- approximate fallback

/// Approximates `shape` in `color` until the kit has it.
pub fn render_drawn(shape: &str, color: &str) -> Option<Vec<u8>> {
    let background = [254, 254, 252];
    let body = approximate_color(color);
    let mut canvas = Canvas::new(SIZE, background);
    let s = SIZE as f64;
    let outline: Vec<(f64, f64)> = approximate_shape(shape)
        .into_iter()
        .map(|(x, y)| (x * s + s / 2.0, y * s + s / 2.0))
        .collect();
    canvas.fill(&[outline], body);
    for side in [-1.0, 1.0] {
        let eye: Vec<(f64, f64)> = (0..32)
            .map(|i| {
                let a = TAU * i as f64 / 32.0;
                (
                    s / 2.0 + side * 0.075 * s + 0.028 * s * a.cos(),
                    s * 0.46 + 0.05 * s * a.sin(),
                )
            })
            .collect();
        canvas.fill(&[eye], background);
    }
    canvas.png()
}

fn approximate_color(name: &str) -> [u8; 3] {
    // Grok's palette as its picker shows it; unknown names get a stable hue.
    match name.to_ascii_lowercase().as_str() {
        "black" => [0, 0, 0],
        "brown" => [147, 100, 57],
        "red" => [255, 38, 60],
        "orange" => [255, 103, 0],
        "yellow" => [255, 152, 0],
        "lemon" => [255, 212, 0],
        "green" => [0, 201, 114],
        "cyan" => [0, 188, 166],
        "blue" => [16, 132, 254],
        "violet" => [145, 89, 254],
        "magenta" => [255, 48, 155],
        "gray" | "grey" => [119, 119, 119],
        other => {
            let hash = other
                .bytes()
                .fold(2166136261u32, |h, b| (h ^ b as u32).wrapping_mul(16777619));
            hsl((hash % 360) as f64, 0.65, 0.5)
        }
    }
}

fn hsl(hue: f64, saturation: f64, lightness: f64) -> [u8; 3] {
    let c = (1.0 - (2.0 * lightness - 1.0).abs()) * saturation;
    let x = c * (1.0 - ((hue / 60.0) % 2.0 - 1.0).abs());
    let m = lightness - c / 2.0;
    let (r, g, b) = match (hue / 60.0) as u32 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    [r, g, b].map(|v| ((v + m) * 255.0).round() as u8)
}

/// Outline in unit coordinates centred on 0 (y down).
fn approximate_shape(shape: &str) -> Vec<(f64, f64)> {
    const STEPS: usize = 96;
    let radial = |radius: &dyn Fn(f64) -> f64| -> Vec<(f64, f64)> {
        (0..STEPS)
            .map(|i| {
                let a = TAU * i as f64 / STEPS as f64;
                let r = radius(a);
                (r * a.cos(), r * a.sin())
            })
            .collect()
    };
    match shape {
        "star" => (0..10)
            .map(|i| {
                let a = -PI / 2.0 + PI * i as f64 / 5.0;
                let r = if i % 2 == 0 { 0.38 } else { 0.2 };
                (r * a.cos(), r * a.sin() + 0.02)
            })
            .collect(),
        "teardrop" => (0..STEPS)
            .map(|i| {
                let t = TAU * i as f64 / STEPS as f64;
                (0.32 * t.sin() * (t / 2.0).sin(), -0.37 * t.cos() + 0.03)
            })
            .collect(),
        "square" | "tablet" | "squircle" => {
            radial(&|a: f64| 0.33 / (a.cos().abs().powf(5.0) + a.sin().abs().powf(5.0)).powf(0.2))
        }
        "hex" => (0..6)
            .map(|i| {
                let a = PI / 6.0 + TAU * i as f64 / 6.0;
                (0.38 * a.cos(), 0.38 * a.sin())
            })
            .collect(),
        "flower" | "clover" | "sparkle" => {
            let petals = if shape == "clover" { 4.0 } else { 6.0 };
            radial(&move |a: f64| 0.3 + 0.07 * (petals * a).cos())
        }
        _ => radial(&|a: f64| 0.34 * (1.0 + 0.06 * (3.0 * a).sin() + 0.04 * (5.0 * a + 1.0).cos())),
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn a_transform_with_a_stray_parenthesis_is_rejected_not_a_panic() {
        assert!(parse_transform("a)b(c)").is_none());
        assert!(parse_transform(")translate(1 2)").is_none());
    }

    use super::*;
    use serde_json::json;

    fn capture() -> serde_json::Value {
        json!({
            "shapes": {
                "box": {
                    "view_box": [-15.0, -15.0, 259.0, 259.0],
                    "transform": "translate(114.27 114.27) scale(1.04) translate(-114.27 -114.27)",
                    "head": "M10 10L220 10L220 220L10 220Z",
                    "eyes": ["M80 90C80 80 100 80 100 90C100 100 80 100 80 90Z", "m130 90 h20 v20 h-20 z"]
                },
                "broken": {"view_box": [0, 0, 10, 10], "head": "M0 0A5 5 0 0 1 10 10Z", "eyes": []}
            },
            "colors": {"Magenta": "rgb(255, 48, 155)", "Black": "#000"},
            "eye": "rgb(254, 254, 252)"
        })
    }

    #[test]
    fn kit_from_capture_normalizes_and_drops_unparseable_shapes() {
        let kit = AvatarKit::from_capture(&capture(), 7).unwrap();
        assert_eq!(kit.shapes.keys().collect::<Vec<_>>(), ["box"]);
        assert_eq!(kit.colors["magenta"], "#ff309b");
        assert_eq!(kit.colors["black"], "#000000");
        assert_eq!(kit.eye, "#fefefc");
        assert!(kit.has("box", "Magenta"));
        assert!(!kit.has("star", "magenta"));
    }

    #[test]
    fn renders_body_and_eyes_from_the_kit() {
        let kit = AvatarKit::from_capture(&capture(), 7).unwrap();
        let png = kit.render("box", "magenta").unwrap();
        let image = image::load_from_memory(&png).unwrap().to_rgb8();
        assert_eq!(image.dimensions(), (SIZE, SIZE));
        // Corners are background; the lower middle of the body is magenta.
        assert_eq!(image.get_pixel(1, 1).0, [254, 254, 252]);
        assert_eq!(image.get_pixel(SIZE / 2, SIZE * 2 / 3).0, [255, 48, 155]);
        assert!(kit.render("missing", "magenta").is_none());
    }

    fn agent(shape: Option<&str>, color: Option<&str>) -> Agent {
        serde_json::from_value(json!({"id": "a", "avatarShape": shape, "avatarColor": color}))
            .unwrap()
    }

    #[test]
    fn avatars_cache_drawings_and_fall_back_without_downgrading() {
        let dir = std::env::temp_dir().join(format!("grok-avatars-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let kit_path = dir.join("avatar-kit.json");
        let kit = AvatarKit::from_capture(&capture(), 7).unwrap();
        kit.save(&kit_path).unwrap();
        let avatars = Avatars::new(kit_path.clone(), None).with_default(b"default".to_vec());

        // Drawn from the kit, then cached under a hash of the drawing.
        let boxy = agent(Some("box"), Some("Magenta"));
        let locator = avatars.locator(&boxy).unwrap();
        let hash = kit.look_hash("box", "magenta").unwrap();
        assert_eq!(locator, format!("grok:box:magenta:{hash}"));
        let drawn = avatars.render(&locator).unwrap().bytes;
        assert!(
            dir.join("avatars")
                .join(format!("box~magenta~{hash}.png"))
                .exists()
        );

        // A re-read kit that draws the same keeps the locator.
        AvatarKit::from_capture(&capture(), 9)
            .unwrap()
            .save(&kit_path)
            .unwrap();
        assert_eq!(avatars.locator(&boxy).unwrap(), locator);

        // Without a kit, the cached drawing keeps serving.
        std::fs::remove_file(&kit_path).unwrap();
        let without_kit = Avatars::new(kit_path, None).with_default(b"default".to_vec());
        assert_eq!(without_kit.locator(&boxy).unwrap(), locator);
        assert_eq!(without_kit.render(&locator).unwrap().bytes, drawn);

        // A look never drawn is approximated; no look at all is the default.
        let star = without_kit
            .locator(&agent(Some("star"), Some("blue")))
            .unwrap();
        assert_eq!(star, "drawn:star:blue");
        assert_ne!(without_kit.render(&star).unwrap().bytes, b"default");
        assert_eq!(
            without_kit.locator(&agent(None, None)).as_deref(),
            Some(DEFAULT_LOCATOR)
        );
        assert_eq!(
            without_kit.render(DEFAULT_LOCATOR).unwrap().bytes,
            b"default"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn parses_relative_and_implicit_path_commands() {
        let path = parse_path("m10 10 20 0 0 20z").unwrap();
        assert_eq!(
            path,
            [
                Segment::Move((10.0, 10.0)),
                Segment::Line((30.0, 10.0)),
                Segment::Line((30.0, 30.0)),
                Segment::Close
            ]
        );
        assert!(parse_path("M0 0A5 5 0 0 1 10 10").is_none());
        assert_eq!(
            parse_path("M1e1-2.5").unwrap(),
            [Segment::Move((10.0, -2.5))]
        );
    }

    #[test]
    fn transforms_compose_in_svg_order() {
        let t = parse_transform("translate(10 0) scale(2)").unwrap();
        assert_eq!(t.apply((1.0, 1.0)), (12.0, 2.0));
    }

    #[test]
    fn approximate_avatars_render_for_any_name() {
        for (shape, color) in [
            ("star", "magenta"),
            ("blob", "blue"),
            ("teardrop", "black"),
            ("nope", "plaid"),
        ] {
            let png = render_drawn(shape, color).unwrap();
            let image = image::load_from_memory(&png).unwrap().to_rgb8();
            assert_ne!(image.get_pixel(256, 330), image.get_pixel(2, 2), "{shape}");
        }
    }

    #[test]
    fn decodes_only_image_data_urls() {
        let file = decode_data_url("data:image/png;base64,iVBORw0KGgo=").unwrap();
        assert_eq!(file.mime, "image/png");
        assert!(decode_data_url("data:text/html;base64,PGI+").is_none());
    }
}

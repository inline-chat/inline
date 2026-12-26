use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use std::{fs, io};

use crate::errors::CliError;
use crate::output::format_bytes;
use crate::validation::file_label;
use inline_protocol::proto;
use inline_sdk::NativeUploadInput;
use inline_sdk::api::{UploadFileInput, UploadFileResult, UploadFileType, UploadVideoMetadata};

pub(crate) const MAX_ATTACHMENT_BYTES: u64 = 500_000_000;
const VIDEO_PROBE_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone)]
pub(crate) struct PreparedAttachment {
    upload_path: PathBuf,
    pub(crate) display_name: String,
    file_name: String,
    mime_type: Option<String>,
    file_type: UploadFileType,
    video_metadata: Option<UploadVideoMetadata>,
    #[allow(dead_code)]
    pub(crate) size_bytes: u64,
    cleanup_path: Option<PathBuf>,
}

impl PreparedAttachment {
    #[allow(dead_code)] // Retained until the public HTTP API compatibility surface is deprecated.
    pub(crate) fn to_upload_input(&self) -> UploadFileInput {
        let mut input = UploadFileInput::new(
            self.upload_path.clone(),
            self.file_name.clone(),
            self.file_type,
        );
        if let Some(mime_type) = self.mime_type.as_deref() {
            input = input.with_mime_type(mime_type);
        }
        if let Some(metadata) = self.video_metadata {
            input = input.with_video_metadata(metadata);
        }
        input
    }

    pub(crate) fn to_native_upload_input(&self) -> NativeUploadInput {
        let kind = match self.file_type {
            UploadFileType::Photo => proto::UploadKind::Photo,
            UploadFileType::Video => proto::UploadKind::Video,
            UploadFileType::Document => proto::UploadKind::Document,
            _ => proto::UploadKind::Document,
        };
        let mut input = NativeUploadInput::new(
            self.upload_path.clone(),
            self.file_name.clone(),
            self.mime_type
                .clone()
                .unwrap_or_else(|| "application/octet-stream".to_string()),
            kind,
        );
        input.video = self
            .video_metadata
            .map(|metadata| proto::UploadVideoMetadata {
                width: metadata.width.max(0) as u32,
                height: metadata.height.max(0) as u32,
                duration: metadata.duration.max(0) as u32,
                is_animated: false,
                has_audio: None,
            });
        input
    }
}

impl Drop for PreparedAttachment {
    fn drop(&mut self) {
        if let Some(path) = self.cleanup_path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

pub(crate) fn prepare_attachments(
    paths: &[PathBuf],
    data_dir: &Path,
    force_file: bool,
    quiet: bool,
) -> Result<Vec<PreparedAttachment>, Box<dyn std::error::Error>> {
    if paths.is_empty() {
        return Ok(Vec::new());
    }

    let mut prepared = Vec::with_capacity(paths.len());
    for path in paths {
        let metadata = fs::metadata(path).map_err(|_| {
            CliError::invalid_args(format!("Attachment not found: {}", file_label(path)))
        })?;
        if metadata.is_dir() {
            prepared.push(prepare_directory_attachment(path, data_dir, quiet)?);
        } else if metadata.is_file() {
            prepared.push(prepare_file_attachment(
                path,
                metadata.len(),
                force_file,
                quiet,
            )?);
        } else {
            return Err(CliError::invalid_args(format!(
                "Attachment is not a file or folder: {}",
                file_label(path)
            ))
            .into());
        }
    }

    Ok(prepared)
}

#[allow(dead_code)] // Retained for callers still decoding the public HTTP upload response.
pub(crate) fn input_media_from_upload(
    upload: &UploadFileResult,
) -> Result<proto::InputMedia, Box<dyn std::error::Error>> {
    if let Some(photo_id) = upload.photo_id {
        return Ok(proto::InputMedia {
            media: Some(proto::input_media::Media::Photo(proto::InputMediaPhoto {
                photo_id,
            })),
        });
    }
    if let Some(video_id) = upload.video_id {
        return Ok(proto::InputMedia {
            media: Some(proto::input_media::Media::Video(proto::InputMediaVideo {
                video_id,
            })),
        });
    }
    if let Some(document_id) = upload.document_id {
        return Ok(proto::InputMedia {
            media: Some(proto::input_media::Media::Document(
                proto::InputMediaDocument { document_id },
            )),
        });
    }
    Err(CliError::unexpected_api_response("uploadFile", "missing media id").into())
}

pub(crate) fn input_media_from_native_upload(
    upload: &proto::UploadComplete,
) -> Result<proto::InputMedia, Box<dyn std::error::Error>> {
    let media = match upload.media.as_ref() {
        Some(proto::upload_complete::Media::Photo(photo)) => {
            proto::input_media::Media::Photo(proto::InputMediaPhoto { photo_id: photo.id })
        }
        Some(proto::upload_complete::Media::Video(video)) => {
            proto::input_media::Media::Video(proto::InputMediaVideo { video_id: video.id })
        }
        Some(proto::upload_complete::Media::Document(document)) => {
            proto::input_media::Media::Document(proto::InputMediaDocument {
                document_id: document.id,
            })
        }
        Some(proto::upload_complete::Media::Voice(voice)) => {
            proto::input_media::Media::Voice(proto::InputMediaVoice { voice_id: voice.id })
        }
        None => {
            return Err(CliError::unexpected_api_response("finishUpload", "missing media").into());
        }
    };
    Ok(proto::InputMedia { media: Some(media) })
}

fn prepare_directory_attachment(
    path: &Path,
    data_dir: &Path,
    quiet: bool,
) -> Result<PreparedAttachment, Box<dyn std::error::Error>> {
    if !quiet {
        eprintln!("Zipping folder {}...", path.display());
    }
    let (zip_path, zip_name) = zip_directory(path, data_dir)?;
    let size = fs::metadata(&zip_path)?.len();
    if let Err(error) = ensure_attachment_size(&zip_name, size, quiet) {
        let _ = fs::remove_file(&zip_path);
        return Err(error);
    }

    Ok(PreparedAttachment {
        upload_path: zip_path.clone(),
        display_name: path.display().to_string(),
        file_name: zip_name,
        mime_type: Some("application/zip".to_string()),
        file_type: UploadFileType::Document,
        video_metadata: None,
        size_bytes: size,
        cleanup_path: Some(zip_path),
    })
}

fn prepare_file_attachment(
    path: &Path,
    size: u64,
    force_file: bool,
    quiet: bool,
) -> Result<PreparedAttachment, Box<dyn std::error::Error>> {
    let display_name = path.display().to_string();
    ensure_attachment_size(&display_name, size, quiet)?;

    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| CliError::invalid_args("Attachment file name is invalid"))?
        .to_string();

    let mime_type = mime_guess::from_path(path)
        .first()
        .map(|mime| mime.essence_str().to_string());

    let mut file_type = upload_file_type(path, mime_type.as_deref());

    if force_file && matches!(file_type, UploadFileType::Photo | UploadFileType::Video) {
        file_type = UploadFileType::Document;
    }

    // The server stores photos as JPEG or PNG only.
    if matches!(file_type, UploadFileType::Photo) && mime_type.as_deref() == Some("image/webp") {
        match convert_webp_photo(path) {
            Some(photo) => {
                let file_name = Path::new(&file_name)
                    .with_extension(photo.extension)
                    .to_string_lossy()
                    .into_owned();
                return Ok(PreparedAttachment {
                    upload_path: photo.path.clone(),
                    display_name,
                    file_name,
                    mime_type: Some(photo.mime_type.to_string()),
                    file_type,
                    video_metadata: None,
                    size_bytes: photo.size,
                    cleanup_path: Some(photo.path),
                });
            }
            // Animated or unreadable: send the original as a file.
            None => file_type = UploadFileType::Document,
        }
    }

    let mut video_metadata = None;
    if matches!(file_type, UploadFileType::Video) {
        if let Some(metadata) = probe_video_metadata(path) {
            video_metadata = Some(metadata);
        } else {
            if !quiet {
                eprintln!(
                    "Warning: could not read video metadata for {}. Uploading as document.",
                    display_name
                );
            }
            file_type = UploadFileType::Document;
        }
    }

    Ok(PreparedAttachment {
        upload_path: path.to_path_buf(),
        display_name,
        file_name,
        mime_type,
        file_type,
        video_metadata,
        size_bytes: size,
        cleanup_path: None,
    })
}

/// A profile photo ready to upload. Rejects anything that is not an image.
/// Keep it until the upload finishes: a converted copy is removed on drop.
pub(crate) fn prepare_photo_upload(
    path: &Path,
) -> Result<PreparedAttachment, Box<dyn std::error::Error>> {
    let metadata = fs::metadata(path)
        .map_err(|_| CliError::invalid_args(format!("File not found: {}", file_label(path))))?;
    if !metadata.is_file() {
        return Err(CliError::invalid_args(format!("Not a file: {}", file_label(path))).into());
    }
    let attachment = prepare_file_attachment(path, metadata.len(), false, true)?;
    if !matches!(attachment.file_type, UploadFileType::Photo) {
        return Err(CliError::invalid_args(format!(
            "Not an image file: {} (use a .jpg, .png, .webp or .gif file)",
            file_label(path)
        ))
        .into());
    }
    Ok(attachment)
}

struct ConvertedPhoto {
    path: PathBuf,
    extension: &'static str,
    mime_type: &'static str,
    size: u64,
}

/// A still WebP re-encoded for upload: PNG when any pixel is transparent,
/// JPEG otherwise. None for an animated or unreadable file.
fn convert_webp_photo(path: &Path) -> Option<ConvertedPhoto> {
    use image::codecs::jpeg::JpegEncoder;
    use image::codecs::webp::WebPDecoder;
    use image::metadata::Orientation;
    use image::{DynamicImage, ImageDecoder as _, ImageFormat};

    let reader = io::BufReader::new(fs::File::open(path).ok()?);
    let mut decoder = WebPDecoder::new(reader).ok()?;
    if decoder.has_animation() {
        return None;
    }
    // The new file says nothing about how the photo was held, so turn it here.
    let exif = decoder.exif_metadata().ok().flatten().unwrap_or_default();
    let orientation = Orientation::from_exif_chunk(exif.strip_prefix(b"Exif\0\0").unwrap_or(&exif));
    let mut image = DynamicImage::from_decoder(decoder).ok()?;
    if let Some(orientation) = orientation {
        image.apply_orientation(orientation);
    }
    let transparent = match &image {
        DynamicImage::ImageRgba8(pixels) => pixels.pixels().any(|pixel| pixel.0[3] < u8::MAX),
        other => other.color().has_alpha(),
    };
    let (extension, mime_type) = if transparent {
        ("png", "image/png")
    } else {
        ("jpg", "image/jpeg")
    };
    let mut file = tempfile::Builder::new()
        .prefix("inline-photo-")
        .suffix(&format!(".{extension}"))
        .tempfile()
        .ok()?;
    let mut writer = io::BufWriter::new(file.as_file_mut());
    if transparent {
        image.write_to(&mut writer, ImageFormat::Png).ok()?;
    } else {
        JpegEncoder::new_with_quality(&mut writer, 90)
            .encode_image(&image.to_rgb8())
            .ok()?;
    }
    io::Write::flush(&mut writer).ok()?;
    drop(writer);
    let size = file.as_file().metadata().ok()?.len();
    let path = file.into_temp_path().keep().ok()?;
    Some(ConvertedPhoto {
        path,
        extension,
        mime_type,
        size,
    })
}

fn ensure_attachment_size(
    label: &str,
    size: u64,
    quiet: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    if size > MAX_ATTACHMENT_BYTES {
        let size_label = format_bytes(size as i64);
        if !quiet {
            eprintln!("Attachment {} is {} (limit 500MB).", label, size_label);
        }
        return Err(
            CliError::invalid_args(format!("Attachment is over the 500MB limit: {label}")).into(),
        );
    }
    Ok(())
}

fn zip_directory(
    dir: &Path,
    data_dir: &Path,
) -> Result<(PathBuf, String), Box<dyn std::error::Error>> {
    fs::create_dir_all(data_dir)?;
    let folder_name = dir
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("folder");
    let zip_name = format!("{}.zip", folder_name);
    // A unique file per upload: two folders with the same name never share one,
    // and a failed zip is removed when `archive` drops.
    let archive = tempfile::Builder::new()
        .prefix(&format!("{}-", folder_name))
        .suffix(".zip")
        .tempfile_in(data_dir)?;
    let mut zip = zip::ZipWriter::new(archive.reopen()?);
    let options = zip::write::FileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o644);

    let mut has_entries = false;
    for entry in walkdir::WalkDir::new(dir) {
        // An unreadable entry fails the upload rather than leaving it out of the zip.
        let entry = entry?;
        if entry.path() == dir {
            continue;
        }
        if entry.file_type().is_symlink() {
            continue;
        }

        let relative = entry.path().strip_prefix(dir)?;
        let mut name = relative.to_string_lossy().replace('\\', "/");
        if entry.file_type().is_dir() {
            name.push('/');
            zip.add_directory(name, options)?;
            continue;
        }

        if entry.file_type().is_file() {
            has_entries = true;
            zip.start_file(name, options)?;
            let mut input = fs::File::open(entry.path())?;
            io::copy(&mut input, &mut zip)?;
        }
    }

    zip.finish()?;

    if !has_entries {
        return Err(CliError::invalid_args("Folder has no files to upload.").into());
    }

    let zip_path = archive.into_temp_path().keep()?;
    Ok((zip_path, zip_name))
}

fn upload_file_type(path: &Path, mime_type: Option<&str>) -> UploadFileType {
    // The server stores photos as JPEG or PNG (WebP is converted before the upload); GIF, HEIC,
    // TIFF, BMP and other images go as documents instead of failing the upload.
    match mime_type {
        Some("image/jpeg" | "image/png" | "image/webp") => UploadFileType::Photo,
        // Videos are stored only as .mp4, so a .mov screen recording goes as a document.
        Some("video/mp4") if has_mp4_extension(path) => UploadFileType::Video,
        _ => UploadFileType::Document,
    }
}

fn has_mp4_extension(path: &Path) -> bool {
    path.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("mp4"))
}

fn probe_video_metadata(path: &Path) -> Option<UploadVideoMetadata> {
    let mut command = std::process::Command::new("ffprobe");
    command
        .arg("-v")
        .arg("error")
        .arg("-select_streams")
        .arg("v:0")
        .arg("-show_entries")
        .arg("stream=width,height,duration:stream_side_data=rotation")
        .arg("-of")
        .arg("json")
        .arg(path);
    let output = bounded_video_probe(&mut command, VIDEO_PROBE_TIMEOUT)?;

    parse_video_metadata(&output.stdout)
}

fn parse_video_metadata(json: &[u8]) -> Option<UploadVideoMetadata> {
    let parsed: FfprobeOutput = serde_json::from_slice(json).ok()?;
    let stream = parsed.streams.into_iter().next()?;
    let (mut width, mut height) = (stream.width?, stream.height?);
    // Phones store an upright video on its side with a note to turn it.
    let rotation = stream.side_data_list.iter().find_map(|data| data.rotation);
    if rotation.is_some_and(|degrees| (degrees.abs() % 180.0 - 90.0).abs() < 45.0) {
        std::mem::swap(&mut width, &mut height);
    }
    let duration = stream
        .duration
        .and_then(|value| value.parse::<f64>().ok())?;
    if width <= 0 || height <= 0 {
        return None;
    }
    let duration = duration.ceil() as i32;
    if duration <= 0 {
        return None;
    }

    Some(UploadVideoMetadata {
        width,
        height,
        duration,
    })
}

fn bounded_video_probe(
    command: &mut std::process::Command,
    timeout: Duration,
) -> Option<std::process::Output> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return child.wait_with_output().ok(),
            Ok(Some(_)) => return None,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => {}
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[derive(serde::Deserialize)]
struct FfprobeOutput {
    streams: Vec<FfprobeStream>,
}

#[derive(serde::Deserialize)]
struct FfprobeStream {
    width: Option<i32>,
    height: Option<i32>,
    duration: Option<String>,
    #[serde(default)]
    side_data_list: Vec<FfprobeSideData>,
}

#[derive(serde::Deserialize)]
struct FfprobeSideData {
    rotation: Option<f64>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use inline_sdk::api::UploadFileResult;

    #[test]
    fn same_named_folders_zip_to_separate_files() {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().join("data");
        let first = root.path().join("a").join("photos");
        let second = root.path().join("b").join("photos");
        fs::create_dir_all(&first).unwrap();
        fs::create_dir_all(&second).unwrap();
        fs::write(first.join("one.txt"), b"first").unwrap();
        fs::write(second.join("two.txt"), b"second").unwrap();

        let (first_zip, first_name) = zip_directory(&first, &data_dir).unwrap();
        let (second_zip, second_name) = zip_directory(&second, &data_dir).unwrap();

        assert_eq!(first_name, "photos.zip");
        assert_eq!(second_name, "photos.zip");
        assert_ne!(first_zip, second_zip);
        let entries = |path: &Path| {
            let mut archive = zip::ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
            (0..archive.len())
                .map(|index| archive.by_index(index).unwrap().name().to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(entries(&first_zip), vec!["one.txt"]);
        assert_eq!(entries(&second_zip), vec!["two.txt"]);
    }

    #[test]
    fn a_failed_zip_leaves_nothing_behind() {
        let root = tempfile::tempdir().unwrap();
        let data_dir = root.path().join("data");
        let empty = root.path().join("empty");
        fs::create_dir_all(&empty).unwrap();

        assert!(zip_directory(&empty, &data_dir).is_err());
        assert_eq!(fs::read_dir(&data_dir).unwrap().count(), 0);
    }

    #[test]
    fn an_unreadable_video_uploads_as_a_document_in_quiet_mode() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("clip.mp4");
        fs::write(&path, b"not a video").unwrap();

        let prepared = prepare_file_attachment(&path, 11, false, true).unwrap();

        assert!(matches!(prepared.file_type, UploadFileType::Document));
        assert!(prepared.video_metadata.is_none());
    }

    #[test]
    fn metadata_probe_kills_a_stalled_child_within_its_own_deadline() {
        let mut command = std::process::Command::new("sleep");
        command.arg("5");
        let started = Instant::now();
        assert!(bounded_video_probe(&mut command, Duration::from_millis(30)).is_none());
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn only_mp4_goes_as_a_video() {
        for (name, is_video) in [
            ("clip.mp4", true),
            ("CLIP.MP4", true),
            ("recording.mov", false),
            ("clip.webm", false),
            ("clip.m4v", false),
        ] {
            let path = PathBuf::from(name);
            let mime = mime_guess::from_path(&path).first().unwrap();
            assert_eq!(
                matches!(
                    upload_file_type(&path, Some(mime.essence_str())),
                    UploadFileType::Video
                ),
                is_video,
                "{name}"
            );
        }
    }

    #[test]
    fn a_turned_video_reports_the_size_it_is_shown_at() {
        let size = |side_data: &str| {
            let json = format!(
                r#"{{"streams":[{{"width":640,"height":360,"duration":"1.5"{side_data}}}]}}"#
            );
            let video = parse_video_metadata(json.as_bytes()).unwrap();
            (video.width, video.height, video.duration)
        };
        assert_eq!(size(""), (640, 360, 2));
        assert_eq!(size(r#","side_data_list":[{}]"#), (640, 360, 2));
        for (degrees, expected) in [
            (-90, (360, 640, 2)),
            (90, (360, 640, 2)),
            (270, (360, 640, 2)),
            (180, (640, 360, 2)),
        ] {
            let side_data = format!(r#","side_data_list":[{{}},{{"rotation":{degrees}}}]"#);
            assert_eq!(size(&side_data), expected, "{degrees} degrees");
        }
    }

    #[test]
    fn upload_response_without_media_id_is_structured() {
        let upload = UploadFileResult {
            file_unique_id: "file-1".to_string(),
            photo_id: None,
            video_id: None,
            document_id: None,
        };

        let err = input_media_from_upload(&upload).unwrap_err();
        let cli_err = err.downcast_ref::<CliError>().unwrap();

        assert_eq!(cli_err.code, "unexpected_api_response");
        assert!(cli_err.message.contains("uploadFile"));
        assert!(cli_err.message.contains("missing media id"));
    }

    #[test]
    fn upload_response_maps_first_media_id_to_input_media() {
        let upload = UploadFileResult {
            file_unique_id: "file-1".to_string(),
            photo_id: Some(11),
            video_id: Some(22),
            document_id: Some(33),
        };

        let media = input_media_from_upload(&upload).unwrap();
        match media.media {
            Some(proto::input_media::Media::Photo(photo)) => assert_eq!(photo.photo_id, 11),
            other => panic!("expected photo media, got {other:?}"),
        }
    }

    #[test]
    fn prepare_file_attachment_infers_photo_and_force_file_document() {
        let path = PathBuf::from("image.jpg");

        let photo = prepare_file_attachment(&path, 100, false, true).unwrap();
        assert!(matches!(photo.file_type, UploadFileType::Photo));
        assert_eq!(photo.mime_type.as_deref(), Some("image/jpeg"));

        let document = prepare_file_attachment(&path, 100, true, true).unwrap();
        assert!(matches!(document.file_type, UploadFileType::Document));
        assert_eq!(document.to_upload_input().file_name, "image.jpg");
    }

    #[test]
    fn images_the_server_cannot_store_as_photos_go_as_documents() {
        for name in ["scan.heic", "scan.tiff", "scan.bmp", "loop.gif"] {
            let attachment =
                prepare_file_attachment(&PathBuf::from(name), 100, false, true).unwrap();
            assert!(
                matches!(attachment.file_type, UploadFileType::Document),
                "{name} should upload as a document"
            );
        }
        let png = prepare_file_attachment(&PathBuf::from("shot.png"), 100, false, true).unwrap();
        assert!(matches!(png.file_type, UploadFileType::Photo));
    }

    fn write_webp(path: &Path, image: image::DynamicImage) {
        let file = fs::File::create(path).unwrap();
        image::codecs::webp::WebPEncoder::new_lossless(file)
            .encode(
                image.as_bytes(),
                image.width(),
                image.height(),
                image.color().into(),
            )
            .unwrap();
    }

    #[test]
    fn webp_photos_upload_as_jpeg_or_png() {
        let directory = tempfile::tempdir().unwrap();

        let opaque = directory.path().join("sunset.webp");
        write_webp(
            &opaque,
            image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
                4,
                3,
                image::Rgb([200, 80, 20]),
            )),
        );
        let photo = prepare_file_attachment(&opaque, 1, false, true).unwrap();
        assert!(matches!(photo.file_type, UploadFileType::Photo));
        assert_eq!(photo.mime_type.as_deref(), Some("image/jpeg"));
        assert_eq!(photo.file_name, "sunset.jpg");
        let converted = photo.upload_path.clone();
        assert_ne!(converted, opaque);
        let decoded = image::open(&converted).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (4, 3));
        assert_eq!(
            image::guess_format(&fs::read(&converted).unwrap()).unwrap(),
            image::ImageFormat::Jpeg
        );
        assert_eq!(photo.size_bytes, fs::metadata(&converted).unwrap().len());
        drop(photo);
        assert!(!converted.exists(), "the converted copy is removed");
        assert!(opaque.exists(), "the original is kept");

        let transparent = directory.path().join("logo.webp");
        let mut pixels = image::RgbaImage::from_pixel(2, 2, image::Rgba([0, 0, 0, 255]));
        pixels.put_pixel(1, 1, image::Rgba([0, 0, 0, 0]));
        write_webp(&transparent, image::DynamicImage::ImageRgba8(pixels));
        let photo = prepare_file_attachment(&transparent, 1, false, true).unwrap();
        assert_eq!(photo.mime_type.as_deref(), Some("image/png"));
        assert_eq!(photo.file_name, "logo.png");
        assert_eq!(
            image::open(&photo.upload_path)
                .unwrap()
                .to_rgba8()
                .get_pixel(1, 1)
                .0[3],
            0
        );

        // `--force-file` sends the original untouched.
        let file = prepare_file_attachment(&opaque, 1, true, true).unwrap();
        assert!(matches!(file.file_type, UploadFileType::Document));
        assert_eq!(file.upload_path, opaque);
        assert_eq!(file.file_name, "sunset.webp");
    }

    #[test]
    fn a_webp_photo_taken_sideways_is_sent_upright() {
        use image::ImageEncoder as _;

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("sideways.webp");
        // Turned a quarter: orientation 6 and nothing else. Some writers put
        // the JPEG prefix in front.
        let exif = b"MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0";
        for exif in [exif.to_vec(), [&b"Exif\0\0"[..], exif].concat()] {
            let mut encoder =
                image::codecs::webp::WebPEncoder::new_lossless(fs::File::create(&path).unwrap());
            encoder.set_exif_metadata(exif).unwrap();
            encoder
                .write_image(&[90; 4 * 3 * 3], 4, 3, image::ExtendedColorType::Rgb8)
                .unwrap();

            let photo = prepare_file_attachment(&path, 1, false, true).unwrap();

            let sent = image::open(&photo.upload_path).unwrap();
            assert_eq!((sent.width(), sent.height()), (3, 4));
        }

        // One cut short inside that note is still a photo.
        let bytes = fs::read(&path).unwrap();
        fs::write(&path, &bytes[..bytes.len() - 9]).unwrap();
        let photo = prepare_file_attachment(&path, 1, false, true).unwrap();
        assert!(matches!(photo.file_type, UploadFileType::Photo));
    }

    #[test]
    fn unreadable_webp_goes_as_a_file() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("broken.webp");
        fs::write(&path, b"not a webp").unwrap();
        let attachment = prepare_file_attachment(&path, 10, false, true).unwrap();
        assert!(matches!(attachment.file_type, UploadFileType::Document));
        assert_eq!(attachment.upload_path, path);
        assert_eq!(attachment.file_name, "broken.webp");
        assert_eq!(attachment.mime_type.as_deref(), Some("image/webp"));
    }

    #[test]
    fn oversized_attachment_errors_are_structured() {
        let err = ensure_attachment_size("big.bin", MAX_ATTACHMENT_BYTES + 1, true).unwrap_err();
        let cli_err = err.downcast_ref::<CliError>().unwrap();

        assert_eq!(cli_err.code, "invalid_args");
        assert_eq!(
            cli_err.message,
            "Attachment is over the 500MB limit: big.bin"
        );
    }
}

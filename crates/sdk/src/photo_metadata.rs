//! Takes the place, time and camera out of a photo before it is uploaded.
//!
//! The server publishes a native upload byte for byte, so removing them is the
//! client's part. The picture is never encoded again: the blocks around it are
//! dropped, and only what is needed to draw it stays (its color profile and
//! which way up it goes).

const JPEG_START: &[u8] = &[0xFF, 0xD8];
const PNG_START: &[u8] = b"\x89PNG\r\n\x1a\n";
const EXIF_START: &[u8] = b"Exif\0\0";

/// Optional PNG chunks that change how the picture looks. Every other optional
/// chunk is dropped, so one this list doesn't know can't carry anything out.
const PNG_KEPT: [&[u8]; 16] = [
    b"tRNS", b"gAMA", b"cHRM", b"sRGB", b"iCCP", b"cICP", b"mDCV", b"cLLI", b"sBIT", b"bKGD",
    b"hIST", b"pHYs", b"sPLT", b"acTL", b"fcTL", b"fdAT",
];

/// The parts of a WebP file that draw it.
const WEBP_KEPT: [&[u8]; 7] = [
    b"VP8 ", b"VP8L", b"VP8X", b"ALPH", b"ANIM", b"ANMF", b"ICCP",
];

/// The photo without its metadata, or `None` when it holds no picture. The
/// server takes photos named as JPEG or PNG, and a WebP is often misnamed as
/// one. Any other kind of file comes back as it is.
pub(crate) fn without_metadata(bytes: Vec<u8>) -> Option<Vec<u8>> {
    if bytes.starts_with(JPEG_START) {
        jpeg(&bytes)
    } else if bytes.starts_with(PNG_START) {
        png(&bytes)
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(webp(&bytes))
    } else {
        Some(bytes)
    }
}

fn jpeg(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(JPEG_START);
    let mut rest = &bytes[JPEG_START.len()..];
    let mut oriented = false;
    let mut drawn = false;
    loop {
        // Readers skip stray bytes before a marker, and markers may be padded.
        let marker = rest.iter().position(|byte| *byte == 0xFF).and_then(|at| {
            rest[at..]
                .iter()
                .position(|b| *b != 0xFF)
                .map(|pad| at + pad)
        });
        let Some(at) = marker else {
            return drawn.then_some(out);
        };
        let marker = rest[at];
        rest = &rest[at + 1..];
        match marker {
            // The end. Phones append a video clip or a second picture, with
            // metadata of its own, behind it.
            0xD9 => {
                out.extend_from_slice(&[0xFF, marker]);
                return drawn.then_some(out);
            }
            0x00..=0xBF | 0xD0..=0xD8 => continue,
            _ => {}
        }
        let length = rest
            .first_chunk()
            .map(|length| usize::from(u16::from_be_bytes(*length)));
        let segment = length.and_then(|length| rest.get(..length));
        let Some((segment, body)) = segment.and_then(|all| Some((all, all.get(2..)?))) else {
            return drawn.then_some(out);
        };
        rest = &rest[segment.len()..];
        let keep = match marker {
            0xE0 => body.starts_with(b"JFIF\0"),
            0xE2 => body.starts_with(b"ICC_PROFILE\0"),
            // Says how the colors are stored.
            0xEE => body.starts_with(b"Adobe"),
            0xE1..=0xEF | 0xFE => false,
            _ => true,
        };
        if keep {
            out.extend_from_slice(&[0xFF, marker]);
            out.extend_from_slice(segment);
        } else if marker == 0xE1
            && !oriented
            && body.starts_with(EXIF_START)
            && let Some(turn) = orientation(body)
        {
            let exif = orientation_only(turn);
            out.extend_from_slice(&[0xFF, marker, 0, (2 + 6 + exif.len()) as u8]);
            out.extend_from_slice(EXIF_START);
            out.extend_from_slice(&exif);
            oriented = true;
        }
        if marker == 0xDA {
            let scan = jpeg_scan_length(rest);
            out.extend_from_slice(&rest[..scan]);
            rest = &rest[scan..];
            drawn = true;
        }
    }
}

/// How far the picture data after a scan header reaches: up to the next marker
/// that isn't part of the data, or the end of a file that was cut short. Codes
/// that are no marker at all are damage, which readers pass over.
fn jpeg_scan_length(data: &[u8]) -> usize {
    data.windows(2)
        .position(|pair| pair[0] == 0xFF && !matches!(pair[1], 0x00..=0xBF | 0xD0..=0xD7 | 0xFF))
        .unwrap_or(data.len())
}

fn png(bytes: &[u8]) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(PNG_START);
    let mut rest = &bytes[PNG_START.len()..];
    let mut drawn = false;
    // Each chunk is a length, a name, that many bytes and a checksum.
    while let Some(name) = rest.get(4..8) {
        let length = rest
            .first_chunk()
            .map(|length| u32::from_be_bytes(*length) as usize)?;
        drawn |= name == b"IDAT";
        // The last chunk of a file that was cut short.
        let chunk = &rest[..length.saturating_add(12).min(rest.len())];
        rest = &rest[chunk.len()..];
        let required = name[0].is_ascii_uppercase();
        if required || PNG_KEPT.contains(&name) {
            out.extend_from_slice(chunk);
        } else if name == b"eXIf"
            && let Some(turn) = orientation(&chunk[8..])
        {
            let exif = orientation_only(turn);
            out.extend_from_slice(&(exif.len() as u32).to_be_bytes());
            let named = out.len();
            out.extend_from_slice(b"eXIf");
            out.extend_from_slice(&exif);
            let checksum = crc32(&out[named..]);
            out.extend_from_slice(&checksum.to_be_bytes());
        }
        if name == b"IEND" {
            break;
        }
    }
    drawn.then_some(out)
}

fn webp(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..12]);
    let mut rest = &bytes[12..];
    let mut features = None;
    let mut oriented = false;
    // Each chunk is a name, a length and that many bytes, padded to be even.
    while let Some(name) = rest.get(..4) {
        let Some(length) = rest[4..].first_chunk() else {
            break;
        };
        let length = u32::from_le_bytes(*length) as usize;
        let padded = length.saturating_add(8).saturating_add(length % 2);
        let chunk = &rest[..padded.min(rest.len())];
        rest = &rest[chunk.len()..];
        if WEBP_KEPT.contains(&name) {
            if name == b"VP8X" && chunk.len() > 8 {
                features = Some(out.len() + 8);
            }
            out.extend_from_slice(chunk);
        } else if name == b"EXIF"
            && !oriented
            && let Some(turn) = orientation(&chunk[8..])
        {
            let exif = orientation_only(turn);
            out.extend_from_slice(b"EXIF");
            out.extend_from_slice(&(exif.len() as u32).to_le_bytes());
            out.extend_from_slice(&exif);
            oriented = true;
        }
    }
    if let Some(features) = features {
        // The header says whether Exif (8) and XMP (4) follow.
        out[features] = out[features] & !0x0C | if oriented { 0x08 } else { 0 };
    }
    let size = (out.len() - 8) as u32;
    out[4..8].copy_from_slice(&size.to_le_bytes());
    out
}

/// How the photo is turned (2 to 8), when it isn't upright already.
fn orientation(exif: &[u8]) -> Option<u8> {
    let exif = exif.strip_prefix(EXIF_START).unwrap_or(exif);
    let big_endian = match exif.get(..4)? {
        b"MM\0*" => true,
        b"II*\0" => false,
        _ => return None,
    };
    let short = |bytes: &[u8]| {
        bytes.first_chunk().map(|bytes| match big_endian {
            true => u16::from_be_bytes(*bytes),
            false => u16::from_le_bytes(*bytes),
        })
    };
    let directory = exif.get(4..)?.first_chunk().map(|bytes| match big_endian {
        true => u32::from_be_bytes(*bytes),
        false => u32::from_le_bytes(*bytes),
    })?;
    let directory = exif.get(directory as usize..)?;
    directory
        .get(2..)?
        .chunks_exact(12)
        .take(usize::from(short(directory)?))
        .find(|entry| short(entry) == Some(0x0112))
        .and_then(|entry| short(&entry[8..]))
        .and_then(|turn| u8::try_from(turn).ok())
        .filter(|turn| (2..=8).contains(turn))
}

/// Exif data that says how the photo is turned and nothing else.
fn orientation_only(turn: u8) -> [u8; 26] {
    let mut exif = *b"MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\0\0\0\0\0\0\0";
    exif[19] = turn;
    exif
}

fn crc32(bytes: &[u8]) -> u32 {
    !bytes.iter().fold(u32::MAX, |crc, byte| {
        (0..8).fold(crc ^ u32::from(*byte), |crc, _| {
            (crc >> 1) ^ (0xEDB8_8320 & (crc & 1).wrapping_neg())
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageDecoder as _;
    use image::metadata::Orientation;

    const SECRET: &[u8] = b"GPS 52.37 Phone 17";

    fn picture() -> image::DynamicImage {
        image::DynamicImage::ImageRgb8(image::RgbImage::from_fn(40, 24, |x, y| {
            image::Rgb([(x * 6) as u8, (y * 10) as u8, 90])
        }))
    }

    fn encoded(format: image::ImageFormat) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        picture().write_to(&mut out, format).unwrap();
        out.into_inner()
    }

    /// Exif as a camera writes it: the turn among other entries, then the rest.
    fn camera_exif(turn: u8, big_endian: bool) -> Vec<u8> {
        let short = |value: u16| match big_endian {
            true => value.to_be_bytes(),
            false => value.to_le_bytes(),
        };
        let long = |value: u32| match big_endian {
            true => value.to_be_bytes(),
            false => value.to_le_bytes(),
        };
        let mut exif = if big_endian { *b"MM\0*" } else { *b"II*\0" }.to_vec();
        exif.extend(long(8));
        exif.extend(short(2));
        for (tag, kind, count, value) in [
            (0x010F, 2, SECRET.len() as u32, long(38)),
            (0x0112, 3, 1, {
                let mut value = [0; 4];
                value[..2].copy_from_slice(&short(u16::from(turn)));
                value
            }),
        ] {
            exif.extend(short(tag));
            exif.extend(short(kind));
            exif.extend(long(count));
            exif.extend(value);
        }
        exif.extend(long(0));
        exif.extend(SECRET);
        exif
    }

    fn segment(marker: u8, body: &[u8]) -> Vec<u8> {
        let mut segment = vec![0xFF, marker];
        segment.extend((body.len() as u16 + 2).to_be_bytes());
        segment.extend(body);
        segment
    }

    fn chunk(name: &[u8], body: &[u8]) -> Vec<u8> {
        let mut chunk = (body.len() as u32).to_be_bytes().to_vec();
        chunk.extend(name);
        chunk.extend(body);
        let checksum = crc32(&chunk[4..]);
        chunk.extend(checksum.to_be_bytes());
        chunk
    }

    /// `parts` put right after the first `at` bytes.
    fn with(bytes: &[u8], at: usize, parts: &[Vec<u8>]) -> Vec<u8> {
        [&bytes[..at], &parts.concat(), &bytes[at..]].concat()
    }

    fn holds(bytes: &[u8], part: &[u8]) -> bool {
        bytes.windows(part.len()).any(|window| window == part)
    }

    fn read(bytes: &[u8]) -> (Orientation, image::DynamicImage) {
        let mut decoder = image::ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .unwrap()
            .into_decoder()
            .unwrap();
        let turn = decoder.orientation().unwrap();
        (turn, image::DynamicImage::from_decoder(decoder).unwrap())
    }

    #[test]
    fn a_jpeg_keeps_its_picture_profile_and_turn_and_nothing_else() {
        let plain = encoded(image::ImageFormat::Jpeg);
        for big_endian in [true, false] {
            let profile = segment(0xE2, b"ICC_PROFILE\0\x01\x01colors");
            let mut photo = with(
                &plain,
                2,
                &[
                    segment(
                        0xE1,
                        &[b"Exif\0\0", &camera_exif(6, big_endian)[..]].concat(),
                    ),
                    segment(0xE1, &[b"http://ns.adobe.com/xap/1.0/\0", SECRET].concat()),
                    profile.clone(),
                    segment(0xE2, &[b"MPF\0", SECRET].concat()),
                    segment(0xED, &[b"Photoshop 3.0\0", SECRET].concat()),
                    segment(0xFE, SECRET),
                ],
            );
            photo.extend(SECRET);

            let sent = without_metadata(photo.clone()).unwrap();

            assert!(holds(&photo, SECRET) && !holds(&sent, SECRET));
            assert!(holds(&sent, &profile));
            let (turn, pixels) = read(&sent);
            assert_eq!(turn, Orientation::Rotate90);
            assert_eq!(pixels, read(&plain).1);
            assert_eq!(without_metadata(sent.clone()).unwrap(), sent);
        }
    }

    #[test]
    fn a_png_keeps_its_picture_and_turn_and_nothing_else() {
        let plain = encoded(image::ImageFormat::Png);
        let header_end = 8 + 25;
        let kept = chunk(b"gAMA", &45_455_u32.to_be_bytes());
        let mut photo = with(
            &plain,
            header_end,
            &[
                kept.clone(),
                chunk(b"eXIf", &camera_exif(8, true)),
                chunk(b"iTXt", SECRET),
                chunk(b"tEXt", SECRET),
                chunk(b"zTXt", SECRET),
                chunk(b"tIME", SECRET),
                chunk(b"caBX", SECRET),
            ],
        );
        photo.extend(SECRET);

        let sent = without_metadata(photo.clone()).unwrap();

        assert!(holds(&photo, SECRET) && !holds(&sent, SECRET));
        assert!(holds(&sent, &kept));
        assert!(holds(&sent, &chunk(b"eXIf", &orientation_only(8))));
        assert_eq!(read(&sent).1, read(&plain).1);
        assert_eq!(without_metadata(sent.clone()).unwrap(), sent);
    }

    /// The RIFF file these WebP chunks make up.
    fn riff(chunks: &[Vec<u8>]) -> Vec<u8> {
        let body = [&b"WEBP"[..], &chunks.concat()].concat();
        [&b"RIFF"[..], &(body.len() as u32).to_le_bytes(), &body].concat()
    }

    fn webp_chunk(name: &[u8], body: &[u8]) -> Vec<u8> {
        let mut chunk = [name, &(body.len() as u32).to_le_bytes(), body].concat();
        chunk.resize(chunk.len().next_multiple_of(2), 0);
        chunk
    }

    #[test]
    fn a_webp_named_as_a_jpeg_keeps_its_picture_and_turn_and_nothing_else() {
        let picture = webp_chunk(b"VP8 ", b"odd");
        let profile = webp_chunk(b"ICCP", b"colors");
        let features = |flags: u8| webp_chunk(b"VP8X", &[flags, 0, 0, 0, 9, 0, 0, 9, 0, 0]);
        let exif = [EXIF_START, &camera_exif(6, false)[..]].concat();
        let secrets = [webp_chunk(b"XMP ", SECRET), webp_chunk(b"note", SECRET)].concat();
        for (exif, flags, kept) in [
            (exif, 0x28, webp_chunk(b"EXIF", &orientation_only(6))),
            (camera_exif(1, true), 0x20, vec![]),
        ] {
            let photo = riff(&[
                features(0x2C),
                profile.clone(),
                picture.clone(),
                webp_chunk(b"EXIF", &exif),
                secrets.clone(),
            ]);

            let sent = without_metadata(photo).unwrap();

            assert_eq!(
                sent,
                riff(&[features(flags), profile.clone(), picture.clone(), kept])
            );
            assert_eq!(without_metadata(sent.clone()).unwrap(), sent);
        }
        let plain = riff(std::slice::from_ref(&picture));
        assert_eq!(without_metadata(plain.clone()).unwrap(), plain);
    }

    #[test]
    fn a_photo_without_metadata_is_sent_as_it_is() {
        for format in [image::ImageFormat::Jpeg, image::ImageFormat::Png] {
            let plain = encoded(format);
            assert_eq!(without_metadata(plain.clone()).unwrap(), plain);
        }
        // An upright photo needs no note saying so.
        let plain = encoded(image::ImageFormat::Jpeg);
        let upright = [b"Exif\0\0", &camera_exif(1, true)[..]].concat();
        let photo = with(&plain, 2, &[segment(0xE1, &upright)]);
        assert_eq!(without_metadata(photo).unwrap(), plain);
    }

    #[test]
    fn a_photo_cut_short_keeps_what_there_is_of_the_picture() {
        let jpeg = encoded(image::ImageFormat::Jpeg);
        let secret = segment(0xFE, SECRET);
        let cut = with(&jpeg[..jpeg.len() - 40], 2, &[secret]);
        assert_eq!(without_metadata(cut).unwrap(), jpeg[..jpeg.len() - 40]);

        let png = encoded(image::ImageFormat::Png);
        let cut = with(&png[..png.len() - 40], 33, &[chunk(b"tEXt", SECRET)]);
        assert_eq!(without_metadata(cut).unwrap(), png[..png.len() - 40]);
    }

    #[test]
    fn damage_in_the_picture_costs_only_the_damaged_part() {
        let start = [JPEG_START, &segment(0xDA, b"scan"), &[1, 0xFF, 0, 2]].concat();
        // No marker has this code, though the bytes after it look like a length.
        let damaged = [
            &start[..],
            &[0xFF, 0x10, 0, 0, 3, 0xFF, 0xD1, 4, 0xFF, 0xD9],
        ]
        .concat();
        assert_eq!(without_metadata(damaged.clone()).unwrap(), damaged);
        // A block too short to hold its own length, after the picture.
        let tail = [&start[..], &[0xFF, 0xFE, 0, 0, 0xFF, 0xD9]].concat();
        assert_eq!(without_metadata(tail).unwrap(), start);
    }

    #[test]
    fn a_photo_with_no_picture_in_it_is_refused() {
        for (format, header) in [
            (image::ImageFormat::Jpeg, 20),
            (image::ImageFormat::Png, 33),
        ] {
            let bytes = encoded(format);
            assert_eq!(without_metadata(bytes[..header].to_vec()), None);
        }
        assert_eq!(without_metadata(b"GIF89a".to_vec()).unwrap(), b"GIF89a");
    }

    #[test]
    fn no_damage_makes_it_panic_or_grow() {
        let exif = camera_exif(6, true);
        let app1 = segment(0xE1, &[EXIF_START, &exif[..]].concat());
        for photo in [
            with(&encoded(image::ImageFormat::Jpeg), 2, &[app1]),
            with(
                &encoded(image::ImageFormat::Png),
                33,
                &[chunk(b"eXIf", &exif)],
            ),
            riff(&[
                webp_chunk(b"VP8X", &[0x08; 10]),
                webp_chunk(b"EXIF", &exif),
                webp_chunk(b"VP8 ", SECRET),
            ]),
        ] {
            for at in 0..photo.len() {
                without_metadata(photo[..at].to_vec());
                for value in [0x00, 0x7F, 0xFF] {
                    let mut damaged = photo.clone();
                    damaged[at] = value;
                    if let Some(sent) = without_metadata(damaged) {
                        assert!(sent.len() <= photo.len());
                    }
                }
            }
        }
    }
}

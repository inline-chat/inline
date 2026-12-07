//! Scan to sign in: the browser sign-in link as a QR code that Inline on a
//! phone scans from Settings › Devices › Link a Device.

use qrcode::{Color, EcLevel, QrCode};

/// Modules of light margin around the code.
const QUIET_ZONE: usize = 2;

const FG_DARK: &str = "30";
const FG_LIGHT: &str = "97";
const BG_DARK: &str = "40";
const BG_LIGHT: &str = "107";

/// Renders `text` with upper half blocks, two modules per character row,
/// painted black on white so it scans in light and dark terminal themes.
pub(crate) fn render(text: &str) -> Option<String> {
    let code = QrCode::with_error_correction_level(text.as_bytes(), EcLevel::L).ok()?;
    let width = code.width();
    let colors = code.to_colors();
    let size = width + QUIET_ZONE * 2;
    let dark = |x: usize, y: usize| {
        (QUIET_ZONE..width + QUIET_ZONE).contains(&x)
            && (QUIET_ZONE..width + QUIET_ZONE).contains(&y)
            && colors[(y - QUIET_ZONE) * width + (x - QUIET_ZONE)] == Color::Dark
    };

    let mut out = String::with_capacity(size * size * 6);
    for top in (0..size).step_by(2) {
        for x in 0..size {
            let fg = if dark(x, top) { FG_DARK } else { FG_LIGHT };
            let bg = if top + 1 < size && dark(x, top + 1) {
                BG_DARK
            } else {
                BG_LIGHT
            };
            out.push_str("\x1b[");
            out.push_str(fg);
            out.push(';');
            out.push_str(bg);
            out.push_str("m\u{2580}");
        }
        out.push_str("\x1b[0m\n");
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_a_login_link_in_half_rows() {
        let link = format!(
            "https://api.inline.chat/v1/auth/login?capability={}",
            "A".repeat(43)
        );
        let rendered = render(&link).expect("link fits in a QR code");
        let code = QrCode::with_error_correction_level(link.as_bytes(), EcLevel::L).unwrap();
        let size = code.width() + QUIET_ZONE * 2;
        let lines: Vec<&str> = rendered.lines().collect();
        assert_eq!(lines.len(), size.div_ceil(2));
        for line in &lines {
            assert_eq!(line.matches('\u{2580}').count(), size);
            assert!(line.ends_with("\x1b[0m"));
        }
        // Small enough for an 80-column terminal.
        assert!(size <= 80);
        // The quiet zone is light: the first row is light over light.
        assert!(lines[0].starts_with("\x1b[97;107m"));
    }
}

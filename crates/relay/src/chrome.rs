//! Finding a Chrome a bridge can sign in with, and how to start it here.
//! Shared by the bridges that keep a browser profile of their own.

use std::path::{Path, PathBuf};

/// Every installed Chromium-family browser, Google Chrome and Chromium
/// first. A bridge runs it on its own profile, so the person's everyday
/// profile is never touched.
pub fn installed() -> Vec<PathBuf> {
    let mut found: Vec<PathBuf> = Vec::new();
    let mut add = |path: PathBuf| {
        if path.is_file() && !found.contains(&path) {
            found.push(path);
        }
    };
    if cfg!(target_os = "macos") {
        let mut roots = vec![PathBuf::from("/Applications")];
        if let Some(home) = std::env::var_os("HOME") {
            roots.push(PathBuf::from(home).join("Applications"));
        }
        for app in [
            "Google Chrome",
            "Chromium",
            "Google Chrome Beta",
            "Google Chrome Dev",
            "Google Chrome Canary",
            "Brave Browser",
            "Microsoft Edge",
        ] {
            for root in &roots {
                add(root.join(format!("{app}.app/Contents/MacOS/{app}")));
            }
        }
    } else {
        for path in [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/opt/google/chrome/chrome",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
        ] {
            add(PathBuf::from(path));
        }
        // Anything else on PATH (NixOS, /usr/local, Brave, Edge).
        let names = [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "brave-browser",
            "microsoft-edge",
            "microsoft-edge-stable",
        ];
        if let Some(path) = std::env::var_os("PATH") {
            for name in names {
                for dir in std::env::split_paths(&path) {
                    add(dir.join(name));
                }
            }
        }
    }
    found
}

/// Whether this is Chromium from snap, which can't use a bridge's profile
/// folder: snaps may not write hidden folders in the home directory
/// (~/.local/share/inline).
pub fn is_snap(chrome: &Path) -> bool {
    let resolved = std::fs::canonicalize(chrome).unwrap_or_else(|_| chrome.to_path_buf());
    // /snap/bin/chromium is a link to /usr/bin/snap, so check the path as given too.
    chrome.starts_with("/snap") || resolved.starts_with("/snap") || is_snap_wrapper(&resolved)
}

/// Ubuntu's /usr/bin/chromium-browser is a small script that runs the snap.
fn is_snap_wrapper(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.len() < 16 * 1024)
        && std::fs::read_to_string(path).is_ok_and(|text| text.contains("/snap/bin/chromium"))
}

/// What Chrome needs to start on this machine at all.
pub fn machine_flags() -> &'static [&'static str] {
    if !cfg!(target_os = "linux") {
        &[]
    } else if running_as_root() || in_container() {
        // Chrome refuses to start as root with its sandbox on (root is how
        // many servers run), and a container's default seccomp profile keeps
        // the sandbox from starting for anyone.
        &["--disable-dev-shm-usage", "--no-sandbox"]
    } else {
        // Containers give Chrome a 64 MB /dev/shm, too small for a page.
        &["--disable-dev-shm-usage"]
    }
}

/// Whether this process runs as root (Linux: /proc/self belongs to the
/// effective user).
pub fn running_as_root() -> bool {
    std::fs::metadata("/proc/self").is_ok_and(|m| {
        use std::os::unix::fs::MetadataExt;
        m.uid() == 0
    })
}

/// Whether this runs in a Docker or Podman container.
fn in_container() -> bool {
    Path::new("/.dockerenv").exists() || Path::new("/run/.containerenv").exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_a_snap_by_its_path_and_its_wrapper() {
        assert!(is_snap(Path::new("/snap/bin/chromium")));
        let dir = tempfile::tempdir().unwrap();
        let wrapper = dir.path().join("chromium-browser");
        std::fs::write(&wrapper, "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n").unwrap();
        assert!(is_snap(&wrapper));
        std::fs::write(&wrapper, "#!/bin/sh\nexec /opt/chromium \"$@\"\n").unwrap();
        assert!(!is_snap(&wrapper));
    }
}

//! Reading origin folders from disk: the I/O half of building a tree. Parallel per
//! origin and cacheable by [`ScanResult::fingerprint`].

use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use striptease_core::mod_folder::hidden::visible_name;

/// Result of scanning one origin folder.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScanResult {
    /// Relative file paths (`/`-separated, original casing).
    pub files: Vec<Box<str>>,
    /// Every directory (relative path, `""` = the origin root) with its modification time
    /// in nanoseconds since the Unix epoch. Adding, removing or renaming a file changes
    /// the mtime of its directory, so this is a cheap fingerprint of the file list.
    pub dirs: Vec<(Box<str>, i64)>,
    /// Something in the folder is hidden by MO2 (`*.mohidden`), so it is not in `files`.
    pub has_hidden: bool,
}

fn mtime_ns(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as i64)
}

/// Modification time of a directory in nanoseconds, or `None` if it does not exist.
pub fn dir_mtime(path: &Path) -> Option<i64> {
    fs::metadata(path).ok().map(|m| mtime_ns(&m))
}

impl ScanResult {
    /// Stable fingerprint of the folder state (all directory paths and mtimes). Changes
    /// whenever a file is added, removed, renamed or replaced via rename.
    pub fn fingerprint(&self) -> u64 {
        // FNV-1a over the directory list: deterministic across runs and platforms.
        let mut h = 0xcbf2_9ce4_8422_2325u64;
        let mut feed = |bytes: &[u8]| {
            for &b in bytes {
                h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
            }
        };
        for (dir, mtime) in &self.dirs {
            feed(dir.as_bytes());
            feed(&[0]);
            feed(&mtime.to_le_bytes());
        }
        h
    }
}

/// Recursively lists an origin folder. `meta.ini` at the root of a mod is MO2 metadata
/// and not part of `Data/`; `*.mohidden` files and folders are hidden by MO2.
/// Special files are skipped: overlayfs deletion markers (character devices in the
/// overwrite folder), sockets, FIFOs. A missing folder yields an empty result.
pub fn scan_dir(root: &Path) -> ScanResult {
    let mut out = ScanResult::default();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = stack.pop() {
        let Ok(meta) = fs::metadata(&dir) else {
            continue;
        };
        out.dirs.push((prefix.as_str().into(), mtime_ns(&meta)));
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if visible_name(&name).is_some() {
                out.has_hidden = true;
                continue;
            }
            let rel = if prefix.is_empty() {
                name.to_string()
            } else {
                format!("{prefix}/{name}")
            };
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                stack.push((entry.path(), rel));
            } else if (ft.is_file() || ft.is_symlink())
                && !(prefix.is_empty() && name.eq_ignore_ascii_case("meta.ini"))
            {
                out.files.push(rel.into_boxed_str());
            }
        }
    }
    out
}

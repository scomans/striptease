//! Overlayfs deletion markers in the overwrite folder.
//!
//! When a program inside the overlay deletes a file that comes from a lower layer (a
//! mod or the game's `Data`), overlayfs records the deletion in the upper folder, which
//! is MO2's overwrite folder:
//! - a **whiteout**: a character device with device number 0/0 (or, with `userxattr`
//!   on newer kernels, an empty file with the `user.overlay.whiteout` attribute),
//! - an **opaque directory**: a directory with the `overlay.opaque` attribute, which
//!   hides everything below it in the lower layers.
//!
//! MO2 does not know these markers. They are listed here so the app can show them and,
//! on request, remove them (the deleted file reappears from its mod).

use std::io;
use std::path::{Component, Path};

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum WhiteoutKind {
    /// A deleted file or folder.
    Deleted,
    /// A folder whose lower-layer contents are hidden.
    Opaque,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Whiteout {
    /// Relative path inside the upper folder, `/`-separated.
    pub path: String,
    pub kind: WhiteoutKind,
}

#[cfg(unix)]
mod imp {
    use std::fs;
    use std::os::unix::fs::{FileTypeExt as _, MetadataExt as _};
    use std::path::Path;

    use super::WhiteoutKind;

    #[cfg(target_os = "linux")]
    fn has_xattr(path: &Path, names: &[&str]) -> bool {
        use std::ffi::CString;
        let Ok(p) = CString::new(path.as_os_str().as_encoded_bytes()) else {
            return false;
        };
        names.iter().any(|name| {
            let n = CString::new(*name).unwrap();
            let mut buf = [0u8; 4];
            // SAFETY: valid C strings and a buffer of the given length.
            let len = unsafe {
                libc::lgetxattr(p.as_ptr(), n.as_ptr(), buf.as_mut_ptr().cast(), buf.len())
            };
            len > 0
        })
    }

    #[cfg(not(target_os = "linux"))]
    fn has_xattr(_path: &Path, _names: &[&str]) -> bool {
        false
    }

    #[cfg(target_os = "linux")]
    pub fn remove_opaque(path: &Path) -> std::io::Result<()> {
        use std::ffi::CString;
        let p = CString::new(path.as_os_str().as_encoded_bytes())?;
        let mut removed = false;
        for name in OPAQUE {
            let n = CString::new(*name).unwrap();
            // SAFETY: valid C strings.
            if unsafe { libc::lremovexattr(p.as_ptr(), n.as_ptr()) } == 0 {
                removed = true;
            }
        }
        if removed {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        }
    }

    #[cfg(not(target_os = "linux"))]
    pub fn remove_opaque(_path: &Path) -> std::io::Result<()> {
        Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
    }

    const OPAQUE: &[&str] = &["user.overlay.opaque", "trusted.overlay.opaque"];
    const WHITEOUT: &[&str] = &["user.overlay.whiteout", "trusted.overlay.whiteout"];

    /// Classifies one directory entry.
    pub fn classify(path: &Path, meta: &fs::Metadata) -> Option<WhiteoutKind> {
        let ft = meta.file_type();
        if ft.is_char_device() && meta.rdev() == 0 {
            return Some(WhiteoutKind::Deleted);
        }
        if ft.is_file() && meta.len() == 0 && has_xattr(path, WHITEOUT) {
            return Some(WhiteoutKind::Deleted);
        }
        if ft.is_dir() && has_xattr(path, OPAQUE) {
            return Some(WhiteoutKind::Opaque);
        }
        None
    }
}

/// Whether `path` itself is the marker of a deleted file or folder.
pub fn is_deleted(path: &Path) -> bool {
    #[cfg(unix)]
    {
        std::fs::symlink_metadata(path)
            .is_ok_and(|meta| imp::classify(path, &meta) == Some(WhiteoutKind::Deleted))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        false
    }
}

/// Lists every deletion marker below `upper`. A missing folder yields an empty list.
pub fn find_whiteouts(upper: &Path) -> Vec<Whiteout> {
    #[cfg(not(unix))]
    {
        let _ = upper;
        Vec::new()
    }
    #[cfg(unix)]
    {
        let mut out = Vec::new();
        let mut stack = vec![(upper.to_path_buf(), String::new())];
        while let Some((dir, prefix)) = stack.pop() {
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let rel = if prefix.is_empty() {
                    name
                } else {
                    format!("{prefix}/{name}")
                };
                let path = entry.path();
                let Ok(meta) = std::fs::symlink_metadata(&path) else {
                    continue;
                };
                if let Some(kind) = imp::classify(&path, &meta) {
                    out.push(Whiteout {
                        path: rel.clone(),
                        kind,
                    });
                }
                if meta.is_dir() {
                    stack.push((path, rel));
                }
            }
        }
        out.sort_by(|a, b| a.path.cmp(&b.path));
        out
    }
}

/// Removes the given markers (paths as returned by [`find_whiteouts`]). Each path is
/// checked again first; regular files and folders are never deleted. Returns the
/// number of removed markers.
pub fn remove_whiteouts(upper: &Path, paths: &[String]) -> io::Result<usize> {
    #[cfg_attr(not(unix), allow(unused_mut))]
    let mut removed = 0;
    for rel in paths {
        let rel_path = Path::new(rel);
        if rel_path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("invalid marker path: {rel}"),
            ));
        }
        #[cfg(unix)]
        {
            let path = upper.join(rel_path);
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            match imp::classify(&path, &meta) {
                Some(WhiteoutKind::Deleted) => {
                    std::fs::remove_file(&path)?;
                    removed += 1;
                }
                Some(WhiteoutKind::Opaque) => {
                    imp::remove_opaque(&path)?;
                    removed += 1;
                }
                None => {}
            }
        }
    }
    #[cfg(not(unix))]
    let _ = upper;
    Ok(removed)
}

/// Removes empty folders below `upper` (not `upper` itself), deepest first. An empty
/// opaque folder stays: it is a marker, and without it the hidden files would reappear.
pub fn prune_empty_dirs(upper: &Path) {
    let Ok(entries) = std::fs::read_dir(upper) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        prune_empty_dirs(&path);
        #[cfg(unix)]
        if imp::classify(&path, &meta).is_some() {
            continue;
        }
        let _ = std::fs::remove_dir(&path); // fails while not empty
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ignores_regular_files_and_rejects_escapes() {
        let root = std::env::temp_dir().join(format!("striptease-wo-{}", std::process::id()));
        std::fs::create_dir_all(root.join("SKSE")).unwrap();
        std::fs::write(root.join("SKSE/log.txt"), "x").unwrap();
        std::fs::write(root.join("empty.txt"), "").unwrap();
        assert!(find_whiteouts(&root).is_empty());
        assert_eq!(
            remove_whiteouts(&root, &["SKSE/log.txt".into(), "empty.txt".into()]).unwrap(),
            0
        );
        assert!(root.join("SKSE/log.txt").exists());
        assert!(remove_whiteouts(&root, &["../x".into()]).is_err());
        assert!(find_whiteouts(&root.join("missing")).is_empty());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn prunes_only_empty_folders() {
        let root = std::env::temp_dir().join(format!("striptease-prune-{}", std::process::id()));
        std::fs::create_dir_all(root.join("meshes/actors/character")).unwrap();
        std::fs::create_dir_all(root.join("SKSE/Plugins/empty")).unwrap();
        std::fs::write(root.join("SKSE/Plugins/a.ini"), "x").unwrap();
        prune_empty_dirs(&root);
        assert!(!root.join("meshes").exists());
        assert!(!root.join("SKSE/Plugins/empty").exists());
        assert!(root.join("SKSE/Plugins/a.ini").is_file());
        std::fs::remove_file(root.join("SKSE/Plugins/a.ini")).unwrap();
        prune_empty_dirs(&root);
        assert!(root.is_dir() && !root.join("SKSE").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn pruning_keeps_empty_opaque_folders() {
        use std::ffi::CString;
        let root = std::env::temp_dir().join(format!("striptease-opaque-{}", std::process::id()));
        let opaque = root.join("textures/hidden");
        std::fs::create_dir_all(&opaque).unwrap();
        let path = CString::new(opaque.as_os_str().as_encoded_bytes()).unwrap();
        // SAFETY: valid C strings and a one byte value.
        let set = unsafe {
            libc::lsetxattr(
                path.as_ptr(),
                c"user.overlay.opaque".as_ptr(),
                c"y".as_ptr().cast(),
                1,
                0,
            )
        };
        if set == 0 {
            prune_empty_dirs(&root);
            assert_eq!(find_whiteouts(&root).len(), 1);
        } else {
            eprintln!("skipped: no user attributes in the temporary folder");
        }
        std::fs::remove_dir_all(root).unwrap();
    }
}

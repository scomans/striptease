//! File system helpers.

use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

/// Writes `contents` atomically: temporary file in the same folder, fsync, rename.
/// Readers (including MO2) never see a half-written file.
pub fn write_atomic(path: &Path, contents: &[u8]) -> io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no file name"))?;
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        name.to_string_lossy(),
        std::process::id()
    ));
    let result = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(contents)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Joins `rel` (`/`-separated) to `root`. If that path does not exist, each component
/// is looked up case-insensitively, because Skyrim treats paths case-insensitively and
/// mods spell folders differently (`SKSE/Plugins` vs `skse/plugins`). Returns the
/// direct join if nothing matches.
pub fn join_case_insensitive(root: &Path, rel: &str) -> PathBuf {
    let direct = root.join(rel);
    if direct.exists() {
        return direct;
    }
    let mut cur = root.to_path_buf();
    for part in rel.split('/').filter(|p| !p.is_empty()) {
        let next = cur.join(part);
        if next.exists() {
            cur = next;
            continue;
        }
        let lower = part.to_lowercase();
        let found = fs::read_dir(&cur).ok().and_then(|it| {
            it.flatten().find(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.to_lowercase() == lower)
            })
        });
        match found {
            Some(e) => cur = e.path(),
            None => return direct,
        }
    }
    cur
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_existing_file() {
        let dir = std::env::temp_dir().join(format!("striptease-atomic-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("modlist.txt");
        fs::write(&p, "old").unwrap();
        write_atomic(&p, b"new").unwrap();
        assert_eq!(fs::read_to_string(&p).unwrap(), "new");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn joins_case_insensitively() {
        let dir = std::env::temp_dir().join(format!("striptease-case-{}", std::process::id()));
        fs::create_dir_all(dir.join("skse/plugins")).unwrap();
        fs::write(dir.join("skse/plugins/A.dll"), "").unwrap();
        let joined = join_case_insensitive(&dir, "SKSE/Plugins/a.dll");
        assert!(joined.exists());
        // A case-insensitive file system (NTFS) resolves the direct join, so only a
        // case-sensitive one has to recover the on-disk spelling.
        if !dir.join("SKSE").exists() {
            assert_eq!(joined, dir.join("skse/plugins/A.dll"));
        }
        assert_eq!(join_case_insensitive(&dir, "x/y"), dir.join("x/y"));
        fs::remove_dir_all(dir).unwrap();
    }
}

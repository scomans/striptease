//! `.striptease/index.db`: cached scan results per origin folder.
//!
//! One row per folder (keyed by its absolute path) with two blobs, the file list and the
//! directory fingerprint (every directory with its mtime), and whether it has hidden files. A row is valid as long as all
//! recorded directories still have the same mtime. Thousands of small rows with packed
//! blobs load much faster than one row per file.
//!
//! The cache is disposable: on schema mismatch or corruption it is rebuilt.

use std::collections::HashMap;
use std::path::Path;

use rusqlite::{Connection, params};
use striptease_tree::ScanResult;

/// Bump when the encoding or the scan rules change; old caches are discarded.
/// 2: special files (overlay whiteouts) are skipped; 3: `has_hidden`.
const SCHEMA_VERSION: i64 = 3;

pub struct IndexCache {
    conn: Connection,
}

impl IndexCache {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let conn = match Self::open_conn(path) {
            Ok(c) => c,
            Err(_) => {
                // Corrupt file: it is only a cache, start over.
                for suffix in ["", "-wal", "-shm"] {
                    let mut p = path.as_os_str().to_owned();
                    p.push(suffix);
                    let _ = std::fs::remove_file(p);
                }
                Self::open_conn(path)?
            }
        };
        Ok(Self { conn })
    }

    fn open_conn(path: &Path) -> rusqlite::Result<Connection> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version != SCHEMA_VERSION {
            conn.execute_batch(
                "DROP TABLE IF EXISTS origins;
                 CREATE TABLE origins (
                     dir   TEXT PRIMARY KEY,
                     dirs  BLOB NOT NULL,
                     files BLOB NOT NULL,
                     has_hidden INTEGER NOT NULL
                 ) WITHOUT ROWID;",
            )?;
            conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        }
        Ok(conn)
    }

    /// Loads every cached folder.
    pub fn load_all(&self) -> rusqlite::Result<HashMap<String, ScanResult>> {
        let mut stmt = self
            .conn
            .prepare("SELECT dir, dirs, files, has_hidden FROM origins")?;
        let rows = stmt.query_map([], |r| {
            let dir: String = r.get(0)?;
            let dirs: Vec<u8> = r.get(1)?;
            let files: Vec<u8> = r.get(2)?;
            let has_hidden: bool = r.get(3)?;
            Ok((dir, dirs, files, has_hidden))
        })?;
        let mut out = HashMap::new();
        for row in rows {
            let (dir, dirs, files, has_hidden) = row?;
            if let (Some(dirs), Some(files)) = (decode_dirs(&dirs), decode_files(&files)) {
                let scan = ScanResult {
                    files,
                    dirs,
                    has_hidden,
                };
                out.insert(dir, scan);
            }
        }
        Ok(out)
    }

    /// Stores (or replaces) scan results and removes folders listed in `remove`,
    /// all in one transaction.
    pub fn update(
        &mut self,
        store: &[(&str, &ScanResult)],
        remove: &[&str],
    ) -> rusqlite::Result<()> {
        let tx = self.conn.transaction()?;
        {
            let mut put = tx
                .prepare("INSERT OR REPLACE INTO origins (dir, dirs, files, has_hidden) VALUES (?1, ?2, ?3, ?4)")?;
            for (dir, scan) in store {
                put.execute(params![
                    dir,
                    encode_dirs(&scan.dirs),
                    encode_files(&scan.files),
                    scan.has_hidden
                ])?;
            }
            let mut del = tx.prepare("DELETE FROM origins WHERE dir = ?1")?;
            for dir in remove {
                del.execute(params![dir])?;
            }
        }
        tx.commit()
    }
}

// Files: paths separated by NUL (cannot occur in file names).
fn encode_files(files: &[Box<str>]) -> Vec<u8> {
    let mut out = Vec::with_capacity(files.iter().map(|f| f.len() + 1).sum());
    for f in files {
        out.extend_from_slice(f.as_bytes());
        out.push(0);
    }
    out
}

fn decode_files(blob: &[u8]) -> Option<Vec<Box<str>>> {
    let text = std::str::from_utf8(blob).ok()?;
    Some(text.split_terminator('\0').map(Box::<str>::from).collect())
}

// Dirs: per entry an i64 LE mtime followed by the NUL-terminated relative path.
fn encode_dirs(dirs: &[(Box<str>, i64)]) -> Vec<u8> {
    let mut out = Vec::with_capacity(dirs.iter().map(|(d, _)| d.len() + 9).sum());
    for (d, mtime) in dirs {
        out.extend_from_slice(&mtime.to_le_bytes());
        out.extend_from_slice(d.as_bytes());
        out.push(0);
    }
    out
}

fn decode_dirs(mut blob: &[u8]) -> Option<Vec<(Box<str>, i64)>> {
    let mut out = Vec::new();
    while !blob.is_empty() {
        let mtime = i64::from_le_bytes(blob.get(..8)?.try_into().ok()?);
        let rest = &blob[8..];
        let end = rest.iter().position(|&b| b == 0)?;
        out.push((std::str::from_utf8(&rest[..end]).ok()?.into(), mtime));
        blob = &rest[end + 1..];
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_survives_corruption() {
        let dir = std::env::temp_dir().join(format!("striptease-cache-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("index.db");
        let scan = ScanResult {
            files: vec!["a.esp".into(), "textures/ä.dds".into()],
            dirs: vec![("".into(), 1), ("textures".into(), -5)],
            has_hidden: true,
        };
        let empty = ScanResult::default();
        {
            let mut c = IndexCache::open(&path).unwrap();
            c.update(&[("/m/a", &scan), ("/m/b", &empty)], &[]).unwrap();
            c.update(&[], &["/m/b"]).unwrap();
            let all = c.load_all().unwrap();
            assert_eq!(all.len(), 1);
            assert_eq!(all["/m/a"], scan);
        }
        // Garbage in place of the database: reopening starts with an empty cache.
        for f in std::fs::read_dir(&dir).unwrap() {
            std::fs::write(f.unwrap().path(), b"not a database").unwrap();
        }
        let c = IndexCache::open(&path).unwrap();
        assert!(c.load_all().unwrap().is_empty());
        drop(c); // Windows cannot delete files that are still open.
        std::fs::remove_dir_all(dir).unwrap();
    }
}

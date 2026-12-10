//! `.striptease/plugins.db`: skim results per plugin file, valid while size and mtime
//! match. Disposable like the index cache.

use std::path::Path;

use rusqlite::{Connection, OptionalExtension, params};

use crate::cells::{self, CellScan};
use crate::record::PluginScan;

const SCHEMA_VERSION: i64 = 1;
/// Layout of the `cells` rows; bump it when [`cells::encode`] changes.
const CELLS_VERSION: i64 = 1;

pub struct ScanCache {
    conn: Connection,
}

impl ScanCache {
    pub fn open(path: &Path) -> rusqlite::Result<Self> {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let conn = match Self::connect(path) {
            Ok(c) => c,
            Err(_) => {
                for suffix in ["", "-wal", "-shm"] {
                    let mut p = path.as_os_str().to_owned();
                    p.push(suffix);
                    let _ = std::fs::remove_file(p);
                }
                Self::connect(path)?
            }
        };
        Ok(Self { conn })
    }

    fn connect(path: &Path) -> rusqlite::Result<Connection> {
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        let v: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if v != SCHEMA_VERSION {
            conn.execute_batch(
                "DROP TABLE IF EXISTS plugins;
                 CREATE TABLE plugins (path TEXT PRIMARY KEY, size INTEGER NOT NULL,
                                       mtime INTEGER NOT NULL, data BLOB NOT NULL);",
            )?;
            conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        }
        // Independent of the skim's schema version: a layout change drops only its own rows.
        conn.execute_batch(&format!(
            "CREATE TABLE IF NOT EXISTS cells (path TEXT PRIMARY KEY, size INTEGER NOT NULL,
                                               mtime INTEGER NOT NULL, version INTEGER NOT NULL,
                                               data BLOB NOT NULL);
             DELETE FROM cells WHERE version != {CELLS_VERSION};"
        ))?;
        Ok(conn)
    }

    pub fn get(&self, path: &str, size: i64, mtime: i64) -> Option<PluginScan> {
        let blob: Vec<u8> = self
            .conn
            .query_row(
                "SELECT data FROM plugins WHERE path = ?1 AND size = ?2 AND mtime = ?3",
                params![path, size, mtime],
                |r| r.get(0),
            )
            .optional()
            .ok()??;
        decode(&blob)
    }

    pub fn put_all(&mut self, rows: &[(&str, i64, i64, &PluginScan)]) -> rusqlite::Result<()> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT OR REPLACE INTO plugins (path, size, mtime, data) VALUES (?1, ?2, ?3, ?4)",
            )?;
            for (path, size, mtime, scan) in rows {
                stmt.execute(params![path, size, mtime, encode(scan)])?;
            }
        }
        tx.commit()
    }
}

impl ScanCache {
    pub fn get_cells(&self, path: &str, size: i64, mtime: i64) -> Option<CellScan> {
        let blob: Vec<u8> = self
            .conn
            .query_row(
                "SELECT data FROM cells WHERE path = ?1 AND size = ?2 AND mtime = ?3",
                params![path, size, mtime],
                |r| r.get(0),
            )
            .optional()
            .ok()??;
        cells::decode(&blob)
    }

    pub fn put_all_cells(&mut self, rows: &[(&str, i64, i64, &CellScan)]) -> rusqlite::Result<()> {
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT OR REPLACE INTO cells (path, size, mtime, version, data)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            for (path, size, mtime, scan) in rows {
                stmt.execute(params![
                    path,
                    size,
                    mtime,
                    CELLS_VERSION,
                    cells::encode(scan)
                ])?;
            }
        }
        tx.commit()
    }
}

// Encoding: flags, header version bits, records, new_records, new_min, new_max (u32 LE),
// then author, description and masters as u32-length-prefixed UTF-8 (masters preceded by
// their count), then the overrides as u32 LE until the end.
fn encode(s: &PluginScan) -> Vec<u8> {
    let mut out = Vec::with_capacity(64 + s.overrides.len() * 4);
    for v in [
        s.flags,
        s.header_version.to_bits(),
        s.records,
        s.new_records,
        s.new_min,
        s.new_max,
    ] {
        out.extend_from_slice(&v.to_le_bytes());
    }
    let string = |out: &mut Vec<u8>, t: &str| {
        out.extend_from_slice(&(t.len() as u32).to_le_bytes());
        out.extend_from_slice(t.as_bytes());
    };
    string(&mut out, &s.author);
    string(&mut out, &s.description);
    out.extend_from_slice(&(s.masters.len() as u32).to_le_bytes());
    for m in &s.masters {
        string(&mut out, m);
    }
    for o in &s.overrides {
        out.extend_from_slice(&o.to_le_bytes());
    }
    out
}

fn decode(b: &[u8]) -> Option<PluginScan> {
    let mut pos = 0;
    let mut u32_ = || {
        let v = u32::from_le_bytes(b.get(pos..pos + 4)?.try_into().ok()?);
        pos += 4;
        Some(v)
    };
    let (flags, hv, records, new_records, new_min, new_max) =
        (u32_()?, u32_()?, u32_()?, u32_()?, u32_()?, u32_()?);
    let take_str = |pos: &mut usize| -> Option<String> {
        let len = u32::from_le_bytes(b.get(*pos..*pos + 4)?.try_into().ok()?) as usize;
        *pos += 4;
        let s = std::str::from_utf8(b.get(*pos..*pos + len)?)
            .ok()?
            .to_string();
        *pos += len;
        Some(s)
    };
    let author = take_str(&mut pos)?;
    let description = take_str(&mut pos)?;
    let n = u32::from_le_bytes(b.get(pos..pos + 4)?.try_into().ok()?) as usize;
    pos += 4;
    let masters = (0..n)
        .map(|_| take_str(&mut pos))
        .collect::<Option<Vec<_>>>()?;
    let rest = b.get(pos..)?;
    if rest.len() % 4 != 0 {
        return None;
    }
    let overrides = rest
        .as_chunks::<4>()
        .0
        .iter()
        .map(|c| u32::from_le_bytes(*c))
        .collect();
    Some(PluginScan {
        flags,
        header_version: f32::from_bits(hv),
        author,
        description,
        masters,
        records,
        new_records,
        new_min,
        new_max,
        overrides,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip() {
        let s = PluginScan {
            flags: 0x201,
            header_version: 1.71,
            author: "Ä".into(),
            description: String::new(),
            masters: vec!["Skyrim.esm".into(), "Update.esm".into()],
            records: 10,
            new_records: 2,
            new_min: 0x800,
            new_max: 0x801,
            overrides: vec![1, 0x0100_0002],
        };
        assert_eq!(decode(&encode(&s)), Some(s));
    }
}

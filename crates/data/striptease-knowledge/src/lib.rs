//! Knowledge base per instance: `<instance>/.striptease/striptease.db` (PLAN 4.6.1).
//!
//! Two kinds of data:
//! - **Recomputable caches** (analysis results): only in SQLite.
//! - **Irreplaceable data** (notes, tags, archive origin, FOMOD choices): in SQLite and,
//!   after every change, as `.striptease/mods/<mod>.json`. If the database is lost or
//!   corrupt, a fresh one is rebuilt from these files on open.
//!
//! Schema changes are numbered migrations tracked with `PRAGMA user_version`.

pub mod changeset;
mod migrations;
pub mod nexus;

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use striptease_core::fsutil::write_atomic;

pub use changeset::{ChangeSetRecord, ChangeStatus};
pub use migrations::SCHEMA_VERSION;
pub use nexus::{NexusCache, NexusPart};

#[derive(Debug, thiserror::Error)]
pub enum KnowledgeError {
    #[error("database: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("i/o error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("database schema {found} is newer than supported ({supported})")]
    TooNew { found: i64, supported: i64 },
}

pub type Result<T> = std::result::Result<T, KnowledgeError>;

/// Where a mod was installed from.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveInfo {
    pub name: String,
    pub size: Option<i64>,
    /// Hex digest (algorithm prefix, e.g. `xxh3:…`).
    pub hash: Option<String>,
    pub nexus_mod_id: Option<i64>,
    pub nexus_file_id: Option<i64>,
}

/// Recorded FOMOD installer choices (filled by the installer in Phase 5).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FomodChoice {
    pub module_name: String,
    pub module_version: String,
    pub config_hash: String,
    /// Steps, groups, selected options, flags and produced files.
    pub selection: serde_json::Value,
    pub recorded_at: i64,
}

/// What a mod is for, in a sentence or two. Written by the AI or the user; a text from
/// the user is never replaced by the AI (see [`Knowledge::set_summary`]).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModSummary {
    pub text: String,
    /// Who wrote it: `ai` or `user`.
    pub by: String,
    /// Mod version the text was written for; a different installed version makes it stale.
    #[serde(default)]
    pub for_version: String,
    pub at: i64,
}

/// Longest summary kept (characters); longer texts are cut.
pub const SUMMARY_MAX: usize = 400;

/// Irreplaceable data of one mod; also the format of `.striptease/mods/<mod>.json`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModRecord {
    /// Format version of the JSON file.
    #[serde(default)]
    pub format: u32,
    pub name: String,
    #[serde(default)]
    pub archive: Option<ArchiveInfo>,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub fomod: Option<FomodChoice>,
    #[serde(default)]
    pub summary: Option<ModSummary>,
    /// The user keeps their own configuration files in this mod.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub config_mod: bool,
}

const JSON_FORMAT: u32 = 2;

/// Notes and tags of one mod, see [`Knowledge::annotations`].
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Annotation {
    pub name: String,
    pub notes: String,
    pub tags: Vec<String>,
    /// Text of the summary, empty if there is none.
    pub summary: String,
    pub summary_for_version: String,
    /// See [`ModRecord::config_mod`].
    pub config_mod: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeEntry {
    pub id: i64,
    pub at: i64,
    pub actor: String,
    pub reason: String,
    pub changes: serde_json::Value,
}

pub struct Knowledge {
    conn: Connection,
    mods_dir: PathBuf,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

fn io(path: &Path) -> impl FnOnce(std::io::Error) -> KnowledgeError + '_ {
    move |source| KnowledgeError::Io {
        path: path.to_path_buf(),
        source,
    }
}

/// File name for a mod's JSON backup: Windows-safe, with a hash suffix when characters
/// had to be replaced (so different names never collide).
pub fn json_file_name(mod_name: &str) -> String {
    let safe: String = mod_name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let safe = safe.trim_end_matches(['.', ' ']);
    if safe == mod_name {
        format!("{safe}.json")
    } else {
        // FNV-1a: stable across platforms and versions.
        let hash = mod_name.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
        });
        format!("{safe}-{:08x}.json", hash as u32)
    }
}

impl Knowledge {
    /// Opens (or creates) the knowledge base in `data_dir` (the instance's `.striptease`).
    /// A corrupt database is moved aside and rebuilt from the JSON backups.
    pub fn open(data_dir: &Path) -> Result<Self> {
        let mods_dir = data_dir.join("mods");
        fs::create_dir_all(&mods_dir).map_err(io(&mods_dir))?;
        let db = data_dir.join("striptease.db");
        let conn = match Self::connect(&db) {
            Ok(c) => c,
            Err(KnowledgeError::TooNew { found, supported }) => {
                return Err(KnowledgeError::TooNew { found, supported });
            }
            Err(_) => {
                let aside = data_dir.join(format!("striptease.db.corrupt-{}", now()));
                fs::rename(&db, &aside).map_err(io(&db))?;
                Self::connect(&db)?
            }
        };
        let mut kb = Self { conn, mods_dir };
        let empty: i64 = kb
            .conn
            .query_row("SELECT COUNT(*) FROM mods", [], |r| r.get(0))?;
        if empty == 0 {
            kb.import_json()?;
        }
        Ok(kb)
    }

    fn connect(db: &Path) -> Result<Connection> {
        let mut conn = Connection::open(db)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", true)?;
        migrations::migrate(&mut conn)?;
        Ok(conn)
    }

    pub fn schema_version(&self) -> Result<i64> {
        Ok(self
            .conn
            .pragma_query_value(None, "user_version", |r| r.get(0))?)
    }

    fn mod_id(&self, name: &str) -> Result<i64> {
        self.conn.execute(
            "INSERT INTO mods (name, created_at) VALUES (?1, ?2) ON CONFLICT(name) DO NOTHING",
            params![name, now()],
        )?;
        Ok(self
            .conn
            .query_row("SELECT id FROM mods WHERE name = ?1", [name], |r| r.get(0))?)
    }

    /// Irreplaceable data of a mod (default if unknown).
    pub fn mod_record(&self, name: &str) -> Result<ModRecord> {
        let row = self
            .conn
            .query_row(
                "SELECT id, archive_json, notes, fomod_json, summary_json, config_mod FROM mods WHERE name = ?1",
                [name],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, Option<String>>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, Option<String>>(4)?,
                        r.get::<_, bool>(5)?,
                    ))
                },
            )
            .optional()?;
        let Some((id, archive, notes, fomod, summary, config_mod)) = row else {
            return Ok(ModRecord {
                format: JSON_FORMAT,
                name: name.to_string(),
                ..Default::default()
            });
        };
        let mut stmt = self
            .conn
            .prepare_cached("SELECT tag FROM tags WHERE mod_id = ?1 ORDER BY tag")?;
        let tags = stmt
            .query_map([id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(ModRecord {
            format: JSON_FORMAT,
            name: name.to_string(),
            archive: archive.map(|a| serde_json::from_str(&a)).transpose()?,
            notes,
            tags,
            fomod: fomod.map(|f| serde_json::from_str(&f)).transpose()?,
            summary: summary.map(|s| serde_json::from_str(&s)).transpose()?,
            config_mod,
        })
    }

    /// Sets or clears (empty `text`) the summary of a mod. The AI (`by == "ai"`) never
    /// replaces a text the user wrote; returns `false` in that case and changes nothing.
    pub fn set_summary(
        &mut self,
        name: &str,
        text: &str,
        by: &str,
        for_version: &str,
    ) -> Result<bool> {
        let text = text.trim();
        if by != "user" {
            let current = self.mod_record(name)?.summary;
            if current.is_some_and(|s| s.by == "user") {
                return Ok(false);
            }
        }
        let id = self.mod_id(name)?;
        let json = if text.is_empty() {
            None
        } else {
            Some(serde_json::to_string(&ModSummary {
                text: text.chars().take(SUMMARY_MAX).collect(),
                by: by.to_string(),
                for_version: for_version.to_string(),
                at: now(),
            })?)
        };
        self.conn.execute(
            "UPDATE mods SET summary_json = ?2 WHERE id = ?1",
            params![id, json],
        )?;
        self.export_mod(name)?;
        Ok(true)
    }

    pub fn set_notes(&mut self, name: &str, notes: &str) -> Result<()> {
        let id = self.mod_id(name)?;
        self.conn.execute(
            "UPDATE mods SET notes = ?2 WHERE id = ?1",
            params![id, notes],
        )?;
        self.export_mod(name)
    }

    pub fn set_tags(&mut self, name: &str, tags: &[String]) -> Result<()> {
        let id = self.mod_id(name)?;
        let tx = self.conn.transaction()?;
        tx.execute("DELETE FROM tags WHERE mod_id = ?1", [id])?;
        for t in tags {
            tx.execute(
                "INSERT OR IGNORE INTO tags (mod_id, tag) VALUES (?1, ?2)",
                params![id, t],
            )?;
        }
        tx.commit()?;
        self.export_mod(name)
    }

    /// Marks a mod as one the user keeps their own configuration files in.
    pub fn set_config_mod(&mut self, name: &str, on: bool) -> Result<()> {
        let id = self.mod_id(name)?;
        self.conn.execute(
            "UPDATE mods SET config_mod = ?2 WHERE id = ?1",
            params![id, on],
        )?;
        self.export_mod(name)
    }

    pub fn set_archive(&mut self, name: &str, archive: &ArchiveInfo) -> Result<()> {
        let id = self.mod_id(name)?;
        self.conn.execute(
            "UPDATE mods SET archive_json = ?2 WHERE id = ?1",
            params![id, serde_json::to_string(archive)?],
        )?;
        self.export_mod(name)
    }

    pub fn set_fomod(&mut self, name: &str, fomod: &FomodChoice) -> Result<()> {
        let id = self.mod_id(name)?;
        self.conn.execute(
            "UPDATE mods SET fomod_json = ?2 WHERE id = ?1",
            params![id, serde_json::to_string(fomod)?],
        )?;
        self.export_mod(name)
    }

    /// Removes the recorded FOMOD choices of a mod.
    pub fn clear_fomod(&mut self, name: &str) -> Result<()> {
        self.conn
            .execute("UPDATE mods SET fomod_json = NULL WHERE name = ?1", [name])?;
        self.export_mod(name)
    }

    /// Every mod with recorded FOMOD choices, in one pass.
    pub fn fomod_all(&self) -> Result<Vec<(String, FomodChoice)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT name, fomod_json FROM mods WHERE fomod_json IS NOT NULL")?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows
            .into_iter()
            .filter_map(|(n, j)| Some((n, serde_json::from_str(&j).ok()?)))
            .collect())
    }

    /// Moves a mod's record (notes, tags, archive, FOMOD choices, analysis) to a new
    /// name. An existing record under the new name is replaced.
    pub fn rename_mod(&mut self, old: &str, new: &str) -> Result<()> {
        if old == new {
            return Ok(());
        }
        let tx = self.conn.transaction()?;
        let exists: Option<i64> = tx
            .query_row("SELECT id FROM mods WHERE name = ?1", [old], |r| r.get(0))
            .optional()?;
        if exists.is_none() {
            return Ok(());
        }
        tx.execute("DELETE FROM mods WHERE name = ?1", [new])?;
        tx.execute(
            "UPDATE mods SET name = ?2 WHERE name = ?1",
            params![old, new],
        )?;
        tx.commit()?;
        let old_json = self.json_path(old);
        if old_json != self.json_path(new) {
            match fs::remove_file(&old_json) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(io(&old_json)(e)),
            }
        }
        self.export_mod(new)
    }

    /// Notes, tags, summary and config mark of every mod that has any, in one pass (for
    /// list filters and search). Mods without are left out.
    pub fn annotations(&self) -> Result<Vec<Annotation>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT m.name, m.notes, t.tag, m.summary_json, m.config_mod FROM mods m LEFT JOIN tags t ON t.mod_id = m.id
             WHERE m.notes <> '' OR t.tag IS NOT NULL OR m.summary_json IS NOT NULL OR m.config_mod
             ORDER BY m.name, t.tag",
        )?;
        let mut out: Vec<Annotation> = Vec::new();
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, bool>(4)?,
            ))
        })?;
        for row in rows {
            let (name, notes, tag, summary, config_mod) = row?;
            if out.last().is_none_or(|a| a.name != name) {
                let summary: ModSummary = summary
                    .and_then(|s| serde_json::from_str(&s).ok())
                    .unwrap_or_default();
                out.push(Annotation {
                    name,
                    notes,
                    tags: Vec::new(),
                    summary: summary.text,
                    summary_for_version: summary.for_version,
                    config_mod,
                });
            }
            if let Some(tag) = tag {
                out.last_mut().expect("pushed above").tags.push(tag);
            }
        }
        Ok(out)
    }

    /// Mods carrying a tag.
    pub fn mods_with_tag(&self, tag: &str) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT m.name FROM tags t JOIN mods m ON m.id = t.mod_id WHERE t.tag = ?1 ORDER BY m.name",
        )?;
        let names = stmt
            .query_map([tag], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<String>>>()?;
        Ok(names)
    }

    // ----- recomputable analysis cache ----------------------------------------------

    pub fn set_analysis(&mut self, name: &str, kind: &str, data: &serde_json::Value) -> Result<()> {
        let id = self.mod_id(name)?;
        self.conn.execute(
            "INSERT OR REPLACE INTO analysis (mod_id, kind, data_json, computed_at) VALUES (?1, ?2, ?3, ?4)",
            params![id, kind, data.to_string(), now()],
        )?;
        Ok(())
    }

    pub fn analysis(&self, name: &str, kind: &str) -> Result<Option<serde_json::Value>> {
        let json: Option<String> = self
            .conn
            .query_row(
                "SELECT a.data_json FROM analysis a JOIN mods m ON m.id = a.mod_id WHERE m.name = ?1 AND a.kind = ?2",
                params![name, kind],
                |r| r.get(0),
            )
            .optional()?;
        Ok(json.map(|j| serde_json::from_str(&j)).transpose()?)
    }

    // ----- change history -----------------------------------------------------------

    pub fn record_change(
        &mut self,
        actor: &str,
        reason: &str,
        changes: &serde_json::Value,
    ) -> Result<i64> {
        self.conn.execute(
            "INSERT INTO change_history (at, actor, reason, changes_json) VALUES (?1, ?2, ?3, ?4)",
            params![now(), actor, reason, changes.to_string()],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    /// Most recent changes first.
    pub fn history(&self, limit: u32) -> Result<Vec<ChangeEntry>> {
        let mut stmt = self.conn.prepare_cached(
            "SELECT id, at, actor, reason, changes_json FROM change_history ORDER BY id DESC LIMIT ?1",
        )?;
        let rows = stmt
            .query_map([limit], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get(3)?,
                    r.get::<_, String>(4)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<(i64, i64, String, String, String)>>>()?;
        rows.into_iter()
            .map(|(id, at, actor, reason, json)| {
                Ok(ChangeEntry {
                    id,
                    at,
                    actor,
                    reason,
                    changes: serde_json::from_str(&json)?,
                })
            })
            .collect()
    }

    // ----- JSON backup --------------------------------------------------------------

    pub fn json_path(&self, name: &str) -> PathBuf {
        self.mods_dir.join(json_file_name(name))
    }

    /// Writes `.striptease/mods/<mod>.json`, or removes it when the record is empty.
    pub fn export_mod(&self, name: &str) -> Result<()> {
        let record = self.mod_record(name)?;
        let path = self.json_path(name);
        let empty = record.archive.is_none()
            && record.notes.is_empty()
            && record.tags.is_empty()
            && record.fomod.is_none()
            && record.summary.is_none()
            && !record.config_mod;
        if empty {
            match fs::remove_file(&path) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(io(&path)(e)),
            }
            return Ok(());
        }
        let json = serde_json::to_vec_pretty(&record)?;
        write_atomic(&path, &json).map_err(io(&path))
    }

    /// Restores irreplaceable data from the JSON backups. Returns the number of mods.
    pub fn import_json(&mut self) -> Result<usize> {
        let Ok(entries) = fs::read_dir(&self.mods_dir) else {
            return Ok(0);
        };
        let mut records = Vec::new();
        for e in entries.flatten() {
            let path = e.path();
            if path.extension().is_none_or(|x| x != "json") {
                continue;
            }
            let bytes = fs::read(&path).map_err(io(&path))?;
            // Skip unreadable files instead of failing the whole import.
            if let Ok(r) = serde_json::from_slice::<ModRecord>(&bytes) {
                records.push(r);
            }
        }
        let tx = self.conn.transaction()?;
        for r in &records {
            tx.execute(
                "INSERT INTO mods (name, created_at, notes, archive_json, fomod_json, summary_json, config_mod)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT(name) DO UPDATE SET notes = excluded.notes,
                     archive_json = excluded.archive_json, fomod_json = excluded.fomod_json,
                     summary_json = excluded.summary_json, config_mod = excluded.config_mod",
                params![
                    r.name,
                    now(),
                    r.notes,
                    r.archive.as_ref().map(serde_json::to_string).transpose()?,
                    r.fomod.as_ref().map(serde_json::to_string).transpose()?,
                    r.summary.as_ref().map(serde_json::to_string).transpose()?,
                    r.config_mod,
                ],
            )?;
            for t in &r.tags {
                tx.execute(
                    "INSERT OR IGNORE INTO tags (mod_id, tag) SELECT id, ?2 FROM mods WHERE name = ?1",
                    params![r.name, t],
                )?;
            }
        }
        tx.commit()?;
        Ok(records.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("striptease-kb-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&p);
        p
    }

    #[test]
    fn config_mark_follows_renames_and_recovers() {
        let dir = tmp("config-mod");
        let marked = |kb: &Knowledge| -> Vec<String> {
            let all = kb.annotations().unwrap().into_iter();
            all.filter(|a| a.config_mod).map(|a| a.name).collect()
        };
        {
            let mut kb = Knowledge::open(&dir).unwrap();
            kb.set_config_mod("Settings", true).unwrap();
            kb.set_config_mod("Other", true).unwrap();
            kb.set_config_mod("Other", false).unwrap();
            assert!(!kb.json_path("Other").exists());
            kb.rename_mod("Settings", "My settings").unwrap();
            assert_eq!(marked(&kb), ["My settings"]);
            assert!(kb.mod_record("My settings").unwrap().config_mod);
        }
        for e in fs::read_dir(&dir).unwrap().flatten() {
            if e.path().is_file() {
                fs::remove_file(e.path()).unwrap();
            }
        }
        let mut kb = Knowledge::open(&dir).unwrap();
        kb.import_json().unwrap();
        assert_eq!(marked(&kb), ["My settings"]);
        drop(kb); // Windows cannot delete files that are still open.
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn stores_exports_and_recovers() {
        let dir = tmp("recover");
        {
            let mut kb = Knowledge::open(&dir).unwrap();
            assert_eq!(kb.schema_version().unwrap(), SCHEMA_VERSION);
            kb.set_notes("SkyUI", "needs MCM").unwrap();
            kb.set_tags("SkyUI", &["ui".into(), "core".into()]).unwrap();
            kb.set_notes("Plain", "").unwrap();
            kb.set_tags("Tagged", &["x".into()]).unwrap();
            assert_eq!(
                kb.annotations().unwrap(),
                vec![
                    Annotation {
                        name: "SkyUI".into(),
                        notes: "needs MCM".into(),
                        tags: vec!["core".into(), "ui".into()],
                        summary: String::new(),
                        summary_for_version: String::new(),
                        config_mod: false,
                    },
                    Annotation {
                        name: "Tagged".into(),
                        notes: String::new(),
                        tags: vec!["x".into()],
                        summary: String::new(),
                        summary_for_version: String::new(),
                        config_mod: false,
                    },
                ]
            );
            kb.set_archive(
                "SkyUI",
                &ArchiveInfo {
                    name: "SkyUI_5_2_SE-12604-5-2SE.7z".into(),
                    nexus_mod_id: Some(12604),
                    ..Default::default()
                },
            )
            .unwrap();
            kb.set_fomod(
                "SkyUI",
                &FomodChoice {
                    module_name: "SkyUI".into(),
                    selection: serde_json::json!({"Main": ["Default"]}),
                    ..Default::default()
                },
            )
            .unwrap();
            kb.set_analysis("SkyUI", "skse", &serde_json::json!({"state": "ok"}))
                .unwrap();
            kb.record_change("user", "test", &serde_json::json!([{"op": "enable"}]))
                .unwrap();
            assert_eq!(kb.mods_with_tag("ui").unwrap(), ["SkyUI"]);
            assert_eq!(kb.history(10).unwrap()[0].reason, "test");
            assert!(kb.json_path("SkyUI").is_file());
        }

        // Destroy the database: irreplaceable data comes back from JSON, caches do not.
        for suffix in ["", "-wal", "-shm"] {
            let p = dir.join(format!("striptease.db{suffix}"));
            if p.exists() {
                fs::write(&p, b"garbage").unwrap();
            }
        }
        let kb = Knowledge::open(&dir).unwrap();
        let r = kb.mod_record("SkyUI").unwrap();
        assert_eq!(r.notes, "needs MCM");
        assert_eq!(r.tags, ["core", "ui"]);
        assert_eq!(r.archive.unwrap().nexus_mod_id, Some(12604));
        assert_eq!(r.fomod.unwrap().selection["Main"][0], "Default");
        assert_eq!(kb.analysis("SkyUI", "skse").unwrap(), None);
        assert!(fs::read_dir(&dir).unwrap().flatten().any(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("striptease.db.corrupt-")
        }));
        drop(kb); // Windows cannot delete files that are still open.
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn clearing_data_removes_json() {
        let dir = tmp("clear");
        let mut kb = Knowledge::open(&dir).unwrap();
        kb.set_notes("A", "x").unwrap();
        assert!(kb.json_path("A").is_file());
        kb.set_notes("A", "").unwrap();
        assert!(!kb.json_path("A").exists());
        drop(kb);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn renames_and_lists_fomod_records() {
        let d = tmp("rename");
        let mut kb = Knowledge::open(&d).unwrap();
        let f = FomodChoice {
            module_name: "M".into(),
            ..Default::default()
        };
        kb.set_fomod("Old", &f).unwrap();
        kb.set_notes("Old", "hello").unwrap();
        kb.rename_mod("Old", "New").unwrap();
        assert!(!kb.json_path("Old").exists());
        assert!(kb.json_path("New").exists());
        assert_eq!(kb.mod_record("New").unwrap().notes, "hello");
        assert_eq!(kb.fomod_all().unwrap()[0].0, "New");
        kb.clear_fomod("New").unwrap();
        assert!(kb.fomod_all().unwrap().is_empty());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn json_names_are_safe_and_unique() {
        assert_eq!(json_file_name("SkyUI"), "SkyUI.json");
        let a = json_file_name("A: B");
        let b = json_file_name("A? B");
        assert!(a.starts_with("A_ B-") && b.starts_with("A_ B-"));
        assert_ne!(a, b);
    }

    #[test]
    fn summary_survives_rename_and_database_loss_and_user_text_wins() {
        let dir = tmp("summary");
        {
            let mut kb = Knowledge::open(&dir).unwrap();
            assert!(
                kb.set_summary("SkyUI", "Menu overhaul.", "ai", "5.2")
                    .unwrap()
            );
            let s = kb.mod_record("SkyUI").unwrap().summary.unwrap();
            assert_eq!(
                (s.text.as_str(), s.by.as_str(), s.for_version.as_str()),
                ("Menu overhaul.", "ai", "5.2")
            );
            // The AI may rewrite its own text, the user's text is protected.
            assert!(
                kb.set_summary("SkyUI", "Better menus.", "ai", "5.3")
                    .unwrap()
            );
            assert!(
                kb.set_summary("SkyUI", "My own words.", "user", "5.3")
                    .unwrap()
            );
            assert!(!kb.set_summary("SkyUI", "AI again.", "ai", "5.4").unwrap());
            assert_eq!(
                kb.mod_record("SkyUI").unwrap().summary.unwrap().text,
                "My own words."
            );
            kb.rename_mod("SkyUI", "SkyUI SE").unwrap();
            assert_eq!(kb.annotations().unwrap()[0].summary, "My own words.");
            let long = "x".repeat(SUMMARY_MAX + 50);
            kb.set_summary("Long", &long, "ai", "").unwrap();
            assert_eq!(
                kb.mod_record("Long").unwrap().summary.unwrap().text.len(),
                SUMMARY_MAX
            );
        }
        // Lost database: the JSON backups restore the summaries.
        fs::remove_file(dir.join("striptease.db")).unwrap();
        let mut kb = Knowledge::open(&dir).unwrap();
        assert_eq!(
            kb.mod_record("SkyUI SE").unwrap().summary.unwrap().by,
            "user"
        );
        // Clearing removes the record file when nothing else is left.
        assert!(kb.set_summary("SkyUI SE", "", "user", "").unwrap());
        assert!(!kb.json_path("SkyUI SE").exists());
        let _ = fs::remove_dir_all(&dir);
    }
}

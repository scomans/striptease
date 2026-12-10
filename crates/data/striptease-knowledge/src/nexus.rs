//! Nexus data per mod id (PLAN Phase 6): mod info, file list and changelogs as Nexus
//! returned them, with the time of each query. A recomputable cache: the update check
//! uses it to save requests, the MCP tools and the UI read from it.

use rusqlite::{OptionalExtension, params};
use serde::Serialize;

use crate::{Knowledge, Result};

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NexusCache {
    pub game: String,
    pub mod_id: i64,
    pub info: Option<serde_json::Value>,
    /// Seconds since 1970.
    pub info_at: Option<i64>,
    pub files: Option<serde_json::Value>,
    pub files_at: Option<i64>,
    pub changelog: Option<serde_json::Value>,
    pub changelog_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NexusPart {
    Info,
    Files,
    Changelog,
}

impl NexusPart {
    fn columns(self) -> (&'static str, &'static str) {
        match self {
            NexusPart::Info => ("info_json", "info_at"),
            NexusPart::Files => ("files_json", "files_at"),
            NexusPart::Changelog => ("changelog_json", "changelog_at"),
        }
    }
}

fn parse(s: Option<String>) -> Option<serde_json::Value> {
    s.and_then(|s| serde_json::from_str(&s).ok())
}

const SELECT: &str = "SELECT game, mod_id, info_json, info_at, files_json, files_at, changelog_json, changelog_at FROM nexus_mods";

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<NexusCache> {
    Ok(NexusCache {
        game: r.get(0)?,
        mod_id: r.get(1)?,
        info: parse(r.get(2)?),
        info_at: r.get(3)?,
        files: parse(r.get(4)?),
        files_at: r.get(5)?,
        changelog: parse(r.get(6)?),
        changelog_at: r.get(7)?,
    })
}

impl Knowledge {
    pub fn nexus(&self, game: &str, mod_id: i64) -> Result<Option<NexusCache>> {
        Ok(self
            .conn
            .query_row(
                &format!("{SELECT} WHERE game = ?1 AND mod_id = ?2"),
                params![game, mod_id],
                row,
            )
            .optional()?)
    }

    pub fn nexus_all(&self, game: &str) -> Result<Vec<NexusCache>> {
        let mut stmt = self
            .conn
            .prepare_cached(&format!("{SELECT} WHERE game = ?1"))?;
        let rows = stmt
            .query_map([game], row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Stores one part of a mod's Nexus data.
    pub fn set_nexus(
        &mut self,
        game: &str,
        mod_id: i64,
        part: NexusPart,
        data: &serde_json::Value,
        at: i64,
    ) -> Result<()> {
        let (col, at_col) = part.columns();
        self.conn.execute(
            &format!(
                "INSERT INTO nexus_mods (game, mod_id, {col}, {at_col}) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(game, mod_id) DO UPDATE SET {col} = excluded.{col}, {at_col} = excluded.{at_col}"
            ),
            params![game, mod_id, data.to_string(), at],
        )?;
        Ok(())
    }

    /// Stores several mods' data in one transaction (update checks write hundreds).
    pub fn set_nexus_many(
        &mut self,
        game: &str,
        items: &[(i64, NexusPart, serde_json::Value)],
        at: i64,
    ) -> Result<()> {
        let tx = self.conn.transaction()?;
        for (mod_id, part, data) in items {
            let (col, at_col) = part.columns();
            tx.execute(
                &format!(
                    "INSERT INTO nexus_mods (game, mod_id, {col}, {at_col}) VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(game, mod_id) DO UPDATE SET {col} = excluded.{col}, {at_col} = excluded.{at_col}"
                ),
                params![game, mod_id, data.to_string(), at],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caches_parts_independently() {
        let dir = std::env::temp_dir().join(format!("striptease-kb-nexus-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut kb = Knowledge::open(&dir).unwrap();
        let g = "skyrimspecialedition";
        assert!(kb.nexus(g, 1).unwrap().is_none());
        kb.set_nexus(
            g,
            1,
            NexusPart::Info,
            &serde_json::json!({"version": "1.0"}),
            10,
        )
        .unwrap();
        kb.set_nexus_many(
            g,
            &[
                (1, NexusPart::Files, serde_json::json!({"files": []})),
                (2, NexusPart::Info, serde_json::json!({"version": "2"})),
            ],
            20,
        )
        .unwrap();
        let c = kb.nexus(g, 1).unwrap().unwrap();
        assert_eq!(c.info.unwrap()["version"], "1.0");
        assert_eq!(
            (c.info_at, c.files_at, c.changelog_at),
            (Some(10), Some(20), None)
        );
        assert_eq!(kb.nexus_all(g).unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

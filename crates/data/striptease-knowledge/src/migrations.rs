//! Numbered schema migrations. Never edit a released migration; append a new one.

use rusqlite::Connection;

use crate::{KnowledgeError, Result};

const MIGRATIONS: &[&str] = &[
    // 1: initial schema
    "CREATE TABLE mods (
         id           INTEGER PRIMARY KEY,
         name         TEXT NOT NULL UNIQUE,
         created_at   INTEGER NOT NULL,
         notes        TEXT NOT NULL DEFAULT '',
         archive_json TEXT,
         fomod_json   TEXT
     );
     CREATE TABLE tags (
         mod_id INTEGER NOT NULL REFERENCES mods(id) ON DELETE CASCADE,
         tag    TEXT NOT NULL,
         PRIMARY KEY (mod_id, tag)
     ) WITHOUT ROWID;
     CREATE INDEX tags_by_tag ON tags(tag);
     CREATE TABLE analysis (
         mod_id      INTEGER NOT NULL REFERENCES mods(id) ON DELETE CASCADE,
         kind        TEXT NOT NULL,
         data_json   TEXT NOT NULL,
         computed_at INTEGER NOT NULL,
         PRIMARY KEY (mod_id, kind)
     ) WITHOUT ROWID;
     CREATE TABLE change_history (
         id           INTEGER PRIMARY KEY,
         at           INTEGER NOT NULL,
         actor        TEXT NOT NULL,
         reason       TEXT NOT NULL,
         changes_json TEXT NOT NULL
     );",
    // 2: change sets (PLAN 4.6.6)
    "CREATE TABLE change_sets (
         id          INTEGER PRIMARY KEY,
         created_at  INTEGER NOT NULL,
         actor       TEXT NOT NULL,
         profile     TEXT NOT NULL,
         title       TEXT NOT NULL,
         reason      TEXT NOT NULL,
         ops_json    TEXT NOT NULL,
         preview_json TEXT,
         status      TEXT NOT NULL,
         snapshot_id TEXT,
         decided_at  INTEGER,
         decided_by  TEXT,
         error       TEXT
     );
     CREATE INDEX change_sets_by_status ON change_sets(status, id);",
    // 3: Nexus data per mod id (PLAN Phase 6) and results of applied change sets
    // (replaced mod folders for undo).
    "CREATE TABLE nexus_mods (
         game           TEXT NOT NULL,
         mod_id         INTEGER NOT NULL,
         info_json      TEXT,
         info_at        INTEGER,
         files_json     TEXT,
         files_at       INTEGER,
         changelog_json TEXT,
         changelog_at   INTEGER,
         PRIMARY KEY (game, mod_id)
     ) WITHOUT ROWID;
     ALTER TABLE change_sets ADD COLUMN result_json TEXT;",
    // 4: short description of what a mod is for (written by the AI or the user)
    "ALTER TABLE mods ADD COLUMN summary_json TEXT;",
    // 5: change sets can be revised while they wait for approval
    "ALTER TABLE change_sets ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;",
    // 6: mods the user keeps their own configuration files in
    "ALTER TABLE mods ADD COLUMN config_mod INTEGER NOT NULL DEFAULT 0;",
];

pub const SCHEMA_VERSION: i64 = MIGRATIONS.len() as i64;

/// Applies all pending migrations, each in its own transaction.
pub fn migrate(conn: &mut Connection) -> Result<()> {
    let current: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if current > SCHEMA_VERSION {
        return Err(KnowledgeError::TooNew {
            found: current,
            supported: SCHEMA_VERSION,
        });
    }
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(current as usize) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", i as i64 + 1)?;
        tx.commit()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrates_from_scratch_and_is_idempotent() {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn).unwrap();
        migrate(&mut conn).unwrap();
        let v: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION);
        conn.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
            .unwrap();
        assert!(matches!(
            migrate(&mut conn),
            Err(KnowledgeError::TooNew { .. })
        ));
    }
}

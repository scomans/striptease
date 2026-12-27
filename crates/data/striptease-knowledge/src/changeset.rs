//! Stored change sets (PLAN 4.6.6). The operations and the preview are opaque JSON
//! here; `striptease-changes` defines them and the napi crate applies them.

use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

use crate::{Knowledge, Result};

/// Life cycle of a change set.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeStatus {
    /// Waiting for the user's decision.
    Pending,
    /// Approved, but the instance is read-only (MO2 has it open); applied once writable.
    Queued,
    Applied,
    Rejected,
    /// Taken back by its proposer before it was applied; kept for the history.
    Withdrawn,
    /// Applied, then rolled back to its snapshot.
    Undone,
    /// Applying failed; nothing was changed or the snapshot was restored.
    Failed,
}

impl ChangeStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            ChangeStatus::Pending => "pending",
            ChangeStatus::Queued => "queued",
            ChangeStatus::Applied => "applied",
            ChangeStatus::Rejected => "rejected",
            ChangeStatus::Withdrawn => "withdrawn",
            ChangeStatus::Undone => "undone",
            ChangeStatus::Failed => "failed",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "queued" => ChangeStatus::Queued,
            "applied" => ChangeStatus::Applied,
            "rejected" => ChangeStatus::Rejected,
            "withdrawn" => ChangeStatus::Withdrawn,
            "undone" => ChangeStatus::Undone,
            "failed" => ChangeStatus::Failed,
            _ => ChangeStatus::Pending,
        }
    }

    /// Still waiting for something (decision or MO2 closing).
    pub fn is_open(self) -> bool {
        matches!(self, ChangeStatus::Pending | ChangeStatus::Queued)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSetRecord {
    pub id: i64,
    /// Unix time in milliseconds.
    pub created_at: i64,
    /// Who proposed it (`user`, `claude`, the MCP client's name, …).
    pub actor: String,
    pub profile: String,
    pub title: String,
    pub reason: String,
    pub ops: serde_json::Value,
    pub preview: Option<serde_json::Value>,
    pub status: ChangeStatus,
    /// Snapshot taken right before applying (for undo).
    pub snapshot_id: Option<String>,
    pub decided_at: Option<i64>,
    pub decided_by: Option<String>,
    pub error: Option<String>,
    /// What applying did beyond the lists (e.g. replaced mod folders of updates), for
    /// display and undo.
    #[serde(default)]
    pub result: Option<serde_json::Value>,
    /// Counts up when the proposer changes the pending set, so an approval only holds for
    /// the contents the user saw.
    pub revision: i64,
}

const COLUMNS: &str = "id, created_at, actor, profile, title, reason, ops_json, preview_json, status, snapshot_id, decided_at, decided_by, error, result_json, revision";

type RawRow = (ChangeSetRecord, String, Option<String>, Option<String>);

fn from_row(r: &Row<'_>) -> rusqlite::Result<RawRow> {
    Ok((
        ChangeSetRecord {
            id: r.get(0)?,
            created_at: r.get(1)?,
            actor: r.get(2)?,
            profile: r.get(3)?,
            title: r.get(4)?,
            reason: r.get(5)?,
            ops: serde_json::Value::Null,
            preview: None,
            status: ChangeStatus::parse(&r.get::<_, String>(8)?),
            snapshot_id: r.get(9)?,
            decided_at: r.get(10)?,
            decided_by: r.get(11)?,
            error: r.get(12)?,
            result: None,
            revision: r.get(14)?,
        },
        r.get(6)?,
        r.get(7)?,
        r.get(13)?,
    ))
}

fn finish(row: RawRow) -> Result<ChangeSetRecord> {
    let (mut rec, ops, preview, result) = row;
    rec.ops = serde_json::from_str(&ops)?;
    rec.preview = preview.map(|p| serde_json::from_str(&p)).transpose()?;
    rec.result = result.map(|p| serde_json::from_str(&p)).transpose()?;
    Ok(rec)
}

impl Knowledge {
    /// Stores a new change set and returns its id.
    #[allow(clippy::too_many_arguments)]
    pub fn add_change_set(
        &mut self,
        created_at: i64,
        actor: &str,
        profile: &str,
        title: &str,
        reason: &str,
        ops: &serde_json::Value,
        preview: Option<&serde_json::Value>,
        status: ChangeStatus,
    ) -> Result<i64> {
        self.conn.execute(
            "INSERT INTO change_sets (created_at, actor, profile, title, reason, ops_json, preview_json, status)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                created_at,
                actor,
                profile,
                title,
                reason,
                ops.to_string(),
                preview.map(|p| p.to_string()),
                status.as_str()
            ],
        )?;
        Ok(self.conn.last_insert_rowid())
    }

    /// Replaces the contents of a pending change set. Returns `false` and changes nothing
    /// when it is not pending any more or no longer at `revision`.
    #[allow(clippy::too_many_arguments)]
    pub fn revise_change_set(
        &mut self,
        id: i64,
        revision: i64,
        title: &str,
        reason: &str,
        ops: &serde_json::Value,
        preview: &serde_json::Value,
    ) -> Result<bool> {
        let n = self.conn.execute(
            "UPDATE change_sets SET title = ?3, reason = ?4, ops_json = ?5, preview_json = ?6,
                 revision = revision + 1
             WHERE id = ?1 AND revision = ?2 AND status = 'pending'",
            params![
                id,
                revision,
                title,
                reason,
                ops.to_string(),
                preview.to_string()
            ],
        )?;
        Ok(n > 0)
    }

    pub fn change_set(&self, id: i64) -> Result<Option<ChangeSetRecord>> {
        let row = self
            .conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM change_sets WHERE id = ?1"),
                [id],
                from_row,
            )
            .optional()?;
        row.map(finish).transpose()
    }

    /// Change sets, newest first; `open_only` limits them to pending and queued ones.
    pub fn change_sets(&self, open_only: bool, limit: u32) -> Result<Vec<ChangeSetRecord>> {
        let sql = if open_only {
            format!(
                "SELECT {COLUMNS} FROM change_sets WHERE status IN ('pending', 'queued') ORDER BY id DESC LIMIT ?1"
            )
        } else {
            format!("SELECT {COLUMNS} FROM change_sets ORDER BY id DESC LIMIT ?1")
        };
        let mut stmt = self.conn.prepare_cached(&sql)?;
        let rows = stmt
            .query_map([limit], from_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter().map(finish).collect()
    }

    /// Updates status and the decision fields of a change set.
    pub fn set_change_status(
        &mut self,
        id: i64,
        status: ChangeStatus,
        decided_at: Option<i64>,
        decided_by: Option<&str>,
        error: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE change_sets SET status = ?2,
                 decided_at = COALESCE(?3, decided_at),
                 decided_by = COALESCE(?4, decided_by),
                 error = ?5
             WHERE id = ?1",
            params![id, status.as_str(), decided_at, decided_by, error],
        )?;
        Ok(())
    }

    pub fn set_change_snapshot(&mut self, id: i64, snapshot_id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE change_sets SET snapshot_id = ?2 WHERE id = ?1",
            params![id, snapshot_id],
        )?;
        Ok(())
    }

    pub fn set_change_result(&mut self, id: i64, result: Option<&serde_json::Value>) -> Result<()> {
        self.conn.execute(
            "UPDATE change_sets SET result_json = ?2 WHERE id = ?1",
            params![id, result.map(|r| r.to_string())],
        )?;
        Ok(())
    }

    /// Stores the preview computed for `revision`; dropped when the set was revised since.
    pub fn set_change_preview(
        &mut self,
        id: i64,
        revision: i64,
        preview: &serde_json::Value,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE change_sets SET preview_json = ?3 WHERE id = ?1 AND revision = ?2",
            params![id, revision, preview.to_string()],
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_and_updates_change_sets() {
        let dir = std::env::temp_dir().join(format!("striptease-kb-cs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut kb = Knowledge::open(&dir).unwrap();
        let ops = serde_json::json!([{"op": "lootSort"}]);
        let a = kb
            .add_change_set(
                1,
                "claude",
                "Default",
                "Sort",
                "why",
                &ops,
                None,
                ChangeStatus::Pending,
            )
            .unwrap();
        let b = kb
            .add_change_set(
                2,
                "user",
                "Default",
                "Other",
                "",
                &ops,
                None,
                ChangeStatus::Pending,
            )
            .unwrap();
        assert_eq!(kb.change_sets(true, 10).unwrap().len(), 2);
        kb.set_change_snapshot(a, "123").unwrap();
        kb.set_change_preview(a, 1, &serde_json::json!({"x": 1}))
            .unwrap();
        kb.set_change_status(a, ChangeStatus::Applied, Some(5), Some("user"), None)
            .unwrap();
        kb.set_change_status(b, ChangeStatus::Failed, None, None, Some("boom"))
            .unwrap();
        let open = kb.change_sets(true, 10).unwrap();
        assert!(open.is_empty());
        let all = kb.change_sets(false, 10).unwrap();
        assert_eq!(all[0].id, b);
        assert_eq!(all[0].error.as_deref(), Some("boom"));
        let ra = kb.change_set(a).unwrap().unwrap();
        assert_eq!(ra.status, ChangeStatus::Applied);
        assert_eq!(ra.snapshot_id.as_deref(), Some("123"));
        assert_eq!(ra.decided_by.as_deref(), Some("user"));
        assert_eq!(ra.preview.unwrap()["x"], 1);
        assert_eq!(ra.ops, ops);
        assert!(ra.result.is_none());
        kb.set_change_result(a, Some(&serde_json::json!({"updates": []})))
            .unwrap();
        assert!(kb.change_set(a).unwrap().unwrap().result.is_some());
        assert!(kb.change_set(999).unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn withdrawn_sets_stay_listed_but_are_closed() {
        let dir = std::env::temp_dir().join(format!("striptease-kb-wd-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut kb = Knowledge::open(&dir).unwrap();
        let ops = serde_json::json!([{"op": "lootSort"}]);
        let id = kb
            .add_change_set(
                1,
                "ai",
                "Default",
                "Sort",
                "why",
                &ops,
                None,
                ChangeStatus::Pending,
            )
            .unwrap();
        kb.set_change_status(
            id,
            ChangeStatus::Withdrawn,
            Some(5),
            Some("ai"),
            Some("not needed"),
        )
        .unwrap();
        assert!(kb.change_sets(true, 10).unwrap().is_empty());
        let all = kb.change_sets(false, 10).unwrap();
        assert_eq!((all.len(), all[0].status), (1, ChangeStatus::Withdrawn));
        assert!(!all[0].status.is_open());
        assert_eq!(all[0].error.as_deref(), Some("not needed"));
        assert!(
            !kb.revise_change_set(id, 1, "Late", "", &ops, &serde_json::json!({}))
                .unwrap()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revises_only_the_pending_revision() {
        let dir = std::env::temp_dir().join(format!("striptease-kb-rev-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut kb = Knowledge::open(&dir).unwrap();
        let old = serde_json::json!([{"op": "lootSort"}]);
        let new = serde_json::json!([{"op": "lootSort"}, {"op": "lootSort"}]);
        let preview = |n: i64| serde_json::json!({ "size": n });
        let id = kb
            .add_change_set(
                1,
                "ai",
                "Default",
                "Sort",
                "why",
                &old,
                Some(&preview(1)),
                ChangeStatus::Pending,
            )
            .unwrap();
        assert_eq!(kb.change_set(id).unwrap().unwrap().revision, 1);
        assert!(
            kb.revise_change_set(id, 1, "Sort more", "because", &new, &preview(2))
                .unwrap()
        );
        // Made for the first revision: neither a late edit nor a late preview gets in.
        assert!(
            !kb.revise_change_set(id, 1, "Late", "", &old, &preview(3))
                .unwrap()
        );
        kb.set_change_preview(id, 1, &preview(3)).unwrap();
        let rec = kb.change_set(id).unwrap().unwrap();
        assert_eq!((rec.id, rec.revision), (id, 2));
        assert_eq!(
            (rec.title.as_str(), rec.reason.as_str()),
            ("Sort more", "because")
        );
        assert_eq!((rec.ops, rec.preview), (new, Some(preview(2))));
        assert_eq!(kb.change_sets(true, 10).unwrap().len(), 1);

        kb.set_change_status(id, ChangeStatus::Rejected, Some(5), Some("user"), None)
            .unwrap();
        assert!(
            !kb.revise_change_set(id, 2, "Too late", "", &old, &preview(3))
                .unwrap()
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}

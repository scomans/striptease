//! Change sets, snapshots and named backups (PLAN 4.6.6, 4.10) and LOOT user rules
//! (PLAN 4.6.4).
//!
//! - [`ops`]: the operations a change set consists of (mod order and state, plugin order
//!   and state, LOOT rules, LOOT sort), as stored and as the MCP tools accept them.
//! - [`lists`]: mod and plugin lists as `(name, active)` pairs, their diff and the
//!   merge used when restoring an older state.
//! - [`rules`]: LOOT user rules with reasons (`.striptease/loot-rules.json`) and the
//!   generated userlist (`.striptease/loot-userlist.yaml`).
//! - [`snapshot`]: snapshots of a profile's list files, INIs, separator layout and LOOT
//!   rules; named backups; MO2's own list backups, the per-session backups and MO2
//!   Improved's snapshots as further sources.
//! - [`textfile`]: edits of text files that keep encoding and line ends, and their diff.
//!
//! Applying operations to a live session lives in the napi crate, which owns the
//! editing functions; this crate holds everything that can be tested without one.

pub mod lists;
pub mod ops;
pub mod rules;
pub mod snapshot;
pub mod textfile;

pub use lists::{Item, ListDiff, Lists, Moved};
pub use ops::{Anchor, Operation};
pub use rules::{LootRule, RuleSet};
pub use snapshot::{BackupInfo, BackupSource, Snapshot, SnapshotKind};

#[derive(Debug, thiserror::Error)]
pub enum ChangeError {
    #[error("i/o error at {path}: {source}")]
    Io {
        path: std::path::PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, ChangeError>;

pub(crate) fn io(path: &std::path::Path) -> impl FnOnce(std::io::Error) -> ChangeError + '_ {
    move |source| ChangeError::Io {
        path: path.to_path_buf(),
        source,
    }
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

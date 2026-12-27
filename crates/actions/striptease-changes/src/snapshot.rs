//! Snapshots and named backups of a profile (PLAN 4.6.6, 4.10).
//!
//! A snapshot lives in `.striptease/snapshots/<profile>/<id>/`:
//! - `snapshot.json`: kind, name, note, time, the change set it belongs to, the mod and
//!   plugin lists as `(name, active)` pairs, the separator layout (MO2 Improved's
//!   `[Plugins]` keys) and the LOOT user rules,
//! - `files/`: copies of `modlist.txt`, `plugins.txt`, `loadorder.txt`,
//!   `lockedorder.txt` and the profile's INI files,
//! - `edited/`: mod files as they were before the change set edited them ([`Store::keep`]).
//!
//! Kinds: named backups (by the user), automatic snapshots before a change set is
//! applied, automatic backups before a restore, and snapshots imported from MO2
//! Improved. Automatic ones are cleaned up by [`cleanup`]; named and imported ones stay
//! until the user removes them (into `.striptease/trash/snapshots/`).
//!
//! Further read-only sources appear in the same list ([`list`]): MO2's own list backups
//! in the profile folder (`modlist.txt.2024_12_17_18_07_24`), the once-per-session
//! backups of the editor (`.striptease/backups/<profile>/`) and MO2 Improved's snapshots
//! (`<profile>/mo2_improved_snapshots/*.json`) until they are imported.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use striptease_core::fsutil::write_atomic;
use striptease_core::layout::SepLayout;
use striptease_core::modlist::{self, EntryState};
use striptease_core::pluginlist::{parse_loadorder_txt, parse_plugins_txt};

use crate::lists::{Item, Lists};
use crate::rules::RuleSet;
use crate::{ChangeError, Result, io, now_ms};

const FORMAT: u32 = 1;
const MANIFEST: &str = "snapshot.json";
const STATE: &str = "state.json";
/// Profile files a snapshot copies (besides `*.ini`).
const LIST_FILES: &[&str] = &[
    "modlist.txt",
    "plugins.txt",
    "loadorder.txt",
    "lockedorder.txt",
];
/// Automatic snapshots kept at least (newest first) and the age below which none is
/// removed.
const KEEP_AUTO: usize = 30;
const KEEP_AUTO_DAYS: i64 = 14;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SnapshotKind {
    /// Named backup made by the user.
    Backup,
    /// Taken automatically before a change set was applied.
    Auto,
    /// Taken automatically before a backup or snapshot was restored.
    BeforeRestore,
    /// Imported from MO2 Improved.
    Imported,
}

impl SnapshotKind {
    fn is_automatic(self) -> bool {
        matches!(self, SnapshotKind::Auto | SnapshotKind::BeforeRestore)
    }
}

/// Nesting and group settings of one separator (MO2 Improved's format).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SepRecord {
    #[serde(default)]
    pub depth: u32,
    #[serde(default)]
    pub last: Option<String>,
    #[serde(default)]
    pub group: bool,
}

impl SepRecord {
    /// The layout this record restores.
    pub fn layout(&self) -> SepLayout {
        SepLayout {
            depth: self.depth,
            last: self.last.clone(),
            group: self.group,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(default)]
    pub format: u32,
    pub id: String,
    pub kind: SnapshotKind,
    pub name: String,
    #[serde(default)]
    pub note: String,
    pub profile: String,
    /// Unix time in milliseconds.
    pub created_at: i64,
    #[serde(default)]
    pub change_set: Option<i64>,
    #[serde(flatten)]
    pub lists: Lists,
    /// Separator name → layout; `None` when the source did not record it.
    #[serde(default)]
    pub layouts: Option<BTreeMap<String, SepRecord>>,
    /// LOOT user rules; `None` when the source did not record them.
    #[serde(default)]
    pub rules: Option<RuleSet>,
    /// Copied profile files (in `files/`).
    #[serde(default)]
    pub files: Vec<String>,
    /// Where an imported snapshot came from (`mo2i:<file name>`).
    #[serde(default)]
    pub origin: Option<String>,
}

/// Where a list entry comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BackupSource {
    /// Our own snapshot (see `kind`).
    Snapshot,
    /// MO2's own backup files in the profile folder.
    Mo2,
    /// The editor's once-per-session backup (`.striptease/backups`).
    Session,
    /// MO2 Improved's snapshot (not imported yet).
    Mo2Improved,
}

/// One entry of the backup list.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    /// `snap:<id>`, `mo2:<stamp>`, `session:<file>`, `mo2i:<file>`.
    pub id: String,
    pub source: BackupSource,
    pub kind: Option<SnapshotKind>,
    pub name: String,
    pub note: String,
    pub created_at: i64,
    pub change_set: Option<i64>,
    pub mods: Option<u32>,
    pub mods_active: Option<u32>,
    pub plugins: Option<u32>,
    pub plugins_active: Option<u32>,
    pub has_layout: bool,
    pub has_rules: bool,
    pub has_inis: bool,
    /// Our own snapshots can be renamed and removed; other sources are read-only.
    pub editable: bool,
}

/// Paths of one instance's snapshot store.
pub struct Store {
    data_dir: PathBuf,
}

fn mtime_ms(p: &Path) -> i64 {
    fs::metadata(p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64)
}

fn read_text(p: &Path) -> Option<String> {
    fs::read(p)
        .ok()
        .map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// Mod list of a `modlist.txt` (lowest priority first). Unmanaged entries count as
/// active.
fn mods_from_modlist(text: &str) -> Vec<Item> {
    modlist::parse(text)
        .into_iter()
        .map(|e| Item::new(e.name, e.state != EntryState::Disabled))
        .collect()
}

/// Plugin list from `loadorder.txt` (order) and `plugins.txt` (state). Plugins in the
/// load order that `plugins.txt` does not mention are implicitly active (main files).
pub fn plugins_from_files(plugins: Option<&str>, loadorder: Option<&str>) -> Option<Vec<Item>> {
    let listed = plugins.map(parse_plugins_txt);
    let order = loadorder.map(parse_loadorder_txt);
    match (listed, order) {
        (None, None) => None,
        (Some(listed), None) => Some(listed.into_iter().map(|(n, a)| Item::new(n, a)).collect()),
        (listed, Some(order)) => {
            let listed = listed.unwrap_or_default();
            let state: HashMap<String, bool> =
                listed.iter().map(|(n, a)| (n.to_lowercase(), *a)).collect();
            let mut seen: HashSet<String> = HashSet::new();
            let mut out: Vec<Item> = order
                .into_iter()
                .filter(|n| seen.insert(n.to_lowercase()))
                .map(|n| {
                    let active = state
                        .get(&n.to_lowercase())
                        .copied()
                        .unwrap_or(!listed.is_empty());
                    Item::new(n, active)
                })
                .collect();
            // Entries of plugins.txt missing in loadorder.txt go to the end.
            for (n, a) in listed {
                if seen.insert(n.to_lowercase()) {
                    out.push(Item::new(n, a));
                }
            }
            Some(out)
        }
    }
}

fn count(items: &Option<Vec<Item>>) -> (Option<u32>, Option<u32>) {
    match items {
        Some(v) => (
            Some(v.len() as u32),
            Some(v.iter().filter(|i| i.active).count() as u32),
        ),
        None => (None, None),
    }
}

/// Sanitizes a profile name for use as a folder (profile names are folder names
/// already; this only guards against path tricks).
fn profile_folder(profile: &str) -> Result<&str> {
    if profile.is_empty() || profile == "." || profile == ".." || profile.contains(['/', '\\']) {
        return Err(ChangeError::Invalid(format!(
            "bad profile name {profile:?}"
        )));
    }
    Ok(profile)
}

fn check_id(id: &str) -> Result<&str> {
    if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
        return Err(ChangeError::Invalid(format!("bad snapshot id {id:?}")));
    }
    Ok(id)
}

/// MO2's backup suffix `YYYY_MM_DD_hh_mm_ss`.
fn mo2_stamp(name: &str) -> Option<(&'static str, &str)> {
    let (base, stamp) = name.rsplit_once(".txt.")?;
    let ok = stamp.len() == 19
        && stamp.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 4 | 7 | 10 | 13 | 16) {
                b == b'_'
            } else {
                b.is_ascii_digit()
            }
        });
    let base = base.to_ascii_lowercase();
    let kind = match base.as_str() {
        "modlist" => "modlist",
        "plugins" => "plugins",
        "loadorder" => "loadorder",
        _ => return None,
    };
    ok.then_some((kind, stamp))
}

impl Store {
    /// `data_dir` is the instance's `.striptease` folder.
    pub fn new(data_dir: &Path) -> Self {
        Self {
            data_dir: data_dir.to_path_buf(),
        }
    }

    fn profile_root(&self, profile: &str) -> Result<PathBuf> {
        Ok(self
            .data_dir
            .join("snapshots")
            .join(profile_folder(profile)?))
    }

    fn snapshot_dir(&self, profile: &str, id: &str) -> Result<PathBuf> {
        Ok(self.profile_root(profile)?.join(check_id(id)?))
    }

    /// Takes a snapshot of a profile folder. `layouts` and `rules` come from the caller
    /// (it knows the separators and holds the current rules).
    #[allow(clippy::too_many_arguments)]
    pub fn capture(
        &self,
        profile_dir: &Path,
        profile: &str,
        kind: SnapshotKind,
        name: &str,
        note: &str,
        change_set: Option<i64>,
        layouts: Option<BTreeMap<String, SepRecord>>,
        rules: Option<RuleSet>,
    ) -> Result<Snapshot> {
        let root = self.profile_root(profile)?;
        let created_at = now_ms();
        let mut id = created_at.to_string();
        let mut n = 1;
        while root.join(&id).exists() {
            id = format!("{created_at}-{n}");
            n += 1;
        }
        let dir = root.join(&id);
        let files_dir = dir.join("files");
        fs::create_dir_all(&files_dir).map_err(io(&files_dir))?;

        let mut files = Vec::new();
        let mut candidates: Vec<String> = LIST_FILES.iter().map(|s| s.to_string()).collect();
        if let Ok(rd) = fs::read_dir(profile_dir) {
            let mut inis: Vec<String> = rd
                .flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| n.to_lowercase().ends_with(".ini"))
                .collect();
            inis.sort();
            candidates.extend(inis);
        }
        for f in candidates {
            let src = profile_dir.join(&f);
            if src.is_file() {
                let dst = files_dir.join(&f);
                fs::copy(&src, &dst).map_err(io(&src))?;
                files.push(f);
            }
        }
        let modlist = read_text(&profile_dir.join("modlist.txt"));
        let plugins = read_text(&profile_dir.join("plugins.txt"));
        let loadorder = read_text(&profile_dir.join("loadorder.txt"));
        let snap = Snapshot {
            format: FORMAT,
            id,
            kind,
            name: name.trim().to_string(),
            note: note.to_string(),
            profile: profile.to_string(),
            created_at,
            change_set,
            lists: Lists {
                mods: modlist.as_deref().map(mods_from_modlist),
                plugins: plugins_from_files(plugins.as_deref(), loadorder.as_deref()),
            },
            layouts,
            rules,
            files,
            origin: None,
        };
        self.write(&snap)?;
        Ok(snap)
    }

    fn write(&self, snap: &Snapshot) -> Result<()> {
        let dir = self.snapshot_dir(&snap.profile, &snap.id)?;
        fs::create_dir_all(&dir).map_err(io(&dir))?;
        let path = dir.join(MANIFEST);
        write_atomic(&path, &serde_json::to_vec_pretty(snap)?).map_err(io(&path))
    }

    /// Our own snapshots of a profile, newest first. Unreadable ones are skipped.
    fn snapshots(&self, profile: &str) -> Result<Vec<Snapshot>> {
        let root = self.profile_root(profile)?;
        let Ok(rd) = fs::read_dir(&root) else {
            return Ok(Vec::new());
        };
        let mut out: Vec<Snapshot> = rd
            .flatten()
            .filter_map(|e| {
                let b = fs::read(e.path().join(MANIFEST)).ok()?;
                serde_json::from_slice::<Snapshot>(&b).ok()
            })
            .collect();
        out.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(b.id.cmp(&a.id)));
        Ok(out)
    }

    pub fn snapshot(&self, profile: &str, id: &str) -> Result<Snapshot> {
        let path = self.snapshot_dir(profile, id)?.join(MANIFEST);
        let b = fs::read(&path).map_err(io(&path))?;
        Ok(serde_json::from_slice(&b)?)
    }

    /// The copied file of a snapshot.
    pub fn file(&self, snap: &Snapshot, name: &str) -> Result<PathBuf> {
        if !snap.files.iter().any(|f| f == name) {
            return Err(ChangeError::Invalid(format!(
                "{name} is not in the snapshot"
            )));
        }
        Ok(self
            .snapshot_dir(&snap.profile, &snap.id)?
            .join("files")
            .join(name))
    }

    fn kept_path(&self, snap: &Snapshot, n: usize) -> Result<PathBuf> {
        Ok(self
            .snapshot_dir(&snap.profile, &snap.id)?
            .join("edited")
            .join(n.to_string()))
    }

    /// Keeps the contents of a file the change set is about to edit, as number `n`.
    pub fn keep(&self, snap: &Snapshot, n: usize, contents: &[u8]) -> Result<()> {
        let path = self.kept_path(snap, n)?;
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir).map_err(io(dir))?;
        }
        write_atomic(&path, contents).map_err(io(&path))
    }

    /// What [`Store::keep`] stored as number `n`.
    pub fn kept(&self, snap: &Snapshot, n: usize) -> Result<Vec<u8>> {
        let path = self.kept_path(snap, n)?;
        fs::read(&path).map_err(io(&path))
    }

    /// Changes name and note of an own snapshot.
    pub fn edit(&self, profile: &str, id: &str, name: &str, note: &str) -> Result<Snapshot> {
        let mut snap = self.snapshot(profile, id)?;
        if !name.trim().is_empty() {
            snap.name = name.trim().to_string();
        }
        snap.note = note.to_string();
        self.write(&snap)?;
        Ok(snap)
    }

    /// Moves an own snapshot into `.striptease/trash/snapshots/` (never deleted).
    pub fn remove(&self, profile: &str, id: &str) -> Result<()> {
        let dir = self.snapshot_dir(profile, id)?;
        let trash = self
            .data_dir
            .join("trash")
            .join("snapshots")
            .join(profile_folder(profile)?);
        fs::create_dir_all(&trash).map_err(io(&trash))?;
        let dst = trash.join(format!("{id}-{}", now_ms()));
        fs::rename(&dir, &dst).map_err(io(&dir))
    }

    /// Removes old automatic snapshots: everything younger than [`KEEP_AUTO_DAYS`] and
    /// the newest [`KEEP_AUTO`] stay. Returns how many were removed. The ones a pending
    /// undo still needs (`keep`) are never removed.
    pub fn cleanup(&self, profile: &str, keep: &HashSet<String>) -> Result<usize> {
        let cutoff = now_ms() - KEEP_AUTO_DAYS * 86_400_000;
        let mut removed = 0;
        let autos: Vec<Snapshot> = self
            .snapshots(profile)?
            .into_iter()
            .filter(|s| s.kind.is_automatic())
            .collect();
        for s in autos.iter().skip(KEEP_AUTO) {
            if s.created_at < cutoff && !keep.contains(&s.id) {
                let dir = self.snapshot_dir(profile, &s.id)?;
                fs::remove_dir_all(&dir).map_err(io(&dir))?;
                removed += 1;
            }
        }
        Ok(removed)
    }

    fn info(snap: &Snapshot) -> BackupInfo {
        let (mods, mods_active) = count(&snap.lists.mods);
        let (plugins, plugins_active) = count(&snap.lists.plugins);
        BackupInfo {
            id: format!("snap:{}", snap.id),
            source: BackupSource::Snapshot,
            kind: Some(snap.kind),
            name: snap.name.clone(),
            note: snap.note.clone(),
            created_at: snap.created_at,
            change_set: snap.change_set,
            mods,
            mods_active,
            plugins,
            plugins_active,
            has_layout: snap.layouts.is_some(),
            has_rules: snap.rules.is_some(),
            has_inis: snap
                .files
                .iter()
                .any(|f| f.to_lowercase().ends_with(".ini")),
            editable: true,
        }
    }

    /// Every backup of a profile from all sources, newest first.
    pub fn list(&self, profile_dir: &Path, profile: &str) -> Result<Vec<BackupInfo>> {
        let own = self.snapshots(profile)?;
        let imported: HashSet<String> = own.iter().filter_map(|s| s.origin.clone()).collect();
        let mut out: Vec<BackupInfo> = own.iter().map(Self::info).collect();
        for s in self.native(profile_dir)? {
            out.push(Self::foreign_info(&s, BackupSource::Mo2));
        }
        for s in self.session(profile)? {
            out.push(Self::foreign_info(&s, BackupSource::Session));
        }
        for s in mo2_improved(profile_dir, profile) {
            if !imported.contains(s.origin.as_deref().unwrap_or_default()) {
                out.push(Self::foreign_info(&s, BackupSource::Mo2Improved));
            }
        }
        out.sort_by_key(|a| std::cmp::Reverse(a.created_at));
        Ok(out)
    }

    fn foreign_info(s: &Snapshot, source: BackupSource) -> BackupInfo {
        let mut info = Self::info(s);
        info.id = s.id.clone();
        info.source = source;
        info.kind = None;
        info.has_inis = false;
        info.editable = false;
        info
    }

    /// Loads any backup by its list id.
    pub fn load(&self, profile_dir: &Path, profile: &str, id: &str) -> Result<Snapshot> {
        if let Some(own) = id.strip_prefix("snap:") {
            return self.snapshot(profile, own);
        }
        let found = if id.starts_with("mo2:") {
            self.native(profile_dir)?
        } else if id.starts_with("session:") {
            self.session(profile)?
        } else if id.starts_with("mo2i:") {
            mo2_improved(profile_dir, profile)
        } else {
            Vec::new()
        };
        found
            .into_iter()
            .find(|s| s.id == id)
            .ok_or_else(|| ChangeError::Invalid(format!("no backup {id}")))
    }

    /// MO2's own backups in the profile folder, grouped by time stamp.
    fn native(&self, profile_dir: &Path) -> Result<Vec<Snapshot>> {
        let Ok(rd) = fs::read_dir(profile_dir) else {
            return Ok(Vec::new());
        };
        let mut groups: BTreeMap<String, HashMap<&'static str, PathBuf>> = BTreeMap::new();
        for e in rd.flatten() {
            let Ok(name) = e.file_name().into_string() else {
                continue;
            };
            if let Some((kind, stamp)) = mo2_stamp(&name) {
                groups
                    .entry(stamp.to_string())
                    .or_default()
                    .insert(kind, e.path());
            }
        }
        Ok(groups
            .into_iter()
            .map(|(stamp, files)| {
                let read = |k: &str| files.get(k).and_then(|p| read_text(p));
                let mods = read("modlist").as_deref().map(mods_from_modlist);
                let plugins =
                    plugins_from_files(read("plugins").as_deref(), read("loadorder").as_deref());
                let what = match (mods.is_some(), plugins.is_some()) {
                    (true, true) => "mod and plugin list",
                    (true, false) => "mod list",
                    _ => "plugin list",
                };
                let created_at = files.values().map(|p| mtime_ms(p)).max().unwrap_or(0);
                Snapshot {
                    format: FORMAT,
                    id: format!("mo2:{stamp}"),
                    kind: SnapshotKind::Backup,
                    name: format!(
                        "MO2 backup ({what}), {}",
                        stamp
                            .replacen('_', "-", 2)
                            .replacen('_', " ", 1)
                            .replace('_', ":")
                    ),
                    note: String::new(),
                    profile: String::new(),
                    created_at,
                    change_set: None,
                    lists: Lists { mods, plugins },
                    layouts: None,
                    rules: None,
                    files: Vec::new(),
                    origin: None,
                }
            })
            .collect())
    }

    /// The editor's once-per-session backups: each `modlist.txt.<ms>` is one entry, each
    /// `plugins.txt.<ms>` another (with the `loadorder.txt` written right after it).
    fn session(&self, profile: &str) -> Result<Vec<Snapshot>> {
        let dir = self.data_dir.join("backups").join(profile_folder(profile)?);
        let Ok(rd) = fs::read_dir(&dir) else {
            return Ok(Vec::new());
        };
        let mut by_kind: HashMap<String, Vec<(i64, PathBuf)>> = HashMap::new();
        for e in rd.flatten() {
            let Ok(name) = e.file_name().into_string() else {
                continue;
            };
            if let Some((base, ms)) = name.rsplit_once(".txt.")
                && let Ok(ms) = ms.parse::<i64>()
            {
                by_kind
                    .entry(base.to_string())
                    .or_default()
                    .push((ms, e.path()));
            }
        }
        let mut out = Vec::new();
        let snap = |id: String, ms: i64, what: &str, lists: Lists| Snapshot {
            format: FORMAT,
            id,
            kind: SnapshotKind::Backup,
            name: format!("Editor backup ({what})"),
            note: String::new(),
            profile: profile.to_string(),
            created_at: ms,
            change_set: None,
            lists,
            layouts: None,
            rules: None,
            files: Vec::new(),
            origin: None,
        };
        for (ms, path) in by_kind.get("modlist").into_iter().flatten() {
            let Some(text) = read_text(path) else {
                continue;
            };
            out.push(snap(
                format!("session:modlist.txt.{ms}"),
                *ms,
                "mod list",
                Lists {
                    mods: Some(mods_from_modlist(&text)),
                    plugins: None,
                },
            ));
        }
        let loadorders = by_kind.get("loadorder").cloned().unwrap_or_default();
        for (ms, path) in by_kind.get("plugins").into_iter().flatten() {
            let lo = loadorders
                .iter()
                .filter(|(m, _)| (m - ms).abs() <= 2000)
                .min_by_key(|(m, _)| (m - ms).abs())
                .and_then(|(_, p)| read_text(p));
            out.push(snap(
                format!("session:plugins.txt.{ms}"),
                *ms,
                "plugin list",
                Lists {
                    mods: None,
                    plugins: plugins_from_files(read_text(path).as_deref(), lo.as_deref()),
                },
            ));
        }
        Ok(out)
    }

    fn state_path(&self, profile: &str) -> Result<PathBuf> {
        Ok(self.profile_root(profile)?.join(STATE))
    }

    /// How many MO2 Improved snapshots to offer for the one-time import: the pending
    /// ones, or 0 once the offer was answered.
    pub fn mo2_improved_offer(&self, profile_dir: &Path, profile: &str) -> Result<usize> {
        if self.mo2_improved_offered(profile) {
            return Ok(0);
        }
        Ok(self.mo2_improved_pending(profile_dir, profile)?.len())
    }

    /// Whether the MO2 Improved import was offered for this profile already.
    fn mo2_improved_offered(&self, profile: &str) -> bool {
        self.state_path(profile)
            .ok()
            .and_then(|p| fs::read(p).ok())
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
            .and_then(|v| v.get("offeredMo2Improved").and_then(|x| x.as_bool()))
            .unwrap_or(false)
    }

    fn set_offered(&self, profile: &str) -> Result<()> {
        let path = self.state_path(profile)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(io(parent))?;
        }
        write_atomic(&path, br#"{"offeredMo2Improved": true}"#).map_err(io(&path))
    }

    /// MO2 Improved snapshots of a profile that are not imported yet.
    fn mo2_improved_pending(&self, profile_dir: &Path, profile: &str) -> Result<Vec<Snapshot>> {
        let imported: HashSet<String> = self
            .snapshots(profile)?
            .into_iter()
            .filter_map(|s| s.origin)
            .collect();
        Ok(mo2_improved(profile_dir, profile)
            .into_iter()
            .filter(|s| !imported.contains(s.origin.as_deref().unwrap_or_default()))
            .collect())
    }

    /// Answers the one-time offer: with `accept`, every pending MO2 Improved snapshot
    /// becomes an own snapshot (kind `Imported`). MO2 Improved's files are only read.
    /// Returns the number imported.
    pub fn import_mo2_improved(
        &self,
        profile_dir: &Path,
        profile: &str,
        accept: bool,
    ) -> Result<usize> {
        let mut n = 0;
        if accept {
            for mut s in self.mo2_improved_pending(profile_dir, profile)? {
                let root = self.profile_root(profile)?;
                let mut id = s.created_at.to_string();
                let mut k = 1;
                while root.join(&id).exists() {
                    id = format!("{}-{k}", s.created_at);
                    k += 1;
                }
                s.id = id;
                s.kind = SnapshotKind::Imported;
                s.profile = profile.to_string();
                self.write(&s)?;
                n += 1;
            }
        }
        self.set_offered(profile)?;
        Ok(n)
    }
}

/// Reads `<profile>/mo2_improved_snapshots/*.json`: `{name, note, created, source, mods:
/// [[name, active]], plugins: [[name, active]]}`, mods lowest priority first.
fn mo2_improved(profile_dir: &Path, profile: &str) -> Vec<Snapshot> {
    #[derive(Deserialize)]
    struct File {
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        note: Option<String>,
        #[serde(default)]
        created: Option<String>,
        #[serde(default)]
        mods: Option<Vec<(String, bool)>>,
        #[serde(default)]
        plugins: Option<Vec<(String, bool)>>,
    }
    let dir = profile_dir.join("mo2_improved_snapshots");
    let Ok(rd) = fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in rd.flatten() {
        let Ok(file_name) = e.file_name().into_string() else {
            continue;
        };
        if !file_name.to_lowercase().ends_with(".json") {
            continue;
        }
        let Some(f) = fs::read(e.path())
            .ok()
            .and_then(|b| serde_json::from_slice::<File>(&b).ok())
        else {
            continue;
        };
        let to_items =
            |v: Vec<(String, bool)>| v.into_iter().map(|(n, a)| Item::new(n, a)).collect();
        let created_at = f
            .created
            .as_deref()
            .and_then(parse_iso_local)
            .unwrap_or_else(|| mtime_ms(&e.path()));
        let stem = file_name[..file_name.len() - 5].to_string();
        out.push(Snapshot {
            format: FORMAT,
            id: format!("mo2i:{file_name}"),
            kind: SnapshotKind::Backup,
            name: f.name.filter(|n| !n.is_empty()).unwrap_or(stem),
            note: f.note.unwrap_or_default(),
            profile: profile.to_string(),
            created_at,
            change_set: None,
            lists: Lists {
                mods: f.mods.map(to_items),
                plugins: f.plugins.map(to_items),
            },
            layouts: None,
            rules: None,
            files: Vec::new(),
            origin: Some(format!("mo2i:{file_name}")),
        });
    }
    out
}

/// `YYYY-MM-DDTHH:MM:SS` (MO2 Improved writes local time without zone) as milliseconds,
/// read as UTC: close enough for sorting and display.
fn parse_iso_local(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 {
        return None;
    }
    let num = |r: std::ops::Range<usize>| s.get(r)?.parse::<i64>().ok();
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hh, mm, ss) = (num(11..13)?, num(14..16)?, num(17..19)?);
    // Days from civil (Howard Hinnant).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + hh) * 60 + mm) * 60_000 + ss * 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("st-snap-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn plugin_lists_from_files() {
        let p = plugins_from_files(
            Some("# x\r\n*a.esp\r\nb.esp\r\n"),
            Some("Skyrim.esm\r\nb.esp\r\na.esp\r\n"),
        )
        .unwrap();
        assert_eq!(
            p,
            vec![
                Item::new("Skyrim.esm", true),
                Item::new("b.esp", false),
                Item::new("a.esp", true)
            ]
        );
        assert!(plugins_from_files(None, None).is_none());
    }

    #[test]
    fn capture_list_edit_remove_and_sources() {
        let root = tmp("store");
        let data = root.join(".striptease");
        let prof = root.join("profiles").join("Default");
        fs::create_dir_all(&prof).unwrap();
        fs::write(
            prof.join("modlist.txt"),
            "# h\r\n+B\r\n-A\r\n*DLC: Dawnguard\r\n",
        )
        .unwrap();
        fs::write(prof.join("plugins.txt"), "*b.esp\r\n").unwrap();
        fs::write(prof.join("loadorder.txt"), "Skyrim.esm\r\nb.esp\r\n").unwrap();
        fs::write(prof.join("skyrim.ini"), "[General]\r\n").unwrap();
        // MO2's own backups and an editor backup.
        fs::write(prof.join("modlist.txt.2024_12_17_18_07_24"), "+A\r\n").unwrap();
        fs::write(prof.join("plugins.txt.2024_12_17_18_07_24"), "*b.esp\r\n").unwrap();
        fs::create_dir_all(data.join("backups/Default")).unwrap();
        fs::write(data.join("backups/Default/plugins.txt.1000"), "b.esp\r\n").unwrap();
        fs::write(
            data.join("backups/Default/loadorder.txt.1001"),
            "Skyrim.esm\r\nb.esp\r\n",
        )
        .unwrap();
        // MO2 Improved snapshot.
        fs::create_dir_all(prof.join("mo2_improved_snapshots")).unwrap();
        fs::write(
            prof.join("mo2_improved_snapshots/20241217_180724_000001.json"),
            r#"{"name": "Before ENB", "note": "n", "created": "2024-12-17T18:07:24", "source": "user",
                "mods": [["A", true], ["B", false]], "plugins": null}"#,
        )
        .unwrap();

        let store = Store::new(&data);
        let mut layouts = BTreeMap::new();
        layouts.insert(
            "UI_separator".to_string(),
            SepRecord {
                depth: 1,
                last: None,
                group: false,
            },
        );
        let snap = store
            .capture(
                &prof,
                "Default",
                SnapshotKind::Backup,
                " Mine ",
                "note",
                None,
                Some(layouts),
                Some(RuleSet::default()),
            )
            .unwrap();
        assert_eq!(snap.name, "Mine");
        assert_eq!(
            snap.lists.mods.as_ref().unwrap(),
            &vec![
                Item::new("DLC: Dawnguard", true),
                Item::new("A", false),
                Item::new("B", true)
            ]
        );
        assert!(snap.files.contains(&"skyrim.ini".to_string()));
        assert!(store.file(&snap, "skyrim.ini").unwrap().is_file());
        assert!(store.file(&snap, "../x").is_err());

        let list = store.list(&prof, "Default").unwrap();
        let sources: Vec<BackupSource> = list.iter().map(|b| b.source).collect();
        assert!(sources.contains(&BackupSource::Snapshot));
        assert!(sources.contains(&BackupSource::Mo2));
        assert!(sources.contains(&BackupSource::Session));
        assert!(sources.contains(&BackupSource::Mo2Improved));
        let mo2 = list.iter().find(|b| b.source == BackupSource::Mo2).unwrap();
        assert_eq!(
            mo2.name,
            "MO2 backup (mod and plugin list), 2024-12-17 18:07:24"
        );
        let loaded = store.load(&prof, "Default", &mo2.id).unwrap();
        assert_eq!(loaded.lists.mods.unwrap(), vec![Item::new("A", true)]);
        let sess = store
            .load(&prof, "Default", "session:plugins.txt.1000")
            .unwrap();
        assert_eq!(
            sess.lists.plugins.unwrap(),
            vec![Item::new("Skyrim.esm", true), Item::new("b.esp", false)]
        );

        // Import MO2 Improved once; it then shows as an own snapshot.
        assert_eq!(store.mo2_improved_offer(&prof, "Default").unwrap(), 1);
        assert_eq!(
            store.import_mo2_improved(&prof, "Default", true).unwrap(),
            1
        );
        assert_eq!(store.mo2_improved_offer(&prof, "Default").unwrap(), 0);
        let list = store.list(&prof, "Default").unwrap();
        assert!(!list.iter().any(|b| b.source == BackupSource::Mo2Improved));
        let imp = list
            .iter()
            .find(|b| b.kind == Some(SnapshotKind::Imported))
            .unwrap();
        assert_eq!(imp.name, "Before ENB");

        let edited = store
            .edit("Default", &snap.id, "Renamed", "new note")
            .unwrap();
        assert_eq!(edited.name, "Renamed");
        store.remove("Default", &snap.id).unwrap();
        assert!(store.snapshot("Default", &snap.id).is_err());
        assert!(
            data.join("trash/snapshots/Default")
                .read_dir()
                .unwrap()
                .next()
                .is_some()
        );
        assert!(store.snapshot("Default", "../../etc").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn iso_and_cleanup() {
        assert_eq!(parse_iso_local("1970-01-02T00:00:01"), Some(86_401_000));
        assert_eq!(
            crate::rules::date(parse_iso_local("2024-12-17T18:07:24").unwrap()),
            "2024-12-17"
        );
        let root = tmp("cleanup");
        let prof = root.join("p");
        fs::create_dir_all(&prof).unwrap();
        fs::write(prof.join("modlist.txt"), "+A\r\n").unwrap();
        let store = Store::new(&root.join(".striptease"));
        for _ in 0..(KEEP_AUTO + 3) {
            store
                .capture(
                    &prof,
                    "P",
                    SnapshotKind::Auto,
                    "auto",
                    "",
                    Some(1),
                    None,
                    None,
                )
                .unwrap();
        }
        // All are young: nothing goes.
        assert_eq!(store.cleanup("P", &HashSet::new()).unwrap(), 0);
        // Age three of them.
        for s in store.snapshots("P").unwrap().iter().rev().take(3) {
            let mut s = s.clone();
            s.created_at = 0;
            store.write(&s).unwrap();
        }
        assert_eq!(store.cleanup("P", &HashSet::new()).unwrap(), 3);
        let _ = fs::remove_dir_all(&root);
    }
}

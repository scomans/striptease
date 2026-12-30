//! Tool runs: preparation, result collection, applying and reverting.
//!
//! Every run of an external tool gets its own folder
//! `<instance>/.striptease/tool-runs/<id>/`:
//! - `upper/`: the overlay's upper layer for this run (Linux), or usvfs' create target
//!   (Windows). Everything the tool writes into `Data` lands here, separate from the
//!   overwrite folder, so the result can be inspected before it is merged.
//! - `output/`: output folder of tools that write outside `Data` (DynDOLOD, TexGen, xLODGen).
//! - `backup/`: originals of files the run replaced or removed.
//! - `logs/`: copies of the tool's log (only what this run added), and [`CONSOLE_LOG`]: the
//!   output of a tool that runs without the deployment.
//! - `run.json`: the [`RunRecord`].
//!
//! Applying follows MO2's behavior: changed files go back into the mod that provided them
//! (usvfs writes there in place), new files go to the executable's output mod or the
//! overwrite folder, files of the game's own `Data` folder are never touched (their
//! changed copies go to the overwrite folder). Deletions are only reported.

use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Error;
use crate::command::Invocation;

pub const RUNS_DIR: &str = "tool-runs";
/// What a console program printed, in the run's `logs/`.
pub const CONSOLE_LOG: &str = "console.log";
/// Runs kept per instance (older ones are removed with their backups).
pub const KEEP_RUNS: usize = 30;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RunStatus {
    /// Prepared, not started yet.
    Prepared,
    Running,
    /// Finished; files collected, not applied yet (e.g. MO2 was open).
    Finished,
    Applied,
    Reverted,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Change {
    New,
    Modified,
    Deleted,
}

/// Who provided a path of `Data` before the run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Provider {
    Mod {
        name: String,
        dir: PathBuf,
    },
    Overwrite {
        dir: PathBuf,
    },
    /// The game's own `Data` folder.
    Game,
}

/// One file the run wrote (or deleted).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileResult {
    /// Path relative to `Data` (or to the output folder).
    pub path: String,
    pub change: Change,
    pub size: u64,
    /// Mod that provided the file before (`"overwrite"`, `"game"`, or a mod name).
    pub origin: Option<String>,
    /// Where it goes / went: a mod name or `"overwrite"`; `None` = not applied.
    pub destination: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AppliedKind {
    /// A file that did not exist before.
    Added,
    /// A file that replaced an original (kept in `backup`).
    Replaced,
    /// An original that was removed (kept in `backup`).
    Removed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    pub kind: AppliedKind,
    pub path: PathBuf,
    pub backup: Option<PathBuf>,
}

/// New part of a log file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LogExcerpt {
    pub name: String,
    /// Copy inside the run folder.
    pub path: PathBuf,
    pub lines: usize,
    /// Last lines (at most [`TAIL_LINES`]).
    pub tail: Vec<String>,
}

pub const TAIL_LINES: usize = 40;

/// A log file watched during the run and its size before the run.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WatchedLog {
    pub path: PathBuf,
    pub offset: u64,
}

/// A file backed up before the run because the action changes it in place.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    /// Path relative to `Data`.
    pub rel: String,
    /// The file's real location.
    pub path: PathBuf,
    pub backup: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunRecord {
    pub id: String,
    pub tool: String,
    pub action: String,
    pub title: String,
    pub profile: String,
    pub params: Value,
    pub status: RunStatus,
    /// Who started it: `"user"` or `"ai"`.
    pub by: String,
    pub started_at: u64,
    pub finished_at: Option<u64>,
    pub exit_code: Option<i32>,
    pub invocation: Option<Invocation>,
    /// Mod that receives new files (executable's output mod / `OutputFolder` mod).
    pub output_mod: Option<String>,
    pub targets: Vec<Target>,
    pub watched_logs: Vec<WatchedLog>,
    /// Folder whose logs are watched: logs that appear there during the run count too.
    #[serde(default)]
    pub log_dir: Option<PathBuf>,
    pub files: Vec<FileResult>,
    pub logs: Vec<LogExcerpt>,
    /// Parsed result (e.g. xEdit cleaning counts).
    pub summary: Option<Value>,
    pub notes: Vec<String>,
    pub applied: Vec<Applied>,
    pub error: Option<String>,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Folder of all runs of an instance (`<instance>/.striptease/tool-runs`).
pub fn runs_root(striptease_dir: &Path) -> PathBuf {
    striptease_dir.join(RUNS_DIR)
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

pub struct RunDir {
    pub dir: PathBuf,
}

impl RunDir {
    pub fn open(striptease_dir: &Path, id: &str) -> Result<Self, Error> {
        if !valid_id(id) {
            return Err(Error::Invalid(format!("invalid run id '{id}'")));
        }
        let dir = runs_root(striptease_dir).join(id);
        if !dir.join("run.json").is_file() {
            return Err(Error::Invalid(format!("no tool run '{id}'")));
        }
        Ok(RunDir { dir })
    }

    /// A new, empty run folder with a unique id.
    pub fn create(striptease_dir: &Path) -> Result<(Self, String), Error> {
        let root = runs_root(striptease_dir);
        fs::create_dir_all(&root).map_err(|e| Error::io(root.display(), e))?;
        prune(&root);
        let base = now_ms();
        for n in 0..1000u32 {
            let id = if n == 0 {
                base.to_string()
            } else {
                format!("{base}-{n}")
            };
            let dir = root.join(&id);
            if fs::create_dir(&dir).is_ok() {
                for sub in ["upper", "output", "backup", "logs"] {
                    fs::create_dir_all(dir.join(sub)).map_err(|e| Error::io(sub, e))?;
                }
                return Ok((RunDir { dir }, id));
            }
        }
        Err(Error::Invalid("could not create a run folder".into()))
    }

    pub fn upper(&self) -> PathBuf {
        self.dir.join("upper")
    }
    pub fn output(&self) -> PathBuf {
        self.dir.join("output")
    }
    pub fn backup(&self) -> PathBuf {
        self.dir.join("backup")
    }
    pub fn logs(&self) -> PathBuf {
        self.dir.join("logs")
    }

    pub fn console_log(&self) -> PathBuf {
        self.logs().join(CONSOLE_LOG)
    }
    /// The console output so far (empty when there is none).
    pub fn console_text(&self) -> String {
        fs::read(self.console_log())
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default()
    }

    pub fn load(&self) -> Result<RunRecord, Error> {
        let p = self.dir.join("run.json");
        let text = fs::read_to_string(&p).map_err(|e| Error::io(p.display(), e))?;
        serde_json::from_str(&text).map_err(|e| Error::Invalid(format!("{}: {e}", p.display())))
    }

    pub fn save(&self, r: &RunRecord) -> Result<(), Error> {
        let p = self.dir.join("run.json");
        let text = serde_json::to_vec_pretty(r).map_err(|e| Error::Invalid(e.to_string()))?;
        striptease_core::fsutil::write_atomic(&p, &text).map_err(|e| Error::io(p.display(), e))
    }

    /// Copies a file that the action changes in place into `backup/targets/<rel>`.
    pub fn back_up_target(&self, rel: &str, path: &Path) -> Result<Target, Error> {
        let backup = self.backup().join("targets").join(safe_rel(rel)?);
        if let Some(p) = backup.parent() {
            fs::create_dir_all(p).map_err(|e| Error::io(p.display(), e))?;
        }
        fs::copy(path, &backup).map_err(|e| Error::io(path.display(), e))?;
        Ok(Target {
            rel: rel.to_string(),
            path: path.to_path_buf(),
            backup,
        })
    }
}

/// Removes the oldest runs beyond [`KEEP_RUNS`].
fn prune(root: &Path) {
    let Ok(rd) = fs::read_dir(root) else { return };
    let mut ids: Vec<(String, PathBuf)> = rd
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
        .collect();
    // Ids start with a millisecond timestamp.
    ids.sort_by_key(|(id, _)| {
        id.split('-')
            .next()
            .and_then(|n| n.parse::<u64>().ok())
            .unwrap_or(0)
    });
    let excess = ids.len().saturating_sub(KEEP_RUNS - 1);
    for (_, p) in ids.into_iter().take(excess) {
        let _ = fs::remove_dir_all(p);
    }
}

/// All runs, newest first.
pub fn list_runs(striptease_dir: &Path, limit: usize) -> Vec<RunRecord> {
    let root = runs_root(striptease_dir);
    let Ok(rd) = fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut out: Vec<RunRecord> = rd
        .flatten()
        .filter_map(|e| RunDir { dir: e.path() }.load().ok())
        .collect();
    out.sort_by_key(|r| std::cmp::Reverse(r.started_at));
    out.truncate(limit);
    out
}

/// Rejects absolute paths and `..` in a relative path.
pub fn safe_rel(rel: &str) -> Result<PathBuf, Error> {
    let p = Path::new(rel);
    if rel.is_empty()
        || p.is_absolute()
        || rel.starts_with(['/', '\\'])
        || p.components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err(Error::Invalid(format!("invalid path '{rel}'")));
    }
    Ok(p.to_path_buf())
}

// ----- watching logs ----------------------------------------------------------------------

/// Log files in `dir` (`*.log`, `*_log.txt`) and their current sizes, so only what the run
/// adds is read afterwards.
pub fn watch_logs(dir: &Path) -> Vec<WatchedLog> {
    let Ok(rd) = fs::read_dir(dir) else {
        return Vec::new();
    };
    rd.flatten()
        .filter(|e| is_log_name(&e.file_name().to_string_lossy()))
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            m.is_file().then(|| WatchedLog {
                path: e.path(),
                offset: m.len(),
            })
        })
        .collect()
}

pub fn is_log_name(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    l.ends_with(".log") || l.ends_with("_log.txt") || l.ends_with("log.txt")
}

/// Reads what was added to a log since `offset` (all of it if the file shrank).
fn read_new(path: &Path, offset: u64) -> Option<String> {
    let mut f = fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    let start = if len >= offset { offset } else { 0 };
    f.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    f.take(64 << 20).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn excerpt(run: &RunDir, name: &str, text: &str) -> Option<LogExcerpt> {
    if text.trim().is_empty() {
        return None;
    }
    let copy = run.logs().join(name);
    let _ = fs::write(&copy, text);
    let lines: Vec<&str> = text.lines().collect();
    Some(LogExcerpt {
        name: name.to_string(),
        path: copy,
        lines: lines.len(),
        tail: lines[lines.len().saturating_sub(TAIL_LINES)..]
            .iter()
            .map(|s| s.to_string())
            .collect(),
    })
}

// ----- collecting -------------------------------------------------------------------------

#[cfg(unix)]
fn is_whiteout(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    meta.file_type().is_char_device() && meta.rdev() == 0
}

#[cfg(not(unix))]
fn is_whiteout(_meta: &fs::Metadata) -> bool {
    false
}

/// Files below `root` as `/`-separated relative paths, with whiteout flag and size.
fn walk(root: &Path) -> Vec<(String, bool, u64)> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            let rel = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            let Ok(meta) = fs::symlink_metadata(e.path()) else {
                continue;
            };
            if meta.is_dir() {
                stack.push((e.path(), rel));
            } else if is_whiteout(&meta) {
                out.push((rel, true, 0));
            } else {
                out.push((rel, false, meta.len()));
            }
        }
    }
    out.sort();
    out
}

fn origin_label(p: &Provider) -> String {
    match p {
        Provider::Mod { name, .. } => name.clone(),
        Provider::Overwrite { .. } => "overwrite".into(),
        Provider::Game => "game".into(),
    }
}

/// After the program exited: classifies the files of `upper/` and `output/`, reads the
/// new log lines and checks the backed-up targets (on Windows they change in place).
/// `provider` tells who provided a `Data` path before the run.
pub fn collect(run: &RunDir, rec: &mut RunRecord, provider: &dyn Fn(&str) -> Option<Provider>) {
    rec.files.clear();
    rec.logs.clear();
    for (rel, whiteout, size) in walk(&run.upper()) {
        let prov = provider(&rel);
        let change = if whiteout {
            Change::Deleted
        } else if prov.is_some() {
            Change::Modified
        } else {
            Change::New
        };
        if change == Change::Deleted && prov.is_none() {
            // Deleting a file the tool created itself: nothing to report.
            continue;
        }
        rec.files.push(FileResult {
            path: rel,
            change,
            size,
            origin: prov.as_ref().map(origin_label),
            destination: None,
        });
    }
    for (rel, whiteout, size) in walk(&run.output()) {
        if whiteout {
            continue;
        }
        rec.files.push(FileResult {
            path: rel,
            change: Change::New,
            size,
            origin: None,
            destination: rec.output_mod.clone(),
        });
    }
    // Targets changed in place (usvfs) instead of in the upper folder.
    for t in &rec.targets {
        let in_upper = rec
            .files
            .iter()
            .any(|f| f.path.eq_ignore_ascii_case(&t.rel));
        if !in_upper && files_differ(&t.path, &t.backup) {
            let prov = provider(&t.rel);
            rec.files.push(FileResult {
                path: t.rel.clone(),
                change: Change::Modified,
                size: fs::metadata(&t.path).map(|m| m.len()).unwrap_or(0),
                origin: prov.as_ref().map(origin_label),
                // Already in place.
                destination: prov.as_ref().map(origin_label),
            });
        }
    }
    // Logs: the watched ones (outside the overlay) and logs the tool wrote into Data.
    let mut logs = Vec::new();
    logs.extend(excerpt(run, CONSOLE_LOG, &run.console_text()));
    for w in &rec.watched_logs {
        let name = w
            .path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if let Some(text) = read_new(&w.path, w.offset)
            && let Some(x) = excerpt(run, &name, &text)
        {
            logs.push(x);
        }
    }
    // Logs the tool created during the run (e.g. the first xEdit run writes a new one).
    if let Some(dir) = &rec.log_dir {
        for w in watch_logs(dir) {
            if rec.watched_logs.iter().any(|o| o.path == w.path) {
                continue;
            }
            let name = w
                .path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            if let Some(text) = read_new(&w.path, 0)
                && let Some(x) = excerpt(run, &name, &text)
            {
                logs.push(x);
            }
        }
    }
    for f in &rec.files {
        let name = f.path.rsplit('/').next().unwrap_or(&f.path).to_string();
        if f.change != Change::Deleted
            && is_log_name(&name)
            && !logs.iter().any(|l: &LogExcerpt| l.name == name)
        {
            let base = if rec.output_mod.is_some() && f.destination == rec.output_mod {
                run.output()
            } else {
                run.upper()
            };
            if let Some(text) = read_new(&base.join(&f.path), 0)
                && let Some(x) = excerpt(run, &name, &text)
            {
                logs.push(x);
            }
        }
    }
    rec.logs = logs;
}

fn files_differ(a: &Path, b: &Path) -> bool {
    match (fs::read(a), fs::read(b)) {
        (Ok(x), Ok(y)) => x != y,
        _ => true,
    }
}

// ----- xEdit logs -------------------------------------------------------------------------

/// Counts in an xEdit Quick Auto Clean log.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanSummary {
    pub plugin: String,
    /// Identical-to-master records removed.
    pub itm_removed: u32,
    /// Deleted references undeleted and disabled.
    pub udr_fixed: u32,
    pub skipped: u32,
    /// Deleted navmeshes (xEdit cannot fix them; needs manual work).
    pub deleted_navmeshes: u32,
    pub errors: Vec<String>,
    /// The plugin was saved (something was cleaned).
    pub saved: bool,
}

/// Parses the part of an xEdit log written by one Quick Auto Clean run.
pub fn parse_clean_log(plugin: &str, log: &str) -> CleanSummary {
    let mut s = CleanSummary {
        plugin: plugin.to_string(),
        ..Default::default()
    };
    for line in log.lines() {
        // Lines may start with a "[00:01] " timestamp.
        let l = match line.trim_start().strip_prefix('[') {
            Some(rest) => rest.split_once(']').map(|(_, r)| r).unwrap_or(rest),
            None => line,
        }
        .trim();
        let lower = l.to_ascii_lowercase();
        if lower.starts_with("removing:") {
            s.itm_removed += 1;
        } else if lower.starts_with("undeleting:") {
            s.udr_fixed += 1;
        } else if lower.starts_with("skipping:") {
            s.skipped += 1;
        } else if lower.starts_with("saving:") {
            s.saved = true;
        } else if lower.contains("deleted navmesh") || lower.contains("deleted navm") {
            s.deleted_navmeshes += lower
                .split(|c: char| !c.is_ascii_digit())
                .find_map(|n| n.parse::<u32>().ok())
                .unwrap_or(1);
        } else if (lower.starts_with("error") || lower.contains("exception")) && s.errors.len() < 20
        {
            s.errors.push(l.to_string());
        }
    }
    s
}

// ----- applying ---------------------------------------------------------------------------

/// Where files of a run go.
pub struct Destinations<'a> {
    pub overwrite_dir: &'a Path,
    /// Folder of the mod that receives new files instead of the overwrite folder.
    pub output_mod: Option<(&'a str, &'a Path)>,
}

fn move_file(src: &Path, dst: &Path) -> Result<(), Error> {
    if let Some(p) = dst.parent() {
        fs::create_dir_all(p).map_err(|e| Error::io(p.display(), e))?;
    }
    if fs::rename(src, dst).is_err() {
        fs::copy(src, dst).map_err(|e| Error::io(src.display(), e))?;
        fs::remove_file(src).map_err(|e| Error::io(src.display(), e))?;
    }
    Ok(())
}

/// Puts a file at `dst`; an existing file there is moved to `backup_root/<label>/<rel>`.
fn place(
    run: &RunDir,
    src: &Path,
    dst: &Path,
    label: &str,
    rel: &str,
    applied: &mut Vec<Applied>,
) -> Result<(), Error> {
    if dst.is_file() {
        let backup = run.backup().join(label).join(safe_rel(rel)?);
        // A target backed up before the run already holds the original.
        move_file(dst, &backup)?;
        move_file(src, dst)?;
        applied.push(Applied {
            kind: AppliedKind::Replaced,
            path: dst.to_path_buf(),
            backup: Some(backup),
        });
    } else {
        move_file(src, dst)?;
        applied.push(Applied {
            kind: AppliedKind::Added,
            path: dst.to_path_buf(),
            backup: None,
        });
    }
    Ok(())
}

/// Moves the collected files to their destinations and records everything needed to
/// revert. Files whose destination is already set and that are not in the run folder
/// (changed in place on Windows) only get their backup recorded.
pub fn apply(
    run: &RunDir,
    rec: &mut RunRecord,
    dest: &Destinations<'_>,
    provider: &dyn Fn(&str) -> Option<Provider>,
) -> Result<(), Error> {
    if rec.status == RunStatus::Applied {
        return Err(Error::Invalid("the run was already applied".into()));
    }
    let mut applied = Vec::new();
    let mut files = std::mem::take(&mut rec.files);
    let result = (|| -> Result<(), Error> {
        for f in files.iter_mut() {
            let rel = safe_rel(&f.path)?;
            if f.change == Change::Deleted {
                continue;
            }
            // Output folder of LOD tools: into the output mod.
            if rec.output_mod.is_some() && f.destination == rec.output_mod && f.origin.is_none() {
                let src = run.output().join(&rel);
                if src.is_file() {
                    let (name, dir) = dest
                        .output_mod
                        .ok_or_else(|| Error::Invalid("the output mod folder is missing".into()))?;
                    place(run, &src, &dir.join(&rel), name, &f.path, &mut applied)?;
                    continue;
                }
            }
            let src = run.upper().join(&rel);
            if !src.is_file() {
                // Changed in place: the target's backup makes it revertible.
                if let Some(t) = rec
                    .targets
                    .iter()
                    .find(|t| t.rel.eq_ignore_ascii_case(&f.path))
                {
                    applied.push(Applied {
                        kind: AppliedKind::Replaced,
                        path: t.path.clone(),
                        backup: Some(t.backup.clone()),
                    });
                }
                continue;
            }
            let (label, dst) = match provider(&f.path) {
                Some(Provider::Mod { name, dir }) => (name.clone(), dir.join(&rel)),
                Some(Provider::Overwrite { dir }) => ("overwrite".into(), dir.join(&rel)),
                Some(Provider::Game) | None => match dest.output_mod {
                    Some((name, dir)) => (name.to_string(), dir.join(&rel)),
                    None => ("overwrite".into(), dest.overwrite_dir.join(&rel)),
                },
            };
            place(run, &src, &dst, &label, &f.path, &mut applied)?;
            f.destination = Some(label);
        }
        Ok(())
    })();
    rec.files = files;
    rec.applied.extend(applied);
    match result {
        Ok(()) => {
            rec.status = RunStatus::Applied;
            Ok(())
        }
        Err(e) => {
            rec.error = Some(format!("applying stopped: {e}"));
            Err(e)
        }
    }
}

/// Undoes an applied run: added files move into `reverted/`, originals come back.
pub fn revert(run: &RunDir, rec: &mut RunRecord) -> Result<(), Error> {
    if rec.status != RunStatus::Applied {
        return Err(Error::Invalid("only applied runs can be reverted".into()));
    }
    if rec.applied.is_empty() {
        return Err(Error::Invalid(
            "this run changed its output mod itself; there is nothing to put back".into(),
        ));
    }
    let parked = run.dir.join("reverted");
    for (n, a) in rec.applied.iter().enumerate().rev() {
        match a.kind {
            AppliedKind::Added | AppliedKind::Replaced => {
                if a.path.is_file() {
                    let name = a
                        .path
                        .file_name()
                        .map(|s| s.to_string_lossy().into_owned())
                        .unwrap_or_default();
                    move_file(&a.path, &parked.join(format!("{n}-{name}")))?;
                }
            }
            AppliedKind::Removed => {}
        }
        if let Some(b) = &a.backup
            && a.kind != AppliedKind::Added
        {
            if b.is_file() {
                // Targets keep their backup (copy); others move back.
                if rec.targets.iter().any(|t| &t.backup == b) {
                    if let Some(p) = a.path.parent() {
                        fs::create_dir_all(p).map_err(|e| Error::io(p.display(), e))?;
                    }
                    fs::copy(b, &a.path).map_err(|e| Error::io(b.display(), e))?;
                } else {
                    move_file(b, &a.path)?;
                }
            } else {
                return Err(Error::Invalid(format!(
                    "the backup {} is missing; {} was not restored",
                    b.display(),
                    a.path.display()
                )));
            }
        }
    }
    rec.status = RunStatus::Reverted;
    Ok(())
}

/// Records a file that a built-in action replaced (backup taken by the caller).
pub fn record_replaced(rec: &mut RunRecord, path: &Path, backup: &Path, rel: &str, origin: &str) {
    rec.applied.push(Applied {
        kind: AppliedKind::Replaced,
        path: path.to_path_buf(),
        backup: Some(backup.to_path_buf()),
    });
    rec.files.push(FileResult {
        path: rel.to_string(),
        change: Change::Modified,
        size: fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        origin: Some(origin.to_string()),
        destination: Some(origin.to_string()),
    });
}

/// Moves a file into the run's backup and records its removal.
pub fn remove_with_backup(
    run: &RunDir,
    rec: &mut RunRecord,
    path: &Path,
    label: &str,
    rel: &str,
) -> Result<(), Error> {
    let backup = run.backup().join(label).join(safe_rel(rel)?);
    let size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    move_file(path, &backup)?;
    rec.applied.push(Applied {
        kind: AppliedKind::Removed,
        path: path.to_path_buf(),
        backup: Some(backup),
    });
    rec.files.push(FileResult {
        path: rel.to_string(),
        change: Change::Deleted,
        size,
        origin: Some(label.to_string()),
        destination: None,
    });
    Ok(())
}

/// Records a file a built-in action created.
pub fn record_added(rec: &mut RunRecord, path: &Path, rel: &str, destination: &str) {
    rec.applied.push(Applied {
        kind: AppliedKind::Added,
        path: path.to_path_buf(),
        backup: None,
    });
    rec.files.push(FileResult {
        path: rel.to_string(),
        change: Change::New,
        size: fs::metadata(path).map(|m| m.len()).unwrap_or(0),
        origin: None,
        destination: Some(destination.to_string()),
    });
}

/// A new record for a run.
pub fn new_record(
    id: &str,
    tool: &str,
    action: &str,
    title: &str,
    profile: &str,
    params: Value,
    by: &str,
) -> RunRecord {
    RunRecord {
        id: id.to_string(),
        tool: tool.to_string(),
        action: action.to_string(),
        title: title.to_string(),
        profile: profile.to_string(),
        params,
        status: RunStatus::Prepared,
        by: by.to_string(),
        started_at: now_ms(),
        finished_at: None,
        exit_code: None,
        invocation: None,
        output_mod: None,
        targets: Vec::new(),
        watched_logs: Vec::new(),
        log_dir: None,
        files: Vec::new(),
        logs: Vec::new(),
        summary: None,
        notes: Vec::new(),
        applied: Vec::new(),
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(p: &Path, s: &str) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, s).unwrap();
    }

    #[test]
    fn parses_quick_auto_clean_logs() {
        let log = "[00:00] Background Loader: finished\n\
            [00:01] Removing: [GMST:0001] <iTest>\n\
            Removing: [REFR:0002]\n\
            Undeleting: [REFR:0003] in cell X\n\
            Skipping: [NAVM:0004]\n\
            <Warning: Plugin contains 2 deleted NavMeshes which can not be undeleted>\n\
            [00:02] Saving: Dawnguard.esm\n\
            Error: something odd\n";
        let s = parse_clean_log("Dawnguard.esm", log);
        assert_eq!(
            (s.itm_removed, s.udr_fixed, s.skipped, s.deleted_navmeshes),
            (2, 1, 1, 2)
        );
        assert!(s.saved);
        assert_eq!(s.errors, ["Error: something odd"]);
    }

    #[test]
    fn collect_apply_and_revert() {
        let tmp = tempfile::tempdir().unwrap();
        let st = tmp.path().join(".striptease");
        let mods = tmp.path().join("mods");
        let overwrite = tmp.path().join("overwrite");
        write(&mods.join("A/a.esp"), "old A");
        write(&overwrite.join("x.ini"), "old x");
        let (run, id) = RunDir::create(&st).unwrap();
        let mut rec = new_record(
            &id,
            "xedit",
            "quickAutoClean",
            "t",
            "Default",
            Value::Null,
            "user",
        );
        // The tool changed A's plugin, the overwrite file, wrote a new file and a log.
        write(&run.upper().join("a.esp"), "clean A");
        write(&run.upper().join("x.ini"), "new x");
        write(&run.upper().join("Edit Backups/a.esp.backup"), "old A");
        write(&run.upper().join("tool_log.txt"), "line 1\nline 2\n");
        let tool_dir = tmp.path().join("xedit");
        write(&tool_dir.join("SSEEdit_log.txt"), "earlier\n");
        rec.watched_logs = watch_logs(&tool_dir);
        rec.log_dir = Some(tool_dir.clone());
        write(&tool_dir.join("SSEEdit_log.txt"), "earlier\nRemoving: x\n");
        write(&tool_dir.join("Other.log"), "appeared during the run\n");
        let mods2 = mods.clone();
        let ow2 = overwrite.clone();
        let provider = move |rel: &str| match rel {
            "a.esp" => Some(Provider::Mod {
                name: "A".into(),
                dir: mods2.join("A"),
            }),
            "x.ini" => Some(Provider::Overwrite { dir: ow2.clone() }),
            _ => None,
        };
        collect(&run, &mut rec, &provider);
        let changes: Vec<_> = rec
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.change))
            .collect();
        assert_eq!(
            changes,
            [
                ("Edit Backups/a.esp.backup", Change::New),
                ("a.esp", Change::Modified),
                ("tool_log.txt", Change::New),
                ("x.ini", Change::Modified)
            ]
        );
        let names: Vec<_> = rec.logs.iter().map(|l| l.name.as_str()).collect();
        assert_eq!(names, ["SSEEdit_log.txt", "Other.log", "tool_log.txt"]);
        assert_eq!(rec.logs[0].tail, ["Removing: x"]);

        let out_mod = mods.join("Output");
        apply(
            &run,
            &mut rec,
            &Destinations {
                overwrite_dir: &overwrite,
                output_mod: Some(("Output", &out_mod)),
            },
            &provider,
        )
        .unwrap();
        assert_eq!(fs::read_to_string(mods.join("A/a.esp")).unwrap(), "clean A");
        assert_eq!(
            fs::read_to_string(overwrite.join("x.ini")).unwrap(),
            "new x"
        );
        assert!(out_mod.join("Edit Backups/a.esp.backup").is_file());
        assert_eq!(rec.status, RunStatus::Applied);
        run.save(&rec).unwrap();
        assert_eq!(list_runs(&st, 10)[0].id, id);

        let mut rec = RunDir::open(&st, &id).unwrap().load().unwrap();
        revert(&run, &mut rec).unwrap();
        assert_eq!(fs::read_to_string(mods.join("A/a.esp")).unwrap(), "old A");
        assert_eq!(
            fs::read_to_string(overwrite.join("x.ini")).unwrap(),
            "old x"
        );
        assert!(!out_mod.join("Edit Backups/a.esp.backup").exists());
        assert!(revert(&run, &mut rec).is_err());
    }

    #[test]
    fn in_place_targets_are_detected_and_reverted() {
        let tmp = tempfile::tempdir().unwrap();
        let st = tmp.path().join(".striptease");
        let plugin = tmp.path().join("mods/A/a.esp");
        write(&plugin, "dirty");
        let (run, id) = RunDir::create(&st).unwrap();
        let mut rec = new_record(
            &id,
            "xedit",
            "quickAutoClean",
            "t",
            "Default",
            Value::Null,
            "user",
        );
        rec.targets
            .push(run.back_up_target("a.esp", &plugin).unwrap());
        // usvfs: the tool wrote the plugin in place.
        fs::write(&plugin, "clean").unwrap();
        let dir = plugin.parent().unwrap().to_path_buf();
        let provider = move |_: &str| {
            Some(Provider::Mod {
                name: "A".into(),
                dir: dir.clone(),
            })
        };
        collect(&run, &mut rec, &provider);
        assert_eq!(rec.files.len(), 1);
        assert_eq!(rec.files[0].change, Change::Modified);
        let ow = tmp.path().join("overwrite");
        apply(
            &run,
            &mut rec,
            &Destinations {
                overwrite_dir: &ow,
                output_mod: None,
            },
            &provider,
        )
        .unwrap();
        assert_eq!(fs::read_to_string(&plugin).unwrap(), "clean");
        revert(&run, &mut rec).unwrap();
        assert_eq!(fs::read_to_string(&plugin).unwrap(), "dirty");
    }

    #[test]
    fn rejects_unsafe_paths_and_ids() {
        assert!(safe_rel("../x").is_err());
        assert!(safe_rel("/x").is_err());
        assert!(safe_rel("a/b.esp").is_ok());
        assert!(RunDir::open(Path::new("/tmp"), "../etc").is_err());
    }
}

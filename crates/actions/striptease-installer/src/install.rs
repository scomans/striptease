//! Installing an archive into a mod folder.
//!
//! Files are extracted into a staging folder below `.striptease/` first, then the folder
//! is moved into `mods/` (new mod), swapped with the existing one (replace: the old folder
//! goes to `.striptease/trash/`, never deleted) or merged into it (merge: files from the
//! archive replace files of the same path, everything else stays).
//!
//! What the user has hidden in the existing folder (`.mohidden`) stays hidden: the files of
//! the archive at these paths are installed hidden.
//!
//! Folder names are unified case-insensitively (`Textures/` and `textures/` from
//! different options end up in one folder), which matters on Linux.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use striptease_core::fsutil::write_atomic;
use striptease_core::qtini::IniEdit;

use crate::InstallError;
use crate::archive::Archive;
use crate::download::DownloadMeta;
use crate::hidden::HiddenPaths;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Mode {
    New,
    Replace,
    Merge,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Outcome {
    pub mod_dir: PathBuf,
    pub files: usize,
    pub bytes: u64,
    /// Where the replaced folder went (mode Replace).
    pub trashed: Option<PathBuf>,
}

fn stamp() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis())
}

/// Maps folder spellings case-insensitively to the first one seen.
#[derive(Default)]
pub struct DirCase {
    seen: HashMap<String, String>,
}

impl DirCase {
    /// Learns the folder structure of an existing mod folder.
    pub(crate) fn learn_dir(&mut self, root: &Path) {
        let mut stack = vec![(root.to_path_buf(), String::new())];
        while let Some((dir, rel)) = stack.pop() {
            let Ok(rd) = fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                if e.file_type().is_ok_and(|t| t.is_dir()) {
                    let name = e.file_name().to_string_lossy().into_owned();
                    let r = if rel.is_empty() {
                        name
                    } else {
                        format!("{rel}/{name}")
                    };
                    self.seen
                        .entry(r.to_lowercase())
                        .or_insert_with(|| r.clone());
                    stack.push((e.path(), r));
                }
            }
        }
    }

    /// Rewrites the folder part of `path` to the known spellings.
    pub fn apply(&mut self, path: &str) -> String {
        let Some((dir, file)) = path.rsplit_once('/') else {
            return path.to_string();
        };
        let mut out = String::new();
        for part in dir.split('/') {
            let candidate = if out.is_empty() {
                part.to_string()
            } else {
                format!("{out}/{part}")
            };
            out = self
                .seen
                .entry(candidate.to_lowercase())
                .or_insert(candidate)
                .clone();
        }
        format!("{out}/{file}")
    }
}

/// Moves `src` into `dst`, merging folders and replacing files.
pub fn move_merge(src: &Path, dst: &Path) -> std::io::Result<()> {
    if src.is_dir() {
        if !dst.exists() && fs::rename(src, dst).is_ok() {
            return Ok(());
        }
        fs::create_dir_all(dst)?;
        for e in fs::read_dir(src)? {
            let e = e?;
            move_merge(&e.path(), &dst.join(e.file_name()))?;
        }
        fs::remove_dir(src)
    } else {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)?;
        }
        if dst.is_dir() {
            fs::remove_dir_all(dst)?;
        }
        if fs::rename(src, dst).is_err() {
            fs::copy(src, dst)?;
            fs::remove_file(src)?;
        }
        Ok(())
    }
}

/// Where a mod goes in the trash folder: `<name>-<second>`, the next free second if the mod
/// has just been there.
pub fn trash_place(trash: &Path, name: &str) -> PathBuf {
    let mut second = stamp() / 1000;
    loop {
        let p = trash.join(format!("{name}-{second}"));
        if !p.exists() {
            return p;
        }
        second += 1;
    }
}

/// Paths of a mod folder that must survive a replace (MO2's metadata).
const KEEP_ON_REPLACE: &[&str] = &["meta.ini"];

pub struct Request<'a> {
    pub archive: &'a Archive,
    /// Mod-relative destination → archive entry index.
    pub files: Vec<(String, usize)>,
    pub mods_dir: &'a Path,
    pub name: &'a str,
    pub mode: Mode,
    /// `.striptease/` of the instance (staging and trash live there).
    pub data_dir: &'a Path,
}

pub fn install(req: Request<'_>) -> Result<Outcome, InstallError> {
    let target = req.mods_dir.join(req.name);
    let exists = target.exists();
    if req.mode == Mode::New && exists {
        return Err(InstallError::Exists(req.name.to_string()));
    }
    let hidden = HiddenPaths::of_mod(&target);
    let mut case = DirCase::default();
    if req.mode == Mode::Merge && exists {
        case.learn_dir(&target);
    }
    let staging_root = req.data_dir.join("install-tmp");
    let staging = staging_root.join(format!("{}-{}", stamp(), std::process::id()));
    fs::create_dir_all(&staging).map_err(InstallError::io(&staging))?;
    // Entry → destinations (one entry may be installed to several places).
    let mut targets: HashMap<usize, Vec<PathBuf>> = HashMap::new();
    let mut seen: HashMap<String, ()> = HashMap::new();
    for (dest, entry) in &req.files {
        let dest = case.apply(&hidden.apply(dest));
        if seen.insert(dest.to_lowercase(), ()).is_some() {
            continue;
        }
        targets.entry(*entry).or_default().push(staging.join(&dest));
    }
    let list: Vec<(usize, Vec<PathBuf>)> = targets.into_iter().collect();
    let files = list.iter().map(|(_, d)| d.len()).sum();
    let bytes = match req.archive.extract(&list) {
        Ok(b) => b,
        Err(e) => {
            let _ = fs::remove_dir_all(&staging);
            return Err(e);
        }
    };
    let mut trashed = None;
    let result = (|| -> Result<(), InstallError> {
        match (req.mode, exists) {
            (Mode::Merge, true) => {
                for e in fs::read_dir(&staging).map_err(InstallError::io(&staging))? {
                    let e = e.map_err(InstallError::io(&staging))?;
                    move_merge(&e.path(), &target.join(e.file_name()))
                        .map_err(InstallError::io(&target))?;
                }
                let _ = fs::remove_dir(&staging);
            }
            (Mode::Replace, true) => {
                let trash = req.data_dir.join("trash").join("mods");
                fs::create_dir_all(&trash).map_err(InstallError::io(&trash))?;
                let old = trash_place(&trash, req.name);
                fs::rename(&target, &old).map_err(InstallError::io(&target))?;
                for k in KEEP_ON_REPLACE {
                    if old.join(k).is_file() && !staging.join(k).exists() {
                        let _ = fs::copy(old.join(k), staging.join(k));
                    }
                }
                move_merge(&staging, &target).map_err(InstallError::io(&target))?;
                trashed = Some(old);
            }
            _ => {
                move_merge(&staging, &target).map_err(InstallError::io(&target))?;
            }
        }
        Ok(())
    })();
    if let Err(e) = result {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }
    let _ = fs::remove_dir(&staging_root);
    Ok(Outcome {
        mod_dir: target,
        files,
        bytes,
        trashed,
    })
}

/// Nexus category → MO2 category (`nexuscatmap.dat`: `mo2Id|name|nexusId`).
pub fn nexus_category_map(instance_root: &Path) -> HashMap<u32, u32> {
    fs::read_to_string(instance_root.join("nexuscatmap.dat"))
        .map(|t| {
            t.lines()
                .filter_map(|l| {
                    let f: Vec<&str> = l.trim_end_matches('\r').split('|').collect();
                    Some((
                        f.last()?.trim().parse().ok()?,
                        f.first()?.trim().parse().ok()?,
                    ))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Writes or updates `meta.ini` of an installed mod like MO2 does after an install.
pub fn write_meta(
    mod_dir: &Path,
    archive_file: &str,
    meta: Option<&DownloadMeta>,
    game_name: &str,
    category: Option<u32>,
) -> Result<(), InstallError> {
    let path = mod_dir.join("meta.ini");
    let old = fs::read(&path)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    let fresh = old.trim().is_empty();
    let mut e = IniEdit::new(if fresh { "[General]\r\n" } else { &old });
    let g = |e: &mut IniEdit, k: &str, v: &str| {
        e.set("General", k, v);
    };
    let game = meta
        .map(|m| m.game_name.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(game_name);
    g(&mut e, "gameName", game);
    g(&mut e, "installationFile", archive_file);
    if let Some(m) = meta {
        g(&mut e, "modid", &m.mod_id.to_string());
        if !m.version.is_empty() {
            g(&mut e, "version", &m.version);
        }
        // `url` stays as it is: the download's url is an expiring CDN link.
        if !m.repository.is_empty() {
            g(&mut e, "repository", &m.repository);
        }
        if m.mod_id > 0 && m.file_id > 0 {
            e.set_array(
                "installedFiles",
                &[vec![
                    ("modid".to_string(), m.mod_id.to_string()),
                    ("fileid".to_string(), m.file_id.to_string()),
                ]],
            );
        }
    } else if fresh {
        g(&mut e, "modid", "0");
        g(&mut e, "version", "");
    }
    if fresh {
        g(&mut e, "newestVersion", "");
        e.set_raw(
            "General",
            "category",
            &format!("\"{},\"", category.unwrap_or(0)),
        );
    }
    if fresh && meta.is_none_or(|m| m.mod_id <= 0 || m.file_id <= 0) {
        e.set_raw("installedFiles", "size", "0");
    }
    let text = e.finish();
    write_atomic(&path, text.as_bytes()).map_err(InstallError::io(&path))
}

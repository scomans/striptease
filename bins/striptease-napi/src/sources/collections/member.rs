//! Installing one mod of a collection the way the curator has it: the recorded installer
//! choices, the exact files, or simply everything, then the collection's patches.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use rayon::prelude::*;
use striptease_collections::{Member, patch};
use striptease_core::ModMeta;
use striptease_core::fsutil::{join_case_insensitive, write_atomic};
use striptease_fomod::{Record, evaluate, record};
use striptease_installer::{Archive, Layout, Mode, plan};
use striptease_knowledge::Knowledge;
use striptease_nexus::transfer::md5_file;

use crate::data::safe_join;
use crate::install::{Placement, TreeContext, file_key, load_package, place, plan_layout};
use crate::{Session, err};

/// Where the files of a mod are.
pub(super) enum Located {
    Archive(PathBuf),
    /// A folder in the collection's own archive.
    Folder(String),
}

pub(super) struct Job<'a> {
    pub member: &'a Member,
    pub at: &'a Located,
    /// The collection's archive.
    pub collection: &'a Path,
    pub name: &'a str,
    pub mode: Mode,
    /// Whether other mods are still to come: an installer that looks for them has to wait.
    pub others_missing: bool,
}

pub(super) enum Failure {
    /// Its installer looks for files of other mods.
    Later,
    Open(String),
}

impl From<napi::Error> for Failure {
    fn from(e: napi::Error) -> Self {
        Failure::Open(e.reason.clone())
    }
}

fn open(e: impl std::fmt::Display) -> Failure {
    Failure::Open(e.to_string())
}

/// Paths in a manifest use either slash.
fn slashes(path: &str) -> String {
    path.replace('\\', "/")
}

/// Installs the mod. Returns what the user should know about it.
pub(super) fn install(s: &Session, job: &Job<'_>) -> Result<String, Failure> {
    let m = job.member;
    let path = match job.at {
        Located::Archive(p) => p.as_path(),
        Located::Folder(_) => job.collection,
    };
    let archive = Archive::open(path).map_err(open)?;
    let mut notes = Vec::new();
    let put = |files, fomod| {
        place(
            s,
            Placement {
                archive: &archive,
                files,
                name: job.name,
                mode: job.mode,
                fomod,
            },
        )
    };
    // Its paths are those of the curator's mod folder, whose place is the game folder then.
    let placed = |files: Files| -> Files {
        if m.for_game_folder() {
            let to = |(path, i): (String, usize)| (plan::game_path(&path), i);
            files.into_iter().map(to).collect()
        } else {
            files
        }
    };
    let layout = archive.layout();
    if let Located::Folder(root) = job.at {
        put(placed(plan::simple(&archive, root)), None)?;
    } else if !m.hashes.is_empty() {
        let (files, missing) = exact_files(s, &archive, m)?;
        if missing > 0 {
            notes.push(format!(
                "{missing} of the curator's files are not in the archive"
            ));
        }
        put(placed(files), None)?;
    } else {
        match &layout {
            Layout::Fomod { .. } => {
                let (pkg, _) = load_package(&archive, &layout, m.name.as_str()).map_err(open)?;
                let uses_files = String::from_utf8_lossy(&pkg.raw_config)
                    .to_lowercase()
                    .replace('\0', "")
                    .contains("filedependency");
                if uses_files && job.others_missing {
                    return Err(Failure::Later);
                }
                let cfg = &pkg.config;
                let chosen = record::from_collection(&m.choices);
                if chosen.is_none() && !cfg.steps.is_empty() {
                    return Err(open(
                        "its installer has questions, and the collection does not say what the curator chose",
                    ));
                }
                let chosen = chosen.unwrap_or_default();
                let gone = chosen.unknown_options(cfg);
                if !gone.is_empty() {
                    return Err(open(format!(
                        "its installer no longer has what the curator chose: {}",
                        gone.join(", ")
                    )));
                }
                let ctx = TreeContext::new(s, Some(job.name));
                let eval = evaluate(cfg, &ctx, &chosen.choices(cfg));
                let (files, missing) = pkg.plan(&eval, &ctx);
                let files = placed(files);
                if !missing.is_empty() {
                    notes.push(format!(
                        "the installer names files the archive lacks: {}",
                        missing.join(", ")
                    ));
                }
                let r = Record {
                    source: chosen.source,
                    version: pkg.version(),
                    archive: path
                        .file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                    files: files.iter().map(|(d, _)| d.clone()).collect(),
                    ..Record::from_eval(cfg, &eval)
                };
                put(files, Some((&r, &pkg)))?;
            }
            Layout::Bain { .. } => {
                return Err(open(
                    "the archive has several packages, and the collection does not say which the curator chose",
                ));
            }
            Layout::Empty => return Err(open("the archive is empty")),
            _ => {
                if matches!(layout, Layout::Unknown { .. }) {
                    notes.push("the archive's layout is unusual: check the mod's files".into());
                }
                let files = plan_layout(&archive, &layout)?;
                // Otherwise the archive itself has shown where its files belong.
                let unclear = matches!(layout, Layout::Unknown { .. });
                put(if unclear { placed(files) } else { files }, None)?;
            }
        }
    }
    let dir = s.profile.instance.mod_path(job.name);
    notes.extend(apply_patches(&dir, m, job.collection));
    Ok(notes.join("; "))
}

/// A folder for unpacked files that goes when done.
struct Scratch(PathBuf);

impl Scratch {
    fn new(s: &Session) -> std::io::Result<Self> {
        let dir = s
            .profile
            .instance
            .data_dir()
            .join("install-tmp")
            .join(format!("check-{}", std::process::id()));
        fs::create_dir_all(&dir)?;
        Ok(Scratch(dir))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

type Files = Vec<(String, usize)>;

/// Finds the curator's files in the archive by their content. Returns also how many are not
/// there.
fn exact_files(s: &Session, archive: &Archive, m: &Member) -> Result<(Files, usize), Failure> {
    let scratch = Scratch::new(s).map_err(open)?;
    let targets: Vec<(usize, Vec<PathBuf>)> = archive
        .files()
        .map(|(i, _)| (i, vec![scratch.0.join(i.to_string())]))
        .collect();
    archive.extract(&targets).map_err(open)?;
    let hashes: HashMap<String, usize> = targets
        .par_iter()
        .filter_map(|(i, to)| Some((md5_file(&to[0]).ok()?, *i)))
        .collect();
    let mut files = Files::new();
    for h in &m.hashes {
        let to = slashes(&h.path);
        safe_join(Path::new(""), &to).map_err(|_| open(format!("invalid path: {to}")))?;
        if let Some(&i) = hashes.get(&h.md5.to_lowercase()) {
            files.push((to, i));
        }
    }
    let missing = m.hashes.len() - files.len();
    if files.is_empty() {
        return Err(open("none of the curator's files are in the archive"));
    }
    Ok((files, missing))
}

/// Applies the collection's patches to the installed files. Returns those that did not work.
fn apply_patches(dir: &Path, m: &Member, collection: &Path) -> Vec<String> {
    if m.patches.is_empty() {
        return Vec::new();
    }
    let archive = match Archive::open(collection) {
        Ok(a) => a,
        Err(e) => return vec![format!("not patched: {e}")],
    };
    let entries: HashMap<String, usize> = archive
        .files()
        .map(|(i, e)| (e.path.to_lowercase(), i))
        .collect();
    let entry = |file: &str| {
        let path = format!("patches/{}/{file}.diff", m.name).to_lowercase();
        entries.get(&path).copied()
    };
    let wanted: Vec<usize> = m
        .patches
        .keys()
        .filter_map(|f| entry(&slashes(f)))
        .collect();
    let diffs = archive.read(&wanted).unwrap_or_default();
    let one = |file: &str, crc: &str| -> Result<(), String> {
        let diff = entry(file)
            .and_then(|i| diffs.get(&i))
            .ok_or("the collection does not have the patch")?;
        safe_join(dir, file)?;
        // Files for the game folder are in `Root/` here.
        let in_game = plan::game_path(file);
        let places = if m.for_game_folder() {
            [in_game.as_str(), file]
        } else {
            [file, in_game.as_str()]
        };
        let (at, path) = places
            .into_iter()
            .map(|p| (p, join_case_insensitive(dir, p)))
            .find(|(_, p)| p.is_file())
            .ok_or("the mod does not have the file")?;
        let old = fs::read(&path).map_err(|e| e.to_string())?;
        let is = plan::crc_of(dir, &at.to_lowercase());
        if is.is_none() || is != u32::from_str_radix(crc, 16).ok() {
            return Err("it is another version than the patch is for".into());
        }
        let new = patch::apply(&old, diff).map_err(|e| e.to_string())?;
        write_atomic(&path, &new).map_err(|e| e.to_string())
    };
    m.patches
        .iter()
        .filter_map(|(file, crc)| {
            let file = slashes(file);
            let e = one(&file, crc).err()?;
            Some(format!("{file} is not patched: {e}"))
        })
        .collect()
}

/// How a mod is installed: its file and its installer choices. `None` if it is gone.
pub(super) fn setup(s: &Session, kb: &Knowledge, name: &str) -> Option<String> {
    let dir = s.profile.instance.mod_path(name);
    if !dir.is_dir() {
        return None;
    }
    let file = ModMeta::read(&dir).unwrap_or_default().installation_file;
    let choices = kb
        .mod_record(name)
        .ok()
        .and_then(|r| r.fomod)
        .map(|f| f.selection["steps"].to_string())
        .unwrap_or_default();
    Some(format!("{}|{choices}", file_key(&file)))
}

/// Unpacks a bundled archive next to the collection's own. `Ok(None)`: it is a folder there.
pub(super) fn bundled(
    collection: &Path,
    to: &Path,
    member: &Member,
) -> napi::Result<Option<Located>> {
    let archive = Archive::open(collection).map_err(err)?;
    let inside = format!("bundled/{}", slashes(&member.source.file_expression));
    if let Some((i, _)) = archive
        .files()
        .find(|(_, e)| e.path.eq_ignore_ascii_case(&inside))
    {
        let name = inside.rsplit('/').next().unwrap_or_default();
        let file = safe_join(to, name).map_err(err)?;
        archive.extract(&[(i, vec![file.clone()])]).map_err(err)?;
        return Ok(Some(Located::Archive(file)));
    }
    let below = format!("{}/", inside.to_lowercase());
    let is_folder = archive
        .files()
        .any(|(_, e)| e.path.to_lowercase().starts_with(&below));
    Ok(is_folder.then_some(Located::Folder(inside)))
}

/// Finds a file the user downloaded by hand: by size first, then by content.
pub(super) fn by_content(sizes: &[(u64, PathBuf)], m: &Member) -> Option<PathBuf> {
    let src = &m.source;
    if src.md5.is_empty() {
        return None;
    }
    sizes
        .iter()
        .filter(|(size, _)| src.file_size == 0 || *size == src.file_size)
        .find(|(_, p)| md5_file(p).is_ok_and(|h| h.eq_ignore_ascii_case(&src.md5)))
        .map(|(_, p)| p.clone())
}

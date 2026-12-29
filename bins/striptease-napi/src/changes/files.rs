//! The `editFile` change set operation: configuration files (INI, JSON, …) of mods, the
//! overwrite folder and the profile, and the read access the AI needs to propose edits.
//!
//! Edits are exact text replacements, worked out again when the set is applied: a file that
//! changed in between is either still edited as shown or the whole set fails. Snapshots only
//! cover the profile folder, so for other files applying keeps the old contents with the
//! snapshot and records them (`undo`). Undoing leaves alone what was changed since.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use striptease_changes::ops::{Operation, Part};
use striptease_changes::snapshot::{Snapshot, Store};
use striptease_changes::textfile::{self, TextFile, is_config_path};
use striptease_core::fsutil::{join_case_insensitive, write_atomic};
use striptease_core::{EntryState, Instance};
use striptease_tree::ROOT;

use crate::analysis::annotate;
use crate::data::{safe_join, walk_rel};
use crate::edit::{check_writable, commit, list_new_mod, new_mod_folder, trash_mods};
use crate::{Job, Json, Session, err, session};

/// Name of the overwrite folder where a mod name is expected (as in the file tree).
const OVERWRITE: &str = "Overwrite";

/// A folder with configuration files.
#[derive(Clone, PartialEq, Eq)]
enum Place {
    Profile,
    Overwrite,
    Mod(String),
    /// Created when the set is applied.
    NewMod(String),
}

impl Place {
    fn existing(s: &Session, name: Option<&str>) -> napi::Result<Place> {
        let Some(name) = name else {
            let p = &s.profile;
            if !p.instance.profile_settings(&p.profile).local_settings {
                return Err(err(
                    "this profile has no INI files of its own: it uses the game's in My Games, which the app does not change",
                ));
            }
            return Ok(Place::Profile);
        };
        if name.eq_ignore_ascii_case(OVERWRITE) {
            return Ok(Place::Overwrite);
        }
        let m = s
            .profile
            .mods
            .iter()
            .find(|m| m.name == name)
            .ok_or_else(|| err(format!("no mod named \"{name}\"")))?;
        if m.is_separator || m.state == EntryState::Unmanaged {
            return Err(err(format!("\"{name}\" has no folder with files")));
        }
        Ok(Place::Mod(m.name.clone()))
    }

    /// Where `saveTo` points: a mod that exists, or a new one.
    fn output(s: &Session, name: &str) -> napi::Result<Place> {
        let known = |m: &striptease_index::ModRow| m.name.eq_ignore_ascii_case(name);
        if name.eq_ignore_ascii_case(OVERWRITE) || s.profile.mods.iter().any(known) {
            return Place::existing(s, Some(name));
        }
        crate::edit::check_new_mod(s, name)?;
        Ok(Place::NewMod(name.to_string()))
    }

    fn name(&self) -> Option<&str> {
        match self {
            Place::Profile => None,
            Place::Overwrite => Some(OVERWRITE),
            Place::Mod(n) | Place::NewMod(n) => Some(n),
        }
    }

    fn root(&self, s: &Session) -> PathBuf {
        let inst = &s.profile.instance;
        match self {
            Place::Profile => inst.profile_dir(&s.profile.profile),
            Place::Overwrite => inst.overwrite_dir.clone(),
            Place::Mod(n) | Place::NewMod(n) => inst.mod_path(n),
        }
    }
}

/// `rel` in `root` with the spelling of the folders that exist already.
fn locate(root: &Path, rel: &str) -> napi::Result<PathBuf> {
    safe_join(root, rel).map_err(err)?;
    let hit = join_case_insensitive(root, rel);
    if hit.exists() {
        return Ok(hit);
    }
    Ok(match rel.rsplit_once('/') {
        Some((dir, name)) => locate(root, dir)?.join(name),
        None => root.join(rel),
    })
}

fn read(path: &Path) -> napi::Result<Option<Vec<u8>>> {
    match fs::read(path) {
        Ok(b) => Ok(Some(b)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(err(format!("{}: {e}", path.display()))),
    }
}

fn hash(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// One file the set changes.
pub(crate) struct Edit {
    place: Place,
    /// Where the file is read from when that is not where it is written to.
    copied_from: Option<Place>,
    path: String,
    target: PathBuf,
    /// What is at `target` now.
    before: Option<Vec<u8>>,
    after: Vec<u8>,
    diff: Vec<textfile::DiffLine>,
}

fn plan_edit(s: &Session, op: &Operation) -> napi::Result<Option<Edit>> {
    let Operation::EditFile {
        mod_name,
        path,
        edits,
        content,
        save_to,
        ..
    } = op
    else {
        return Ok(None);
    };
    let fail = |e: &dyn std::fmt::Display| err(format!("{path}: {e}"));
    let source = match (mod_name, save_to) {
        // A new file that only names its target.
        (None, Some(_)) => None,
        (name, _) => Some(Place::existing(s, name.as_deref())?),
    };
    let place = match (save_to, &source) {
        (Some(name), _) => Place::output(s, name)?,
        (None, Some(p)) => p.clone(),
        (None, None) => return Err(fail(&"no mod given")),
    };
    if place == Place::Profile && !path.to_lowercase().ends_with(".ini") {
        return Err(fail(&"only the INI files of the profile can be edited"));
    }
    let target = locate(&place.root(s), path)?;
    let before = read(&target)?;
    let (old, after, copied_from) = match content {
        Some(text) => {
            if before.is_some() {
                return Err(fail(
                    &"the file exists already: give edits instead of content",
                ));
            }
            (String::new(), text.clone().into_bytes(), None)
        }
        None => {
            // A copy made by an earlier set is edited further, not replaced.
            let (from, bytes) = match (&before, source) {
                (Some(b), _) => (None, b.clone()),
                (None, Some(p)) => {
                    let at = locate(&p.root(s), path)?;
                    let bytes = read(&at)?.ok_or_else(|| {
                        fail(&format!(
                            "not in {}",
                            p.name().unwrap_or("the profile folder")
                        ))
                    })?;
                    (Some(p), bytes)
                }
                (None, None) => return Err(fail(&"no mod given")),
            };
            let file = TextFile::decode(&bytes).map_err(|e| fail(&e))?;
            let new = file.edited(edits).map_err(|e| fail(&e))?;
            (file.plain(), new.encode().map_err(|e| fail(&e))?, from)
        }
    };
    let new = TextFile::decode(&after).map_err(|e| fail(&e))?.plain();
    Ok(Some(Edit {
        diff: textfile::diff(&old, &new).map_err(|e| fail(&e))?,
        place,
        copied_from,
        path: path.clone(),
        target,
        before,
        after,
    }))
}

/// Works out the edits against the files as they are now. Edits that do not fit are errors,
/// so the proposer can fix them right away.
pub(crate) fn plan(s: &Session, ops: &[Operation]) -> napi::Result<Vec<Edit>> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for op in ops {
        let Some(e) = plan_edit(s, op)? else { continue };
        if !seen.insert(e.target.to_string_lossy().to_lowercase()) {
            return Err(err(format!(
                "{} is edited twice: put all edits of a file into one operation",
                e.path
            )));
        }
        out.push(e);
    }
    Ok(out)
}

/// Rows for the preview, each with the complete diff.
pub(crate) fn preview(edits: &[Edit]) -> Vec<Value> {
    edits
        .iter()
        .map(|e| {
            json!({
                "mod": e.place.name(),
                "newMod": matches!(e.place, Place::NewMod(_)),
                "path": e.path,
                "newFile": e.before.is_none() && e.copied_from.is_none(),
                "copiedFrom": e.copied_from.as_ref().and_then(Place::name),
                "diff": e.diff,
            })
        })
        .collect()
}

/// Enabled mods the user keeps their own configuration files in.
fn config_mods(s: &Session) -> napi::Result<Vec<String>> {
    let notes = s.shared.view()?;
    let mods = s.profile.mods.iter().filter(|m| m.origin.is_some());
    Ok(mods
        .filter(|m| notes.annotation(&m.name).is_some_and(|a| a.config_mod))
        .map(|m| m.name.clone())
        .collect())
}

/// What the user should know before approving.
pub(crate) fn warnings(
    s: &Session,
    ops: &[Operation],
    edits: &[Edit],
) -> napi::Result<Vec<String>> {
    let own = config_mods(s)?;
    let row = |p: &Place| {
        let Place::Mod(name) = p else { return None };
        s.profile.mods.iter().find(|m| m.name == *name)
    };
    let mut out = Vec::new();
    for e in edits {
        if e.before.as_ref() == Some(&e.after) {
            out.push(format!("{}: the edits change nothing", e.path));
        }
        let updated = ops.iter().any(|o| {
            matches!(o, Operation::UpdateMod { mod_name, .. } | Operation::InstallFile { mod_name, .. }
                if [Some(&e.place), e.copied_from.as_ref()].iter().flatten().any(|p| p.name() == Some(mod_name.as_str())))
        });
        if updated {
            out.push(format!(
                "{}: its mod is updated first. The preview shows the edit of the installed version; if it does not fit the new one, nothing is applied",
                e.path
            ));
        }
        if let Place::Mod(name) | Place::NewMod(name) = &e.place {
            if !own.is_empty() && !own.contains(name) {
                out.push(format!(
                    "{} is written to {name}, not to your config mod ({})",
                    e.path,
                    own.join(", ")
                ));
            }
            if e.copied_from == Some(Place::Overwrite) {
                out.push(format!(
                    "The overwrite folder always wins, so the copy of {} in {name} has no effect",
                    e.path
                ));
            }
        }
        if let (Some(to), Some(from)) = (row(&e.place), e.copied_from.as_ref().and_then(row)) {
            if to.origin.is_none() {
                out.push(format!(
                    "{} is disabled, so its copy of {} has no effect",
                    to.name, e.path
                ));
            } else if to.priority < from.priority {
                out.push(format!(
                    "{} loses to {}, so its copy of {} has no effect",
                    to.name, from.name, e.path
                ));
            }
        }
    }
    Ok(out)
}

/// Writes the edits. `undo` gets a record of each step before it is done, so a failure half
/// way can still be reverted.
pub(crate) fn apply(
    handle: u32,
    ops: &[Operation],
    store: &Store,
    snap: &Snapshot,
    undo: &mut Vec<Value>,
) -> napi::Result<()> {
    if !ops.iter().any(|o| o.part() == Part::Files) {
        return Ok(());
    }
    let first = session(handle)?;
    let shared = first.shared.clone();
    let _guard = shared.serialize_edits()?;
    let s = session(handle)?;
    check_writable(&s)?;
    let edits = plan(&s, ops)?;
    let mut entries = s.profile.entries();
    let mut touched: Vec<&str> = Vec::new();
    for (n, e) in edits.iter().enumerate() {
        if let Place::NewMod(name) = &e.place
            && !touched.contains(&name.as_str())
        {
            undo.push(json!({ "createdMod": name }));
            new_mod_folder(&s, name)?;
            entries.push(list_new_mod(&s, name)?);
            // Made for the user's settings: later edits belong there too.
            annotate(&s, name, |kb, name| kb.set_config_mod(name, true))?;
        }
        if let Place::Mod(name) | Place::NewMod(name) = &e.place
            && !touched.contains(&name.as_str())
        {
            touched.push(name);
        }
        // The snapshot has the profile's INI files.
        if e.place != Place::Profile {
            if let Some(b) = &e.before {
                store.keep(snap, n, b).map_err(err)?;
            }
            undo.push(json!({
                "mod": e.place.name(),
                "path": e.path,
                "kept": e.before.as_ref().map(|_| n),
                "written": hash(&e.after),
            }));
        }
        if let Some(dir) = e.target.parent() {
            fs::create_dir_all(dir).map_err(err)?;
        }
        write_atomic(&e.target, &e.after).map_err(|x| err(format!("{}: {x}", e.path)))?;
    }
    commit(handle, &s, entries, &touched)?;
    Ok(())
}

/// Whether a mod folder holds nothing but its `meta.ini`.
fn is_empty_mod(dir: &Path) -> bool {
    let mut files = Vec::new();
    walk_rel(dir, dir, &mut files);
    files.is_empty()
}

fn record_path(inst: &Instance, r: &Value) -> Option<PathBuf> {
    let root = match r["mod"].as_str()? {
        OVERWRITE => inst.overwrite_dir.clone(),
        name => inst.mod_path(name),
    };
    locate(&root, r["path"].as_str()?).ok()
}

/// Puts back what [`apply`] recorded. Returns the files that were changed or removed since
/// and were left alone.
pub(crate) fn revert(
    handle: u32,
    store: &Store,
    snap: &Snapshot,
    records: &[Value],
) -> napi::Result<Vec<String>> {
    if records.is_empty() {
        return Ok(Vec::new());
    }
    let first = session(handle)?;
    let shared = first.shared.clone();
    let _guard = shared.serialize_edits()?;
    let s = session(handle)?;
    check_writable(&s)?;
    let inst = &s.profile.instance;
    let mut left = Vec::new();
    let mut touched: Vec<&str> = Vec::new();
    let mut created: Vec<String> = Vec::new();
    for r in records.iter().rev() {
        if let Some(name) = r["createdMod"].as_str() {
            if is_empty_mod(&inst.mod_path(name)) {
                created.push(name.to_string());
            }
            continue;
        }
        let Some(path) = record_path(inst, r) else {
            continue;
        };
        let current = read(&path)?;
        if current.as_deref().map(hash).as_deref() != r["written"].as_str() {
            left.push(r["path"].as_str().unwrap_or_default().to_string());
            continue;
        }
        match r["kept"].as_u64() {
            Some(n) => {
                let old = store.kept(snap, n as usize).map_err(err)?;
                write_atomic(&path, &old).map_err(err)?;
            }
            None => fs::remove_file(&path).map_err(err)?,
        }
        touched.extend(r["mod"].as_str().filter(|m| *m != OVERWRITE));
    }
    commit(handle, &s, s.profile.entries(), &touched)?;
    if !created.is_empty() {
        let s = session(handle)?;
        for name in &created {
            annotate(&s, name, |kb, name| kb.set_config_mod(name, false))?;
        }
        trash_mods(handle, &s, &created)?;
    }
    Ok(left)
}

// ----- reading (MCP) -------------------------------------------------------------------------

/// Configuration files of a mod, of the overwrite folder (`Overwrite`) or, without a name, the
/// INI files of the profile (JSON `[{ path, size, usedFrom }]`). `usedFrom` names the mod
/// whose copy the game loads.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn config_files(handle: u32, mod_name: Option<String>) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let place = Place::existing(&s, mod_name.as_deref())?;
        let root = place.root(&s);
        let mut files = Vec::new();
        if place == Place::Profile {
            for e in fs::read_dir(&root).map_err(err)?.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if name.to_lowercase().ends_with(".ini") {
                    files.push((name, e.metadata().map_or(0, |m| m.len())));
                }
            }
        } else {
            walk_rel(&root, &root, &mut files);
            files.retain(|(p, _)| is_config_path(p));
        }
        files.sort_by_key(|(p, _)| p.to_lowercase());
        let tree = &s.profile.tree;
        let used_from = |path: &str| {
            let n = tree.node(ROOT).lookup(path)?;
            Some(tree.origins().name(tree.node(n).winner()?).to_string())
        };
        let rows: Vec<Value> = files
            .iter()
            .map(|(p, size)| json!({ "path": p, "size": size, "usedFrom": used_from(p) }))
            .collect();
        Ok(Json(Value::Array(rows)))
    })
}

/// Text of a configuration file (see [`config_files`]), as the edits of `editFile` match it.
#[napi(ts_return_type = "Promise<string>")]
pub fn read_config_file(
    handle: u32,
    mod_name: Option<String>,
    path: String,
) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let s = session(handle)?;
        let place = Place::existing(&s, mod_name.as_deref())?;
        if !is_config_path(&path) {
            return Err(err(format!("{path} is not a configuration file")));
        }
        let bytes = read(&locate(&place.root(&s), &path)?)?
            .ok_or_else(|| err(format!("{path} does not exist")))?;
        Ok(TextFile::decode(&bytes)
            .map_err(|e| err(format!("{path}: {e}")))?
            .plain())
    })
}

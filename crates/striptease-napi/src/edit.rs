//! Editing the mod list (PLAN Phase 4, 4.10): enable/disable, move with structure,
//! separators and groups, collapse, pins, focus mode, jump to mod, hover cards, conflict
//! files, order from another profile, layout import.
//!
//! An edit writes `modlist.txt` (atomically, after a one-time backup per session), then
//! rebuilds the profile from memory (`striptease_index::rebuild`, ~60 ms for 170,000
//! files) and installs a new [`Session`] snapshot under the same handle. Readers that
//! still hold the old snapshot finish undisturbed.
//!
//! Every write first checks the write lock: MO2 holding the instance or another app
//! process editing it makes the instance read-only.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use serde_json::{Value, json};
use striptease_core::layout::{Outline, SepLayout, qsettings_key};
use striptease_core::lock::{InstanceLock, mo2_running};
use striptease_core::qtini::QtIni;
use striptease_core::{EntryState, ModEntry};
use striptease_index::LoadedProfile;

use crate::analysis::{self, Annotations};
use crate::{Job, Json, ModRow, SESSIONS, Session, err, make_mod_rows, session};

// ----- shared state ----------------------------------------------------------------------

/// Focus mode: the selected mods and everything in conflict with them.
#[derive(Debug, Clone, Default)]
pub struct Focus {
    pub selected: HashSet<String>,
    pub members: HashSet<String>,
}

/// Session state that survives edits.
pub struct Shared {
    pub annotations: RwLock<Annotations>,
    /// Held while an analysis runs, so concurrent requests wait instead of running it
    /// twice.
    pub analyze_lock: Mutex<()>,
    /// Serializes edits of this session.
    pub edit_lock: Mutex<()>,
    /// Separator name → nesting/group settings from its `meta.ini`.
    pub layouts: RwLock<HashMap<String, SepLayout>>,
    /// Collapsed separators and groups (names), per profile in `ModOrganizer.ini`.
    pub collapsed: RwLock<HashSet<String>>,
    /// Pinned mods (names) of this profile, `.striptease/pins.json`.
    pub pins: RwLock<Vec<String>>,
    pub focus: RwLock<Option<Focus>>,
    /// `.striptease/lock`, taken on the first write.
    pub lock: Mutex<Option<InstanceLock>>,
    /// Profile files already backed up in this session.
    backed_up: Mutex<HashSet<String>>,
    /// Hover card data per mod name and folder fingerprint.
    hover: Mutex<HashMap<String, (u64, Arc<Value>)>>,
    /// Plugin order written since the analysis it is based on (edits before the next
    /// analysis build on it instead of the analysis' stale list).
    pub plugin_pending: Mutex<Option<PendingPlugins>>,
    /// Mods with a FOMOD record (installed with the wizard, reconstructed, imported or
    /// marked by hand).
    pub fomod: RwLock<HashSet<String>>,
    /// Category filter of the mod list (`Some(0)`: mods without a category).
    pub category_filter: RwLock<Option<u32>>,
}

/// See [`Shared::plugin_pending`]: the base analysis and the written order
/// (entry, is master).
pub type PendingPlugins = (
    Arc<striptease_analysis::ProfileAnalysis>,
    Vec<(striptease_core::pluginlist::PluginEntry, bool)>,
);

const COLLAPSED_KEY: &str = "MO2 Improved/collapsed/";

impl Shared {
    pub fn load(p: &LoadedProfile) -> Self {
        let layouts = p
            .mods
            .iter()
            .filter(|m| m.is_separator)
            .map(|m| {
                (
                    m.name.clone(),
                    SepLayout::read(&p.instance.mod_path(&m.name)),
                )
            })
            .collect();
        let ini = fs::read(p.instance.root.join("ModOrganizer.ini"))
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let key = qsettings_key(&format!("{COLLAPSED_KEY}{}", p.profile));
        let collapsed = QtIni::parse_filtered(&ini, |s, k| s == "PluginPersistance" && k == key)
            .get("PluginPersistance", &key)
            .map(|v| {
                v.split('\n')
                    .filter(|x| !x.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        Shared {
            annotations: RwLock::new(analysis::load_annotations(p)),
            analyze_lock: Mutex::new(()),
            edit_lock: Mutex::new(()),
            layouts: RwLock::new(layouts),
            collapsed: RwLock::new(collapsed),
            pins: RwLock::new(read_pins(&p.instance.data_dir(), &p.profile)),
            focus: RwLock::new(None),
            lock: Mutex::new(None),
            backed_up: Mutex::new(HashSet::new()),
            hover: Mutex::new(HashMap::new()),
            plugin_pending: Mutex::new(None),
            fomod: RwLock::new(crate::install::load_fomod_names(&p.instance.data_dir())),
            category_filter: RwLock::new(None),
        }
    }

    pub fn outline(&self, p: &LoadedProfile) -> Outline {
        let names: Vec<&str> = p.mods.iter().map(|m| m.name.as_str()).collect();
        let is_sep: Vec<bool> = p.mods.iter().map(|m| m.is_separator).collect();
        let layouts = self.layouts.read().unwrap_or_else(|e| e.into_inner());
        Outline::build(&names, &is_sep, |i| {
            layouts.get(names[i]).cloned().unwrap_or_default()
        })
    }
}

fn pins_path(data_dir: &Path) -> PathBuf {
    data_dir.join("pins.json")
}

fn read_pins(data_dir: &Path, profile: &str) -> Vec<String> {
    fs::read(pins_path(data_dir))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| {
            v.get("profiles")?.get(profile)?.as_array().map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
        })
        .unwrap_or_default()
}

/// Aggregates of a separator's block, shown on collapsed rows.
#[derive(Debug, Clone, Copy, Default)]
pub struct BlockStats {
    pub mods: u32,
    pub enabled: u32,
    pub updates: u32,
    /// 0 none, 1 overwrites, 2 overwritten, 3 both (most frequent among the mods).
    pub conflict: u32,
}

pub fn block_stats(p: &LoadedProfile, o: &Outline) -> Vec<BlockStats> {
    let mut out = vec![BlockStats::default(); p.mods.len()];
    for (i, b) in out.iter_mut().enumerate() {
        if !o.is_sep[i] {
            continue;
        }
        let mut kinds = [0u32; 4];
        for m in &p.mods[i + 1..o.block_end[i] as usize] {
            // Base game files (unmanaged) cannot be toggled: not part of the block's
            // counts, so a block of only those has no checkbox.
            if m.is_separator || m.state == EntryState::Unmanaged {
                continue;
            }
            b.mods += 1;
            if m.state == EntryState::Enabled {
                b.enabled += 1;
            }
            if m.meta.update_available() {
                b.updates += 1;
            }
            let k = usize::from(m.winning > 0) | (usize::from(m.losing > 0) << 1);
            kinds[k] += 1;
        }
        b.conflict = (1..4)
            .max_by_key(|&k| (kinds[k], k))
            .filter(|&k| kinds[k] > 0)
            .unwrap_or(0) as u32;
    }
    out
}

// ----- snapshots ---------------------------------------------------------------------------

static GENERATION: AtomicU64 = AtomicU64::new(1);

/// Builds a new snapshot from `old` with another profile state, carrying over filters,
/// sort orders and the (possibly older) analysis.
pub(crate) fn derive(old: &Session, profile: Arc<LoadedProfile>) -> napi::Result<Session> {
    let new = Session::new(
        profile,
        old.shared.clone(),
        GENERATION.fetch_add(1, Ordering::Relaxed),
    );
    *new.filter.write().map_err(err)? = old.filter.read().map_err(err)?.clone();
    *new.mod_sort.write().map_err(err)? = old.mod_sort.read().map_err(err)?.clone();
    *new.plugin_filter.write().map_err(err)? = old.plugin_filter.read().map_err(err)?.clone();
    *new.plugin_sort.write().map_err(err)? = old.plugin_sort.read().map_err(err)?.clone();
    *new.plugin_visible.write().map_err(err)? = old.plugin_visible.read().map_err(err)?.clone();
    if let Some(a) = old.analysis.read().map_err(err)?.clone() {
        let old_map = old.findings.read().map_err(err)?;
        let by_name: HashMap<&str, u32> = old
            .profile
            .mods
            .iter()
            .enumerate()
            .filter_map(|(i, m)| Some((m.name.as_str(), (*old_map.get(i)?)?)))
            .collect();
        *new.findings.write().map_err(err)? = new
            .profile
            .mods
            .iter()
            .map(|m| by_name.get(m.name.as_str()).copied())
            .collect();
        *new.analysis.write().map_err(err)? = Some(a);
    }
    analysis::compute_flags(&new)?;
    let (text, flags) = new.filter.read().map_err(err)?.clone();
    analysis::apply_mod_filter(&new, &text, flags)?;
    Ok(new)
}

pub(crate) fn install(handle: u32, s: Session) -> napi::Result<Arc<Session>> {
    let s = Arc::new(s);
    SESSIONS.lock().map_err(err)?.insert(handle, s.clone());
    Ok(s)
}

/// Re-applies the outline (after layout, collapse or focus changes) without touching
/// the mod list files.
/// The level the separator `name` gets in `entries` with `layouts` (its stored depth
/// is capped at its parent's level + 1).
fn effective_depth(entries: &[ModEntry], layouts: &HashMap<String, SepLayout>, name: &str) -> u32 {
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    let is_sep: Vec<bool> = entries.iter().map(|e| e.is_separator).collect();
    let o = Outline::build(&names, &is_sep, |i| {
        layouts.get(names[i]).cloned().unwrap_or_default()
    });
    names
        .iter()
        .position(|&n| n == name)
        .map_or(0, |i| o.level[i])
}

fn relayout(handle: u32, s: &Session) -> napi::Result<Arc<Session>> {
    let new = derive(s, s.profile.clone())?;
    install(handle, new)
}

// ----- write protection ----------------------------------------------------------------------

#[napi(object)]
pub struct WriteStatus {
    pub read_only: bool,
    pub reason: Option<String>,
}

pub(crate) fn check_writable(s: &Session) -> napi::Result<()> {
    if let Some(r) = mo2_running(&s.profile.instance) {
        return Err(err(r));
    }
    let mut lock = s.shared.lock.lock().map_err(err)?;
    if lock.is_none() {
        *lock = Some(InstanceLock::acquire(&s.profile.instance.data_dir()).map_err(err)?);
    }
    Ok(())
}

/// Whether the session's instance can be edited right now (for the read-only banner).
#[napi(catch_unwind)]
pub fn write_status(handle: u32) -> napi::Result<WriteStatus> {
    let s = session(handle)?;
    Ok(match check_writable(&s) {
        Ok(()) => WriteStatus {
            read_only: false,
            reason: None,
        },
        Err(e) => WriteStatus {
            read_only: true,
            reason: Some(e.reason.clone()),
        },
    })
}

/// Copies a profile file to `.striptease/backups/<profile>/` once per session (keeps the
/// 20 newest per file).
pub(crate) fn backup(s: &Session, file: &str) {
    let key = file.to_string();
    let Ok(mut done) = s.shared.backed_up.lock() else {
        return;
    };
    if !done.insert(key) {
        return;
    }
    let src = s
        .profile
        .instance
        .profile_dir(&s.profile.profile)
        .join(file);
    if !src.is_file() {
        return;
    }
    let dir = s
        .profile
        .instance
        .data_dir()
        .join("backups")
        .join(&s.profile.profile);
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let _ = fs::copy(&src, dir.join(format!("{file}.{stamp}")));
    let mut old: Vec<PathBuf> = fs::read_dir(&dir)
        .map(|it| {
            it.flatten()
                .map(|e| e.path())
                .filter(|p| {
                    p.file_name()
                        .and_then(|n| n.to_str())
                        .is_some_and(|n| n.starts_with(&format!("{file}.")))
                })
                .collect()
        })
        .unwrap_or_default();
    old.sort();
    while old.len() > 20 {
        let _ = fs::remove_file(old.remove(0));
    }
}

#[napi(object)]
pub struct EditResult {
    /// Visible rows after the edit.
    pub count: u32,
    /// Rows in the whole list.
    pub mod_count: u32,
    pub active_count: u32,
}

pub(crate) fn result(s: &Session) -> napi::Result<EditResult> {
    Ok(EditResult {
        count: s.visible.read().map_err(err)?.len() as u32,
        mod_count: s.profile.mods.len() as u32,
        active_count: s.profile.mods.iter().filter(|m| m.origin.is_some()).count() as u32,
    })
}

/// Writes the new list, rebuilds and installs the snapshot.
pub(crate) fn commit(
    handle: u32,
    s: &Session,
    entries: Vec<ModEntry>,
    refresh: &[&str],
) -> napi::Result<Arc<Session>> {
    check_writable(s)?;
    backup(s, "modlist.txt");
    s.profile
        .instance
        .write_mod_list(&s.profile.profile, &entries)
        .map_err(err)?;
    let profile = striptease_index::rebuild(&s.profile, entries, refresh);
    install(handle, derive(s, Arc::new(profile))?)
}

/// Reads `meta.ini` of the named mods again (files and list unchanged) and installs the
/// new snapshot. No write lock needed: only our own Nexus fields were written.
pub(crate) fn reload_meta(handle: u32, s: &Session, names: &[&str]) -> napi::Result<Arc<Session>> {
    let profile = striptease_index::rebuild_with(&s.profile, s.profile.entries(), &[], names);
    install(handle, derive(s, Arc::new(profile))?)
}

/// Runs an edit under the session's edit lock on the newest snapshot.
pub(crate) fn edit_job(
    handle: u32,
    f: impl FnOnce(&Arc<Session>) -> napi::Result<Arc<Session>> + Send + 'static,
) -> AsyncTask<Job<EditResult>> {
    Job::new(move || {
        let first = session(handle)?;
        let shared = first.shared.clone();
        let _guard = shared.edit_lock.lock().map_err(err)?;
        let s = session(handle)?;
        let new = f(&s)?;
        result(&new)
    })
}

// ----- moving ---------------------------------------------------------------------------------

/// Expands a selection to what moves: separators with their block, everything else
/// alone. Sorted, without duplicates.
fn expand(o: &Outline, sel: &[usize]) -> Vec<usize> {
    let mut set: Vec<usize> = sel
        .iter()
        .flat_map(|&i| if o.is_sep[i] { o.block(i) } else { i..i + 1 })
        .collect();
    set.sort_unstable();
    set.dedup();
    set
}

/// Moves `sel` (full-list indices) so it starts at `target` (an index into the list
/// before the move, `0..=len`). Separators carry their block. Targets inside a mod
/// group snap to its end; a moved separator snaps out of deeper blocks (it keeps its
/// level unless `depth` is given).
pub fn move_entries(
    entries: &[ModEntry],
    o: &Outline,
    sel: &[usize],
    mut target: usize,
    depth: Option<u32>,
) -> Vec<ModEntry> {
    let moved = expand(o, sel);
    let is_moved = |i: usize| moved.binary_search(&i).is_ok();
    let n = entries.len();
    target = target.min(n);
    let head_sep = moved.first().copied().filter(|&i| o.is_sep[i]);
    let moved_level = head_sep.map(|i| depth.unwrap_or(o.level[i]));
    for _ in 0..n {
        let mut changed = false;
        for t in 0..n {
            if !o.is_sep[t] || is_moved(t) || target <= t || target >= o.block_end[t] as usize {
                continue;
            }
            if o.is_group[t] || moved_level.is_some_and(|l| o.level[t] >= l) {
                target = o.block_end[t] as usize;
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    let before = moved.iter().filter(|&&i| i < target).count();
    let mut rest: Vec<ModEntry> = Vec::with_capacity(n);
    let mut block: Vec<ModEntry> = Vec::with_capacity(moved.len());
    for (i, e) in entries.iter().enumerate() {
        if is_moved(i) {
            block.push(e.clone());
        } else {
            rest.push(e.clone());
        }
    }
    let at = (target - before).min(rest.len());
    rest.splice(at..at, block);
    rest
}

fn indices(s: &Session, v: &[u32]) -> napi::Result<Vec<usize>> {
    v.iter()
        .map(|&i| {
            let i = i as usize;
            (i < s.profile.mods.len())
                .then_some(i)
                .ok_or_else(|| err("index out of range"))
        })
        .collect()
}

/// Enables or disables mods (full-list indices). A group or separator in the selection
/// applies to all mods of its block.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn set_mods_enabled(
    handle: u32,
    indices_: Vec<u32>,
    enabled: bool,
) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        let sel = indices(s, &indices_)?;
        let targets: HashSet<usize> = expand(&s.outline, &sel).into_iter().collect();
        let mut entries = s.profile.entries();
        for &i in &targets {
            let e = &mut entries[i];
            if e.is_separator || e.state == EntryState::Unmanaged {
                continue;
            }
            e.state = if enabled {
                EntryState::Enabled
            } else {
                EntryState::Disabled
            };
        }
        commit(handle, s, entries, &[])
    })
}

/// Moves mods to `target` (insert position in the full list before the move). With
/// `into`, the mods go to the end of that separator's block instead. `depth` sets the
/// level of a moved separator (Alt-drag).
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn move_mods(
    handle: u32,
    indices_: Vec<u32>,
    target: u32,
    into: Option<u32>,
    depth: Option<u32>,
) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        let sel = indices(s, &indices_)?;
        let o = &s.outline;
        let entries = s.profile.entries();
        let mut layouts = s.shared.layouts.read().map_err(err)?.clone();
        let mut target = target as usize;
        if let Some(sep) = into
            .map(|i| i as usize)
            .filter(|&i| i < entries.len() && o.is_sep[i])
        {
            // Append to the block; a block that ends at an explicit `last` member is
            // extended to the moved items.
            target = o.block_end[sep] as usize;
            let has_last = layouts
                .get(&entries[sep].name)
                .is_some_and(|l| l.last.is_some());
            if has_last && let Some(&last) = expand(o, &sel).last() {
                check_writable(s)?;
                let l = layouts.entry(entries[sep].name.clone()).or_default();
                l.last = Some(entries[last].name.clone());
                l.write(&s.profile.instance.mod_path(&entries[sep].name))
                    .map_err(err)?;
            }
        }
        let moved_entries = move_entries(&entries, o, &sel, target, depth);
        if let (Some(d), Some(&head)) = (depth, sel.iter().min())
            && o.is_sep[head]
        {
            check_writable(s)?;
            let name = entries[head].name.clone();
            layouts.entry(name.clone()).or_default().depth = d;
            // Store the level it really gets at its new place (deeper than its parent + 1
            // is not possible).
            let d = effective_depth(&moved_entries, &layouts, &name);
            let l = layouts.entry(name.clone()).or_default();
            l.depth = d;
            l.write(&s.profile.instance.mod_path(&name)).map_err(err)?;
        }
        *s.shared.layouts.write().map_err(err)? = layouts;
        commit(handle, s, moved_entries, &[])
    })
}

/// Creates a separator (or mod group) before `before`. With `members`, those mods move
/// right behind it and become its block (`last` = the final member).
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn create_separator(
    handle: u32,
    name: String,
    before: u32,
    members: Vec<u32>,
    group: bool,
) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let title = name.trim();
        striptease_core::profile::validate_name(title).map_err(err)?;
        let folder = format!("{title}_separator");
        let dir = s.profile.instance.mod_path(&folder);
        if dir.exists()
            || s.profile
                .mods
                .iter()
                .any(|m| m.name.eq_ignore_ascii_case(&folder))
        {
            return Err(err(format!("a mod named '{folder}' already exists")));
        }
        let sel = indices(s, &members)?;
        let mut entries = s.profile.entries();
        let o = &s.outline;
        let first = sel.iter().min().copied().unwrap_or(before as usize);
        let depth = if first < entries.len() {
            // Same level as the item it is inserted before (inside its separator).
            o.parent[first].map_or(0, |p| o.level[p as usize] + 1)
        } else {
            0
        };
        fs::create_dir_all(&dir).map_err(err)?;
        fs::write(
            dir.join("meta.ini"),
            "[General]\r\nmodid=0\r\nversion=\r\nnewestVersion=\r\ncategory=0\r\ninstallationFile=\r\n\r\n[installedFiles]\r\nsize=0\r\n",
        )
        .map_err(err)?;
        // Members in list order behind the new separator.
        let moved = expand(o, &sel);
        let member_entries: Vec<ModEntry> = moved.iter().map(|&i| entries[i].clone()).collect();
        let last = member_entries.last().map(|e| e.name.clone());
        // The block ends at the last member (groups too: they hold exactly these mods).
        let layout = SepLayout { depth, last, group };
        layout.write(&dir).map_err(err)?;
        s.shared
            .layouts
            .write()
            .map_err(err)?
            .insert(folder.clone(), layout);
        let insert_at = first.min(entries.len());
        let before_count = moved.iter().filter(|&&i| i < insert_at).count();
        let set: HashSet<usize> = moved.iter().copied().collect();
        entries = entries
            .into_iter()
            .enumerate()
            .filter(|(i, _)| !set.contains(i))
            .map(|(_, e)| e)
            .collect();
        let at = insert_at - before_count;
        let mut block = vec![ModEntry {
            name: folder.clone(),
            state: EntryState::Disabled,
            is_separator: true,
            priority: 0,
        }];
        block.extend(member_entries);
        entries.splice(at..at, block);
        if group {
            s.shared
                .collapsed
                .write()
                .map_err(err)?
                .insert(folder.clone());
            save_collapsed(s);
        }
        commit(handle, s, entries, &[])
    })
}

/// Turns a separator into a mod group or back.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn set_group(handle: u32, index: u32, group: bool) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let i = index as usize;
        let m = s
            .profile
            .mods
            .get(i)
            .ok_or_else(|| err("index out of range"))?;
        if !m.is_separator {
            return Err(err("not a separator"));
        }
        let mut layouts = s.shared.layouts.write().map_err(err)?;
        let l = layouts.entry(m.name.clone()).or_default();
        l.group = group;
        if group && l.last.is_none() {
            // A group holds the mods up to the next separator.
            let end = (i + 1..s.profile.mods.len())
                .take_while(|&j| !s.profile.mods[j].is_separator)
                .last();
            l.last = end.map(|j| s.profile.mods[j].name.clone());
        }
        l.write(&s.profile.instance.mod_path(&m.name))
            .map_err(err)?;
        drop(layouts);
        relayout(handle, s)
    })
}

/// Renames a mod or separator (folder and every profile's `modlist.txt`). For
/// separators `new_name` is the title without `_separator`.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn rename_mod(handle: u32, index: u32, new_name: String) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let i = index as usize;
        let m = s
            .profile
            .mods
            .get(i)
            .ok_or_else(|| err("index out of range"))?;
        if m.state == EntryState::Unmanaged {
            return Err(err("this entry is not a mod folder"));
        }
        let title = new_name.trim();
        striptease_core::profile::validate_name(title).map_err(err)?;
        let new = if m.is_separator {
            format!("{title}_separator")
        } else {
            title.to_string()
        };
        if new == m.name {
            return Ok(s.clone());
        }
        let inst = &s.profile.instance;
        let (from, to) = (inst.mod_path(&m.name), inst.mod_path(&new));
        let case_only = new.to_lowercase() == m.name.to_lowercase();
        if !case_only
            && (to.exists()
                || s.profile
                    .mods
                    .iter()
                    .any(|x| x.name.eq_ignore_ascii_case(&new)))
        {
            return Err(err(format!("a mod named '{new}' already exists")));
        }
        if from.exists() {
            fs::rename(&from, &to).map_err(err)?;
        } else {
            fs::create_dir_all(&to).map_err(err)?;
        }
        rename_in_other_profiles(s, &m.name, Some(&new))?;
        // References by name: layouts (`last`), collapsed, pins, focus.
        {
            let mut layouts = s.shared.layouts.write().map_err(err)?;
            if let Some(l) = layouts.remove(&m.name) {
                layouts.insert(new.clone(), l);
            }
            for (sep, l) in layouts.iter_mut() {
                if l.last.as_deref() == Some(m.name.as_str()) {
                    l.last = Some(new.clone());
                    let _ = l.write(&inst.mod_path(sep));
                }
            }
            let mut c = s.shared.collapsed.write().map_err(err)?;
            if c.remove(&m.name) {
                c.insert(new.clone());
            }
            let mut p = s.shared.pins.write().map_err(err)?;
            for x in p.iter_mut() {
                if *x == m.name {
                    x.clone_from(&new);
                }
            }
        }
        save_collapsed(s);
        save_pins(s);
        // Knowledge base records (notes, tags, archive, FOMOD choices) follow the name.
        if !m.is_separator {
            let data_dir = inst.data_dir();
            if let Ok(mut kb) = striptease_knowledge::Knowledge::open(&data_dir) {
                kb.rename_mod(&m.name, &new).map_err(err)?;
            }
            crate::install::rename_config(&data_dir, &m.name, &new);
            let mut f = s.shared.fomod.write().map_err(err)?;
            if f.remove(&m.name) {
                f.insert(new.clone());
            }
            let mut a = s.shared.annotations.write().map_err(err)?;
            if let Some(mut x) = a.remove(&m.name) {
                x.name.clone_from(&new);
                a.insert(new.clone(), x);
            }
        }
        let mut entries = s.profile.entries();
        entries[i].name.clone_from(&new);
        commit(handle, s, entries, &[new.as_str()])
    })
}

/// Rewrites (or with `None` removes) an entry in the other profiles' mod lists.
pub(crate) fn rename_in_other_profiles(
    s: &Session,
    old: &str,
    new: Option<&str>,
) -> napi::Result<()> {
    let inst = &s.profile.instance;
    for p in inst.profiles().map_err(err)? {
        if p == s.profile.profile {
            continue;
        }
        let mut list = inst.mod_list(&p).map_err(err)?;
        let before = list.len();
        match new {
            Some(n) => {
                let mut hit = false;
                for e in list.iter_mut().filter(|e| e.name == old) {
                    e.name = n.to_string();
                    hit = true;
                }
                if !hit {
                    continue;
                }
            }
            None => {
                list.retain(|e| e.name != old);
                if list.len() == before {
                    continue;
                }
            }
        }
        inst.write_mod_list(&p, &list).map_err(err)?;
    }
    Ok(())
}

/// Removes mods or separators: their folders move to `.striptease/trash/mods/` and the
/// entries leave every profile. Members of a removed separator stay (they move up a
/// level).
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn remove_mods(handle: u32, indices_: Vec<u32>) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let sel = indices(s, &indices_)?;
        let inst = &s.profile.instance;
        let trash = inst.data_dir().join("trash").join("mods");
        fs::create_dir_all(&trash).map_err(err)?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let mut removed: HashSet<String> = HashSet::new();
        for &i in &sel {
            let m = &s.profile.mods[i];
            if m.state == EntryState::Unmanaged {
                continue;
            }
            let src = inst.mod_path(&m.name);
            if src.exists() {
                let dst = trash.join(format!("{}-{stamp}", m.name));
                if fs::rename(&src, &dst).is_err() {
                    return Err(err(format!(
                        "could not move {} to the trash folder",
                        src.display()
                    )));
                }
            }
            rename_in_other_profiles(s, &m.name, None)?;
            removed.insert(m.name.clone());
        }
        s.shared
            .layouts
            .write()
            .map_err(err)?
            .retain(|k, _| !removed.contains(k));
        s.shared
            .pins
            .write()
            .map_err(err)?
            .retain(|p| !removed.contains(p));
        save_pins(s);
        let entries: Vec<ModEntry> = s
            .profile
            .entries()
            .into_iter()
            .filter(|e| !removed.contains(&e.name))
            .collect();
        commit(handle, s, entries, &[])
    })
}

/// Takes the order of another profile without changing which mods are enabled. Mods the
/// other profile does not have stay behind their current predecessor.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn order_from_profile(handle: u32, from: String) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        let other = s.profile.instance.mod_list(&from).map_err(err)?;
        let preferred: Vec<String> = other.into_iter().map(|e| e.name).collect();
        let entries = s.profile.entries();
        let current: Vec<String> = entries.iter().map(|e| e.name.clone()).collect();
        let order = merge_order(&current, &preferred, |n| n.to_string());
        let mut by_name: HashMap<String, ModEntry> =
            entries.into_iter().map(|e| (e.name.clone(), e)).collect();
        let new: Vec<ModEntry> = order
            .into_iter()
            .filter_map(|n| by_name.remove(&n))
            .collect();
        commit(handle, s, new, &[])
    })
}

/// New order of `current`: items of `preferred` (that exist in `current`) in that order;
/// the others are inserted behind their predecessor in `current` (at the front if they
/// have none). `key` normalizes names (e.g. lower case for plugins).
pub fn merge_order(
    current: &[String],
    preferred: &[String],
    key: impl Fn(&str) -> String,
) -> Vec<String> {
    let present: HashSet<String> = current.iter().map(|n| key(n)).collect();
    let mut seen = HashSet::new();
    let mut out: Vec<String> = Vec::with_capacity(current.len());
    let by_key: HashMap<String, &String> = current.iter().map(|n| (key(n), n)).collect();
    for p in preferred {
        let k = key(p);
        if present.contains(&k) && seen.insert(k.clone()) {
            out.push(by_key[&k].clone());
        }
    }
    for (i, n) in current.iter().enumerate() {
        let k = key(n);
        if seen.contains(&k) {
            continue;
        }
        let pos = (0..i)
            .rev()
            .find_map(|j| {
                let pk = key(&current[j]);
                out.iter().position(|x| key(x) == pk)
            })
            .map_or(0, |p| p + 1);
        out.insert(pos, n.clone());
        seen.insert(k);
    }
    out
}

// ----- view state: collapse, pins, focus ----------------------------------------------------

fn save_collapsed(s: &Session) {
    // Collapsing is view state: in read-only mode it stays in memory.
    if check_writable(s).is_err() {
        return;
    }
    let Ok(c) = s.shared.collapsed.read() else {
        return;
    };
    let mut names: Vec<&String> = c.iter().collect();
    names.sort();
    let value = names
        .iter()
        .map(|s| s.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let key = qsettings_key(&format!("{COLLAPSED_KEY}{}", s.profile.profile));
    let _ = s.profile.instance.edit_ini(|e| {
        if value.is_empty() {
            e.remove("PluginPersistance", &key);
        } else {
            e.set("PluginPersistance", &key, &value);
        }
    });
}

fn save_pins(s: &Session) {
    let dir = s.profile.instance.data_dir();
    let path = pins_path(&dir);
    let mut v: Value = fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_else(|| json!({ "version": 1, "profiles": {} }));
    let pins = s.shared.pins.read().map(|p| p.clone()).unwrap_or_default();
    if !v.get("profiles").is_some_and(Value::is_object) {
        v["profiles"] = json!({});
    }
    v["profiles"][&s.profile.profile] = json!(pins);
    let _ = fs::create_dir_all(&dir);
    if let Ok(text) = serde_json::to_vec_pretty(&v) {
        let _ = striptease_core::fsutil::write_atomic(&path, &text);
    }
}

/// Collapses or expands separators/groups (full-list indices). Returns the number of
/// visible rows.
#[napi(catch_unwind)]
pub fn set_collapsed(handle: u32, indices_: Vec<u32>, collapsed: bool) -> napi::Result<u32> {
    let s = session(handle)?;
    {
        let mut c = s.shared.collapsed.write().map_err(err)?;
        for i in indices(&s, &indices_)? {
            let m = &s.profile.mods[i];
            if !m.is_separator {
                continue;
            }
            if collapsed {
                c.insert(m.name.clone());
            } else {
                c.remove(&m.name);
            }
        }
    }
    save_collapsed(&s);
    let (text, flags) = s.filter.read().map_err(err)?.clone();
    analysis::apply_mod_filter(&s, &text, flags)
}

/// Collapses or expands every separator.
#[napi(catch_unwind)]
pub fn set_all_collapsed(handle: u32, collapsed: bool) -> napi::Result<u32> {
    let s = session(handle)?;
    {
        let mut c = s.shared.collapsed.write().map_err(err)?;
        if collapsed {
            c.extend(
                s.profile
                    .mods
                    .iter()
                    .filter(|m| m.is_separator)
                    .map(|m| m.name.clone()),
            );
        } else {
            c.clear();
        }
    }
    save_collapsed(&s);
    let (text, flags) = s.filter.read().map_err(err)?.clone();
    analysis::apply_mod_filter(&s, &text, flags)
}

/// Pins or unpins mods (by full-list index); returns the pinned rows.
#[napi(catch_unwind)]
pub fn set_pinned(handle: u32, indices_: Vec<u32>, pinned: bool) -> napi::Result<Vec<ModRow>> {
    let s = session(handle)?;
    {
        let mut p = s.shared.pins.write().map_err(err)?;
        for i in indices(&s, &indices_)? {
            let name = &s.profile.mods[i].name;
            let has = p.iter().any(|x| x == name);
            if pinned && !has {
                p.push(name.clone());
            } else if !pinned && has {
                p.retain(|x| x != name);
            }
        }
    }
    save_pins(&s);
    pinned_rows(handle)
}

/// MO2 Improved keeps its pins per profile in `<MO2>/plugins/data/mo2_improved_state.json`
/// under `pinned/<profile>`. For a portable instance the MO2 folder is the instance folder.
fn mo2_improved_pins_of(s: &Session) -> Vec<String> {
    let file = s
        .profile
        .instance
        .root
        .join("plugins/data/mo2_improved_state.json");
    let Some(v) = fs::read(&file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    else {
        return Vec::new();
    };
    let list = v
        .get(format!("pinned/{}", s.profile.profile))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let pinned = s.shared.pins.read().map(|p| p.clone()).unwrap_or_default();
    list.iter()
        .filter_map(Value::as_str)
        .filter(|n| s.profile.mods.iter().any(|m| m.name == *n))
        .filter(|n| !pinned.iter().any(|p| p == n))
        .map(str::to_string)
        .collect()
}

/// Was the MO2 Improved import already offered for this profile?
fn mo2_improved_offered(s: &Session) -> bool {
    fs::read(pins_path(&s.profile.instance.data_dir()))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("offeredMo2Improved")?.as_array().cloned())
        .is_some_and(|a| a.iter().any(|p| p.as_str() == Some(&s.profile.profile)))
}

/// Pins from MO2 Improved that could be taken over (offered once per profile; empty
/// after it was answered or when there are none).
#[napi(catch_unwind)]
pub fn mo2_improved_pins(handle: u32) -> napi::Result<Vec<String>> {
    let s = session(handle)?;
    if mo2_improved_offered(&s) {
        return Ok(Vec::new());
    }
    Ok(mo2_improved_pins_of(&s))
}

/// Answers the offer: with `accept`, adds MO2 Improved's pins of this profile after the
/// own ones. Either way the offer is not shown again. Returns the pinned rows.
#[napi(catch_unwind)]
pub fn import_mo2_improved_pins(handle: u32, accept: bool) -> napi::Result<Vec<ModRow>> {
    let s = session(handle)?;
    if accept {
        let add = mo2_improved_pins_of(&s);
        s.shared.pins.write().map_err(err)?.extend(add);
    }
    save_pins(&s);
    let path = pins_path(&s.profile.instance.data_dir());
    let mut v: Value = fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_else(|| json!({ "version": 1, "profiles": {} }));
    let mut offered: Vec<Value> = v
        .get("offeredMo2Improved")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !offered
        .iter()
        .any(|p| p.as_str() == Some(&s.profile.profile))
    {
        offered.push(json!(s.profile.profile));
    }
    v["offeredMo2Improved"] = json!(offered);
    if let Ok(text) = serde_json::to_vec_pretty(&v) {
        striptease_core::fsutil::write_atomic(&path, &text).map_err(err)?;
    }
    pinned_rows(handle)
}

/// Rows of the pinned mods (in pin order; missing mods are skipped).
#[napi(catch_unwind)]
pub fn pinned_rows(handle: u32) -> napi::Result<Vec<ModRow>> {
    let s = session(handle)?;
    let pins = s.shared.pins.read().map_err(err)?.clone();
    let idx: Vec<u32> = pins
        .iter()
        .filter_map(|n| s.profile.mods.iter().position(|m| &m.name == n))
        .map(|i| i as u32)
        .collect();
    make_mod_rows(&s, &idx)
}

/// Focus mode: shows only the given mods and every mod in a file conflict with them.
/// An empty list ends focus mode. Returns the number of visible rows.
#[napi(catch_unwind)]
pub fn set_focus(handle: u32, indices_: Vec<u32>) -> napi::Result<u32> {
    let s = session(handle)?;
    let sel = indices(&s, &indices_)?;
    let focus = if sel.is_empty() {
        None
    } else {
        let tree = &s.profile.tree;
        let mut f = Focus::default();
        for i in expand(&s.outline, &sel) {
            let m = &s.profile.mods[i];
            if m.is_separator {
                continue;
            }
            f.selected.insert(m.name.clone());
            f.members.insert(m.name.clone());
            if let Some(o) = m.origin {
                let c = tree.origin_conflicts(o);
                for (peer, _) in c.overwrites.into_iter().chain(c.overwritten_by) {
                    f.members.insert(tree.origins[peer as usize].name.clone());
                }
            }
        }
        Some(f)
    };
    *s.shared.focus.write().map_err(err)? = focus;
    let (text, flags) = s.filter.read().map_err(err)?.clone();
    analysis::apply_mod_filter(&s, &text, flags)
}

// ----- jump to mod --------------------------------------------------------------------------

/// Mods for "jump to mod" (Ctrl+G): a number matches the priority, text matches names
/// (prefix matches first). Separators are included.
#[napi(catch_unwind)]
pub fn jump_candidates(handle: u32, query: String, limit: u32) -> napi::Result<Vec<ModRow>> {
    let s = session(handle)?;
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let mods = &s.profile.mods;
    let mut hits: Vec<(u8, u32)> = Vec::new();
    if let Ok(p) = q.parse::<u32>()
        && let Some(i) = mods.iter().position(|m| m.priority == p)
    {
        hits.push((0, i as u32));
    }
    for (i, m) in mods.iter().enumerate() {
        let l = m.name.to_lowercase();
        let rank = if l.starts_with(&q) {
            1
        } else if l.contains(&q) {
            2
        } else {
            continue;
        };
        if !hits.iter().any(|&(_, j)| j == i as u32) {
            hits.push((rank, i as u32));
        }
    }
    hits.sort_by_key(|&(r, i)| (r, i));
    hits.truncate(limit as usize);
    let idx: Vec<u32> = hits.into_iter().map(|(_, i)| i).collect();
    make_mod_rows(&s, &idx)
}

/// Position of a mod in the visible list. Expands collapsed separators around it; if a
/// filter hides it, returns `None`.
#[napi(catch_unwind)]
pub fn reveal_mod(handle: u32, index: u32) -> napi::Result<Option<u32>> {
    let s = session(handle)?;
    let pos = |s: &Session| -> napi::Result<Option<u32>> {
        Ok(s.visible
            .read()
            .map_err(err)?
            .iter()
            .position(|&i| i == index)
            .map(|p| p as u32))
    };
    if let Some(p) = pos(&s)? {
        return Ok(Some(p));
    }
    let i = index as usize;
    if i >= s.profile.mods.len() {
        return Err(err("index out of range"));
    }
    let ancestors: Vec<usize> = s.outline.ancestors(i).collect();
    let changed = {
        let mut c = s.shared.collapsed.write().map_err(err)?;
        let mut changed = false;
        for a in ancestors {
            changed |= c.remove(&s.profile.mods[a].name);
        }
        changed
    };
    if changed {
        save_collapsed(&s);
        let (text, flags) = s.filter.read().map_err(err)?.clone();
        analysis::apply_mod_filter(&s, &text, flags)?;
    }
    pos(&s)
}

// ----- hover card and conflict files ----------------------------------------------------------

fn dds_size(path: &Path) -> Option<u32> {
    use std::io::Read as _;
    let mut f = fs::File::open(path).ok()?;
    let mut h = [0u8; 20];
    f.read_exact(&mut h).ok()?;
    if &h[..4] != b"DDS " {
        return None;
    }
    let height = u32::from_le_bytes(h[12..16].try_into().ok()?);
    let width = u32::from_le_bytes(h[16..20].try_into().ok()?);
    Some(width.max(height))
}

/// TES4 header flags: (master, light).
fn plugin_flags(path: &Path) -> Option<(bool, bool)> {
    use std::io::Read as _;
    let mut f = fs::File::open(path).ok()?;
    let mut h = [0u8; 12];
    f.read_exact(&mut h).ok()?;
    if &h[..4] != b"TES4" {
        return None;
    }
    let flags = u32::from_le_bytes(h[8..12].try_into().ok()?);
    Some((flags & 0x1 != 0, flags & 0x200 != 0))
}

fn walk(dir: &Path, out: &mut Vec<(PathBuf, u64)>) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let Ok(t) = e.file_type() else { continue };
        if t.is_dir() {
            walk(&e.path(), out);
        } else if let Ok(m) = e.metadata() {
            out.push((e.path(), m.len()));
        }
    }
}

/// Data for the hover card of a mod: size, textures by resolution (from the DDS
/// headers), plugins with ESM/ESL flags, BSAs and conflicts. Cached per mod until its
/// folder changes.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn mod_hover(handle: u32, index: u32) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let m = s
            .profile
            .mods
            .get(index as usize)
            .ok_or_else(|| err("index out of range"))?;
        let fp = m
            .origin
            .and_then(|o| s.profile.fingerprints.get(o as usize).copied())
            .unwrap_or(0);
        if let Some((f, v)) = s.shared.hover.lock().map_err(err)?.get(&m.name)
            && *f == fp
            && fp != 0
        {
            return Ok(Json((**v).clone()));
        }
        let dir = s.profile.instance.mod_path(&m.name);
        let mut files = Vec::new();
        if !m.is_separator {
            walk(&dir, &mut files);
        }
        let size: u64 = files.iter().map(|(_, l)| l).sum();
        let mut tex = [0u32; 5]; // 8K, 4K, 2K, 1K, smaller
        let mut sampled = 0u32;
        let mut dds = 0u32;
        let mut plugins = Vec::new();
        let mut bsas = Vec::new();
        for (p, len) in &files {
            let name = p.file_name().and_then(|n| n.to_str()).unwrap_or_default();
            let lower = name.to_lowercase();
            if lower.ends_with(".dds") {
                dds += 1;
                // Reading 20 bytes each is cheap, but cap huge texture packs.
                if sampled < 20_000 {
                    sampled += 1;
                    if let Some(px) = dds_size(p) {
                        let bucket = match px {
                            8192.. => 0,
                            4096.. => 1,
                            2048.. => 2,
                            1024.. => 3,
                            _ => 4,
                        };
                        tex[bucket] += 1;
                    }
                }
            } else if p.parent() == Some(dir.as_path()) {
                if lower.ends_with(".esp") || lower.ends_with(".esm") || lower.ends_with(".esl") {
                    let (master, light) = plugin_flags(p).unwrap_or((false, false));
                    plugins.push(json!({
                        "name": name,
                        "master": master || lower.ends_with(".esm") || lower.ends_with(".esl"),
                        "light": light || lower.ends_with(".esl"),
                    }));
                } else if lower.ends_with(".bsa") {
                    bsas.push(json!({ "name": name, "size": len }));
                }
            }
        }
        let (overwrites, overwritten_by) = match m.origin {
            Some(o) => {
                let c = s.profile.tree.origin_conflicts(o);
                (c.overwrites.len(), c.overwritten_by.len())
            }
            None => (0, 0),
        };
        let v = json!({
            "name": m.name,
            "files": files.len(),
            "size": size,
            "textures": { "dds": dds, "k8": tex[0], "k4": tex[1], "k2": tex[2], "k1": tex[3], "smaller": tex[4], "sampled": sampled },
            "plugins": plugins,
            "bsas": bsas,
            "winning": m.winning,
            "losing": m.losing,
            "overwrites": overwrites,
            "overwrittenBy": overwritten_by,
            "version": m.meta.version,
            "updateAvailable": m.meta.update_available(),
        });
        s.shared
            .hover
            .lock()
            .map_err(err)?
            .insert(m.name.clone(), (fp, Arc::new(v.clone())));
        Ok(Json(v))
    })
}

#[napi(object)]
pub struct ConflictFile {
    pub path: String,
    /// Mod that provides the file in the game.
    pub winner: String,
    /// All providers, highest priority first.
    pub providers: Vec<String>,
    /// The mod wins this file.
    pub wins: bool,
}

#[napi(object)]
pub struct ConflictFilePage {
    pub total: u32,
    pub winning: u32,
    pub losing: u32,
    pub files: Vec<ConflictFile>,
}

/// Conflicting files of a mod (by full-list index): `kind` = `all`, `winning` or
/// `losing`; `filter` matches the path. Sorted by path.
#[napi(catch_unwind)]
pub fn mod_conflict_files(
    handle: u32,
    index: u32,
    kind: String,
    filter: String,
    offset: u32,
    limit: u32,
) -> napi::Result<ConflictFilePage> {
    let s = session(handle)?;
    let m = s
        .profile
        .mods
        .get(index as usize)
        .ok_or_else(|| err("index out of range"))?;
    let empty = ConflictFilePage {
        total: 0,
        winning: 0,
        losing: 0,
        files: vec![],
    };
    let Some(origin) = m.origin else {
        return Ok(empty);
    };
    let tree = &s.profile.tree;
    let needle = filter.trim().to_lowercase();
    let mut hits: Vec<(String, u32, bool)> = Vec::new();
    let (mut winning, mut losing) = (0, 0);
    for n in tree.conflicted_files() {
        let providers = tree.providers(n);
        if !providers.contains(&origin) {
            continue;
        }
        let wins = tree.winner(n) == Some(origin);
        if wins {
            winning += 1;
        } else {
            losing += 1;
        }
        if (kind == "winning" && !wins) || (kind == "losing" && wins) {
            continue;
        }
        let path = tree.path(n);
        if !needle.is_empty() && !path.to_lowercase().contains(&needle) {
            continue;
        }
        hits.push((path, n, wins));
    }
    hits.sort_by(|a, b| a.0.cmp(&b.0));
    let total = hits.len() as u32;
    let files = hits
        .into_iter()
        .skip(offset as usize)
        .take(limit as usize)
        .map(|(path, n, wins)| {
            let mut prov: Vec<u32> = tree.providers(n).to_vec();
            prov.sort_by_key(|&o| std::cmp::Reverse(tree.origins[o as usize].priority));
            ConflictFile {
                path,
                winner: tree
                    .winner(n)
                    .map(|o| tree.origins[o as usize].name.clone())
                    .unwrap_or_default(),
                providers: prov
                    .into_iter()
                    .map(|o| tree.origins[o as usize].name.clone())
                    .collect(),
                wins,
            }
        })
        .collect();
    Ok(ConflictFilePage {
        total,
        winning,
        losing,
        files,
    })
}

// ----- layout import ---------------------------------------------------------------------------

/// One separator change proposed by a layout import.
fn import_proposals(s: &Session) -> Vec<(String, SepLayout, bool, &'static str)> {
    let inst = &s.profile.instance;
    let mods = &s.profile.mods;
    let mut out = Vec::new();
    // "MO2 Separator Overhaul": <profile>/mo2_subgroups_native.json.
    let overhaul = inst
        .profile_dir(&s.profile.profile)
        .join("mo2_subgroups_native.json");
    if let Some(v) = fs::read(&overhaul)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
    {
        let depths = v.get("depths").and_then(Value::as_object);
        let collapsed: HashSet<String> = v
            .get("collapsed")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        for m in mods.iter().filter(|m| m.is_separator) {
            let depth = depths
                .and_then(|d| {
                    d.get(&m.name)
                        .or_else(|| d.get(m.name.trim_end_matches("_separator")))
                })
                .and_then(Value::as_u64)
                .unwrap_or(0) as u32;
            let c = collapsed.contains(&m.name)
                || collapsed.contains(m.name.trim_end_matches("_separator"));
            if depth > 0 || c {
                out.push((
                    m.name.clone(),
                    SepLayout {
                        depth,
                        ..Default::default()
                    },
                    c,
                    "MO2 Separator Overhaul",
                ));
            }
        }
    }
    // "Sub-Separator": meta.ini [Plugins] Sub-Separator\nest and \maxSize.
    for (i, m) in mods.iter().enumerate().filter(|(_, m)| m.is_separator) {
        if out.iter().any(|(n, ..)| n == &m.name) {
            continue;
        }
        let text = fs::read(inst.mod_path(&m.name).join("meta.ini"))
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default();
        let ini = QtIni::parse_filtered(&text, |s, _| s == "Plugins");
        let nest = ini
            .get("Plugins", "Sub-Separator\\nest")
            .and_then(|v| v.trim().parse::<u32>().ok());
        let max = ini
            .get("Plugins", "Sub-Separator\\maxSize")
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&n| n > 0);
        if nest.is_none() && max.is_none() {
            continue;
        }
        let last = max.and_then(|n| mods.get(i + n)).map(|e| e.name.clone());
        out.push((
            m.name.clone(),
            SepLayout {
                depth: nest.unwrap_or(0),
                last,
                group: false,
            },
            false,
            "Sub-Separator",
        ));
    }
    out
}

/// Separator layouts other plugins left in this profile, as a preview: what would be
/// written into the MO2 Improved format.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn layout_import_preview(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let current = s.shared.layouts.read().map_err(err)?;
    let items: Vec<Value> = import_proposals(&s)
        .into_iter()
        .map(|(name, l, collapsed, source)| {
            let cur = current.get(&name).cloned().unwrap_or_default();
            json!({
                "separator": name,
                "source": source,
                "depth": l.depth,
                "last": l.last,
                "collapsed": collapsed,
                "currentDepth": cur.depth,
                "currentLast": cur.last,
            })
        })
        .collect();
    Ok(Json(json!(items)))
}

/// Writes the proposals of [`layout_import_preview`] into the separators' `meta.ini`.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn layout_import_apply(handle: u32) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let proposals = import_proposals(s);
        {
            let mut layouts = s.shared.layouts.write().map_err(err)?;
            let mut collapsed = s.shared.collapsed.write().map_err(err)?;
            for (name, l, c, _) in proposals {
                let entry = layouts.entry(name.clone()).or_default();
                entry.depth = l.depth;
                if l.last.is_some() {
                    entry.last = l.last;
                }
                entry
                    .write(&s.profile.instance.mod_path(&name))
                    .map_err(err)?;
                if c {
                    collapsed.insert(name);
                }
            }
        }
        save_collapsed(s);
        relayout(handle, s)
    })
}

/// Sets the nesting level of a separator.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn set_separator_depth(handle: u32, index: u32, depth: u32) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let m = s
            .profile
            .mods
            .get(index as usize)
            .ok_or_else(|| err("index out of range"))?;
        if !m.is_separator {
            return Err(err("not a separator"));
        }
        let mut layouts = s.shared.layouts.write().map_err(err)?;
        layouts.entry(m.name.clone()).or_default().depth = depth;
        let depth = effective_depth(&s.profile.entries(), &layouts, &m.name);
        let l = layouts.entry(m.name.clone()).or_default();
        l.depth = depth;
        l.write(&s.profile.instance.mod_path(&m.name))
            .map_err(err)?;
        drop(layouts);
        relayout(handle, s)
    })
}

/// Reloads the profile from disk (after external changes), keeping the handle.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn refresh_session(handle: u32) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        let p = striptease_index::open_profile(
            &s.profile.instance.root,
            Some(&s.profile.profile),
            striptease_index::OpenOptions::default(),
        )
        .map_err(err)?;
        {
            let fresh = Shared::load(&p);
            *s.shared.layouts.write().map_err(err)? = fresh.layouts.into_inner().map_err(err)?;
        }
        s.shared.hover.lock().map_err(err)?.clear();
        install(handle, derive(s, Arc::new(p))?)
    })
}

/// Glob patterns of files whose conflicts do not count (PLAN 4.10), per instance in
/// `.striptease/settings.json`. `.mohidden` files never count: the scan skips them.
#[napi(catch_unwind)]
pub fn ignored_conflicts(handle: u32) -> napi::Result<Vec<String>> {
    let s = session(handle)?;
    Ok(striptease_index::ignored_conflicts(&s.profile.instance))
}

/// Stores the ignore patterns and rebuilds the conflict tree (no files are read again).
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn set_ignored_conflicts(handle: u32, patterns: Vec<String>) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        let patterns: Vec<String> = patterns
            .iter()
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
        striptease_index::set_ignored_conflicts(&s.profile.instance, &patterns).map_err(err)?;
        let p = striptease_index::rebuild(&s.profile, s.profile.entries(), &[]);
        s.shared.hover.lock().map_err(err)?.clear();
        install(handle, derive(s, Arc::new(p))?)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use striptease_core::modlist;

    fn list(text: &str) -> (Vec<ModEntry>, Outline) {
        let e = modlist::parse(text);
        let names: Vec<&str> = e.iter().map(|m| m.name.as_str()).collect();
        let is_sep: Vec<bool> = e.iter().map(|m| m.is_separator).collect();
        let o = Outline::build(&names, &is_sep, |i| SepLayout {
            group: names[i].starts_with('G'),
            ..Default::default()
        });
        (e, o)
    }

    fn names(e: &[ModEntry]) -> Vec<&str> {
        e.iter().map(|m| m.name.as_str()).collect()
    }

    #[test]
    fn moves_separator_blocks_and_snaps_out_of_groups() {
        // Display order (lowest priority first): a, S1, b, c, G_separator, g1, g2, d
        let (e, o) = list("+d\n+g2\n+g1\n-G_separator\n+c\n+b\n-S1_separator\n+a\n");
        assert_eq!(
            names(&e),
            [
                "a",
                "S1_separator",
                "b",
                "c",
                "G_separator",
                "g1",
                "g2",
                "d"
            ]
        );
        // Moving S1 (with b, c) to the end.
        let r = move_entries(&e, &o, &[1], 8, None);
        assert_eq!(
            names(&r),
            [
                "a",
                "G_separator",
                "g1",
                "g2",
                "d",
                "S1_separator",
                "b",
                "c"
            ]
        );
        // Dropping "a" between g1 and g2 lands behind the group (d belongs to it: a
        // group without `last` holds the mods up to the next separator).
        let r = move_entries(&e, &o, &[0], 6, None);
        assert_eq!(
            names(&r),
            [
                "S1_separator",
                "b",
                "c",
                "G_separator",
                "g1",
                "g2",
                "d",
                "a"
            ]
        );
        // A separator dropped inside another separator's block snaps to its end.
        let r = move_entries(&e, &o, &[4], 2, None);
        assert_eq!(
            names(&r),
            [
                "a",
                "S1_separator",
                "b",
                "c",
                "G_separator",
                "g1",
                "g2",
                "d"
            ]
        );
    }

    #[test]
    fn merges_orders() {
        let cur: Vec<String> = ["a", "x", "b", "c", "y"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let pref: Vec<String> = ["c", "B", "a", "gone"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let r = merge_order(&cur, &pref, |s| s.to_lowercase());
        // x follows a, y follows its predecessor c.
        assert_eq!(r, ["c", "y", "b", "a", "x"]);
    }
}

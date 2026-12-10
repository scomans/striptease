//! Per-session state that survives edits, and the on-disk records it is loaded from.
//! The bottom layer of this crate: `analysis`, `edit` and `install` all build on it.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard};

use serde_json::Value;
use striptease_core::layout::{Outline, SepLayout, qsettings_key};
use striptease_core::lock::InstanceLock;
use striptease_core::qtini::QtIni;
use striptease_index::LoadedProfile;
use striptease_knowledge::{Annotation, Knowledge, json_file_name};

use crate::err;

/// Focus mode: the selected mods and everything in conflict with them.
#[derive(Debug, Clone, Default)]
pub struct Focus {
    pub selected: HashSet<String>,
    pub members: HashSet<String>,
}

/// Session state that survives edits.
pub struct Shared {
    annotations: RwLock<Annotations>,
    /// Held while an analysis runs, so concurrent requests wait instead of running it
    /// twice.
    analyze_lock: Mutex<()>,
    /// Serializes edits of this session.
    edit_lock: Mutex<()>,
    /// Separator name → nesting/group settings from its `meta.ini`.
    layouts: RwLock<HashMap<String, SepLayout>>,
    /// Collapsed separators and groups (names), per profile in `ModOrganizer.ini`.
    collapsed: RwLock<HashSet<String>>,
    /// Pinned mods (names) of this profile, `.striptease/pins.json`.
    pins: RwLock<Vec<String>>,
    focus: RwLock<Option<Focus>>,
    /// `.striptease/lock`, taken on the first write.
    lock: Mutex<Option<InstanceLock>>,
    /// Profile files already backed up in this session.
    backed_up: Mutex<HashSet<String>>,
    /// Hover card data per mod name and folder fingerprint.
    hover: Mutex<HashMap<String, (u64, Arc<Value>)>>,
    /// Plugin order written since the analysis it is based on (edits before the next
    /// analysis build on it instead of the analysis' stale list).
    plugin_pending: Mutex<Option<PendingPlugins>>,
    /// Mods with a FOMOD record (installed with the wizard, reconstructed, imported or
    /// marked by hand).
    fomod: RwLock<HashSet<String>>,
    /// Category filter of the mod list (`Some(0)`: mods without a category).
    category_filter: RwLock<Option<u32>>,
}

/// See [`Shared::plugin_pending`]: the base analysis and the written order
/// (entry, is master).
type PendingPlugins = (
    Arc<striptease_analysis::ProfileAnalysis>,
    Vec<(striptease_core::pluginlist::PluginEntry, bool)>,
);

pub(crate) const COLLAPSED_KEY: &str = "MO2 Improved/collapsed/";

fn read_layouts(p: &LoadedProfile) -> Layouts {
    p.mods
        .iter()
        .filter(|m| m.is_separator)
        .map(|m| {
            (
                m.name.clone(),
                SepLayout::read(&p.instance.mod_path(&m.name)),
            )
        })
        .collect()
}

pub type Layouts = HashMap<String, SepLayout>;

/// A consistent read-only view of what the mod list shows next to the profile itself:
/// notes and tags, collapsed separators, pins, FOMOD records, focus and category filter.
/// Holds read locks: keep it short-lived and do not call into the writers while it lives.
pub struct ModView<'a> {
    notes: RwLockReadGuard<'a, Annotations>,
    collapsed: RwLockReadGuard<'a, HashSet<String>>,
    pins: RwLockReadGuard<'a, Vec<String>>,
    fomod: RwLockReadGuard<'a, HashSet<String>>,
    focus: RwLockReadGuard<'a, Option<Focus>>,
}

impl ModView<'_> {
    pub fn annotation(&self, name: &str) -> Option<&Annotation> {
        self.notes.get(name)
    }

    pub fn annotations(&self) -> impl Iterator<Item = &Annotation> {
        self.notes.values()
    }

    pub fn is_collapsed(&self, name: &str) -> bool {
        self.collapsed.contains(name)
    }

    pub fn is_pinned(&self, name: &str) -> bool {
        self.pins.iter().any(|p| p == name)
    }

    pub fn has_fomod(&self, name: &str) -> bool {
        self.fomod.contains(name)
    }

    pub fn focus(&self) -> Option<&Focus> {
        self.focus.as_ref()
    }
}

impl Shared {
    // ----- coordination ----------------------------------------------------------------

    /// Serializes the edits of this session; hold the guard for the whole edit.
    pub fn serialize_edits(&self) -> napi::Result<MutexGuard<'_, ()>> {
        self.edit_lock.lock().map_err(err)
    }

    /// Makes concurrent analysis requests wait instead of running it twice.
    pub fn serialize_analysis(&self) -> napi::Result<MutexGuard<'_, ()>> {
        self.analyze_lock.lock().map_err(err)
    }

    /// Takes `.striptease/lock` on the first write (later calls keep the same lock).
    pub fn hold_instance_lock(&self, data_dir: &Path) -> napi::Result<()> {
        let mut lock = self.lock.lock().map_err(err)?;
        if lock.is_none() {
            *lock = Some(InstanceLock::acquire(data_dir).map_err(err)?);
        }
        Ok(())
    }

    // ----- reading ---------------------------------------------------------------------

    pub fn view(&self) -> napi::Result<ModView<'_>> {
        Ok(ModView {
            notes: self.annotations.read().map_err(err)?,
            collapsed: self.collapsed.read().map_err(err)?,
            pins: self.pins.read().map_err(err)?,
            fomod: self.fomod.read().map_err(err)?,
            focus: self.focus.read().map_err(err)?,
        })
    }

    pub fn focus(&self) -> napi::Result<Option<Focus>> {
        Ok(self.focus.read().map_err(err)?.clone())
    }

    pub fn category_filter(&self) -> napi::Result<Option<u32>> {
        Ok(*self.category_filter.read().map_err(err)?)
    }

    pub fn pinned(&self) -> napi::Result<Vec<String>> {
        Ok(self.pins.read().map_err(err)?.clone())
    }

    pub fn fomod_names(&self) -> napi::Result<HashSet<String>> {
        Ok(self.fomod.read().map_err(err)?.clone())
    }

    /// Collapsed separators and groups, sorted (the order they are persisted in).
    pub fn collapsed_sorted(&self) -> napi::Result<Vec<String>> {
        let mut names: Vec<String> = self
            .collapsed
            .read()
            .map_err(err)?
            .iter()
            .cloned()
            .collect();
        names.sort();
        Ok(names)
    }

    pub fn layouts_snapshot(&self) -> napi::Result<Layouts> {
        Ok(self.layouts.read().map_err(err)?.clone())
    }

    pub fn with_layouts<R>(&self, f: impl FnOnce(&Layouts) -> napi::Result<R>) -> napi::Result<R> {
        f(&*self.layouts.read().map_err(err)?)
    }

    // ----- writing ---------------------------------------------------------------------

    pub fn edit_layouts<R>(
        &self,
        f: impl FnOnce(&mut Layouts) -> napi::Result<R>,
    ) -> napi::Result<R> {
        f(&mut *self.layouts.write().map_err(err)?)
    }

    /// Stores these layouts (other separators keep theirs).
    pub fn merge_layouts(
        &self,
        updated: impl IntoIterator<Item = (String, SepLayout)>,
    ) -> napi::Result<()> {
        self.layouts.write().map_err(err)?.extend(updated);
        Ok(())
    }

    /// Re-reads the separator layouts from the profile on disk.
    pub fn reload_layouts(&self, p: &LoadedProfile) -> napi::Result<()> {
        *self.layouts.write().map_err(err)? = read_layouts(p);
        Ok(())
    }

    /// Sets or removes the notes/tags of a mod.
    pub fn set_annotation(&self, name: &str, record: Option<Annotation>) -> napi::Result<()> {
        let mut notes = self.annotations.write().map_err(err)?;
        match record {
            Some(a) => notes.insert(name.to_string(), a),
            None => notes.remove(name),
        };
        Ok(())
    }

    pub fn collapse(&self, names: impl IntoIterator<Item = String>) -> napi::Result<()> {
        self.collapsed.write().map_err(err)?.extend(names);
        Ok(())
    }

    /// Expands these separators/groups; true if any was collapsed.
    pub fn expand<'n>(&self, names: impl IntoIterator<Item = &'n str>) -> napi::Result<bool> {
        let mut c = self.collapsed.write().map_err(err)?;
        Ok(names
            .into_iter()
            .fold(false, |changed, n| c.remove(n) | changed))
    }

    pub fn expand_all(&self) -> napi::Result<()> {
        self.collapsed.write().map_err(err)?.clear();
        Ok(())
    }

    /// Pins (`on`) or unpins mods; pinning keeps the order of first pinning.
    pub fn set_pinned<'n>(
        &self,
        names: impl IntoIterator<Item = &'n str>,
        on: bool,
    ) -> napi::Result<()> {
        let mut p = self.pins.write().map_err(err)?;
        for name in names {
            let has = p.iter().any(|x| x == name);
            if on && !has {
                p.push(name.to_string());
            } else if !on && has {
                p.retain(|x| x != name);
            }
        }
        Ok(())
    }

    pub fn append_pins(&self, names: Vec<String>) -> napi::Result<()> {
        self.pins.write().map_err(err)?.extend(names);
        Ok(())
    }

    /// Records that a mod has (or no longer has) a FOMOD record.
    pub fn mark_fomod(&self, name: &str, on: bool) -> napi::Result<()> {
        let mut set = self.fomod.write().map_err(err)?;
        if on {
            set.insert(name.to_string());
        } else {
            set.remove(name);
        }
        Ok(())
    }

    pub fn set_focus(&self, focus: Option<Focus>) -> napi::Result<()> {
        *self.focus.write().map_err(err)? = focus;
        Ok(())
    }

    pub fn set_category_filter(&self, id: Option<u32>) -> napi::Result<()> {
        *self.category_filter.write().map_err(err)? = id;
        Ok(())
    }

    /// The plugin order written after `base` was analyzed, if `base` is still current.
    pub fn pending_plugins(
        &self,
        base: &Arc<striptease_analysis::ProfileAnalysis>,
    ) -> napi::Result<Option<Vec<(striptease_core::pluginlist::PluginEntry, bool)>>> {
        let pending = self.plugin_pending.lock().map_err(err)?;
        Ok(pending
            .as_ref()
            .filter(|(b, _)| Arc::ptr_eq(b, base))
            .map(|(_, order)| order.clone()))
    }

    pub fn set_pending_plugins(
        &self,
        base: Arc<striptease_analysis::ProfileAnalysis>,
        order: Vec<(striptease_core::pluginlist::PluginEntry, bool)>,
    ) -> napi::Result<()> {
        *self.plugin_pending.lock().map_err(err)? = Some((base, order));
        Ok(())
    }

    /// Mods were deleted: their layouts and pins go with them.
    pub fn forget_mods(&self, removed: &HashSet<String>) -> napi::Result<()> {
        self.layouts
            .write()
            .map_err(err)?
            .retain(|k, _| !removed.contains(k));
        self.pins
            .write()
            .map_err(err)?
            .retain(|p| !removed.contains(p));
        Ok(())
    }

    /// A mod was renamed: everything that refers to it by name follows. Separator layouts
    /// that name it as their `last` member are rewritten on disk.
    pub fn rename_mod(
        &self,
        old: &str,
        new: &str,
        is_separator: bool,
        mod_path: impl Fn(&str) -> PathBuf,
    ) -> napi::Result<()> {
        {
            let mut layouts = self.layouts.write().map_err(err)?;
            if let Some(l) = layouts.remove(old) {
                layouts.insert(new.to_string(), l);
            }
            for (sep, l) in layouts.iter_mut() {
                if l.last.as_deref() == Some(old) {
                    l.last = Some(new.to_string());
                    let _ = l.write(&mod_path(sep));
                }
            }
        }
        {
            let mut c = self.collapsed.write().map_err(err)?;
            if c.remove(old) {
                c.insert(new.to_string());
            }
        }
        for x in self.pins.write().map_err(err)?.iter_mut() {
            if x == old {
                *x = new.to_string();
            }
        }
        if !is_separator {
            let mut f = self.fomod.write().map_err(err)?;
            if f.remove(old) {
                f.insert(new.to_string());
            }
            let mut a = self.annotations.write().map_err(err)?;
            if let Some(mut x) = a.remove(old) {
                x.name = new.to_string();
                a.insert(new.to_string(), x);
            }
        }
        Ok(())
    }

    /// True the first time `file` is asked about in this session (backups run once).
    pub(crate) fn first_backup(&self, file: &str) -> bool {
        self.backed_up
            .lock()
            .map(|mut done| done.insert(file.to_string()))
            .unwrap_or(false)
    }

    /// Cached hover card for a mod if its folder fingerprint still matches.
    pub(crate) fn hover_card(&self, name: &str, fingerprint: u64) -> Option<Arc<Value>> {
        let cache = self.hover.lock().ok()?;
        let (f, v) = cache.get(name)?;
        (*f == fingerprint && fingerprint != 0).then(|| v.clone())
    }

    pub(crate) fn cache_hover_card(&self, name: &str, fingerprint: u64, card: Value) {
        if let Ok(mut cache) = self.hover.lock() {
            cache.insert(name.to_string(), (fingerprint, Arc::new(card)));
        }
    }

    pub(crate) fn clear_hover_cards(&self) {
        if let Ok(mut cache) = self.hover.lock() {
            cache.clear();
        }
    }
    pub fn load(p: &LoadedProfile) -> Self {
        let layouts = read_layouts(p);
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
            annotations: RwLock::new(load_annotations(p)),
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
            fomod: RwLock::new(load_fomod_names(&p.instance.data_dir())),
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

pub(crate) fn pins_path(data_dir: &Path) -> PathBuf {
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

/// Notes and tags from the knowledge base, keyed by mod name.
pub type Annotations = HashMap<String, Annotation>;

pub(crate) fn load_annotations(p: &LoadedProfile) -> Annotations {
    Knowledge::open(&p.instance.data_dir())
        .and_then(|kb| kb.annotations())
        .map(|v| v.into_iter().map(|a| (a.name.clone(), a)).collect())
        .unwrap_or_default()
}

/// Names of mods with a FOMOD record (for the FOMOD flag).
pub(crate) fn load_fomod_names(data_dir: &Path) -> HashSet<String> {
    Knowledge::open(data_dir)
        .and_then(|kb| kb.fomod_all())
        .map(|v| v.into_iter().map(|(n, _)| n).collect())
        .unwrap_or_default()
}

/// `.striptease/fomod/<mod>/`: the installer configuration a record refers to.
pub(crate) fn config_dir(data_dir: &Path, mod_name: &str) -> PathBuf {
    let file = json_file_name(mod_name);
    let stem = file.strip_suffix(".json").unwrap_or(&file);
    data_dir.join("fomod").join(stem)
}

/// Moves the stored configuration with a renamed mod.
pub(crate) fn rename_config(data_dir: &Path, old: &str, new: &str) {
    let (a, b) = (config_dir(data_dir, old), config_dir(data_dir, new));
    if a != b && a.is_dir() {
        let _ = fs::remove_dir_all(&b);
        let _ = fs::rename(&a, &b);
    }
}

//! Fast loading of an instance profile: mod list, metadata and conflict tree, backed by
//! the index cache in `.striptease/index.db`.
//!
//! Opening a profile:
//! 1. parse `modlist.txt` (milliseconds),
//! 2. in parallel: read every `meta.ini` and validate the cached file list of every
//!    active mod by comparing directory mtimes,
//! 3. rescan only stale or uncached folders,
//! 4. build the conflict tree from the (mostly cached) file lists,
//! 5. write back changed cache rows.
//!
//! MO2's files stay the only source of truth; the cache can be deleted at any time.

pub mod cache;
mod game_folder;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use rayon::prelude::*;
use serde::Serialize;
use striptease_core::{Category, EntryState, Instance, InstanceError, ModEntry, ModMeta};
use striptease_tree::{
    FileTree, OriginFiles, OriginId, OriginSummary, ROOT, ScanResult, dir_mtime, scan_dir,
};

pub use cache::IndexCache;
pub use game_folder::GameFolder;

#[derive(Debug, thiserror::Error)]
pub enum OpenError {
    #[error(transparent)]
    Instance(#[from] InstanceError),
    #[error("no profile selected and none given")]
    NoProfile,
}

/// One row of the mod list, lowest priority first.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModRow {
    pub name: String,
    pub priority: u32,
    pub state: EntryState,
    pub is_separator: bool,
    pub meta: ModMeta,
    /// Origin in the conflict tree; `None` for inactive mods and separators.
    #[serde(skip)]
    pub origin: Option<OriginId>,
    /// File and conflict counts (zero for inactive mods).
    pub files: u32,
    pub winning: u32,
    pub losing: u32,
    /// Some of the mod's files are hidden by MO2 (`*.mohidden`; false for inactive mods).
    pub has_hidden: bool,
}

#[derive(Debug, Default, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenStats {
    pub parse_ms: f64,
    pub meta_and_validate_ms: f64,
    pub scan_ms: f64,
    pub tree_ms: f64,
    pub cache_write_ms: f64,
    pub total_ms: f64,
    pub cached_origins: u32,
    pub scanned_origins: u32,
    pub files: u32,
    pub conflicted_files: u32,
    pub cache_used: bool,
    /// Conflicted files left out by the ignore patterns.
    pub ignored_conflicts: u32,
}

pub struct LoadedProfile {
    pub instance: Instance,
    pub profile: String,
    pub profiles: Vec<String>,
    pub mods: Vec<ModRow>,
    pub categories: Vec<Category>,
    pub tree: FileTree,
    /// Origin id of the overwrite folder (always the highest priority).
    pub overwrite_origin: OriginId,
    pub overwrite: OriginSummary,
    /// [`ScanResult::fingerprint`] of every origin (same order as `tree.origins`).
    /// Consumers such as incremental staging use it to detect changed mod folders.
    pub fingerprints: Vec<u64>,
    /// File lists of the origins (same order as `tree.origins`), reused by [`rebuild`].
    pub scans: Vec<Arc<ScanResult>>,
    pub stats: OpenStats,
}

impl LoadedProfile {
    /// On-disk path of a file (tree path in display casing) inside an origin's folder,
    /// resolving folder names case-insensitively.
    pub fn origin_file(&self, origin: OriginId, rel: &str) -> PathBuf {
        striptease_core::fsutil::join_case_insensitive(&self.origin_dir(origin), rel)
    }

    /// The mod list as entries (lowest priority first), e.g. to edit and [`rebuild`].
    pub fn entries(&self) -> Vec<ModEntry> {
        self.mods
            .iter()
            .map(|m| ModEntry {
                name: m.name.clone(),
                state: m.state,
                is_separator: m.is_separator,
                priority: m.priority,
            })
            .collect()
    }

    /// Folder of an origin in the tree.
    pub fn origin_dir(&self, origin: OriginId) -> PathBuf {
        if origin == self.overwrite_origin {
            self.instance.overwrite_dir.clone()
        } else {
            self.instance.mod_path(self.tree.origins().name(origin))
        }
    }
}

/// Where a started program finds `path`: a file or folder of a mod is part of the virtual
/// `Data` folder, together with the files of all other mods (BodySlide's slider sets).
/// MO2 stores such programs with their path in the mods folder. Every other path stays as
/// it is, also one that `Data` does not have (mod switched off) or that no longer exists,
/// and one in a mod's `Root/` folder.
pub fn virtual_path(instance: &Instance, tree: &FileTree, path: &Path) -> PathBuf {
    let in_mod = path.strip_prefix(&instance.mods_dir).ok().and_then(|p| {
        let mut parts = p.components();
        parts.next()?;
        Some(parts.as_path().to_string_lossy().replace('\\', "/"))
    });
    let node = in_mod
        .filter(|rel| !rel.is_empty() && path.exists())
        .and_then(|rel| tree.node(ROOT).lookup(&rel));
    let Some(node) = node else {
        return path.to_path_buf();
    };
    let rel = tree.node(node).path();
    if rel
        .split('/')
        .next()
        .is_some_and(|d| d.eq_ignore_ascii_case("root"))
    {
        return path.to_path_buf();
    }
    let data = striptease_core::fsutil::join_case_insensitive(&instance.game_path, "Data");
    striptease_core::fsutil::join_case_insensitive(&data, &rel)
}

#[derive(Debug, Clone, Copy)]
pub struct OpenOptions {
    /// Read and write `.striptease/index.db`. Without it every folder is scanned.
    pub use_cache: bool,
}

impl Default for OpenOptions {
    fn default() -> Self {
        Self { use_cache: true }
    }
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn key(dir: &Path) -> String {
    dir.to_string_lossy().into_owned()
}

/// A cached scan is valid if every recorded directory still has the same mtime.
fn still_valid(root: &Path, scan: &ScanResult) -> bool {
    !scan.dirs.is_empty()
        && scan.dirs.iter().all(|(rel, mtime)| {
            let p = if rel.is_empty() {
                root.to_path_buf()
            } else {
                root.join(&**rel)
            };
            dir_mtime(&p) == Some(*mtime)
        })
}

pub fn open_profile(
    instance_dir: &Path,
    profile: Option<&str>,
    opts: OpenOptions,
) -> Result<LoadedProfile, OpenError> {
    let t0 = Instant::now();
    let instance = Instance::open(instance_dir)?;
    let profile = profile
        .map(str::to_string)
        .or_else(|| instance.selected_profile.clone())
        .ok_or(OpenError::NoProfile)?;
    let entries = instance.mod_list(&profile)?;
    let profiles = instance.profiles()?;
    let categories = instance.categories();
    let mut stats = OpenStats {
        parse_ms: ms(t0.elapsed()),
        ..Default::default()
    };

    // Active origins in priority order, overwrite last.
    let mut origin_dirs: Vec<(String, PathBuf)> = entries
        .iter()
        .filter(|e| e.is_active())
        .map(|e| (e.name.clone(), instance.mod_path(&e.name)))
        .collect();
    origin_dirs.push(("Overwrite".to_string(), instance.overwrite_dir.clone()));

    let mut cache = if opts.use_cache {
        IndexCache::open(&instance.data_dir().join("index.db")).ok()
    } else {
        None
    };
    stats.cache_used = cache.is_some();

    // Metadata and cache validation run in parallel; both are I/O bound.
    let t1 = Instant::now();
    let mut all: HashMap<String, ScanResult> = cache
        .as_ref()
        .and_then(|c| c.load_all().ok())
        .unwrap_or_default();
    let (metas, cached): (Vec<ModMeta>, Vec<Option<ScanResult>>) = rayon::join(
        || {
            entries
                .par_iter()
                .map(|e| {
                    if e.is_separator || e.state == EntryState::Unmanaged {
                        ModMeta::default()
                    } else {
                        ModMeta::read(&instance.mod_path(&e.name)).unwrap_or_default()
                    }
                })
                .collect()
        },
        || {
            let candidates: Vec<(&Path, Option<ScanResult>)> = origin_dirs
                .iter()
                .map(|(_, d)| (d.as_path(), all.remove(&key(d))))
                .collect();
            candidates
                .into_par_iter()
                .map(|(dir, scan)| scan.filter(|s| still_valid(dir, s)))
                .collect()
        },
    );
    stats.meta_and_validate_ms = ms(t1.elapsed());

    // Rescan stale or uncached folders.
    let t2 = Instant::now();
    let stale: Vec<usize> = (0..origin_dirs.len())
        .filter(|&i| cached[i].is_none())
        .collect();
    let rescanned: Vec<(usize, ScanResult)> = stale
        .par_iter()
        .map(|&i| (i, scan_dir(&origin_dirs[i].1)))
        .collect();
    stats.scan_ms = ms(t2.elapsed());
    stats.scanned_origins = rescanned.len() as u32;
    stats.cached_origins = (origin_dirs.len() - rescanned.len()) as u32;
    let mut scans = cached;
    for (i, scan) in &rescanned {
        scans[*i] = Some(scan.clone());
    }
    let scans: Vec<ScanResult> = scans.into_iter().map(Option::unwrap_or_default).collect();
    let scans: Vec<Arc<ScanResult>> = scans.into_iter().map(Arc::new).collect();

    let t4 = Instant::now();
    if let Some(c) = cache.as_mut()
        && !rescanned.is_empty()
    {
        let keys: Vec<String> = rescanned
            .iter()
            .map(|(i, _)| key(&origin_dirs[*i].1))
            .collect();
        let store: Vec<(&str, &ScanResult)> = keys
            .iter()
            .zip(&rescanned)
            .map(|(k, (_, s))| (k.as_str(), s))
            .collect();
        // Missing folders are not cached; they would be rescanned anyway.
        let (store, remove): (Vec<_>, Vec<_>) =
            store.into_iter().partition(|(_, s)| !s.dirs.is_empty());
        let remove: Vec<&str> = remove.into_iter().map(|(k, _)| k).collect();
        let _ = c.update(&store, &remove);
    }
    stats.cache_write_ms = ms(t4.elapsed());

    Ok(assemble(
        instance, profile, profiles, categories, entries, metas, scans, stats, t0,
    ))
}

/// Instance settings of S.T.R.I.P.T.E.A.S.E. (`.striptease/settings.json`).
fn settings_path(instance: &Instance) -> PathBuf {
    instance.data_dir().join("settings.json")
}

/// Glob patterns of files whose conflicts do not count (see [`FileTree::ignore_conflicts`]).
pub fn ignored_conflicts(instance: &Instance) -> Vec<String> {
    std::fs::read(settings_path(instance))
        .ok()
        .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
        .and_then(|v| {
            v.get("ignoredConflicts")?.as_array().map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
        })
        .unwrap_or_default()
}

/// Stores the ignore patterns (other settings in the file stay).
pub fn set_ignored_conflicts(instance: &Instance, patterns: &[String]) -> std::io::Result<()> {
    let path = settings_path(instance);
    let mut v: serde_json::Value = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({ "version": 1 }));
    v["ignoredConflicts"] = serde_json::json!(patterns);
    std::fs::create_dir_all(instance.data_dir())?;
    let text = serde_json::to_vec_pretty(&v).map_err(std::io::Error::other)?;
    striptease_core::fsutil::write_atomic(&path, &text)
}

/// Builds the conflict tree and the rows from parsed parts. `scans` holds the active
/// mods in priority order plus the overwrite folder last.
#[allow(clippy::too_many_arguments)]
fn assemble(
    instance: Instance,
    profile: String,
    profiles: Vec<String>,
    categories: Vec<Category>,
    entries: Vec<ModEntry>,
    metas: Vec<ModMeta>,
    scans: Vec<Arc<ScanResult>>,
    mut stats: OpenStats,
    t0: Instant,
) -> LoadedProfile {
    let t3 = Instant::now();
    let names: Vec<&str> = entries
        .iter()
        .filter(|e| e.is_active())
        .map(|e| e.name.as_str())
        .chain(std::iter::once("Overwrite"))
        .collect();
    let files: Vec<OriginFiles<'_>> = names
        .iter()
        .zip(&scans)
        .map(|(name, s)| OriginFiles {
            name,
            files: &s.files,
        })
        .collect();
    let tree = FileTree::from_files(&files, &ignored_conflicts(&instance));
    stats.ignored_conflicts = tree.conflicts().ignored_count() as u32;
    let fingerprints: Vec<u64> = scans.iter().map(|s| s.fingerprint()).collect();
    let summary = tree.conflicts().summary();
    stats.tree_ms = ms(t3.elapsed());
    stats.files = tree.files().count() as u32;
    stats.conflicted_files = summary.iter().map(|s| s.winning).sum();

    let mut next_origin = 0;
    let mods = entries
        .into_iter()
        .zip(metas)
        .map(|(e, meta)| {
            let origin = e.is_active().then(|| {
                next_origin += 1;
                next_origin - 1
            });
            let s = origin.map(|o| summary[o as usize]).unwrap_or_default();
            ModRow {
                name: e.name,
                priority: e.priority,
                state: e.state,
                is_separator: e.is_separator,
                meta,
                origin,
                files: s.files,
                winning: s.winning,
                losing: s.losing,
                has_hidden: origin.is_some_and(|o| scans[o as usize].has_hidden),
            }
        })
        .collect();

    let overwrite_origin = (scans.len() - 1) as OriginId;
    stats.total_ms = ms(t0.elapsed());
    LoadedProfile {
        overwrite: summary[overwrite_origin as usize],
        instance,
        profile,
        profiles,
        mods,
        categories,
        tree,
        overwrite_origin,
        fingerprints,
        scans,
        stats,
    }
}

/// Rebuilds a profile after its mod list changed (order, enabled state, new or removed
/// entries) without reading it from disk again: metadata and file lists of known mods are
/// reused; only newly active mods come from the index cache or a scan. Mods named in
/// `refresh` (changed folders) are read and scanned again. The overwrite folder is
/// checked and rescanned if it changed. About the cost of the conflict tree (~60 ms for
/// 170,000 files).
pub fn rebuild(prev: &LoadedProfile, entries: Vec<ModEntry>, refresh: &[&str]) -> LoadedProfile {
    rebuild_with(prev, entries, refresh, &[])
}

/// [`rebuild`], also reading `meta.ini` again for the mods in `meta_refresh` (their
/// files are kept; e.g. after an update check wrote Nexus fields).
pub fn rebuild_with(
    prev: &LoadedProfile,
    mut entries: Vec<ModEntry>,
    refresh: &[&str],
    meta_refresh: &[&str],
) -> LoadedProfile {
    let t0 = Instant::now();
    striptease_core::modlist::renumber(&mut entries);
    let instance = prev.instance.clone();
    let mut stats = OpenStats {
        cache_used: true,
        ..Default::default()
    };

    let old_meta: HashMap<&str, &ModMeta> = prev
        .mods
        .iter()
        .map(|m| (m.name.as_str(), &m.meta))
        .collect();
    let metas: Vec<ModMeta> = entries
        .iter()
        .map(|e| {
            if e.is_separator || e.state == EntryState::Unmanaged {
                return ModMeta::default();
            }
            match old_meta.get(e.name.as_str()) {
                Some(m)
                    if !refresh.contains(&e.name.as_str())
                        && !meta_refresh.contains(&e.name.as_str()) =>
                {
                    (*m).clone()
                }
                _ => ModMeta::read(&instance.mod_path(&e.name)).unwrap_or_default(),
            }
        })
        .collect();

    let old_scans: HashMap<&str, &Arc<ScanResult>> = prev
        .tree
        .origins()
        .ids()
        .map(|o| prev.tree.origins().name(o))
        .zip(&prev.scans)
        .filter(|(name, _)| *name != "Overwrite")
        .collect();
    let mut cache_rows: Option<HashMap<String, ScanResult>> = None;
    let t2 = Instant::now();
    let mut scans: Vec<Arc<ScanResult>> = Vec::new();
    for e in entries.iter().filter(|e| e.is_active()) {
        if let Some(s) = old_scans
            .get(e.name.as_str())
            .filter(|_| !refresh.contains(&e.name.as_str()))
        {
            scans.push(Arc::clone(s));
            stats.cached_origins += 1;
            continue;
        }
        let dir = instance.mod_path(&e.name);
        let rows = cache_rows.get_or_insert_with(|| {
            IndexCache::open(&instance.data_dir().join("index.db"))
                .and_then(|c| c.load_all())
                .unwrap_or_default()
        });
        match rows.remove(&key(&dir)).filter(|s| still_valid(&dir, s)) {
            Some(s) => {
                stats.cached_origins += 1;
                scans.push(Arc::new(s));
            }
            None => {
                let s = scan_dir(&dir);
                stats.scanned_origins += 1;
                if !s.dirs.is_empty()
                    && let Ok(mut c) = IndexCache::open(&instance.data_dir().join("index.db"))
                {
                    let k = key(&dir);
                    let _ = c.update(&[(k.as_str(), &s)], &[]);
                }
                scans.push(Arc::new(s));
            }
        }
    }
    let overwrite = prev.scans[prev.overwrite_origin as usize].clone();
    let overwrite = if still_valid(&instance.overwrite_dir, &overwrite) {
        overwrite
    } else {
        stats.scanned_origins += 1;
        Arc::new(scan_dir(&instance.overwrite_dir))
    };
    scans.push(overwrite);
    stats.scan_ms = ms(t2.elapsed());

    let categories = instance.categories();
    assemble(
        instance,
        prev.profile.clone(),
        prev.profiles.clone(),
        categories,
        entries,
        metas,
        scans,
        stats,
        t0,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write(path: &Path, contents: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    /// Gives a directory a modification time of its own. Right after a scan, a change
    /// may land in the same mtime tick; a fixed past time differs from any scan's.
    fn set_dir_mtime(dir: &Path) {
        let mut o = fs::OpenOptions::new();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_FLAG_BACKUP_SEMANTICS: needed to open a directory.
            o.write(true).custom_flags(0x0200_0000);
        }
        #[cfg(not(windows))]
        o.read(true);
        let t = std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        o.open(dir).unwrap().set_modified(t).unwrap();
    }

    #[test]
    fn opens_profile_and_reuses_cache() {
        let root = std::env::temp_dir().join(format!("striptease-open-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        write(
            &root.join("ModOrganizer.ini"),
            "[General]\ngameName=Skyrim Special Edition\nselected_profile=@ByteArray(Default)\n",
        );
        write(
            &root.join("profiles/Default/modlist.txt"),
            "+High\n-Disabled\n+Low\n*DLC: Dawnguard\n",
        );
        write(
            &root.join("mods/Low/meta.ini"),
            "[General]\nmodid=42\nversion=1.0\n",
        );
        write(&root.join("mods/Low/textures/a.dds"), "");
        write(&root.join("mods/Low/low.esp"), "");
        write(&root.join("mods/Low/old.esp.mohidden"), "");
        write(&root.join("mods/High/Textures/A.dds"), "");
        write(&root.join("mods/Disabled/textures/a.dds"), "");
        write(&root.join("overwrite/SKSE/log.txt"), "");

        let p = open_profile(&root, None, OpenOptions::default()).unwrap();
        assert_eq!(p.profile, "Default");
        let names: Vec<&str> = p.mods.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, ["DLC: Dawnguard", "Low", "Disabled", "High"]);
        let low = &p.mods[1];
        assert_eq!(low.meta.mod_id, Some(42));
        assert_eq!((low.files, low.winning, low.losing), (2, 0, 1));
        assert!(low.has_hidden && !p.mods[3].has_hidden);
        assert_eq!((p.mods[3].winning, p.mods[3].losing), (1, 0));
        assert_eq!(p.mods[2].origin, None);
        assert_eq!(p.overwrite.files, 1);
        assert_eq!(p.stats.scanned_origins, 3);
        assert!(
            p.tree
                .node(striptease_tree::ROOT)
                .lookup("skse/log.txt")
                .is_some()
        );

        // A mod's program runs inside `Data`; other paths stay.
        let virt = |rel: &str| virtual_path(&p.instance, &p.tree, &root.join(rel));
        let data = p.instance.game_path.join("Data");
        assert_eq!(virt("mods/Low/low.esp"), data.join("low.esp"));
        write(&root.join("mods/Disabled/tool.exe"), "");
        for same in ["mods/Disabled/tool.exe", "mods/Gone/low.esp", "tools/x.exe"] {
            assert_eq!(virt(same), root.join(same));
        }

        // Second open: everything from the cache.
        let p = open_profile(&root, None, OpenOptions::default()).unwrap();
        assert_eq!((p.stats.cached_origins, p.stats.scanned_origins), (3, 0));
        assert_eq!(p.stats.files, 3);

        // A new file in a nested folder invalidates only that mod.
        write(&root.join("mods/High/Textures/new.dds"), "");
        set_dir_mtime(&root.join("mods/High/Textures"));
        let p = open_profile(&root, None, OpenOptions::default()).unwrap();
        assert_eq!((p.stats.cached_origins, p.stats.scanned_origins), (2, 1));
        assert!(
            p.tree
                .node(striptease_tree::ROOT)
                .lookup("textures/new.dds")
                .is_some()
        );
        assert_eq!(
            p.origin_dir(p.mods[3].origin.unwrap()),
            root.join("mods/High")
        );

        // Rebuild after enabling "Disabled" and moving "Low" to the top.
        let mut entries = p.entries();
        entries[2].state = EntryState::Enabled;
        let low = entries.remove(1);
        entries.push(low);
        let r = rebuild(&p, entries, &[]);
        let names: Vec<&str> = r.mods.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, ["DLC: Dawnguard", "Disabled", "High", "Low"]);
        assert_eq!(r.mods[3].priority, 3);
        assert_eq!(r.mods[3].meta.mod_id, Some(42));
        // textures/a.dds: Low now wins against High and Disabled.
        assert_eq!((r.mods[3].winning, r.mods[3].losing), (1, 0));
        assert_eq!(r.mods[1].losing, 1);
        // "Disabled" was never scanned; the other two are reused.
        assert_eq!((r.stats.scanned_origins, r.stats.cached_origins), (1, 2));
        assert_eq!(r.overwrite.files, 1);
        fs::remove_dir_all(root).unwrap();
    }
}

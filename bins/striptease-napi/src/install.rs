//! Installing mods (PLAN Phase 5): the downloads list, archive inspection, the FOMOD
//! wizard, installs (new, replace, merge) at a position of the mod list, FOMOD choice
//! records (recorded, reconstructed, imported), and the re-evaluation that lists
//! installer options to review after the mod list changed.
//!
//! FOMOD records live in the knowledge base (`fomod_json`, with a JSON backup per mod).
//! A copy of the installer's `ModuleConfig.xml`/`info.xml` is kept under
//! `.striptease/fomod/<mod>/`, so re-evaluation never has to open an archive.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use striptease_core::fsutil::write_atomic;
use striptease_core::{EntryState, ModEntry};
use striptease_fomod::{
    Choices, Context, FileState, ModuleConfig, Record, RecordSource, evaluate, repeatable, review,
};
use striptease_index::LoadedProfile;
use striptease_installer::download::{
    self, DownloadMeta, KindCache, is_archive, mark_installed, meta_path, name_candidates,
};
use striptease_installer::tags::TagStore;
use striptease_installer::{
    Archive, FomodFiles, FomodPackage, IMAGE_MAX, InstallError, Layout, Mode, ReadProgress,
    install, plan,
};
use striptease_knowledge::{ArchiveInfo, FomodChoice, Knowledge, json_file_name};

use crate::edit::{EditResult, check_writable, commit, result, trash_mods};
use crate::shared::config_dir;
use crate::{Job, Json, Session, analysis, err, session};

// ----- shared helpers ------------------------------------------------------------------

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Parsed configurations by path, valid while size and modification time match.
type ConfigCache = HashMap<PathBuf, ((u64, i64), Arc<ModuleConfig>)>;
static CONFIGS: LazyLock<Mutex<ConfigCache>> = LazyLock::new(Default::default);

/// What was read from an archive for its installer.
pub(crate) struct InstallerFiles {
    files: FomodFiles,
    /// Images read later, by entry. Locked while reading, so that a second request waits
    /// instead of unpacking the archive again.
    images: Mutex<HashMap<usize, Vec<u8>>>,
}

impl InstallerFiles {
    /// Bytes held by images (0 while they are being read).
    fn image_bytes(&self) -> usize {
        let later = self
            .images
            .try_lock()
            .map_or(0, |m| m.values().map(Vec::len).sum());
        later + self.files.images.values().map(Vec::len).sum::<usize>()
    }
}

/// Installer files by archive, valid while size and modification time match: an archive
/// is inspected first and its installer opened later (after an apply left it, too).
type FomodCache = HashMap<PathBuf, ((u64, i64), Arc<InstallerFiles>)>;
static FOMODS: LazyLock<Mutex<FomodCache>> = LazyLock::new(Default::default);
const FOMODS_MAX: usize = 64;
const FOMODS_MAX_BYTES: usize = 256 << 20;

/// Archives being read for their installer, by the name the caller gave.
static READING: LazyLock<Mutex<HashMap<String, Arc<ReadProgress>>>> =
    LazyLock::new(Default::default);

/// The installer of an archive. `file` names the read for `archive_read_progress`.
pub(crate) fn load_package(
    archive: &Archive,
    layout: &Layout,
    file: &str,
) -> Result<(FomodPackage, Arc<InstallerFiles>), InstallError> {
    let stamp = download::size_mtime(&archive.path);
    if let Ok(c) = FOMODS.lock()
        && let Some((st, files)) = c.get(&archive.path)
        && Some(*st) == stamp
    {
        let files = files.clone();
        drop(c);
        return Ok((FomodPackage::load(archive, layout, &files.files)?, files));
    }
    let progress = Arc::<ReadProgress>::default();
    if let Ok(mut r) = READING.lock() {
        r.insert(file.to_string(), progress.clone());
    }
    let files = FomodFiles::read(archive, layout, &progress);
    if let Ok(mut r) = READING.lock() {
        r.remove(file);
    }
    let files = Arc::new(InstallerFiles {
        files: files?,
        images: Mutex::default(),
    });
    if let (Some(stamp), Ok(mut c)) = (stamp, FOMODS.lock()) {
        let held: usize = c.values().map(|(_, f)| f.image_bytes()).sum();
        if c.len() >= FOMODS_MAX || held + files.image_bytes() > FOMODS_MAX_BYTES {
            c.clear();
        }
        c.insert(archive.path.clone(), (stamp, files.clone()));
    }
    Ok((FomodPackage::load(archive, layout, &files.files)?, files))
}

/// How far reading an archive's installer is (`inspectArchive`, `fomodOpen`), in unpacked
/// bytes; `null` when it is not being read.
#[napi(
    catch_unwind,
    ts_return_type = "{ done: number; total: number } | null"
)]
pub fn archive_read_progress(file: String) -> napi::Result<Json> {
    let p = READING.lock().map_err(err)?.get(&file).cloned();
    Ok(Json(p.map_or(Value::Null, |p| {
        let (done, total) = p.get();
        json!({ "done": done, "total": total })
    })))
}

fn load_config(dir: &Path) -> Option<Arc<ModuleConfig>> {
    let path = dir.join("ModuleConfig.xml");
    let stamp = download::size_mtime(&path)?;
    if let Ok(c) = CONFIGS.lock()
        && let Some((st, cfg)) = c.get(&path)
        && *st == stamp
    {
        return Some(cfg.clone());
    }
    let cfg = Arc::new(ModuleConfig::parse(&fs::read(&path).ok()?).ok()?);
    if let Ok(mut c) = CONFIGS.lock() {
        c.insert(path, (stamp, cfg.clone()));
    }
    Some(cfg)
}

fn save_config(data_dir: &Path, mod_name: &str, raw: &[u8], info: Option<&[u8]>) {
    let dir = config_dir(data_dir, mod_name);
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let _ = write_atomic(&dir.join("ModuleConfig.xml"), raw);
    match info {
        Some(i) => {
            let _ = write_atomic(&dir.join("info.xml"), i);
        }
        None => {
            let _ = fs::remove_file(dir.join("info.xml"));
        }
    }
}

fn record_of(f: &FomodChoice) -> Record {
    serde_json::from_value(f.selection.clone()).unwrap_or_default()
}

fn store_record(kb: &mut Knowledge, mod_name: &str, r: &Record) -> napi::Result<()> {
    kb.set_fomod(
        mod_name,
        &FomodChoice {
            module_name: r.module.clone(),
            module_version: r.version.clone(),
            config_hash: r.config_hash.clone(),
            selection: serde_json::to_value(r).map_err(err)?,
            recorded_at: now(),
        },
    )
    .map_err(err)
}

/// Records a mod's installer choices: the record, a copy of the installer configuration
/// and the FOMOD mark.
fn remember(
    s: &Session,
    kb: &mut Knowledge,
    mod_name: &str,
    r: &Record,
    pkg: &FomodPackage,
) -> napi::Result<()> {
    store_record(kb, mod_name, r)?;
    save_config(
        &s.profile.instance.data_dir(),
        mod_name,
        &pkg.raw_config,
        pkg.raw_info.as_deref(),
    );
    set_fomod_name(s, mod_name, true)
}

/// `.striptease/fomod-state.json`: dismissed review items and whether the import of
/// other tools' records was offered.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FomodState {
    #[serde(default)]
    import_offered: bool,
    /// Mod name → dismissed review item keys.
    #[serde(default)]
    dismissed: BTreeMap<String, Vec<String>>,
}

impl FomodState {
    fn path(data_dir: &Path) -> PathBuf {
        data_dir.join("fomod-state.json")
    }

    fn load(data_dir: &Path) -> Self {
        fs::read(Self::path(data_dir))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default()
    }

    fn save(&self, data_dir: &Path) -> napi::Result<()> {
        let json = serde_json::to_vec_pretty(self).map_err(err)?;
        write_atomic(&Self::path(data_dir), &json).map_err(err)
    }
}

fn set_fomod_name(s: &Session, name: &str, on: bool) -> napi::Result<()> {
    s.shared.mark_fomod(name, on)
}

// ----- FOMOD condition context ---------------------------------------------------------------

/// Answers installer conditions from the profile: the virtual `Data` tree (without the
/// mod being (re)installed) and `plugins.txt`.
pub(crate) struct TreeContext {
    profile: Arc<LoadedProfile>,
    exclude: Option<u32>,
    /// Lowercased plugin name → enabled.
    plugins: HashMap<String, bool>,
    version: Option<String>,
}

impl TreeContext {
    pub(crate) fn new(s: &Session, exclude_mod: Option<&str>) -> Self {
        let profile = s.profile.clone();
        let exclude = exclude_mod.and_then(|n| {
            profile
                .mods
                .iter()
                .find(|m| m.name.eq_ignore_ascii_case(n))
                .and_then(|m| m.origin)
        });
        let plugins = profile
            .instance
            .plugin_files(&profile.profile)
            .0
            .map(|t| {
                striptease_core::pluginlist::parse_plugins_txt(&t)
                    .into_iter()
                    .map(|(n, on)| (n.to_lowercase(), on))
                    .collect()
            })
            .unwrap_or_default();
        let version = s
            .analysis
            .read()
            .ok()
            .and_then(|a| a.as_ref()?.game_runtime())
            .map(|v| v.to_string());
        TreeContext {
            profile,
            exclude,
            plugins,
            version,
        }
    }
}

impl Context for TreeContext {
    fn file_state(&self, path: &str) -> FileState {
        let tree = &self.profile.tree;
        let present = tree
            .node(striptease_tree::ROOT)
            .lookup(path)
            .filter(|&n| !tree.node(n).is_dir())
            .is_some_and(|n| {
                tree.node(n)
                    .providers()
                    .iter()
                    .any(|&o| Some(o) != self.exclude)
            });
        if !present {
            return FileState::Missing;
        }
        let lower = path
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(path)
            .to_lowercase();
        let is_plugin = [".esp", ".esm", ".esl"].iter().any(|x| lower.ends_with(x));
        if is_plugin && self.plugins.get(&lower) == Some(&false) {
            FileState::Inactive
        } else {
            FileState::Active
        }
    }

    fn game_version(&self) -> Option<String> {
        self.version.clone()
    }
}

// ----- downloads ------------------------------------------------------------------------

#[napi(object)]
pub struct DownloadRow {
    /// File name in the downloads folder.
    pub file: String,
    pub size: f64,
    /// Modification time (seconds since 1970).
    pub mtime: f64,
    /// `simple`, `fomod`, `bain`, `unknown`, `empty`, `broken`; `None` = not known yet.
    pub kind: Option<String>,
    pub mod_name: String,
    /// File title on Nexus.
    pub name: String,
    pub version: String,
    pub mod_id: Option<i64>,
    pub is_main: bool,
    pub installed: bool,
    pub removed: bool,
    /// Mod of this profile installed from this file.
    pub installed_as: Option<String>,
    pub file_id: Option<i64>,
    /// Download tag ids (by hand or by keyword).
    pub tags: Vec<String>,
    /// A tag protects it from deleting.
    pub protected: bool,
    /// A tag pins it to the top.
    pub pinned: bool,
}

/// File name of a path as MO2 stores it (`installationFile` may be a full path).
fn file_name_of(p: &str) -> &str {
    p.rsplit(['/', '\\']).next().unwrap_or(p)
}

pub(crate) fn file_key(p: &str) -> String {
    file_name_of(p).to_lowercase()
}

/// Lowercased file name → path, for the downloads folder (MO2 stores
/// `installationFile` in lower case; the file system may be case-sensitive).
fn downloads_by_key(dir: &Path) -> HashMap<String, PathBuf> {
    fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| (e.file_name().to_string_lossy().to_lowercase(), e.path()))
                .collect()
        })
        .unwrap_or_default()
}

/// The downloads folder, newest first. Archive kinds come from the cache (seeded from
/// MO2 Improved); unknown ones are filled by [`detect_download_kinds`].
#[napi(ts_return_type = "Promise<DownloadRow[]>")]
pub fn downloads_list(handle: u32) -> AsyncTask<Job<Vec<DownloadRow>>> {
    Job::new(move || {
        let s = session(handle)?;
        let inst = &s.profile.instance;
        let dir = &inst.downloads_dir;
        let files: Vec<PathBuf> = match fs::read_dir(dir) {
            Ok(rd) => rd
                .flatten()
                .map(|e| e.path())
                .filter(|p| is_archive(p) && p.is_file())
                .collect(),
            Err(_) => return Ok(Vec::new()),
        };
        let mut cache = KindCache::load(&inst.data_dir());
        cache.seed_mo2_improved(&inst.root, dir);
        cache.save();
        let tags = TagStore::open(&inst.data_dir());
        let by_file: HashMap<String, &str> = s
            .profile
            .mods
            .iter()
            .filter(|m| !m.meta.installation_file.is_empty())
            .map(|m| (file_key(&m.meta.installation_file), m.name.as_str()))
            .collect();
        let mut rows: Vec<DownloadRow> = files
            .par_iter()
            .map(|p| {
                let (size, mtime) = download::size_mtime(p).unwrap_or((0, 0));
                let meta = DownloadMeta::read(p).unwrap_or_default();
                let file = p
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let own = tags.of(&file);
                DownloadRow {
                    tags: own.iter().map(|t| t.id.clone()).collect(),
                    protected: own.iter().any(|t| t.protected),
                    pinned: own.iter().any(|t| t.pin),
                    file_id: (meta.file_id > 0).then_some(meta.file_id),
                    kind: cache.get(p).map(str::to_string),
                    installed_as: by_file.get(&file.to_lowercase()).map(|s| s.to_string()),
                    file,
                    size: size as f64,
                    mtime: mtime as f64,
                    mod_name: meta.mod_name,
                    name: meta.name,
                    version: meta.version,
                    mod_id: (meta.mod_id > 0).then_some(meta.mod_id),
                    is_main: meta.is_main,
                    installed: meta.installed,
                    removed: meta.removed,
                }
            })
            .collect();
        rows.sort_by(|a, b| {
            b.mtime
                .total_cmp(&a.mtime)
                .then_with(|| a.file.cmp(&b.file))
        });
        Ok(rows)
    })
}

/// Lists archives (without extracting) to tell simple, BAIN and FOMOD archives apart;
/// results are cached by size and modification time.
#[napi(ts_return_type = "Promise<string[]>")]
pub fn detect_download_kinds(handle: u32, files: Vec<String>) -> AsyncTask<Job<Vec<String>>> {
    Job::new(move || {
        let s = session(handle)?;
        let inst = &s.profile.instance;
        let kinds: Vec<(PathBuf, String)> = files
            .par_iter()
            .map(|f| {
                let p = inst.downloads_dir.join(f);
                let kind = match Archive::open(&p) {
                    Ok(a) => a.layout().kind().to_string(),
                    Err(_) => "broken".to_string(),
                };
                (p, kind)
            })
            .collect();
        let mut cache = KindCache::load(&inst.data_dir());
        for (p, k) in &kinds {
            cache.set(p, k);
        }
        cache.save();
        Ok(kinds.into_iter().map(|(_, k)| k).collect())
    })
}

/// Resolves a download: a bare file name lives in the downloads folder, anything else
/// is a path (files dropped from outside).
pub(crate) fn archive_path(s: &Session, file: &str) -> PathBuf {
    let p = Path::new(file);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        s.profile.instance.downloads_dir.join(file)
    }
}

/// Copies an archive from outside into the downloads folder, unless a file of that name
/// and size is already there (`fs::copy` uses `copy_file_range`, a reflink where the
/// file system supports it). A different file of the same name is never overwritten.
fn copy_to_downloads(dir: &Path, src: &Path, name: &str) -> std::io::Result<()> {
    let dest = dir.join(name);
    if let Ok(m) = fs::metadata(&dest) {
        let same = fs::metadata(src).is_ok_and(|s| s.len() == m.len());
        return if same {
            Ok(())
        } else {
            Err(std::io::Error::other(format!(
                "a different file named '{name}' is already in the downloads folder"
            )))
        };
    }
    fs::create_dir_all(dir)?;
    let part = dir.join(format!("{name}.striptease-part"));
    fs::copy(src, &part)?;
    fs::rename(&part, &dest)
}

pub(crate) fn in_downloads(s: &Session, p: &Path) -> bool {
    p.parent()
        .is_some_and(|d| d == s.profile.instance.downloads_dir.as_path())
}

/// Marks a download that was installed some other way than as a mod (a tool into the
/// tools folder) as installed, so the downloads list shows the check mark. Archives
/// outside the downloads folder are left alone. Clearing tags come off, as for mods.
pub(crate) fn mark_tool_download(s: &Session, path: &Path) {
    if !in_downloads(s, path) {
        return;
    }
    let _ = mark_installed(path);
    let data_dir = s.profile.instance.data_dir();
    let Some(file_name) = path.file_name().map(|n| n.to_string_lossy().into_owned()) else {
        return;
    };
    TagStore::finish_install(&data_dir, &file_name);
}

/// Everything the install dialog needs: kind, name suggestions, an existing mod with
/// that name or from this file, data root candidates, BAIN packages.
#[napi(ts_return_type = "Promise<any>")]
pub fn inspect_archive(handle: u32, file: String) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let path = archive_path(&s, &file);
        let a = Archive::open(&path).map_err(err)?;
        let layout = a.layout();
        let mut cache = KindCache::load(&s.profile.instance.data_dir());
        cache.set(&path, layout.kind());
        cache.save();
        let fomod = match &layout {
            Layout::Fomod { .. } => load_package(&a, &layout, &file).ok().map(|(p, _)| p),
            _ => None,
        };
        let fomod_name = fomod.as_ref().map(|p| {
            p.info
                .as_ref()
                .map(|i| i.name.clone())
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| p.config.name.clone())
        });
        let meta = DownloadMeta::read(&path);
        let (suggested, candidates) = name_candidates(&path, meta.as_ref(), fomod_name.as_deref());
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let mods = &s.profile.mods;
        // The installed mod this download belongs to: the one with the suggested name, else
        // the one installed from this file, else an earlier version under another name.
        let find = |f: &dyn Fn(&striptease_index::ModRow) -> bool| {
            mods.iter()
                .position(|m| !m.is_separator && m.state != EntryState::Unmanaged && f(m))
        };
        let installed = find(&|m| m.name.eq_ignore_ascii_case(&suggested))
            .or_else(|| find(&|m| file_key(&m.meta.installation_file) == file_name.to_lowercase()))
            .or_else(|| {
                let d = meta.as_ref().filter(|d| d.mod_id > 0)?;
                find(&|m| {
                    m.meta.mod_id == Some(d.mod_id) && download::is_earlier_version(d, &m.name)
                })
            });
        let mut folders = a.folders();
        folders.truncate(2000);
        let root = match &layout {
            Layout::Simple { root }
            | Layout::Game { root }
            | Layout::Unknown { root }
            | Layout::Fomod { root, .. } => Some(root.clone()),
            _ => None,
        };
        let packages = match &layout {
            Layout::Bain { packages } => packages.clone(),
            _ => Vec::new(),
        };
        let total = a.total_size();
        Ok(Json(json!({
            "file": file_name,
            "path": path.to_string_lossy(),
            "inDownloads": in_downloads(&s, &path),
            "format": format!("{:?}", a.format),
            "kind": layout.kind(),
            "root": root,
            "folders": folders,
            "topFolders": a.folders_below(""),
            "packages": packages,
            "fomodName": fomod_name,
            "fomodVersion": fomod.as_ref().map(|p| p.version()),
            "suggested": suggested,
            "candidates": candidates,
            "installed": installed.map(|i| json!({ "index": i, "name": mods[i].name })),
            "files": a.file_count(),
            "size": total,
            "meta": meta,
        })))
    })
}

// ----- FOMOD wizard ---------------------------------------------------------------------

struct Wizard {
    handle: u32,
    archive: Archive,
    pkg: FomodPackage,
    ctx: TreeContext,
    files: Arc<InstallerFiles>,
}

static WIZARDS: LazyLock<Mutex<HashMap<u32, Arc<Wizard>>>> = LazyLock::new(Default::default);
static NEXT_WIZARD: AtomicU32 = AtomicU32::new(1);

fn wizard(id: u32) -> napi::Result<Arc<Wizard>> {
    WIZARDS
        .lock()
        .map_err(err)?
        .get(&id)
        .cloned()
        .ok_or_else(|| err("the installer was closed"))
}

#[napi(object)]
#[derive(Clone)]
pub struct GroupChoice {
    pub step: u32,
    pub group: u32,
    pub plugins: Vec<u32>,
}

fn to_choices(v: &[GroupChoice]) -> Choices {
    v.iter()
        .map(|c| {
            (
                (c.step as usize, c.group as usize),
                c.plugins.iter().map(|&p| p as usize).collect(),
            )
        })
        .collect()
}

fn from_choices(c: &Choices) -> Vec<GroupChoice> {
    let mut v: Vec<GroupChoice> = c
        .iter()
        .map(|(&(s, g), p)| GroupChoice {
            step: s as u32,
            group: g as u32,
            plugins: p.iter().map(|&x| x as u32).collect(),
        })
        .collect();
    v.sort_by_key(|c| (c.step, c.group));
    v
}

/// The stored record of a mod, if any.
fn stored_record(s: &Session, mod_name: &str) -> Option<Record> {
    let kb = Knowledge::open(&s.profile.instance.data_dir()).ok()?;
    kb.mod_record(mod_name).ok()?.fomod.as_ref().map(record_of)
}

/// Opens the FOMOD installer of an archive. `mod_name` is the mod being installed or
/// reinstalled: its files do not count for conditions, and its recorded choices are
/// offered ("Use previous choices") and shown green/yellow.
#[napi(ts_return_type = "Promise<any>")]
pub fn fomod_open(handle: u32, file: String, mod_name: Option<String>) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let path = archive_path(&s, &file);
        let archive = Archive::open(&path).map_err(err)?;
        let layout = archive.layout();
        let (pkg, files) = load_package(&archive, &layout, &file).map_err(err)?;
        let ctx = TreeContext::new(&s, mod_name.as_deref());
        let previous = mod_name.as_deref().and_then(|n| stored_record(&s, n));
        let cfg = &pkg.config;
        let steps: Vec<Value> = cfg
            .steps
            .iter()
            .map(|st| {
                json!({
                    "name": st.name,
                    "groups": st.groups.iter().map(|g| json!({
                        "name": g.name,
                        "kind": g.kind,
                        "plugins": g.plugins.iter().map(|p| json!({
                            "name": p.name,
                            "description": p.description,
                            "image": p.image,
                        })).collect::<Vec<_>>(),
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();
        let prev = previous.as_ref().map(|r| {
            let marks: Vec<[u32; 4]> = r
                .previous(cfg)
                .into_iter()
                .map(|((s, g, p), on)| [s as u32, g as u32, p as u32, on as u32])
                .collect();
            json!({
                "source": r.source,
                "confidence": r.confidence,
                "sameInstaller": !r.config_hash.is_empty() && r.config_hash == cfg.hash,
                "repeatable": repeatable(cfg, r, &ctx),
                "hasChoices": r.has_choices(),
                "marks": marks,
                "none": r.chose_none(cfg),
                "choices": from_choices(&r.choices(cfg)).into_iter().map(|c| json!({
                    "step": c.step, "group": c.group, "plugins": c.plugins,
                })).collect::<Vec<_>>(),
            })
        });
        let info = pkg.info.clone().unwrap_or_default();
        let view = json!({
            "module": if cfg.name.is_empty() { info.name.clone() } else { cfg.name.clone() },
            "version": info.version,
            "author": info.author,
            "website": info.website,
            "description": info.description,
            "image": cfg.image,
            "steps": steps,
            "previous": prev,
        });
        let id = NEXT_WIZARD.fetch_add(1, Ordering::Relaxed);
        WIZARDS.lock().map_err(err)?.insert(
            id,
            Arc::new(Wizard {
                handle,
                archive,
                pkg,
                ctx,
                files,
            }),
        );
        let mut view = view;
        view["id"] = json!(id);
        Ok(Json(view))
    })
}

/// Evaluates the wizard with the given choices: visible steps, plugin types,
/// selections (defaults where nothing was chosen), file count, missing sources.
#[napi(catch_unwind, ts_return_type = "any")]
pub fn fomod_evaluate(id: u32, choices: Vec<GroupChoice>) -> napi::Result<Json> {
    let w = wizard(id)?;
    let eval = evaluate(&w.pkg.config, &w.ctx, &to_choices(&choices));
    let (files, missing) = w.pkg.plan(&eval, &w.ctx);
    Ok(Json(json!({
        "steps": eval.steps,
        "flags": eval.flags,
        "dependenciesMet": eval.dependencies_met,
        "files": files.len(),
        "missing": missing,
    })))
}

pub(crate) fn mime(path: &str) -> &'static str {
    let l = path.to_lowercase();
    match l.rsplit('.').next().unwrap_or_default() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    }
}

pub(crate) fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// Images of the wizard as data URLs (the renderer only loads images from data URLs),
/// read in one pass over the archive and cached. Missing images map to `null`.
#[napi(ts_return_type = "Promise<Record<string, string | null>>")]
pub fn fomod_images(id: u32, paths: Vec<String>) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let w = wizard(id)?;
        let shown = |p: &str| {
            w.pkg
                .entry(p)
                .filter(|&i| w.archive.entry(i).is_some_and(|e| e.size <= IMAGE_MAX))
        };
        let first = &w.files.files.images;
        let mut later = w.files.images.lock().map_err(err)?;
        let missing = |i: &usize| !first.contains_key(i) && !later.contains_key(i);
        let mut todo: Vec<usize> = paths
            .iter()
            .filter_map(|p| shown(p))
            .filter(missing)
            .collect();
        // One pass through a solid archive for the images of all steps, not one per step.
        if todo.iter().any(|&i| !w.archive.is_independent(i)) {
            let plugins = w.pkg.config.steps.iter().flat_map(|s| &s.groups);
            let all = plugins
                .flat_map(|g| &g.plugins)
                .filter_map(|p| p.image.as_deref());
            todo.extend(all.filter_map(shown).filter(missing));
        }
        if !todo.is_empty() {
            later.extend(w.archive.read(&todo).map_err(err)?);
        }
        let mut out = serde_json::Map::new();
        for p in paths {
            let url = shown(&p)
                .and_then(|i| first.get(&i).or_else(|| later.get(&i)))
                .map(|d| format!("data:{};base64,{}", mime(&p), base64(d)));
            out.insert(p, json!(url));
        }
        Ok(Json(Value::Object(out)))
    })
}

#[napi(catch_unwind)]
pub fn fomod_close(id: u32) -> napi::Result<()> {
    WIZARDS.lock().map_err(err)?.remove(&id);
    Ok(())
}

// ----- installing -----------------------------------------------------------------------

#[napi(object)]
pub struct InstallOptions {
    /// Download file name, or a full path for files from elsewhere.
    pub file: String,
    pub name: String,
    /// `new`, `replace` or `merge`.
    pub mode: String,
    /// Folder of the archive that becomes the mod's root (archives without packages or
    /// installer; default: as detected).
    pub data_root: Option<String>,
    /// `data_root` is laid out like the game folder: only its `Data` folder becomes the
    /// mod's root, the rest goes next to the game's executable (the mod's `Root/`).
    pub game_folder: Option<bool>,
    /// BAIN packages in install order.
    pub packages: Option<Vec<String>>,
    /// Open FOMOD wizard and its choices.
    pub wizard: Option<u32>,
    pub choices: Option<Vec<GroupChoice>>,
    /// Only store the wizard's choices for the mod, install nothing.
    pub save_only: Option<bool>,
    /// Insert position in the full list (new mods; default: the end).
    pub target: Option<u32>,
    /// Insert at the end of this separator's block instead.
    pub into: Option<u32>,
    /// Enable the mod (new mods are disabled by default, like in MO2).
    pub enable: Option<bool>,
}

#[napi(object)]
pub struct InstallResult {
    pub edit: EditResult,
    /// Index of the mod in the full list after the install.
    pub index: Option<u32>,
    pub name: String,
    pub files: u32,
    pub bytes: f64,
    /// FOMOD sources the configuration names but the archive lacks.
    pub missing: Vec<String>,
    /// Plugin files (`.esp`/`.esm`/`.esl`) at the top of the installed mod.
    pub plugins: Vec<String>,
    /// Where the replaced folder went (`.striptease/trash/mods/…`).
    pub trashed: Option<String>,
}

/// Whether the game loads a file of this name as a plugin.
pub(crate) fn is_plugin_file(name: &str) -> bool {
    let l = name.to_lowercase();
    l.ends_with(".esp") || l.ends_with(".esm") || l.ends_with(".esl")
}

/// Plugin files at the top of a mod folder, sorted by name.
fn mod_plugins(dir: &Path) -> Vec<String> {
    let mut out: Vec<String> = fs::read_dir(dir)
        .map(|it| {
            it.flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| is_plugin_file(n))
                .collect()
        })
        .unwrap_or_default();
    out.sort_by_key(|n| n.to_lowercase());
    out
}

/// Insert position for a new mod: the end of `into`'s block, or `target` moved out of
/// mod groups (a group behaves like one mod).
fn insert_position(s: &Session, target: Option<u32>, into: Option<u32>) -> usize {
    let o = &s.outline;
    let n = s.profile.mods.len();
    if let Some(sep) = into.map(|i| i as usize).filter(|&i| i < n && o.is_sep[i]) {
        return o.block_end[sep] as usize;
    }
    let mut t = target.map_or(n, |t| (t as usize).min(n));
    loop {
        let snapped =
            (0..n).find(|&g| o.is_sep[g] && o.is_group[g] && g < t && t < o.block_end[g] as usize);
        match snapped {
            Some(g) => t = o.block_end[g] as usize,
            None => return t,
        }
    }
}

/// `gameName` for `meta.ini` when the download has no `.meta`: what the other mods use.
fn game_short_name(s: &Session) -> String {
    s.profile
        .mods
        .iter()
        .map(|m| m.meta.game_name.as_str())
        .find(|g| !g.is_empty())
        .unwrap_or(s.profile.instance.game_name.as_str())
        .to_string()
}

/// The files of `archive` with `root` as the mod's root (see [`InstallOptions`]).
fn plan_root(archive: &Archive, root: &str, game_folder: bool) -> Vec<(String, usize)> {
    let root = root.trim_matches('/');
    if game_folder {
        plan::game_folder(archive, root)
    } else {
        plan::simple(archive, root)
    }
}

/// The files an archive installs when nobody chooses anything.
pub(crate) fn plan_layout(
    archive: &Archive,
    layout: &Layout,
) -> napi::Result<Vec<(String, usize)>> {
    Ok(match layout {
        Layout::Game { root } => plan_root(archive, root, true),
        Layout::Simple { root } | Layout::Unknown { root } | Layout::Fomod { root, .. } => {
            plan_root(archive, root, false)
        }
        Layout::ReShade => {
            return Err(err(
                "a mod has to be built from ReShade's setup program first",
            ));
        }
        Layout::Bain { .. } | Layout::Empty => plan_root(archive, "", false),
    })
}

/// An archive's files on their way into a mod folder.
pub(crate) struct Placement<'a> {
    pub archive: &'a Archive,
    /// Mod-relative destination → archive entry index.
    pub files: Vec<(String, usize)>,
    pub name: &'a str,
    pub mode: Mode,
    /// The installer that chose the files, and what was chosen in it.
    pub fomod: Option<(&'a Record, &'a FomodPackage)>,
}

/// Unpacks a mod with its metadata and records where it came from. The mod lists are not
/// touched. An archive from outside is kept in the downloads folder, except those the app
/// keeps in its own folder.
pub(crate) fn place(s: &Session, p: Placement<'_>) -> napi::Result<install::Outcome> {
    let Placement {
        archive,
        files,
        name,
        mode,
        fomod,
    } = p;
    if files.is_empty() {
        return Err(err("nothing to install: no files were selected"));
    }

    let inst = &s.profile.instance;
    let data_dir = inst.data_dir();
    let path = &archive.path;
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let outcome = install::install(install::Request {
        archive,
        files,
        mods_dir: &inst.mods_dir,
        name,
        mode,
        data_dir: &data_dir,
    })
    .map_err(err)?;

    let mut meta = DownloadMeta::read(path);
    // No Nexus id next to the archive: read id and version from a Nexus archive name
    // (PLAN Phase 9, AutoMeta), so update checks work for it.
    if meta.as_ref().is_none_or(|m| m.mod_id <= 0)
        && let Some(a) = striptease_nexus::meta::parse_archive_name(&file_name)
    {
        let m = meta.get_or_insert_with(DownloadMeta::default);
        m.mod_id = a.mod_id;
        if m.version.is_empty() {
            m.version = a.version;
        }
        if m.repository.is_empty() {
            m.repository = "Nexus".into();
        }
    }
    let category = meta.as_ref().filter(|m| m.category > 0).and_then(|m| {
        install::nexus_category_map(&inst.root)
            .get(&m.category)
            .copied()
    });
    install::write_meta(
        &outcome.mod_dir,
        &file_name,
        meta.as_ref(),
        &game_short_name(s),
        category,
    )
    .map_err(err)?;
    if in_downloads(s, path) {
        if meta_path(path).is_file() {
            let _ = mark_installed(path);
        }
        // "Install later" and other clearing tags come off once installed.
        TagStore::finish_install(&data_dir, &file_name);
    } else if !path.starts_with(&data_dir) {
        // Like MO2: an archive dropped from outside is kept in the downloads folder, so
        // reinstalling and reconstructing find it (records name the file only).
        // Not fatal: the mod is installed either way.
        let _ = copy_to_downloads(&s.profile.instance.downloads_dir, path, &file_name);
    }
    let mut kb = Knowledge::open(&data_dir).map_err(err)?;
    let _ = kb.set_archive(
        name,
        &ArchiveInfo {
            name: file_name,
            size: download::size_mtime(path).map(|(s, _)| s as i64),
            hash: None,
            nexus_mod_id: meta.as_ref().map(|m| m.mod_id).filter(|&i| i > 0),
            nexus_file_id: meta.as_ref().map(|m| m.file_id).filter(|&i| i > 0),
        },
    );
    match fomod {
        Some((record, pkg)) => remember(s, &mut kb, name, record, pkg)?,
        // A non-FOMOD install replaces a FOMOD one: the old choices no longer apply.
        None if mode == Mode::Replace => {
            let _ = kb.clear_fomod(name);
            let _ = fs::remove_dir_all(config_dir(&data_dir, name));
            set_fomod_name(s, name, false)?;
        }
        None => {}
    }
    Ok(outcome)
}

fn do_install(handle: u32, s: &Arc<Session>, o: InstallOptions) -> napi::Result<InstallResult> {
    check_writable(s)?;
    let inst = &s.profile.instance;
    let data_dir = inst.data_dir();
    let mode = match o.mode.as_str() {
        "replace" => Mode::Replace,
        "merge" => Mode::Merge,
        _ => Mode::New,
    };
    let title = download::tidy_name(o.name.trim());
    striptease_core::profile::validate_name(&title).map_err(err)?;
    if title.ends_with("_separator") {
        return Err(err("mod names must not end in _separator"));
    }
    let existing = s
        .profile
        .mods
        .iter()
        .position(|m| !m.is_separator && m.name.eq_ignore_ascii_case(&title));
    let name = match (mode, existing) {
        (Mode::New, Some(_)) => {
            return Err(err(format!("a mod named '{title}' already exists")));
        }
        (Mode::New, None) if inst.mod_path(&title).exists() => {
            return Err(err(format!(
                "a folder named '{title}' already exists in mods"
            )));
        }
        (Mode::New, None) => title.clone(),
        (_, Some(i)) => s.profile.mods[i].name.clone(),
        (_, None) => return Err(err(format!("there is no mod named '{title}'"))),
    };

    // What to install.
    let wiz = o.wizard.map(wizard).transpose()?;
    if let Some(w) = &wiz
        && w.handle != handle
    {
        return Err(err("the installer belongs to another session"));
    }
    let opened;
    let archive: &Archive = match &wiz {
        Some(w) => &w.archive,
        None => {
            opened = Archive::open(archive_path(s, &o.file)).map_err(err)?;
            &opened
        }
    };
    let file_name = archive.file_name();
    let mut record: Option<Record> = None;
    let mut missing = Vec::new();
    let files = match &wiz {
        Some(w) => {
            let choices = to_choices(o.choices.as_deref().unwrap_or_default());
            let eval = evaluate(&w.pkg.config, &w.ctx, &choices);
            let (files, miss) = w.pkg.plan(&eval, &w.ctx);
            missing = miss;
            let mut r = Record::from_eval(&w.pkg.config, &eval);
            r.source = RecordSource::Installer;
            r.version = w.pkg.version();
            r.archive.clone_from(&file_name);
            r.files = files.iter().map(|(d, _)| d.clone()).collect();
            record = Some(r);
            files
        }
        None => {
            if let Some(p) = o.packages.as_ref().filter(|p| !p.is_empty()) {
                plan::bain(archive, p)
            } else {
                match o.data_root.as_deref() {
                    Some(r) => plan_root(archive, r, o.game_folder.unwrap_or(false)),
                    None => plan_layout(archive, &archive.layout())?,
                }
            }
        }
    };

    if o.save_only.unwrap_or(false) {
        let (Some(r), Some(w)) = (&record, &wiz) else {
            return Err(err("nothing to save"));
        };
        if existing.is_none() {
            return Err(err(format!("there is no mod named '{title}'")));
        }
        let mut kb = Knowledge::open(&data_dir).map_err(err)?;
        remember(s, &mut kb, &name, r, &w.pkg)?;
        analysis::refresh_flags(&*session(handle)?)?;
        let s = session(handle)?;
        return Ok(InstallResult {
            edit: result(&s)?,
            index: existing.map(|i| i as u32),
            name,
            files: 0,
            bytes: 0.0,
            missing,
            plugins: Vec::new(),
            trashed: None,
        });
    }
    let outcome = place(
        s,
        Placement {
            archive,
            files,
            name: &name,
            mode,
            fomod: record.as_ref().zip(wiz.as_ref().map(|w| &w.pkg)),
        },
    )?;
    if let Some(id) = o.wizard {
        WIZARDS.lock().map_err(err)?.remove(&id);
    }

    // The mod list.
    let mut entries = s.profile.entries();
    let enable = o.enable.unwrap_or(false);
    match existing {
        Some(i) => {
            if enable && entries[i].state == EntryState::Disabled {
                entries[i].state = EntryState::Enabled;
            }
        }
        None => {
            let pos = insert_position(s, o.target, o.into);
            // A block that ends at an explicit `last` member grows to the new mod.
            if let Some(sep) = o
                .into
                .map(|i| i as usize)
                .filter(|&i| i < entries.len() && s.outline.is_sep[i])
            {
                s.shared.edit_layouts(|layouts| {
                    if let Some(l) = layouts
                        .get_mut(&entries[sep].name)
                        .filter(|l| l.last.is_some())
                    {
                        l.last = Some(name.clone());
                        l.write(&inst.mod_path(&entries[sep].name)).map_err(err)?;
                    }
                    Ok(())
                })?;
            }
            entries.insert(
                pos,
                ModEntry {
                    name: name.clone(),
                    state: if enable {
                        EntryState::Enabled
                    } else {
                        EntryState::Disabled
                    },
                    is_separator: false,
                    priority: 0,
                },
            );
            for p in inst.profiles().map_err(err)? {
                if p == s.profile.profile {
                    continue;
                }
                let mut list = inst.mod_list(&p).map_err(err)?;
                if !list.iter().any(|e| e.name == name) {
                    list.push(ModEntry {
                        name: name.clone(),
                        state: EntryState::Disabled,
                        is_separator: false,
                        priority: 0,
                    });
                    inst.write_mod_list(&p, &list).map_err(err)?;
                }
            }
        }
    }
    let new = commit(handle, s, entries, &[name.as_str()])?;
    let index = new.profile.mods.iter().position(|m| m.name == name);
    Ok(InstallResult {
        edit: result(&new)?,
        index: index.map(|i| i as u32),
        name,
        files: outcome.files as u32,
        bytes: outcome.bytes as f64,
        missing,
        plugins: mod_plugins(&outcome.mod_dir),
        trashed: outcome.trashed.map(|p| p.to_string_lossy().into_owned()),
    })
}

/// Installs an archive (simple, BAIN or through an open FOMOD wizard) as a new mod,
/// replacing a mod (old folder to the trash, `meta.ini` kept) or merged into it.
#[napi(ts_return_type = "Promise<InstallResult>")]
pub fn install_archive(handle: u32, options: InstallOptions) -> AsyncTask<Job<InstallResult>> {
    Job::new(move || {
        let first = session(handle)?;
        let shared = first.shared.clone();
        let _guard = shared.serialize_edits()?;
        let s = session(handle)?;
        do_install(handle, &s, options)
    })
}

// ----- records ----------------------------------------------------------------------------

/// The FOMOD record of a mod (for the details panel), or `null`.
#[napi(catch_unwind, ts_return_type = "any")]
pub fn fomod_record(handle: u32, index: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let m = s
        .profile
        .mods
        .get(index as usize)
        .ok_or_else(|| err("index out of range"))?;
    let data_dir = s.profile.instance.data_dir();
    let kb = Knowledge::open(&data_dir).map_err(err)?;
    let rec = kb.mod_record(&m.name).map_err(err)?;
    let archive = rec
        .archive
        .as_ref()
        .map(|a| a.name.clone())
        .filter(|n| !n.is_empty())
        .or_else(|| {
            Some(file_name_of(&m.meta.installation_file).to_string()).filter(|n| !n.is_empty())
        });
    let archive_exists = archive.as_deref().is_some_and(|a| {
        striptease_core::fsutil::join_case_insensitive(&s.profile.instance.downloads_dir, a)
            .is_file()
    });
    Ok(Json(json!({
        "record": rec.fomod.as_ref().map(record_of),
        "recordedAt": rec.fomod.as_ref().map(|f| f.recorded_at),
        "hasConfig": config_dir(&data_dir, &m.name).join("ModuleConfig.xml").is_file(),
        "fomodPlus": m.meta.fomod_plus.is_some(),
        "archive": archive,
        "archiveExists": archive_exists,
    })))
}

/// Marks mods as installed with FOMOD (without choices) or removes the mark and any
/// recorded choices. Returns the number of visible rows.
#[napi(ts_return_type = "Promise<number>")]
pub fn set_fomod_marker(handle: u32, indices: Vec<u32>, on: bool) -> AsyncTask<Job<u32>> {
    Job::new(move || {
        let s = session(handle)?;
        check_writable(&s)?;
        let data_dir = s.profile.instance.data_dir();
        let mut kb = Knowledge::open(&data_dir).map_err(err)?;
        for &i in &indices {
            let Some(m) = s.profile.mods.get(i as usize).filter(|m| !m.is_separator) else {
                continue;
            };
            if on {
                if kb.mod_record(&m.name).map_err(err)?.fomod.is_none() {
                    let r = Record {
                        source: RecordSource::Manual,
                        ..Default::default()
                    };
                    store_record(&mut kb, &m.name, &r)?;
                }
            } else {
                kb.clear_fomod(&m.name).map_err(err)?;
                let _ = fs::remove_dir_all(config_dir(&data_dir, &m.name));
            }
            set_fomod_name(&s, &m.name, on)?;
        }
        analysis::refresh_flags(&*session(handle)?)
    })
}

/// Choices the user made (in an installer, or imported from one), not worked out later.
fn made_by_user(r: &Record) -> bool {
    r.has_choices() && r.source != RecordSource::Reconstructed
}

/// Stores choices that were worked out for an installed mod (nothing is installed):
/// only the given groups, checked against the open installer. The user's own choices are
/// kept unless `force`. Returns `{ status: "saved" | "kept" }`.
#[napi(ts_return_type = "Promise<any>")]
pub fn fomod_save_choices(
    id: u32,
    mod_name: String,
    choices: Vec<GroupChoice>,
    force: bool,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let w = wizard(id)?;
        let s = session(w.handle)?;
        check_writable(&s)?;
        if !s
            .profile
            .mods
            .iter()
            .any(|m| !m.is_separator && m.name == mod_name)
        {
            return Err(err(format!("there is no mod named '{mod_name}'")));
        }
        if !force
            && stored_record(&s, &mod_name)
                .as_ref()
                .is_some_and(made_by_user)
        {
            return Ok(Json(json!({ "mod": mod_name, "status": "kept" })));
        }
        let known = to_choices(&choices);
        let eval = evaluate(&w.pkg.config, &w.ctx, &known);
        let mut r = Record::from_known(&w.pkg.config, &eval, &known);
        if !r.has_choices() {
            return Err(err(
                "nothing to save: the installer shows none of these groups",
            ));
        }
        r.version = w.pkg.version();
        r.archive = w.archive.file_name();
        let mut kb = Knowledge::open(&s.profile.instance.data_dir()).map_err(err)?;
        remember(&s, &mut kb, &mod_name, &r, &w.pkg)?;
        drop(kb);
        analysis::refresh_flags(&*session(w.handle)?)?;
        Ok(Json(json!({ "mod": mod_name, "status": "saved" })))
    })
}

/// One mod's reconstruction: list index, report, record to store.
type Reconstructed = (usize, Value, Option<(Record, FomodPackage)>);

/// Reconstructs FOMOD choices from the download and the installed files. Records
/// from the installer or imports are kept unless `force`.
#[napi(ts_return_type = "Promise<any>")]
pub fn fomod_reconstruct(handle: u32, indices: Vec<u32>, force: bool) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        check_writable(&s)?;
        let inst = &s.profile.instance;
        let data_dir = inst.data_dir();
        let existing: HashMap<String, Record> = Knowledge::open(&data_dir)
            .and_then(|kb| kb.fomod_all())
            .map_err(err)?
            .into_iter()
            .map(|(n, f)| (n, record_of(&f)))
            .collect();
        let mods: Vec<usize> = indices
            .iter()
            .map(|&i| i as usize)
            .filter(|&i| i < s.profile.mods.len() && !s.profile.mods[i].is_separator)
            .collect();
        let downloads = downloads_by_key(&inst.downloads_dir);
        let results: Vec<Reconstructed> = mods
            .par_iter()
            .map(|&i| {
                let m = &s.profile.mods[i];
                let out = |status: &str, extra: Value| {
                    let mut v = json!({ "mod": m.name, "status": status });
                    if let (Value::Object(a), Value::Object(b)) = (&mut v, extra) {
                        a.extend(b);
                    }
                    v
                };
                if !force && existing.get(&m.name).is_some_and(made_by_user) {
                    return (i, out("kept", json!({})), None);
                }
                let file = file_name_of(&m.meta.installation_file).to_string();
                let Some(path) = downloads.get(&file.to_lowercase()).filter(|p| p.is_file()) else {
                    return (i, out("noArchive", json!({ "archive": file })), None);
                };
                let file = file_name_of(&path.to_string_lossy()).to_string();
                let a = match Archive::open(path) {
                    Ok(a) => a,
                    Err(e) => return (i, out("error", json!({ "error": e.to_string() })), None),
                };
                let layout = a.layout();
                let pkg = match load_package(&a, &layout, &path.to_string_lossy()) {
                    Ok((p, _)) => p,
                    Err(_) => return (i, out("notFomod", json!({})), None),
                };
                let ctx = TreeContext::new(&s, Some(&m.name));
                let dir = inst.mod_path(&m.name);
                let installed = plan::scan_installed(&dir);
                let d2 = dir.clone();
                let crc = move |p: &str| plan::crc_of(&d2, p);
                let r = striptease_fomod::reconstruct(
                    &pkg.config,
                    &ctx,
                    &pkg.sources,
                    &striptease_fomod::Installed {
                        files: installed,
                        crc: &crc,
                    },
                );
                let mut rec = r.record;
                rec.source = RecordSource::Reconstructed;
                rec.version = pkg.version();
                rec.archive = file;
                let v = out(
                    "saved",
                    json!({
                        "confidence": r.confidence,
                        "uncertain": rec.uncertain,
                    }),
                );
                (i, v, Some((rec, pkg)))
            })
            .collect();
        let mut kb = Knowledge::open(&data_dir).map_err(err)?;
        let mut list = Vec::new();
        for (i, v, rec) in results {
            if let Some((r, pkg)) = rec {
                let name = &s.profile.mods[i].name;
                remember(&s, &mut kb, name, &r, &pkg)?;
            }
            list.push(v);
        }
        drop(kb);
        analysis::refresh_flags(&*session(handle)?)?;
        Ok(Json(Value::Array(list)))
    })
}

// ----- re-evaluation -------------------------------------------------------------------

/// Re-evaluates the recorded FOMOD installers of the enabled mods against the current
/// mod list: options that became recommended, required or unusable, and steps that
/// would show now. Dismissed items are left out.
#[napi(ts_return_type = "Promise<any>")]
pub fn fomod_review(handle: u32) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let data_dir = s.profile.instance.data_dir();
        let records = Knowledge::open(&data_dir)
            .and_then(|kb| kb.fomod_all())
            .map_err(err)?;
        let state = FomodState::load(&data_dir);
        let index: HashMap<&str, usize> = s
            .profile
            .mods
            .iter()
            .enumerate()
            .filter(|(_, m)| m.state == EntryState::Enabled)
            .map(|(i, m)| (m.name.as_str(), i))
            .collect();
        let mut out: Vec<(usize, Value)> = records
            .par_iter()
            .filter_map(|(name, f)| {
                let &i = index.get(name.as_str())?;
                let rec = record_of(f);
                if !rec.has_choices() {
                    return None;
                }
                let cfg = load_config(&config_dir(&data_dir, name))?;
                let ctx = TreeContext::new(&s, Some(name));
                let dismissed = state.dismissed.get(name);
                let items: Vec<Value> = review(&cfg, &rec, &ctx)
                    .into_iter()
                    .filter_map(|it| {
                        let key = it.key();
                        if dismissed.is_some_and(|d| d.contains(&key)) {
                            return None;
                        }
                        let mut v = serde_json::to_value(&it).ok()?;
                        v["key"] = json!(key);
                        Some(v)
                    })
                    .collect();
                (!items.is_empty()).then(|| {
                    (
                        i,
                        json!({ "mod": name, "index": i, "archive": rec.archive, "items": items }),
                    )
                })
            })
            .collect();
        out.sort_by_key(|(i, _)| *i);
        Ok(Json(Value::Array(
            out.into_iter().map(|(_, v)| v).collect(),
        )))
    })
}

/// Hides review items of a mod until they change.
#[napi(catch_unwind)]
pub fn fomod_review_dismiss(handle: u32, mod_name: String, keys: Vec<String>) -> napi::Result<()> {
    let s = session(handle)?;
    check_writable(&s)?;
    let data_dir = s.profile.instance.data_dir();
    let mut state = FomodState::load(&data_dir);
    let d = state.dismissed.entry(mod_name).or_default();
    for k in keys {
        if !d.contains(&k) {
            d.push(k);
        }
    }
    state.save(&data_dir)
}

// ----- imports ---------------------------------------------------------------------------

/// Records found in other tools: FOMOD Plus (`meta.ini`), MO2 Improved and Remember
/// Installation Choices, for mods of this profile without a record of their own.
fn importable(s: &Session) -> Vec<(String, Record)> {
    let inst = &s.profile.instance;
    let have: HashSet<String> = s.shared.fomod_names().unwrap_or_default();
    let names: HashMap<String, &str> = s
        .profile
        .mods
        .iter()
        .filter(|m| !m.is_separator && !have.contains(&m.name))
        .map(|m| (m.name.to_lowercase(), m.name.as_str()))
        .collect();
    let mut out: HashMap<String, Record> = HashMap::new();
    let mut add = |name: &str, r: Record| {
        if let Some(&n) = names.get(&name.to_lowercase())
            && r.has_choices()
        {
            out.entry(n.to_string()).or_insert(r);
        }
    };
    for m in &s.profile.mods {
        if let Some(r) = m
            .meta
            .fomod_plus
            .as_deref()
            .and_then(striptease_fomod::record::from_fomod_plus)
        {
            add(&m.name, r);
        }
    }
    let data = inst.root.join("plugins").join("data");
    if let Ok(t) = fs::read_to_string(data.join("mo2_improved_fomod_choices.json")) {
        for (n, r) in striptease_fomod::record::from_mo2_improved(&t) {
            add(&n, r);
        }
    }
    for v in ["saves_v4", "saves_v3"] {
        let base = data.join("remember_installation_choices").join(v);
        let Ok(games) = fs::read_dir(&base) else {
            continue;
        };
        for g in games.flatten().filter(|g| g.path().is_dir()) {
            let Ok(files) = fs::read_dir(g.path()) else {
                continue;
            };
            for f in files.flatten() {
                let p = f.path();
                if p.extension().is_none_or(|x| x != "json") {
                    continue;
                }
                let Some(stem) = p.file_stem().map(|x| x.to_string_lossy().into_owned()) else {
                    continue;
                };
                if let Some(r) = fs::read_to_string(&p)
                    .ok()
                    .and_then(|t| striptease_fomod::record::from_remember_choices(&t))
                {
                    add(&stem, r);
                }
            }
        }
    }
    let mut v: Vec<(String, Record)> = out.into_iter().collect();
    v.sort_by(|a, b| a.0.cmp(&b.0));
    v
}

/// Offers (once per instance) to take over FOMOD choices kept by other tools: counts
/// per source, or `null` when already offered or nothing is there.
#[napi(ts_return_type = "Promise<any>")]
pub fn fomod_import_offer(handle: u32) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        if FomodState::load(&s.profile.instance.data_dir()).import_offered {
            return Ok(Json(Value::Null));
        }
        let found = importable(&s);
        if found.is_empty() {
            return Ok(Json(Value::Null));
        }
        let mut counts: BTreeMap<String, u32> = BTreeMap::new();
        for (_, r) in &found {
            let key = serde_json::to_value(r.source)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default();
            *counts.entry(key).or_default() += 1;
        }
        Ok(Json(json!({ "total": found.len(), "bySource": counts })))
    })
}

/// Imports the offered records (`accept`) or declines; either way the offer is not
/// repeated. Returns the number of imported records.
#[napi(ts_return_type = "Promise<number>")]
pub fn fomod_import(handle: u32, accept: bool) -> AsyncTask<Job<u32>> {
    Job::new(move || {
        let s = session(handle)?;
        check_writable(&s)?;
        let data_dir = s.profile.instance.data_dir();
        let mut n = 0;
        if accept {
            let mut kb = Knowledge::open(&data_dir).map_err(err)?;
            for (name, r) in importable(&s) {
                store_record(&mut kb, &name, &r)?;
                set_fomod_name(&s, &name, true)?;
                n += 1;
            }
        }
        let mut state = FomodState::load(&data_dir);
        state.import_offered = true;
        state.save(&data_dir)?;
        analysis::refresh_flags(&*session(handle)?)?;
        Ok(n)
    })
}

// ----- updates (PLAN 4.6.9) ---------------------------------------------------------------

/// Archives in the downloads folder by Nexus (mod id, file id), from their `.meta`
/// files. Reads the folder once (the `.meta` files in parallel); callers that look up
/// many files build this once instead of scanning per file.
pub(crate) fn download_index(dir: &Path) -> HashMap<(i64, i64), String> {
    let Ok(rd) = fs::read_dir(dir) else {
        return HashMap::new();
    };
    let archives: Vec<PathBuf> = rd
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file() || t.is_symlink()))
        .map(|e| e.path())
        .filter(|p| is_archive(p))
        .collect();
    archives
        .par_iter()
        .filter_map(|p| {
            let m = DownloadMeta::read(p)?;
            (m.mod_id > 0 && m.file_id > 0).then(|| {
                let name = p.file_name()?.to_string_lossy().into_owned();
                Some(((m.mod_id, m.file_id), name))
            })?
        })
        .collect()
}

/// Why an update cannot be installed without the user.
fn needs_choices(reason: String) -> napi::Result<Value> {
    Ok(json!({ "needsChoices": reason }))
}

/// Copies `.striptease/fomod/<mod>/` aside (undo of an update restores it).
fn backup_config(data_dir: &Path, mod_name: &str) -> Option<PathBuf> {
    let src = config_dir(data_dir, mod_name);
    if !src.is_dir() {
        return None;
    }
    let dst = data_dir.join("trash").join("fomod").join(format!(
        "{}-{}",
        json_file_name(mod_name).trim_end_matches(".json"),
        now()
    ));
    fs::create_dir_all(&dst).ok()?;
    for e in fs::read_dir(&src).ok()?.flatten() {
        fs::copy(e.path(), dst.join(e.file_name())).ok()?;
    }
    Some(dst)
}

/// Installs a downloaded update over an installed mod (Replace: the old folder goes to
/// the trash, `meta.ini` and the list position stay). FOMOD installers run with the
/// recorded choices, but only when the new installer offers nothing that needs a
/// decision; otherwise (and for BAIN or unknown layouts) the result says
/// `needsChoices` and nothing is changed. Returns what undo needs.
pub(crate) fn install_update(handle: u32, mod_name: &str, file: &str) -> napi::Result<Value> {
    let first = session(handle)?;
    let shared = first.shared.clone();
    let _guard = shared.serialize_edits()?;
    let s = session(handle)?;
    check_writable(&s)?;
    let data_dir = s.profile.instance.data_dir();
    let m = s
        .profile
        .mods
        .iter()
        .find(|m| !m.is_separator && m.name == mod_name)
        .ok_or_else(|| err(format!("there is no mod named '{mod_name}'")))?;
    let enabled = m.origin.is_some();
    let path = archive_path(&s, file);
    let archive = Archive::open(&path).map_err(err)?;
    let layout = archive.layout();
    let kb = Knowledge::open(&data_dir).map_err(err)?;
    let previous_fomod = kb.mod_record(mod_name).map_err(err)?.fomod;
    drop(kb);

    let mut opts = InstallOptions {
        file: file.to_string(),
        name: mod_name.to_string(),
        mode: "replace".into(),
        data_root: None,
        game_folder: None,
        packages: None,
        wizard: None,
        choices: None,
        save_only: None,
        target: None,
        into: None,
        enable: Some(enabled),
    };
    match &layout {
        Layout::Fomod { .. } => {
            let (pkg, files) = load_package(&archive, &layout, file).map_err(err)?;
            let ctx = TreeContext::new(&s, Some(mod_name));
            let Some(rec) = stored_record(&s, mod_name).filter(Record::has_choices) else {
                return needs_choices(
                    "no recorded installer choices: install it with the wizard".into(),
                );
            };
            let cfg = &pkg.config;
            let choices = rec.choices(cfg);
            let eval = evaluate(cfg, &ctx, &choices);
            let mut new_groups = Vec::new();
            for (si, st) in cfg.steps.iter().enumerate() {
                if !eval.steps.get(si).is_some_and(|e| e.visible) {
                    continue;
                }
                for g in &st.groups {
                    if rec.group_for(&st.name, &g.name).is_none() {
                        new_groups.push(format!("{} › {}", st.name, g.name));
                    }
                }
            }
            if !new_groups.is_empty() {
                return needs_choices(format!(
                    "the installer has new options: {}",
                    new_groups.join(", ")
                ));
            }
            let items = review(cfg, &rec, &ctx);
            if !items.is_empty() {
                let names: Vec<String> = items
                    .iter()
                    .take(5)
                    .map(|i| {
                        if i.option.is_empty() {
                            i.step.clone()
                        } else {
                            format!("{} ({:?})", i.option, i.kind)
                        }
                    })
                    .collect();
                return needs_choices(format!("options to review: {}", names.join(", ")));
            }
            let id = NEXT_WIZARD.fetch_add(1, Ordering::Relaxed);
            WIZARDS.lock().map_err(err)?.insert(
                id,
                Arc::new(Wizard {
                    handle,
                    archive,
                    pkg,
                    ctx,
                    files,
                }),
            );
            opts.wizard = Some(id);
            opts.choices = Some(from_choices(&choices));
        }
        Layout::Simple { .. } | Layout::Game { .. } => {}
        Layout::Bain { .. } => {
            return needs_choices("BAIN archive: choose the packages in the install dialog".into());
        }
        _ => {
            return needs_choices(
                "the archive layout is not clear: choose the data folder in the install dialog"
                    .into(),
            );
        }
    }
    let config_backup = backup_config(&data_dir, mod_name);
    let wizard = opts.wizard;
    let r = do_install(handle, &s, opts);
    if let Some(id) = wizard {
        WIZARDS.lock().map_err(err)?.remove(&id);
    }
    let r = r?;
    Ok(json!({
        "mod": mod_name,
        "file": file,
        "trashed": r.trashed,
        "previousFomod": previous_fomod,
        "configBackup": config_backup.map(|p| p.to_string_lossy().into_owned()),
        "files": r.files,
        "plugins": r.plugins,
    }))
}

/// Installs an archive without choices as a new, enabled mod with the highest priority.
/// Returns what undo needs.
pub(crate) fn install_new(handle: u32, mod_name: &str, file: &str) -> napi::Result<Value> {
    let first = session(handle)?;
    let shared = first.shared.clone();
    let _guard = shared.serialize_edits()?;
    let s = session(handle)?;
    let r = do_install(
        handle,
        &s,
        InstallOptions {
            file: file.to_string(),
            name: mod_name.to_string(),
            mode: "new".into(),
            data_root: None,
            game_folder: None,
            packages: None,
            wizard: None,
            choices: None,
            save_only: None,
            target: None,
            into: None,
            enable: Some(true),
        },
    )?;
    Ok(json!({
        "mod": r.name,
        "createdMod": true,
        "files": r.files,
        "plugins": r.plugins,
    }))
}

/// Undoes installed updates (newest first): the current folder goes to the trash, the
/// replaced one comes back, FOMOD record and installer copy are restored. Mods that were
/// new go to the trash. Returns the mods that were restored.
pub(crate) fn revert_updates(handle: u32, updates: &[Value]) -> napi::Result<Vec<String>> {
    let first = session(handle)?;
    let shared = first.shared.clone();
    let _guard = shared.serialize_edits()?;
    let s = session(handle)?;
    check_writable(&s)?;
    let inst = &s.profile.instance;
    let data_dir = inst.data_dir();
    let mut kb = Knowledge::open(&data_dir).map_err(err)?;
    let mut restored = Vec::new();
    let mut created = Vec::new();
    for u in updates.iter().rev() {
        if u["createdMod"] == true {
            created.extend(u["mod"].as_str().map(str::to_string));
            continue;
        }
        let (Some(name), Some(trashed)) = (u["mod"].as_str(), u["trashed"].as_str()) else {
            continue;
        };
        let old = PathBuf::from(trashed);
        if !old.is_dir() {
            continue;
        }
        let cur = inst.mod_path(name);
        if cur.exists() {
            let bin = data_dir.join("trash").join("mods");
            fs::create_dir_all(&bin).map_err(err)?;
            fs::rename(&cur, bin.join(format!("{name}-undone-{}", now()))).map_err(err)?;
        }
        fs::rename(&old, &cur).map_err(err)?;
        match serde_json::from_value::<Option<FomodChoice>>(u["previousFomod"].clone()) {
            Ok(Some(f)) => kb.set_fomod(name, &f).map_err(err)?,
            _ => kb.clear_fomod(name).map_err(err)?,
        }
        let cfg = config_dir(&data_dir, name);
        let _ = fs::remove_dir_all(&cfg);
        if let Some(b) = u["configBackup"]
            .as_str()
            .map(PathBuf::from)
            .filter(|p| p.is_dir())
        {
            let _ = fs::create_dir_all(&cfg);
            if let Ok(rd) = fs::read_dir(&b) {
                for e in rd.flatten() {
                    let _ = fs::copy(e.path(), cfg.join(e.file_name()));
                }
            }
        }
        restored.push(name.to_string());
    }
    drop(kb);
    if !restored.is_empty() {
        let names: Vec<&str> = restored.iter().map(String::as_str).collect();
        commit(handle, &s, s.profile.entries(), &names)?;
    }
    if !created.is_empty() {
        trash_mods(handle, &*session(handle)?, &created)?;
    }
    Ok(restored)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_dropped_archives_into_downloads() {
        let base = std::env::temp_dir().join(format!("st-copy-dl-{}", std::process::id()));
        let (outside, downloads) = (base.join("outside"), base.join("downloads"));
        fs::create_dir_all(&outside).unwrap();
        let src = outside.join("Mod-1-0.7z");
        fs::write(&src, b"archive").unwrap();
        copy_to_downloads(&downloads, &src, "Mod-1-0.7z").unwrap();
        assert_eq!(fs::read(downloads.join("Mod-1-0.7z")).unwrap(), b"archive");
        assert!(!downloads.join("Mod-1-0.7z.striptease-part").exists());
        // Same name and size: nothing to do; a different file is never overwritten.
        copy_to_downloads(&downloads, &src, "Mod-1-0.7z").unwrap();
        fs::write(&src, b"other archive").unwrap();
        assert!(copy_to_downloads(&downloads, &src, "Mod-1-0.7z").is_err());
        assert_eq!(fs::read(downloads.join("Mod-1-0.7z")).unwrap(), b"archive");
        fs::remove_dir_all(&base).unwrap();
    }
}

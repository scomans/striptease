//! The Data and Archives tabs and file previews (PLAN Phase 8).
//!
//! The Data view is the game's `Data` folder as the game sees it: loose files of the
//! game folder, the mods and the overwrite, plus the contents of every archive that
//! loads. It is a second conflict tree with these origins, lowest priority first:
//!
//! 1. archives that load, in load order: archives the INI lists (game archives named
//!    `Skyrim*`), then per active plugin `<plugin>.bsa` and `<plugin> - Textures.bsa`,
//! 2. the loose files of the game's `Data` folder,
//! 3. the mods' loose files by priority, then the overwrite.
//!
//! Loose files always win over archives, and a later archive wins over an earlier one,
//! which is how the game resolves them. The view is built on first use (in the
//! background) and rebuilt when the session changes; archive directories are cached by
//! path, size and modification time.
//!
//! Previews decode files from mods, the game folder or archives: DDS textures (PNG of a
//! fitting mip level), images, NIF meshes (summary and geometry), audio (WAV/OGG/MP3
//! directly; XWM/FUZ through ffmpeg if it is installed) and text.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Instant, SystemTime};

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use rayon::prelude::*;
use striptease_core::mod_folder::hidden::{HIDDEN_SUFFIX, is_hidden_path, visible_name};
use striptease_formats::bsa::Archive;
use striptease_tree::{FileTree, NodeId, OriginFiles, ROOT, scan_dir};

use crate::edit::{EditResult, check_writable, derive, edit_job, install};
use crate::install::{base64, mime};
use crate::{Job, Session, err, session};

// ----- archive cache ---------------------------------------------------------------------

type ArchiveKey = (u64, Option<SystemTime>);

type ArchiveCache = HashMap<PathBuf, (ArchiveKey, Arc<Archive>)>;
static ARCHIVES: LazyLock<Mutex<ArchiveCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Opens an archive's directory, cached until the file changes.
pub(crate) fn open_archive(path: &Path) -> Result<Arc<Archive>, String> {
    let meta = fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let key = (meta.len(), meta.modified().ok());
    if let Ok(cache) = ARCHIVES.lock()
        && let Some((k, a)) = cache.get(path)
        && *k == key
    {
        return Ok(a.clone());
    }
    let a = Arc::new(Archive::open(path).map_err(|e| e.to_string())?);
    if let Ok(mut cache) = ARCHIVES.lock() {
        cache.insert(path.to_path_buf(), (key, a.clone()));
    }
    Ok(a)
}

// ----- the view --------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Src {
    /// Index into [`DataView::archives`].
    Archive(u32),
    Game,
    /// Origin id in the session's conflict tree.
    Loose(u32),
}

struct ArchiveSlot {
    name: String,
    path: PathBuf,
    /// Mod providing the file (`None`: the game's Data folder).
    mod_name: Option<String>,
    /// Plugin that loads it (`None` for INI archives and archives that do not load).
    plugin: Option<String>,
    loaded: bool,
    /// Another copy with the same name wins (a mod overrides the game's or another
    /// mod's archive).
    overridden: bool,
    archive: Option<Arc<Archive>>,
    error: Option<String>,
    /// Origin in the view's tree (loaded archives only).
    origin: Option<u32>,
}

#[derive(Default)]
struct ViewState {
    /// Expanded folders (lowercase paths).
    expanded: HashSet<String>,
    text: String,
    conflicts_only: bool,
    /// `""` all, `loose`, `archive`: by what wins.
    source: String,
    /// Only files a provider (view origin) supplies.
    origin: Option<u32>,
    /// Visible rows: node and depth.
    rows: Vec<(NodeId, u32)>,
}

pub(crate) struct DataView {
    generation: u64,
    tree: FileTree,
    sources: Vec<Src>,
    archives: Vec<ArchiveSlot>,
    game_data: PathBuf,
    build_ms: f64,
    state: Mutex<ViewState>,
}

static VIEWS: LazyLock<Mutex<HashMap<u32, Arc<DataView>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn drop_view(handle: u32) {
    if let Ok(mut v) = VIEWS.lock() {
        v.remove(&handle);
    }
}

fn view(handle: u32) -> napi::Result<Arc<DataView>> {
    VIEWS
        .lock()
        .map_err(err)?
        .get(&handle)
        .cloned()
        .ok_or_else(|| err("the Data view is not open"))
}

fn lower_stem(name: &str) -> String {
    let l = name.to_lowercase();
    match l.rsplit_once('.') {
        Some((s, _)) => s.to_string(),
        None => l,
    }
}

/// Archives of the profile: which exist, which load, in which order.
fn collect_archives(s: &Session) -> Vec<ArchiveSlot> {
    let p = &s.profile;
    let tree = &p.tree;
    let game_data = p.instance.game_path.join("Data");
    // name (lowercase) → copies, lowest priority first: game, then mods by priority.
    let mut copies: Vec<(String, String, PathBuf, Option<String>)> = Vec::new();
    if let Ok(rd) = fs::read_dir(&game_data) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.to_lowercase().ends_with(".bsa") && e.path().is_file() {
                copies.push((name.to_lowercase(), name, e.path(), None));
            }
        }
    }
    for &n in tree.node(ROOT).children() {
        let name = tree.node(n).name();
        if tree.node(n).is_dir() || !name.to_lowercase().ends_with(".bsa") {
            continue;
        }
        for &o in tree.node(n).providers() {
            copies.push((
                name.to_lowercase(),
                name.to_string(),
                p.origin_file(o, name),
                Some(tree.origins().name(o).to_string()),
            ));
        }
    }
    // The last copy of each name wins.
    let mut winner: HashMap<String, usize> = HashMap::new();
    for (i, c) in copies.iter().enumerate() {
        winner.insert(c.0.clone(), i);
    }
    // Load order of the archives that load.
    let plugins = striptease_analysis::plugin_inputs(p, crate::variant(&p.instance));
    let mut order: HashMap<String, (u32, Option<String>)> = HashMap::new();
    let mut ini: Vec<String> = copies
        .iter()
        .filter(|c| c.3.is_none() && c.0.starts_with("skyrim"))
        .map(|c| c.0.clone())
        .collect();
    ini.sort_unstable();
    ini.dedup();
    for (k, name) in ini.iter().enumerate() {
        order.insert(name.to_string(), (k as u32, None));
    }
    let base = ini.len() as u32;
    for (k, pl) in plugins.iter().filter(|p| p.active).enumerate() {
        let stem = lower_stem(&pl.name);
        for (j, cand) in [format!("{stem}.bsa"), format!("{stem} - textures.bsa")]
            .into_iter()
            .enumerate()
        {
            order
                .entry(cand)
                .or_insert((base + 2 * k as u32 + j as u32, Some(pl.name.clone())));
        }
    }
    let opened: Vec<Result<Arc<Archive>, String>> =
        copies.par_iter().map(|c| open_archive(&c.2)).collect();
    let mut slots: Vec<(u32, ArchiveSlot)> = copies
        .into_iter()
        .zip(opened)
        .enumerate()
        .map(|(i, ((key, name, path, mod_name), a))| {
            let overridden = winner.get(&key) != Some(&i);
            let o = order.get(&key).cloned();
            let (archive, error) = match a {
                Ok(a) => (Some(a), None),
                Err(e) => (None, Some(e)),
            };
            let loaded = !overridden && o.is_some() && archive.is_some();
            (
                o.as_ref().map_or(u32::MAX, |o| o.0),
                ArchiveSlot {
                    name,
                    path,
                    mod_name,
                    plugin: o.and_then(|o| o.1),
                    loaded,
                    overridden,
                    archive,
                    error,
                    origin: None,
                },
            )
        })
        .collect();
    slots.sort_by(|a, b| {
        a.0.cmp(&b.0)
            .then_with(|| a.1.name.to_lowercase().cmp(&b.1.name.to_lowercase()))
    });
    slots.into_iter().map(|(_, s)| s).collect()
}

fn build(s: &Session) -> DataView {
    let t0 = Instant::now();
    let p = &s.profile;
    let game_data = p.instance.game_path.join("Data");
    let mut archives = collect_archives(s);
    let game_scan = scan_dir(&game_data);

    let mut lists: Vec<(String, Vec<Box<str>>)> = Vec::new();
    let mut sources: Vec<Src> = Vec::new();
    for (i, a) in archives.iter_mut().enumerate() {
        let Some(arch) = a.archive.as_ref().filter(|_| a.loaded) else {
            continue;
        };
        a.origin = Some(sources.len() as u32);
        sources.push(Src::Archive(i as u32));
        lists.push((
            a.name.clone(),
            arch.files
                .iter()
                .map(|e| e.slash_path().into_boxed_str())
                .collect(),
        ));
    }
    let mut origins: Vec<OriginFiles<'_>> = lists
        .iter()
        .map(|(n, f)| OriginFiles { name: n, files: f })
        .collect();
    sources.push(Src::Game);
    origins.push(OriginFiles {
        name: "Data",
        files: &game_scan.files,
    });
    for (o, scan) in p.tree.origins().ids().zip(&p.scans) {
        sources.push(Src::Loose(o));
        origins.push(OriginFiles {
            name: p.tree.origins().name(o),
            files: &scan.files,
        });
    }
    let tree = FileTree::from_files(&origins, &[]);
    DataView {
        generation: s.generation,
        tree,
        sources,
        archives,
        game_data,
        build_ms: t0.elapsed().as_secs_f64() * 1000.0,
        state: Mutex::new(ViewState::default()),
    }
}

impl DataView {
    fn origin_label(&self, o: u32) -> (String, &'static str, Option<String>) {
        match self.sources[o as usize] {
            Src::Archive(a) => {
                let a = &self.archives[a as usize];
                (a.name.clone(), "archive", a.mod_name.clone())
            }
            Src::Game => ("Game Data folder".into(), "game", None),
            Src::Loose(_) => {
                let name = self.tree.origins().name(o).to_string();
                let kind = if name == "Overwrite" {
                    "overwrite"
                } else {
                    "mod"
                };
                (name, kind, None)
            }
        }
    }

    fn matches(&self, st: &ViewState, n: NodeId, needle: &str) -> bool {
        let t = &self.tree;
        let providers = t.node(n).providers();
        if st.conflicts_only && providers.len() < 2 {
            return false;
        }
        if let Some(o) = st.origin
            && !providers.contains(&o)
        {
            return false;
        }
        let winner = t.node(n).winner();
        match st.source.as_str() {
            "loose"
                if winner.is_some_and(|w| matches!(self.sources[w as usize], Src::Archive(_))) =>
            {
                return false;
            }
            "archive"
                if !winner.is_some_and(|w| matches!(self.sources[w as usize], Src::Archive(_))) =>
            {
                return false;
            }
            _ => {}
        }
        if needle.is_empty() {
            return true;
        }
        if needle.contains('/') {
            t.node(n).path().to_lowercase().contains(needle)
        } else {
            t.node(n).name().to_lowercase().contains(needle)
        }
    }

    /// Recomputes the visible rows: the expanded tree without filters, all matching
    /// files (in tree order) with one.
    fn refresh(&self, st: &mut ViewState) {
        let t = &self.tree;
        let needle = st.text.trim().to_lowercase().replace('\\', "/");
        let filtered =
            !needle.is_empty() || st.conflicts_only || !st.source.is_empty() || st.origin.is_some();
        let mut rows = Vec::new();
        // Depth-first over sorted children: (node, depth, lowercase path).
        let mut stack: Vec<(NodeId, u32, String)> = t
            .node(ROOT)
            .children()
            .iter()
            .rev()
            .map(|&c| (c, 0, t.node(c).name().to_lowercase()))
            .collect();
        while let Some((n, depth, path)) = stack.pop() {
            let is_dir = t.node(n).is_dir();
            if filtered {
                if !is_dir {
                    if self.matches(st, n, &needle) {
                        rows.push((n, 0));
                    }
                    continue;
                }
            } else {
                rows.push((n, depth));
                if !is_dir || !st.expanded.contains(&path) {
                    continue;
                }
            }
            for &c in t.node(n).children().iter().rev() {
                stack.push((
                    c,
                    depth + 1,
                    format!("{path}/{}", t.node(c).name().to_lowercase()),
                ));
            }
        }
        st.rows = rows;
    }
}

#[napi(object)]
pub struct DataSummary {
    pub files: u32,
    pub archives: u32,
    pub loaded_archives: u32,
    pub archive_files: u32,
    pub build_ms: f64,
    /// Visible rows with the current filter.
    pub count: u32,
}

fn summary(v: &DataView) -> napi::Result<DataSummary> {
    let count = v.state.lock().map_err(err)?.rows.len() as u32;
    Ok(DataSummary {
        files: v.tree.files().count() as u32,
        archives: v.archives.len() as u32,
        loaded_archives: v.archives.iter().filter(|a| a.loaded).count() as u32,
        archive_files: v
            .archives
            .iter()
            .filter(|a| a.loaded)
            .filter_map(|a| a.archive.as_ref())
            .map(|a| a.files.len() as u32)
            .sum(),
        build_ms: v.build_ms,
        count,
    })
}

/// Builds (or rebuilds after edits) the Data view of a session. The filter and the
/// expanded folders are kept.
#[napi(ts_return_type = "Promise<DataSummary>")]
pub fn data_open(handle: u32) -> AsyncTask<Job<DataSummary>> {
    Job::new(move || summary(current_view(handle)?.as_ref()))
}

/// The session's Data view, built or rebuilt when the session changed.
fn current_view(handle: u32) -> napi::Result<Arc<DataView>> {
    {
        let s = session(handle)?;
        if let Some(v) = VIEWS.lock().map_err(err)?.get(&handle).cloned()
            && v.generation == s.generation
        {
            return Ok(v);
        }
        let old = VIEWS.lock().map_err(err)?.get(&handle).cloned();
        let v = build(&s);
        {
            let mut st = v.state.lock().map_err(err)?;
            if let Some(old) = &old {
                let o = old.state.lock().map_err(err)?;
                st.expanded = o.expanded.clone();
                st.text = o.text.clone();
                st.conflicts_only = o.conflicts_only;
                st.source = o.source.clone();
                // Origins are renumbered by a rebuild: keep the filter by name.
                st.origin = o
                    .origin
                    .and_then(|oi| v.tree.origins().by_name(old.tree.origins().name(oi)));
            }
            v.refresh(&mut st);
        }
        let v = Arc::new(v);
        VIEWS.lock().map_err(err)?.insert(handle, v.clone());
        Ok(v)
    }
}

/// Sets the filter of the Data view: `text` (file name, or path when it contains `/`),
/// only conflicting files, `source` (`loose` / `archive`: what wins) and `origin` (a
/// provider's name: mod, archive or `Data`). Returns the number of rows.
#[napi(catch_unwind)]
pub fn data_set_view(
    handle: u32,
    text: String,
    conflicts_only: bool,
    source: String,
    origin: Option<String>,
) -> napi::Result<u32> {
    let v = view(handle)?;
    let mut st = v.state.lock().map_err(err)?;
    st.text = text;
    st.conflicts_only = conflicts_only;
    st.source = source;
    st.origin = origin.and_then(|name| v.tree.origins().by_name(&name));
    v.refresh(&mut st);
    Ok(st.rows.len() as u32)
}

/// Expands or collapses a folder. Returns the number of rows.
#[napi(catch_unwind)]
pub fn data_toggle(handle: u32, path: String, expanded: bool) -> napi::Result<u32> {
    let v = view(handle)?;
    let mut st = v.state.lock().map_err(err)?;
    let key = path.to_lowercase().replace('\\', "/");
    if expanded {
        st.expanded.insert(key);
    } else {
        let prefix = format!("{key}/");
        st.expanded.retain(|p| p != &key && !p.starts_with(&prefix));
    }
    v.refresh(&mut st);
    Ok(st.rows.len() as u32)
}

/// Collapses every folder.
#[napi(catch_unwind)]
pub fn data_collapse_all(handle: u32) -> napi::Result<u32> {
    let v = view(handle)?;
    let mut st = v.state.lock().map_err(err)?;
    st.expanded.clear();
    v.refresh(&mut st);
    Ok(st.rows.len() as u32)
}

#[napi(object)]
pub struct DataRow {
    pub path: String,
    pub name: String,
    pub depth: u32,
    pub is_dir: bool,
    pub expanded: bool,
    /// Folders: number of entries.
    pub children: u32,
    /// Files: what wins (mod, archive, `Game Data folder`, `Overwrite`).
    pub winner: Option<String>,
    /// `mod`, `archive`, `game`, `overwrite`.
    pub winner_kind: Option<String>,
    /// For archives: the mod providing the archive.
    pub archive_mod: Option<String>,
    /// Number of providers (files).
    pub providers: u32,
}

/// Rows `start..start+count` of the Data view.
#[napi(catch_unwind)]
pub fn data_rows(handle: u32, start: u32, count: u32) -> napi::Result<Vec<DataRow>> {
    let v = view(handle)?;
    let st = v.state.lock().map_err(err)?;
    let t = &v.tree;
    let start = (start as usize).min(st.rows.len());
    let end = (start + count as usize).min(st.rows.len());
    Ok(st.rows[start..end]
        .iter()
        .map(|&(n, depth)| {
            let is_dir = t.node(n).is_dir();
            let path = t.node(n).path();
            let label = t
                .node(n)
                .winner()
                .filter(|_| !is_dir)
                .map(|w| v.origin_label(w));
            DataRow {
                expanded: is_dir && st.expanded.contains(&path.to_lowercase()),
                name: t.node(n).name().to_string(),
                path,
                depth,
                is_dir,
                children: if is_dir {
                    t.node(n).children().len() as u32
                } else {
                    0
                },
                winner: label.as_ref().map(|l| l.0.clone()),
                winner_kind: label.as_ref().map(|l| l.1.to_string()),
                archive_mod: label.and_then(|l| l.2),
                providers: if is_dir {
                    0
                } else {
                    t.node(n).providers().len() as u32
                },
            }
        })
        .collect())
}

#[napi(object)]
pub struct DataProvider {
    pub name: String,
    /// `mod`, `archive`, `game`, `overwrite`.
    pub kind: String,
    pub archive_mod: Option<String>,
    /// Origin in the view (pass to `dataPreview`).
    pub origin: u32,
    pub wins: bool,
}

/// Who provides a file, lowest priority first (the last one wins).
#[napi(catch_unwind)]
pub fn data_providers(handle: u32, path: String) -> napi::Result<Vec<DataProvider>> {
    let v = view(handle)?;
    let t = &v.tree;
    let n = t
        .node(ROOT)
        .lookup(&path)
        .ok_or_else(|| err(format!("not found: {path}")))?;
    let winner = t.node(n).winner();
    Ok(t.node(n)
        .providers()
        .iter()
        .map(|&o| {
            let (name, kind, archive_mod) = v.origin_label(o);
            DataProvider {
                name,
                kind: kind.into(),
                archive_mod,
                origin: o,
                wins: Some(o) == winner,
            }
        })
        .collect())
}

#[napi(object)]
pub struct ArchiveRow {
    pub name: String,
    pub path: String,
    /// Mod providing the archive (`null`: the game's Data folder).
    pub mod_name: Option<String>,
    /// Plugin that loads it (`null`: listed in the game INI, or does not load).
    pub plugin: Option<String>,
    pub loaded: bool,
    pub overridden: bool,
    /// Load position among the loaded archives.
    pub order: Option<u32>,
    pub version: u32,
    pub compressed: bool,
    pub files: u32,
    /// Files it provides that win against another archive or are not overridden.
    pub winning: u32,
    /// Files overridden by a later archive or a loose file.
    pub losing: u32,
    pub size: f64,
    pub error: Option<String>,
}

/// All archives of the profile with their load state (Archives tab).
#[napi(catch_unwind)]
pub fn data_archives(handle: u32) -> napi::Result<Vec<ArchiveRow>> {
    let v = view(handle)?;
    let summary = v.tree.conflicts().summary();
    Ok(v.archives
        .iter()
        .map(|a| {
            let sum = a.origin.map(|o| summary[o as usize]).unwrap_or_default();
            ArchiveRow {
                name: a.name.clone(),
                path: a.path.to_string_lossy().into_owned(),
                mod_name: a.mod_name.clone(),
                plugin: a.plugin.clone(),
                loaded: a.loaded,
                overridden: a.overridden,
                order: a.origin,
                version: a.archive.as_ref().map_or(0, |x| x.version),
                compressed: a.archive.as_ref().is_some_and(|x| x.flags & 0x4 != 0),
                files: a.archive.as_ref().map_or(0, |x| x.files.len() as u32),
                winning: sum.winning,
                losing: sum.losing,
                size: fs::metadata(&a.path).map_or(0.0, |m| m.len() as f64),
                error: a.error.clone(),
            }
        })
        .collect())
}

/// Files inside one archive whose path contains `filter` (Archives tab), in archive
/// order. `name` is the archive's full path or its file name.
#[napi(catch_unwind)]
pub fn archive_files(
    handle: u32,
    name: String,
    filter: String,
    limit: u32,
) -> napi::Result<Vec<String>> {
    let v = view(handle)?;
    let a = v
        .archives
        .iter()
        .find(|a| a.path.to_string_lossy() == name)
        .or_else(|| {
            v.archives
                .iter()
                .find(|a| a.name.eq_ignore_ascii_case(&name) && !a.overridden)
        })
        .or_else(|| {
            v.archives
                .iter()
                .find(|a| a.name.eq_ignore_ascii_case(&name))
        })
        .ok_or_else(|| err(format!("no archive {name}")))?;
    let needle = filter.to_lowercase().replace('/', "\\");
    Ok(a.archive
        .as_ref()
        .map(|x| {
            x.files
                .iter()
                .filter(|e| needle.is_empty() || e.path.to_lowercase().contains(&needle))
                .take(limit as usize)
                .map(|e| e.slash_path())
                .collect()
        })
        .unwrap_or_default())
}

// ----- previews --------------------------------------------------------------------------

#[napi(object)]
pub struct FilePreview {
    /// `text`, `image`, `texture`, `mesh`, `audio`, `binary`.
    pub kind: String,
    pub name: String,
    pub size: f64,
    /// Where the bytes came from (file path, or `archive.bsa: path`).
    pub source: String,
    pub text: Option<String>,
    pub truncated: bool,
    /// `data:` URL for images, textures (PNG) and audio.
    pub url: Option<String>,
    pub width: u32,
    pub height: u32,
    /// Texture or mesh details.
    pub info: Option<serde_json::Value>,
    /// Mesh: little-endian f32 positions (x, y, z), base64.
    pub positions: Option<String>,
    /// Mesh: little-endian u32 triangle indices, base64.
    pub indices: Option<String>,
    /// Why there is no preview (e.g. ffmpeg missing for XWM audio).
    pub note: Option<String>,
}

const TEXT_LIMIT: usize = 2 << 20;
const READ_LIMIT: u64 = 512 << 20;

fn ext(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, e)| e.to_lowercase())
        .unwrap_or_default()
}

fn png_data_url(rgba: &[u8], w: u32, h: u32) -> Result<String, String> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut wr = enc.write_header().map_err(|e| e.to_string())?;
        wr.write_image_data(rgba).map_err(|e| e.to_string())?;
    }
    Ok(format!("data:image/png;base64,{}", base64(&out)))
}

fn which(program: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let names: Vec<String> = if cfg!(windows) {
        vec![format!("{program}.exe")]
    } else {
        vec![program.to_string()]
    };
    std::env::split_paths(&path)
        .flat_map(|d| names.iter().map(move |n| d.join(n)))
        .find(|p| p.is_file())
}

/// Converts XWM/FUZ (xWMA) audio to WAV with ffmpeg.
fn to_wav(name: &str, bytes: &[u8]) -> Result<Vec<u8>, String> {
    let mut data = bytes;
    if ext(name) == "fuz" {
        // "FUZE", version, size of the lip data, lip data, then the XWM.
        if data.len() < 12 || &data[..4] != b"FUZE" {
            return Err("not a FUZ file".into());
        }
        let lip = u32::from_le_bytes(data[8..12].try_into().unwrap()) as usize;
        data = data
            .get(12 + lip..)
            .ok_or_else(|| "truncated FUZ file".to_string())?;
    }
    let ffmpeg = which("ffmpeg").ok_or_else(|| {
        "XWM audio needs ffmpeg to play; install it and make sure it is on the PATH".to_string()
    })?;
    let tmp = std::env::temp_dir().join(format!(
        "striptease-audio-{}-{}.xwm",
        std::process::id(),
        SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    fs::write(&tmp, data).map_err(|e| e.to_string())?;
    let out = std::process::Command::new(ffmpeg)
        .args(["-v", "error", "-i"])
        .arg(&tmp)
        .args(["-f", "wav", "-"])
        .stdin(std::process::Stdio::null())
        .output();
    let _ = fs::remove_file(&tmp);
    let out = out.map_err(|e| format!("ffmpeg: {e}"))?;
    if !out.status.success() || out.stdout.is_empty() {
        return Err(format!(
            "ffmpeg could not convert the file: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(out.stdout)
}

fn empty_preview(kind: &str, name: &str, size: f64, source: String) -> FilePreview {
    FilePreview {
        kind: kind.into(),
        name: name.into(),
        size,
        source,
        text: None,
        truncated: false,
        url: None,
        width: 0,
        height: 0,
        info: None,
        positions: None,
        indices: None,
        note: None,
    }
}

/// Builds a preview from a file's bytes, by extension.
pub(crate) fn preview_bytes(name: &str, bytes: &[u8], source: String, max_dim: u32) -> FilePreview {
    let size = bytes.len() as f64;
    let e = ext(name);
    let fail = |kind: &str, msg: String| {
        let mut p = empty_preview(kind, name, size, source.clone());
        p.note = Some(msg);
        p
    };
    match e.as_str() {
        "dds" => match striptease_formats::dds::decode(bytes, max_dim.clamp(16, 4096)) {
            Ok(d) => {
                let mut p = empty_preview("texture", name, size, source.clone());
                match png_data_url(&d.rgba, d.width, d.height) {
                    Ok(url) => p.url = Some(url),
                    Err(e) => p.note = Some(e),
                }
                p.width = d.width;
                p.height = d.height;
                p.info = serde_json::to_value(&d.info).ok();
                p
            }
            Err(e) => fail("texture", e.to_string()),
        },
        "png" | "jpg" | "jpeg" | "gif" | "bmp" | "webp" => {
            let mut p = empty_preview("image", name, size, source);
            p.url = Some(format!("data:{};base64,{}", mime(name), base64(bytes)));
            p
        }
        "nif" | "bto" | "btr" => match striptease_formats::nif::read(bytes) {
            Ok((info, mesh)) => {
                let mut p = empty_preview("mesh", name, size, source);
                let pos: Vec<u8> = mesh
                    .positions
                    .iter()
                    .flat_map(|f| f.to_le_bytes())
                    .collect();
                let idx: Vec<u8> = mesh.indices.iter().flat_map(|i| i.to_le_bytes()).collect();
                p.positions = Some(base64(&pos));
                p.indices = Some(base64(&idx));
                if mesh.indices.is_empty() {
                    p.note = Some("No geometry the preview can draw.".into());
                }
                p.info = serde_json::to_value(&info).ok();
                p
            }
            Err(e) => fail("mesh", e.to_string()),
        },
        "wav" | "ogg" | "mp3" | "flac" | "xwm" | "fuz" => {
            let (data, m) = match e.as_str() {
                "xwm" | "fuz" => match to_wav(name, bytes) {
                    Ok(w) => (w, "audio/wav"),
                    Err(msg) => return fail("audio", msg),
                },
                "wav" => (bytes.to_vec(), "audio/wav"),
                "ogg" => (bytes.to_vec(), "audio/ogg"),
                "mp3" => (bytes.to_vec(), "audio/mpeg"),
                _ => (bytes.to_vec(), "audio/flac"),
            };
            let mut p = empty_preview("audio", name, size, source);
            p.url = Some(format!("data:{m};base64,{}", base64(&data)));
            p
        }
        _ => {
            let head = &bytes[..bytes.len().min(TEXT_LIMIT)];
            let textual = !head.contains(&0)
                && (std::str::from_utf8(head).is_ok()
                    || matches!(
                        e.as_str(),
                        "txt"
                            | "ini"
                            | "log"
                            | "json"
                            | "xml"
                            | "psc"
                            | "md"
                            | "toml"
                            | "yaml"
                            | "yml"
                            | "csv"
                            | "html"
                            | "htm"
                            | "cfg"
                            | "lst"
                            | "hkx.xml"
                    ));
            if textual {
                let mut p = empty_preview("text", name, size, source);
                p.text = Some(String::from_utf8_lossy(head).into_owned());
                p.truncated = bytes.len() > TEXT_LIMIT;
                p
            } else {
                let mut p = empty_preview("binary", name, size, source);
                p.note = Some(match e.as_str() {
                    "esp" | "esm" | "esl" => "Plugin: see the Plugins tab.".into(),
                    "bsa" => "Archive: its contents are in the Data tab.".into(),
                    "pex" => "Compiled Papyrus script.".into(),
                    "hkx" => "Havok file (animation, behavior or physics).".into(),
                    "dll" => "SKSE plugin or library: see the SKSE tab.".into(),
                    _ => "No preview for this file type.".into(),
                });
                p
            }
        }
    }
}

fn read_limited(path: &Path) -> Result<Vec<u8>, String> {
    let meta = fs::metadata(path).map_err(|e| format!("{}: {e}", path.display()))?;
    if meta.len() > READ_LIMIT {
        return Err(format!("{} is too large for a preview", path.display()));
    }
    fs::read(path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Bytes of `rel` (a path of the Data view) as provider `o` has it, and where they came from.
fn read_provider(v: &DataView, s: &Session, o: u32, rel: &str) -> napi::Result<(Vec<u8>, String)> {
    Ok(match v.sources[o as usize] {
        Src::Archive(a) => {
            let a = &v.archives[a as usize];
            let arch = a
                .archive
                .as_ref()
                .ok_or_else(|| err("archive not readable"))?;
            (
                arch.read_path(rel).map_err(err)?,
                format!("{}: {}", a.name, rel.replace('/', "\\")),
            )
        }
        Src::Game => {
            let p = striptease_core::fsutil::join_case_insensitive(&v.game_data, rel);
            (
                read_limited(&p).map_err(err)?,
                p.to_string_lossy().into_owned(),
            )
        }
        Src::Loose(so) => {
            let p = s.profile.origin_file(so, rel);
            (
                read_limited(&p).map_err(err)?,
                p.to_string_lossy().into_owned(),
            )
        }
    })
}

/// `(level, x, y)` of a terrain LOD diffuse file name of `world` (`<world>.<level>.<x>.<y>.dds`,
/// lower case); normal maps (`_n`) and other files do not match.
fn terrain_tile_name(world: &str, name: &str) -> Option<(i32, i32, i32)> {
    let rest = name.to_lowercase();
    let rest = rest
        .strip_prefix(world)?
        .strip_prefix('.')?
        .strip_suffix(".dds")?;
    let mut parts = rest.split('.');
    let level = parts.next()?.parse().ok()?;
    let x = parts.next()?.parse().ok()?;
    let y = parts.next()?.parse().ok()?;
    parts.next().is_none().then_some((level, x, y))
}

/// Widest tile image the map decodes; bigger textures are shrunk to this.
const TERRAIN_TILE_MAX_PX: u32 = 1024;

/// Terrain LOD levels (cells per tile side) a worldspace has textures for, coarsest first, with
/// the tile size in pixels the map gets out of them, as JSON text `[{ level, px }]`. The size is
/// read from the winning file of each level, since it differs by profile (xLODGen settings).
/// Needs the Data view.
#[napi(ts_return_type = "Promise<string>")]
pub fn data_terrain_levels(handle: u32, world: String) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let v = view(handle)?;
        let s = session(handle)?;
        let world = world.to_lowercase();
        let t = &v.tree;
        // One tile per level to measure.
        let mut samples: BTreeMap<i32, (u32, String)> = BTreeMap::new();
        if let Some(dir) = t.node(ROOT).lookup(&format!("textures/terrain/{world}")) {
            for &c in t.node(dir).children() {
                let n = t.node(c);
                if let (Some((level, ..)), Some(winner)) =
                    (terrain_tile_name(&world, n.name()), n.winner())
                {
                    samples.entry(level).or_insert((winner, n.path()));
                }
            }
        }
        let levels: Vec<serde_json::Value> = samples
            .iter()
            .rev()
            .map(|(level, (o, rel))| {
                let px = read_provider(&v, &s, *o, rel)
                    .ok()
                    .and_then(|(bytes, _)| striptease_formats::dds::info(&bytes).ok())
                    .map_or(256, |i| i.width.min(TERRAIN_TILE_MAX_PX));
                serde_json::json!({ "level": level, "px": px })
            })
            .collect();
        serde_json::to_string(&levels).map_err(err)
    })
}

/// The terrain LOD tiles of one `level` at the given south-west cells (`coords`: x, y pairs),
/// decoded to PNG data URLs, as JSON text `[{ x, y, url }]`. A tile covers `level` × `level`
/// cells, north up. Tiles the profile does not have are left out. The winning file is the
/// profile's, so xLODGen output replaces the game's own. Needs the Data view.
#[napi(ts_return_type = "Promise<string>")]
pub fn data_terrain_tiles(
    handle: u32,
    world: String,
    level: i32,
    coords: Vec<i32>,
) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let v = view(handle)?;
        let s = session(handle)?;
        if v.generation != s.generation {
            return Err(err("the Data view is outdated; reopen it"));
        }
        let world = world.to_lowercase();
        let t = &v.tree;
        let found: Vec<(i32, i32, u32, String)> = coords
            .as_chunks::<2>()
            .0
            .iter()
            .filter_map(|&[x, y]| {
                let n = t.node(ROOT).lookup(&format!(
                    "textures/terrain/{world}/{world}.{level}.{x}.{y}.dds"
                ))?;
                Some((x, y, t.node(n).winner()?, t.node(n).path()))
            })
            .collect();
        let tiles: Vec<serde_json::Value> = found
            .par_iter()
            .filter_map(|(x, y, o, rel)| {
                let (bytes, _) = read_provider(&v, &s, *o, rel).ok()?;
                let d = striptease_formats::dds::decode(&bytes, TERRAIN_TILE_MAX_PX).ok()?;
                let url = png_data_url(&d.rgba, d.width, d.height).ok()?;
                Some(serde_json::json!({ "x": x, "y": y, "url": url }))
            })
            .collect();
        serde_json::to_string(&tiles).map_err(err)
    })
}

/// The whole world at one terrain LOD `level` as a single image: every tile shrunk to
/// `tile_px` pixels and put in place, north up. JSON text `{ x, y, w, h, url }` (south-west cell
/// of the image and its size in cells, a PNG data URL), `null` when there are no tiles.
/// One request instead of one per tile; the finer tiles are fetched when the user zooms in.
#[napi(ts_return_type = "Promise<string>")]
pub fn data_terrain_overview(
    handle: u32,
    world: String,
    level: i32,
    tile_px: u32,
) -> AsyncTask<Job<String>> {
    Job::new(move || {
        let v = view(handle)?;
        let s = session(handle)?;
        if v.generation != s.generation {
            return Err(err("the Data view is outdated; reopen it"));
        }
        let world = world.to_lowercase();
        let t = &v.tree;
        let Some(dir) = t.node(ROOT).lookup(&format!("textures/terrain/{world}")) else {
            return Ok("null".into());
        };
        let tiles: Vec<(i32, i32, u32, String)> = t
            .node(dir)
            .children()
            .iter()
            .filter_map(|&c| {
                let n = t.node(c);
                let (l, x, y) = terrain_tile_name(&world, n.name())?;
                (l == level).then_some((x, y, n.winner()?, n.path()))
            })
            .collect();
        let (Some(min_x), Some(max_x), Some(min_y), Some(max_y)) = (
            tiles.iter().map(|t| t.0).min(),
            tiles.iter().map(|t| t.0).max(),
            tiles.iter().map(|t| t.1).min(),
            tiles.iter().map(|t| t.1).max(),
        ) else {
            return Ok("null".into());
        };
        let step = level.max(1);
        let (cols, rows) = (
            ((max_x - min_x) / step + 1) as u32,
            ((max_y - min_y) / step + 1) as u32,
        );
        let px = tile_px.clamp(16, 512);
        let width = (cols * px) as usize;
        let decoded: Vec<(u32, u32, Vec<u8>, u32)> = tiles
            .par_iter()
            .filter_map(|(x, y, o, rel)| {
                let (bytes, _) = read_provider(&v, &s, *o, rel).ok()?;
                let d = striptease_formats::dds::decode(&bytes, px).ok()?;
                let col = ((x - min_x) / step) as u32;
                let row = ((max_y - y) / step) as u32;
                Some((col, row, d.rgba, d.width))
            })
            .collect();
        let mut rgba = vec![0u8; width * (rows * px) as usize * 4];
        for (col, row, tile, tw) in decoded {
            let th = (tile.len() / 4) as u32 / tw.max(1);
            for ty in 0..th.min(px) {
                let src = (ty * tw) as usize * 4;
                let len = tw.min(px) as usize * 4;
                let dst = (((row * px + ty) as usize) * width + (col * px) as usize) * 4;
                rgba[dst..dst + len].copy_from_slice(&tile[src..src + len]);
            }
        }
        let url = png_data_url(&rgba, cols * px, rows * px).map_err(err)?;
        serde_json::to_string(&serde_json::json!({
            "x": min_x, "y": min_y, "w": cols as i32 * step, "h": rows as i32 * step, "url": url,
        }))
        .map_err(err)
    })
}

/// Preview of a file of the Data view, from its winner or from `origin` (a provider
/// from [`data_providers`]).
#[napi(ts_return_type = "Promise<FilePreview>")]
pub fn data_preview(
    handle: u32,
    path: String,
    origin: Option<u32>,
    max_dim: u32,
) -> AsyncTask<Job<FilePreview>> {
    Job::new(move || {
        let v = view(handle)?;
        let s = session(handle)?;
        if v.generation != s.generation {
            return Err(err("the Data view is outdated; reopen it"));
        }
        let t = &v.tree;
        let n = t
            .node(ROOT)
            .lookup(&path)
            .ok_or_else(|| err(format!("not found: {path}")))?;
        let rel = t.node(n).path();
        let name = t.node(n).name().to_string();
        let o = match origin {
            Some(o) if t.node(n).providers().contains(&o) => o,
            Some(_) => return Err(err("that origin does not provide the file")),
            None => t.node(n).winner().ok_or_else(|| err("not a file"))?,
        };
        let (bytes, source) = read_provider(&v, &s, o, &rel)?;
        Ok(preview_bytes(&name, &bytes, source, max_dim))
    })
}

// ----- files of one mod (mod info dialog) --------------------------------------------------

/// Relative path inside a mod folder, refusing `..` and absolute paths.
pub(crate) fn safe_join(root: &Path, rel: &str) -> Result<PathBuf, &'static str> {
    let rel = Path::new(rel);
    if rel.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("invalid path");
    }
    Ok(root.join(rel))
}

/// Folder, session generation and files (relative path, size) of the last listed mod.
type ModFilesCache = Option<(PathBuf, u64, Arc<Vec<(String, u64)>>)>;
static MOD_FILES: LazyLock<Mutex<ModFilesCache>> = LazyLock::new(|| Mutex::new(None));

pub(crate) fn walk_rel(root: &Path, dir: &Path, out: &mut Vec<(String, u64)>) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let Ok(t) = e.file_type() else { continue };
        let p = e.path();
        if t.is_dir() {
            walk_rel(root, &p, out);
        } else if let Ok(m) = e.metadata()
            && let Ok(rel) = p.strip_prefix(root)
        {
            let rel = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            if rel != "meta.ini" {
                out.push((rel, m.len()));
            }
        }
    }
}

fn mod_dir(s: &Session, index: u32) -> napi::Result<(PathBuf, &striptease_index::ModRow)> {
    let m = s
        .profile
        .mods
        .get(index as usize)
        .ok_or_else(|| err("index out of range"))?;
    if m.is_separator || m.state == striptease_core::EntryState::Unmanaged {
        return Err(err(format!("{} has no folder", m.name)));
    }
    Ok((s.profile.instance.mod_path(&m.name), m))
}

/// All files of a mod (hidden ones included), cached for the current snapshot.
fn mod_file_list(s: &Session, index: u32) -> napi::Result<Arc<Vec<(String, u64)>>> {
    let (dir, _) = mod_dir(s, index)?;
    if let Some((d, g, list)) = MOD_FILES.lock().map_err(err)?.as_ref()
        && *d == dir
        && *g == s.generation
    {
        return Ok(list.clone());
    }
    let mut out = Vec::new();
    walk_rel(&dir, &dir, &mut out);
    out.sort_by_key(|(p, _)| p.to_lowercase());
    let list = Arc::new(out);
    *MOD_FILES.lock().map_err(err)? = Some((dir, s.generation, list.clone()));
    Ok(list)
}

#[napi(object)]
pub struct ModFile {
    pub path: String,
    pub size: f64,
    /// Hidden from the game: the file or a folder it is in is `.mohidden`.
    pub hidden: bool,
    /// `win`, `lose` (conflicts), `none`, or `inactive` (mod disabled or file hidden).
    pub state: String,
    /// Who wins this file (when it loses).
    pub winner: Option<String>,
}

#[napi(object)]
pub struct ModFilePage {
    pub total: u32,
    pub hidden: u32,
    pub files: Vec<ModFile>,
}

/// Files of a mod: `filter` matches the path, `exts` (comma separated, e.g. `ini` or
/// `png,jpg,dds`) the extension; hidden files only with `show_hidden`.
#[napi(ts_return_type = "Promise<ModFilePage>")]
pub fn mod_files(
    handle: u32,
    index: u32,
    filter: String,
    exts: String,
    show_hidden: bool,
    offset: u32,
    limit: u32,
) -> AsyncTask<Job<ModFilePage>> {
    Job::new(move || {
        let s = session(handle)?;
        let list = mod_file_list(&s, index)?;
        let origin = s.profile.mods[index as usize].origin;
        let needle = filter.trim().to_lowercase().replace('\\', "/");
        let exts: Vec<String> = exts
            .split(',')
            .map(|e| e.trim().trim_start_matches('.').to_lowercase())
            .filter(|e| !e.is_empty())
            .collect();
        let hidden_total = list.iter().filter(|(p, _)| is_hidden_path(p)).count() as u32;
        let matching: Vec<&(String, u64)> = list
            .iter()
            .filter(|(p, _)| {
                let l = p.to_lowercase();
                let hidden = is_hidden_path(p);
                let base = l.trim_end_matches(".mohidden");
                (show_hidden || !hidden)
                    && (needle.is_empty() || l.contains(&needle))
                    && (exts.is_empty() || exts.iter().any(|e| base.ends_with(&format!(".{e}"))))
            })
            .collect();
        let tree = &s.profile.tree;
        let files = matching
            .iter()
            .skip(offset as usize)
            .take(limit as usize)
            .map(|(p, size)| {
                let hidden = is_hidden_path(p);
                let (state, winner) = match origin {
                    Some(o) if !hidden => match tree.node(ROOT).lookup(p) {
                        Some(n) if tree.node(n).providers().len() > 1 => {
                            let w = tree.node(n).winner();
                            if w == Some(o) {
                                ("win", None)
                            } else {
                                ("lose", w.map(|w| tree.origins().name(w).to_string()))
                            }
                        }
                        _ => ("none", None),
                    },
                    _ => ("inactive", None),
                };
                ModFile {
                    path: p.clone(),
                    size: *size as f64,
                    hidden,
                    state: state.into(),
                    winner,
                }
            })
            .collect();
        Ok(ModFilePage {
            total: matching.len() as u32,
            hidden: hidden_total,
            files,
        })
    })
}

/// Absolute path of a mod's folder (to show it in the file manager).
#[napi(catch_unwind)]
pub fn mod_folder_path(handle: u32, index: u32) -> napi::Result<String> {
    let s = session(handle)?;
    let (dir, _) = mod_dir(&s, index)?;
    Ok(dir.to_string_lossy().into_owned())
}

/// Absolute path of a file inside a mod (to open it in another program).
#[napi(catch_unwind)]
pub fn mod_file_path(handle: u32, index: u32, path: String) -> napi::Result<String> {
    let s = session(handle)?;
    let (dir, _) = mod_dir(&s, index)?;
    let p = safe_join(&dir, &path).map_err(err)?;
    if !p.is_file() {
        return Err(err(format!("{path} does not exist")));
    }
    Ok(p.to_string_lossy().into_owned())
}

/// Preview of a file inside a mod (also hidden files and files of disabled mods).
#[napi(ts_return_type = "Promise<FilePreview>")]
pub fn mod_file_preview(
    handle: u32,
    index: u32,
    path: String,
    max_dim: u32,
) -> AsyncTask<Job<FilePreview>> {
    Job::new(move || {
        let s = session(handle)?;
        let (dir, _) = mod_dir(&s, index)?;
        let p = safe_join(&dir, &path).map_err(err)?;
        let bytes = read_limited(&p).map_err(err)?;
        let name = path
            .trim_end_matches(".mohidden")
            .rsplit('/')
            .next()
            .unwrap_or(&path)
            .to_string();
        Ok(preview_bytes(
            &name,
            &bytes,
            p.to_string_lossy().into_owned(),
            max_dim,
        ))
    })
}

/// Saves a text file of a mod (INI editor of the mod info dialog). The file must exist.
#[napi(ts_return_type = "Promise<void>")]
pub fn write_mod_file(handle: u32, index: u32, path: String, text: String) -> AsyncTask<Job<()>> {
    Job::new(move || {
        let s = session(handle)?;
        check_writable(&s)?;
        let (dir, _) = mod_dir(&s, index)?;
        let p = safe_join(&dir, &path).map_err(err)?;
        if !striptease_changes::textfile::is_config_path(&path) {
            return Err(err(
                "only text files (INI, TXT, JSON, …) can be edited here",
            ));
        }
        if !p.is_file() {
            return Err(err(format!("{path} does not exist")));
        }
        striptease_core::fsutil::write_atomic(&p, text.as_bytes()).map_err(err)
    })
}

/// The renames (from, to) that hide or unhide files and folders of a mod. Entries already
/// in the wanted state are left out.
fn hide_renames(paths: &[String], hidden: bool) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = if hidden {
        // A hidden folder hides its contents: they keep their names, so that unhiding the
        // folder brings all of them back.
        let in_picked = |p: &str| {
            paths.iter().any(|d| {
                p.strip_prefix(d.as_str())
                    .is_some_and(|r| r.starts_with('/'))
            })
        };
        paths
            .iter()
            .filter(|p| !is_hidden_path(p) && !in_picked(p))
            .map(|p| (p.clone(), format!("{p}{HIDDEN_SUFFIX}")))
            .collect()
    } else {
        paths
            .iter()
            .filter_map(|p| Some((p.clone(), visible_name(p)?.to_string())))
            .collect()
    };
    // Contents before their folder: renaming the folder changes the paths inside it.
    out.sort_by_key(|(p, _)| std::cmp::Reverse(p.matches('/').count()));
    out
}

/// Hides files and folders from the game (renames them to `<name>.mohidden`, like MO2) or
/// unhides them. The mod is scanned again.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn set_files_hidden(
    handle: u32,
    index: u32,
    paths: Vec<String>,
    hidden: bool,
) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let (dir, m) = mod_dir(s, index)?;
        let name = m.name.clone();
        for (from_rel, to_rel) in hide_renames(&paths, hidden) {
            let from = safe_join(&dir, &from_rel).map_err(err)?;
            let to = safe_join(&dir, &to_rel).map_err(err)?;
            if to.exists() {
                return Err(err(format!("{to_rel} already exists")));
            }
            fs::rename(&from, &to).map_err(|e| err(format!("{from_rel}: {e}")))?;
        }
        let p = striptease_index::rebuild(&s.profile, s.profile.entries(), &[name.as_str()]);
        install(handle, derive(s, Arc::new(p))?)
    })
}

// ----- asset check (PLAN Phase 9, Asset Detective) -------------------------------------------

/// What one file's check found.
struct AssetHit {
    path: String,
    source: String,
    r#mod: Option<String>,
    issues: Vec<striptease_formats::Issue>,
}

/// Reads what the check of `rel` from view origin `o` needs: DDS only the header (plus the
/// size on disk), NIF the whole file.
fn asset_bytes(
    s: &Session,
    v: &DataView,
    o: u32,
    rel: &str,
    dds: bool,
) -> Result<(Vec<u8>, u64), String> {
    use std::io::Read;
    let path = match v.sources[o as usize] {
        Src::Archive(a) => {
            let a = &v.archives[a as usize];
            let arch = a.archive.as_ref().ok_or("archive not readable")?;
            let bytes = arch.read_path(rel).map_err(|e| e.to_string())?;
            let len = bytes.len() as u64;
            return Ok((bytes, len));
        }
        Src::Game => striptease_core::fsutil::join_case_insensitive(&v.game_data, rel),
        Src::Loose(so) => s.profile.origin_file(so, rel),
    };
    let len = fs::metadata(&path).map_err(|e| e.to_string())?.len();
    if dds {
        let mut head = Vec::with_capacity(striptease_formats::dds::CHECK_HEADER_LEN);
        fs::File::open(&path)
            .map_err(|e| e.to_string())?
            .take(striptease_formats::dds::CHECK_HEADER_LEN as u64)
            .read_to_end(&mut head)
            .map_err(|e| e.to_string())?;
        Ok((head, len))
    } else {
        Ok((read_limited(&path)?, len))
    }
}

fn source_of(v: &DataView, o: u32) -> (String, Option<String>) {
    match v.sources[o as usize] {
        Src::Archive(a) => {
            let a = &v.archives[a as usize];
            (a.name.clone(), a.mod_name.clone())
        }
        Src::Game => ("Data".into(), None),
        Src::Loose(_) => {
            let name = v.tree.origins().name(o).to_string();
            (name.clone(), Some(name))
        }
    }
}

/// Looks for damaged meshes and textures (`.nif`, `.dds`). `scope`:
/// - `all`: the loose files that win (with `archives`, also files from mod archives; the
///   game's own archives are never read),
/// - `mod`: the files the mod `target` provides (its own copy, also where overridden),
/// - `crash`: the files the crash log `target` (default: the newest) names, wherever they
///   come from; names not in the load order are listed as missing.
///
/// Returns `{ checked, errors, warnings, files: [{ path, source, mod, issues }], missing,
/// truncated }` (at most 2000 files, errors first).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn asset_scan(
    handle: u32,
    scope: String,
    target: Option<String>,
    archives: bool,
) -> AsyncTask<Job<crate::Json>> {
    Job::new(move || {
        let v = current_view(handle)?;
        let s = session(handle)?;
        let t = &v.tree;
        let is_asset = |p: &str| {
            let l = p.to_ascii_lowercase();
            l.ends_with(".nif") || l.ends_with(".dds")
        };
        let mut missing: Vec<String> = Vec::new();
        // (node, origin to read from)
        let work: Vec<(NodeId, u32)> = match scope.as_str() {
            "all" => t
                .files()
                .filter(|&n| is_asset(t.node(n).name()))
                .filter_map(|n| {
                    let o = t.node(n).winner()?;
                    let keep = match v.sources[o as usize] {
                        Src::Loose(_) => true,
                        Src::Archive(a) => archives && v.archives[a as usize].mod_name.is_some(),
                        Src::Game => false,
                    };
                    keep.then_some((n, o))
                })
                .collect(),
            "mod" => {
                let name = target.clone().ok_or_else(|| err("which mod?"))?;
                let origins: Vec<u32> = t
                    .origins()
                    .ids()
                    .filter(|&o| match v.sources[o as usize] {
                        Src::Loose(_) => t.origins().name(o).eq_ignore_ascii_case(&name),
                        Src::Archive(a) => {
                            archives
                                && v.archives[a as usize]
                                    .mod_name
                                    .as_deref()
                                    .is_some_and(|m| m.eq_ignore_ascii_case(&name))
                        }
                        Src::Game => false,
                    })
                    .collect();
                if origins.is_empty() {
                    return Err(err(format!("'{name}' provides no files")));
                }
                t.files()
                    .filter(|&n| is_asset(t.node(n).name()))
                    .filter_map(|n| {
                        let p = t.node(n).providers();
                        // The highest-priority copy among the mod's origins.
                        p.iter()
                            .rev()
                            .find(|o| origins.contains(o))
                            .map(|&o| (n, o))
                    })
                    .collect()
            }
            "crash" => {
                let p = &s.profile;
                let log = match target.as_deref() {
                    Some(name) => crate::tools::find_log(p, name)?,
                    None => striptease_tools::logs::list_logs(&crate::tools::log_sources(p), &[])
                        .into_iter()
                        .find(|l| l.kind == striptease_tools::logs::LogKind::Crash)
                        .ok_or_else(|| err("no crash logs found"))?,
                };
                let text = String::from_utf8_lossy(&fs::read(&log.path).map_err(err)?).into_owned();
                let mut out = Vec::new();
                for path in striptease_tools::logs::asset_paths(&text) {
                    match crate::tools::resolve_log_asset(t, &path) {
                        Some(n) => {
                            if let Some(o) = t.node(n).winner() {
                                out.push((n, o));
                            }
                        }
                        None => missing.push(path),
                    }
                }
                out
            }
            other => return Err(err(format!("unknown scope '{other}'"))),
        };
        let checked = work.len();
        let mut hits: Vec<AssetHit> = work
            .par_iter()
            .filter_map(|&(n, o)| {
                let rel = t.node(n).path();
                let dds = rel.to_ascii_lowercase().ends_with(".dds");
                let issues = match asset_bytes(&s, &v, o, &rel, dds) {
                    Ok((bytes, len)) if dds => striptease_formats::dds::check(&bytes, len),
                    Ok((bytes, _)) => striptease_formats::nif::check(&bytes),
                    Err(e) => vec![striptease_formats::Issue {
                        severity: striptease_formats::Severity::Error,
                        message: format!("cannot be read: {e}"),
                    }],
                };
                if issues.is_empty() {
                    return None;
                }
                let (source, r#mod) = source_of(&v, o);
                Some(AssetHit {
                    path: rel,
                    source,
                    r#mod,
                    issues,
                })
            })
            .collect();
        let is_error = |h: &AssetHit| {
            h.issues
                .iter()
                .any(|i| i.severity == striptease_formats::Severity::Error)
        };
        let errors = hits.iter().filter(|h| is_error(h)).count();
        let warnings = hits.len() - errors;
        hits.sort_by(|a, b| {
            is_error(b)
                .cmp(&is_error(a))
                .then_with(|| a.path.cmp(&b.path))
        });
        let truncated = hits.len() > 2000;
        hits.truncate(2000);
        let files: Vec<serde_json::Value> = hits
            .into_iter()
            .map(|h| {
                serde_json::json!({
                    "path": h.path,
                    "source": h.source,
                    "mod": h.r#mod,
                    "issues": h.issues,
                })
            })
            .collect();
        Ok(crate::Json(serde_json::json!({
            "checked": checked,
            "errors": errors,
            "warnings": warnings,
            "files": files,
            "missing": missing,
            "truncated": truncated,
        })))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_by_type() {
        let p = preview_bytes("a.ini", b"[General]\nx=1\n", "x".into(), 256);
        assert_eq!(p.kind, "text");
        assert_eq!(p.text.as_deref(), Some("[General]\nx=1\n"));
        let p = preview_bytes("a.png", b"\x89PNG....", "x".into(), 256);
        assert_eq!(p.kind, "image");
        assert!(p.url.unwrap().starts_with("data:image/png;base64,"));
        let p = preview_bytes("a.esp", b"TES4\0\0\0\0", "x".into(), 256);
        assert_eq!(p.kind, "binary");
        let p = preview_bytes("broken.dds", b"nope", "x".into(), 256);
        assert_eq!(p.kind, "texture");
        assert!(p.note.is_some());
    }

    #[test]
    fn hides_and_unhides_folders() {
        let renames = |paths: &[&str], hidden| {
            hide_renames(
                &paths.iter().map(|p| p.to_string()).collect::<Vec<_>>(),
                hidden,
            )
        };
        let pair = |a: &str, b: &str| (a.to_string(), b.to_string());
        // Picked contents of a picked folder keep their names.
        assert_eq!(
            renames(&["a", "a/x.dds", "ab.dds", "c.mohidden/y.dds"], true),
            [pair("a", "a.mohidden"), pair("ab.dds", "ab.dds.mohidden")]
        );
        assert_eq!(
            renames(
                &[
                    "a.mohidden",
                    "a.mohidden/x.dds.mohidden",
                    "a.mohidden/y.dds"
                ],
                false
            ),
            [
                pair("a.mohidden/x.dds.mohidden", "a.mohidden/x.dds"),
                pair("a.mohidden", "a")
            ]
        );
    }

    #[test]
    fn safe_paths() {
        let root = Path::new("/x");
        assert!(safe_join(root, "../etc/passwd").is_err());
        assert!(safe_join(root, "/etc/passwd").is_err());
        assert_eq!(safe_join(root, "a/b.ini").unwrap(), Path::new("/x/a/b.ini"));
    }
}

//! The Saves tab (PLAN Phase 8): save games of the profile with their plugin lists, and
//! which of those plugins the current profile does not load.
//!
//! Saves are in the profile's `saves` folder when it has local saves (MO2's
//! `LocalSaves`), otherwise in `My Games/<game>/Saves` (inside the Wine prefix on Linux).
//! Headers are parsed in parallel and cached by path, size and modification time; only
//! the start of each save's compressed body is decoded.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use rayon::prelude::*;
use striptease_core::EntryState;
use striptease_formats::ess::{self, SaveHeader};

use crate::{Job, Session, err, session};

type Key = (u64, Option<SystemTime>);
type HeaderCache = HashMap<PathBuf, (Key, Arc<Result<SaveHeader, String>>)>;
static HEADERS: LazyLock<Mutex<HeaderCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn header(path: &Path) -> Arc<Result<SaveHeader, String>> {
    let key = fs::metadata(path)
        .map(|m| (m.len(), m.modified().ok()))
        .unwrap_or((0, None));
    if let Ok(c) = HEADERS.lock()
        && let Some((k, h)) = c.get(path)
        && *k == key
    {
        return h.clone();
    }
    let h = Arc::new(
        ess::read(path, false)
            .map(|s| s.header)
            .map_err(|e| e.to_string()),
    );
    if let Ok(mut c) = HEADERS.lock() {
        c.insert(path.to_path_buf(), (key, h.clone()));
    }
    h
}

/// The profile's save folder and whether it is profile-local.
fn saves_dir(s: &Session) -> (Option<PathBuf>, bool) {
    let inst = &s.profile.instance;
    if inst.profile_settings(&s.profile.profile).local_saves {
        return (
            Some(inst.profile_dir(&s.profile.profile).join("saves")),
            true,
        );
    }
    let env = striptease_game::Env::from_system();
    (
        crate::manage::game_install(inst).and_then(|g| g.saves_dir(&env)),
        false,
    )
}

/// What the profile knows about plugins: load state and providing mod.
struct PluginState {
    /// Lowercase name → (active, providing mod).
    listed: HashMap<String, (bool, Option<String>)>,
    /// Lowercase name → (mod, index) for plugins inside disabled mods.
    disabled: HashMap<String, (String, u32)>,
}

fn plugin_state(s: &Session, with_disabled: bool) -> PluginState {
    let p = &s.profile;
    let listed = striptease_analysis::plugin_inputs(p, crate::manage::variant(&p.instance))
        .into_iter()
        .map(|i| (i.name.to_lowercase(), (i.active, i.origin)))
        .collect();
    let mut disabled = HashMap::new();
    if with_disabled {
        let found: Vec<Vec<(String, (String, u32))>> = p
            .mods
            .par_iter()
            .enumerate()
            .filter(|(_, m)| !m.is_separator && m.state == EntryState::Disabled)
            .map(|(i, m)| {
                fs::read_dir(p.instance.mod_path(&m.name))
                    .map(|rd| {
                        rd.flatten()
                            .filter_map(|e| {
                                let n = e.file_name().to_string_lossy().to_lowercase();
                                (n.ends_with(".esp") || n.ends_with(".esm") || n.ends_with(".esl"))
                                    .then(|| (n, (m.name.clone(), i as u32)))
                            })
                            .collect()
                    })
                    .unwrap_or_default()
            })
            .collect();
        // Higher priority wins.
        for (k, v) in found.into_iter().flatten() {
            disabled.insert(k, v);
        }
    }
    PluginState { listed, disabled }
}

#[napi(object)]
pub struct SaveRow {
    pub file: String,
    pub path: String,
    pub size: f64,
    /// File modification time (Unix ms).
    pub modified: f64,
    pub character: String,
    pub level: u32,
    pub location: String,
    pub game_date: String,
    pub race: String,
    /// 0 male, 1 female.
    pub sex: u32,
    pub save_number: u32,
    /// Time stored in the save (Unix ms; 0 if unknown).
    pub saved_at: f64,
    pub plugins: u32,
    pub light_plugins: u32,
    /// Plugins of the save the profile does not load.
    pub missing: u32,
    /// The SKSE co-save (`.skse`) exists.
    pub co_save: bool,
    pub error: Option<String>,
}

#[napi(object)]
pub struct SaveList {
    pub dir: Option<String>,
    /// The profile has its own save folder.
    pub local: bool,
    pub saves: Vec<SaveRow>,
    /// SKSE co-saves without a save.
    pub orphaned_co_saves: u32,
}

/// The profile's saves, newest first.
#[napi(ts_return_type = "Promise<SaveList>")]
pub fn saves_list(handle: u32) -> AsyncTask<Job<SaveList>> {
    Job::new(move || {
        let s = session(handle)?;
        let (dir, local) = saves_dir(&s);
        let Some(dir) = dir else {
            return Ok(SaveList {
                dir: None,
                local,
                saves: Vec::new(),
                orphaned_co_saves: 0,
            });
        };
        let mut files: Vec<(PathBuf, u64, f64)> = Vec::new();
        let mut co_saves: Vec<String> = Vec::new();
        if let Ok(rd) = fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                let ext = p
                    .extension()
                    .map(|x| x.to_string_lossy().to_lowercase())
                    .unwrap_or_default();
                if ext == "skse" {
                    co_saves.push(p.with_extension("").to_string_lossy().to_lowercase());
                }
                if ext != "ess" {
                    continue;
                }
                if let Ok(m) = e.metadata() {
                    let modified = m
                        .modified()
                        .ok()
                        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                        .map_or(0.0, |d| d.as_millis() as f64);
                    files.push((p, m.len(), modified));
                }
            }
        }
        let state = plugin_state(&s, false);
        let missing = |h: &SaveHeader| {
            h.plugins
                .iter()
                .chain(&h.light_plugins)
                .filter(|p| {
                    !state
                        .listed
                        .get(&p.to_lowercase())
                        .is_some_and(|(active, _)| *active)
                })
                .count() as u32
        };
        let stems: std::collections::HashSet<String> = files
            .iter()
            .map(|(p, _, _)| p.with_extension("").to_string_lossy().to_lowercase())
            .collect();
        let mut saves: Vec<SaveRow> = files
            .par_iter()
            .map(|(p, size, modified)| {
                let h = header(p);
                let file = p
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default();
                let co_save = p.with_extension("skse").is_file();
                let base = SaveRow {
                    file,
                    path: p.to_string_lossy().into_owned(),
                    size: *size as f64,
                    modified: *modified,
                    character: String::new(),
                    level: 0,
                    location: String::new(),
                    game_date: String::new(),
                    race: String::new(),
                    sex: 0,
                    save_number: 0,
                    saved_at: 0.0,
                    plugins: 0,
                    light_plugins: 0,
                    missing: 0,
                    co_save,
                    error: None,
                };
                match &*h {
                    Ok(h) => SaveRow {
                        character: h.player_name.clone(),
                        level: h.player_level,
                        location: h.location.clone(),
                        game_date: h.game_date.clone(),
                        race: h.race.clone(),
                        sex: u32::from(h.sex),
                        save_number: h.save_number,
                        saved_at: h.saved_at_ms,
                        plugins: h.plugins.len() as u32,
                        light_plugins: h.light_plugins.len() as u32,
                        missing: missing(h),
                        ..base
                    },
                    Err(e) => SaveRow {
                        error: Some(e.clone()),
                        ..base
                    },
                }
            })
            .collect();
        saves.sort_by(|a, b| b.modified.total_cmp(&a.modified));
        let orphaned = co_saves.iter().filter(|c| !stems.contains(*c)).count() as u32;
        Ok(SaveList {
            dir: Some(dir.to_string_lossy().into_owned()),
            local,
            saves,
            orphaned_co_saves: orphaned,
        })
    })
}

/// `.skse` co-saves in `dir` whose `.ess` save is gone.
fn orphaned_co_saves(dir: &Path) -> Vec<PathBuf> {
    let ext_of = |p: &Path| {
        p.extension()
            .map(|x| x.to_string_lossy().to_lowercase())
            .unwrap_or_default()
    };
    let Ok(rd) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let files: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    let stem = |p: &Path| p.with_extension("").to_string_lossy().to_lowercase();
    let saves: std::collections::HashSet<String> = files
        .iter()
        .filter(|p| ext_of(p) == "ess")
        .map(|p| stem(p))
        .collect();
    files
        .into_iter()
        .filter(|p| ext_of(p) == "skse" && p.is_file() && !saves.contains(&stem(p)))
        .collect()
}

/// Moves the profile's orphaned SKSE co-saves (`.skse` without a save) to the system
/// trash. Returns how many it moved.
#[napi(ts_return_type = "Promise<number>")]
pub fn saves_delete_orphaned_co_saves(handle: u32) -> AsyncTask<Job<u32>> {
    Job::new(move || {
        let s = session(handle)?;
        let (dir, _) = saves_dir(&s);
        let dir = dir.ok_or_else(|| err("the save folder is unknown"))?;
        let orphans = orphaned_co_saves(&dir);
        if !orphans.is_empty() {
            trash::delete_all(&orphans)
                .map_err(|e| err(format!("moving to the trash failed: {e}")))?;
        }
        Ok(orphans.len() as u32)
    })
}

#[napi(object)]
pub struct SavePlugin {
    pub name: String,
    pub light: bool,
    /// `active`, `inactive` (in the profile, not enabled), `disabledMod` (inside a
    /// disabled mod) or `missing`.
    pub status: String,
    /// Mod providing the plugin.
    pub mod_name: Option<String>,
    /// Full-list index of a disabled mod providing it.
    pub mod_index: Option<u32>,
}

#[napi(object)]
pub struct SaveDetails {
    pub header: serde_json::Value,
    /// Screenshot as a PNG `data:` URL.
    pub screenshot: Option<String>,
    pub plugins: Vec<SavePlugin>,
}

/// Header, screenshot and plugin status of one save.
#[napi(ts_return_type = "Promise<SaveDetails>")]
pub fn save_details(handle: u32, file: String) -> AsyncTask<Job<SaveDetails>> {
    Job::new(move || {
        let s = session(handle)?;
        let (dir, _) = saves_dir(&s);
        let dir = dir.ok_or_else(|| err("the save folder is unknown"))?;
        if file.contains(['/', '\\']) {
            return Err(err("invalid file name"));
        }
        let save = ess::read(&dir.join(&file), true).map_err(err)?;
        let state = plugin_state(&s, true);
        let h = &save.header;
        let plugins = h
            .plugins
            .iter()
            .map(|n| (n, false))
            .chain(h.light_plugins.iter().map(|n| (n, true)))
            .map(|(name, light)| {
                let k = name.to_lowercase();
                let (status, mod_name, mod_index) = match state.listed.get(&k) {
                    Some((true, m)) => ("active", m.clone(), None),
                    Some((false, m)) => ("inactive", m.clone(), None),
                    None => match state.disabled.get(&k) {
                        Some((m, i)) => ("disabledMod", Some(m.clone()), Some(*i)),
                        None => ("missing", None, None),
                    },
                };
                SavePlugin {
                    name: name.clone(),
                    light,
                    status: status.into(),
                    mod_name,
                    mod_index,
                }
            })
            .collect();
        let screenshot = save.screenshot.as_ref().and_then(|px| {
            let (w, h) = (save.header.shot_width, save.header.shot_height);
            (w > 0 && h > 0).then(|| png_url(px, w, h)).flatten()
        });
        Ok(SaveDetails {
            header: serde_json::to_value(&save.header).map_err(err)?,
            screenshot,
            plugins,
        })
    })
}

fn png_url(rgba: &[u8], w: u32, h: u32) -> Option<String> {
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut wr = enc.write_header().ok()?;
        wr.write_image_data(rgba).ok()?;
    }
    Some(format!(
        "data:image/png;base64,{}",
        crate::install::base64(&out)
    ))
}

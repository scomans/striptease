//! Analysis of an opened profile (Phase 2): plugin analysis, SKSE report, LOOT
//! metadata and overwrite deletion markers, plus a per-mod summary for the overview.
//!
//! Everything is deterministic and computed from MO2's files and the game folder. The
//! expensive parts are cached (plugin skims in `.striptease/plugins.db`); the rest takes
//! milliseconds to a few hundred milliseconds on a 1,500-mod instance.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::Serialize;
use striptease_core::pluginlist;
use striptease_deploy::whiteout::{Whiteout, find_whiteouts};
use striptease_game::GameVariant;
use striptease_index::{GameFolder, LoadedProfile};
use striptease_loot::{LootInput, LootReport, Severity};
use striptease_plugins::{PluginAnalysis, PluginInput};
use striptease_skse::RuntimeVersion;
use striptease_skse::report::{AnalyzedDlls, DllInput, GameFacts, SkseReport, SkseState};

pub use striptease_loot;
pub use striptease_plugins;
pub use striptease_skse;

/// Where the LOOT masterlist lives (downloaded by the app).
#[derive(Debug, Clone, Default)]
pub struct AnalysisOptions {
    pub masterlist: Option<PathBuf>,
    pub prelude: Option<PathBuf>,
    pub language: String,
}

/// Per-mod findings, indexed like `LoadedProfile::mods`.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModFindings {
    /// Worst SKSE state of the mod's winning DLLs (`None` = no SKSE plugins).
    pub skse: Option<SkseState>,
    /// Plugins this mod provides (winning files), by load-order index.
    pub plugins: Vec<u32>,
    pub plugin_problem: bool,
    pub dirty: bool,
    pub loot: Option<Severity>,
    /// Active, has files, but every file is overwritten by other mods.
    pub fully_overwritten: bool,
}

pub struct ProfileAnalysis {
    pub variant: GameVariant,
    pub plugins: PluginAnalysis,
    pub dlls: AnalyzedDlls,
    pub facts: GameFacts,
    /// Report against the installed game with "next update" as the what-if target.
    pub skse: SkseReport,
    pub loot: Result<LootReport, String>,
    pub whiteouts: Vec<Whiteout>,
    pub mods: Vec<ModFindings>,
    pub timings: Timings,
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Timings {
    pub plugins_ms: f64,
    pub skse_ms: f64,
    pub loot_ms: f64,
    pub whiteouts_ms: f64,
    pub total_ms: f64,
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

fn is_plugin_file(name: &str) -> bool {
    let l = name.to_lowercase();
    l.ends_with(".esp") || l.ends_with(".esm") || l.ends_with(".esl")
}

/// Root-level files of the game's `Data` folder: lowercase name → real name.
fn data_root_files(data: &Path) -> HashMap<String, String> {
    std::fs::read_dir(data)
        .map(|it| {
            it.flatten()
                .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
                .filter_map(|e| {
                    let n = e.file_name().into_string().ok()?;
                    Some((n.to_lowercase(), n))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Plugins of the profile in load order with the file that wins for each. Plugins without
/// a file (their mod is disabled or gone) are left out.
pub fn plugin_inputs(p: &LoadedProfile, variant: GameVariant) -> Vec<PluginInput> {
    read_plugins(p, variant).0
}

/// The plugins of [`plugin_inputs`] if the profile's files must be rewritten to match them:
/// they list plugins without a file, or lack one that came back with its mod.
pub fn changed_plugins(p: &LoadedProfile, variant: GameVariant) -> Option<Vec<PluginInput>> {
    let (inputs, outdated) = read_plugins(p, variant);
    outdated.then_some(inputs)
}

fn read_plugins(p: &LoadedProfile, variant: GameVariant) -> (Vec<PluginInput>, bool) {
    let game = &p.instance.game_path;
    let data = game.join("Data");
    let data_files = data_root_files(&data);
    let tree = &p.tree;
    // Plugins provided by mods (root-level files of the virtual Data folder).
    let mut from_mods: HashMap<String, (String, u32)> = HashMap::new();
    for &n in tree.node(striptease_tree::ROOT).children() {
        if tree.node(n).is_dir() || !is_plugin_file(tree.node(n).name()) {
            continue;
        }
        if let Some(w) = tree.node(n).winner() {
            from_mods.insert(
                tree.node(n).name().to_lowercase(),
                (tree.node(n).name().to_string(), w),
            );
        }
    }
    let mut implicit: Vec<String> = variant
        .main_plugins()
        .iter()
        .map(|s| s.to_string())
        .collect();
    if variant == GameVariant::SkyrimSE
        && let Ok(ccc) = std::fs::read_to_string(game.join("Skyrim.ccc"))
    {
        implicit.extend(pluginlist::parse_ccc(&ccc));
    }
    let exists = |n: &str| {
        let k = n.to_lowercase();
        data_files.contains_key(&k) || from_mods.contains_key(&k)
    };
    // Only implicit plugins that exist load.
    implicit.retain(|n| exists(n));
    let (plugins_txt, loadorder_txt) = p.instance.plugin_files(&p.profile);
    let in_files = pluginlist::build_load_order(
        plugins_txt.as_deref().unwrap_or(""),
        loadorder_txt.as_deref(),
        &implicit,
    );
    let mut order = p.instance.known_plugins(&p.profile, &implicit);
    order.retain(|e| exists(&e.name));
    let outdated = order != in_files;
    // Like MO2: plugins that exist (newly installed or enabled mods, the game's Data
    // folder) but are in neither file are listed at the end, inactive. `.esm`/`.esl`
    // files come before `.esp` ones; edits then write them into both files.
    let listed: HashSet<String> = order.iter().map(|e| e.name.to_lowercase()).collect();
    let mut extra: Vec<&String> = from_mods
        .iter()
        .map(|(k, (n, _))| (k, n))
        .chain(data_files.iter().filter(|(k, _)| is_plugin_file(k)))
        .filter(|(k, _)| !listed.contains(*k))
        .map(|(_, n)| n)
        .collect();
    extra.sort_by_key(|n| (n.to_lowercase().ends_with(".esp"), n.to_lowercase()));
    extra.dedup_by_key(|n| n.to_lowercase());
    order.extend(extra.into_iter().map(|n| pluginlist::PluginEntry {
        name: n.clone(),
        active: false,
        implicit: false,
    }));
    let inputs = order
        .into_iter()
        .map(|e| {
            let key = e.name.to_lowercase();
            let (path, origin) = match from_mods.get(&key) {
                Some((name, w)) => (
                    Some(p.origin_file(*w, name)),
                    Some(tree.origins().name(*w).to_string()),
                ),
                None => (data_files.get(&key).map(|n| data.join(n)), None),
            };
            PluginInput {
                name: e.name,
                path,
                active: e.active,
                implicit: e.implicit,
                origin,
            }
        })
        .collect();
    (inputs, outdated)
}

/// The files next to the game's program, also those that mods put there.
fn game_files(p: &LoadedProfile) -> Vec<PathBuf> {
    GameFolder::of_profile(&p.instance, &p.profile).top_files()
}

/// Winning DLLs under `SKSE/Plugins` and the facts about the installed game.
pub fn skse_inputs(p: &LoadedProfile, variant: GameVariant) -> (Vec<DllInput>, GameFacts) {
    let tree = &p.tree;
    let game = &p.instance.game_path;
    let mut dlls = Vec::new();
    let mut files = BTreeSet::new();
    if let Some(dir) = tree.node(striptease_tree::ROOT).lookup("skse/plugins") {
        for &n in tree.node(dir).children() {
            if tree.node(n).is_dir() {
                continue;
            }
            let name = tree.node(n).name().to_lowercase();
            if name.ends_with(".dll")
                && let Some(w) = tree.node(n).winner()
            {
                let rel = tree.node(n).path();
                dlls.push(DllInput {
                    mod_name: tree.origins().name(w).to_string(),
                    path: p.origin_file(w, &rel),
                    rel_path: rel,
                });
            }
            files.insert(name);
        }
    }
    // The game's own Data folder can hold an Address Library too.
    if let Ok(it) = std::fs::read_dir(game.join("Data/SKSE/Plugins")) {
        files.extend(
            it.flatten()
                .map(|e| e.file_name().to_string_lossy().to_lowercase()),
        );
    }
    let folder = GameFolder::of_profile(&p.instance, &p.profile);
    let facts = GameFacts {
        vr: variant == GameVariant::SkyrimVR,
        runtime: folder
            .file(&game.join(variant.exe()))
            .and_then(|exe| striptease_skse::file_version(&exe).ok().flatten()),
        skse_runtimes: striptease_skse::installed_skse_runtimes(&folder.top_files()),
        plugin_dir_files: files,
    };
    (dlls, facts)
}

fn stamp(path: &Path) -> (u64, i64) {
    std::fs::metadata(path)
        .map(|m| {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_nanos() as i64);
            (m.len(), mtime)
        })
        .unwrap_or_default()
}

/// Cache key of a LOOT evaluation: masterlist and prelude, the active plugins (name and
/// file stamp), every origin folder's fingerprint (for `file(…)` conditions), and the
/// game folder and its `Data` folder.
fn loot_cache_key(
    p: &LoadedProfile,
    active: &[(String, PathBuf)],
    opts: &AnalysisOptions,
) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    LOOT_CACHE_FORMAT.hash(&mut h);
    for f in [opts.masterlist.as_deref(), opts.prelude.as_deref()]
        .into_iter()
        .flatten()
    {
        f.hash(&mut h);
        stamp(f).hash(&mut h);
    }
    opts.language.hash(&mut h);
    for (name, path) in active {
        name.hash(&mut h);
        stamp(path).hash(&mut h);
    }
    p.fingerprints.hash(&mut h);
    let game = &p.instance.game_path;
    stamp(game).hash(&mut h);
    stamp(&game.join("Data")).hash(&mut h);
    format!("{:016x}", h.finish())
}

const LOOT_CACHE_FORMAT: u32 = 2;

#[derive(serde::Deserialize, Serialize)]
struct LootCacheFile {
    key: String,
    report: LootReport,
}

/// One LOOT run at a time: all sessions of an instance share the shadow folder and the
/// cache file (the UI and MCP tools may analyze the same instance concurrently).
static LOOT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Sorts the active plugins with LOOT. Returns the new order of the active plugins
/// (names); inactive plugins are not part of it.
///
/// `order` (all plugins, current load order) replaces the analysis' order where the
/// profile changed since the analysis; LOOT breaks ties by the current order.
pub fn loot_sort(
    p: &LoadedProfile,
    a: &ProfileAnalysis,
    opts: &AnalysisOptions,
    order: Option<&[(String, bool)]>,
) -> Result<Vec<String>, String> {
    let userlist = userlist_path(&p.instance);
    loot_sort_with(p, a, opts, order, Some(&userlist))
}

/// The instance's LOOT userlist (rules of the user and of AI change sets, PLAN 4.6.4).
/// Generated from `.striptease/loot-rules.json`; LOOT itself reads the same format.
pub fn userlist_path(instance: &striptease_core::Instance) -> PathBuf {
    instance.data_dir().join("loot-userlist.yaml")
}

/// The LOOT groups of the masterlist plus the userlist.
pub fn loot_groups(
    p: &LoadedProfile,
    variant: GameVariant,
    opts: &AnalysisOptions,
) -> Result<Vec<striptease_loot::LootGroup>, String> {
    let masterlist = opts
        .masterlist
        .as_deref()
        .ok_or("no masterlist; download it on the Overview page first")?;
    let userlist = userlist_path(&p.instance);
    let _guard = LOOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let shadow_dir = p.instance.data_dir().join("loot");
    striptease_loot::groups(&LootInput {
        shadow_dir: &shadow_dir,
        early_plugins: variant
            .main_plugins()
            .iter()
            .map(|s| s.to_string())
            .collect(),
        vr: variant == GameVariant::SkyrimVR,
        game_path: &p.instance.game_path,
        game_files: Vec::new(),
        data_paths: Vec::new(),
        plugins: Vec::new(),
        masterlist,
        prelude: opts.prelude.as_deref(),
        userlist: Some(&userlist),
        language: "en",
    })
    .map_err(|e| e.to_string())
}

/// [`loot_sort`] with an explicit userlist (`None`: masterlist only). Previews of AI
/// rules sort with a candidate userlist before it is written.
pub fn loot_sort_with(
    p: &LoadedProfile,
    a: &ProfileAnalysis,
    opts: &AnalysisOptions,
    order: Option<&[(String, bool)]>,
    userlist: Option<&Path>,
) -> Result<Vec<String>, String> {
    let masterlist = opts
        .masterlist
        .as_deref()
        .ok_or("no masterlist; download it on the Overview page first")?;
    let inputs = plugin_inputs(p, a.variant);
    let paths: HashMap<String, PathBuf> = inputs
        .iter()
        .filter_map(|i| Some((i.name.to_lowercase(), i.path.clone()?)))
        .collect();
    let current: Vec<(String, bool)> = match order {
        Some(o) => o.to_vec(),
        None => a
            .plugins
            .plugins
            .iter()
            .map(|info| (info.name.clone(), info.active))
            .collect(),
    };
    let active: Vec<(String, PathBuf)> = current
        .iter()
        .filter(|(_, active)| *active)
        .filter_map(|(name, _)| Some((name.clone(), paths.get(&name.to_lowercase())?.clone())))
        .collect();
    let data_paths: Vec<PathBuf> = p
        .tree
        .origins()
        .ids()
        .rev()
        .map(|o| p.origin_dir(o))
        .collect();
    let _guard = LOOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let shadow_dir = p.instance.data_dir().join("loot");
    striptease_loot::sort(&LootInput {
        shadow_dir: &shadow_dir,
        early_plugins: a
            .variant
            .main_plugins()
            .iter()
            .map(|s| s.to_string())
            .collect(),
        vr: a.variant == GameVariant::SkyrimVR,
        game_path: &p.instance.game_path,
        game_files: game_files(p),
        data_paths,
        plugins: active,
        masterlist,
        prelude: opts.prelude.as_deref(),
        userlist,
        language: "en",
    })
    .map_err(|e| e.to_string())
}

fn loot_report(
    p: &LoadedProfile,
    variant: GameVariant,
    plugins: &PluginAnalysis,
    inputs: &[PluginInput],
    opts: &AnalysisOptions,
) -> Result<LootReport, String> {
    let masterlist = opts
        .masterlist
        .as_deref()
        .ok_or("no masterlist configured")?;
    let data_paths: Vec<PathBuf> = p
        .tree
        .origins()
        .ids()
        .rev()
        .map(|o| p.origin_dir(o))
        .collect();
    let active: Vec<(String, PathBuf)> = plugins
        .plugins
        .iter()
        .zip(inputs)
        .filter(|(info, _)| info.active)
        .filter_map(|(info, input)| Some((info.name.clone(), input.path.clone()?)))
        .collect();
    let _guard = LOOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // Results are cached: re-opening an unchanged profile costs a hash, not a second.
    let cache_file = p.instance.data_dir().join("loot-report.json");
    let key = loot_cache_key(p, &active, opts);
    if let Some(c) = std::fs::read(&cache_file)
        .ok()
        .and_then(|b| serde_json::from_slice::<LootCacheFile>(&b).ok())
        .filter(|c| c.key == key)
    {
        return Ok(c.report);
    }
    let shadow_dir = p.instance.data_dir().join("loot");
    let report = striptease_loot::evaluate(&LootInput {
        shadow_dir: &shadow_dir,
        early_plugins: variant
            .main_plugins()
            .iter()
            .map(|s| s.to_string())
            .collect(),
        vr: variant == GameVariant::SkyrimVR,
        game_path: &p.instance.game_path,
        game_files: game_files(p),
        data_paths,
        plugins: active,
        masterlist,
        prelude: opts.prelude.as_deref(),
        userlist: None,
        language: if opts.language.is_empty() {
            "en"
        } else {
            &opts.language
        },
    })
    .map_err(|e| e.to_string())?;
    if let Ok(json) = serde_json::to_vec(&LootCacheFile {
        key,
        report: report.clone(),
    }) {
        let _ = striptease_core::fsutil::write_atomic(&cache_file, &json);
    }
    Ok(report)
}

/// Runs the whole analysis. Plugins, SKSE and whiteouts run in parallel; LOOT needs the
/// plugin list.
pub fn analyze(p: &LoadedProfile, opts: &AnalysisOptions) -> ProfileAnalysis {
    let t0 = Instant::now();
    let variant = GameVariant::resolve(&p.instance.game_name, &p.instance.game_path);
    let cache = p.instance.data_dir().join("plugins.db");
    let mut timings = Timings::default();

    let ((inputs, plugins, plugins_ms), ((dlls, facts, skse, skse_ms), (whiteouts, wo_ms))) =
        rayon::join(
            || {
                let t = Instant::now();
                let inputs = plugin_inputs(p, variant);
                let analysis = striptease_plugins::analyze(&inputs, Some(&cache));
                (inputs, analysis, ms(t))
            },
            || {
                rayon::join(
                    || {
                        let t = Instant::now();
                        let (inputs, facts) = skse_inputs(p, variant);
                        let dlls = AnalyzedDlls::new(inputs);
                        let target = facts
                            .runtime
                            .map(|r| (striptease_skse::report::next_unknown(r), true));
                        let report = dlls.report(&facts, target);
                        (dlls, facts, report, ms(t))
                    },
                    || {
                        let t = Instant::now();
                        (find_whiteouts(&p.instance.overwrite_dir), ms(t))
                    },
                )
            },
        );
    timings.plugins_ms = plugins_ms;
    timings.skse_ms = skse_ms;
    timings.whiteouts_ms = wo_ms;

    let t = Instant::now();
    let loot = loot_report(p, variant, &plugins, &inputs, opts);
    timings.loot_ms = ms(t);

    let mods = mod_findings(p, &plugins, &skse, loot.as_ref().ok());
    timings.total_ms = ms(t0);
    ProfileAnalysis {
        variant,
        plugins,
        dlls,
        facts,
        skse,
        loot,
        whiteouts,
        mods,
        timings,
    }
}

impl ProfileAnalysis {
    /// SKSE report for another what-if target (`next`, `1.6.1170`, …).
    pub fn skse_report(&self, target: Option<&str>) -> Result<SkseReport, String> {
        let target = match target {
            None | Some("") => None,
            Some(t) => Some(
                striptease_skse::report::parse_target(t, self.facts.runtime)
                    .ok_or_else(|| format!("not a game version: {t}"))?,
            ),
        };
        Ok(self.dlls.report(&self.facts, target))
    }

    pub fn game_runtime(&self) -> Option<RuntimeVersion> {
        self.facts.runtime
    }
}

fn mod_findings(
    p: &LoadedProfile,
    plugins: &PluginAnalysis,
    skse: &SkseReport,
    loot: Option<&LootReport>,
) -> Vec<ModFindings> {
    let index: HashMap<&str, usize> = p
        .mods
        .iter()
        .enumerate()
        .map(|(i, m)| (m.name.as_str(), i))
        .collect();
    let mut out: Vec<ModFindings> = p
        .mods
        .iter()
        .map(|m| ModFindings {
            fully_overwritten: m.origin.is_some() && m.files > 0 && m.losing == m.files,
            ..Default::default()
        })
        .collect();
    for d in &skse.dlls {
        let Some(&i) = index.get(d.mod_name.as_str()) else {
            continue;
        };
        if d.state == SkseState::NotAPlugin {
            continue;
        }
        let f = &mut out[i];
        f.skse = Some(f.skse.map_or(d.state, |s| s.min(d.state)));
    }
    let loot_by_name: HashMap<String, &striptease_loot::LootPlugin> = loot
        .map(|l| {
            l.plugins
                .iter()
                .map(|p| (p.name.to_lowercase(), p))
                .collect()
        })
        .unwrap_or_default();
    for info in &plugins.plugins {
        let Some(&i) = info.origin.as_deref().and_then(|o| index.get(o)) else {
            continue;
        };
        let f = &mut out[i];
        f.plugins.push(info.index);
        f.plugin_problem |= info.has_problem();
        if info.active
            && let Some(lp) = loot_by_name.get(&info.name.to_lowercase())
        {
            f.dirty |= !lp.dirty.is_empty();
            f.loot = f.loot.max(lp.worst());
        }
    }
    out
}

#[cfg(test)]
mod tests;

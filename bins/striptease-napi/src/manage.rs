//! Manager functions besides the mod list (PLAN Phase 4): plugin list editing (activate,
//! move, LOOT sort, limits), profiles, executables and the overwrite folder.
//!
//! Plugin edits write `plugins.txt` and `loadorder.txt`; the caller re-runs the analysis
//! afterwards (plugin rows come from it, ~100 ms warm).

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use napi::bindgen_prelude::AsyncTask;
use napi_derive::napi;
use serde_json::{Value, json};
use striptease_analysis::AnalysisOptions;
use striptease_collections::Store;
use striptease_core::lock::{InstanceLock, read_only};
use striptease_core::pluginlist::{
    LockedPlugin, MasterCheck, PinItem, PluginEntry, PluginPins, apply_pins,
    plugins_with_missing_masters, restorable_plugins,
};
use striptease_core::profile::ProfileSettings;
use striptease_core::qtini::QtIni;
use striptease_core::{EntryState, Executable, Instance};
use striptease_game::{GameInstall, GameVariant};
use striptease_index::GameFolder;

use crate::edit::{
    EditResult, check_new_mod, check_writable, commit, edit_job, list_new_mod, new_mod_folder,
};
use crate::{Job, Json, Session, err, session, variant};

// ----- plugins --------------------------------------------------------------------------------

pub(crate) struct OrderItem {
    pub entry: PluginEntry,
    pub master: bool,
}

pub(crate) fn plugin_order(s: &Session) -> napi::Result<Vec<OrderItem>> {
    let a = s
        .analysis
        .read()
        .map_err(err)?
        .clone()
        .ok_or_else(|| err("the profile has not been analyzed yet"))?;
    if let Some(order) = s.shared.pending_plugins(&a)? {
        return Ok(order
            .iter()
            .map(|(entry, master)| OrderItem {
                entry: entry.clone(),
                master: *master,
            })
            .collect());
    }
    Ok(a.plugins
        .plugins
        .iter()
        .map(|p| OrderItem {
            entry: PluginEntry {
                name: p.name.clone(),
                active: p.active,
                implicit: p.implicit,
            },
            master: p.is_master,
        })
        .collect())
}

/// Keeps the game's rules: implicit plugins first (fixed order), then masters, then the
/// rest, each group in the given order.
pub(crate) fn normalize(order: Vec<OrderItem>) -> Vec<OrderItem> {
    let (implicit, rest): (Vec<_>, Vec<_>) = order.into_iter().partition(|p| p.entry.implicit);
    let (masters, others): (Vec<_>, Vec<_>) = rest.into_iter().partition(|p| p.master);
    implicit.into_iter().chain(masters).chain(others).collect()
}

// ----- pins (PLAN Phase 9) ----------------------------------------------------------------------

fn pins_file(s: &Session) -> PathBuf {
    s.profile
        .instance
        .data_dir()
        .join("plugin-pins")
        .join(format!("{}.json", s.profile.profile))
}

pub(crate) fn read_pins(s: &Session) -> PluginPins {
    fs::read(pins_file(s))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn write_pins(s: &Session, pins: &PluginPins) -> napi::Result<()> {
    let path = pins_file(s);
    if pins.is_empty() {
        let _ = fs::remove_file(&path);
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(err)?;
    }
    let json = serde_json::to_vec_pretty(pins).map_err(err)?;
    striptease_core::fsutil::write_atomic(&path, &json).map_err(err)
}

/// The order with the profile's pins applied (expects a normalized order).
pub(crate) fn pinned(s: &Session, order: Vec<OrderItem>) -> Vec<OrderItem> {
    let pins = read_pins(s);
    if pins.is_empty() {
        return order;
    }
    let items: Vec<PinItem> = order
        .iter()
        .map(|o| PinItem {
            name: o.entry.name.clone(),
            master: o.master,
            implicit: o.entry.implicit,
        })
        .collect();
    let idx = apply_pins(&items, &pins);
    let mut slots: Vec<Option<OrderItem>> = order.into_iter().map(Some).collect();
    idx.into_iter().filter_map(|i| slots[i].take()).collect()
}

/// Writes `plugins.txt` and `loadorder.txt`. The profile's pins are applied first, so no
/// edit (moves, LOOT, change sets) can shift a pinned plugin.
pub(crate) fn write_plugins(s: &Session, order: &[OrderItem]) -> napi::Result<()> {
    let order = pinned(
        s,
        order
            .iter()
            .map(|o| OrderItem {
                entry: o.entry.clone(),
                master: o.master,
            })
            .collect(),
    );
    let order = order.as_slice();
    check_writable(s)?;
    crate::edit::backup(s, "plugins.txt");
    crate::edit::backup(s, "loadorder.txt");
    let entries: Vec<PluginEntry> = order.iter().map(|o| o.entry.clone()).collect();
    s.profile
        .instance
        .write_plugin_order(&s.profile.profile, &entries)
        .map_err(err)?;
    if let Some(a) = s.analysis.read().map_err(err)?.clone() {
        s.shared.set_pending_plugins(
            a,
            order.iter().map(|o| (o.entry.clone(), o.master)).collect(),
        )?;
    }
    Ok(())
}

/// How many entries must move to turn `current` into `new`: everything outside the
/// longest common subsequence (both are permutations of the same names).
pub(crate) fn moved_count(current: &[String], new: &[String]) -> usize {
    let pos: std::collections::HashMap<String, usize> = current
        .iter()
        .enumerate()
        .map(|(i, n)| (n.to_lowercase(), i))
        .collect();
    // Longest increasing subsequence of the old positions in the new order.
    let mut tails: Vec<usize> = Vec::new();
    for p in new.iter().filter_map(|n| pos.get(&n.to_lowercase())) {
        let at = tails.partition_point(|&t| t < *p);
        if at == tails.len() {
            tails.push(*p);
        } else {
            tails[at] = *p;
        }
    }
    new.len() - tails.len()
}

/// Activates or deactivates plugins (by name). Implicitly active plugins cannot be
/// changed. Returns how many changed. Re-run the analysis afterwards.
#[napi(catch_unwind)]
pub fn set_plugins_active(handle: u32, names: Vec<String>, active: bool) -> napi::Result<u32> {
    let s = session(handle)?;
    let _guard = s.shared.serialize_edits()?;
    let mut order = plugin_order(&s)?;
    let wanted: HashSet<String> = names.iter().map(|n| n.to_lowercase()).collect();
    let mut changed = 0;
    for p in &mut order {
        if !p.entry.implicit
            && p.entry.active != active
            && wanted.contains(&p.entry.name.to_lowercase())
        {
            p.entry.active = active;
            changed += 1;
        }
    }
    if changed > 0 {
        write_plugins(&s, &order)?;
    }
    Ok(changed)
}

// ----- missing masters (PLAN Phase 9) ------------------------------------------------------------

/// The plugin order with the masters of each plugin from the analysis.
fn master_checks(s: &Session, order: &[OrderItem]) -> napi::Result<Vec<MasterCheck>> {
    let a = s
        .analysis
        .read()
        .map_err(err)?
        .clone()
        .ok_or_else(|| err("the profile has not been analyzed yet"))?;
    let info: std::collections::HashMap<String, &striptease_plugins::PluginInfo> = a
        .plugins
        .plugins
        .iter()
        .map(|p| (p.name.to_lowercase(), p))
        .collect();
    Ok(order
        .iter()
        .map(|o| {
            let i = info.get(&o.entry.name.to_lowercase());
            MasterCheck {
                name: o.entry.name.clone(),
                active: o.entry.active,
                implicit: o.entry.implicit,
                present: i.is_some_and(|i| !i.missing_file),
                masters: i.map(|i| i.masters.clone()).unwrap_or_default(),
            }
        })
        .collect())
}

/// Where the plugins switched off for missing masters are remembered, per profile.
fn missing_masters_file(s: &Session) -> PathBuf {
    s.profile
        .instance
        .data_dir()
        .join("missing-masters")
        .join(format!("{}.json", s.profile.profile))
}

fn read_stored(s: &Session) -> Vec<String> {
    fs::read(missing_masters_file(s))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn write_stored(s: &Session, names: &[String]) -> napi::Result<()> {
    let path = missing_masters_file(s);
    if names.is_empty() {
        let _ = fs::remove_file(&path);
        return Ok(());
    }
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(err)?;
    }
    let json = serde_json::to_vec_pretty(names).map_err(err)?;
    striptease_core::fsutil::write_atomic(&path, &json).map_err(err)
}

/// Active plugins with a missing master (cascading), the remembered ones and which of
/// those could be switched on again now.
fn missing_master_state(s: &Session) -> napi::Result<(Vec<String>, Vec<String>, Vec<String>)> {
    let checks = master_checks(s, &plugin_order(s)?)?;
    // Plugins of disabled mods stay remembered, but there is nothing to show or restore.
    let known: HashSet<String> = checks.iter().map(|c| c.name.to_lowercase()).collect();
    let mut stored = read_stored(s);
    stored.retain(|n| known.contains(&n.to_lowercase()));
    let restorable = restorable_plugins(&checks, &stored);
    Ok((plugins_with_missing_masters(&checks), stored, restorable))
}

/// Switches off every active plugin with a missing master, and the plugins that only lose
/// a master through that; remembers them for `restore_missing_master_plugins`.
#[napi(catch_unwind)]
pub fn disable_missing_master_plugins(handle: u32) -> napi::Result<u32> {
    let s = session(handle)?;
    let _guard = s.shared.serialize_edits()?;
    let mut order = plugin_order(&s)?;
    let off = plugins_with_missing_masters(&master_checks(&s, &order)?);
    if off.is_empty() {
        return Ok(0);
    }
    let set: HashSet<String> = off.iter().map(|n| n.to_lowercase()).collect();
    for p in &mut order {
        if set.contains(&p.entry.name.to_lowercase()) {
            p.entry.active = false;
        }
    }
    write_plugins(&s, &order)?;
    let mut stored = read_stored(&s);
    for n in &off {
        if !stored.iter().any(|x| x.eq_ignore_ascii_case(n)) {
            stored.push(n.clone());
        }
    }
    write_stored(&s, &stored)?;
    Ok(off.len() as u32)
}

/// Switches the remembered plugins back on whose masters are loaded again; the others
/// stay remembered.
#[napi(catch_unwind)]
pub fn restore_missing_master_plugins(handle: u32) -> napi::Result<u32> {
    let s = session(handle)?;
    let _guard = s.shared.serialize_edits()?;
    let mut order = plugin_order(&s)?;
    let stored = read_stored(&s);
    let back = restorable_plugins(&master_checks(&s, &order)?, &stored);
    let set: HashSet<String> = back.iter().map(|n| n.to_lowercase()).collect();
    if !set.is_empty() {
        for p in &mut order {
            if set.contains(&p.entry.name.to_lowercase()) {
                p.entry.active = true;
            }
        }
        write_plugins(&s, &order)?;
    }
    // Plugins that are not in the load order now may return with their mod.
    let rest: Vec<String> = stored
        .into_iter()
        .filter(|n| !set.contains(&n.to_lowercase()))
        .collect();
    write_stored(&s, &rest)?;
    Ok(back.len() as u32)
}

/// Moves plugins (by name) to `target` (load-order index before the move). Masters stay
/// before non-masters and implicit plugins at the top, as the game requires.
#[napi(catch_unwind)]
pub fn move_plugins(handle: u32, names: Vec<String>, target: u32) -> napi::Result<()> {
    let s = session(handle)?;
    let _guard = s.shared.serialize_edits()?;
    let order = plugin_order(&s)?;
    let wanted: HashSet<String> = names.iter().map(|n| n.to_lowercase()).collect();
    let target = (target as usize).min(order.len());
    let before = order
        .iter()
        .take(target)
        .filter(|p| wanted.contains(&p.entry.name.to_lowercase()) && !p.entry.implicit)
        .count();
    let (moved, mut rest): (Vec<_>, Vec<_>) = order
        .into_iter()
        .partition(|p| wanted.contains(&p.entry.name.to_lowercase()) && !p.entry.implicit);
    let at = (target - before).min(rest.len());
    rest.splice(at..at, moved);
    let new = normalize(rest);
    // A locked plugin moved by hand keeps its lock at the new place.
    let mut pins = read_pins(&s);
    let mut relocked = false;
    for l in &mut pins.locked {
        if wanted.contains(&l.name.to_lowercase())
            && let Some(i) = new
                .iter()
                .position(|p| p.entry.name.eq_ignore_ascii_case(&l.name))
        {
            l.index = i as u32;
            relocked = true;
        }
    }
    if relocked {
        write_pins(&s, &pins)?;
    }
    write_plugins(&s, &new)
}

/// The profile's pins (`{last: [names], locked: [{name, index}]}`).
#[napi(catch_unwind)]
pub fn plugin_pins(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    Ok(Json(serde_json::to_value(read_pins(&s)).map_err(err)?))
}

/// Pins plugins (by name): `last` keeps them at the end (in the order pinned), `lock`
/// keeps them at their current index, `none` releases them. Re-applies the order and
/// returns how many plugins moved. Re-run the analysis afterwards.
#[napi(catch_unwind)]
pub fn pin_plugins(handle: u32, names: Vec<String>, mode: String) -> napi::Result<u32> {
    let s = session(handle)?;
    let _guard = s.shared.serialize_edits()?;
    check_writable(&s)?;
    let order = plugin_order(&s)?;
    let mut pins = read_pins(&s);
    let wanted: HashSet<String> = names.iter().map(|n| n.to_lowercase()).collect();
    pins.last.retain(|n| !wanted.contains(&n.to_lowercase()));
    pins.locked
        .retain(|l| !wanted.contains(&l.name.to_lowercase()));
    // In load order, implicit plugins excluded (they never move).
    let targets: Vec<(usize, String)> = order
        .iter()
        .enumerate()
        .filter(|(_, p)| !p.entry.implicit && wanted.contains(&p.entry.name.to_lowercase()))
        .map(|(i, p)| (i, p.entry.name.clone()))
        .collect();
    match mode.as_str() {
        "last" => pins.last.extend(targets.into_iter().map(|(_, n)| n)),
        "lock" => pins
            .locked
            .extend(targets.into_iter().map(|(i, name)| LockedPlugin {
                name,
                index: i as u32,
            })),
        "none" => {}
        other => return Err(err(format!("unknown pin mode '{other}'"))),
    }
    write_pins(&s, &pins)?;
    let current: Vec<String> = order.iter().map(|p| p.entry.name.clone()).collect();
    let new = pinned(&s, normalize(order));
    let names: Vec<String> = new.iter().map(|p| p.entry.name.clone()).collect();
    let moved = moved_count(&current, &names);
    if moved > 0 {
        write_plugins(&s, &new)?;
    }
    Ok(moved as u32)
}

/// Sorts the active plugins with LOOT. Inactive plugins stay behind their predecessor.
/// With `apply` the result is written; otherwise only reported. Returns
/// `{ moved, order }` (order = all plugins).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn loot_sort_plugins(
    handle: u32,
    masterlist: Option<String>,
    prelude: Option<String>,
    apply: bool,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let a = s
            .analysis
            .read()
            .map_err(err)?
            .clone()
            .ok_or_else(|| err("the profile has not been analyzed yet"))?;
        let opts = AnalysisOptions {
            masterlist: masterlist.map(PathBuf::from),
            prelude: prelude.map(PathBuf::from),
            language: "en".into(),
        };
        let _guard = s.shared.serialize_edits()?;
        let order = plugin_order(&s)?;
        let input: Vec<(String, bool)> = order
            .iter()
            .map(|p| (p.entry.name.clone(), p.entry.active))
            .collect();
        let sorted =
            striptease_analysis::loot_sort(&s.profile, a.variant, &opts, &input).map_err(err)?;
        let current: Vec<String> = order.iter().map(|p| p.entry.name.clone()).collect();
        // The game loads implicit plugins (main files, Skyrim.ccc) in its own fixed
        // order; LOOT may suggest another one, which would not take effect.
        let implicit: HashSet<String> = order
            .iter()
            .filter(|p| p.entry.implicit)
            .map(|p| p.entry.name.to_lowercase())
            .collect();
        let sorted: Vec<String> = sorted
            .into_iter()
            .filter(|n| !implicit.contains(&n.to_lowercase()))
            .collect();
        let merged = crate::edit::merge_order(&current, &sorted, |n| n.to_lowercase());
        let mut by_name: std::collections::HashMap<String, OrderItem> = order
            .into_iter()
            .map(|p| (p.entry.name.to_lowercase(), p))
            .collect();
        let new: Vec<OrderItem> = merged
            .iter()
            .filter_map(|n| by_name.remove(&n.to_lowercase()))
            .collect();
        // Pinned plugins stay where the pins hold them, whatever LOOT says.
        let new = pinned(&s, normalize(new));
        let names: Vec<String> = new.iter().map(|p| p.entry.name.clone()).collect();
        let moved = moved_count(&current, &names);
        if apply && moved > 0 {
            write_plugins(&s, &new)?;
        }
        Ok(Json(json!({
            "moved": moved,
            "order": names,
        })))
    })
}

/// Where new plugins go: each one right behind its nearest predecessor in LOOT's order
/// that is already placed (at the front if it has none). The existing order is kept as
/// it is; only the new plugins move. Names compare case-insensitively.
fn place_new(current: &[String], sorted: &[String], new: &HashSet<String>) -> Vec<String> {
    let key = |n: &str| n.to_lowercase();
    let mut out: Vec<String> = current
        .iter()
        .filter(|n| !new.contains(&key(n)))
        .cloned()
        .collect();
    let mut placed: Vec<String> = Vec::new();
    for (i, n) in sorted.iter().enumerate() {
        if !new.contains(&key(n)) {
            continue;
        }
        let at = sorted[..i]
            .iter()
            .rev()
            .find_map(|p| out.iter().position(|x| key(x) == key(p)))
            .map_or(0, |p| p + 1);
        out.insert(at, n.clone());
        placed.push(key(n));
    }
    // New plugins LOOT did not sort (unknown to it) stay where they were, at the end.
    for n in current {
        if new.contains(&key(n)) && !placed.contains(&key(n)) {
            out.push(n.clone());
        }
    }
    out
}

/// Activates plugins (by name), e.g. those of a freshly installed mod, and with `place`
/// moves the ones it switched on where LOOT sorts them, keeping every other plugin where
/// it is. Needs an
/// analysis that already lists them (re-analyze after the install first). Returns
/// `{ activated, placed, error, total, plugins: [{ name, index, after, before }] }`; a LOOT
/// failure leaves the plugins active at their
/// current place and is reported in `error`.
#[napi(ts_return_type = "Promise<unknown>")]
pub fn add_plugins(
    handle: u32,
    names: Vec<String>,
    place: bool,
    masterlist: Option<String>,
    prelude: Option<String>,
) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let s = session(handle)?;
        let a = s
            .analysis
            .read()
            .map_err(err)?
            .clone()
            .ok_or_else(|| err("the profile has not been analyzed yet"))?;
        let _guard = s.shared.serialize_edits()?;
        let mut order = plugin_order(&s)?;
        let wanted: HashSet<String> = names.iter().map(|n| n.to_lowercase()).collect();
        let mut new: HashSet<String> = HashSet::new();
        let mut activated = 0;
        for p in &mut order {
            let k = p.entry.name.to_lowercase();
            // Only plugins that were off are new: already active ones keep their place.
            if !p.entry.implicit && !p.entry.active && wanted.contains(&k) {
                p.entry.active = true;
                activated += 1;
                new.insert(k);
            }
        }
        if new.is_empty() {
            // Same shape as below (the UI reads `plugins`): e.g. an update whose plugins
            // are already active.
            return Ok(Json(json!({
                "activated": 0, "placed": false, "error": null,
                "total": order.len(), "plugins": [],
            })));
        }
        let mut error: Option<String> = None;
        let mut placed = false;
        if place {
            let opts = AnalysisOptions {
                masterlist: masterlist.map(PathBuf::from),
                prelude: prelude.map(PathBuf::from),
                language: "en".into(),
            };
            let input: Vec<(String, bool)> = order
                .iter()
                .map(|p| (p.entry.name.clone(), p.entry.active))
                .collect();
            match striptease_analysis::loot_sort(&s.profile, a.variant, &opts, &input) {
                Ok(sorted) => {
                    let current: Vec<String> = order.iter().map(|p| p.entry.name.clone()).collect();
                    let merged = place_new(&current, &sorted, &new);
                    let mut by_name: std::collections::HashMap<String, OrderItem> = order
                        .into_iter()
                        .map(|p| (p.entry.name.to_lowercase(), p))
                        .collect();
                    order = merged
                        .iter()
                        .filter_map(|n| by_name.remove(&n.to_lowercase()))
                        .collect();
                    placed = true;
                }
                Err(e) => error = Some(e),
            }
        }
        let order = normalize(order);
        write_plugins(&s, &order)?;
        // Where each activated plugin ended up (load-order index as on the Plugins page)
        // and between which plugins, for the report after the install.
        let positions: Vec<Value> = order
            .iter()
            .enumerate()
            .filter(|(_, p)| new.contains(&p.entry.name.to_lowercase()))
            .map(|(i, p)| {
                let name_at =
                    |j: Option<usize>| j.and_then(|j| order.get(j)).map(|o| o.entry.name.clone());
                json!({
                    "name": p.entry.name,
                    "index": i,
                    "after": name_at(i.checked_sub(1)),
                    "before": name_at(Some(i + 1)),
                })
            })
            .collect();
        Ok(Json(json!({
            "activated": activated,
            "placed": placed,
            "error": error,
            "total": order.len(),
            "plugins": positions,
        })))
    })
}

/// Plugin limits and variant-specific warnings (JSON).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn plugin_status(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let a = s.analysis.read().map_err(err)?.clone();
    let vr = GameVariant::from_mo2_game_name(&s.profile.instance.game_name)
        .is_some_and(|v| v == GameVariant::SkyrimVR);
    let (regular, light) = a
        .as_ref()
        .map(|a| (a.plugins.stats.active_regular, a.plugins.stats.active_light))
        .unwrap_or((0, 0));
    let vr_esl = s
        .profile
        .tree
        .node(striptease_tree::ROOT)
        .lookup("skse/plugins/skyrimvresl.dll")
        .is_some();
    let mut warnings = Vec::new();
    // 0x00–0xFD are regular slots, 0xFE is shared by all light plugins.
    if regular > 254 {
        warnings.push(format!(
            "{regular} regular plugins are active; the game loads at most 254 (the rest do not load)"
        ));
    }
    if light > 4096 {
        warnings.push(format!(
            "{light} light plugins are active; the game loads at most 4096"
        ));
    }
    if vr && light > 0 && !vr_esl {
        warnings.push(format!(
            "Skyrim VR loads light plugins (ESL) only with the SKSE plugin \"Skyrim VR ESL Support\"; {light} are active"
        ));
    }
    let (missing, stored, restorable) = missing_master_state(&s).unwrap_or_default();
    Ok(Json(json!({
        "activeRegular": regular,
        "activeLight": light,
        "maxRegular": 254,
        "maxLight": 4096,
        "vr": vr,
        "vrEslSupport": vr_esl,
        "warnings": warnings,
        "missingMasterPlugins": missing,
        "switchedOff": stored,
        "restorable": restorable,
    })))
}

// ----- profiles ---------------------------------------------------------------------------------

/// The game install of an instance (for the INI folder and the runner).
pub(crate) fn game_install(instance: &Instance) -> Option<GameInstall> {
    striptease_game::install_for(&instance.game_path, &striptease_game::Env::from_system())
}

pub(crate) fn ini_source(instance: &Instance) -> Option<PathBuf> {
    let env = striptease_game::Env::from_system();
    game_install(instance)?.my_games_dir(&env)
}

/// Opens an instance for writing: fails while MO2 has it open or another app process
/// edits it.
fn writable_instance(dir: &str) -> napi::Result<(Instance, InstanceLock)> {
    let inst = Instance::open(dir).map_err(err)?;
    if let Some(r) = read_only(&inst) {
        return Err(err(r));
    }
    let lock = InstanceLock::acquire(&inst.data_dir()).map_err(err)?;
    Ok((inst, lock))
}

#[napi(object)]
pub struct ProfileInfo {
    pub name: String,
    pub local_settings: bool,
    pub local_saves: bool,
    pub selected: bool,
}

#[napi(catch_unwind)]
pub fn list_profiles(dir: String) -> napi::Result<Vec<ProfileInfo>> {
    let inst = Instance::open(&dir).map_err(err)?;
    Ok(inst
        .profiles()
        .map_err(err)?
        .into_iter()
        .map(|name| {
            let s = inst.profile_settings(&name);
            ProfileInfo {
                selected: inst.selected_profile.as_deref() == Some(name.as_str()),
                local_settings: s.local_settings,
                local_saves: s.local_saves,
                name,
            }
        })
        .collect())
}

/// Creates a profile from the mod list of `template` (all mods disabled).
#[napi(catch_unwind)]
pub fn create_profile(
    dir: String,
    name: String,
    template: Option<String>,
    local_settings: bool,
    local_saves: bool,
) -> napi::Result<()> {
    let (inst, _lock) = writable_instance(&dir)?;
    let v = variant(&inst);
    inst.create_profile(
        &name,
        template.as_deref(),
        ProfileSettings {
            local_settings,
            local_saves,
        },
        v.ini_files(),
        ini_source(&inst).as_deref(),
    )
    .map_err(err)
}

#[napi(catch_unwind)]
pub fn copy_profile(dir: String, from: String, to: String) -> napi::Result<()> {
    let (inst, _lock) = writable_instance(&dir)?;
    inst.copy_profile(&from, &to).map_err(err)
}

#[napi(catch_unwind)]
pub fn rename_profile(dir: String, from: String, to: String) -> napi::Result<()> {
    let (mut inst, _lock) = writable_instance(&dir)?;
    let data_dir = inst.data_dir();
    Store::check_profile_idle(&data_dir, &from).map_err(err)?;
    inst.rename_profile(&from, &to).map_err(err)?;
    Store::follow_profile(&data_dir, &from, &to).map_err(err)
}

/// Moves a profile to `.striptease/trash/profiles/`. Returns the new location.
#[napi(catch_unwind)]
pub fn remove_profile(dir: String, name: String) -> napi::Result<String> {
    let (inst, _lock) = writable_instance(&dir)?;
    inst.remove_profile(&name)
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(err)
}

/// Makes `name` the selected profile in `ModOrganizer.ini`.
#[napi(catch_unwind)]
pub fn select_profile(dir: String, name: String) -> napi::Result<()> {
    let (mut inst, _lock) = writable_instance(&dir)?;
    inst.select_profile(&name).map_err(err)
}

#[napi(catch_unwind)]
pub fn set_profile_settings(
    dir: String,
    name: String,
    local_settings: bool,
    local_saves: bool,
) -> napi::Result<()> {
    let (inst, _lock) = writable_instance(&dir)?;
    let v = variant(&inst);
    inst.set_profile_settings(
        &name,
        ProfileSettings {
            local_settings,
            local_saves,
        },
        v.ini_files(),
        ini_source(&inst).as_deref(),
    )
    .map_err(err)
}

// ----- executables --------------------------------------------------------------------------------

/// `.striptease/executables.json`: what S.T.R.I.P.T.E.A.S.E. stores per executable
/// beyond MO2's fields (title → `{ "cpuAffinity": "0-3,6" }`).
fn exe_extras_path(inst: &Instance) -> PathBuf {
    inst.data_dir().join("executables.json")
}

fn exe_extras(inst: &Instance) -> serde_json::Map<String, Value> {
    fs::read(exe_extras_path(inst))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("executables")?.as_object().cloned())
        .unwrap_or_default()
}

fn cpu_affinity(extras: &serde_json::Map<String, Value>, title: &str) -> String {
    extras
        .get(title)
        .and_then(|e| e.get("cpuAffinity"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

/// The game itself or its SKSE loader. Not the game's launcher, which waits for a click.
fn starts_game(v: GameVariant, binary: &Path) -> bool {
    binary.file_name().is_some_and(|f| {
        [v.exe(), v.skse_loader()]
            .iter()
            .any(|g| f.eq_ignore_ascii_case(g))
    })
}

/// Does the instance's game run, no matter who started it?
#[napi(catch_unwind)]
pub fn game_running(dir: String) -> napi::Result<bool> {
    let inst = Instance::open(&dir).map_err(err)?;
    Ok(striptease_core::process::is_running(variant(&inst).exe()))
}

fn exe_json(inst: &Instance, game: &GameFolder, e: &Executable, output: Option<&String>) -> Value {
    json!({
        "title": e.title,
        "binary": e.binary.to_string_lossy(),
        "arguments": e.arguments,
        "workingDirectory": e.working_directory.as_ref().map(|p| p.to_string_lossy().into_owned()),
        "steamAppId": e.steam_app_id,
        "hide": e.hide,
        "toolbar": e.toolbar,
        "exists": game.file(&e.binary).is_some(),
        "outputMod": output,
        "outputModPath": output.map(|m| inst.mods_dir.join(m).to_string_lossy().into_owned()),
        "insideGame": e.binary.starts_with(&inst.game_path),
        "isGame": starts_game(variant(inst), &e.binary),
        "cpuAffinity": "",
    })
}

/// `[custom_overwrites]` of a profile's `settings.ini`: executable title → mod name
/// that receives the program's new files instead of the overwrite folder.
pub(crate) fn custom_overwrites(inst: &Instance, profile: &str) -> Vec<(String, String)> {
    let text = fs::read(inst.profile_dir(profile).join("settings.ini"))
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_default();
    QtIni::parse(&text)
        .section("custom_overwrites")
        .map(|sec| {
            sec.iter()
                .map(|(k, v)| (percent_decode(k), v.clone()))
                .collect()
        })
        .unwrap_or_default()
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16)
        {
            out.push(v);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The executables of an instance with per-profile output mods (JSON).
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn list_executables(dir: String, profile: String) -> napi::Result<Json> {
    let inst = Instance::open(&dir).map_err(err)?;
    let outputs = custom_overwrites(&inst, &profile);
    let extras = exe_extras(&inst);
    let game = GameFolder::of_profile(&inst, &profile);
    let list: Vec<Value> = inst
        .executables
        .iter()
        .map(|e| {
            let out = outputs.iter().find(|(t, _)| t == &e.title).map(|(_, m)| m);
            let mut v = exe_json(&inst, &game, e, out);
            v["cpuAffinity"] = json!(cpu_affinity(&extras, &e.title));
            v
        })
        .collect();
    Ok(Json(json!(list)))
}

/// Suggested executables for the game: SKSE/SKSEVR loader first (the default), then the
/// game and its launcher, if they exist in the game folder or in an active mod's `Root/`.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn default_executables(dir: String, profile: String) -> napi::Result<Json> {
    let inst = Instance::open(&dir).map_err(err)?;
    let v = variant(&inst);
    let game = GameFolder::of_profile(&inst, &profile);
    let mk = |title: &str, file: &str| -> Option<Value> {
        let binary = inst.game_path.join(file);
        game.file(&binary).is_some().then(|| {
            exe_json(
                &inst,
                &game,
                &Executable {
                    title: title.into(),
                    binary,
                    arguments: String::new(),
                    working_directory: Some(inst.game_path.clone()),
                    steam_app_id: String::new(),
                    hide: false,
                    toolbar: false,
                },
                None,
            )
        })
    };
    let skse = if v == GameVariant::SkyrimVR {
        "SKSEVR"
    } else {
        "SKSE"
    };
    let list: Vec<Value> = [
        mk(skse, v.skse_loader()),
        mk(v.mo2_game_name(), v.exe()),
        mk(&format!("{} Launcher", v.mo2_game_name()), v.launcher()),
    ]
    .into_iter()
    .flatten()
    .collect();
    Ok(Json(json!(list)))
}

/// Saves the executables (`[customExecutables]`) and the profile's output mods
/// (`[custom_overwrites]`). `list` items: title, binary, arguments, workingDirectory,
/// steamAppId, hide, toolbar, outputMod.
#[napi(catch_unwind)]
pub fn save_executables(
    dir: String,
    profile: String,
    #[napi(ts_arg_type = "unknown[]")] list: Vec<Value>,
) -> napi::Result<()> {
    let (mut inst, _lock) = writable_instance(&dir)?;
    let str_of = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let mut titles = HashSet::new();
    let mut exes = Vec::new();
    let mut outputs = Vec::new();
    let mut extras = serde_json::Map::new();
    for v in &list {
        let title = str_of(v, "title").trim().to_string();
        if title.is_empty() {
            return Err(err("every executable needs a title"));
        }
        if !titles.insert(title.to_lowercase()) {
            return Err(err(format!("the title '{title}' is used twice")));
        }
        let binary = str_of(v, "binary");
        if binary.trim().is_empty() {
            return Err(err(format!("'{title}' has no program")));
        }
        let wd = str_of(v, "workingDirectory");
        exes.push(Executable {
            title: title.clone(),
            binary: PathBuf::from(binary.trim()),
            arguments: str_of(v, "arguments"),
            working_directory: (!wd.trim().is_empty()).then(|| PathBuf::from(wd.trim())),
            steam_app_id: str_of(v, "steamAppId"),
            hide: v.get("hide").and_then(Value::as_bool).unwrap_or(false),
            toolbar: v.get("toolbar").and_then(Value::as_bool).unwrap_or(false),
        });
        let affinity = str_of(v, "cpuAffinity").trim().to_string();
        if !affinity.is_empty() {
            let cpus = striptease_core::process::cpu::parse_cpu_list(&affinity)
                .map_err(|e| err(format!("'{title}': {e}")))?;
            if cpus.is_empty() {
                return Err(err(format!("'{title}': the CPU list is empty")));
            }
            extras.insert(title.clone(), json!({ "cpuAffinity": affinity }));
        }
        let out = str_of(v, "outputMod");
        if !out.trim().is_empty() {
            outputs.push((title, out.trim().to_string()));
        }
    }
    inst.write_executables(&exes).map_err(err)?;
    let extras_file = exe_extras_path(&inst);
    if extras.is_empty() {
        let _ = fs::remove_file(&extras_file);
    } else {
        fs::create_dir_all(inst.data_dir()).map_err(err)?;
        let text = serde_json::to_vec_pretty(&json!({ "version": 1, "executables": extras }))
            .map_err(err)?;
        striptease_core::fsutil::write_atomic(&extras_file, &text).map_err(err)?;
    }
    // [custom_overwrites] lives in the profile's settings.ini.
    let settings = inst.profile_dir(&profile).join("settings.ini");
    let text = fs::read(&settings)
        .map(|b| String::from_utf8_lossy(&b).into_owned())
        .unwrap_or_else(|_| "[General]\n".into());
    let mut e = striptease_core::qtini::IniEdit::new(&text);
    e.remove_where("custom_overwrites", |_| true);
    for (title, m) in &outputs {
        e.set(
            "custom_overwrites",
            &striptease_core::layout::qsettings_key(title),
            m,
        );
    }
    striptease_core::fsutil::write_atomic(&settings, e.finish().as_bytes()).map_err(err)
}

// ----- overwrite ----------------------------------------------------------------------------------

#[napi(object)]
pub struct OverwriteEntry {
    pub name: String,
    /// Path relative to the overwrite folder (`/`-separated).
    pub path: String,
    pub is_dir: bool,
    /// Size in bytes (files) or of all files inside (folders).
    pub size: f64,
    /// Number of files (1 for files).
    pub files: u32,
}

/// What the overwrite folder shows of a file or folder.
#[derive(Default)]
struct Totals {
    size: u64,
    files: u32,
    /// Contains files that are not shown: marked logs, deletion markers.
    hides: bool,
}

impl Totals {
    /// Adds up `path` (`rel` below the overwrite folder); `is_log` tells the marked logs.
    fn of(path: &Path, rel: &str, is_log: &dyn Fn(&str) -> bool) -> Self {
        let mut sum = Totals::default();
        let Ok(meta) = fs::symlink_metadata(path) else {
            return sum;
        };
        if meta.is_dir() {
            for e in fs::read_dir(path).into_iter().flatten().flatten() {
                let name = e.file_name();
                let rel = format!("{rel}/{}", name.to_string_lossy());
                let t = Totals::of(&e.path(), &rel, is_log);
                sum.size += t.size;
                sum.files += t.files;
                sum.hides |= t.hides;
            }
        } else if (meta.is_file() || meta.is_symlink()) && !is_log(rel) {
            sum.size = meta.len();
            sum.files = 1;
        } else {
            sum.hides = true;
        }
        sum
    }
}

/// Rejects paths that leave the base folder.
fn safe_join(base: &Path, rel: &str) -> napi::Result<PathBuf> {
    let rel = rel.replace('\\', "/");
    if rel.split('/').any(|c| c == "..") || rel.starts_with('/') {
        return Err(err(format!("invalid path: {rel}")));
    }
    Ok(base.join(rel.trim_matches('/')))
}

/// Files of the overwrite folder that the rules mark as logs. They belong to the Logs page:
/// the overwrite folder is listed, moved and discarded without them.
pub(crate) fn overwrite_logs(inst: &Instance) -> Vec<String> {
    owr::marked_logs(&inst.overwrite_dir, &read_rules(inst))
}

fn is_below(file: &str, folder: &str) -> bool {
    file.strip_prefix(folder)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// Contents of a folder in the overwrite folder (`""` = top level) without marked logs and
/// deletion markers.
#[napi(catch_unwind)]
pub fn overwrite_entries(handle: u32, path: String) -> napi::Result<Vec<OverwriteEntry>> {
    let s = session(handle)?;
    let inst = &s.profile.instance;
    let dir = safe_join(&inst.overwrite_dir, &path)?;
    let rules = read_rules(inst);
    let matcher = owr::Matcher::new(&rules);
    let is_log = |rel: &str| {
        matcher
            .rule_for(rel)
            .is_some_and(|r| rules[r].action == RuleAction::Log)
    };
    let mut out: Vec<OverwriteEntry> = Vec::new();
    for e in fs::read_dir(&dir).into_iter().flatten().flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let rel = format!("{}/{name}", path.trim_matches('/'));
        let rel = rel.trim_start_matches('/').to_string();
        let t = Totals::of(&e.path(), &rel, &is_log);
        if t.hides && t.files == 0 {
            continue;
        }
        out.push(OverwriteEntry {
            name,
            path: rel,
            is_dir: e.file_type().is_ok_and(|t| t.is_dir()),
            size: t.size as f64,
            files: t.files,
        });
    }
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(out)
}

/// Moves `src` out of the overwrite folder into `dst`, merging folders and replacing files.
/// Deletion markers stay: they hide files of the mods below, and in a mod they would block
/// the place of a file or folder. Folders that are empty then are left to `prune_empty_dirs`.
fn move_merge(src: &Path, dst: &Path) -> std::io::Result<()> {
    if whiteout::is_deleted(src) {
        return Ok(());
    }
    if src.is_dir() {
        if !dst.exists() && whiteout::find_whiteouts(src).is_empty() && fs::rename(src, dst).is_ok()
        {
            return Ok(());
        }
        for e in fs::read_dir(src)? {
            let e = e?;
            move_merge(&e.path(), &dst.join(e.file_name()))?;
        }
        Ok(())
    } else {
        if let Some(parent) = dst.parent() {
            create_dirs(parent)?;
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

/// Creates a folder in a mod. A deletion marker in its place (earlier versions moved them
/// into mods) gives way.
fn create_dirs(dir: &Path) -> std::io::Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    if let Some(marker) = dir.ancestors().find(|p| whiteout::is_deleted(p)) {
        fs::remove_file(marker)?;
    }
    fs::create_dir_all(dir)
}

/// Moves files or folders (relative paths; empty list = everything) from the overwrite
/// folder into an existing mod.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn overwrite_to_mod(
    handle: u32,
    paths: Vec<String>,
    mod_name: String,
) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let target = s
            .profile
            .mods
            .iter()
            .find(|m| m.name == mod_name && !m.is_separator && m.state != EntryState::Unmanaged)
            .ok_or_else(|| err(format!("no mod named '{mod_name}'")))?;
        let dst = s.profile.instance.mod_path(&target.name);
        move_overwrite(s, &paths, &dst)?;
        let name = target.name.clone();
        commit(handle, s, s.profile.entries(), &[name.as_str()])
    })
}

/// Folders the move leaves empty go away as well. Marked logs stay, also those in a moved
/// folder: the user does not see them there.
fn move_overwrite(s: &Session, paths: &[String], dst: &Path) -> napi::Result<()> {
    let base = &s.profile.instance.overwrite_dir;
    let items: Vec<String> = if paths.is_empty() {
        fs::read_dir(base)
            .map_err(err)?
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect()
    } else {
        paths.to_vec()
    };
    let logs = overwrite_logs(&s.profile.instance);
    let mut todo = Vec::new();
    for rel in items {
        let rel = rel.replace('\\', "/").trim_matches('/').to_string();
        if logs.iter().any(|l| is_below(l, &rel)) {
            let files = owr::list_files(&safe_join(base, &rel)?);
            todo.extend(files.into_iter().map(|f| format!("{rel}/{f}")));
        } else {
            todo.push(rel);
        }
    }
    todo.retain(|f| !logs.contains(f));
    for rel in todo {
        let src = safe_join(base, &rel)?;
        if !src.exists() {
            continue;
        }
        move_merge(&src, &safe_join(dst, &rel)?).map_err(|e| err(format!("{rel}: {e}")))?;
    }
    whiteout::prune_empty_dirs(base);
    Ok(())
}

/// Creates a new mod from overwrite contents (empty list = everything) and enables it at
/// the highest priority. Other profiles get it disabled.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn overwrite_to_new_mod(
    handle: u32,
    paths: Vec<String>,
    name: String,
) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let title = name.trim().to_string();
        check_new_mod(s, &title)?;
        let dst = new_mod_folder(s, &title)?;
        move_overwrite(s, &paths, &dst)?;
        let mut entries = s.profile.entries();
        entries.push(list_new_mod(s, &title)?);
        commit(handle, s, entries, &[title.as_str()])
    })
}

/// Moves overwrite contents to `.striptease/trash/overwrite-<time>/`.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn overwrite_discard(handle: u32, paths: Vec<String>) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let trash = s
            .profile
            .instance
            .data_dir()
            .join("trash")
            .join(format!("overwrite-{stamp}"));
        move_overwrite(s, &paths, &trash)?;
        commit(handle, s, s.profile.entries(), &[])
    })
}

/// Names of mods that can receive overwrite files (for the picker).
#[napi(catch_unwind)]
pub fn mod_names(handle: u32) -> napi::Result<Vec<String>> {
    let s = session(handle)?;
    Ok(s.profile
        .mods
        .iter()
        .rev()
        .filter(|m| !m.is_separator && m.state != EntryState::Unmanaged)
        .map(|m| m.name.clone())
        .collect())
}

// ----- overwrite rules ------------------------------------------------------------------------

use striptease_core::overwrite_rules::{self as owr, OverwriteRule, RuleAction};
use striptease_deploy::whiteout;

fn rules_file(inst: &Instance) -> PathBuf {
    inst.data_dir().join("overwrite-rules.json")
}

fn read_rules(inst: &Instance) -> Vec<OverwriteRule> {
    fs::read(rules_file(inst))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Rules of the instance and which overwrite files each would take right now
/// (`{rules, matches: [{path, rule}], missingTargets}`).
#[napi(catch_unwind)]
pub fn overwrite_rules(handle: u32) -> napi::Result<Json> {
    let s = session(handle)?;
    let inst = &s.profile.instance;
    let rules = read_rules(inst);
    let matches: Vec<Value> = owr::plan(&inst.overwrite_dir, &rules)
        .into_iter()
        .map(|m| json!({ "path": m.path, "rule": m.rule }))
        .collect();
    let missing = missing_targets(&s, &rules);
    Ok(Json(
        json!({ "rules": rules, "matches": matches, "missingTargets": missing }),
    ))
}

/// Every file of the overwrite folder with the index of the rule in `rules` (saved or not)
/// that takes it: `[{path, rule}]`, `rule` null when none does.
#[napi(catch_unwind, ts_return_type = "unknown")]
pub fn overwrite_plan(
    handle: u32,
    #[napi(ts_arg_type = "unknown")] rules: Value,
) -> napi::Result<Json> {
    let s = session(handle)?;
    let rules: Vec<OverwriteRule> =
        serde_json::from_value(rules).map_err(|e| err(format!("invalid rules: {e}")))?;
    let rules = owr::Matcher::new(&rules);
    let files: Vec<Value> = owr::list_files(&s.profile.instance.overwrite_dir)
        .into_iter()
        .map(|path| json!({ "rule": rules.rule_for(&path), "path": path }))
        .collect();
    Ok(Json(json!(files)))
}

/// Saves the rules of the instance (in `.striptease/`, MO2 ignores it).
#[napi(catch_unwind)]
pub fn set_overwrite_rules(
    handle: u32,
    #[napi(ts_arg_type = "unknown")] rules: Value,
) -> napi::Result<()> {
    let s = session(handle)?;
    let mut rules: Vec<OverwriteRule> =
        serde_json::from_value(rules).map_err(|e| err(format!("invalid rules: {e}")))?;
    for r in &mut rules {
        r.pattern = r.pattern.trim().to_string();
        r.target = r.target.trim().to_string();
        if r.pattern.is_empty() {
            return Err(err("a rule has no pattern"));
        }
        if r.pattern.split(['/', '\\']).any(|c| c == "..") {
            return Err(err(format!("invalid pattern: {}", r.pattern)));
        }
        if r.action == RuleAction::Move && r.target.is_empty() {
            return Err(err(format!("the rule '{}' has no target mod", r.pattern)));
        }
    }
    let file = rules_file(&s.profile.instance);
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir).map_err(err)?;
    }
    let text = serde_json::to_vec_pretty(&rules).map_err(err)?;
    striptease_core::fsutil::write_atomic(&file, &text).map_err(err)
}

/// The mod a move rule targets, if it exists in the profile.
fn rule_target<'a>(s: &'a Session, r: &OverwriteRule) -> Option<&'a str> {
    s.profile
        .mods
        .iter()
        .find(|m| {
            m.name.eq_ignore_ascii_case(&r.target)
                && !m.is_separator
                && m.state != EntryState::Unmanaged
        })
        .map(|m| m.name.as_str())
}

/// Targets of enabled move rules that are not in the profile, each once.
fn missing_targets<'a>(s: &Session, rules: &'a [OverwriteRule]) -> Vec<&'a str> {
    let mut out: Vec<&str> = Vec::new();
    for r in rules {
        if r.enabled
            && r.action == RuleAction::Move
            && rule_target(s, r).is_none()
            && !out.iter().any(|t| t.eq_ignore_ascii_case(&r.target))
        {
            out.push(&r.target);
        }
    }
    out
}

/// Creates the missing target mods of the saved rules: empty, enabled at the highest
/// priority. Other profiles get them disabled.
#[napi(ts_return_type = "Promise<EditResult>")]
pub fn overwrite_rules_create_targets(handle: u32) -> AsyncTask<Job<EditResult>> {
    edit_job(handle, move |s| {
        check_writable(s)?;
        let rules = read_rules(&s.profile.instance);
        let missing = missing_targets(s, &rules);
        for name in &missing {
            check_new_mod(s, name)?;
        }
        let mut entries = s.profile.entries();
        for name in &missing {
            new_mod_folder(s, name)?;
            entries.push(list_new_mod(s, name)?);
        }
        commit(handle, s, entries, &missing)
    })
}

/// Applies the rules to the overwrite folder: matching files move into their mod or to
/// `.striptease/trash/overwrite-<time>/`. Rules whose mod is missing are skipped, files
/// marked as logs stay.
/// A file that cannot be moved does not stop the others.
/// Returns `{moved, discarded, skipped, failed, error, edit}` (`error`: why the first of the
/// failed files stayed; `edit` only when something changed).
#[napi(ts_return_type = "Promise<unknown>")]
pub fn overwrite_rules_apply(handle: u32) -> AsyncTask<Job<Json>> {
    Job::new(move || {
        let first = session(handle)?;
        let _guard = first.shared.serialize_edits()?;
        let s = session(handle)?;
        let inst = &s.profile.instance;
        let rules = read_rules(inst);
        let mut matches = owr::plan(&inst.overwrite_dir, &rules);
        matches.retain(|m| rules[m.rule].action != RuleAction::Log);
        if matches.is_empty() {
            return Ok(Json(
                json!({ "moved": 0, "discarded": 0, "skipped": 0, "failed": 0 }),
            ));
        }
        check_writable(&s)?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let trash = inst
            .data_dir()
            .join("trash")
            .join(format!("overwrite-{stamp}"));
        let (mut moved, mut discarded, mut skipped, mut failed) = (0u32, 0u32, 0u32, 0u32);
        let mut error: Option<String> = None;
        let mut touched: Vec<String> = Vec::new();
        for m in &matches {
            let rule = &rules[m.rule];
            let target = match rule.action {
                RuleAction::Log => continue,
                RuleAction::Discard => None,
                RuleAction::Move => match rule_target(&s, rule) {
                    Some(name) => Some(name),
                    None => {
                        skipped += 1;
                        continue;
                    }
                },
            };
            let dst_base = target.map_or_else(|| trash.clone(), |name| inst.mod_path(name));
            let src = safe_join(&inst.overwrite_dir, &m.path)?;
            if let Err(e) = move_merge(&src, &safe_join(&dst_base, &m.path)?) {
                failed += 1;
                error.get_or_insert_with(|| format!("{}: {e}", m.path));
                continue;
            }
            match target {
                None => discarded += 1,
                Some(name) => {
                    moved += 1;
                    if !touched.iter().any(|t| t == name) {
                        touched.push(name.to_string());
                    }
                }
            }
        }
        whiteout::prune_empty_dirs(&inst.overwrite_dir);
        if moved + discarded == 0 {
            return Ok(Json(json!({
                "moved": 0, "discarded": 0, "skipped": skipped, "failed": failed, "error": error,
            })));
        }
        let refs: Vec<&str> = touched.iter().map(String::as_str).collect();
        let new = commit(handle, &s, s.profile.entries(), &refs)?;
        let edit = crate::edit::result(&new)?;
        Ok(Json(json!({
            "moved": moved,
            "discarded": discarded,
            "skipped": skipped,
            "failed": failed,
            "error": error,
            "edit": {
                "count": edit.count,
                "modCount": edit.mod_count,
                "activeCount": edit.active_count,
            },
        })))
    })
}

#[cfg(test)]
mod tests {
    use super::moved_count;

    fn v(s: &[&str]) -> Vec<String> {
        s.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn reads_overwrite_rules_with_defaults() {
        use striptease_core::overwrite_rules::{OverwriteRule, RuleAction};
        let r: Vec<OverwriteRule> = serde_json::from_str(
            r#"[{"pattern":"*.refcache","action":"discard"},
                {"pattern":"meshes","action":"move","target":"BodySlide Output","enabled":false}]"#,
        )
        .unwrap();
        assert!(r[0].enabled && r[0].target.is_empty() && r[0].action == RuleAction::Discard);
        assert!(!r[1].enabled && r[1].action == RuleAction::Move);
        assert!(
            serde_json::from_str::<OverwriteRule>(r#"{"pattern":"x","action":"copy"}"#).is_err()
        );
    }

    #[test]
    fn counts_minimal_moves() {
        let cur = v(&["a", "b", "c", "d", "e"]);
        assert_eq!(moved_count(&cur, &cur), 0);
        // One plugin moved to the front shifts all others, but only one moved.
        assert_eq!(moved_count(&cur, &v(&["e", "a", "b", "c", "d"])), 1);
        assert_eq!(moved_count(&cur, &v(&["b", "a", "d", "c", "e"])), 2);
        assert_eq!(moved_count(&cur, &v(&["E", "D", "C", "B", "A"])), 4);
    }
}

#[cfg(test)]
mod placement_tests {
    use super::*;

    fn v(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    #[test]
    fn places_only_new_plugins_behind_their_loot_predecessor() {
        // The user's order differs from LOOT's (B before A); it stays as it is.
        let current = v(&[
            "Skyrim.esm",
            "B.esp",
            "A.esp",
            "C.esp",
            "Lux.esp",
            "Patch.esp",
        ]);
        let sorted = v(&[
            "Skyrim.esm",
            "A.esp",
            "Lux.esp",
            "B.esp",
            "C.esp",
            "Patch.esp",
        ]);
        let new: HashSet<String> = ["lux.esp".to_string(), "patch.esp".to_string()].into();
        assert_eq!(
            place_new(&current, &sorted, &new),
            v(&[
                "Skyrim.esm",
                "B.esp",
                "A.esp",
                "Lux.esp",
                "C.esp",
                "Patch.esp"
            ])
        );
        // A new plugin unknown to LOOT stays at the end.
        let new: HashSet<String> = ["x.esp".to_string()].into();
        let current = v(&["Skyrim.esm", "A.esp", "x.esp"]);
        assert_eq!(
            place_new(&current, &v(&["Skyrim.esm", "A.esp"]), &new),
            current
        );
    }
}
